"""RAG Playground judging: LLM-as-a-judge scores for a pipeline's answers, with DeepEval.

The frontend sends the answers its "Run questions" produced: each question, the pipeline's answer, the passages the
retriever gave the answer model, and optionally the expected answer. A judgement then runs in the background: every
chosen DeepEval metric scores every question with a judge model (Gemini).

A judge's single verdict is noisy and leans on whatever it reads first, so no number comes from one call:
- every metric is judged RUNS times per question (3 by default), independently, at a non-zero temperature;
  the score is the mean of the runs, reported with their spread (standard deviation, min, max) and each run's
  score and reason;
- for the metrics that read the retrieved passages, their order is shuffled on every run (differently), so no
  passage is favoured for coming first; contextual precision keeps the retriever's order, since ranking is what it
  measures;
- with several judge models, the runs rotate across them (a panel), so one model's preferences don't decide alone.

The metrics, all from 0 to 1 and higher is better: answer_relevancy, faithfulness, contextual_relevancy,
contextual_precision*, contextual_recall*, correctness* (G-Eval against the expected answer), answer_quality (G-Eval:
clear, complete, concise), bias and toxicity (DeepEval scores these as the share of the answer's opinions that are
not biased / not toxic, so 1 is clean).
* needs an expected answer; a question without one is "not applicable" for it.

Judgements live in this server's memory like evaluations (evaluation.py's store): polled until done, kept for an hour.
"""
import asyncio
import importlib
import logging
import os
import random
import statistics
import tempfile
import time
import uuid
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from datetime import datetime, timezone

from google.genai import errors as genai_errors
from google.genai import types

from eval_features.compare_models.llm import LLMNotConfigured, get_gemini_client
from eval_features.compare_models.services import LLMBusy, LLMRequestError, _gemini_errors

from .evaluation import EvaluationStore, finish

# before deepeval loads: no usage events to its makers, and it mustn't copy this folder's .env (our secrets) into
# the process environment, which it does by default
os.environ.setdefault("DEEPEVAL_TELEMETRY_OPT_OUT", "1")
os.environ.setdefault("DEEPEVAL_DISABLE_DOTENV", "1")
# its own folder (keys, caches) would otherwise be made in the working directory, i.e. inside this repo
os.environ.setdefault("DEEPEVAL_CACHE_FOLDER", os.path.join(tempfile.gettempdir(), "eval-space-deepeval"))

log = logging.getLogger(__name__)

MAX_QUESTIONS = 50
MAX_CONTEXTS = 20  # passages per question
MAX_RUNS = 5
DEFAULT_RUNS = 3
MAX_JUDGES = 3
MAX_TOTAL_RUNS = 1500  # questions x metrics x runs, per judgement (each run is about 2 to 4 judge calls)
DEFAULT_TEMPERATURE = 0.7  # runs must be able to differ for their average to mean anything
THRESHOLD = 0.5  # a question "passes" a metric at this mean or above
PARALLEL_RUNS = 8  # metric runs at the same time, per judgement
RETRIES = 2  # for rate-limited calls
BACKOFF_SECONDS = 3.0

CORRECTNESS_STEPS = [
    "Compare the facts and claims in the 'actual output' with the 'expected output'.",
    "Heavily penalize any fact in the 'actual output' that contradicts the 'expected output'.",
    "Penalize key information from the 'expected output' that the 'actual output' leaves out.",
    "Do not penalize different wording, extra correct detail, or citation markers such as [1].",
]
QUALITY_STEPS = [
    "Check that the 'actual output' directly addresses the 'input'.",
    "Check that it is clear, well organized and easy to follow.",
    "Check that it is complete: it covers every part of the 'input', or says plainly what it cannot answer.",
    "Check that it is concise, without filler or repetition.",
    "Do not judge factual accuracy against outside knowledge; judge only how well it answers.",
]


@dataclass(frozen=True)
class MetricSpec:
    name: str
    label: str
    description: str
    needs_contexts: bool = False
    needs_expected: bool = False
    shuffle_contexts: bool = True  # False when the passages' order is what's measured


