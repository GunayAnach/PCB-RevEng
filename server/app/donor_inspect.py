"""Read-only access to a WorkBenchy board's original inspection files."""
import os
import stat
from contextlib import ExitStack, contextmanager
from pathlib import PurePosixPath
from threading import BoundedSemaphore
from urllib.parse import quote

from fastapi import APIRouter, HTTPException, Query
from fastapi.responses import JSONResponse, StreamingResponse

from . import donor, donor_brd

router = APIRouter(prefix="/api/donor/inspect")
_MAX_ENTRIES = 4096
_MAX_DEPTH = 8
_MAX_FILE_NAME = 1024
_MAX_BOARD_BYTES = 8 * 1024 * 1024
_MAX_PDF_BYTES = 64 * 1024 * 1024
_PARSERS = BoundedSemaphore(2)
_PDF_STREAMS = BoundedSemaphore(8)
_DIR = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
_FILE = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK


def _safe_name(name):
    return (bool(name) and not name.startswith(".") and "\\" not in name and
            not any(ord(c) < 32 or ord(c) == 127 or 0xD800 <= ord(c) <= 0xDFFF for c in name))


def _safe_parts(value):
    parts = value.split("/")
    if not all(map(_safe_name, parts)):
        raise HTTPException(400, "Invalid inspection path")
    return parts


@contextmanager
def _directory(parent, name):
    fd = os.open(name, _DIR, dir_fd=parent)
    try:
        yield fd
    finally:
        os.close(fd)


@contextmanager
def _open_board(board):
    parts = _safe_parts(board)
    if len(parts) != 2 or parts[0] not in donor.CATEGORIES:
        raise HTTPException(400, "board must be '<Laptops|Macbooks>/<folder>'")
    # No client-controlled component is ever followed as a symlink. Holding
    # directory descriptors also prevents symlink swaps between check and use.
    try:
        with _directory(None, donor.ROOT) as root:
            with _directory(root, parts[0]) as category:
                with _directory(category, parts[1]) as folder:
                    yield folder
    except OSError:
        raise HTTPException(404, "Inspection board or file not found") from None


@router.get("/files")
def files(board: str = Query(max_length=512)):
    result = {"boardviews": [], "pdfs": []}
    seen = 0

    def visit(folder, prefix, depth):
        nonlocal seen
        with os.scandir(folder) as entries:
            for entry in entries:
                seen += 1
                if seen > _MAX_ENTRIES:
                    raise HTTPException(413, "Too many entries to list for inspection")
                relative = prefix + entry.name
                if len(relative) > _MAX_FILE_NAME or not _safe_name(entry.name):
                    continue
                try:
                    if depth < _MAX_DEPTH and entry.is_dir(follow_symlinks=False):
                        with _directory(folder, entry.name) as child:
                            visit(child, relative + "/", depth + 1)
                    elif entry.is_file(follow_symlinks=False):
                        suffix = PurePosixPath(entry.name).suffix.lower()
                        if suffix in donor.BV_EXT:
                            result["boardviews"].append(relative)
                        elif suffix == ".pdf":
                            result["pdfs"].append(relative)
                except OSError:
                    continue  # disappeared or changed during enumeration

    with _open_board(board) as folder:
        visit(folder, "", 0)
    return {kind: sorted(names, key=lambda name: (name.casefold(), name)) for kind, names in result.items()}


@contextmanager
def _open_file(board, file):
    parts = _safe_parts(file)
    if len(parts) > _MAX_DEPTH + 1:
        raise HTTPException(400, "Invalid inspection path")
    with _open_board(board) as folder, ExitStack() as stack:
        for name in parts[:-1]:
            folder = stack.enter_context(_directory(folder, name))
        name = parts[-1]
        if not stat.S_ISREG(os.stat(name, dir_fd=folder, follow_symlinks=False).st_mode):
            raise HTTPException(404, "Inspection file not found")
        fd = os.open(name, _FILE, dir_fd=folder)
        with os.fdopen(fd, "rb") as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode):
                raise HTTPException(404, "Inspection file not found")
            yield stream, info.st_size


@router.get("/board")
def boardview(board: str = Query(max_length=512), file: str = Query(max_length=_MAX_FILE_NAME)):
    with _open_file(board, file) as (stream, size):
        if PurePosixPath(file).suffix.lower() not in (".brd", ".bdv", ".bvr"):
            raise HTTPException(415, "This boardview format is not readable here yet (.brd, .bdv and .bvr are)")
        if size > _MAX_BOARD_BYTES:
            raise HTTPException(413, "Boardview exceeds the inspection size limit")
        if not _PARSERS.acquire(blocking=False):
            raise HTTPException(503, "Boardview inspection is busy; retry shortly")
        try:
            raw = stream.read(_MAX_BOARD_BYTES + 1)
            if len(raw) > _MAX_BOARD_BYTES:
                raise HTTPException(413, "Boardview exceeds the inspection size limit")
            return JSONResponse(donor_brd.parse(raw))
        except donor_brd.UnsupportedBoard as exc:
            raise HTTPException(415, str(exc)) from None
        except donor_brd.MalformedBoard as exc:
            raise HTTPException(422, f"Malformed boardview: {exc}") from None
        except donor_brd.BoardTooLarge as exc:
            raise HTTPException(413, f"Boardview exceeds inspection limits: {exc}") from None
        finally:
            _PARSERS.release()


class _InlinePDF(StreamingResponse):
    def __init__(self, fd, size, name):
        self.fd = fd
        super().__init__(self._chunks(size), media_type="application/pdf", headers={
            "Content-Length": str(size),
            "Content-Disposition": "inline; filename*=UTF-8''" + quote(name, safe=""),
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "private, no-store",
        })

    def _chunks(self, size):
        offset = 0
        while offset < size:
            data = os.pread(self.fd, min(128 * 1024, size - offset), offset)
            if not data:
                break  # the file shrank while streaming
            offset += len(data)
            yield data

    async def __call__(self, scope, receive, send):
        try:
            await super().__call__(scope, receive, send)
        finally:
            os.close(self.fd)
            _PDF_STREAMS.release()


@router.get("/pdf")
def pdf(board: str = Query(max_length=512), file: str = Query(max_length=_MAX_FILE_NAME)):
    with _open_file(board, file) as (stream, size):
        path = PurePosixPath(file)
        if size > _MAX_PDF_BYTES:
            raise HTTPException(413, "PDF exceeds the inspection size limit")
        if path.suffix.lower() != ".pdf" or stream.read(5) != b"%PDF-":
            raise HTTPException(415, "Expected a readable PDF file")
        if not _PDF_STREAMS.acquire(blocking=False):
            raise HTTPException(503, "PDF inspection is busy; retry shortly")
        fd = None
        try:
            fd = os.dup(stream.fileno())
            return _InlinePDF(fd, size, path.name)
        except BaseException:
            if fd is not None:
                os.close(fd)
            _PDF_STREAMS.release()
            raise
