"""RAG Playground data handling: check the user's ZIP of documents, list the files inside it, and store it in Neon
Object Storage; later, load it back and take out its PDFs for indexing.

The ZIP goes to the RAG_STORAGE_BUCKET bucket at <RAG_UPLOADS_FOLDER>/<uuid>.zip, tagged with the user's id and the
file's name. No HTTP here: routes.py turns these errors into responses.
"""
import io
import uuid
import zipfile
from collections.abc import AsyncIterator
from pathlib import PurePosixPath
from urllib.parse import quote

from config import get_settings
from storage import StorageNotFound, get_object, put_object

ZIP_SIGNATURES = (b"PK\x03\x04", b"PK\x05\x06")  # a ZIP starts with a file entry, or is an empty archive
SKIPPED_NAMES = {"__MACOSX", "Thumbs.db", "desktop.ini"}  # what the OS adds when zipping (plus hidden "." files)


class ZipInvalid(Exception):
    """Not a .zip, empty, or not a ZIP archive. The message is safe to show the user."""


class ZipTooLarge(Exception):
    """Bigger than RAG_MAX_ZIP_MB. The message is safe to show the user."""


def max_zip_bytes() -> int:
    return get_settings().rag_max_zip_mb * 1024 * 1024


def too_large() -> ZipTooLarge:
    return ZipTooLarge(f"That file is over {get_settings().rag_max_zip_mb} MB.")


def check_filename(filename: str) -> None:
    """Raises ZipInvalid unless the name ends in .zip."""
    if not filename.lower().endswith(".zip"):
        raise ZipInvalid("Choose a .zip file.")


async def read_zip(chunks: AsyncIterator[bytes]) -> bytes:
    """Reads the upload, stopping as soon as it's over the limit. Raises ZipTooLarge or ZipInvalid."""
    limit = max_zip_bytes()
    data = bytearray()
    async for chunk in chunks:
        data += chunk
        if len(data) > limit:
            raise too_large()
    if not data:
        raise ZipInvalid("That file is empty.")
    if bytes(data[:4]) not in ZIP_SIGNATURES:
        raise ZipInvalid("That file isn't a ZIP archive.")
    return bytes(data)


def list_files(data: bytes) -> list[dict]:
    """The files inside the ZIP: name, folder (its path inside the ZIP, "" at the top), type (the extension, e.g.
    "PDF") and size (unzipped bytes). Reads only the archive's table of contents: nothing is unzipped. Folders, the
    files the OS adds when zipping, and hidden files are left out. Raises ZipInvalid if the archive can't be read or
    has no files."""
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            entries = archive.infolist()
    except zipfile.BadZipFile:
        raise ZipInvalid("That file isn't a readable ZIP archive.")

    files = []
    for entry in entries:
        path = PurePosixPath(entry.filename.replace("\\", "/"))
        if entry.is_dir() or any(part in SKIPPED_NAMES or part.startswith(".") for part in path.parts):
            continue
        folder = str(path.parent)
        files.append({
            "name": path.name,
            "folder": "" if folder == "." else folder,
            "type": path.suffix.lstrip(".").upper(),
            "size": entry.file_size,
        })
    if not files:
        raise ZipInvalid("That ZIP has no files in it.")
    return files


async def store_zip(data: bytes, filename: str, user_id: str) -> str:
    """Stores the ZIP and returns its key. Raises StorageNotConfigured or StorageError (from storage.py)."""
    settings = get_settings()
    key = f"{settings.rag_uploads_folder}/{uuid.uuid4()}.zip"
    await put_object(
        key,
        data,
        "application/zip",
        {"user-id": user_id, "filename": quote(filename)},  # metadata must be ASCII
        bucket=settings.rag_storage_bucket,
    )
    return key


class ZipNotFound(Exception):
    """No ZIP under that key, or it isn't this user's."""


async def load_zip(key: str, user_id: str) -> bytes:
    """The user's uploaded ZIP. Raises ZipNotFound (also for someone else's ZIP), StorageNotConfigured or
    StorageError."""
    settings = get_settings()
    if not key.startswith(f"{settings.rag_uploads_folder}/") or not key.endswith(".zip"):
        raise ZipNotFound
    try:
        data, metadata = await get_object(key, bucket=settings.rag_storage_bucket)
    except StorageNotFound:
        raise ZipNotFound
    if metadata.get("user-id") != user_id:
        raise ZipNotFound
    return data


def pdfs_in_zip(data: bytes) -> list[tuple[str, bytes]]:
    """(path inside the ZIP, bytes) of each PDF, in list_files order. Raises ZipInvalid if there are none, or if they
    would unzip to more than RAG_MAX_UNZIPPED_MB."""
    pdfs = [f for f in list_files(data) if f["type"] == "PDF"]
    if not pdfs:
        raise ZipInvalid("There are no PDF files in that ZIP.")
    limit = get_settings().rag_max_unzipped_mb
    if sum(f["size"] for f in pdfs) > limit * 1024 * 1024:
        raise ZipInvalid(f"The PDFs in that ZIP add up to more than {limit} MB.")
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        paths = {_path(f): f for f in pdfs}
        by_name = {info.filename.replace("\\", "/"): info for info in archive.infolist()}
        return [(path, archive.read(by_name[path])) for path in paths]


def _path(file: dict) -> str:
    return f"{file['folder']}/{file['name']}" if file["folder"] else file["name"]
