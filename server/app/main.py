"""WorkBenchy server: board reverse engineering, Donor Search and the Hermes connector.

- Serves the WorkBenchy web app (repo root, read-only).
- /ai/v1/*  : OpenAI-compatible relay. The browser uses a dummy key; this server
              adds the real credential (Hermes API server by default), so provider
              keys never reach the browser.
- /api/align: OpenCV front/back photo alignment (see align.py); images uploaded by the app.
- /api/photos, /api/photo: read-only access to project photos under PROJECTS_DIR.
"""
import os
from pathlib import Path

import httpx
from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
import json

import cv2
import numpy as np
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from starlette.concurrency import run_in_threadpool

from . import align as aligner
from . import live, auto_trace, auto_via, board_geom, donor, donor_inspect, hermes

APP_DIR = Path(os.environ.get("APP_DIR", "/app/web"))
PROJECTS = Path(os.environ.get("PROJECTS_DIR", "/projects"))
AI_BASE = os.environ.get("AI_BASE_URL", "").rstrip("/")
AI_KEY = os.environ.get("AI_API_KEY", "")
AI_TIMEOUT = float(os.environ.get("AI_TIMEOUT", "600"))
IMG_EXT = {".jpg", ".jpeg", ".png", ".webp"}

app = FastAPI(title="WorkBenchy", docs_url=None, redoc_url=None)
app.include_router(live.router)
app.include_router(auto_trace.router)
app.include_router(auto_via.router)
app.include_router(board_geom.router)
app.include_router(donor.router)
app.include_router(donor_inspect.router)
app.include_router(hermes.router)


@app.middleware("http")
async def no_dotfiles(request: Request, call_next):
    # never serve .git, .env etc. from the repo root
    if "/." in request.url.path:
        return JSONResponse({"error": "not found"}, status_code=404)
    return await call_next(request)


@app.get("/api/health")
def health():
    return {"ok": True, "app": "workbenchy", "app_dir": APP_DIR.is_dir(), "projects": PROJECTS.is_dir(),
            "schematics": donor.ROOT.is_dir(),
            "ai_base": hermes.cfg()["base"], "ai_key_set": bool(hermes.cfg()["key"])}


# ---------- AI relay ----------
@app.api_route("/ai/v1/{path:path}", methods=["GET", "POST"])
async def ai_relay(path: str, request: Request):
    if path not in ("chat/completions", "models"):
        raise HTTPException(404, "only /chat/completions and /models are relayed")
    hc = hermes.cfg()
    if not hc["base"]:
        return JSONResponse({"error": {"message": "Hermes is not connected: set it up under the Hermes button"}}, status_code=503)
    body = await request.body() if request.method == "POST" else None
    try:
        async with httpx.AsyncClient(timeout=AI_TIMEOUT) as c:
            r = await c.request(request.method, f"{hc['base']}/{path}", content=body, headers=hermes.headers())
    except httpx.HTTPError as e:
        return JSONResponse({"error": {"message": f"relay: {type(e).__name__}: {e}"}}, status_code=502)
    return Response(r.content, status_code=r.status_code,
                    media_type=r.headers.get("content-type", "application/json"))


# ---------- project photos (read-only) ----------
def _safe(rel: str) -> Path:
    root = PROJECTS.resolve()
    p = (PROJECTS / rel).resolve()
    if p != root and root not in p.parents:
        raise HTTPException(404)
    return p


@app.get("/api/photos")
def photos(path: str = ""):
    base = _safe(path)
    if not base.is_dir():
        raise HTTPException(404)
    dirs = sorted(d.name for d in base.iterdir() if d.is_dir() and not d.name.startswith("."))
    files = sorted(f.name for f in base.iterdir() if f.suffix.lower() in IMG_EXT)
    return {"path": path, "dirs": dirs, "photos": files}


@app.get("/api/photo")
def photo(path: str):
    p = _safe(path)
    if p.suffix.lower() not in IMG_EXT or not p.is_file():
        raise HTTPException(404)
    return FileResponse(p)


# ---------- alignment ----------
@app.post("/api/align")
async def align(front: UploadFile = File(...), back: UploadFile = File(...), mirror: str = Form("true")):
    """Multipart: front, back image files (as the app holds them). Returns affine + homography
    mapping BACK image px -> FRONT image px."""
    try:
        F = aligner.decode(await front.read())
        B = aligner.decode(await back.read())
        mir = "auto" if mirror == "auto" else mirror.lower() in ("1", "true", "yes")
        return await run_in_threadpool(aligner.align_images, F, B, mir)
    except ValueError as e:
        raise HTTPException(400, str(e)) from e


