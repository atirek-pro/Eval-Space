import re
import uuid
from pathlib import PurePosixPath
from typing import Annotated
from urllib.parse import unquote

from fastapi import APIRouter, Depends, HTTPException, Query, status

from auth.routes import current_user
from config import get_settings
from storage import StorageError, StorageNotConfigured, StorageNotFound, download_link, get_object, head_object, put_object

from .compare import MAX_UPLOAD_BYTES, TOP_MODELS, DatasetError, compare_top_models, read_questions, results_csv
from .llm import LLMNotConfigured, OpenRouterNotConfigured
from .schemas import CompareRequest, CompareResponse, DownloadLink, ModelList, QueryRequest, QueryResponse
from .services import LLMBusy, LLMRequestError, LLMUnavailable, ask_model, list_models

router = APIRouter(prefix="/eval", tags=["eval-features"])

_ERRORS = {
    400: {"description": "Google refused the request"},
    401: {"description": "Not signed in"},
    429: {"description": "Gemini rate limit or quota reached"},
    502: {"description": "Gemini unreachable or failed"},
    503: {"description": "Gemini isn't set up on this server"},
}


async def _call(coro):
    """Runs a Gemini call and turns its errors into HTTP responses."""
    try:
        return await coro
    except LLMNotConfigured:
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, "The Gemini model isn't set up on this server")
    except LLMRequestError as exc:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, str(exc))
    except LLMBusy:
        raise HTTPException(status.HTTP_429_TOO_MANY_REQUESTS, "Gemini is busy right now. Try again shortly.")
    except LLMUnavailable:
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, "Couldn't reach Gemini. Try again.")


@router.get("/models", response_model=ModelList, summary="List Gemini models", responses=_ERRORS)
async def get_models(user: Annotated[dict, Depends(current_user)]):
    """Every Gemini model this server's API key can use. `can_query` marks the ones /eval/query accepts.
    Cached for 10 minutes. Signed-in users only."""
    return {"models": await _call(list_models())}


@router.post(
    "/query",
    response_model=QueryResponse,
    summary="Ask a Gemini model",
    responses=_ERRORS,
)
async def query_model(body: QueryRequest, user: Annotated[dict, Depends(current_user)]):
    """Sends the query to a Gemini model and returns its answer. Signed-in users only."""
    return await _call(ask_model(body.query, body.model))


# --- Bring-Your-Own-Data comparison runs. Datasets are uploaded by the frontend (its /api/datasets route) to
# Neon Object Storage; a run reads one from there and writes its results back next to it.
_ID = r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"

_STORAGE_ERRORS = {
    503: {"description": "OpenRouter or file storage isn't set up on this server"},
    502: {"description": "File storage refused the request or couldn't be reached"},
}


# Files sit directly in their folder: <folder>/<uuid>.csv. Who owns one is recorded on the file itself (metadata
# "user-id", set by the frontend's upload route for datasets and by this API for results) and checked here, so the
# backend doesn't need to know the folder names, and nobody can use another user's files.
_KEY = re.compile(rf"[A-Za-z0-9._-]+/{_ID}\.csv")


def _valid_key(key: str) -> bool:
    return _KEY.fullmatch(key) is not None and ".." not in key


def _owned_by(metadata: dict[str, str], user: dict, kind: str) -> bool:
    return metadata.get("user-id") == str(user["id"]) and metadata.get("kind") == kind


def _storage_http_error(exc: Exception) -> HTTPException:
    if isinstance(exc, StorageNotConfigured):
        return HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, "File storage isn't set up on this server")
    return HTTPException(status.HTTP_502_BAD_GATEWAY, "Couldn't reach file storage. Try again.")


