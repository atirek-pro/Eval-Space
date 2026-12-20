"""RAG Playground routes. app.py mounts this router.

POST /rag/upload?filename=docs.zip with the ZIP itself as the request body (no form fields): checked, listed and
stored by data_handling.py, and recorded in the rag_uploads table (records.py). The key comes back for the next
steps, with the files inside the ZIP for step 2's list.

POST /rag/index {key, data_type, chunking, chunk_size, chunk_overlap, embedding_model, retriever}: every choice from
the Create index dialog. Reads the PDFs in that uploaded ZIP (pdf_readers.py), cuts them into chunks (chunkers.py),
embeds them into a FAISS index (embedders.py, faiss_index.py) and stores it in the same bucket, with the settings the
retriever (retrievers.py) needs later; then records it in the rag_indexes table, linked to the upload.

DELETE /rag/indexes/{id}: removes one of the user's indexes: its files in storage, then its rag_indexes row. When it
was its upload's last index, the ZIP and the rag_uploads row go too.

PUT /rag/indexes/{id}: edits one of the user's indexes with new settings. Nothing changed: nothing is done. Only the
retriever changed: it's updated without re-embedding (the FAISS index doesn't depend on it). Anything else changed:
the index is rebuilt from its ZIP into a new folder, the row keeps its id and points at it, and the old files go.

POST /rag/indexes/{id}/duplicate: a copy of one of the user's indexes with its own id: both files copied into a new
folder (no re-embedding) and a new rag_indexes row with the same upload and settings.

/rag/evaluations: RAGAS precision@K and recall@K of a pipeline's retrieval against the user's ground truth
(evaluation.py does the work). POST {index_id, rows: [{question, references}], ks?} starts one in the background
(202); GET /rag/evaluations lists the user's, GET /rag/evaluations/{id} is polled for progress and results,
POST /rag/evaluations/{id}/stop stops one (what's done is kept), DELETE /rag/evaluations/{id} forgets it.

/rag/judgements: LLM-as-a-judge scores of a pipeline's answers with DeepEval, each the mean of several judge runs
(judging.py does the work). GET /rag/judgements/metrics lists the metrics, limits and defaults; POST {rows: [{question,
answer, contexts, expected_answer?}], metrics?, judge_models?, runs?, temperature?, with_reasons?, label?} starts one
in the background (202); then list, get, stop and delete as for evaluations.
"""
import asyncio
import logging
import uuid
from contextlib import contextmanager
from datetime import datetime
from typing import Annotated, Literal

import httpx2
import openai
from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response, status
from google.genai import errors as genai_errors
from pydantic import BaseModel, Field, StringConstraints, field_validator, model_validator

from auth.routes import current_user
from config import get_settings
from eval_features.compare_models.llm import LLMNotConfigured, OpenRouterNotConfigured, get_gemini_client
from eval_features.compare_models.schemas import ModelName
from eval_features.compare_models.schemas import Query as QuestionText  # (fastapi's Query is used above)
from storage import StorageError, StorageNotConfigured, delete_object

from . import evaluation, judging
from .chunkers import get_chunker
from .data_handling import (
    ZipInvalid,
    ZipNotFound,
    ZipTooLarge,
    check_filename,
    list_files,
    load_zip,
    max_zip_bytes,
    pdfs_in_zip,
    read_zip,
    store_zip,
    too_large,
)
from .embedders import get_embedder
from .faiss_index import CHUNKS_FILE, INDEX_FILE, IndexNotFound, RagIndex, build_index, copy_index, save_index, set_retriever
from .pdf_readers import PdfUnreadable, get_reader
from .records import (
    add_index,
    add_upload,
    copy_index_row,
    delete_index,
    find_upload,
    get_index,
    rebuild_index_row,
    set_index_retriever,
)
from .sessions import forget_index, load_cached

log = logging.getLogger(__name__)

router = APIRouter(prefix="/rag", tags=["rag-playground"])


class DocumentFile(BaseModel):
    name: str
    folder: str  # its path inside the ZIP, "" at the top
    type: str  # the extension, e.g. "PDF" ("" when there's none)
    size: int  # unzipped bytes


class ZipUpload(BaseModel):
    id: uuid.UUID  # its row in rag_uploads
    key: str
    filename: str
    size: int
    files: list[DocumentFile]  # what's inside the ZIP


