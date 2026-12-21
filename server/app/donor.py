"""Donor Search (WorkBenchy): board folders under SCHEMATICS_DIR are the source of truth.

Layout per board:  <SCHEMATICS_DIR>/<Laptops|Macbooks>/<folder>/
    photos/top.<ext>, photos/bottom.<ext>   originals as taken / scanned (never edited)
    <folder>.pcbrev.json                    the WorkBenchy project (photos referenced by URL)
    parts.json                              flat part list written on every save
    (schematics / boardviews downloaded beside them, as before)

Search reads parts.json of every board (cached by mtime): nothing here is a database.
"""
import io
import json
import os
import re
import time
from pathlib import Path

import cv2
import numpy as np
from fastapi import APIRouter, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse, Response

router = APIRouter()
ROOT = Path(os.environ.get("SCHEMATICS_DIR", "/schematics"))
CACHE = Path(os.environ.get("DONOR_CACHE", "/data/donor-cache"))
CATEGORIES = ("Laptops", "Macbooks")
BV_EXT = {".brd", ".bdv", ".bvr", ".cad", ".fz", ".tvw", ".gr", ".asc", ".cst", ".f2b", ".bv"}
IMG_EXT = {".jpg", ".jpeg", ".png", ".webp", ".tif", ".tiff"}
LAYER_MAX = 8192            # long side of the image the editor works on (fixed: coordinates depend on it)


def _board_dir(board: str) -> Path:
    """board = '<Category>/<folder>'; refuse anything outside the two categories."""
    parts = [p for p in (board or "").split("/") if p]
    if len(parts) != 2 or parts[0] not in CATEGORIES or parts[1].startswith(".") or ".." in parts:
        raise HTTPException(400, "board must be '<Laptops|Macbooks>/<folder>'")
    d = (ROOT / parts[0] / parts[1]).resolve()
    if ROOT.resolve() not in d.parents:
        raise HTTPException(400, "bad board path")
    return d


def _inside(d: Path, rel: str) -> Path:
    p = (d / rel).resolve()
    if d not in p.parents:
        raise HTTPException(404)
    return p


def _project_file(d: Path) -> Path:
    return d / f"{d.name}.pcbrev.json"


def _photos(d: Path):
    pd = d / "photos"
    out = {}
    if pd.is_dir():
        for f in sorted(pd.iterdir()):
            if f.suffix.lower() in IMG_EXT and not f.name.startswith("."):
                stem = f.stem.lower()
                side = "top" if stem.startswith("top") else "bottom" if stem.startswith("bottom") else None
                if side and side not in out:
                    out[side] = f"photos/{f.name}"
    return out


def _board_info(cat: str, d: Path):
    files = [f for f in d.rglob("*") if f.is_file() and not any(x.startswith(".") for x in f.relative_to(d).parts)] if d.is_dir() else []
    bv = [str(f.relative_to(d)) for f in files if f.suffix.lower() in BV_EXT]
    pdf = [str(f.relative_to(d)) for f in files if f.suffix.lower() == ".pdf"]
    parts = _read_parts(d)
    pf = _project_file(d)
    return {
        "board": f"{cat}/{d.name}", "category": cat, "name": d.name,
        "donor": bool(re.search(r"\bdonor\b", d.name, re.I)),
        "boardviews": bv, "pdfs": len(pdf), "photos": _photos(d),
        "project": pf.is_file(), "parts": len(parts),
        "modified": max([pf.stat().st_mtime] if pf.is_file() else [d.stat().st_mtime]),
    }


@router.get("/api/donor/boards")
def boards():
    if not ROOT.is_dir():
        raise HTTPException(503, f"Schematics folder not mounted at {ROOT}")
    out = []
    for cat in CATEGORIES:
        cd = ROOT / cat
        if not cd.is_dir():
            continue
        for d in sorted(cd.iterdir(), key=lambda p: p.name.lower()):
            if d.is_dir() and not d.name.startswith("."):
                try:
                    out.append(_board_info(cat, d))
                except OSError:
                    continue
    return {"root": str(ROOT), "categories": list(CATEGORIES), "boards": out}


