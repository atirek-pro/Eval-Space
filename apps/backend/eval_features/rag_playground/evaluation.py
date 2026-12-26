"""RAG Playground evaluation: how well a pipeline's retriever finds the right passages, measured with RAGAS.

No LLM judges anything. The user's CSV says, for each question, where its answer is in their documents (the ground
truth): one or more files, each with or without a page, e.g. "science/penguins.pdf#2; science/volcanoes.pdf". For
each question the pipeline's retriever (the same search as in the chat) returns its top K passages, and RAGAS'
ID-based metrics compare those passages' file and page with the ground truth:

- precision@K (ragas IDBasedContextPrecision): of the distinct places (file and page) in the top K passages, the
  share that are in the ground truth. Low: the retriever brings back passages that don't help.
- recall@K (ragas IDBasedContextRecall): of the ground-truth places, the share found in the top K passages. Low: the
  retriever misses passages the answer needs.

A ground-truth entry without a page matches any page of that file; one without a folder matches that file name in
any folder. Several K can be asked for at once (e.g. 1, 3 and 5): the retriever runs once, with the largest K, and
each K looks at the top K of that list.

Only retrieval runs: the question is embedded and searched (and re-ranked, for that retriever); the answer model
isn't called. Evaluations run in the background and live in this server's memory, like chat sessions: the frontend
polls one until it's done, and finished ones are kept for KEEP_MINUTES. One evaluation per user runs at a time.
"""
import asyncio
import importlib
import logging
import math
import os
import time
import uuid
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from datetime import datetime, timezone

import httpx2
import openai
from google.genai import errors as genai_errors

from eval_features.compare_models.llm import LLMNotConfigured, OpenRouterNotConfigured
from eval_features.compare_models.services import LLMBusy, LLMRequestError, LLMUnavailable

from .faiss_index import RagIndex
from .retrievers import get_retriever

os.environ.setdefault("RAGAS_DO_NOT_TRACK", "true")  # before ragas loads: it sends usage events to its makers otherwise

log = logging.getLogger(__name__)

MAX_QUESTIONS = 500  # retrieval only: each question is one embedding call (and a re-rank, for that retriever)
MAX_K = 20
MAX_KS = 5  # cut-offs per evaluation, e.g. 1, 3, 5, 10
MAX_REFERENCES = 20  # ground-truth places per question
PARALLEL = 4  # questions searched at the same time
RETRIES = 2  # for rate-limited calls: wait and try again, this many times
BACKOFF_SECONDS = 3.0  # first wait; doubles each time
KEEP_MINUTES = 60  # a finished evaluation is kept this long
KEEP_PER_USER = 10  # finished evaluations kept per user, newest first


# --- the ground truth: places in the documents ---


@dataclass(frozen=True)
class Place:
    """A file, and a page in it or None for any page. file is lowercased, with forward slashes."""

    file: str
    page: int | None = None

    @property
    def id(self) -> str:
        return self.file if self.page is None else f"{self.file}#{self.page}"

    def matches(self, source: str, page: int) -> bool:
        source = _norm(source)
        same_file = source == self.file if "/" in self.file else source.rsplit("/", 1)[-1] == self.file
        return same_file and (self.page is None or self.page == page)


class BadPlace(ValueError):
    pass


def _norm(path: str) -> str:
    return path.strip().replace("\\", "/").strip("/").lower()


def parse_place(text: str) -> Place:
    """"folder/file.pdf#3" -> that page of that file; "file.pdf" -> any page. Raises BadPlace."""
    file, _, page = text.strip().partition("#")
    file = _norm(file)
    if not file:
        raise BadPlace(f'"{text.strip()}" has no file name.')
    if not page.strip():
        if "#" in text:
            raise BadPlace(f'"{text.strip()}" has "#" but no page number after it.')
        return Place(file)
    if not page.strip().isdigit() or int(page) < 1:
        raise BadPlace(f'"{text.strip()}": the page after "#" must be a number from 1.')
    return Place(file, int(page))


def unknown_files(places: list[Place], chunks: list[dict]) -> list[str]:
    """The ground-truth files that aren't in the index's documents at all (most likely a typo)."""
    sources = {(c["source"], c["page"]) for c in chunks}
    return [p.file for p in places if not any(Place(p.file).matches(s, pg) for s, pg in sources)]


# --- evaluations ---


@dataclass
class Row:
    question: str
    references: list[Place]
    retrieved: list[dict] = field(default_factory=list)  # the top max(ks) passages, best first
    retrieval_ms: int | None = None
    error: str | None = None
    scores: dict[int, dict[str, float | None]] | None = None  # k: {"precision": .., "recall": ..}
    number: int | None = None  # its place in the user's CSV, if given: the dashboard joins on it

    @property
    def finished(self) -> bool:
        return self.scores is not None or self.error is not None