@router.post(
    "/compare/top-models",
    response_model=CompareResponse,
    summary="Run an uploaded dataset on the top models, or on the models given (OpenRouter), and save the results CSV",
    responses={
        400: {"description": "The stored file isn't a usable CSV (no question column, too many questions, …)"},
        422: {"description": "Bad request body, e.g. a model id that isn't an OpenRouter id, or more than 25 models"},
        401: {"description": "Not signed in"},
        403: {"description": "The dataset isn't one of this user's uploads"},
        404: {"description": "No dataset stored under that key"},
        **_STORAGE_ERRORS,
    },
)
async def compare_on_top_models(body: CompareRequest, user: Annotated[dict, Depends(current_user)]):
    """Reads the user's uploaded CSV from storage (`dataset_key`, as returned by the upload), sends every question
    to every model in `models` (up to 25 OpenRouter ids, e.g. a Benchmarks domain's top models; duplicates are
    dropped) or, without it, in the server's top-models list, in parallel (up to COMPARE_MAX_PARALLEL_CALLS calls at once), writes a
    results CSV (question, then one answer column per model) to <RESULTS_FOLDER>/<run id>.csv in the same
    bucket, and returns the answers plus where the results are. A model that fails marks only its own answers with
    an error. Signed-in users only, and only their own datasets."""
    settings = get_settings()
    if not _valid_key(body.dataset_key):
        raise HTTPException(status.HTTP_403_FORBIDDEN, "That dataset isn't one of your uploads.")
    try:
        data, metadata = await get_object(body.dataset_key)
    except StorageNotFound:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "That dataset no longer exists. Upload it again.")
    except (StorageNotConfigured, StorageError) as exc:
        raise _storage_http_error(exc)
    if not _owned_by(metadata, user, "dataset"):
        raise HTTPException(status.HTTP_403_FORBIDDEN, "That dataset isn't one of your uploads.")
    if len(data) > MAX_UPLOAD_BYTES:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "The dataset is over 5 MB.")
    try:
        questions = read_questions(data)
    except DatasetError as exc:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, str(exc))

    try:
        models = tuple(dict.fromkeys(body.models)) if body.models else TOP_MODELS
        run = await compare_top_models(questions, models)
    except OpenRouterNotConfigured:
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, "OpenRouter isn't set up on this server")

    run_id = str(uuid.uuid4())
    result_key = f"{settings.results_folder.strip('/')}/{run_id}.csv"
    stem = PurePosixPath(unquote(metadata.get("original-filename", "dataset.csv"))).stem or "dataset"
    result_filename = f"{stem}-comparison.csv"
    try:
        await put_object(
            result_key, results_csv(run), "text/csv; charset=utf-8",
            {"user-id": str(user["id"]), "kind": "results", "dataset-key": body.dataset_key,
             "models": ",".join(run["models"]), "download-name": result_filename},
        )
    except (StorageNotConfigured, StorageError) as exc:
        raise _storage_http_error(exc)
    return {**run, "run_id": run_id, "result_key": result_key, "result_filename": result_filename}


@router.get(
    "/compare/results/download",
    response_model=DownloadLink,
    summary="Get a short-lived download link for a comparison's results CSV",
    responses={401: {"description": "Not signed in"}, 403: {"description": "Not one of this user's results"}, **_STORAGE_ERRORS},
)
async def results_download_link(
    user: Annotated[dict, Depends(current_user)],
    key: Annotated[str, Query(max_length=300, description="result_key from the comparison run")],
    filename: Annotated[str, Query(max_length=200)] = "comparison.csv",
):
    """A signed link straight to the results file in storage, valid for DOWNLOAD_LINK_SECONDS. Only for the
    user's own results."""
    settings = get_settings()
    if not _valid_key(key):
        raise HTTPException(status.HTTP_403_FORBIDDEN, "Those results aren't yours.")
    try:
        metadata = await head_object(key)
    except StorageNotFound:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Those results no longer exist.")
    except (StorageNotConfigured, StorageError) as exc:
        raise _storage_http_error(exc)
    if not _owned_by(metadata, user, "results"):
        raise HTTPException(status.HTTP_403_FORBIDDEN, "Those results aren't yours.")
    name = filename if filename.lower().endswith(".csv") else f"{filename}.csv"
    try:
        url = download_link(key, name, settings.download_link_seconds)
    except StorageNotConfigured as exc:
        raise _storage_http_error(exc)
    return {"url": url, "expires_in": settings.download_link_seconds}
