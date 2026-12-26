"""RAG Playground: the database rows that record what each user has in object storage (tables from sql-scripts.sql).

- rag_uploads: one row per ZIP uploaded (its key in storage, file name, size, how many files are inside).
- rag_indexes: one row per index built, linked to the upload it came from, with the choices it was built with.
- rag_pipelines: one row per saved pipeline: an index plus the answer model and system prompt.
- rag_eval_runs: one row per uploaded-CSV run of a pipeline: its answers and its evaluations' results (JSONB).

Each function borrows a pooled connection only for its own query, so a long index build never holds one.
"""
import json
import uuid

import asyncpg
from fastapi.encoders import jsonable_encoder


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
    pool: asyncpg.Pool, user_id: uuid.UUID, upload_id: uuid.UUID, index_key: str, settings: dict, found: dict
) -> uuid.UUID:
    """settings: data_type, chunking, chunk_size, chunk_overlap, embedding_model, dimensions, retriever.
    found: documents, chunks, pages, tables, images (what the build found)."""
    async with pool.acquire() as conn:
        return await conn.fetchval(
            """INSERT INTO rag_indexes (user_id, upload_id, index_key, data_type, chunking, chunk_size, chunk_overlap,
                                        embedding_model, dimensions, retriever, document_count, chunk_count,
                                        page_count, table_count, image_count)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING id""",
            user_id, upload_id, index_key,
            settings["data_type"], settings["chunking"], settings["chunk_size"], settings["chunk_overlap"],
            settings["embedding_model"], settings["dimensions"], settings["retriever"],
            found["documents"], found["chunks"], found["pages"], found["tables"], found["images"],
        )


async def get_index(pool: asyncpg.Pool, user_id: uuid.UUID, index_id: uuid.UUID) -> dict | None:
    """This user's index: its storage key, its upload (id and ZIP key), the settings it was built with, its counts,
    and how many other indexes that upload has. None if there's no such index or it isn't this user's."""
    async with pool.acquire() as conn:
        row = await conn.fetchrow(
            """SELECT i.index_key, i.upload_id, u.zip_key, i.data_type, i.chunking, i.chunk_size, i.chunk_overlap,
                      i.embedding_model, i.dimensions, i.retriever, i.document_count, i.chunk_count,
                      i.page_count, i.table_count, i.image_count,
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
                                        embedding_model, dimensions, retriever, document_count, chunk_count,
                                        page_count, table_count, image_count)
               SELECT user_id, upload_id, $3, data_type, chunking, chunk_size, chunk_overlap,
                      embedding_model, dimensions, retriever, document_count, chunk_count,
                      page_count, table_count, image_count
               FROM rag_indexes WHERE id = $1 AND user_id = $2
               RETURNING id""",
            index_id, user_id, new_key,
        )


async def rebuild_index_row(
    pool: asyncpg.Pool, user_id: uuid.UUID, index_id: uuid.UUID, index_key: str, settings: dict, found: dict
) -> bool:
    """Points the row at a rebuilt index (new key, settings and counts), keeping its id. False if it's gone."""
    async with pool.acquire() as conn:
        done = await conn.execute(
            """UPDATE rag_indexes SET index_key = $3, data_type = $4, chunking = $5, chunk_size = $6, chunk_overlap = $7,
                      embedding_model = $8, dimensions = $9, retriever = $10, document_count = $11, chunk_count = $12,
                      page_count = $13, table_count = $14, image_count = $15
               WHERE id = $1 AND user_id = $2""",
            index_id, user_id, index_key,
            settings["data_type"], settings["chunking"], settings["chunk_size"], settings["chunk_overlap"],
            settings["embedding_model"], settings["dimensions"], settings["retriever"],
            found["documents"], found["chunks"], found["pages"], found["tables"], found["images"],
        )
    return done == "UPDATE 1"


async def set_index_retriever(pool: asyncpg.Pool, user_id: uuid.UUID, index_id: uuid.UUID, retriever: str) -> bool:
    async with pool.acquire() as conn:
        done = await conn.execute("UPDATE rag_indexes SET retriever = $3 WHERE id = $1 AND user_id = $2", index_id, user_id, retriever)
    return done == "UPDATE 1"


# --- pipelines ---

_PIPELINE = """
    SELECT p.id, p.name, p.answer_model, p.system_prompt, p.created_at, p.updated_at,
           i.id AS index_id, i.upload_id, i.index_key, i.data_type, i.chunking, i.chunk_size, i.chunk_overlap,
           i.embedding_model, i.dimensions, i.retriever, i.document_count, i.chunk_count,
           i.page_count, i.table_count, i.image_count,
           u.zip_key, u.filename, u.size_bytes, u.file_count
    FROM rag_pipelines p
    JOIN rag_indexes i ON i.id = p.index_id
    JOIN rag_uploads u ON u.id = i.upload_id
"""