@router.post(
    "/upload",
    status_code=status.HTTP_201_CREATED,
    response_model=ZipUpload,
    summary="Upload a ZIP of documents for the RAG Playground",
    responses={
        400: {"description": "Not a .zip, empty, not a readable ZIP archive, or no files inside"},
        401: {"description": "Not signed in"},
        413: {"description": "Bigger than RAG_MAX_ZIP_MB"},
        502: {"description": "File storage refused the upload or couldn't be reached"},
        503: {"description": "File storage isn't set up on this server"},
    },
)
async def upload_zip(
    request: Request,
    user: Annotated[dict, Depends(current_user)],
    filename: Annotated[str, Query(min_length=1, max_length=200)],
) -> ZipUpload:
    try:
        check_filename(filename)
        if int(request.headers.get("content-length") or 0) > max_zip_bytes():
            raise too_large()
        data = await read_zip(request.stream())
        files = list_files(data)  # before storing, so an unreadable ZIP is never kept
        key = await store_zip(data, filename, str(user["id"]))
        upload_id = await add_upload(request.app.state.pool, user["id"], key, filename, len(data), len(files))
    except ZipInvalid as exc:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, str(exc))
    except ZipTooLarge as exc:
        raise HTTPException(status.HTTP_413_CONTENT_TOO_LARGE, str(exc))
    except StorageNotConfigured:
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, "File storage isn't set up on this server")
    except StorageError:
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, "Couldn't save your file. Try again.")
    return ZipUpload(id=upload_id, key=key, filename=filename, size=len(data), files=files)


MIN_CHUNK, MAX_CHUNK = 100, 8000  # characters, as in the Create index dialog


class IndexSettings(BaseModel):
    data_type: Literal["pdf", "multimodal"]
    chunking: Literal["fixed", "recursive", "semantic"]
    chunk_size: int = Field(ge=MIN_CHUNK, le=MAX_CHUNK)  # characters; the most a chunk holds for "semantic"
    chunk_overlap: int = Field(ge=0)  # characters
    embedding_model: Literal["gemini-embedding-001", "text-embedding-3-small", "text-embedding-3-large"]
    retriever: Literal["vanilla", "hybrid", "rerank"]

    @model_validator(mode="after")
    def overlap_fits(self):
        if self.chunk_overlap * 2 >= self.chunk_size:
            raise ValueError("chunk_overlap must be less than half of chunk_size")
        return self


class IndexRequest(IndexSettings):
    key: str = Field(min_length=1, max_length=300)  # the uploaded ZIP's key, from /rag/upload


class IndexResult(BaseModel):
    id: uuid.UUID  # its row in rag_indexes
    upload_id: uuid.UUID  # the rag_uploads row it was built from
    index_key: str  # where the FAISS index and its chunks are stored
    data_type: str
    chunking: str
    chunk_size: int
    chunk_overlap: int
    embedding_model: str
    dimensions: int  # length of each embedding
    retriever: str
    documents: int  # PDFs read
    pages: int  # pages with something to index
    chunks: int
    tables: int
    images: int


@router.post(
    "/index",
    status_code=status.HTTP_201_CREATED,
    response_model=IndexResult,
    summary="Build a FAISS index from an uploaded ZIP's PDFs and store it",
    responses={
        400: {"description": "No PDFs in the ZIP, too big unzipped, a PDF can't be read, or nothing to index"},
        401: {"description": "Not signed in"},
        404: {"description": "No such upload (in rag_uploads and storage), or not this user's"},
        422: {"description": "A choice is missing or out of range (e.g. overlap not under half the chunk size)"},
        502: {"description": "Gemini, OpenAI (via OpenRouter) or file storage failed"},
        503: {"description": "Gemini, OpenRouter or file storage isn't set up on this server"},
    },
)
async def create_index(request: Request, body: IndexRequest, user: Annotated[dict, Depends(current_user)]) -> IndexResult:
    pool = request.app.state.pool
    with build_errors():
        upload_id = await find_upload(pool, user["id"], body.key)  # checked first: it's quick, the build isn't
        if upload_id is None:
            raise ZipNotFound
        index_key, settings, found = await build_and_save(body.key, body.model_dump(exclude={"key"}), str(user["id"]))
        index_id = await add_index(pool, user["id"], upload_id, index_key, settings, found["documents"], found["chunks"])
    return IndexResult(id=index_id, upload_id=upload_id, index_key=index_key, **{k: settings[k] for k in INDEX_FIELDS}, **found)


