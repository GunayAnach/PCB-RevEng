"""Hermes connector: which Hermes agent (API server) WorkBenchy talks to.

The connection is stored server-side in /data/hermes.json so it survives restarts and moves
with the container's data volume. The API key is write-only: it is never sent back to a
browser. Environment variables (AI_BASE_URL / AI_API_KEY / AI_MODEL) remain the defaults,
so the Studio deploy keeps working with nothing configured.

Used by the /ai/v1 relay (main.py) and @hermes in live rooms (live.py).
"""
import json
import os
import time
from pathlib import Path
from urllib.parse import urlsplit

import httpx
from fastapi import APIRouter, HTTPException, Request

router = APIRouter()
CFG = Path(os.environ.get("HERMES_CONFIG", "/data/hermes.json"))
ENV = {"base": os.environ.get("AI_BASE_URL", "").rstrip("/"), "key": os.environ.get("AI_API_KEY", ""),
       "model": os.environ.get("AI_MODEL", "hermes-agent"), "name": "Hermes (Studio)"}


def _load():
    try:
        d = json.loads(CFG.read_text())
        return d if isinstance(d, dict) else {}
    except (OSError, ValueError):
        return {}


def cfg():
    """Effective connection: saved settings over environment defaults."""
    d = _load()
    out = dict(ENV)
    for k in ("base", "key", "model", "name"):
        if d.get(k):
            out[k] = str(d[k])
    out["base"] = out["base"].rstrip("/")
    out["source"] = "saved" if d.get("base") else "environment" if ENV["base"] else "none"
    return out


def headers():
    c = cfg()
    return {"Content-Type": "application/json", **({"Authorization": f"Bearer {c['key']}"} if c["key"] else {})}


def _public(c):
    return {"base": c["base"], "model": c["model"], "name": c["name"], "keySet": bool(c["key"]),
            "source": c["source"], "connected": _last.get("ok"), "checked": _last.get("at"), "detail": _last.get("detail")}


_last = {}


async def _probe():
    c = cfg()
    if not c["base"]:
        _last.update(ok=False, at=time.time(), detail="No Hermes address set")
        return _last
    try:
        async with httpx.AsyncClient(timeout=8) as cl:
            r = await cl.get(f"{c['base']}/models", headers=headers())
        if r.status_code == 401:
            _last.update(ok=False, at=time.time(), detail="Hermes refused the API key (401)")
        elif r.status_code >= 400:
            _last.update(ok=False, at=time.time(), detail=f"Hermes answered HTTP {r.status_code}")
        else:
            models = [m.get("id") for m in (r.json().get("data") or []) if isinstance(m, dict)][:20]
            _last.update(ok=True, at=time.time(), detail="Connected", models=models)
    except (httpx.HTTPError, ValueError) as e:
        _last.update(ok=False, at=time.time(), detail=f"Cannot reach Hermes: {type(e).__name__}")
    return _last


@router.get("/api/hermes")
async def status(check: int = 0):
    if check or not _last:
        await _probe()
    return {**_public(cfg()), "models": _last.get("models", [])}


@router.put("/api/hermes")
async def save(request: Request):
    b = await request.json()
    if not isinstance(b, dict):
        raise HTTPException(400, "bad body")
    d = _load()
    if "base" in b:
        base = str(b["base"] or "").strip().rstrip("/")
        if base:
            u = urlsplit(base)
            if u.scheme not in ("http", "https") or not u.netloc:
                raise HTTPException(400, "Hermes address must start with http:// or https://")
            if not u.path.rstrip("/").endswith("/v1"):
                base = base + "/v1"
        d["base"] = base
    for k in ("model", "name"):
        if k in b:
            d[k] = str(b[k] or "").strip()[:120]
    if b.get("key"):                      # empty = keep the stored key
        d["key"] = str(b["key"]).strip()
    if b.get("forgetKey"):
        d.pop("key", None)
    if b.get("reset"):
        d = {}
    CFG.parent.mkdir(parents=True, exist_ok=True)
    tmp = CFG.with_suffix(".tmp")
    tmp.write_text(json.dumps(d, indent=1))
    os.chmod(tmp, 0o600)
    tmp.replace(CFG)
    await _probe()
    return {**_public(cfg()), "models": _last.get("models", [])}