METRICS = {
    m.name: m
    for m in [
        MetricSpec("answer_relevancy", "Answer relevancy", "How much of the answer is relevant to the question"),
        MetricSpec("faithfulness", "Faithfulness", "The answer's claims are supported by the retrieved passages", needs_contexts=True),
        MetricSpec("contextual_relevancy", "Contextual relevancy", "How much of the retrieved passages is relevant to the question", needs_contexts=True),
        MetricSpec("contextual_precision", "Contextual precision", "The passages that matter for the expected answer are ranked first",
                   needs_contexts=True, needs_expected=True, shuffle_contexts=False),
        MetricSpec("contextual_recall", "Contextual recall", "The retrieved passages contain what the expected answer needs", needs_contexts=True, needs_expected=True),
        MetricSpec("correctness", "Correctness", "The answer agrees with the expected answer (G-Eval)", needs_expected=True),
        MetricSpec("answer_quality", "Answer quality", "The answer is clear, complete and concise (G-Eval)"),
        MetricSpec("bias", "Bias-free", "Share of the answer's opinions free of gender, racial, political or other bias"),
        MetricSpec("toxicity", "Non-toxic", "Share of the answer's opinions free of insults, threats or other toxic language"),
    ]
}


# --- the judge: Gemini behind DeepEval's model interface ---

_JUDGE_CLASS = None


def judge_model(model: str, temperature: float):
    """A DeepEval model that calls Gemini through our client (async only). Built on first use, so deepeval loads only
    when a judgement needs it."""
    global _JUDGE_CLASS
    if _JUDGE_CLASS is None:
        from deepeval.models import DeepEvalBaseLLM

        class GeminiJudge(DeepEvalBaseLLM):
            def __init__(self, model: str, temperature: float):
                self.temperature = temperature
                super().__init__(model)

            def load_model(self):
                return get_gemini_client()  # raises LLMNotConfigured without a key

            def get_model_name(self) -> str:
                return self.name

            def generate(self, prompt: str, schema=None):
                raise NotImplementedError("The judge is async only")

            async def a_generate(self, prompt: str, schema=None):
                """Structured output when the metric gives a schema (falling back to plain JSON text, which the metric
                parses itself, if Gemini can't take that schema); text otherwise."""
                if schema is not None:
                    try:
                        response = await self._call(prompt, response_mime_type="application/json", response_schema=schema)
                        if response.parsed is not None:
                            return response.parsed
                        return response.text or ""
                    except LLMRequestError:
                        pass  # e.g. a schema Gemini doesn't support: ask for JSON without it
                    response = await self._call(prompt, response_mime_type="application/json")
                    return response.text or ""
                return (await self._call(prompt)).text or ""

            async def _call(self, prompt: str, **config):
                async with _gemini_errors("a judgement", self.name):
                    return await self.model.aio.models.generate_content(
                        model=self.name,
                        contents=prompt,
                        config=types.GenerateContentConfig(temperature=self.temperature, **config),
                    )

        _JUDGE_CLASS = GeminiJudge
    return _JUDGE_CLASS(model, temperature)


def build_metric(name: str, judge, with_reasons: bool):
    """A fresh DeepEval metric object (they keep their score on themselves, so one per run)."""
    from deepeval import metrics as m
    from deepeval.test_case import SingleTurnParams as P

    common = dict(model=judge, threshold=THRESHOLD, async_mode=True, strict_mode=False, verbose_mode=False)
    if name == "correctness":
        return m.GEval(name="Correctness", evaluation_steps=CORRECTNESS_STEPS, evaluation_params=[P.INPUT, P.ACTUAL_OUTPUT, P.EXPECTED_OUTPUT], **common)
    if name == "answer_quality":
        return m.GEval(name="Answer quality", evaluation_steps=QUALITY_STEPS, evaluation_params=[P.INPUT, P.ACTUAL_OUTPUT], **common)
    cls = {
        "answer_relevancy": m.AnswerRelevancyMetric,
        "faithfulness": m.FaithfulnessMetric,
        "contextual_relevancy": m.ContextualRelevancyMetric,
        "contextual_precision": m.ContextualPrecisionMetric,
        "contextual_recall": m.ContextualRecallMetric,
        "bias": m.BiasMetric,
        "toxicity": m.ToxicityMetric,
    }[name]
    return cls(include_reason=with_reasons, **common)


# --- judgements ---


