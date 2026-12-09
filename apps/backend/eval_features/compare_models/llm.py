"""LLM clients, each created on first use and shared by every request (they keep their HTTP connections open),
then closed when the app shuts down. API keys come only from settings (backend/.env).

- Gemini, through Google's official Gen AI SDK (google-genai): GEMINI_API_KEY.
- OpenRouter, through the official OpenAI SDK (OpenRouter's API is OpenAI-compatible): OPENROUTER_API_KEY.
"""
from functools import lru_cache

from google import genai
from google.genai import types
from openai import AsyncOpenAI

from config import get_settings


class LLMNotConfigured(Exception):
    """GEMINI_API_KEY isn't set."""


class OpenRouterNotConfigured(Exception):
    """OPENROUTER_API_KEY isn't set, or OpenRouter rejected it."""


@lru_cache
def get_gemini_client() -> genai.Client:
    settings = get_settings()
    if not settings.gemini_api_key:
        raise LLMNotConfigured
    return genai.Client(
        api_key=settings.gemini_api_key,
        http_options=types.HttpOptions(timeout=settings.gemini_timeout_seconds * 1000),  # milliseconds
    )


@lru_cache
def get_openrouter_client() -> AsyncOpenAI:
    settings = get_settings()
    if not settings.openrouter_api_key:
        raise OpenRouterNotConfigured
    return AsyncOpenAI(
        api_key=settings.openrouter_api_key,
        base_url=settings.openrouter_base_url,
        timeout=settings.openrouter_timeout_seconds,
        max_retries=2,  # the SDK retries rate limits (429) and server errors with backoff
        default_headers={"X-Title": "Eval Space"},  # shows the app's name in OpenRouter's dashboard
    )


async def close_llm_clients() -> None:
    """Called on shutdown: closes each client's connections if it was ever created."""
    if get_gemini_client.cache_info().currsize:
        await get_gemini_client().aio.aclose()
        get_gemini_client.cache_clear()
    if get_openrouter_client.cache_info().currsize:
        await get_openrouter_client().close()
        get_openrouter_client.cache_clear()