INDEX_FIELDS = ("data_type", "chunking", "chunk_size", "chunk_overlap", "embedding_model", "dimensions", "retriever")


async def build_and_save(zip_key: str, choices: dict, user_id: str) -> tuple[str, dict, dict]:
    """Reads the ZIP's PDFs, chunks and embeds them, and stores the FAISS index in a new folder. Returns its key, the
    settings stored with it, and what was found (documents, pages, chunks, tables, images). Raises the errors
    build_errors() turns into responses."""
    pdfs = pdfs_in_zip(await load_zip(zip_key, user_id))
    reader = get_reader(choices["data_type"])
    sections = []
    for name, data in pdfs:
        sections += await reader.read(name, data)
    embedder = get_embedder(choices["embedding_model"])
    chunks = await get_chunker(choices["chunking"], choices["chunk_size"], choices["chunk_overlap"]).chunk(sections, embedder)
    if not chunks:
        raise ZipInvalid("Couldn't find any text in those PDFs. Scanned pages without text can't be read yet.")
    settings = {**choices, "dimensions": embedder.dimensions, "zip_key": zip_key}
    index_key = await save_index(RagIndex(await build_index(chunks, embedder), chunks, settings), user_id)
    found = {
        "documents": len(pdfs),
        "pages": len({(s["source"], s["page"]) for s in sections}),
        "chunks": len(chunks),
        "tables": sum(s["kind"] == "table" for s in sections),
        "images": sum(s["kind"] == "image" for s in sections),
    }
    return index_key, settings, found


@contextmanager
def build_errors():
    """Turns what building an index can raise into the API's error responses."""
    try:
        yield
    except ZipNotFound:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "That upload wasn't found. Upload the ZIP again.")
    except (ZipInvalid, PdfUnreadable) as exc:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, str(exc))
    except LLMNotConfigured:
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, "Gemini isn't set up on this server")
    except OpenRouterNotConfigured:
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, "OpenAI embeddings aren't set up on this server")
    except StorageNotConfigured:
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, "File storage isn't set up on this server")
    except (genai_errors.APIError, httpx2.HTTPError):
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, "Gemini couldn't build the index. Try again.")
    except openai.APIError:
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, "OpenAI couldn't embed your documents. Try again.")
    except StorageError:
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, "File storage failed. Try again.")


async def remove_files(index_key: str) -> None:
    """Deletes an index's two files, best effort (a leftover file is only wasted space)."""
    bucket = get_settings().rag_storage_bucket
    for name in (INDEX_FILE, CHUNKS_FILE):
        try:
            await delete_object(f"{index_key}/{name}", bucket=bucket)
        except (StorageError, StorageNotConfigured):
            log.warning("Couldn't delete %s/%s", index_key, name)


# what makes a rebuild necessary; the retriever only matters when searching
REBUILD_FIELDS = ("data_type", "chunking", "chunk_size", "chunk_overlap", "embedding_model")


class EditedIndex(IndexResult):
    # only known right after a build: left empty when the index wasn't rebuilt
    pages: int | None = None
    tables: int | None = None
    images: int | None = None


class IndexEdit(BaseModel):
    change: Literal["none", "retriever", "rebuilt"]  # what the edit did
    index: EditedIndex