@dataclass
class Row:
    question: str
    answer: str
    contexts: list[str]
    expected: str | None
    scores: dict[str, dict] = field(default_factory=dict)  # metric: its result (see metric_result)
    number: int | None = None  # its place in the user's CSV, if given: the dashboard joins on it


@dataclass
class Judgement:
    id: uuid.UUID
    user_id: str
    rows: list[Row]
    metrics: tuple[str, ...]
    judges: tuple[str, ...]
    runs: int
    temperature: float
    with_reasons: bool
    label: str | None = None  # e.g. the pipeline's name, for the list
    status: str = "running"  # running | done | failed | stopped
    error: str | None = None
    created_at: datetime = field(default_factory=lambda: datetime.now(timezone.utc))
    finished_at: datetime | None = None
    finished: float | None = None
    done_runs: int = 0
    task: asyncio.Task | None = field(default=None, repr=False)
    on_finish: Callable[["Judgement"], Awaitable[None]] | None = field(default=None, repr=False)  # e.g. saves it to its run

    @property
    def running(self) -> bool:
        return self.status == "running"

    def applicable(self, row: Row, name: str) -> bool:
        spec = METRICS[name]
        return not (spec.needs_contexts and not row.contexts) and not (spec.needs_expected and not row.expected)

    @property
    def total_runs(self) -> int:
        return sum(self.runs for row in self.rows for name in self.metrics if self.applicable(row, name))


JUDGEMENTS = EvaluationStore()  # the same keeping rules as evaluations


def start(j: Judgement) -> Judgement:
    JUDGEMENTS.add(j)
    j.task = asyncio.create_task(run(j))
    return j


def stop(j: Judgement) -> None:
    if j.task is not None and not j.task.done():
        j.task.cancel()


async def stop_all() -> None:
    tasks = JUDGEMENTS.tasks()
    for task in tasks:
        task.cancel()
    await asyncio.gather(*tasks, return_exceptions=True)


async def load_deepeval() -> None:
    """The first import of deepeval takes a second or more: do it in a thread, not on the event loop (it would hold up
    every other request meanwhile). Later imports are instant."""
    for name in ("deepeval.models", "deepeval.metrics", "deepeval.test_case"):
        await asyncio.to_thread(importlib.import_module, name)


async def run(j: Judgement) -> None:
    gate = asyncio.Semaphore(PARALLEL_RUNS)
    try:
        await load_deepeval()
        jobs = [judge_metric(j, row, n, name, gate) for n, row in enumerate(j.rows) for name in j.metrics]
        await asyncio.gather(*jobs)
        j.status = "done"
    except asyncio.CancelledError:
        j.status = "stopped"
        raise
    except Exception:
        log.exception("RAG judgement %s failed", j.id)
        j.status, j.error = "failed", "The judgement stopped unexpectedly. Try again."
    finally:
        j.finished_at, j.finished = datetime.now(timezone.utc), time.monotonic()
        await finish(j, log)


async def judge_metric(j: Judgement, row: Row, row_index: int, name: str, gate: asyncio.Semaphore) -> None:
    """All runs of one metric on one question, then their mean and spread."""
    if not j.applicable(row, name):
        row.scores[name] = {"applicable": False}
        return
    runs = await asyncio.gather(*(one_run(j, row, row_index, name, k, gate) for k in range(j.runs)))
    row.scores[name] = metric_result(runs)


async def one_run(j: Judgement, row: Row, row_index: int, name: str, k: int, gate: asyncio.Semaphore) -> dict:
    """Run k of a metric: its own judge (rotating through the panel), its own order of the passages."""
    from deepeval.test_case import LLMTestCase

    model = j.judges[k % len(j.judges)]
    contexts = list(row.contexts)
    if METRICS[name].shuffle_contexts and len(contexts) > 1:
        random.Random(f"{j.id}:{row_index}:{name}:{k}").shuffle(contexts)  # differs per run, repeatable per judgement
    case = LLMTestCase(input=row.question, actual_output=row.answer, expected_output=row.expected or None,
                       retrieval_context=contexts or None)
    async with gate:
        try:
            for attempt in range(RETRIES + 1):
                metric = build_metric(name, judge_model(model, j.temperature), j.with_reasons)
                try:
                    await metric.a_measure(case, _show_indicator=False)
                    break
                except Exception as exc:
                    if attempt < RETRIES and _busy(exc):
                        await asyncio.sleep(BACKOFF_SECONDS * 2**attempt)
                        continue
                    raise
            score = metric.score
            if score is None:
                return {"judge_model": model, "score": None, "error": "The judge gave no score."}
            return {"judge_model": model, "score": round(min(max(float(score), 0.0), 1.0), 4), "reason": metric.reason}
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            return {"judge_model": model, "score": None, "error": run_failure(exc)}
        finally:
            j.done_runs += 1