_BAD = re.compile(r'[<>:"/\\|?*\x00-\x1f]')


@router.post("/api/donor/boards")
async def new_board(request: Request):
    b = await request.json()
    cat = b.get("category")
    if cat not in CATEGORIES:
        raise HTTPException(400, "category must be Laptops or Macbooks")
    model = _BAD.sub(" ", str(b.get("model", ""))).strip()
    bid = _BAD.sub(" ", str(b.get("boardId", ""))).strip()
    if not model or not bid:
        raise HTTPException(400, "model and board id are required")
    name = re.sub(r"\s+", " ", f"{model} {bid}" + (" - DONOR" if b.get("donor") else "")).strip()
    d = ROOT / cat / name
    if d.exists():
        raise HTTPException(409, f"'{cat}/{name}' already exists: open it from the list")
    (d / "photos").mkdir(parents=True)
    return _board_info(cat, d)


@router.get("/api/donor/board")
def board(board: str):
    d = _board_dir(board)
    if not d.is_dir():
        raise HTTPException(404, "no such board folder")
    return _board_info(board.split("/")[0], d)


# ---------- photos ----------
@router.post("/api/donor/photo")
async def upload_photo(board: str = Form(...), side: str = Form(...), file: UploadFile = File(...)):
    if side not in ("top", "bottom"):
        raise HTTPException(400, "side must be top or bottom")
    d = _board_dir(board)
    if not d.is_dir():
        raise HTTPException(404, "no such board folder")
    ext = Path(file.filename or "").suffix.lower() or ".jpg"
    if ext not in IMG_EXT:
        raise HTTPException(400, "not an image")
    pd = d / "photos"
    pd.mkdir(exist_ok=True)
    # never overwrite an original: an older top.jpg becomes top-<timestamp>.jpg
    for old in list(pd.glob(f"{side}.*")):
        old.rename(pd / f"{side}-{time.strftime('%Y%m%d-%H%M%S', time.localtime(old.stat().st_mtime))}{old.suffix}")
    dest = pd / f"{side}{ext}"
    data = await file.read()
    if len(data) < 1000:
        raise HTTPException(400, "empty upload")
    dest.write_bytes(data)
    return {"ok": True, "path": f"photos/{dest.name}", "bytes": len(data)}


@router.get("/api/donor/file")
def board_file(board: str, path: str, max: int = 0):
    """A file inside a board folder. Images with max>0 are served as a JPEG whose long side
    is at most `max` (EXIF orientation applied), cached under /data. The editor always
    uses max=LAYER_MAX so part coordinates never depend on the original's size."""
    d = _board_dir(board)
    p = _inside(d, path)
    if not p.is_file():
        raise HTTPException(404)
    if max <= 0 or p.suffix.lower() not in IMG_EXT:
        return FileResponse(p)
    st = p.stat()
    key = re.sub(r"[^A-Za-z0-9._-]", "_", f"{board}_{path}_{int(st.st_mtime)}_{st.st_size}_{max}") + ".jpg"
    cp = CACHE / key
    if not cp.is_file():
        img = cv2.imread(str(p), cv2.IMREAD_COLOR)        # applies EXIF orientation
        if img is None:
            raise HTTPException(415, "cannot decode image")
        h, w = img.shape[:2]
        s = min(1.0, max / float(np.max([w, h])))
        if s < 1.0:
            img = cv2.resize(img, (int(round(w * s)), int(round(h * s))), interpolation=cv2.INTER_AREA)
        ok, buf = cv2.imencode(".jpg", img, [cv2.IMWRITE_JPEG_QUALITY, 92])
        if not ok:
            raise HTTPException(500, "encode failed")
        CACHE.mkdir(parents=True, exist_ok=True)
        tmp = cp.with_suffix(".tmp")
        tmp.write_bytes(buf.tobytes()); tmp.replace(cp)
    return FileResponse(cp, media_type="image/jpeg", headers={"Cache-Control": "max-age=86400"})