@router.put(
    "/indexes/{index_id}",
    response_model=IndexEdit,
    summary="Edit one of your indexes: rebuilt only when a setting that shapes it changed",
    responses={
        400: {"description": "No PDFs in the ZIP, a PDF can't be read, or nothing to index"},
        401: {"description": "Not signed in"},
        404: {"description": "No such index (or its ZIP), or not this user's"},
        422: {"description": "A choice is missing or out of range"},
        502: {"description": "Gemini, OpenAI (via OpenRouter) or file storage failed; the index is left as it was"},
        503: {"description": "Gemini, OpenRouter or file storage isn't set up on this server"},
    },
)
async def edit_index(
    index_id: uuid.UUID, body: IndexSettings, request: Request, user: Annotated[dict, Depends(current_user)]
) -> IndexEdit:
    pool = request.app.state.pool
    user_id = str(user["id"])
    found = await get_index(pool, user["id"], index_id)
    if found is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "That index wasn't found.")
    wanted = body.model_dump()
    current = {k: found[k] for k in INDEX_FIELDS}
    as_stored = {
        "id": index_id, "upload_id": found["upload_id"], "index_key": found["index_key"],
        "documents": found["document_count"], "chunks": found["chunk_count"],
    }

    if all(wanted[k] == current[k] for k in REBUILD_FIELDS):
        if wanted["retriever"] == current["retriever"]:
            return IndexEdit(change="none", index=EditedIndex(**as_stored, **current))
        try:
            await set_retriever(found["index_key"], user_id, wanted["retriever"])
        except IndexNotFound:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "That index's files weren't found.")
        except StorageNotConfigured:
            raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, "File storage isn't set up on this server")
        except StorageError:
            raise HTTPException(status.HTTP_502_BAD_GATEWAY, "File storage failed. Try again.")
        if not await set_index_retriever(pool, user["id"], index_id, wanted["retriever"]):
            raise HTTPException(status.HTTP_404_NOT_FOUND, "That index wasn't found.")
        forget_index(index_id)  # open chats were searching the old way: they start again with the new retriever
        return IndexEdit(change="retriever", index=EditedIndex(**as_stored, **{**current, "retriever": wanted["retriever"]}))

    # rebuild into a new folder; the old files stay in use until the row points at the new ones
    with build_errors():
        new_key, settings, counts = await build_and_save(found["zip_key"], wanted, user_id)
    try:
        updated = await rebuild_index_row(pool, user["id"], index_id, new_key, settings, counts["documents"], counts["chunks"])
    except BaseException:
        await remove_files(new_key)
        raise
    if not updated:  # deleted while it was being rebuilt
        await remove_files(new_key)
        raise HTTPException(status.HTTP_404_NOT_FOUND, "That index wasn't found.")
    await remove_files(found["index_key"])
    forget_index(index_id, found["index_key"])  # open chats used the old index: they start again with the new one
    return IndexEdit(
        change="rebuilt",
        index=EditedIndex(id=index_id, upload_id=found["upload_id"], index_key=new_key, **{k: settings[k] for k in INDEX_FIELDS}, **counts),
    )


@router.delete(
    "/indexes/{index_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    summary="Delete one of your indexes (and its ZIP, if no other index uses it)",
    responses={
        401: {"description": "Not signed in"},
        404: {"description": "No such index, or not this user's"},
        502: {"description": "File storage failed; nothing was deleted from the database, so it can be retried"},
        503: {"description": "File storage isn't set up on this server"},
    },
)
async def remove_index(index_id: uuid.UUID, request: Request, user: Annotated[dict, Depends(current_user)]) -> Response:
    pool = request.app.state.pool
    found = await get_index(pool, user["id"], index_id)
    if found is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "That index wasn't found.")
    last = found["others"] == 0  # its upload has no other index: the ZIP goes too
    bucket = get_settings().rag_storage_bucket
    try:
        # files first: if storage fails, the rows stay and the delete can simply be tried again
        await delete_object(f"{found['index_key']}/{INDEX_FILE}", bucket=bucket)
        await delete_object(f"{found['index_key']}/{CHUNKS_FILE}", bucket=bucket)
        if last:
            await delete_object(found["zip_key"], bucket=bucket)
    except StorageNotConfigured:
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, "File storage isn't set up on this server")
    except StorageError:
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, "File storage failed. Try again.")
    await delete_index(pool, index_id, found["upload_id"], with_upload=last)
    forget_index(index_id, found["index_key"])  # its chat sessions end; its loaded copy leaves the cache
    return Response(status_code=status.HTTP_204_NO_CONTENT)


class IndexCopy(BaseModel):
    id: uuid.UUID  # the copy's row in rag_indexes
    upload_id: uuid.UUID  # the same upload as the original
    index_key: str  # the copy's own folder in storage