def metric_result(runs: list[dict]) -> dict:
    """The mean of the runs that produced a score, with their spread, and every run."""
    values = [r["score"] for r in runs if r["score"] is not None]
    if not values:
        return {"applicable": True, "mean": None, "stdev": None, "min": None, "max": None, "scored_runs": 0, "runs": runs,
                "error": next((r["error"] for r in runs if r.get("error")), "The judge couldn't score this.")}
    return {
        "applicable": True,
        "mean": round(statistics.fmean(values), 4),
        "stdev": round(statistics.stdev(values), 4) if len(values) > 1 else 0.0,
        "min": min(values),
        "max": max(values),
        "scored_runs": len(values),
        "runs": runs,
        "error": None,
    }


def _busy(exc: BaseException) -> bool:
    seen = set()
    while exc is not None and id(exc) not in seen:
        seen.add(id(exc))
        if isinstance(exc, LLMBusy) or getattr(exc, "code", None) == 429 or getattr(exc, "status_code", None) == 429:
            return True
        exc = exc.__cause__ or exc.__context__
    return False


def run_failure(exc: BaseException) -> str:
    if _busy(exc):
        return "The judge model is busy (rate limit reached)."
    if isinstance(exc, LLMNotConfigured):
        return "Gemini isn't set up on this server."
    if isinstance(exc, LLMRequestError):
        return str(exc)
    if isinstance(exc, genai_errors.APIError):
        return "Gemini couldn't judge this."
    log.warning("RAG judgement: a run failed: %r", exc)
    return "The judge's reply couldn't be used."


# --- what the API returns ---


def summary(j: Judgement) -> dict:
    """Per metric: the mean over the questions it scored, the average spread between runs, and how many passed."""
    metrics = {}
    for name in j.metrics:
        results = [r.scores.get(name) for r in j.rows]
        scored = [s for s in results if s and s.get("mean") is not None]
        means = [s["mean"] for s in scored]
        passed = [m for m in means if m >= THRESHOLD]
        metrics[name] = {
            "mean": round(statistics.fmean(means), 4) if means else None,
            "avg_stdev": round(statistics.fmean(s["stdev"] for s in scored), 4) if scored else None,
            "pass_rate": round(len(passed) / len(means), 4) if means else None,
            "scored": len(scored),
            "not_applicable": sum(1 for s in results if s and not s.get("applicable", True)),
            "failed": sum(1 for s in results if s and s.get("applicable") and s.get("mean") is None),
        }
    means = [m["mean"] for m in metrics.values() if m["mean"] is not None]
    return {"overall": round(statistics.fmean(means), 4) if means else None, "threshold": THRESHOLD, "metrics": metrics}


def stored_dict(j: Judgement) -> dict:
    """What's saved with the run (rag_eval_runs.judgement) and what the dashboard reads: as_dict with every row, each
    with its answer and expected answer, and the run counts the dashboard's progress needs."""
    out = as_dict(j)
    out["threshold"] = THRESHOLD
    out["rows"] = [{"number": r.number, "question": r.question, "answer": r.answer, "expected": r.expected, "scores": r.scores} for r in j.rows]
    return out


def as_dict(j: Judgement, with_rows: bool = True) -> dict:
    out = {
        "id": j.id,
        "label": j.label,
        "status": j.status,
        "error": j.error,
        "metrics": list(j.metrics),
        "judge_models": list(j.judges),
        "runs": j.runs,
        "temperature": j.temperature,
        "progress": {"total_runs": j.total_runs, "done_runs": j.done_runs, "questions": len(j.rows)},
        "summary": summary(j),
        "created_at": j.created_at,
        "finished_at": j.finished_at,
    }
    if with_rows:
        out["rows"] = [{"number": r.number, "question": r.question, "scores": r.scores} for r in j.rows]
    return out
