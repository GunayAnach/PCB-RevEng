#!/usr/bin/env python3
"""Footprint preview service for PCB RevEng (runs on the Studio host, not in Docker).

The container proxies /api/fp-preview/* here (host.docker.internal). It renders KiCad
library footprints with the locally installed KiCad and caches the images:

  GET /svg?name=<Footprint or Lib:Footprint>   2D footprint (pads, silkscreen, courtyard)
  GET /3d?name=...                             3D render (PNG) using KiCad's 3D models
  GET /health

Only footprints that exist in KiCad's installed libraries are accepted. Run:
  tools/fp-preview-server.py            (listens on :8791; cache in ~/Library/Caches/pcbreveng-fp)
"""
import hashlib
import http.server
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import urllib.parse
from pathlib import Path

# Container (kicad/kicad image): kicad-cli + python3 with pcbnew on PATH, libraries in /usr/share/kicad.
# macOS host: KiCad.app bundle. Every path can be overridden with an env var.
KICAD = Path(os.environ.get("KICAD_APP", "/Users/user/Applications/KiCad/KiCad.app/Contents"))
if (KICAD / "MacOS" / "kicad-cli").is_file():
    _cli = KICAD / "MacOS" / "kicad-cli"
    _py = next(iter(sorted((KICAD / "Frameworks/Python.framework/Versions").glob("3*/bin/python3"))), None)
    _share = KICAD / "SharedSupport"
else:
    _cli, _py, _share = Path(shutil.which("kicad-cli") or "/usr/bin/kicad-cli"), Path(sys.executable), Path("/usr/share/kicad")
CLI = Path(os.environ.get("KICAD_CLI", _cli))
KPY = Path(os.environ.get("KICAD_PY", _py)) if _py else None
FP_DIR = Path(os.environ.get("KICAD_FOOTPRINT_DIR", _share / "footprints"))
M3D_DIR = Path(os.environ.get("KICAD_3DMODEL_DIR", _share / "3dmodels"))
CACHE = Path(os.environ.get("FP_CACHE", Path.home() / ".cache/pcbreveng-fp"))
PORT = int(os.environ.get("FP_PORT", "8791"))
CACHE.mkdir(parents=True, exist_ok=True)

INDEX = {}           # bare name -> library name (first library wins)
for lib in sorted(FP_DIR.glob("*.pretty")):
    for f in lib.glob("*.kicad_mod"):
        INDEX.setdefault(f.stem, lib.stem)
LOCKS = {}
LOCKS_GUARD = threading.Lock()

BUILD = r'''
import sys, pcbnew
lib_dir, name, out = sys.argv[1], sys.argv[2], sys.argv[3]
fp = pcbnew.FootprintLoad(lib_dir, name)
fp.Reference().SetVisible(False); fp.Value().SetVisible(False)
b = pcbnew.BOARD()
b.Add(fp)
fp.SetPosition(pcbnew.VECTOR2I(pcbnew.FromMM(50), pcbnew.FromMM(50)))
bb = fp.GetBoundingBox(False)
m = pcbnew.FromMM(1.5)
x0, y0, x1, y1 = bb.GetLeft()-m, bb.GetTop()-m, bb.GetRight()+m, bb.GetBottom()+m
pts = [(x0,y0),(x1,y0),(x1,y1),(x0,y1)]
for i in range(4):
    s = pcbnew.PCB_SHAPE(b); s.SetShape(pcbnew.SHAPE_T_SEGMENT); s.SetLayer(pcbnew.Edge_Cuts)
    s.SetStart(pcbnew.VECTOR2I(*pts[i])); s.SetEnd(pcbnew.VECTOR2I(*pts[(i+1)%4])); s.SetWidth(pcbnew.FromMM(0.1))
    b.Add(s)
b.Save(out)
print(pcbnew.ToMM(x1-x0), pcbnew.ToMM(y1-y0))
'''


def resolve(name):
    name = (name or "").strip()
    if ":" in name:
        lib, bare = name.split(":", 1)
        if (FP_DIR / f"{lib}.pretty" / f"{bare}.kicad_mod").is_file():
            return lib, bare
        name = bare
    if not re.fullmatch(r"[A-Za-z0-9_.,+\-()\[\]x ]{1,160}", name) or name not in INDEX:
        return None
    return INDEX[name], name


