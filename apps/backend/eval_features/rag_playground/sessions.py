"""RAG Playground chat sessions: a conversation with one pipeline (an index, an answer model and a system prompt).

Starting a session loads the pipeline's FAISS index once; every question in the session then reuses it from memory,
so a reply only costs the work that really depends on the question: embedding it, searching, and the answer model.

Two caches, both least-recently-used (LRU) and both in this server's memory:

- INDEXES, an AsyncLRU of loaded indexes keyed by their storage key. Loading one means downloading index.faiss and
  chunks.json from object storage and deserializing them, the slowest part of a cold start. A rebuild writes to a new
  key, so a cached index never goes stale. Sessions on the same index share one copy, and a new session on a recently
  used index (e.g. after "New chat" or a page reload) starts without touching storage. When it holds
  RAG_INDEX_CACHE_SIZE indexes, the least recently used one is dropped.
- SESSIONS, a SessionStore: open sessions in an OrderedDict ordered by last use. A question moves its session to the
  end, so the least recently used sit at the front. A session ends when the user ends it, after
  RAG_SESSION_IDLE_MINUTES without a question (a sweep every minute, and on every access), or when
  RAG_MAX_SESSIONS are open and a new one needs room (the least recently used ends).

functools.lru_cache isn't used for the indexes: on an async function it caches the coroutine object, which can only
be awaited once, and it can't share one download between requests that arrive together. AsyncLRU does both.

Sessions live in one server process. With several workers, a session's requests must reach the worker that holds it
(sticky routing), or sessions would move to a shared store.
"""
import asyncio
import contextlib
import logging
import time
import uuid
from collections import OrderedDict
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field

from google.genai import types

from config import get_settings
from eval_features.compare_models.llm import get_gemini_client
from eval_features.compare_models.services import LLMRequestError, _gemini_errors

from .faiss_index import RagIndex, load_index
from .retrievers import get_retriever

log = logging.getLogger(__name__)

SWEEP_SECONDS = 60  # how often idle sessions are looked for


class AsyncLRU:
    """A least-recently-used cache for values that take an async call to make. Requests that miss the same key at the
    same time share one load. A failed load isn't cached."""

    def __init__(self, maxsize: int):
        self.maxsize = maxsize
        self._items: OrderedDict[str, object] = OrderedDict()
        self._loading: dict[str, asyncio.Task] = {}
        self.hits = self.misses = 0

    def __contains__(self, key: str) -> bool:
        return key in self._items

    def __len__(self) -> int:
        return len(self._items)

    async def get(self, key: str, load: Callable[[], Awaitable[object]]) -> object:
        if key in self._items:
            self._items.move_to_end(key)  # now the most recently used
            self.hits += 1
            return self._items[key]
        task = self._loading.get(key)
        if task is None:  # nobody is loading it: start, and let others who ask meanwhile wait for the same load
            self.misses += 1
            task = asyncio.ensure_future(load())
            self._loading[key] = task
            task.add_done_callback(lambda t: self._loaded(key, t))
        else:
            self.hits += 1
        return await asyncio.shield(task)  # one waiter giving up doesn't cancel the load for the others

    def _loaded(self, key: str, task: asyncio.Task) -> None:
        self._loading.pop(key, None)
        if task.cancelled() or task.exception() is not None:
            return  # not cached: the next request tries again
        self._items[key] = task.result()
        self._items.move_to_end(key)
        while len(self._items) > self.maxsize:
            self._items.popitem(last=False)  # the least recently used

    def discard(self, key: str) -> None:
        self._items.pop(key, None)

    def clear(self) -> None:
        self._items.clear()


@dataclass
class ChatSession:
    id: uuid.UUID
    user_id: str
    index_id: uuid.UUID
    index: RagIndex  # loaded once, used for every question
    retriever: str
    model: str
    system_prompt: str
    history: list[tuple[str, str]] = field(default_factory=list)  # (question, answer), oldest first
    started: float = field(default_factory=time.monotonic)
    last_used: float = field(default_factory=time.monotonic)
    questions: int = 0
    lock: asyncio.Lock = field(default_factory=asyncio.Lock, repr=False)  # one question at a time, in order


