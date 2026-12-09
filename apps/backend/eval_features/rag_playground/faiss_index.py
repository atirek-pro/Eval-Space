"""RAG Playground: the FAISS index, and keeping it in Neon Object Storage.

build_index embeds every chunk and adds the vectors to a FAISS IndexFlatIP: exact search by inner product, which is
the cosine similarity because the embedders return unit-length vectors. Row i of the index is chunks[i].

An index is stored as two objects in RAG_STORAGE_BUCKET under <RAG_INDEXES_FOLDER>/<uuid>/, both tagged with the
user's id:
- index.faiss: the FAISS index itself (faiss.serialize_index).
- chunks.json: {"settings": how it was built (data type, chunking, chunk size and overlap, embedding model,
  dimensions, retriever, the ZIP's key), "chunks": the chunks in row order}.
The key handed back is the folder, <RAG_INDEXES_FOLDER>/<uuid>. copy_index duplicates both objects into a new folder
(no re-embedding), for a duplicated index.
"""
import json
import re
import uuid
from dataclasses import dataclass, field

import faiss
import numpy as np

from config import get_settings
from storage import StorageNotFound, get_object, put_object

INDEX_FILE = "index.faiss"
CHUNKS_FILE = "chunks.json"


@dataclass
class RagIndex:
    faiss: faiss.Index
    chunks: list[dict]  # row i of the FAISS index is chunks[i]
    settings: dict  # the user's choices it was built with
    bm25: object = field(default=None, repr=False)  # keyword index for hybrid search, made on first use (retrievers.py)


class IndexNotFound(Exception):
    """No index under that key, or it isn't this user's."""


async def build_index(chunks: list[dict], embedder) -> faiss.Index:
    """Embeds the chunks and puts the vectors in a new FAISS index. Raises the embedder's errors."""
    vectors = await embedder.embed([c["text"] for c in chunks], "document")
    index = faiss.IndexFlatIP(embedder.dimensions)
    index.add(vectors)
    return index


async def save_index(index: RagIndex, user_id: str) -> str:
    """Stores the index and its chunks, and returns the key (folder) they're under. Raises StorageNotConfigured or
    StorageError."""
    settings = get_settings()
    key = f"{settings.rag_indexes_folder}/{uuid.uuid4()}"
    metadata = {"user-id": user_id}
    await put_object(
        f"{key}/{INDEX_FILE}",
        faiss.serialize_index(index.faiss).tobytes(),
        "application/octet-stream",
        metadata,
        bucket=settings.rag_storage_bucket,
    )
    await put_object(
        f"{key}/{CHUNKS_FILE}",
        json.dumps({"settings": index.settings, "chunks": index.chunks}).encode(),
        "application/json",
        metadata,
        bucket=settings.rag_storage_bucket,
    )
    return key


async def _read_files(key: str, user_id: str) -> tuple[bytes, bytes]:
    """The stored index.faiss and chunks.json bytes, after checking the key's shape and that both are this user's.
    Raises IndexNotFound, StorageNotConfigured or StorageError."""
    settings = get_settings()
    if not re.fullmatch(rf"{re.escape(settings.rag_indexes_folder)}/[0-9a-f-]{{36}}", key):
        raise IndexNotFound
    try:
        index_data, index_meta = await get_object(f"{key}/{INDEX_FILE}", bucket=settings.rag_storage_bucket)
        chunks_data, chunks_meta = await get_object(f"{key}/{CHUNKS_FILE}", bucket=settings.rag_storage_bucket)
    except StorageNotFound:
        raise IndexNotFound
    if index_meta.get("user-id") != user_id or chunks_meta.get("user-id") != user_id:
        raise IndexNotFound
    return index_data, chunks_data


async def load_index(key: str, user_id: str) -> RagIndex:
    """The user's stored index. Raises IndexNotFound (also for someone else's), StorageNotConfigured or
    StorageError."""
    index_data, chunks_data = await _read_files(key, user_id)
    stored = json.loads(chunks_data)
    return RagIndex(faiss.deserialize_index(np.frombuffer(index_data, dtype="uint8")), stored["chunks"], stored["settings"])


async def copy_index(key: str, user_id: str) -> str:
    """Copies the user's stored index (both files, same metadata) into a new folder and returns its key. Raises
    IndexNotFound, StorageNotConfigured or StorageError."""
    settings = get_settings()
    index_data, chunks_data = await _read_files(key, user_id)
    new_key = f"{settings.rag_indexes_folder}/{uuid.uuid4()}"
    metadata = {"user-id": user_id}
    await put_object(f"{new_key}/{INDEX_FILE}", index_data, "application/octet-stream", metadata, bucket=settings.rag_storage_bucket)
    await put_object(f"{new_key}/{CHUNKS_FILE}", chunks_data, "application/json", metadata, bucket=settings.rag_storage_bucket)
    return new_key


async def set_retriever(key: str, user_id: str, retriever: str) -> None:
    """Changes the retriever recorded in the stored chunks.json (the FAISS index itself doesn't depend on it). Raises
    IndexNotFound, StorageNotConfigured or StorageError."""
    settings = get_settings()
    if not re.fullmatch(rf"{re.escape(settings.rag_indexes_folder)}/[0-9a-f-]{{36}}", key):
        raise IndexNotFound
    try:
        data, meta = await get_object(f"{key}/{CHUNKS_FILE}", bucket=settings.rag_storage_bucket)
    except StorageNotFound:
        raise IndexNotFound
    if meta.get("user-id") != user_id:
        raise IndexNotFound
    stored = json.loads(data)
    stored["settings"]["retriever"] = retriever
    await put_object(f"{key}/{CHUNKS_FILE}", json.dumps(stored).encode(), "application/json", {"user-id": user_id}, bucket=settings.rag_storage_bucket)