def model_status(lib, bare):
    """'ok' | 'missing' (footprint names a model KiCad doesn't ship) | 'none' (no model at all)"""
    txt = (FP_DIR / f"{lib}.pretty" / f"{bare}.kicad_mod").read_text(errors="ignore")
    models = re.findall(r'\(model\s+"?([^"\s)]+)', txt)
    if not models:
        return "none"
    for m in models:
        m = re.sub(r"\$\{KICAD\d*_3DMODEL_DIR\}", str(M3D_DIR), m)
        base = Path(m)
        if base.is_file() or base.with_suffix(".step").is_file() or base.with_suffix(".wrl").is_file():
            return "ok"
    return "missing"


def lock_for(key):
    with LOCKS_GUARD:
        return LOCKS.setdefault(key, threading.Lock())


def render(kind, lib, bare):
    key = hashlib.sha1(f"{kind}|{lib}|{bare}|v5".encode()).hexdigest()
    out = CACHE / (key + (".svg" if kind == "svg" else ".png"))
    if out.is_file():
        return out
    with lock_for(key):
        if out.is_file():
            return out
        with tempfile.TemporaryDirectory(prefix="fpprev-") as td:
            td = Path(td)
            env = dict(os.environ, KICAD10_3DMODEL_DIR=str(M3D_DIR), KICAD9_3DMODEL_DIR=str(M3D_DIR),
                       KICAD8_3DMODEL_DIR=str(M3D_DIR), KICAD10_FOOTPRINT_DIR=str(FP_DIR))
            pcb = td / "fp.kicad_pcb"
            subprocess.run([str(KPY), "-c", BUILD, str(FP_DIR / f"{lib}.pretty"), bare, str(pcb)],
                           check=True, capture_output=True, timeout=60, env=env)
            if kind == "svg":
                # labels hidden, page = board area (footprint + 1.5 mm), so the pads fill the frame
                svg = td / "fp.svg"
                subprocess.run([str(CLI), "pcb", "export", "svg", "--mode-single", "--page-size-mode", "2",
                                "--exclude-drawing-sheet", "--layers", "F.Cu,F.Silkscreen,F.Courtyard,F.Fab",
                                "-o", str(svg), str(pcb)], check=True, capture_output=True, timeout=60, env=env)
                shutil.move(str(svg), out)
            else:
                png = td / "r.png"
                subprocess.run([str(CLI), "pcb", "render", "-o", str(png), "-w", "420", "-h", "300",
                                "--side", "top", "--rotate", "-35,0,25", "--perspective", "--zoom", "0.85",
                                "--quality", "high", "--background", "opaque", str(pcb)],
                               check=True, capture_output=True, timeout=120, env=env)
                shutil.move(str(png), out)
    return out


BOARD_BUILD = Path(__file__).with_name("board-preview-build.py")
VIEWS = {"top", "bottom", "left", "right", "front", "back"}


def render_board(body):
    """Render a PCB RevEng board description with KiCad's own 3D renderer."""
    req = json.loads(body)
    view = req.get("view") or {}
    side = view.get("side") if view.get("side") in VIEWS else "top"
    rot = [max(-180.0, min(180.0, float(v))) for v in (view.get("rotate") or [0, 0, 0])[:3]]
    zoom = max(0.2, min(6.0, float(view.get("zoom") or 1)))
    w, h = (max(200, min(2400, int(view.get(k) or d))) for k, d in (("w", 1200), ("h", 800)))
    quality = "high" if view.get("quality") == "high" else "basic"
    fmt = req.get("format")
    glb = fmt == "glb"
    if fmt == "kicad_pcb":
        return build_board_file(req)
    key = hashlib.sha1(body + b"|board3d|v2").hexdigest()
    out = CACHE / (key + (".glb" if glb else ".png"))
    if out.is_file():
        return out
    with lock_for(key), tempfile.TemporaryDirectory(prefix="board3d-") as td:
        if out.is_file():
            return out
        td = Path(td)
        env = dict(os.environ, KICAD10_3DMODEL_DIR=str(M3D_DIR), KICAD9_3DMODEL_DIR=str(M3D_DIR),
                   KICAD8_3DMODEL_DIR=str(M3D_DIR), KICAD10_FOOTPRINT_DIR=str(FP_DIR))
        (td / "board.json").write_text(json.dumps(req.get("board") or {}))
        pcb, png = td / "board.kicad_pcb", td / "board.png"
        r = subprocess.run([str(KPY), str(BOARD_BUILD), str(td / "board.json"), str(pcb), str(FP_DIR)],
                           capture_output=True, text=True, timeout=180, env=env)
        if r.returncode:
            raise RuntimeError((r.stderr or r.stdout).strip().splitlines()[-1][:200])
        if glb:
            # a real 3D model the browser can orbit: board body, copper, mask, silk and part bodies
            opts = (req.get("board") or {}).get("options") or {}
            g = td / "board.glb"
            cmd = [str(CLI), "pcb", "export", "glb", "-f", "-o", str(g), "--subst-models",
                   "--include-tracks", "--include-pads", "--include-zones",
                   "--include-silkscreen", "--include-soldermask", "--cut-vias-in-body"]
            if opts.get("hideComponents"):
                cmd.append("--no-components")
            r = subprocess.run(cmd + [str(pcb)], capture_output=True, text=True, timeout=300, env=env)
            if r.returncode or not g.is_file():
                raise RuntimeError("KiCad GLB export failed: " + (r.stderr or r.stdout).strip()[-200:])
            shutil.move(str(g), out)
            return out
        cmd = [str(CLI), "pcb", "render", "-o", str(png), "-w", str(w), "-h", str(h), "--side", side,
               "--zoom", f"{zoom:.2f}", "--quality", quality, "--background", "opaque", "--use-board-stackup-colors"]
        if any(rot):
            cmd += ["--rotate", ",".join(f"{v:.1f}" for v in rot)]
        if view.get("perspective"):
            cmd.append("--perspective")
        r = subprocess.run(cmd + [str(pcb)], capture_output=True, text=True, timeout=300, env=env)
        if r.returncode or not png.is_file():
            raise RuntimeError("KiCad render failed: " + (r.stderr or r.stdout).strip()[-200:])
        shutil.move(str(png), out)
    return out


