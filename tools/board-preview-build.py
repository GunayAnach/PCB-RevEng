"""Build a temporary KiCad board from WorkBenchy's millimetre geometry."""
import json
import math
import os
import re
import sys
from collections import defaultdict
from pathlib import Path

import pcbnew as k


def mm(v):
    n = float(v)
    if not math.isfinite(n) or abs(n) > 5000:
        raise ValueError('Invalid board dimensions')
    return k.FromMM(n)


def pt(x, y):
    return k.VECTOR2I(mm(x), mm(y))


MASKS = {'Green','Red','Blue','Purple','Black','White','Yellow'}
SILKS = {'White','Black','Yellow'}


def add_stackup(path, mask, silk):
    """KiCad's Python API doesn't expose the stackup, so write it into the board file."""
    txt = Path(path).read_text()
    rows = [('F.SilkS', 'Top Silk Screen', f'(color "{silk}")'), ('F.Paste', 'Top Solder Paste', ''),
            ('F.Mask', 'Top Solder Mask', f'(color "{mask}") (thickness 0.01)'), ('F.Cu', 'copper', '(thickness 0.035)'),
            ('dielectric 1', 'core', '(thickness 1.51) (material "FR4") (epsilon_r 4.5) (loss_tangent 0.02)'),
            ('B.Cu', 'copper', '(thickness 0.035)'), ('B.Mask', 'Bottom Solder Mask', f'(color "{mask}") (thickness 0.01)'),
            ('B.Paste', 'Bottom Solder Paste', ''), ('B.SilkS', 'Bottom Silk Screen', f'(color "{silk}")')]
    stack = '(stackup ' + ' '.join(f'(layer "{n}" (type "{t}") {x})' for n, t, x in rows) + \
            ' (copper_finish "ENIG") (dielectric_constraints no)) '
    if '(setup' not in txt:
        raise RuntimeError('Board file has no setup section')
    Path(path).write_text(txt.replace('(setup', '(setup ' + stack, 1))


NETS = {}


def net_of(b, name):
    """KiCad net for a WorkBenchy net name ('' = no net)."""
    name = str(name or '')[:80]
    if not name:
        return None
    if name not in NETS:
        n = k.NETINFO_ITEM(b, name)
        b.Add(n)
        NETS[name] = n
    return NETS[name]


def set_net(item, b, name):
    n = net_of(b, name)
    if n is not None:
        item.SetNet(n)


def capsule(a, z, r, steps=12):
    """Outline (mm) of a round-ended stroke segment a→z of radius r, counter-clockwise."""
    ax, ay = a; zx, zy = z
    ang = math.atan2(zy - ay, zx - ax)
    pts = []
    for cx, cy, a0 in ((zx, zy, ang - math.pi / 2), (ax, ay, ang + math.pi / 2)):
        for i in range(steps + 1):
            t = a0 + math.pi * i / steps
            pts.append((cx + r * math.cos(t), cy + r * math.sin(t)))
    return pts


def _poly(pts):
    one = k.SHAPE_POLY_SET()
    one.NewOutline()
    for x, y in pts:
        one.Append(mm(x), mm(y))
    return one


def _bool(area, other, add):
    fn = area.BooleanAdd if add else area.BooleanSubtract
    try:
        fn(other)
    except TypeError:                           # older KiCad: explicit fast mode
        fn(other, k.SHAPE_POLY_SET.PM_FAST)


def plane_area(shapes):
    """Painted plane → copper outline: strokes (round-ended) and polygons are added,
    erase strokes / polygons removed, in the order they were drawn."""
    area = k.SHAPE_POLY_SET()
    for sh in shapes:
        kind = sh[0]
        if kind in ('s', 'e'):
            r = max(0.05, float(sh[1]) / 2)
            pts = sh[2]
            segs = list(zip(pts, pts[1:])) or [(pts[0], (pts[0][0] + 1e-3, pts[0][1]))]
            piece = k.SHAPE_POLY_SET()
            for a, z in segs:
                _bool(piece, _poly(capsule(a, z, r)), True)
        elif kind in ('p', 'x') and len(sh[1]) >= 3:
            piece = _poly(sh[1])
        else:
            continue
        _bool(area, piece, kind in ('s', 'p'))
    if hasattr(area, 'Simplify'):
        try:
            area.Simplify()
        except TypeError:
            area.Simplify(k.SHAPE_POLY_SET.PM_FAST)
    return area


