-- The app's schema. Safe to run again on an existing database: it only adds what is missing.

CREATE TABLE IF NOT EXISTS users (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    full_name     TEXT NOT NULL,
    email         TEXT NOT NULL UNIQUE,
    password_hash TEXT,  -- NULL for accounts that sign in only with Google or GitHub
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- databases created before Google and GitHub sign-in had password_hash NOT NULL
ALTER TABLE users ALTER COLUMN password_hash DROP NOT NULL;

CREATE TABLE IF NOT EXISTS refresh_tokens (
    session_id UUID PRIMARY KEY,
    user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at TIMESTAMPTZ NOT NULL,
    revoked_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS refresh_tokens_user_id_idx ON refresh_tokens (user_id);

-- A Google or GitHub account linked to a user. provider_user_id is the provider's own stable id for the
-- person (Google's "sub", GitHub's numeric id), which never changes even when their email does.
CREATE TABLE IF NOT EXISTS oauth_accounts (
    provider         TEXT NOT NULL CHECK (provider IN ('google', 'github')),
    provider_user_id TEXT NOT NULL,
    user_id          UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (provider, provider_user_id)
);

CREATE INDEX IF NOT EXISTS oauth_accounts_user_id_idx ON oauth_accounts (user_id);

-- Sign-in attempts for rate limiting (see auth/rate_limit.py). Failed attempts stay for the lockout window,
-- successful ones are deleted, and old rows are pruned by the app, so the table stays small.
CREATE TABLE IF NOT EXISTS signin_attempts (
    id           BIGSERIAL PRIMARY KEY,
    email        TEXT NOT NULL,  -- lowercased, whether or not an account exists
    ip           TEXT NOT NULL,
    attempted_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS signin_attempts_email_idx ON signin_attempts (email, attempted_at);
CREATE INDEX IF NOT EXISTS signin_attempts_ip_idx ON signin_attempts (ip, attempted_at);
CREATE INDEX IF NOT EXISTS signin_attempts_attempted_at_idx ON signin_attempts (attempted_at);

-- RAG Playground: a ZIP of documents a user uploaded (POST /rag/upload). The ZIP itself lives in object storage
-- (RAG_STORAGE_BUCKET); zip_key is its path there, e.g. uploads/<uuid>.zip.
CREATE TABLE IF NOT EXISTS rag_uploads (
    id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    zip_key    TEXT NOT NULL UNIQUE,
    filename   TEXT NOT NULL,                             -- the name the user's file had
    size_bytes BIGINT NOT NULL CHECK (size_bytes > 0),
    file_count INTEGER NOT NULL CHECK (file_count >= 0),  -- files listed inside the ZIP
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS rag_uploads_user_id_idx ON rag_uploads (user_id, created_at DESC);

-- RAG Playground: a FAISS index built from one of those uploads (POST /rag/index), with the choices it was built
-- with. The index lives in object storage too; index_key is its folder there, e.g. indexes/<uuid> (holding
-- index.faiss and chunks.json). Deleting the upload or the user deletes their indexes' rows.
CREATE TABLE IF NOT EXISTS rag_indexes (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    upload_id       UUID NOT NULL REFERENCES rag_uploads(id) ON DELETE CASCADE,
    index_key       TEXT NOT NULL UNIQUE,
    data_type       TEXT NOT NULL CHECK (data_type IN ('pdf', 'multimodal')),
    chunking        TEXT NOT NULL CHECK (chunking IN ('fixed', 'recursive', 'semantic')),
    chunk_size      INTEGER NOT NULL CHECK (chunk_size BETWEEN 100 AND 8000),
    chunk_overlap   INTEGER NOT NULL CHECK (chunk_overlap >= 0 AND chunk_overlap * 2 < chunk_size),
    embedding_model TEXT NOT NULL,                         -- e.g. gemini-embedding-001, text-embedding-3-small
    dimensions      INTEGER NOT NULL CHECK (dimensions > 0),
    retriever       TEXT NOT NULL CHECK (retriever IN ('vanilla', 'hybrid', 'rerank')),
    document_count  INTEGER NOT NULL DEFAULT 0,            -- PDFs read
    chunk_count     INTEGER NOT NULL DEFAULT 0,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS rag_indexes_user_id_idx ON rag_indexes (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS rag_indexes_upload_id_idx ON rag_indexes (upload_id);

-- RAG Playground: what an index build found (pages, tables, images). Known only right after a build, so NULL for
-- indexes built before these columns existed.
ALTER TABLE rag_indexes ADD COLUMN IF NOT EXISTS page_count  INTEGER;
ALTER TABLE rag_indexes ADD COLUMN IF NOT EXISTS table_count INTEGER;
ALTER TABLE rag_indexes ADD COLUMN IF NOT EXISTS image_count INTEGER;

-- RAG Playground: a saved pipeline: an index (and through it the upload it was built from) plus the answer model and
-- system prompt that answer questions from it. Older pipelines can share an index (index_id isn't unique). Deleting
-- the index or the user deletes the pipeline.
CREATE TABLE IF NOT EXISTS rag_pipelines (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id       UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    index_id      UUID NOT NULL REFERENCES rag_indexes(id) ON DELETE CASCADE,
    name          TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
    answer_model  TEXT NOT NULL,
    system_prompt TEXT NOT NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS rag_pipelines_user_idx ON rag_pipelines (user_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS rag_pipelines_index_idx ON rag_pipelines (index_id);

-- RAG Playground: one run of an uploaded CSV of questions through a pipeline (POST /rag/runs): its answers, and the
-- results of its retrieval evaluation (RAGAS precision@K / recall@K) and answer judgement (DeepEval LLM judge), saved
-- by the backend when each finishes. pipeline is a snapshot of what the run used (name, answer model, system prompt,
-- index settings), since those can change afterwards. Deleting the pipeline deletes its runs.
CREATE TABLE IF NOT EXISTS rag_eval_runs (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id          UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    pipeline_id      UUID NOT NULL REFERENCES rag_pipelines(id) ON DELETE CASCADE,
    pipeline         JSONB NOT NULL,
    csv_filename     TEXT NOT NULL,
    question_count   INTEGER NOT NULL CHECK (question_count > 0),
    answers          JSONB NOT NULL,   -- per question: number, question, expected answer, reference sources, answer, sources, timings, error
    evaluation_id    UUID,             -- the running jobs' ids (they run in the server's memory)
    judgement_id     UUID,
    retrieval_status TEXT CHECK (retrieval_status IN ('running', 'done', 'failed', 'stopped')),  -- NULL: not measured
    judge_status     TEXT CHECK (judge_status IN ('running', 'done', 'failed', 'stopped')),      -- NULL: not judged
    retrieval        JSONB,            -- the finished evaluation, every question included, and the index's documents
    judgement        JSONB,            -- the finished judgement, every question, run and reason included
    k                INTEGER,          -- headline numbers, for lists and trends without reading the JSON
    precision_at_k   REAL,
    recall_at_k      REAL,
    judge_score      REAL,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    finished_at      TIMESTAMPTZ       -- when the last of its evaluations finished
);

CREATE INDEX IF NOT EXISTS rag_eval_runs_pipeline_idx ON rag_eval_runs (pipeline_id, created_at DESC);
CREATE INDEX IF NOT EXISTS rag_eval_runs_user_idx ON rag_eval_runs (user_id, created_at DESC);