def build_board_file(req):
    """The editable KiCad board itself (.kicad_pcb), for opening in KiCad."""
    td = Path(tempfile.mkdtemp(prefix="boardpcb-"))
    env = dict(os.environ, KICAD10_3DMODEL_DIR=str(M3D_DIR), KICAD9_3DMODEL_DIR=str(M3D_DIR),
               KICAD8_3DMODEL_DIR=str(M3D_DIR), KICAD10_FOOTPRINT_DIR=str(FP_DIR))
    (td / "board.json").write_text(json.dumps(req.get("board") or {}))
    pcb = td / "board.kicad_pcb"
    r = subprocess.run([str(KPY), str(BOARD_BUILD), str(td / "board.json"), str(pcb), str(FP_DIR)],
                       capture_output=True, text=True, timeout=180, env=env)
    if r.returncode or not pcb.is_file():
        raise RuntimeError((r.stderr or r.stdout).strip().splitlines()[-1][:200])
    return pcb


class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, format, *args):  # noqa: A002
        pass

    def _send(self, code, body, ctype, extra=None):
        self.send_response(code)
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.send_header("Content-Type", ctype)
        self.send_header("Cache-Control", "public, max-age=604800" if code == 200 else "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        if urllib.parse.urlparse(self.path).path != "/board3d":
            return self._send(404, b"not found", "text/plain")
        n = int(self.headers.get("Content-Length") or 0)
        if not 0 < n <= 12_000_000:
            return self._send(413, b"board description too large", "text/plain")
        try:
            out = render_board(self.rfile.read(n))
        except Exception as e:  # noqa: BLE001
            return self._send(500, f"render failed: {e}".encode()[:400], "text/plain")
        ctype = {".glb": "model/gltf-binary", ".kicad_pcb": "application/x-kicad-pcb"}.get(out.suffix, "image/png")
        body = out.read_bytes()
        if out.suffix == ".kicad_pcb":
            shutil.rmtree(out.parent, ignore_errors=True)
        self._send(200, body, ctype)

    def do_GET(self):
        u = urllib.parse.urlparse(self.path)
        q = urllib.parse.parse_qs(u.query)
        if u.path == "/health":
            return self._send(200, json.dumps({"ok": True, "footprints": len(INDEX)}).encode(), "application/json")
        if u.path not in ("/svg", "/3d"):
            return self._send(404, b"not found", "text/plain")
        r = resolve((q.get("name") or [""])[0])
        if not r:
            return self._send(404, b"unknown footprint", "text/plain")
        try:
            out = render("svg" if u.path == "/svg" else "3d", *r)
        except Exception as e:  # noqa: BLE001
            return self._send(500, f"render failed: {type(e).__name__}".encode(), "text/plain")
        extra = {"X-Footprint": f"{r[0]}:{r[1]}", "X-Model": model_status(*r)}
        self._send(200, out.read_bytes(), "image/svg+xml" if out.suffix == ".svg" else "image/png", extra)


if __name__ == "__main__":
    if not CLI.is_file() or not KPY:
        sys.exit(f"KiCad not found under {KICAD}")
    print(f"fp preview: {len(INDEX)} footprints, cache {CACHE}, port {PORT}", flush=True)
    http.server.ThreadingHTTPServer(("0.0.0.0", PORT), H).serve_forever()