CLEAR_MM = 0.4     # plane / fill clearance to other nets (matches the editor's HCPlane.CLEAR_MM)
EDGE_MM = 0.3      # copper-to-board-edge clearance (matches the editor's HCPlane.EDGE_MM)


def add_planes(b, layers, planes, outline=None, clear_mm=None):
    """Painted copper planes → one filled copper zone per outline, on the plane's net:
    a hand-painted ground / power / antenna plane exactly where it was painted.
    Smaller zones get a higher priority, so a fill lying inside another net's bigger zone
    is carved out of it (with clearance) by the zone filler instead of overlapping it."""
    outs = []
    for side, net, shapes in planes:
        if side not in layers or not shapes:
            continue
        area = plane_area(shapes)
        if outline and len(outline) >= 3:
            board = _poly(outline)
            try:
                area.BooleanIntersection(board)
            except TypeError:
                area.BooleanIntersection(board, k.SHAPE_POLY_SET.PM_FAST)
        for i in range(area.OutlineCount()):
            outs.append((abs(area.COutline(i).Area()), side, net, area, i))
    outs.sort(key=lambda o: -o[0])
    for rank, (_, side, net, area, i) in enumerate(outs):
        if True:
            z = k.ZONE(b)
            z.SetLayer(layers[side])
            set_net(z, b, net)
            # fill the zone's OWN outline: ZONE::SetOutline keeps the raw pointer, so a
            # Python-owned SHAPE_POLY_SET is freed under it and Save() segfaults
            zo = z.Outline()
            zo.AddOutline(area.COutline(i))
            for h in range(area.HoleCount(i)):
                zo.AddHole(area.CHole(i, h))
            z.SetZoneName(f'pen {net or "no-net"} {side}')
            z.SetMinThickness(mm(0.1))
            z.SetLocalClearance(mm(clear_mm or CLEAR_MM))
            z.SetPadConnection(k.ZONE_CONNECTION_FULL)
            z.SetAssignedPriority(1 + rank)
            fill = k.SHAPE_POLY_SET(zo)
            if hasattr(fill, 'Fracture'):
                fill.Fracture()
            z.SetFilledPolysList(layers[side], fill)
            z.SetIsFilled(True)
            b.Add(z)


_FP_INDEX = None
_NAME_OK = re.compile(r'[A-Za-z0-9_.,+\-()\[\]x ]{1,160}')


_LIBDIRS = None


def libdir(library, lib):
    """Footprint library nickname → its .pretty directory. KiCad's own libraries plus the
    user's global library of imported parts (FP_USER_LIB, e.g. easyeda.pretty from JLCPCB)."""
    global _LIBDIRS
    if _LIBDIRS is None:
        _LIBDIRS = {}
        roots = [Path(library)] + [Path(x) for x in os.environ.get('FP_USER_LIB', '').split(os.pathsep) if x]
        for root in roots:
            for d in sorted(root.glob('*.pretty')):
                _LIBDIRS.setdefault(d.stem, d)
    return _LIBDIRS.get(lib)


