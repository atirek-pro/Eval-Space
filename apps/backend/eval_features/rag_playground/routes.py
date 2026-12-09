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
"""
import logging
import uuid
from contextlib import contextmanager
from typing import Annotated, Literal

import httpx2
import openai
from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response, status
from google.genai import errors as genai_errors
from pydantic import BaseModel, Field, model_validator

from auth.routes import current_user
from config import get_settings
from eval_features.compare_models.llm import LLMNotConfigured, OpenRouterNotConfigured
from storage import StorageError, StorageNotConfigured, delete_object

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
from .sessions import forget_index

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
