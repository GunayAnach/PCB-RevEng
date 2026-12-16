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

# the user's global library of imported parts (JLCPCB / LCSC via easyeda2kicad), on the cache volume
USER_LIB = Path(os.environ.get("FP_USER_LIB", CACHE.parent / "lib" if CACHE.name == "img" else CACHE / "lib"))
USER_LIB.mkdir(parents=True, exist_ok=True)
PARTS_DB = USER_LIB / "parts.json"
INDEX = {}           # bare name -> library name (first library wins)
LIBDIRS = {}         # library name -> its .pretty directory


def scan_libs():
    INDEX.clear(); LIBDIRS.clear()
    for root in (FP_DIR, USER_LIB):
        for lib in sorted(root.glob("*.pretty")):
            LIBDIRS.setdefault(lib.stem, lib)
            for f in lib.glob("*.kicad_mod"):
                INDEX.setdefault(f.stem, lib.stem)


scan_libs()


def kenv(**extra):
    return dict(os.environ, KICAD10_3DMODEL_DIR=str(M3D_DIR), KICAD9_3DMODEL_DIR=str(M3D_DIR),
                KICAD8_3DMODEL_DIR=str(M3D_DIR), KICAD10_FOOTPRINT_DIR=str(FP_DIR), FP_USER_LIB=str(USER_LIB), **extra)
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
        if lib in LIBDIRS and (LIBDIRS[lib] / f"{bare}.kicad_mod").is_file():
            return lib, bare
        name = bare
    if not re.fullmatch(r"[A-Za-z0-9_.,+\-()\[\]x ]{1,160}", name) or name not in INDEX:
        return None
    return INDEX[name], name