def resolve_model(library, cand):
    """First usable footprint among the candidates ("Lib:Name", bare "Name", or the old
    [lib, name] pair). Bare names (what the part picker stores) are looked up across
    every library, so a picked C_0402_1005Metric still gets its 3D body."""
    global _FP_INDEX
    if not cand:
        return None
    if isinstance(cand, list) and len(cand) == 2 and ':' not in cand[0] + cand[1] and libdir(library, cand[0]):
        cand = [cand[0] + ':' + cand[1]]
    if isinstance(cand, str):
        cand = [cand]
    for c in cand:
        if not isinstance(c, str):
            continue
        lib, _, name = c.rpartition(':')
        if not _NAME_OK.fullmatch(name) or (lib and not _NAME_OK.fullmatch(lib)):
            continue
        if lib and libdir(library, lib) and (libdir(library, lib) / (name + '.kicad_mod')).is_file():
            return lib, name
        if _FP_INDEX is None:
            _FP_INDEX = {}
            libdir(library, '')
            for nick, d in _LIBDIRS.items():
                for f in sorted(d.glob('*.kicad_mod')):
                    _FP_INDEX.setdefault(f.stem, nick)
        if name in _FP_INDEX:
            return _FP_INDEX[name], name
    return None


def _norm(s):
    # "2.0mm" / "2.00mm" / "2mm" all read the same; case-insensitive
    return re.sub(r'(\d+(?:\.\d*[1-9])?)\.?0*(?=mm)', r'\1', s.lower())


def _toks(s):
    return set(t for t in re.split(r'[_\-:]+', _norm(s)) if t)


def fuzzy_model(library, cand, nums):
    """No exact library name (our generators only approximate KiCad's names, e.g.
    QFN-32_P0.5mm vs QFN-32-1EP_5x5mm_P0.5mm_EP3.45x3.45mm): take the closest-named
    footprint, preferring the same library, whose pad numbers cover ours."""
    resolve_model(library, '\x00')                 # builds the index
    want = [c for c in (cand if isinstance(cand, list) else [cand]) if isinstance(c, str) and c]
    if not want:
        return None
    nums = {n for n in nums if n and n != 'MP'}
    best = []
    for c in want:
        lib, _, name = c.rpartition(':')
        wt, nl = _toks(name), _norm(lib)
        for fn, fl in _FP_INDEX.items():
            ft = _toks(fn)
            inter = len(wt & ft)
            if not inter:
                continue
            for w in wt - ft:                  # P10 ~ P10.16, D1.9 ~ D2.0: near numbers count most of a match
                m = re.fullmatch(r'([a-z]+)(\d+(?:\.\d+)?)([a-z]*)', w)
                if m and any((lambda q: q and q.group(1) == m.group(1) and q.group(3) == m.group(3) and abs(float(q.group(2)) - float(m.group(2))) <= 0.05 * max(1.0, float(m.group(2))))(re.fullmatch(r'([a-z]+)(\d+(?:\.\d+)?)([a-z]*)', f)) for f in ft - wt):
                    inter += 0.8
            if not inter:
                continue
            sc = inter / len(wt | ft) + (0.5 if nl and _norm(fl) == nl else 0) - 0.02 * ('thermalvias' in ft or 'handsolder' in ft)
            best.append((sc, -len(fn), fl, fn))
    best.sort(reverse=True)
    for sc, _, fl, fn in best[:12]:
        if sc < 0.45:
            break
        try:
            fp = k.FootprintLoad(str(libdir(library, fl)), fn)
        except Exception:                      # noqa: BLE001
            continue
        if fp and nums <= {p.GetNumber() for p in fp.Pads()}:
            return fl, fn
    return None