def pipeline_dict(row) -> dict:
    """A pipeline in the shape the browser kept it in: { id, name, created_at, updated_at, upload, index, synth }."""
    return {
        "id": row["id"],
        "name": row["name"],
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
        "upload": {"key": row["zip_key"], "filename": row["filename"], "size": row["size_bytes"], "file_count": row["file_count"]},
        "index": {
            "id": row["index_id"],
            "upload_id": row["upload_id"],
            "index_key": row["index_key"],
            **{k: row[k] for k in ("data_type", "chunking", "chunk_size", "chunk_overlap", "embedding_model", "dimensions", "retriever")},
            "documents": row["document_count"],
            "chunks": row["chunk_count"],
            "pages": row["page_count"],
            "tables": row["table_count"],
            "images": row["image_count"],
        },
        "synth": {"model": row["answer_model"], "prompt": row["system_prompt"]},
    }


async def add_pipeline(
    pool: asyncpg.Pool, user_id: uuid.UUID, index_id: uuid.UUID, name: str, answer_model: str, system_prompt: str,
    created_at=None,
) -> uuid.UUID | None:
    """A new pipeline on this user's index. Its id, or None if the index isn't this user's (or is gone)."""
    async with pool.acquire() as conn:
        return await conn.fetchval(
            """INSERT INTO rag_pipelines (user_id, index_id, name, answer_model, system_prompt, created_at, updated_at)
               SELECT $1, id, $3, $4, $5, COALESCE($6, now()), now() FROM rag_indexes WHERE id = $2 AND user_id = $1
               RETURNING id""",
            user_id, index_id, name, answer_model, system_prompt, created_at,
        )


async def get_pipeline(pool: asyncpg.Pool, user_id: uuid.UUID, pipeline_id: uuid.UUID) -> dict | None:
    async with pool.acquire() as conn:
        row = await conn.fetchrow(_PIPELINE + " WHERE p.id = $1 AND p.user_id = $2", pipeline_id, user_id)
    return pipeline_dict(row) if row else None


async def list_pipelines(pool: asyncpg.Pool, user_id: uuid.UUID) -> list[dict]:
    """Newest (most recently changed) first."""
    async with pool.acquire() as conn:
        rows = await conn.fetch(_PIPELINE + " WHERE p.user_id = $1 ORDER BY p.updated_at DESC, p.created_at DESC", user_id)
    return [pipeline_dict(r) for r in rows]


async def update_pipeline(
    pool: asyncpg.Pool, user_id: uuid.UUID, pipeline_id: uuid.UUID, *, name: str | None = None,
    answer_model: str | None = None, system_prompt: str | None = None, index_id: uuid.UUID | None = None,
) -> bool:
    """Changes what's given (None: kept) and marks it updated. False if there's no such pipeline for this user."""
    async with pool.acquire() as conn:
        done = await conn.execute(
            """UPDATE rag_pipelines SET name = COALESCE($3, name), answer_model = COALESCE($4, answer_model),
                      system_prompt = COALESCE($5, system_prompt), index_id = COALESCE($6, index_id), updated_at = now()
               WHERE id = $1 AND user_id = $2""",
            pipeline_id, user_id, name, answer_model, system_prompt, index_id,
        )
    return done == "UPDATE 1"


async def delete_pipeline(pool: asyncpg.Pool, user_id: uuid.UUID, pipeline_id: uuid.UUID) -> bool:
    """Deletes it (its runs go with it). False if there was no such pipeline for this user."""
    async with pool.acquire() as conn:
        done = await conn.execute("DELETE FROM rag_pipelines WHERE id = $1 AND user_id = $2", pipeline_id, user_id)
    return done == "DELETE 1"


async def pipelines_using_index(pool: asyncpg.Pool, index_id: uuid.UUID, except_id: uuid.UUID | None = None) -> int:
    async with pool.acquire() as conn:
        return await conn.fetchval(
            "SELECT count(*) FROM rag_pipelines WHERE index_id = $1 AND ($2::uuid IS NULL OR id <> $2)", index_id, except_id
        )


async def pipeline_names(pool: asyncpg.Pool, user_id: uuid.UUID) -> set[str]:
    async with pool.acquire() as conn:
        return {r["name"] for r in await conn.fetch("SELECT name FROM rag_pipelines WHERE user_id = $1", user_id)}


