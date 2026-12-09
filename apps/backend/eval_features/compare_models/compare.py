"""Bring-Your-Own-Data comparison: every question in an uploaded CSV goes to every model, through OpenRouter.

How the calls are run: all (question, model) pairs start together and run in parallel, but a semaphore lets
at most COMPARE_MAX_PARALLEL_CALLS talk to OpenRouter at once; the rest wait their turn. That keeps a run
about as fast as its slowest few calls, instead of the sum of all of them (one after another), without
flooding OpenRouter with hundreds of requests at the same moment and being rate-limited. Each call fails on
its own: a model that errors or times out marks only its own answers, and the rest of the run carries on.
"""
import asyncio
import csv
import io
import logging
import time

import openai

from config import get_settings

from .llm import OpenRouterNotConfigured, get_openrouter_client

log = logging.getLogger(__name__)

# The models "Run on the top models" uses. Only three while we build this out; the full list (25) comes later.
TOP_MODELS = (
    "nvidia/nemotron-3.5-super-vl:free",
    "google/gemma-4-31b-it:free",
    "baidu/ernie-5.5-flash-preview:free",
)

REQUIRED_COLUMN = "question"
MAX_UPLOAD_BYTES = 5 * 1024 * 1024  # same limit as the frontend


class DatasetError(Exception):
    """The uploaded file can't be used. The message says why, in words a user can act on."""


def read_questions(data: bytes) -> list[str]:
    """The non-empty values of the CSV's "question" column (any capitalisation), in file order."""
    if not data.strip():
        raise DatasetError("The file is empty.")
    try:
        text = data.decode("utf-8-sig")  # also drops a UTF-8 byte-order mark
    except UnicodeDecodeError:
        raise DatasetError("The file isn't UTF-8 text. Save it as a UTF-8 CSV and try again.")

    try:
        rows = csv.reader(io.StringIO(text, newline=""))
        header = next(rows, None)
        if not header:
            raise DatasetError("The file is empty.")
        names = [h.strip().lower() for h in header]
        if REQUIRED_COLUMN not in names:
            raise DatasetError(f'No "{REQUIRED_COLUMN}" column found. The first row must name the columns.')
        col = names.index(REQUIRED_COLUMN)
        questions = [row[col].strip() for row in rows if len(row) > col and row[col].strip()]
    except csv.Error:
        raise DatasetError("The file isn't a valid CSV.")

    if not questions:
        raise DatasetError(f'The "{REQUIRED_COLUMN}" column has no questions in it.')
    limit = get_settings().compare_max_questions
    if len(questions) > limit:
        raise DatasetError(f"The file has {len(questions)} questions. The limit is {limit} per run.")
    return questions


def _failure(exc: Exception) -> str:
    """A short, user-facing reason for a failed call. OpenRouter's own message is logged, never returned."""
    if isinstance(exc, openai.RateLimitError):
        return "Rate limited by the provider. Try again later."
    if isinstance(exc, openai.PermissionDeniedError):  # OpenRouter: the provider's moderation flagged the input
        return "The provider declined this question."
    if isinstance(exc, openai.APIStatusError) and exc.status_code == 402:
        return "The OpenRouter account is out of credits."
    if isinstance(exc, openai.NotFoundError):
        return "This model isn't available on OpenRouter."
    if isinstance(exc, openai.BadRequestError):
        return "The model couldn't process this question."
    if isinstance(exc, (openai.APITimeoutError, openai.APIConnectionError)):
        return "Couldn't reach the model in time."
    return "The model failed to answer."


async def _ask(client, gate: asyncio.Semaphore, model: str, question: str) -> dict:
    """One question to one model. Never raises: errors come back in the result."""
    async with gate:
        started = time.perf_counter()
        try:
            response = await client.chat.completions.create(
                model=model, messages=[{"role": "user", "content": question}]
            )
        except openai.AuthenticationError as exc:
            log.warning("OpenRouter refused the API key (model=%s): %s", model, exc)
            return {"model": model, "answer": None, "error": "auth", "latency_ms": None}
        except openai.APIError as exc:
            log.warning("OpenRouter call failed (model=%s): %r", model, exc)
            return {"model": model, "answer": None, "error": _failure(exc), "latency_ms": None}
        latency_ms = round((time.perf_counter() - started) * 1000)

    choice = response.choices[0] if response.choices else None
    answer = choice.message.content if choice and choice.message else None
    if not answer:
        return {"model": model, "answer": None, "error": "The model returned no answer.", "latency_ms": latency_ms}
    return {"model": model, "answer": answer, "error": None, "latency_ms": latency_ms}


async def compare_top_models(questions: list[str], models: tuple[str, ...] = TOP_MODELS) -> dict:
    """Every question to every model, in parallel up to the configured limit. Results keep the file's
    question order, and each question's answers keep the models' order."""
    client = get_openrouter_client()  # raises OpenRouterNotConfigured without a key
    gate = asyncio.Semaphore(get_settings().compare_max_parallel_calls)

    started = time.perf_counter()
    flat = await asyncio.gather(*(_ask(client, gate, m, q) for q in questions for m in models))
    duration_ms = round((time.perf_counter() - started) * 1000)

    if all(r["error"] == "auth" for r in flat):
        raise OpenRouterNotConfigured  # a bad key fails every call: that's a server setup problem
    for r in flat:
        if r["error"] == "auth":
            r["error"] = "The model failed to answer."

    n = len(models)
    failed = sum(1 for r in flat if r["error"])
    return {
        "models": list(models),
        "results": [{"question": q, "answers": flat[i * n:(i + 1) * n]} for i, q in enumerate(questions)],
        "summary": {
            "questions": len(questions),
            "models": n,
            "calls": len(flat),
            "succeeded": len(flat) - failed,
            "failed": failed,
            "duration_ms": duration_ms,
        },
    }


def results_csv(run: dict) -> bytes:
    """The run as a CSV: a "question" column, then one column per model holding its answer (or "[error] reason").
    UTF-8 with a byte-order mark so Excel reads non-English text correctly."""
    out = io.StringIO()
    writer = csv.writer(out, lineterminator=chr(13) + chr(10))
    writer.writerow(["question", *run["models"]])
    for row in run["results"]:
        writer.writerow([row["question"], *(a["answer"] if a["answer"] is not None else f"[error] {a['error']}" for a in row["answers"])])
    return out.getvalue().encode("utf-8-sig")
