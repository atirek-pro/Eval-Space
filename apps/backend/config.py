from functools import lru_cache
from pathlib import Path
from typing import Literal

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    """App settings, read from the environment or backend/.env."""

    model_config = SettingsConfigDict(env_file=Path(__file__).parent / ".env", extra="ignore")

    database_url: str
    jwt_secret: str = Field(min_length=32)
    jwt_algorithm: str = "HS256"
    access_token_minutes: int = 15
    refresh_token_days: int = 2
    cors_origins: list[str] = ["http://localhost:3000"]

    # The refresh token's httpOnly cookie. Browsers accept Secure cookies on http://localhost, so keep it on.
    cookie_secure: bool = True
    cookie_samesite: Literal["lax", "strict", "none"] = "lax"

    # Sign-in rate limiting: this many failed attempts within the window locks that email, or that IP,
    # until the oldest of them is older than the window.
    signin_max_failures_per_email: int = Field(default=5, ge=1)
    signin_max_failures_per_ip: int = Field(default=20, ge=1)
    signin_lockout_minutes: int = Field(default=15, ge=1)

    # Google and GitHub sign-in. Each provider's endpoint answers 503 until its three values are set.
    # The redirect URI must match exactly the one registered with the provider and used by the frontend.
    google_client_id: str | None = None
    google_client_secret: str | None = None
    google_redirect_uri: str | None = None
    github_client_id: str | None = None
    github_client_secret: str | None = None
    github_redirect_uri: str | None = None

    # Gemini, through Google's official SDK (eval_features). /eval/query answers 503 until the key is set.
    gemini_api_key: str | None = None
    gemini_model: str = "gemini-3.8-flash"  # used when a request names no model
    gemini_timeout_seconds: int = Field(default=60, ge=1)

    # OpenRouter (eval_features/compare.py): one key reaches many providers' models through an
    # OpenAI-compatible API. /eval/compare/top-models answers 503 until the key is set.
    openrouter_api_key: str | None = None
    openrouter_base_url: str = "https://openrouter.ai/api/v1"
    openrouter_timeout_seconds: int = Field(default=90, ge=1)
    # how many model calls run at the same time during a comparison (the rest wait their turn)
    compare_max_parallel_calls: int = Field(default=8, ge=1, le=64)
    # most questions one uploaded file may hold (each question goes to every model)
    compare_max_questions: int = Field(default=50, ge=1)

    # Neon Object Storage (storage.py): the same bucket and credentials as the frontend's /api/datasets route.
    # Comparison runs read the dataset the frontend uploaded (wherever its key says) and write results to
    # <RESULTS_FOLDER>/<run id>.csv. Ownership is checked from each file's "user-id" metadata, so no dataset folder
    # setting is needed here. The compare endpoints answer 503 until these are set.
    aws_endpoint_url_s3: str | None = None  # e.g. https://br-xxxx.storage.c-2.us-east-2.aws.neon.tech
    aws_access_key_id: str | None = None  # Neon credential token_id (nak_live_...)
    aws_secret_access_key: str | None = None  # Neon credential s3_secret_access_key (nsk_live_...)
    aws_region: str = "us-east-2"
    neon_storage_bucket: str | None = None
    results_folder: str = "results"
    download_link_seconds: int = Field(default=600, ge=60, le=86400)  # how long a results download link works


@lru_cache
def get_settings() -> Settings:
    return Settings()