async def fill_index_counts(pool: asyncpg.Pool, user_id: uuid.UUID, index_id: uuid.UUID, pages, tables, images) -> None:
    """Fills in page/table/image counts the index doesn't have yet (indexes built before they were stored)."""
    async with pool.acquire() as conn:
        await conn.execute(
            """UPDATE rag_indexes SET page_count = COALESCE(page_count, $3), table_count = COALESCE(table_count, $4),
                      image_count = COALESCE(image_count, $5)
               WHERE id = $1 AND user_id = $2""",
            index_id, user_id, pages, tables, images,
        )


# --- eval runs ---

def _json(value) -> str:
    return json.dumps(jsonable_encoder(value))


_RUN_BRIEF = """id, pipeline_id, pipeline, csv_filename, question_count, evaluation_id, judgement_id, retrieval_status,
                judge_status, k, precision_at_k, recall_at_k, judge_score, created_at, finished_at"""


def _run_dict(row) -> dict:
    out = dict(row)
    for key in ("pipeline", "answers", "retrieval", "judgement"):
        if key in out and out[key] is not None:
            out[key] = json.loads(out[key])
    return out


async def add_run(
    pool: asyncpg.Pool, user_id: uuid.UUID, pipeline_id: uuid.UUID, snapshot: dict, csv_filename: str, answers: list[dict]
) -> uuid.UUID:
    async with pool.acquire() as conn:
        return await conn.fetchval(
            """INSERT INTO rag_eval_runs (user_id, pipeline_id, pipeline, csv_filename, question_count, answers)
               VALUES ($1, $2, $3::jsonb, $4, $5, $6::jsonb) RETURNING id""",
            user_id, pipeline_id, _json(snapshot), csv_filename, len(answers), _json(answers),
        )


async def get_run(pool: asyncpg.Pool, user_id: uuid.UUID, run_id: uuid.UUID, full: bool = True) -> dict | None:
    """This user's run: with its answers and both results when full, else only the headline columns."""
    columns = "*" if full else _RUN_BRIEF
    async with pool.acquire() as conn:
        row = await conn.fetchrow(f"SELECT {columns} FROM rag_eval_runs WHERE id = $1 AND user_id = $2", run_id, user_id)
    return _run_dict(row) if row else None


async def list_runs(pool: asyncpg.Pool, user_id: uuid.UUID, pipeline_id: uuid.UUID | None = None) -> list[dict]:
    """Newest first, headline columns only (no answers or results)."""
    async with pool.acquire() as conn:
        rows = await conn.fetch(
            f"""SELECT {_RUN_BRIEF} FROM rag_eval_runs WHERE user_id = $1 AND ($2::uuid IS NULL OR pipeline_id = $2)
                ORDER BY created_at DESC""",
            user_id, pipeline_id,
        )
    return [_run_dict(r) for r in rows]


async def delete_run(pool: asyncpg.Pool, user_id: uuid.UUID, run_id: uuid.UUID) -> bool:
    async with pool.acquire() as conn:
        done = await conn.execute("DELETE FROM rag_eval_runs WHERE id = $1 AND user_id = $2", run_id, user_id)
    return done == "DELETE 1"


# which columns each evaluation of a run uses
_PARTS = {
    "retrieval": ("evaluation_id", "retrieval_status", "retrieval"),
    "judge": ("judgement_id", "judge_status", "judgement"),
}


async def mark_running(pool: asyncpg.Pool, user_id: uuid.UUID, run_id: uuid.UUID, part: str, job_id: uuid.UUID) -> bool:
    """Records that an evaluation ("retrieval" or "judge") of the run started, as job job_id. False: no such run."""
    id_column, status_column, _ = _PARTS[part]
    async with pool.acquire() as conn:
        done = await conn.execute(
            f"UPDATE rag_eval_runs SET {id_column} = $3, {status_column} = 'running' WHERE id = $1 AND user_id = $2",
            run_id, user_id, job_id,
        )
    return done == "UPDATE 1"


async def save_result(pool: asyncpg.Pool, run_id: uuid.UUID, part: str, job_id: uuid.UUID, status: str, data: dict, headline: dict) -> None:
    """Saves a finished evaluation's result into its run, with its headline numbers (k, precision_at_k, recall_at_k;
    or judge_score). Only if the run still points at this job: an older job finishing late doesn't overwrite a newer
    one's result."""
    id_column, status_column, data_column = _PARTS[part]
    sets = ", ".join(f"{name} = ${n}" for n, name in enumerate(headline, 5))
    async with pool.acquire() as conn:
        await conn.execute(
            f"""UPDATE rag_eval_runs SET {status_column} = $3, {data_column} = $4::jsonb{", " + sets if sets else ""}, finished_at = now()
                WHERE id = $1 AND {id_column} = $2""",
            run_id, job_id, status, _json(data), *headline.values(),
        )