def fit_orientation(fp, pads, anchor, guess):
    """Turn the library footprint so ITS pad numbers land on OUR pads (our footprint and
    KiCad's may be drawn at different base angles, e.g. SOT-23 pins 1/2 down vs left),
    then shift it onto them. Returns the pad error in mm."""
    dst = defaultdict(list)
    for num, x, y, *_ in pads:
        dst[str(num)].append((x, y))

    def err_at(deg):
        fp.SetOrientationDegrees(deg)
        src = defaultdict(list)
        for pad in fp.Pads():
            q = pad.GetPosition()
            src[pad.GetNumber()].append((k.ToMM(q.x), k.ToMM(q.y)))
        keys = [n for n in src if n in dst and n not in ('', 'MP')] or [n for n in src if n in dst]
        if not keys:
            return 0.0, 0.0, 0.0
        av = lambda v: (sum(a for a, _ in v) / len(v), sum(b for _, b in v) / len(v))
        S = [av(src[n]) for n in keys]
        D = [av(dst[n]) for n in keys]
        dx = sum(d[0] - s[0] for s, d in zip(S, D)) / len(keys)
        dy = sum(d[1] - s[1] for s, d in zip(S, D)) / len(keys)
        e = sum(math.hypot(s[0] + dx - d[0], s[1] + dy - d[1]) for s, d in zip(S, D)) / len(keys)
        return e, dx, dy

    best = None
    for deg in [guess + 90 * i for i in range(4)] + [guess + 45 + 90 * i for i in range(4)]:
        e, dx, dy = err_at(deg)
        if best is None or e < best[0] - 1e-6:
            best = (e, deg, dx, dy)
    # refine around the best quarter turn (hand-placed parts are rarely exactly square)
    lo = best[1]
    for step in (10, 3, 1, 0.3):
        for deg in (lo - step, lo + step):
            e, dx, dy = err_at(deg)
            if e < best[0] - 1e-6:
                best = (e, deg, dx, dy)
        lo = best[1]
    e, deg, dx, dy = best
    fp.SetOrientationDegrees(deg)
    fp.Move(k.VECTOR2I(int(round(k.FromMM(dx))), int(round(k.FromMM(dy)))))
    return e


def fill_zones(b):
    """Let KiCad's own zone filler pour the painted planes: other nets' tracks, pads and
    vias get the zone clearance cut out (no shorts in DRC / 3D), same-net copper connects."""
    zones = [z for z in b.Zones() if z.GetZoneName().startswith('pen ')]
    if not zones:
        return
    for z in zones:
        if hasattr(z, 'SetIslandRemovalMode'):
            z.SetIslandRemovalMode(k.ISLAND_REMOVAL_MODE_NEVER)
    try:
        b.BuildConnectivity()
        k.ZONE_FILLER(b).Fill(b.Zones())
    except Exception as e:                     # noqa: BLE001  (keep the unclipped pre-fill)
        print(f'zone fill failed: {e}', file=sys.stderr)


FPIDS = {}          # reference → "Lib:Footprint" written to the board (project export patches the schematic with it)
PLACED = []


def export_libs(dest_dir):
    """Project export: every footprint the board uses that is NOT a stock KiCad library
    footprint (our as-traced PCB_RevEng ones, imported easyeda parts) saved into project
    libraries beside the board, at the origin, unrotated, on the front."""
    dest_dir = Path(dest_dir)
    for fp, c, back in PLACED:
        nick, _, name = fp.GetFPIDAsString().partition(':')
        if nick != 'PCB_RevEng':             # imported easyeda parts are copied as downloaded
            continue
        lib = dest_dir / (nick + '.pretty')
        lib.mkdir(parents=True, exist_ok=True)
        if (lib / (name + '.kicad_mod')).is_file():
            continue
        try:
            f2 = k.FOOTPRINT(fp)
            if back:
                f2.Flip(f2.GetPosition(), k.FLIP_DIRECTION_LEFT_RIGHT)
            f2.SetOrientationDegrees(0)
            f2.SetPosition(k.VECTOR2I(0, 0))
            k.FootprintSave(str(lib), f2)
        except Exception as e:                 # noqa: BLE001
            print(f'library save failed for {name}: {e}', file=sys.stderr)