# ---------- project ----------
@router.get("/api/donor/project")
def get_project(board: str):
    pf = _project_file(_board_dir(board))
    if not pf.is_file():
        raise HTTPException(404, "no project yet")
    return Response(pf.read_bytes(), media_type="application/json")


def _parts_from_project(s: dict):
    out = []
    ppm = s.get("pxPerMm") or 10
    for b in s.get("boards") or []:
        for c in b.get("components") or []:
            fp = c.get("fpParams") or {}
            bom = c.get("bom") or {}
            w = fp.get("w") if c.get("fpId") == "free" else None
            h = fp.get("h") if c.get("fpId") == "free" else None
            out.append({
                "ref": c.get("ref") or "", "marking": c.get("value") or "",
                "mpn": bom.get("mpn") or "", "package": bom.get("package") or "",
                "note": c.get("part") or "", "side": c.get("side") or "front",
                "x_mm": round((c.get("x") or 0) / ppm, 2), "y_mm": round((c.get("y") or 0) / ppm, 2),
                "w_mm": w, "h_mm": h, "rot": c.get("rot") or 0,
                "source": bom.get("source") or "hand", "box": bool(fp.get("box")),
            })
    return out


@router.put("/api/donor/project")
async def put_project(board: str, request: Request):
    d = _board_dir(board)
    if not d.is_dir():
        raise HTTPException(404, "no such board folder")
    body = await request.body()
    try:
        s = json.loads(body)
    except ValueError:
        raise HTTPException(400, "not JSON")
    if s.get("app") != "pcb-reveng":
        raise HTTPException(400, "not a WorkBenchy project")
    pf = _project_file(d)
    tmp = pf.with_suffix(".tmp")
    tmp.write_bytes(body); tmp.replace(pf)
    parts = _parts_from_project(s)
    pj = d / "parts.json"
    doc = {"board": d.name, "category": board.split("/")[0], "updated": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
           "pxPerMm": s.get("pxPerMm"), "parts": parts}
    tmp = pj.with_suffix(".tmp")
    tmp.write_text(json.dumps(doc, indent=1, ensure_ascii=False)); tmp.replace(pj)
    _parts_cache.pop(str(d), None)
    return {"ok": True, "file": str(pf.relative_to(ROOT)), "parts": len(parts), "bytes": len(body)}


# ---------- inspection notes (boardview viewer): boxes, part notes, photo alignment ----------
NOTES = "workbenchy-inspect.json"
_NOTE_KEYS = ("ref", "marking", "mpn", "package", "note")


def _clean_str(v, n=200):
    return str(v or "").strip()[:n]


@router.get("/api/donor/notes")
def get_notes(board: str):
    p = _board_dir(board) / NOTES
    if not p.is_file():
        return {"version": 1, "photos": {}, "boxes": [], "parts": {}}
    try:
        return json.loads(p.read_text())
    except ValueError:
        raise HTTPException(500, "notes file is damaged")


@router.put("/api/donor/notes")
async def put_notes(board: str, request: Request):
    d = _board_dir(board)
    if not d.is_dir():
        raise HTTPException(404, "no such board folder")
    try:
        b = json.loads(await request.body())
    except ValueError:
        raise HTTPException(400, "not JSON")
    if not isinstance(b, dict):
        raise HTTPException(400, "bad notes")
    photos = {}
    for side in ("top", "bottom"):
        ph = (b.get("photos") or {}).get(side)
        if isinstance(ph, dict) and isinstance(ph.get("H"), list) and len(ph["H"]) == 9 and all(isinstance(x, (int, float)) for x in ph["H"]):
            photos[side] = {"H": ph["H"], "path": _clean_str(ph.get("path"), 300)}
    boxes = []
    for x in (b.get("boxes") or [])[:5000]:
        r = x.get("rect") if isinstance(x, dict) else None
        if not (isinstance(r, list) and len(r) == 4 and all(isinstance(v, (int, float)) for v in r)):
            continue
        boxes.append({**{k: _clean_str(x.get(k)) for k in _NOTE_KEYS}, "side": "bottom" if x.get("side") == "bottom" else "top",
                      "rect": [round(v, 2) for v in r], "id": _clean_str(x.get("id"), 40)})
    parts = {}
    for ref, x in list((b.get("parts") or {}).items())[:20000]:
        if isinstance(x, dict):
            e = {k: _clean_str(x.get(k)) for k in _NOTE_KEYS[1:]}
            if any(e.values()):
                parts[_clean_str(ref, 60).upper()] = e
    doc = {"version": 1, "board": d.name, "updated": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
           "boardview": _clean_str(b.get("boardview"), 300), "photos": photos, "boxes": boxes, "parts": parts}
    p = d / NOTES
    tmp = p.with_suffix(".tmp"); tmp.write_text(json.dumps(doc, indent=1, ensure_ascii=False)); tmp.replace(p)
    _parts_cache.pop(str(d), None)
    return {"ok": True, "boxes": len(boxes), "parts": len(parts)}