@router.post(
    "/indexes/{index_id}/duplicate",
    status_code=status.HTTP_201_CREATED,
    response_model=IndexCopy,
    summary="Duplicate one of your indexes: its files copied, a new row with its own id",
    responses={
        401: {"description": "Not signed in"},
        404: {"description": "No such index, or not this user's"},
        502: {"description": "File storage failed"},
        503: {"description": "File storage isn't set up on this server"},
    },
)
async def duplicate_index(index_id: uuid.UUID, request: Request, user: Annotated[dict, Depends(current_user)]) -> IndexCopy:
    pool = request.app.state.pool
    found = await get_index(pool, user["id"], index_id)
    if found is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "That index wasn't found.")
    try:
        new_key = await copy_index(found["index_key"], str(user["id"]))
    except IndexNotFound:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "That index's files weren't found.")
    except StorageNotConfigured:
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, "File storage isn't set up on this server")
    except StorageError:
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, "File storage failed. Try again.")
    try:
        new_id = await copy_index_row(pool, user["id"], index_id, new_key)
        if new_id is None:  # the original was deleted meanwhile
            raise HTTPException(status.HTTP_404_NOT_FOUND, "That index wasn't found.")
    except BaseException:
        await remove_files(new_key)  # don't leave the copied files behind without a row
        raise
    return IndexCopy(id=new_id, upload_id=found["upload_id"], index_key=new_key)


def _short(text: str, limit: int = 60) -> str:
    return text if len(text) <= limit else text[: limit - 1].rstrip() + "…"


async def _settled(job, seconds: float = 5.0) -> None:
    """Waits (briefly) for a stopped evaluation's or judgement's task to finish, so the reply shows it stopped."""
    if job.task is not None and not job.task.done():
        await asyncio.wait({job.task}, timeout=seconds)


# --- /rag/evaluations: RAGAS precision@K and recall@K of the retriever (evaluation.py) ---

PlaceText = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=500)]
EVALUATION_NOT_FOUND = "That evaluation wasn't found. Finished evaluations are kept for an hour."


class GroundTruth(BaseModel):
    question: QuestionText
    # where the answer is: "folder/file.pdf#page", or "file.pdf" for any page (the CSV's reference_sources column)
    references: list[PlaceText] = Field(min_length=1, max_length=evaluation.MAX_REFERENCES)

    @field_validator("references")
    @classmethod
    def valid_places(cls, value: list[str]) -> list[str]:
        for text in value:
            try:
                evaluation.parse_place(text)
            except evaluation.BadPlace as exc:
                raise ValueError(str(exc))
        return value


class StartEvaluation(BaseModel):
    index_id: uuid.UUID  # the pipeline's index (rag_indexes.id)
    rows: list[GroundTruth] = Field(min_length=1, max_length=evaluation.MAX_QUESTIONS)
    # RAG_TOP_K if not given
    ks: list[Annotated[int, Field(ge=1, le=evaluation.MAX_K)]] | None = Field(default=None, min_length=1, max_length=evaluation.MAX_KS)


class AtK(BaseModel):
    precision: float | None  # 0 to 1; None: nothing was retrieved
    recall: float | None


class EvaluationSummary(BaseModel):
    at_k: dict[str, AtK]  # by K: the means over the questions evaluated
    evaluated: int
    failed: int  # questions that couldn't be searched
    avg_retrieval_ms: int | None


class Retrieved(BaseModel):
    rank: int
    source: str
    page: int
    kind: str
    score: float
    relevant: bool  # in the question's ground truth


class EvaluationRow(BaseModel):
    question: str
    references: list[str]  # the ground truth, as read ("file.pdf#2", lowercased)
    retrieved: list[Retrieved]  # the top max(ks), best first
    retrieval_ms: int | None
    error: str | None
    scores: dict[str, AtK] | None  # by K; None until done, or when it failed


class EvaluationProgress(BaseModel):
    total: int
    done: int


class EvaluationBrief(BaseModel):
    id: uuid.UUID
    index_id: uuid.UUID
    status: Literal["running", "done", "failed", "stopped"]
    error: str | None
    retriever: str
    ks: list[int]
    progress: EvaluationProgress
    summary: EvaluationSummary
    created_at: datetime
    finished_at: datetime | None


class EvaluationResult(EvaluationBrief):
    rows: list[EvaluationRow]


_EVALUATION_LOOKUP = {401: {"description": "Not signed in"}, 404: {"description": "No such evaluation, or not this user's"}}