@dataclass
class Evaluation:
    id: uuid.UUID
    user_id: str
    index_id: uuid.UUID
    index: RagIndex
    retriever: str
    ks: tuple[int, ...]  # ascending
    rows: list[Row]
    status: str = "running"  # running | done | failed | stopped
    error: str | None = None
    created_at: datetime = field(default_factory=lambda: datetime.now(timezone.utc))
    finished_at: datetime | None = None
    finished: float | None = None  # monotonic, for KEEP_MINUTES
    task: asyncio.Task | None = field(default=None, repr=False)
    on_finish: Callable[["Evaluation"], Awaitable[None]] | None = field(default=None, repr=False)  # e.g. saves it to its run

    @property
    def running(self) -> bool:
        return self.status == "running"


class EvaluationStore:
    """The evaluations in memory, by id."""

    def __init__(self):
        self._items: dict[uuid.UUID, Evaluation] = {}

    def prune(self) -> None:
        """Drops finished evaluations older than KEEP_MINUTES, and each user's beyond the newest KEEP_PER_USER."""
        limit = time.monotonic() - KEEP_MINUTES * 60
        for ev in [e for e in self._items.values() if e.finished is not None and e.finished < limit]:
            del self._items[ev.id]
        by_user: dict[str, list[Evaluation]] = {}
        for ev in self._items.values():
            if not ev.running:
                by_user.setdefault(ev.user_id, []).append(ev)
        for kept in by_user.values():
            for ev in sorted(kept, key=lambda e: e.created_at, reverse=True)[KEEP_PER_USER:]:
                del self._items[ev.id]

    def add(self, ev: Evaluation) -> None:
        self.prune()
        self._items[ev.id] = ev

    def get(self, evaluation_id: uuid.UUID, user_id: str) -> Evaluation | None:
        self.prune()
        ev = self._items.get(evaluation_id)
        return ev if ev is not None and ev.user_id == user_id else None

    def for_user(self, user_id: str) -> list[Evaluation]:
        """Newest first."""
        self.prune()
        return sorted((e for e in self._items.values() if e.user_id == user_id), key=lambda e: e.created_at, reverse=True)

    def running_for(self, user_id: str) -> Evaluation | None:
        return next((e for e in self._items.values() if e.user_id == user_id and e.running), None)

    def tasks(self) -> list[asyncio.Task]:
        return [e.task for e in self._items.values() if e.task is not None and not e.task.done()]

    def remove(self, evaluation_id: uuid.UUID) -> None:
        self._items.pop(evaluation_id, None)

    def clear(self) -> None:
        self._items.clear()


EVALUATIONS = EvaluationStore()


def start(ev: Evaluation) -> Evaluation:
    """Stores the evaluation and runs it in the background."""
    EVALUATIONS.add(ev)
    ev.task = asyncio.create_task(run(ev))
    return ev


def stop(ev: Evaluation) -> None:
    """Stops a running evaluation; the questions done so far are kept."""
    if ev.task is not None and not ev.task.done():
        ev.task.cancel()


async def stop_all() -> None:
    """The server is shutting down: stop every running evaluation and wait for them to finish stopping."""
    tasks = EVALUATIONS.tasks()
    for task in tasks:
        task.cancel()
    await asyncio.gather(*tasks, return_exceptions=True)


async def run(ev: Evaluation) -> None:
    gate = asyncio.Semaphore(PARALLEL)
    try:
        for name in ("ragas.metrics", "ragas.dataset_schema"):  # the first import is slow: not on the event loop
            await asyncio.to_thread(importlib.import_module, name)
        metrics = ragas_metrics()
        await asyncio.gather(*(evaluate_row(ev, row, metrics, gate) for row in ev.rows))
        ev.status = "done"
    except asyncio.CancelledError:
        ev.status = "stopped"
        raise
    except Exception:
        log.exception("RAG evaluation %s failed", ev.id)
        ev.status, ev.error = "failed", "The evaluation stopped unexpectedly. Try again."
    finally:
        ev.finished_at, ev.finished = datetime.now(timezone.utc), time.monotonic()
        await finish(ev, log)


async def finish(job, logger: logging.Logger) -> None:
    """Calls the job's on_finish (done, failed or stopped), best effort: a failure is logged, the result stays here."""
    if job.on_finish is None:
        return
    try:
        await job.on_finish(job)
    except Exception:
        logger.exception("Couldn't save %s's result", job.id)


def ragas_metrics() -> dict:
    """RAGAS' ID-based retrieval metrics (no LLM). ragas loads only when an evaluation first needs it."""
    from ragas.metrics import IDBasedContextPrecision, IDBasedContextRecall

    return {"precision": IDBasedContextPrecision(), "recall": IDBasedContextRecall()}


async def evaluate_row(ev: Evaluation, row: Row, metrics: dict, gate: asyncio.Semaphore) -> None:
    """Retrieves the question's top max(ks) passages, then scores precision and recall at each K."""
    async with gate:
        started = time.perf_counter()
        for attempt in range(RETRIES + 1):
            try:
                row.retrieved = await get_retriever(ev.retriever).search(ev.index, row.question, ev.ks[-1])
                break
            except Exception as exc:  # one question failing doesn't stop the others
                if attempt < RETRIES and _busy(exc):
                    await asyncio.sleep(BACKOFF_SECONDS * 2**attempt)
                    continue
                row.error = retrieval_failure(exc)
                return
        row.retrieval_ms = round((time.perf_counter() - started) * 1000)
        row.scores = {k: await score_at(metrics, row, k) for k in ev.ks}