@app.post("/api/warp")
async def warp(image: UploadFile = File(...), H: str = Form(...), width: int = Form(...), height: int = Form(...),
               alpha: str = Form("0")):
    """Warp pixels through H. Use PNG for transparent inputs and borders in Transform."""
    try:
        Hm = np.array(json.loads(H), float).reshape(3, 3)
        if not np.isfinite(Hm).all():
            raise ValueError("bad homography")
        if not (0 < width <= 12000 and 0 < height <= 12000) or (alpha == "1" and width * height > 16_000_000):
            raise ValueError("bad size")
        raw = await image.read((70 << 20) + 1)
        if not raw or len(raw) > 70 << 20:
            raise ValueError("invalid image upload size")

        def render():
            if alpha == "1":
                img = cv2.imdecode(np.frombuffer(raw, np.uint8), cv2.IMREAD_UNCHANGED)
                if img is None or img.shape[0] * img.shape[1] > 16_000_000:
                    raise ValueError("invalid or oversized source image")
                if img.ndim == 2:
                    img = cv2.cvtColor(img, cv2.COLOR_GRAY2BGRA)
                elif img.shape[2] == 3:
                    img = cv2.cvtColor(img, cv2.COLOR_BGR2BGRA)
                ext, args, media = ".png", [cv2.IMWRITE_PNG_COMPRESSION, 3], "image/png"
            else:
                img = aligner.decode(raw)
                ext, args, media = ".jpg", [cv2.IMWRITE_JPEG_QUALITY, 93], "image/jpeg"
            out = cv2.warpPerspective(img, Hm, (width, height), flags=cv2.INTER_CUBIC,
                                      borderMode=cv2.BORDER_CONSTANT, borderValue=(0, 0, 0, 0))
            ok, buf = cv2.imencode(ext, out, args)
            if not ok:
                raise ValueError("image encoding failed")
            return Response(buf.tobytes(), media_type=media)

        return await run_in_threadpool(render)
    except (ValueError, TypeError, cv2.error) as e:
        raise HTTPException(400, str(e)) from e


# ---------- KiCad footprint previews (rendered on the Studio host, tools/fp-preview-server.py) ----------
FP_PREVIEW = os.environ.get("FP_PREVIEW_URL", "http://host.docker.internal:8791").rstrip("/")


@app.get("/api/fp-preview/{kind}")
async def fp_preview(kind: str, name: str):
    if kind not in ("svg", "3d") or not (0 < len(name) <= 200):
        raise HTTPException(404)
    try:
        async with httpx.AsyncClient(timeout=150) as c:
            r = await c.get(f"{FP_PREVIEW}/{kind}", params={"name": name})
    except httpx.HTTPError:
        raise HTTPException(503, "footprint preview service is not running on the Studio")
    hdr = {k: v for k, v in r.headers.items() if k.lower() in ("cache-control", "x-model", "x-footprint")}
    return Response(r.content, status_code=r.status_code, media_type=r.headers.get("content-type", "text/plain"), headers=hdr)


@app.post("/api/board-3d")
async def board_3d(request: Request):
    body = await request.body()
    if not 0 < len(body) <= 12_000_000:
        raise HTTPException(413, "board description too large")
    try:
        async with httpx.AsyncClient(timeout=400) as c:
            r = await c.post(f"{FP_PREVIEW}/board3d", content=body, headers={"Content-Type": "application/json"})
    except httpx.HTTPError:
        raise HTTPException(503, "KiCad 3D service is not running on the Studio")
    return Response(r.content, status_code=r.status_code, media_type=r.headers.get("content-type", "text/plain"),
                    headers={"Cache-Control": "no-store"})


# ---------- JLCPCB / LCSC parts (global KiCad library) and full KiCad project export ----------
async def _fp_call(method, path, **kw):
    try:
        async with httpx.AsyncClient(timeout=600) as c:
            r = await c.request(method, f"{FP_PREVIEW}{path}", **kw)
    except httpx.HTTPError:
        raise HTTPException(503, "KiCad service is not running on the Studio")
    hdr = {"Cache-Control": "no-store"}
    if r.headers.get("content-disposition"):
        hdr["Content-Disposition"] = r.headers["content-disposition"]
    return Response(r.content, status_code=r.status_code, media_type=r.headers.get("content-type", "text/plain"), headers=hdr)


@app.get("/api/parts/search")
async def parts_search(q: str, page: int = 1):
    if not 0 < len(q) <= 120:
        raise HTTPException(400, "query length")
    return await _fp_call("GET", "/parts/search", params={"q": q, "page": page})


@app.get("/api/parts/preview/{kind}")
async def parts_preview(kind: str, lcsc: str):
    if kind not in ("svg", "3d", "photo") or not (2 < len(lcsc) <= 14):
        raise HTTPException(404)
    path = "/parts/photo" if kind == "photo" else f"/parts/preview/{kind}"
    try:
        async with httpx.AsyncClient(timeout=240) as c:
            r = await c.get(f"{FP_PREVIEW}{path}", params={"lcsc": lcsc})
    except httpx.HTTPError:
        raise HTTPException(503, "KiCad service is not running on the Studio")
    hdr = {k: v for k, v in r.headers.items() if k.lower() in ("x-model", "x-footprint")}
    hdr["Cache-Control"] = "public, max-age=86400" if r.status_code == 200 else "no-store"
    return Response(r.content, status_code=r.status_code, media_type=r.headers.get("content-type", "text/plain"), headers=hdr)


@app.get("/api/parts/library")
async def parts_library():
    return await _fp_call("GET", "/parts/library")


@app.post("/api/parts/import")
async def parts_import(request: Request):
    body = await request.body()
    if not 0 < len(body) <= 4096:
        raise HTTPException(413)
    return await _fp_call("POST", "/parts/import", content=body, headers={"Content-Type": "application/json"})


@app.post("/api/kicad-project")
async def kicad_project(request: Request):
    body = await request.body()
    if not 0 < len(body) <= 30_000_000:
        raise HTTPException(413, "project too large")
    return await _fp_call("POST", "/kicad-project", content=body, headers={"Content-Type": "application/json"})


app.mount("/", StaticFiles(directory=APP_DIR, html=True), name="app")
