"""Neon Object Storage: S3-compatible file storage that belongs to the Neon project (and branches with it).

The frontend uploads datasets (its /api/datasets route). The backend reads them from here for a comparison run,
writes the run's results CSV back, and signs short-lived download links for those results.

One boto3 client, created on first use. Neon only supports path-style addressing and SigV4, so both are set
explicitly, and checksums are only sent when an operation requires them. Credentials and the endpoint come from
settings, using the variable names Neon's docs suggest (AWS_ENDPOINT_URL_S3, AWS_ACCESS_KEY_ID,
AWS_SECRET_ACCESS_KEY, AWS_REGION), plus the bucket name (NEON_STORAGE_BUCKET). They're the same values as the
frontend's.

boto3 is synchronous, so calls run in a worker thread (asyncio.to_thread) to keep the event loop free.
"""
import asyncio
import logging
from functools import lru_cache

import boto3
from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError

from config import get_settings

log = logging.getLogger(__name__)


class StorageNotConfigured(Exception):
    """The endpoint, credentials or bucket aren't set."""


class StorageNotFound(Exception):
    """No object under that key."""


class StorageError(Exception):
    """Neon Object Storage refused the request or couldn't be reached."""


@lru_cache
def _client():
    s = get_settings()
    if not (s.aws_endpoint_url_s3 and s.aws_access_key_id and s.aws_secret_access_key and s.neon_storage_bucket):
        raise StorageNotConfigured
    return boto3.client(
        "s3",
        endpoint_url=s.aws_endpoint_url_s3,
        region_name=s.aws_region,
        aws_access_key_id=s.aws_access_key_id,
        aws_secret_access_key=s.aws_secret_access_key,
        config=Config(
            signature_version="s3v4",
            s3={"addressing_style": "path"},  # Neon doesn't support virtual-hosted style
            request_checksum_calculation="when_required",
            response_checksum_validation="when_required",
            retries={"mode": "standard", "total_max_attempts": 3},  # 3 tries in all: Neon may answer 503 SlowDown
            connect_timeout=10,
            read_timeout=30,
        ),
    )


def _bucket() -> str:
    return get_settings().neon_storage_bucket


async def get_object(key: str, bucket: str | None = None) -> tuple[bytes, dict[str, str]]:
    """The object's bytes and its user metadata, from bucket (NEON_STORAGE_BUCKET by default). Raises
    StorageNotConfigured, StorageNotFound or StorageError."""
    client = _client()

    def fetch():
        res = client.get_object(Bucket=bucket or _bucket(), Key=key)
        return res["Body"].read(), res.get("Metadata", {})

    try:
        return await asyncio.to_thread(fetch)
    except ClientError as exc:
        if exc.response.get("Error", {}).get("Code") in ("NoSuchKey", "404", "NotFound"):
            raise StorageNotFound from exc
        log.warning("Neon storage read failed (key=%s): %r", key, exc)
        raise StorageError from exc
    except BotoCoreError as exc:
        log.warning("Neon storage read failed (key=%s): %r", key, exc)
        raise StorageError from exc


async def head_object(key: str) -> dict[str, str]:
    """The object's user metadata. Raises StorageNotConfigured, StorageNotFound or StorageError."""
    client = _client()
    try:
        res = await asyncio.to_thread(client.head_object, Bucket=_bucket(), Key=key)
        return res.get("Metadata", {})
    except ClientError as exc:
        if exc.response.get("Error", {}).get("Code") in ("NoSuchKey", "404", "NotFound"):
            raise StorageNotFound from exc
        log.warning("Neon storage read failed (key=%s): %r", key, exc)
        raise StorageError from exc
    except BotoCoreError as exc:
        log.warning("Neon storage read failed (key=%s): %r", key, exc)
        raise StorageError from exc


async def put_object(
    key: str, data: bytes, content_type: str, metadata: dict[str, str] | None = None, bucket: str | None = None
) -> None:
    """Stores the bytes under key, in bucket (NEON_STORAGE_BUCKET by default). Raises StorageNotConfigured or
    StorageError."""
    client = _client()
    try:
        await asyncio.to_thread(
            client.put_object,
            Bucket=bucket or _bucket(),
            Key=key,
            Body=data,
            ContentType=content_type,
            Metadata=metadata or {},
        )
    except (ClientError, BotoCoreError) as exc:
        log.warning("Neon storage upload failed (key=%s): %r", key, exc)
        raise StorageError from exc


async def delete_object(key: str, bucket: str | None = None) -> None:
    """Deletes key from bucket (NEON_STORAGE_BUCKET by default); a key that isn't there is fine. Raises
    StorageNotConfigured or StorageError."""
    client = _client()
    try:
        await asyncio.to_thread(client.delete_object, Bucket=bucket or _bucket(), Key=key)
    except (ClientError, BotoCoreError) as exc:
        log.warning("Neon storage delete failed (key=%s): %r", key, exc)
        raise StorageError from exc


def download_link(key: str, filename: str, seconds: int) -> str:
    """A signed GET link for key that expires after seconds, and saves as filename. Raises StorageNotConfigured."""
    safe = filename.replace('"', "").replace("\\", "")
    return _client().generate_presigned_url(
        "get_object",
        Params={"Bucket": _bucket(), "Key": key, "ResponseContentDisposition": f'attachment; filename="{safe}"'},
        ExpiresIn=seconds,
    )