@router.post(
    "/evaluations",
    status_code=status.HTTP_202_ACCEPTED,
    response_model=EvaluationResult,
    summary="Measure a pipeline's retrieval with RAGAS: precision@K and recall@K against the user's ground truth",
    responses={
        401: {"description": "Not signed in"},
        404: {"description": "No such index (or its files), or not this user's"},
        409: {"description": "This user already has an evaluation running"},
        422: {"description": "Invalid questions, ground truth or K, or a ground-truth file that isn't in the documents"},
        502: {"description": "File storage failed"},
        503: {"description": "File storage isn't set up on this server"},
    },
)
async def start_evaluation(body: StartEvaluation, request: Request, user: Annotated[dict, Depends(current_user)]) -> dict:
    user_id = str(user["id"])
    if evaluation.EVALUATIONS.running_for(user_id) is not None:
        raise HTTPException(status.HTTP_409_CONFLICT, "An evaluation is already running. Wait for it to finish or stop it.")
    found = await get_index(request.app.state.pool, user["id"], body.index_id)  # ownership comes from the database
    if found is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "That index wasn't found.")
    try:
        index, _ = await load_cached(found["index_key"], user_id)  # loaded once (or reused) for every question
    except IndexNotFound:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "That index's files weren't found.")
    except StorageNotConfigured:
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, "File storage isn't set up on this server")
    except StorageError:
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, "File storage failed. Try again.")

    rows = [
        evaluation.Row(question=r.question, references=list(dict.fromkeys(evaluation.parse_place(t) for t in r.references)))
        for r in body.rows
    ]
    problems = [  # named by question: the caller may send only some of its file's rows
        f'"{file}" (for "{_short(row.question)}") isn\'t in this pipeline\'s documents.'
        for row in rows
        for file in evaluation.unknown_files(row.references, index.chunks)
    ]
    if problems:  # most likely a typo: say so now rather than score it 0
        more = f" (and {len(problems) - 5} more)" if len(problems) > 5 else ""
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, " ".join(problems[:5]) + more)

    ev = evaluation.start(
        evaluation.Evaluation(
            id=uuid.uuid4(),
            user_id=user_id,
            index_id=body.index_id,
            index=index,
            retriever=found["retriever"],  # the index's current retriever, as in the chat
            ks=tuple(sorted(set(body.ks or [get_settings().rag_top_k]))),
            rows=rows,
        )
    )
    return evaluation.as_dict(ev)


@router.get("/evaluations", response_model=list[EvaluationBrief], summary="The user's evaluations, newest first")
async def list_evaluations(user: Annotated[dict, Depends(current_user)]) -> list[dict]:
    return [evaluation.as_dict(ev, with_rows=False) for ev in evaluation.EVALUATIONS.for_user(str(user["id"]))]


@router.get("/evaluations/{evaluation_id}", response_model=EvaluationResult, summary="An evaluation's progress and results", responses=_EVALUATION_LOOKUP)
async def get_evaluation(evaluation_id: uuid.UUID, user: Annotated[dict, Depends(current_user)]) -> dict:
    ev = evaluation.EVALUATIONS.get(evaluation_id, str(user["id"]))
    if ev is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, EVALUATION_NOT_FOUND)
    return evaluation.as_dict(ev)


@router.post("/evaluations/{evaluation_id}/stop", response_model=EvaluationResult, summary="Stop a running evaluation", responses=_EVALUATION_LOOKUP)
async def stop_evaluation(evaluation_id: uuid.UUID, user: Annotated[dict, Depends(current_user)]) -> dict:
    ev = evaluation.EVALUATIONS.get(evaluation_id, str(user["id"]))
    if ev is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, EVALUATION_NOT_FOUND)
    if ev.running:
        evaluation.stop(ev)
        await _settled(ev)
    return evaluation.as_dict(ev)


@router.delete("/evaluations/{evaluation_id}", status_code=status.HTTP_204_NO_CONTENT, summary="Forget an evaluation", responses=_EVALUATION_LOOKUP)
async def delete_evaluation(evaluation_id: uuid.UUID, user: Annotated[dict, Depends(current_user)]) -> Response:
    ev = evaluation.EVALUATIONS.get(evaluation_id, str(user["id"]))
    if ev is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, EVALUATION_NOT_FOUND)
    evaluation.stop(ev)
    await _settled(ev)
    evaluation.EVALUATIONS.remove(ev.id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


# --- /rag/judgements: LLM-as-a-judge with DeepEval, several runs averaged (judging.py) ---

JudgeMetricName = Literal[
    "answer_relevancy", "faithfulness", "contextual_relevancy", "contextual_precision", "contextual_recall",
    "correctness", "answer_quality", "bias", "toxicity",
]
JudgeText = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=20000)]
JudgementLabel = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)]
JUDGEMENT_NOT_FOUND = "That judgement wasn't found. Finished judgements are kept for an hour."