def _notes_parts(d: Path):
    try:
        n = json.loads((d / NOTES).read_text())
    except (OSError, ValueError):
        return []
    out = []
    for x in n.get("boxes") or []:
        r = x.get("rect") or [0, 0, 0, 0]
        out.append({"ref": x.get("ref", ""), "marking": x.get("marking", ""), "mpn": x.get("mpn", ""),
                    "package": x.get("package", ""), "note": x.get("note", ""), "side": "back" if x.get("side") == "bottom" else "front",
                    "x_mil": round((r[0] + r[2]) / 2, 1), "y_mil": round((r[1] + r[3]) / 2, 1), "source": "inspect-box", "box": True})
    for ref, x in (n.get("parts") or {}).items():
        out.append({"ref": ref, "marking": x.get("marking", ""), "mpn": x.get("mpn", ""), "package": x.get("package", ""),
                    "note": x.get("note", ""), "side": "", "source": "inspect-part", "box": False})
    return out


# ---------- search ----------
_parts_cache = {}


def _read_parts(d: Path):
    pj, nj = d / "parts.json", d / NOTES
    try:
        m = pj.stat().st_mtime
    except OSError:
        m = 0
    try:
        m2 = nj.stat().st_mtime
    except OSError:
        m2 = 0
    if not m and not m2:
        return []
    m = (m, m2)
    hit = _parts_cache.get(str(d))
    if hit and hit[0] == m:
        return hit[1]
    try:
        parts = json.loads(pj.read_text()).get("parts") or [] if m[0] else []
    except (OSError, ValueError, AttributeError):
        parts = []
    parts = parts + _notes_parts(d)
    keys = ("ref", "marking", "mpn", "package", "note", "side", "source")
    parts = [{**{k: "" for k in keys}, **p} for p in parts if isinstance(p, dict)]   # hand-edited files may omit fields
    _parts_cache[str(d)] = (m, parts)
    return parts


# look-alike characters read off tiny markings collapse to one class
_LOOK = str.maketrans({"O": "0", "Q": "0", "D": "0", "I": "1", "L": "1", "7": "1", "|": "1",
                       "S": "5", "B": "8", "Z": "2", "G": "6", "U": "V"})


def _raw(s: str) -> str:
    return re.sub(r"[^0-9A-Z?]", "", (s or "").upper())


def _norm(s: str) -> str:
    return _raw(s).translate(_LOOK)


def _wild_eq(a: str, b: str) -> bool:
    return len(a) == len(b) and all(x == y or x == "?" or y == "?" for x, y in zip(a, b))


def _grade(qn: str, mn: str) -> int:
    if _wild_eq(qn, mn):
        return 3                                   # same text
    for a, b in ((qn, mn), (mn, qn)):              # one = the other + 1-2 char lot/date code
        if len(a) >= 3 and 0 < len(b) - len(a) <= 2 and _wild_eq(a, b[:len(a)]):
            return 2
    short, long_ = sorted((qn, mn), key=len)
    if len(short) >= 3 and _wild_eq(short, long_[:len(short)]):
        return 1                                   # prefix only
    return 0