def context_ids(row: Row, k: int) -> list[str]:
    """The top k passages as ground-truth ids: a passage that falls in a ground-truth place gets that place's id, any
    other its own file#page (which can't match). So a file-only ground truth counts every page of that file as one."""
    ids = []
    for chunk in row.retrieved[:k]:
        place = next((p for p in row.references if p.matches(chunk["source"], chunk["page"])), None)
        ids.append(place.id if place else Place(_norm(chunk["source"]), chunk["page"]).id)
    return ids


async def score_at(metrics: dict, row: Row, k: int) -> dict[str, float | None]:
    from ragas.dataset_schema import SingleTurnSample

    retrieved = context_ids(row, k)
    if not retrieved:  # nothing retrieved (an empty index): nothing relevant was found
        return {"precision": None, "recall": 0.0}
    sample = SingleTurnSample(retrieved_context_ids=retrieved, reference_context_ids=[p.id for p in row.references])
    return {name: _number(await metric.single_turn_ascore(sample)) for name, metric in metrics.items()}


def _number(value) -> float | None:
    if value is None or isinstance(value, bool) or not isinstance(value, (int, float)) or math.isnan(value):
        return None
    return round(float(value), 4)


def _busy(exc: BaseException) -> bool:
    """A rate limit somewhere in the chain."""
    seen = set()
    while exc is not None and id(exc) not in seen:
        seen.add(id(exc))
        if isinstance(exc, LLMBusy) or getattr(exc, "code", None) == 429 or getattr(exc, "status_code", None) == 429:
            return True
        exc = exc.__cause__ or exc.__context__
    return False


def retrieval_failure(exc: Exception) -> str:
    """Why a question couldn't be searched, in words for the user (the provider's own message is logged, not shown)."""
    if _busy(exc):
        return "The embedding model is busy (rate limit reached)."
    if isinstance(exc, LLMRequestError):
        return str(exc)
    if isinstance(exc, LLMNotConfigured):
        return "Gemini isn't set up on this server."
    if isinstance(exc, OpenRouterNotConfigured):
        return "OpenAI embeddings aren't set up on this server."
    if isinstance(exc, openai.APIError):
        return "OpenAI couldn't embed the question."
    if isinstance(exc, (LLMUnavailable, genai_errors.APIError, httpx2.HTTPError)):
        return "Gemini couldn't embed the question."
    log.exception("RAG evaluation: a question failed", exc_info=exc)
    return "This question couldn't be searched."


# --- what the API returns ---


def summary(ev: Evaluation) -> dict:
    """Per K: the mean precision and recall over the questions that were searched."""
    at = {}
    for k in ev.ks:
        out = {}
        for name in ("precision", "recall"):
            values = [r.scores[k][name] for r in ev.rows if r.scores and r.scores[k][name] is not None]
            out[name] = round(sum(values) / len(values), 4) if values else None
        at[str(k)] = out
    searched = [r for r in ev.rows if r.retrieval_ms is not None]
    return {
        "at_k": at,
        "evaluated": sum(1 for r in ev.rows if r.scores is not None),
        "failed": sum(1 for r in ev.rows if r.error),
        "avg_retrieval_ms": round(sum(r.retrieval_ms for r in searched) / len(searched)) if searched else None,
    }


def stored_dict(ev: Evaluation) -> dict:
    """What's saved with the run (rag_eval_runs.retrieval) and what the dashboard reads: as_dict with every row, and
    the index's documents (for the per-document counts)."""
    return {**as_dict(ev), "documents": sorted({_norm(c["source"]) for c in ev.index.chunks})}


def as_dict(ev: Evaluation, with_rows: bool = True) -> dict:
    out = {
        "id": ev.id,
        "index_id": ev.index_id,
        "status": ev.status,
        "error": ev.error,
        "retriever": ev.retriever,
        "ks": list(ev.ks),
        "progress": {"total": len(ev.rows), "done": sum(1 for r in ev.rows if r.finished)},
        "summary": summary(ev),
        "created_at": ev.created_at,
        "finished_at": ev.finished_at,
    }
    if with_rows:
        out["rows"] = [
            {
                "number": r.number,
                "question": r.question,
                "references": [p.id for p in r.references],
                "retrieved": [
                    {"rank": n, "source": c["source"], "page": c["page"], "kind": c["kind"], "score": c["score"],
                     "relevant": any(p.matches(c["source"], c["page"]) for p in r.references)}
                    for n, c in enumerate(r.retrieved, 1)
                ],
                "retrieval_ms": r.retrieval_ms,
                "error": r.error,
                "scores": {str(k): v for k, v in r.scores.items()} if r.scores else None,
            }
            for r in ev.rows
        ]
    return out