def main():
    src, dest, library = sys.argv[1:]
    d = json.loads(Path(src).read_text())
    opts = d.get('options') or {}
    mask = opts.get('mask') if opts.get('mask') in MASKS else 'Green'
    silk = opts.get('silk') if opts.get('silk') in SILKS else 'White'
    show_models = not opts.get('hideComponents')
    show_labels = not opts.get('hideLabels')
    b = k.BOARD()
    layers = {'front': k.F_Cu, 'back': k.B_Cu, **{f'inner{i}': getattr(k, f'In{i}_Cu') for i in range(1, 11)}}
    count = int(d['layerCount'])
    if count not in (1, 2, 4, 6, 8, 10, 12):
        raise ValueError('Invalid copper layer count')
    b.SetCopperLayerCount(max(2, count))
    b.GetDesignSettings().SetBoardThickness(mm(d['thickness']))
    outline = [pt(*q) for q in d['outline']]
    if not 3 <= len(outline) <= 4000:
        raise ValueError('Invalid board outline')
    for a, z in zip(outline, outline[1:] + outline[:1]):
        if a == z:
            continue
        s = k.PCB_SHAPE(b)
        s.SetShape(k.SHAPE_T_SEGMENT)
        s.SetStart(a); s.SetEnd(z); s.SetWidth(mm(.05)); s.SetLayer(k.Edge_Cuts)
        b.Add(s)
    for side, width, points, *rest in d['traces']:
        for a, z in zip(points, points[1:]):
            if a == z:
                continue
            t = k.PCB_TRACK(b)
            t.SetLayer(layers[side]); t.SetStart(pt(*a)); t.SetEnd(pt(*z)); t.SetWidth(mm(width))
            set_net(t, b, rest[0] if rest else '')
            b.Add(t)
    try:
        b.GetDesignSettings().m_CopperEdgeClearance = mm(EDGE_MM)
    except Exception:                          # noqa: BLE001
        pass
    try:
        clr = min(3.0, max(0.1, float(d.get('planeClearance') or CLEAR_MM)))
    except (TypeError, ValueError):
        clr = CLEAR_MM
    add_planes(b, layers, d.get('planes') or [], d.get('outline'), clr)
    for x, y, diameter, hole, start, end, *rest in d['vias']:
        v = k.PCB_VIA(b)
        through = start == 'front' and end == 'back'
        v.SetViaType(k.VIATYPE_THROUGH if through else k.VIATYPE_BLIND_BURIED)
        v.SetLayerPair(layers[start], layers[end]); v.SetPosition(pt(x, y)); v.SetWidth(mm(diameter)); v.SetDrill(mm(hole))
        set_net(v, b, rest[0] if rest else '')
        b.Add(v)
    for side, outline in d['pours']:
        poly = k.SHAPE_POLY_SET()
        poly.NewOutline()
        for x,y in outline:
            poly.Append(mm(x), mm(y))
        shape = k.PCB_SHAPE(b)
        shape.SetShape(k.SHAPE_T_POLY); shape.SetPolyShape(poly); shape.SetFilled(True); shape.SetLayer(layers[side])
        b.Add(shape)
    for c in d['components']:
        back = c['side'] == 'back'
        side = layers[c['side']]
        anchor = pt(c['x'], c['y'])
        angle = float(c['angle'])
        ref = c['ref']
        model = resolve_model(library, c.get('model')) or fuzzy_model(library, c.get('model'), [str(q[0]) for q in c['pads']])
        if model:
            print(f'model {ref}: {model[0]}:{model[1]}', file=sys.stderr)
        if model:
            lib, name = model
            fp = k.FootprintLoad(str(libdir(library, lib)), name)
            fp.SetFPIDAsString(f'{lib}:{name}')
            # Keep the library body / 3D model / silkscreen, but turn and shift it so its
            # numbered pads sit on our (as-traced) pads.
            b.Add(fp)
            fp.SetPosition(anchor)
            if back:
                fp.Flip(anchor, k.FLIP_DIRECTION_LEFT_RIGHT)
            fit_err = fit_orientation(fp, c['pads'], anchor, -angle)
            if fit_err > 0.6:
                print(f'warn {ref}: {lib}:{name} pads off by {fit_err:.2f} mm', file=sys.stderr)
            for pad in list(fp.Pads()):
                fp.Remove(pad)
        else:
            fp = k.FOOTPRINT(b)
            fp.SetLayer(side); fp.SetPosition(anchor)
            b.Add(fp)
            # our own (as-traced) footprint: a project-library footprint of its own
            fp.SetFPIDAsString('PCB_RevEng:' + re.sub(r'[^A-Za-z0-9_.+-]+', '_', f"{c.get('fpname') or 'FP'}_{ref}")[:80])
        uid = c.get('uuid')
        if isinstance(uid, str) and re.fullmatch(r'[0-9a-f-]{36}', uid):
            # linked to its schematic symbol (root sheet), so KiCad's Update PCB from Schematic matches it
            fp.SetPath(k.KIID_PATH('/' + uid))
            if hasattr(fp, 'SetSheetname'):
                fp.SetSheetname('Root'); fp.SetSheetfile(opts.get('schFile') or '')
        FPIDS[ref] = fp.GetFPIDAsString()
        PLACED.append((fp, c, back))
        fp.SetReference(ref)
        fp.SetValue(str(c.get('value') or '')[:60])
        fp.Reference().SetVisible(show_labels); fp.Value().SetVisible(False)
        silk_pos = c.get('silk')
        if isinstance(silk_pos, list) and len(silk_pos) >= 4:
            # the reference where it was placed in the editor (Silkscreen labels), at its size
            sx, sy, srot, sh = (float(v) for v in silk_pos[:4])
            ref_t = fp.Reference()
            ref_t.SetPosition(pt(sx, sy))
            ref_t.SetTextAngleDegrees(srot)
            ref_t.SetTextSize(k.VECTOR2I(mm(sh), mm(sh)))
            ref_t.SetTextThickness(mm(max(0.08, sh * 0.15)))
            ref_t.SetVisible(show_labels and not (len(silk_pos) > 4 and silk_pos[4]))
            ref_t.SetLayer(k.B_SilkS if back else k.F_SilkS)
        fp.SetDNP(bool(c['dnp']))
        if c['dnp'] or not show_models:
            fp.Models().clear()
        if not show_labels:
            for item in list(fp.GraphicalItems()):
                if item.GetLayer() in (k.F_SilkS, k.B_SilkS):
                    fp.Remove(item)
        for num, x, y, w, h, shape, hole, plated, *rest in c['pads']:
            pad = k.PAD(fp)
            pad.SetNumber(num)
            pad.SetPosition(pt(x,y)); pad.SetSize(pt(w,h)); pad.SetOrientationDegrees(-angle)
            pad.SetShape({'circle':k.PAD_SHAPE_CIRCLE,'oval':k.PAD_SHAPE_OVAL}.get(shape,k.PAD_SHAPE_RECT))
            if hole:
                pad.SetAttribute(k.PAD_ATTRIB_PTH if plated else k.PAD_ATTRIB_NPTH)
                pad.SetDrillSize(pt(hole,hole)); pad.SetLayerSet(k.PAD.PTHMask() if plated else k.PAD.UnplatedHoleMask())
            else:
                pad.SetAttribute(k.PAD_ATTRIB_SMD); pad.SetLayer(side)
                pad_layers = k.LSET()
                for ly in (side,k.B_Mask if back else k.F_Mask,k.B_Paste if back else k.F_Paste):
                    pad_layers.AddLayer(ly)
                pad.SetLayerSet(pad_layers)
            fp.Add(pad)
            set_net(pad, b, rest[0] if rest else '')
    fill_zones(b)
    if os.environ.get('BOARD_EXPORT_LIBS'):
        export_libs(os.environ['BOARD_EXPORT_LIBS'])
        Path(dest + '.fpids.json').write_text(json.dumps(FPIDS))
    if not b.Save(dest):
        raise RuntimeError('Failed to save render board')
    add_stackup(dest, mask, silk)


if __name__ == '__main__':
    main()
