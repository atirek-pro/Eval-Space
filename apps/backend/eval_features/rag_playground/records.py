"""RAG Playground: the database rows that record what each user has in object storage (tables from sql-scripts.sql).

- rag_uploads: one row per ZIP uploaded (its key in storage, file name, size, how many files are inside).
- rag_indexes: one row per index built, linked to the upload it came from, with the choices it was built with.

Each function borrows a pooled connection only for its own query, so a long index build never holds one.
"""
import uuid

import asyncpg


async def add_upload(pool: asyncpg.Pool, user_id: uuid.UUID, zip_key: str, filename: str, size: int, file_count: int) -> uuid.UUID:
    async with pool.acquire() as conn:
        return await conn.fetchval(
            """INSERT INTO rag_uploads (user_id, zip_key, filename, size_bytes, file_count)
               VALUES ($1, $2, $3, $4, $5) RETURNING id""",
            user_id, zip_key, filename, size, file_count,
        )


async def find_upload(pool: asyncpg.Pool, user_id: uuid.UUID, zip_key: str) -> uuid.UUID | None:
    """The id of this user's upload with that key, or None (no such upload, or someone else's)."""
    async with pool.acquire() as conn:
        return await conn.fetchval("SELECT id FROM rag_uploads WHERE zip_key = $1 AND user_id = $2", zip_key, user_id)


async def add_index(
    pool: asyncpg.Pool, user_id: uuid.UUID, upload_id: uuid.UUID, index_key: str, settings: dict, documents: int, chunks: int
) -> uuid.UUID:
    """settings: data_type, chunking, chunk_size, chunk_overlap, embedding_model, dimensions, retriever."""
    async with pool.acquire() as conn:
        return await conn.fetchval(
            """INSERT INTO rag_indexes (user_id, upload_id, index_key, data_type, chunking, chunk_size, chunk_overlap,
                                        embedding_model, dimensions, retriever, document_count, chunk_count)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id""",
            user_id, upload_id, index_key,
            settings["data_type"], settings["chunking"], settings["chunk_size"], settings["chunk_overlap"],
            settings["embedding_model"], settings["dimensions"], settings["retriever"],
            documents, chunks,
        )


async def get_index(pool: asyncpg.Pool, user_id: uuid.UUID, index_id: uuid.UUID) -> dict | None:
    """This user's index: its storage key, its upload (id and ZIP key), the settings it was built with, its counts,
    and how many other indexes that upload has. None if there's no such index or it isn't this user's."""
    async with pool.acquire() as conn:
        row = await conn.fetchrow(
            """SELECT i.index_key, i.upload_id, u.zip_key, i.data_type, i.chunking, i.chunk_size, i.chunk_overlap,
                      i.embedding_model, i.dimensions, i.retriever, i.document_count, i.chunk_count,
                      (SELECT count(*) FROM rag_indexes o WHERE o.upload_id = i.upload_id AND o.id <> i.id) AS others
               FROM rag_indexes i JOIN rag_uploads u ON u.id = i.upload_id
               WHERE i.id = $1 AND i.user_id = $2""",
            index_id, user_id,
        )
    return dict(row) if row else None


async def delete_index(pool: asyncpg.Pool, index_id: uuid.UUID, upload_id: uuid.UUID, with_upload: bool) -> None:
    """Deletes the index row, and its upload row too when with_upload (its last index), in one transaction."""
    async with pool.acquire() as conn, conn.transaction():
        await conn.execute("DELETE FROM rag_indexes WHERE id = $1", index_id)
        if with_upload:
            await conn.execute("DELETE FROM rag_uploads WHERE id = $1", upload_id)


async def copy_index_row(pool: asyncpg.Pool, user_id: uuid.UUID, index_id: uuid.UUID, new_key: str) -> uuid.UUID | None:
    """A new rag_indexes row with the same upload, settings and counts as this user's index, under new_key. Its id,
    or None if there's no such index (or it isn't this user's)."""
    async with pool.acquire() as conn:
        return await conn.fetchval(
            """INSERT INTO rag_indexes (user_id, upload_id, index_key, data_type, chunking, chunk_size, chunk_overlap,
                                        embedding_model, dimensions, retriever, document_count, chunk_count)
               SELECT user_id, upload_id, $3, data_type, chunking, chunk_size, chunk_overlap,
                      embedding_model, dimensions, retriever, document_count, chunk_count
               FROM rag_indexes WHERE id = $1 AND user_id = $2
               RETURNING id""",
            index_id, user_id, new_key,
        )


async def rebuild_index_row(
    pool: asyncpg.Pool, user_id: uuid.UUID, index_id: uuid.UUID, index_key: str, settings: dict, documents: int, chunks: int
) -> bool:
    """Points the row at a rebuilt index (new key, settings and counts), keeping its id. False if it's gone."""
    async with pool.acquire() as conn:
        done = await conn.execute(
            """UPDATE rag_indexes SET index_key = $3, data_type = $4, chunking = $5, chunk_size = $6, chunk_overlap = $7,
                      embedding_model = $8, dimensions = $9, retriever = $10, document_count = $11, chunk_count = $12
               WHERE id = $1 AND user_id = $2""",
            index_id, user_id, index_key,
            settings["data_type"], settings["chunking"], settings["chunk_size"], settings["chunk_overlap"],
            settings["embedding_model"], settings["dimensions"], settings["retriever"],
            documents, chunks,
        )
    return done == "UPDATE 1"


async def set_index_retriever(pool: asyncpg.Pool, user_id: uuid.UUID, index_id: uuid.UUID, retriever: str) -> bool:
    async with pool.acquire() as conn:
        done = await conn.execute("UPDATE rag_indexes SET retriever = $3 WHERE id = $1 AND user_id = $2", index_id, user_id, retriever)
    return done == "UPDATE 1"