class Answered(BaseModel):
    question: QuestionText
    answer: JudgeText  # the pipeline's answer
    contexts: list[JudgeText] = Field(default_factory=list, max_length=judging.MAX_CONTEXTS)  # the passages it got, in rank order
    expected_answer: JudgeText | None = None  # needed by correctness, contextual precision and contextual recall


class StartJudgement(BaseModel):
    rows: list[Answered] = Field(min_length=1, max_length=judging.MAX_QUESTIONS)
    metrics: list[JudgeMetricName] | None = Field(default=None, min_length=1)  # all of them if not given
    judge_models: list[ModelName] | None = Field(default=None, min_length=1, max_length=judging.MAX_JUDGES)  # GEMINI_MODEL if not given
    runs: int = Field(default=judging.DEFAULT_RUNS, ge=1, le=judging.MAX_RUNS)  # judged this many times each, then averaged
    temperature: float = Field(default=judging.DEFAULT_TEMPERATURE, ge=0.0, le=2.0)  # the judge's; above 0 so runs can differ
    with_reasons: bool = True  # each run explains its score (one more judge call per run)
    label: JudgementLabel | None = None  # e.g. the pipeline's name

    @model_validator(mode="after")
    def not_too_many(self):
        metrics = set(self.metrics or judging.METRICS)
        total = len(self.rows) * len(metrics) * self.runs
        if total > judging.MAX_TOTAL_RUNS:
            raise ValueError(
                f"That's {total} judge runs ({len(self.rows)} questions x {len(metrics)} metrics x {self.runs} runs); "
                f"the limit is {judging.MAX_TOTAL_RUNS}. Use fewer questions, metrics or runs."
            )
        return self


class JudgeMetricInfo(BaseModel):
    name: str
    label: str
    description: str
    needs_contexts: bool
    needs_expected: bool


class JudgingOptions(BaseModel):
    metrics: list[JudgeMetricInfo]
    default_judge_model: str
    default_runs: int
    max_runs: int
    max_judges: int
    max_questions: int
    max_total_runs: int
    default_temperature: float
    threshold: float


class JudgementProgress(BaseModel):
    total_runs: int
    done_runs: int
    questions: int


class JudgeMetricSummary(BaseModel):
    mean: float | None  # over the questions it scored (each question's score being the mean of its runs)
    avg_stdev: float | None  # how much the runs disagreed, on average
    pass_rate: float | None  # share of questions at or above the threshold
    scored: int
    not_applicable: int  # questions without what it needs (passages or an expected answer)
    failed: int


class JudgementSummary(BaseModel):
    overall: float | None  # the mean of the metric means
    threshold: float
    metrics: dict[str, JudgeMetricSummary]


class JudgeRun(BaseModel):
    judge_model: str
    score: float | None
    reason: str | None = None
    error: str | None = None


class JudgeMetricResult(BaseModel):
    applicable: bool
    mean: float | None = None
    stdev: float | None = None
    min: float | None = None
    max: float | None = None
    scored_runs: int | None = None
    runs: list[JudgeRun] | None = None
    error: str | None = None


class JudgementRow(BaseModel):
    question: str
    scores: dict[str, JudgeMetricResult]  # filled in as each metric finishes


class JudgementBrief(BaseModel):
    id: uuid.UUID
    label: str | None
    status: Literal["running", "done", "failed", "stopped"]
    error: str | None
    metrics: list[str]
    judge_models: list[str]
    runs: int
    temperature: float
    progress: JudgementProgress
    summary: JudgementSummary
    created_at: datetime
    finished_at: datetime | None


class JudgementResult(JudgementBrief):
    rows: list[JudgementRow]


_JUDGEMENT_LOOKUP = {401: {"description": "Not signed in"}, 404: {"description": "No such judgement, or not this user's"}}