def marking_score(q: str, m: str) -> int:
    """0 = no match. Read exactly (with ? wildcards): 100 same / 80 plus lot code / 50 prefix.
    Only equal after folding look-alikes (0/O, 1/I/7, 5/S, 8/B…): 70 / 60 / 30, so a real
    5AG7F ranks below 5AG1N for a 5AG1 search but is still shown."""
    if not _raw(q) or not _raw(m):
        return 0
    g = _grade(_raw(q), _raw(m))
    if g:
        return {3: 100, 2: 80, 1: 50}[g]
    g = _grade(_norm(q), _norm(m))
    return {3: 70, 2: 60, 1: 30}.get(g, 0)


ALIASES = "_workbenchy/aliases.json"     # shared, OneDrive-synced: {"5AG1": "GMT G517G1T11U", ...}


def _aliases():
    try:
        return {k.upper(): v for k, v in json.loads((ROOT / ALIASES).read_text()).items()}
    except (OSError, ValueError, AttributeError):
        return {}


@router.get("/api/donor/aliases")
def get_aliases():
    return _aliases()


@router.post("/api/donor/aliases")
async def add_alias(request: Request):
    b = await request.json()
    mk, mpn = str(b.get("marking", "")).strip().upper(), str(b.get("mpn", "")).strip()
    if not mk or not mpn:
        raise HTTPException(400, "marking and mpn required")
    al = _aliases(); al[mk] = mpn
    p = ROOT / ALIASES; p.parent.mkdir(exist_ok=True)
    tmp = p.with_suffix(".tmp"); tmp.write_text(json.dumps(dict(sorted(al.items())), indent=1)); tmp.replace(p)
    return al


@router.get("/api/donor/search")
def search(q: str, limit: int = 200):
    q = (q or "").strip()
    if not q:
        return {"q": q, "results": []}
    ql = q.lower()
    # a lowercase x in a typed marking means "any character" (5AG1x), like ?
    qm = re.sub(r"x", "?", q) if re.search(r"[0-9A-Z]", q) else q
    # an MPN typed in the box also finds parts by the markings it is known under
    al = _aliases()
    alias_marks = [m for m, mpn in al.items() if ql in mpn.lower()] if len(ql) >= 3 else []
    res = []
    for cat in CATEGORIES:
        cd = ROOT / cat
        if not cd.is_dir():
            continue
        for d in cd.iterdir():
            if not d.is_dir() or d.name.startswith("."):
                continue
            for p in _read_parts(d):
                mk = p.get("marking", "")
                sc = marking_score(qm, mk)
                for am in alias_marks:
                    if marking_score(am, mk) >= 80:
                        sc = max(sc, 85)
                for k, w in (("ref", 90), ("mpn", 85), ("package", 40), ("note", 30)):
                    v = (p.get(k) or "").lower()
                    if v and (v == ql if k == "ref" else ql in v):
                        sc = max(sc, w)
                if not sc and ql in d.name.lower():
                    continue          # board-name matches are for the board list filter, not parts
                if sc:
                    if not p.get("mpn"):
                        for am, mpn in al.items():
                            if marking_score(am, mk) >= 80:
                                p = {**p, "mpn": mpn + " (alias)"}; break
                    res.append({"score": sc, "board": f"{cat}/{d.name}", "boardName": d.name,
                                "donor": bool(re.search(r"\bdonor\b", d.name, re.I)), **p})
    res.sort(key=lambda r: (-r["score"], r["boardName"].lower(), r["ref"]))
    return {"q": q, "results": res[:limit], "total": len(res)}


# ---------- phone upload: QR code ----------
@router.get("/api/donor/qr.svg")
def qr(url: str):
    try:
        import segno
    except ImportError:
        raise HTTPException(501, "segno not installed")
    buf = io.BytesIO()
    segno.make(url, error="m").save(buf, kind="svg", scale=5, border=2, dark="#000", light="#fff")
    return Response(buf.getvalue(), media_type="image/svg+xml")