class SessionStore:
    """Open sessions, least recently used first."""

    def __init__(self):
        self._items: OrderedDict[uuid.UUID, ChatSession] = OrderedDict()

    def __len__(self) -> int:
        return len(self._items)

    def add(self, session: ChatSession) -> None:
        self.sweep()
        while len(self._items) >= get_settings().rag_max_sessions:
            ended, _ = self._items.popitem(last=False)
            log.info("RAG session %s ended to make room", ended)
        self._items[session.id] = session

    def get(self, session_id: uuid.UUID, user_id: str) -> ChatSession | None:
        """The user's open session, now marked as just used. None if it ended, expired, or is someone else's."""
        self.sweep()
        session = self._items.get(session_id)
        if session is None or session.user_id != user_id:
            return None
        session.last_used = time.monotonic()
        self._items.move_to_end(session_id)
        return session

    def end(self, session_id: uuid.UUID, user_id: str) -> bool:
        session = self._items.get(session_id)
        if session is None or session.user_id != user_id:
            return False
        del self._items[session_id]
        return True

    def end_for_index(self, index_id: uuid.UUID) -> int:
        """Ends every session on that index (it was deleted or changed). How many ended."""
        ids = [s.id for s in self._items.values() if s.index_id == index_id]
        for session_id in ids:
            del self._items[session_id]
        return len(ids)

    def sweep(self) -> int:
        """Ends the sessions idle for too long. They're at the front (least recently used first), so this stops at the
        first one still in use."""
        limit = time.monotonic() - get_settings().rag_session_idle_minutes * 60
        ended = 0
        while self._items:
            session = next(iter(self._items.values()))
            if session.last_used > limit:
                break
            self._items.popitem(last=False)
            ended += 1
        return ended

    def clear(self) -> None:
        self._items.clear()


INDEXES = AsyncLRU(get_settings().rag_index_cache_size)
SESSIONS = SessionStore()


async def load_cached(index_key: str, user_id: str) -> tuple[RagIndex, bool]:
    """The loaded index and whether it was already in memory. The caller must have checked (in rag_indexes) that the
    key is this user's index; load_index also checks the files' owner on a real load. Raises load_index's errors."""
    cached = index_key in INDEXES
    index = await INDEXES.get(index_key, lambda: load_index(index_key, user_id))
    return index, cached


def forget_index(index_id: uuid.UUID, index_key: str | None = None) -> None:
    """An index was deleted or changed: end its sessions and drop its old files from the cache."""
    SESSIONS.end_for_index(index_id)
    if index_key:
        INDEXES.discard(index_key)


async def sweep_forever() -> None:
    """Started with the app: ends idle sessions even when no request comes in."""
    while True:
        await asyncio.sleep(SWEEP_SECONDS)
        if ended := SESSIONS.sweep():
            log.info("Ended %d idle RAG session(s)", ended)


@contextlib.asynccontextmanager
async def sweeper():
    """Started with the app (app.py): ends idle sessions; at shutdown, also stops running RAG evaluations and judgements."""
    task = asyncio.create_task(sweep_forever())
    try:
        yield
    finally:
        task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await task
        from . import evaluation, judging  # here, not at the top: they import this module

        await evaluation.stop_all()  # running RAG evaluations and judgements stop with the server
        await judging.stop_all()


INSTRUCTIONS = (
    "Answer the question using the numbered context passages below, taken from the user's documents. Cite the "
    "passages you use like [1] or [2][3]. If the context doesn't contain the answer, say so instead of guessing."
)


def _message(question: str, chunks: list[dict]) -> str:
    context = "\n\n".join(f"[{n}] {c['source']}, page {c['page']}:\n{c['text']}" for n, c in enumerate(chunks, 1))
    return f"{INSTRUCTIONS}\n\nContext:\n{context}\n\nQuestion: {question}"


async def ask(session: ChatSession, question: str) -> dict:
    """Retrieves the chunks for the question from the session's index and has the session's model answer from them,
    with the earlier turns for context. Raises the embedders', the retriever's and Gemini's errors (as services.py's)."""
    settings = get_settings()
    started = time.perf_counter()
    chunks = await get_retriever(session.retriever).search(session.index, question, settings.rag_top_k)
    retrieved = time.perf_counter()

    turns = session.history[-settings.rag_history_turns:] if settings.rag_history_turns else []
    contents = []
    for asked, answered in turns:  # earlier turns without their context passages: short, and enough to follow up
        contents.append(types.Content(role="user", parts=[types.Part(text=asked)]))
        contents.append(types.Content(role="model", parts=[types.Part(text=answered)]))
    contents.append(types.Content(role="user", parts=[types.Part(text=_message(question, chunks))]))

    client = get_gemini_client()  # raises LLMNotConfigured without an API key
    async with _gemini_errors("a RAG answer", session.model):
        response = await client.aio.models.generate_content(
            model=session.model, contents=contents, config=types.GenerateContentConfig(system_instruction=session.system_prompt)
        )
    if not response.text:  # e.g. blocked by safety filters
        raise LLMRequestError("The model returned no answer for this question.")
    answered = time.perf_counter()

    session.history.append((question, response.text))
    del session.history[: max(0, len(session.history) - max(settings.rag_history_turns, 1))]
    session.questions += 1
    return {
        "answer": response.text,
        "model": session.model,
        "sources": [{"n": n, **c} for n, c in enumerate(chunks, 1)],
        "timings": {
            "retrieval_ms": round((retrieved - started) * 1000),
            "generation_ms": round((answered - retrieved) * 1000),
            "total_ms": round((answered - started) * 1000),
        },
    }