@router.get("/judgements/metrics", response_model=JudgingOptions, summary="The judge metrics, limits and defaults")
async def judging_options(user: Annotated[dict, Depends(current_user)]) -> JudgingOptions:
    return JudgingOptions(
        metrics=[
            JudgeMetricInfo(name=m.name, label=m.label, description=m.description, needs_contexts=m.needs_contexts, needs_expected=m.needs_expected)
            for m in judging.METRICS.values()
        ],
        default_judge_model=get_settings().gemini_model,
        default_runs=judging.DEFAULT_RUNS,
        max_runs=judging.MAX_RUNS,
        max_judges=judging.MAX_JUDGES,
        max_questions=judging.MAX_QUESTIONS,
        max_total_runs=judging.MAX_TOTAL_RUNS,
        default_temperature=judging.DEFAULT_TEMPERATURE,
        threshold=judging.THRESHOLD,
    )


@router.post(
    "/judgements",
    status_code=status.HTTP_202_ACCEPTED,
    response_model=JudgementResult,
    summary="Judge a pipeline's answers with DeepEval (LLM as a judge, several runs averaged), in the background",
    responses={
        401: {"description": "Not signed in"},
        409: {"description": "This user already has a judgement running"},
        422: {"description": "Invalid questions, metrics, judge models or runs, or too many runs in all"},
        503: {"description": "Gemini isn't set up on this server"},
    },
)
async def start_judgement(body: StartJudgement, user: Annotated[dict, Depends(current_user)]) -> dict:
    user_id = str(user["id"])
    if judging.JUDGEMENTS.running_for(user_id) is not None:
        raise HTTPException(status.HTTP_409_CONFLICT, "A judgement is already running. Wait for it to finish or stop it.")
    try:
        get_gemini_client()  # the judge needs it: say so now rather than fail every run
    except LLMNotConfigured:
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, "Gemini isn't set up on this server")
    chosen = set(body.metrics or judging.METRICS)
    j = judging.start(
        judging.Judgement(
            id=uuid.uuid4(),
            user_id=user_id,
            rows=[judging.Row(question=r.question, answer=r.answer, contexts=list(r.contexts), expected=r.expected_answer) for r in body.rows],
            metrics=tuple(m for m in judging.METRICS if m in chosen),  # always in the same order
            judges=tuple(dict.fromkeys(body.judge_models or [get_settings().gemini_model])),
            runs=body.runs,
            temperature=body.temperature,
            with_reasons=body.with_reasons,
            label=body.label,
        )
    )
    return judging.as_dict(j)


@router.get("/judgements", response_model=list[JudgementBrief], summary="The user's judgements, newest first")
async def list_judgements(user: Annotated[dict, Depends(current_user)]) -> list[dict]:
    return [judging.as_dict(j, with_rows=False) for j in judging.JUDGEMENTS.for_user(str(user["id"]))]


@router.get("/judgements/{judgement_id}", response_model=JudgementResult, summary="A judgement's progress and results", responses=_JUDGEMENT_LOOKUP)
async def get_judgement(judgement_id: uuid.UUID, user: Annotated[dict, Depends(current_user)]) -> dict:
    j = judging.JUDGEMENTS.get(judgement_id, str(user["id"]))
    if j is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, JUDGEMENT_NOT_FOUND)
    return judging.as_dict(j)


@router.post("/judgements/{judgement_id}/stop", response_model=JudgementResult, summary="Stop a running judgement", responses=_JUDGEMENT_LOOKUP)
async def stop_judgement(judgement_id: uuid.UUID, user: Annotated[dict, Depends(current_user)]) -> dict:
    j = judging.JUDGEMENTS.get(judgement_id, str(user["id"]))
    if j is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, JUDGEMENT_NOT_FOUND)
    if j.running:
        judging.stop(j)
        await _settled(j)
    return judging.as_dict(j)


@router.delete("/judgements/{judgement_id}", status_code=status.HTTP_204_NO_CONTENT, summary="Forget a judgement", responses=_JUDGEMENT_LOOKUP)
async def delete_judgement(judgement_id: uuid.UUID, user: Annotated[dict, Depends(current_user)]) -> Response:
    j = judging.JUDGEMENTS.get(judgement_id, str(user["id"]))
    if j is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, JUDGEMENT_NOT_FOUND)
    judging.stop(j)
    await _settled(j)
    judging.JUDGEMENTS.remove(j.id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)
