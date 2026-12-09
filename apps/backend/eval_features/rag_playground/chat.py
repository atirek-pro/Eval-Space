"""RAG Playground chat: the API for talking to a pipeline (sessions.py does the work).

POST   /rag/sessions                     start a session: checks the index is the user's and loads it (from the cache
                                         when it's there), so the first question doesn't wait for the download
POST   /rag/sessions/{id}/messages       ask a question: retrieve from the loaded index, answer with the session's model
DELETE /rag/sessions/{id}                end it ("New chat", leaving the chat screen)

A session that ended (by the user, after RAG_SESSION_IDLE_MINUTES without a question, or because its index was
deleted or changed) answers 404 "session_ended"; the frontend then starts a new one and asks again.
"""
import time
import uuid
from typing import Annotated, Literal

import httpx2
import openai
from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from fastapi.responses import JSONResponse
from google.genai import errors as genai_errors
from pydantic import BaseModel, StringConstraints

from auth.routes import current_user
from config import get_settings
from eval_features.compare_models.llm import LLMNotConfigured, OpenRouterNotConfigured
from eval_features.compare_models.schemas import ModelName, Query
from eval_features.compare_models.services import LLMBusy, LLMRequestError, LLMUnavailable
from storage import StorageError, StorageNotConfigured

from .faiss_index import IndexNotFound
from .records import get_index
from .sessions import SESSIONS, ChatSession, ask, load_cached

router = APIRouter(prefix="/rag/sessions", tags=["rag-playground"])

SystemPrompt = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=4000)]
SESSION_ENDED = "This chat session has ended. Start a new one."


class StartSession(BaseModel):
    index_id: uuid.UUID  # the pipeline's index (rag_indexes.id)
    answer_model: ModelName  # a Gemini model id, as listed by /eval/models
    system_prompt: SystemPrompt


class SessionInfo(BaseModel):
    session_id: uuid.UUID
    index_id: uuid.UUID
    answer_model: str
    retriever: str
    chunks: int  # in the loaded index
    idle_minutes: int  # the session ends after this long without a question
    index_cached: bool  # the index was already in memory (no download)
    load_ms: int  # how long getting the index ready took


class Question(BaseModel):
    question: Query


class Source(BaseModel):
    n: int  # the [n] the answer cites
    source: str  # file inside the ZIP
    page: int
    kind: str  # text, table or image
    text: str
    score: float


class Timings(BaseModel):
    retrieval_ms: int  # embedding the question and searching (plus re-ranking)
    generation_ms: int  # the answer model
    total_ms: int


class Reply(BaseModel):
    answer: str
    model: str
    sources: list[Source]
    timings: Timings


class Ended(BaseModel):
    detail: str
    code: Literal["session_ended"]


@router.post(
    "",
    status_code=status.HTTP_201_CREATED,
    response_model=SessionInfo,
    summary="Start a chat session with a pipeline: its index is loaded once and kept for every question",
    responses={
        401: {"description": "Not signed in"},
        404: {"description": "No such index (or its files), or not this user's"},
        422: {"description": "Missing or invalid model or system prompt"},
        502: {"description": "File storage failed"},
        503: {"description": "File storage isn't set up on this server"},
    },
)
async def start_session(body: StartSession, request: Request, user: Annotated[dict, Depends(current_user)]) -> SessionInfo:
    found = await get_index(request.app.state.pool, user["id"], body.index_id)  # ownership comes from the database
    if found is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "That index wasn't found.")
    started = time.perf_counter()
    try:
        index, cached = await load_cached(found["index_key"], str(user["id"]))
    except IndexNotFound:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "That index's files weren't found.")
    except StorageNotConfigured:
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, "File storage isn't set up on this server")
    except StorageError:
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, "File storage failed. Try again.")
    session = ChatSession(
        id=uuid.uuid4(),
        user_id=str(user["id"]),
        index_id=body.index_id,
        index=index,
        retriever=found["retriever"],  # the index's current retriever (an edit may have changed it)
        model=body.answer_model,
        system_prompt=body.system_prompt,
    )
    SESSIONS.add(session)
    return SessionInfo(
        session_id=session.id,
        index_id=body.index_id,
        answer_model=session.model,
        retriever=session.retriever,
        chunks=len(index.chunks),
        idle_minutes=get_settings().rag_session_idle_minutes,
        index_cached=cached,
        load_ms=round((time.perf_counter() - started) * 1000),
    )


@router.post(
    "/{session_id}/messages",
    response_model=Reply,
    summary="Ask a question in a chat session",
    responses={
        400: {"description": "The model refused the request or gave no answer"},
        401: {"description": "Not signed in"},
        404: {"model": Ended, "description": "The session ended (or isn't this user's): start a new one"},
        429: {"description": "The model's rate limit or quota was hit"},
        502: {"description": "Gemini or OpenAI couldn't be reached or failed"},
        503: {"description": "Gemini or OpenRouter isn't set up on this server"},
    },
)
async def send_message(
    session_id: uuid.UUID, body: Question, user: Annotated[dict, Depends(current_user)]
) -> Reply | Response:
    session = SESSIONS.get(session_id, str(user["id"]))
    if session is None:
        return _ended()
    async with session.lock:  # questions in one session are answered in order
        try:
            return Reply(**await ask(session, body.question))
        except LLMRequestError as exc:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, str(exc))
        except LLMBusy:
            raise HTTPException(status.HTTP_429_TOO_MANY_REQUESTS, "The model is busy (rate limit reached). Try again shortly.")
        except LLMNotConfigured:
            raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, "Gemini isn't set up on this server")
        except OpenRouterNotConfigured:
            raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, "OpenAI embeddings aren't set up on this server")
        except (LLMUnavailable, genai_errors.APIError, httpx2.HTTPError):
            raise HTTPException(status.HTTP_502_BAD_GATEWAY, "Gemini couldn't answer. Try again.")
        except openai.APIError:
            raise HTTPException(status.HTTP_502_BAD_GATEWAY, "OpenAI couldn't embed your question. Try again.")


@router.delete(
    "/{session_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    summary="End a chat session",
    responses={401: {"description": "Not signed in"}, 404: {"model": Ended, "description": "Already ended, or not this user's"}},
)
async def end_session(session_id: uuid.UUID, user: Annotated[dict, Depends(current_user)]) -> Response:
    if not SESSIONS.end(session_id, str(user["id"])):
        return _ended()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


def _ended() -> Response:
    """404 with a code the frontend can recognise, to start a new session and ask again."""
    return JSONResponse({"detail": SESSION_ENDED, "code": "session_ended"}, status_code=status.HTTP_404_NOT_FOUND)