def model_status(lib, bare):
    """'ok' | 'missing' (footprint names a model KiCad doesn't ship) | 'none' (no model at all)"""
    txt = (LIBDIRS[lib] / f"{bare}.kicad_mod").read_text(errors="ignore")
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
            env = kenv()
            pcb = td / "fp.kicad_pcb"
            subprocess.run([str(KPY), "-c", BUILD, str(LIBDIRS[lib]), bare, str(pcb)],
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
        env = kenv()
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
    env = kenv()
    (td / "board.json").write_text(json.dumps(req.get("board") or {}))
    pcb = td / "board.kicad_pcb"
    r = subprocess.run([str(KPY), str(BOARD_BUILD), str(td / "board.json"), str(pcb), str(FP_DIR)],
                       capture_output=True, text=True, timeout=180, env=env)
    if r.returncode or not pcb.is_file():
        raise RuntimeError((r.stderr or r.stdout).strip().splitlines()[-1][:200])
    return pcb


# ---------- JLCPCB / LCSC parts → the global KiCad library (easyeda2kicad) ----------
JLC_SEARCH = "https://jlcpcb.com/api/overseas-pcb-order/v1/shoppingCart/smtGood/selectSmtComponentList"
PARTS_LOCK = threading.Lock()


def parts_db():
    try:
        return json.loads(PARTS_DB.read_text())
    except Exception:  # noqa: BLE001
        return {}


def _jlc_query(q, page, size, in_stock):
    import urllib.request
    body = {"keyword": q[:120], "currentPage": max(1, int(page)), "pageSize": max(1, min(50, int(size)))}
    if in_stock:
        body["stockFlag"] = True
    req = urllib.request.Request(JLC_SEARCH, data=json.dumps(body).encode(), headers={"Content-Type": "application/json", "User-Agent": "Mozilla/5.0 PCB-RevEng"})
    with urllib.request.urlopen(req, timeout=25) as r:
        d = json.load(r)
    info = ((d.get("data") or {}).get("componentPageInfo") or {})
    return info.get("total") or 0, info.get("list") or []


def jlc_search(q, page=1, size=50):
    """JLC's keyword search is strict (every word must match one field), so besides the
    query itself we also ask for in-stock parts and, for several words, for the in-stock
    parts matching all but one word; the client ranks closest match first, then stock."""
    from concurrent.futures import ThreadPoolExecutor
    words = q.split()
    jobs = [(q, False), (q, True)]
    if 1 < len(words) <= 4:
        jobs += [(" ".join(words[:i] + words[i + 1:]), True) for i in range(len(words))]
    with ThreadPoolExecutor(len(jobs)) as ex:
        res = list(ex.map(lambda j: _jlc_query(j[0], page, size, j[1]), jobs))
    total = res[0][0]
    db = parts_db()
    out, seen = [], set()
    for (_, lst), (jq, _) in zip(res, jobs):
        for x in lst:
            code = x.get("componentCode") or ""
            if not code or code in seen:
                continue
            seen.add(code)
            prices = x.get("componentPrices") or []
            out.append({
                "lcsc": code, "mpn": x.get("componentModelEn") or x.get("erpComponentName") or "",
                "brand": x.get("componentBrandEn") or "", "package": x.get("componentSpecificationEn") or "",
                "desc": (x.get("describe") or "")[:240], "stock": x.get("stockCount") or 0,
                "type": x.get("componentLibraryType") or "", "datasheet": x.get("dataManualUrl") or "",
                "price": prices[0].get("productPrice") if prices else None,
                "imported": db.get(code, {}).get("footprint"), "exact": jq == q,
            })
    return {"total": total, "parts": out}


def lcsc_import(lcsc):
    lcsc = (lcsc or "").strip().upper()
    if not re.fullmatch(r"C\d{2,12}", lcsc):
        raise ValueError("not an LCSC part number (C12345)")
    with PARTS_LOCK:
        db = parts_db()
        got = db.get(lcsc)
        if got and got.get("footprint") and resolve(got["footprint"]):
            return got
        out = USER_LIB / "easyeda"
        r = subprocess.run(["python3", "-m", "easyeda2kicad", "--full", f"--lcsc_id={lcsc}", "--output", str(out), "--overwrite"],
                           capture_output=True, text=True, timeout=180, cwd=str(USER_LIB))
        log = r.stdout + r.stderr
        fp = re.search(r"Footprint name\s*:\s*(\S.*)", log)
        sym = re.search(r"Symbol name\s*:\s*(\S.*)", log)
        m3d = re.search(r"3D model path \(wrl\):\s*(\S.*)", log)
        if not fp:
            last = [l for l in log.strip().splitlines() if l.strip()][-1:] or ["no footprint in EasyEDA for this part"]
            raise RuntimeError("EasyEDA import failed: " + last[0][:200])
        meta = {}
        try:
            hit = [x for x in jlc_search(lcsc, 1, 5)["parts"] if x["lcsc"] == lcsc]
            meta = hit[0] if hit else {}
        except Exception:  # noqa: BLE001
            pass
        rec = {"lcsc": lcsc, "footprint": "easyeda:" + fp.group(1).strip(), "symbol": ("easyeda:" + sym.group(1).strip()) if sym else "",
               "model": bool(m3d), "mpn": meta.get("mpn", ""), "brand": meta.get("brand", ""), "package": meta.get("package", ""),
               "desc": meta.get("desc", ""), "datasheet": meta.get("datasheet", "")}
        db[lcsc] = rec
        PARTS_DB.write_text(json.dumps(db, indent=1))
        scan_libs()
        return rec


# ---------- hover previews for JLCPCB results (nothing is added to the library) ----------
PREVIEW_DIR = CACHE.parent / "jlcpreview" if CACHE.name == "img" else CACHE / "jlcpreview"


def jlc_preview_fp(lcsc):
    """footprint + 3D model of a JLC part converted into a throw-away preview library
    (cached per part); returns (lib, name) for render()"""
    lcsc = (lcsc or "").strip().upper()
    if not re.fullmatch(r"C\d{2,12}", lcsc):
        raise ValueError("bad LCSC number")
    got = parts_db().get(lcsc)
    if got and got.get("footprint") and resolve(got["footprint"]):
        return resolve(got["footprint"])
    d = PREVIEW_DIR / lcsc
    lib = "jlcpv_" + lcsc
    with lock_for("jlcpv|" + lcsc):
        mods = sorted((d / "easyeda.pretty").glob("*.kicad_mod")) if d.is_dir() else []
        if not mods:
            d.mkdir(parents=True, exist_ok=True)
            r = subprocess.run(["python3", "-m", "easyeda2kicad", "--footprint", "--3d", f"--lcsc_id={lcsc}", "--output", str(d / "easyeda"), "--overwrite"],
                               capture_output=True, text=True, timeout=120, cwd=str(d))
            mods = sorted((d / "easyeda.pretty").glob("*.kicad_mod"))
            if not mods:
                raise RuntimeError("no EasyEDA footprint for " + lcsc)
        LIBDIRS[lib] = d / "easyeda.pretty"
        return lib, mods[0].stem


def jlc_photo(lcsc):
    """the part's product photo from its JLCPCB page (signed image URLs expire, so the
    bytes are fetched here and cached)"""
    import urllib.request
    lcsc = (lcsc or "").strip().upper()
    if not re.fullmatch(r"C\d{2,12}", lcsc):
        raise ValueError("bad LCSC number")
    out = CACHE / f"jlcphoto-{lcsc}.jpg"
    if out.is_file():
        return out
    ua = {"User-Agent": "Mozilla/5.0 (Macintosh) PCB-RevEng"}
    html = urllib.request.urlopen(urllib.request.Request(f"https://jlcpcb.com/partdetail/{lcsc}", headers=ua), timeout=25).read().decode("utf-8", "ignore")
    # the page is a JS payload: "&" appears as \\u0026 (escaped once or twice); signatures are 64 hex
    html = html.replace("\\\\u0026", "&").replace("\\u0026", "&")
    urls = re.findall(r"https://[\w.-]+\.aliyuncs\.com/[^\"\s&?]*?\.(?:jpg|png)\?x-oss-[^\"\s,]*?x-oss-signature=[0-9a-f]{64}", html)
    urls.sort(key=lambda u: (0 if "-front." in u else 1 if "-package." in u else 2))
    best = b""
    for u in list(dict.fromkeys(urls))[:6]:        # some are small thumbnails: keep the largest
        try:
            data = urllib.request.urlopen(urllib.request.Request(u, headers=ua), timeout=20).read()
        except Exception:  # noqa: BLE001
            continue
        if len(data) > len(best):
            best = data
        if len(best) > 20000:
            break
    if len(best) < 500:
        raise RuntimeError("no photo on the JLCPCB page")
    out.write_bytes(best)
    return out


# ---------- complete KiCad project (schematic + board + netlist + placement + libraries) ----------
def _safe(name):
    return re.sub(r"[^A-Za-z0-9_.-]+", "_", name or "board").strip("._")[:60] or "board"


def patch_sch_footprints(sch, fpids):
    out, ref = [], None
    for line in sch.splitlines():
        if line.startswith("  (symbol (lib_id"):
            ref = None
        m = re.match(r'    \(property "Reference" "([^"]*)"', line)
        if m:
            ref = m.group(1)
        if ref and line.startswith('    (property "Footprint" "') and ref in fpids:
            line = re.sub(r'\(property "Footprint" "[^"]*"', '(property "Footprint" "' + fpids[ref] + '"', line, count=1)
        m = re.match(r'(\s*\(path "/[0-9a-f-]+" \(reference "([^"]*)"\).*\(footprint ")[^"]*("\)\))', line)
        if m and m.group(2) in fpids:
            line = m.group(1) + fpids[m.group(2)] + m.group(3)
        out.append(line)
    return "\n".join(out) + "\n"


def build_project(req):
    import zipfile
    name = _safe(req.get("name"))
    td = Path(tempfile.mkdtemp(prefix="kproj-"))
    proj = td / name
    proj.mkdir()
    board = req.get("board") or {}
    board.setdefault("options", {})["schFile"] = name + ".kicad_sch"
    (td / "board.json").write_text(json.dumps(board))
    pcb = proj / (name + ".kicad_pcb")
    env = kenv(BOARD_EXPORT_LIBS=str(proj))
    r = subprocess.run([str(KPY), str(BOARD_BUILD), str(td / "board.json"), str(pcb), str(FP_DIR)],
                       capture_output=True, text=True, timeout=300, env=env)
    if r.returncode or not pcb.is_file():
        raise RuntimeError((r.stderr or r.stdout).strip().splitlines()[-1][:200])
    side = Path(str(pcb) + ".fpids.json")
    fpids = json.loads(side.read_text()) if side.is_file() else {}
    side.unlink(missing_ok=True)
    # imported parts travel with the project: footprints, 3D models and symbols, project-relative
    easy = sorted({v.split(":", 1)[1] for v in fpids.values() if v.startswith("easyeda:")})
    shapes = USER_LIB / "easyeda.3dshapes"
    if easy:
        (proj / "easyeda.pretty").mkdir(exist_ok=True)
        (proj / "easyeda.3dshapes").mkdir(exist_ok=True)
        for fn in easy:
            src = USER_LIB / "easyeda.pretty" / (fn + ".kicad_mod")
            if not src.is_file():
                continue
            txt = src.read_text().replace(str(shapes), "${KIPRJMOD}/easyeda.3dshapes")
            (proj / "easyeda.pretty" / src.name).write_text(txt)
            for m in re.findall(r"easyeda\.3dshapes/([^\"\s)]+)", txt):
                for f in shapes.glob(Path(m).stem + ".*"):
                    shutil.copy(f, proj / "easyeda.3dshapes" / f.name)
        if (USER_LIB / "easyeda.kicad_sym").is_file():
            shutil.copy(USER_LIB / "easyeda.kicad_sym", proj / "easyeda.kicad_sym")
    pcb.write_text(pcb.read_text().replace(str(shapes), "${KIPRJMOD}/easyeda.3dshapes"))
    libs = [("PCB_RevEng", "PCB_RevEng.pretty")] if (proj / "PCB_RevEng.pretty").is_dir() else []
    if easy:
        libs.append(("easyeda", "easyeda.pretty"))
    (proj / "fp-lib-table").write_text("(fp_lib_table\n  (version 7)\n" + "".join(
        f'  (lib (name "{n}")(type "KiCad")(uri "${{KIPRJMOD}}/{d}")(options "")(descr "PCB RevEng project library"))\n' for n, d in libs) + ")\n")
    if (proj / "easyeda.kicad_sym").is_file():
        (proj / "sym-lib-table").write_text('(sym_lib_table\n  (version 7)\n  (lib (name "easyeda")(type "KiCad")(uri "${KIPRJMOD}/easyeda.kicad_sym")(options "")(descr "JLCPCB / LCSC parts"))\n)\n')
    sch = req.get("sch") or ""
    files = {"board": pcb.name}
    if sch.strip():
        (proj / (name + ".kicad_sch")).write_text(patch_sch_footprints(sch, fpids))
        files["schematic"] = name + ".kicad_sch"
    (proj / (name + ".kicad_pro")).write_text(json.dumps({
        "meta": {"filename": name + ".kicad_pro", "version": 1},
        # copper-to-board-edge 0.3 mm: what the editor keeps painted copper / fills from the edge
        "board": {"design_settings": {"rules": {"min_copper_edge_clearance": 0.3}}}, "schematic": {}, "sheets": [], "text_variables": {}}, indent=2))
    errs = []

    def cli(args, what):
        rr = subprocess.run([str(CLI)] + args, capture_output=True, text=True, timeout=300, env=env, cwd=str(proj))
        if rr.returncode:
            errs.append(f"{what}: " + (rr.stderr or rr.stdout).strip()[-200:])
        return not rr.returncode

    if sch.strip() and cli(["sch", "export", "netlist", "--format", "kicadsexpr", "-o", name + ".net", name + ".kicad_sch"], "netlist"):
        files["netlist"] = name + ".net"
    elif req.get("netlist"):
        (proj / (name + ".net")).write_text(req["netlist"]); files["netlist"] = name + ".net (from PCB RevEng)"
    if cli(["pcb", "export", "pos", "--format", "csv", "--units", "mm", "--side", "both", "-o", name + "-pos.csv", pcb.name], "placement"):
        files["placement"] = name + "-pos.csv"
    (proj / "gerber").mkdir()
    if cli(["pcb", "export", "gerbers", "-o", "gerber/", pcb.name], "gerbers") and \
       cli(["pcb", "export", "drill", "-o", "gerber/", pcb.name], "drill"):
        files["gerbers"] = "gerber/"
    if sch.strip() and cli(["sch", "export", "pdf", "-o", name + "-schematic.pdf", name + ".kicad_sch"], "schematic pdf"):
        files["schematic_pdf"] = name + "-schematic.pdf"
    if req.get("bom"):
        (proj / (name + "-bom.csv")).write_text(req["bom"]); files["bom"] = name + "-bom.csv"
    (proj / "README.txt").write_text(
        f"KiCad project exported by PCB RevEng.\n\nOpen {name}.kicad_pro in KiCad 10.\n\n" +
        "\n".join(f"  {k:14} {v}" for k, v in files.items()) +
        "\n\nFootprints: stock KiCad library footprints keep their library ids (3D models from KiCad);"
        "\nparts traced by hand are in PCB_RevEng.pretty, JLCPCB/LCSC imports in easyeda.pretty (+ 3D models)."
        "\nEach PCB footprint is linked to its schematic symbol, so Tools > Update PCB from Schematic matches them.\n" +
        ("\nWarnings:\n  " + "\n  ".join(errs) + "\n" if errs else ""))
    zp = td / (name + ".zip")
    with zipfile.ZipFile(zp, "w", zipfile.ZIP_DEFLATED) as z:
        for f in sorted(proj.rglob("*")):
            if f.is_file():
                z.write(f, Path(name) / f.relative_to(proj))
    return zp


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

    def _json(self, code, obj):
        self._send(code, json.dumps(obj).encode(), "application/json")

    def do_POST(self):
        path = urllib.parse.urlparse(self.path).path
        n = int(self.headers.get("Content-Length") or 0)
        if path == "/parts/import":
            try:
                return self._json(200, lcsc_import((json.loads(self.rfile.read(min(n, 4096)) or b"{}")).get("lcsc")))
            except Exception as e:  # noqa: BLE001
                return self._json(400, {"error": str(e)[:300]})
        if path == "/kicad-project":
            if not 0 < n <= 30_000_000:
                return self._send(413, b"project too large", "text/plain")
            try:
                zp = build_project(json.loads(self.rfile.read(n)))
            except Exception as e:  # noqa: BLE001
                return self._send(500, f"project export failed: {e}".encode()[:400], "text/plain")
            body = zp.read_bytes()
            shutil.rmtree(zp.parent, ignore_errors=True)
            return self._send(200, body, "application/zip", {"Content-Disposition": f'attachment; filename="{zp.name}"'})
        if path != "/board3d":
            return self._send(404, b"not found", "text/plain")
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
        if u.path == "/parts/search":
            try:
                return self._json(200, jlc_search((q.get("q") or [""])[0], (q.get("page") or ["1"])[0]))
            except Exception as e:  # noqa: BLE001
                return self._json(502, {"error": f"JLCPCB search failed: {e}"[:300]})
        if u.path in ("/parts/preview/svg", "/parts/preview/3d", "/parts/photo"):
            lc = (q.get("lcsc") or [""])[0]
            try:
                if u.path == "/parts/photo":
                    out = jlc_photo(lc)
                    return self._send(200, out.read_bytes(), "image/jpeg")
                lib, bare = jlc_preview_fp(lc)
                out = render("svg" if u.path.endswith("svg") else "3d", lib, bare)
            except Exception as e:  # noqa: BLE001
                return self._send(404, f"no preview: {e}".encode()[:300], "text/plain")
            extra = {"X-Footprint": bare, "X-Model": model_status(lib, bare)}
            return self._send(200, out.read_bytes(), "image/svg+xml" if out.suffix == ".svg" else "image/png", extra)
        if u.path == "/parts/library":
            return self._json(200, {"parts": list(parts_db().values())})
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
