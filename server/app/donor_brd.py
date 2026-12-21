# SPDX-License-Identifier: Apache-2.0
# Format handling adapted from Wrench Board by Alexis Chapellier,
# v1.1.1 (e555f354ccb1ea2c6c4433747abe93e03b144a06),
# api/board/parser/{brd2,test_link}.py; see donor_brd.LICENSE.
# Modified for bounded input, WorkBenchy's logical pad schema, and alignment
# of bottom pads to the outline as specified by OpenBoardView's BRD2 reader.
"""Boardview import: BRD2 and Test Link .brd (plain or obfuscated), .bdv (eM-Test ASC) and BVR3.
Pads, parts, nets and outline only; no copper routing."""

_MAX_ROWS = 60_000  # per section
_MAX_LINE_BREAKS = 480_000
_MAX_LABEL = 256
_SIDES = {0: "both", 1: "top", 2: "bottom"}


class UnsupportedBoard(ValueError):
    pass


class MalformedBoard(ValueError):
    pass


class BoardTooLarge(ValueError):
    pass


def _integer(token):
    if len(token) > 11 or not token.removeprefix("-").isascii() or not token.removeprefix("-").isdecimal():
        raise MalformedBoard("invalid integer")
    value = int(token)
    if not -(2**31) <= value < 2**31:
        raise MalformedBoard("integer out of range")
    return value


def _count(token):
    value = _integer(token)
    if value > _MAX_ROWS:
        raise BoardTooLarge("too many rows in a section")
    if value < 0:
        raise MalformedBoard("negative count")
    return value


def _label(value):
    if len(value) > _MAX_LABEL:
        raise BoardTooLarge("board label too long")
    return value or None


def _fields(row, count, section):
    fields = row.split(maxsplit=count)
    if len(fields) != count:
        raise MalformedBoard(f"invalid {section} row")
    return fields


def _parse_brd2(lines, start):
    pos = start

    def section(marker, header_fields=2):
        nonlocal pos
        if pos == len(lines):
            raise MalformedBoard(f"missing {marker} section")
        name, count, *rest = _fields(lines[pos], header_fields, marker)
        if name != marker:
            raise MalformedBoard(f"expected {marker} section")
        end = pos + 1 + _count(count)
        if end > len(lines):
            raise MalformedBoard(f"truncated {marker} section")
        rows = lines[pos + 1:end]
        pos = end
        return rows, rest

    outline_rows, dimensions = section("BRDOUT:", 4)
    _, height = map(_integer, dimensions)
    outline = [list(map(_integer, _fields(row, 2, "BRDOUT"))) for row in outline_rows]
    net_rows, _ = section("NETS:")
    nets = {0: None}
    for row in net_rows:
        id_token, _, net = row.replace("\t", " ").partition(" ")
        net_id = _integer(id_token)
        if net_id <= 0 or net_id in nets:
            raise MalformedBoard("invalid or duplicate NETS id")
        nets[net_id] = _label(net.strip())

    part_rows, _ = section("PARTS:")
    parts = []
    for row in part_rows:
        ref, x1, y1, x2, y2, first, side = _fields(row, 7, "PARTS")
        x1, y1, x2, y2, first, side = map(_integer, (x1, y1, x2, y2, first, side))
        # BRD2 stores the PARTS corners in the mounting side's frame. Only
        # bottom component bounds are flipped (distinct from the pad rule).
        if side == 2:
            y1, y2 = height - y1, height - y2
        parts.append((first, {
            "ref": _label(ref), "side": _SIDES.get(side, "both"),
            "bounds": [min(x1, x2), min(y1, y2), max(x1, x2), max(y1, y2)],
            "inferred": False,
        }))

    pin_rows, _ = section("PINS:")
    if pos < len(lines):
        section("NAILS:")  # probe points are not component pads
    if pos != len(lines):
        raise MalformedBoard("unexpected rows after PINS/NAILS")
    if pin_rows and (not parts or parts[0][0] != 0):
        raise MalformedBoard("pins without an owning part")
    pads = []
    ends = [first for first, _ in parts[1:]] + [len(pin_rows)]
    for (first, component), end in zip(parts, ends):
        if not 0 <= first <= end <= len(pin_rows):
            raise MalformedBoard("invalid PARTS pin offsets")
        for index in range(first, end):
            x, y, net_id, side = map(_integer, _fields(pin_rows[index], 4, "PINS"))
            if net_id not in nets or side not in _SIDES:
                raise MalformedBoard("unknown PINS net or side")
            # BRD2 gives non-top pins in the opposite Y frame. Normalize all
            # pads to a single board frame; the viewer may then mirror a view.
            pad = _pad(x, y if side == 1 else height - y,
                       component["ref"], index - first + 1, nets[net_id], _SIDES[side])
            if net_id:
                pad["netId"] = net_id
            pads.append(pad)
    return {"format": "brd2", "outline": outline, "pads": pads,
            "components": [component for _, component in parts]}


def _pad(x, y, ref, ordinal, net, side):
    # Neither plain-text pin record contains an actual package pin label.
    # Keep the legacy numeric string but expose file order, not physical pin 1.
    return {"x": x, "y": y, "ref": ref, "pin": str(ordinal),
            "ordinalFirst": ordinal == 1, "net": net, "side": side}


def _parse_test_link(lines):
    var = next((i for i, line in enumerate(lines[:4]) if line.startswith("var_data:")), None)
    if var is None:
        raise MalformedBoard("missing var_data section")
    counts = lines[var].removeprefix("var_data:").strip()
    pos = var + 1
    if not counts and pos < len(lines):
        counts = lines[pos]
        pos += 1
    fields = counts.split()
    if len(fields) < 4:
        raise MalformedBoard("invalid var_data row")
    n_outline, n_parts, n_pins, n_nails = map(_count, fields[:4])   # Apple exports add 2 extra numbers

    def section(count, *markers):
        nonlocal pos
        if pos == len(lines) or lines[pos] not in markers:
            if count == 0:
                return []
            raise MalformedBoard(f"missing {markers[0]} section")
        end = pos + 1 + count
        if end > len(lines):
            raise MalformedBoard(f"truncated {markers[0]} section")
        rows = lines[pos + 1:end]
        pos = end
        return rows

    outline = [list(map(_integer, _fields(row, 2, "Format")))
               for row in section(n_outline, "Format:", "format:")]
    part_rows = section(n_parts, "Parts:", "Pins1:")
    pin_rows = section(n_pins, "Pins:", "Pins2:")
    by_probe = {}
    for row in section(n_nails, "Nails:"):
        fields = row.split(maxsplit=4)
        if len(fields) < 4:
            raise MalformedBoard("invalid Nails row")
        probe, *_ = map(_integer, fields[:4])
        net = _label(fields[4]) if len(fields) == 5 else None
        if probe != -99:
            # Never infer a net if a reused probe id points to different nets.
            by_probe[probe] = net if by_probe.get(probe, net) == net else None
    if pos != len(lines):
        raise MalformedBoard("unexpected rows after Pins/Nails")

    pads = []
    components = []
    first = 0
    for owner, row in enumerate(part_rows, start=1):
        fields = row.split(maxsplit=3)
        if len(fields) < 3:
            raise MalformedBoard("invalid Parts row")
        ref = _label(fields[0])
        flags, end = map(_integer, fields[1:3])
        if flags < 0 or not first <= end <= n_pins:
            raise MalformedBoard("invalid Parts flags or pin offsets")
        side = "top" if flags == 1 or 4 <= flags < 8 else "bottom" if flags == 2 or flags >= 8 else "both"
        bounds = None
        for index in range(first, end):
            fields = pin_rows[index].split(maxsplit=4)
            if len(fields) < 4:
                raise MalformedBoard("invalid Pins row")
            x, y, probe, part = map(_integer, fields[:4])
            if part != owner:
                raise MalformedBoard("part offsets and pin owners disagree")
            net = _label(fields[4]) if len(fields) == 5 else by_probe.get(probe)
            pads.append(_pad(x, y, ref, index - first + 1, net, side))
            # Test Link supplies no part corners; use only its pad centers.
            if bounds is None:
                bounds = [x, y, x, y]
            else:
                x1, y1, x2, y2 = bounds
                bounds[:] = [min(x1, x), min(y1, y), max(x2, x), max(y2, y)]
        components.append({"ref": ref, "side": side, "bounds": bounds, "inferred": True})
        first = end
    if first != n_pins:
        raise MalformedBoard("pins without an owning part")
    return {"format": "test_link", "outline": outline, "pads": pads, "components": components}


_BRD_SIG = b"\x23\xe2\x63\x28"          # OpenBoardView: obfuscated Test Link .brd
_DEC_BRD = bytes((~(((c >> 6) & 3) | (c << 2))) & 0xFF if c not in (10, 13, 0) else c for c in range(256))
_MAX_BVR_LINES = 2_400_000
_MAX_PINS = 250_000


def decode_brd(raw):
    return raw.translate(_DEC_BRD)


def decode_bdv(raw):
    """BDV: each byte is (key - c); the key starts at 160 and steps per CRLF line (OpenBoardView)."""
    out = bytearray()
    key = 160
    i, n = 0, len(raw)
    while i < n:
        c = raw[i]
        if c == 13 and i + 1 < n and raw[i + 1] == 10:
            out += b"\n"; i += 2; key += 1
            if key > 285:
                key = 159
            continue
        out.append((key - c) & 0xFF); i += 1
    return bytes(out)


def _num(tok):
    try:
        v = float(tok)
    except ValueError:
        raise MalformedBoard("invalid number") from None
    if v != v or abs(v) > 1e9:
        raise MalformedBoard("number out of range")
    return v


def _bounds_from(pads):
    groups = {}
    for p in pads:
        r = p.get("r") or 0
        b = groups.get(p["ref"])
        if b is None:
            groups[p["ref"]] = [p["x"] - r, p["y"] - r, p["x"] + r, p["y"] + r]
        else:
            b[0] = min(b[0], p["x"] - r); b[1] = min(b[1], p["y"] - r)
            b[2] = max(b[2], p["x"] + r); b[3] = max(b[3], p["y"] + r)
    return groups


def _parse_asc(text):
    """Decoded .bdv (eM-Test ASC export): format.asc outline, pins.asc parts + pins. Inches -> mils."""
    sections, cur = {}, None
    for line in text.split("\n"):
        t = line.strip()
        if t.startswith("<<") and t.endswith(">>"):
            cur = t[2:-2].lower(); sections[cur] = []
        elif cur and t:
            sections[cur].append(t)
    if "pins.asc" not in sections:
        raise UnsupportedBoard("BDV without a pins section")
    outline = []
    for t in sections.get("format.asc", []):
        f = t.split()
        if len(f) == 3:
            try:
                outline.append([round(float(f[0]) * 1000, 1), round(float(f[1]) * 1000, 1)])
            except ValueError:
                pass
    pads, comps, ref, side = [], [], None, "top"
    ordinal = 0
    for t in sections["pins.asc"]:
        if t.startswith("Part ") and "(" in t:
            f = t.split()
            ref = _label(f[1]); side = "bottom" if "(B)" in t else "top"; ordinal = 0
            comps.append({"ref": ref, "side": side, "inferred": True})
            continue
        if ref is None:
            continue
        f = t.split()
        if len(f) < 5:
            continue
        try:
            x, y = float(f[2]) * 1000, float(f[3]) * 1000
        except ValueError:
            continue
        ordinal += 1
        if len(pads) >= _MAX_PINS:
            raise BoardTooLarge("too many pins")
        net = f[5] if len(f) > 5 and not f[5].isdigit() else None
        pin, name = f[0], f[1]
        pads.append({"x": round(x, 1), "y": round(y, 1), "ref": ref, "pin": pin, "name": name if name != pin else None,
                     "pin1": pin == "1" or name in ("1", "A1"), "ordinalFirst": ordinal == 1, "net": _label(net or ""), "side": side})
    bounds = _bounds_from(pads)
    comps = [dict(c, bounds=bounds[c["ref"]]) for c in comps if c["ref"] in bounds]
    return {"format": "bdv", "units": "mil", "outline": outline, "pads": pads, "components": comps, "yUp": True}


def _parse_bvr3(text):
    """BVRAW_FORMAT_3 (OpenBoardView BVR3): parts with real pin numbers/names, radius, MFG code; mils."""
    pads, comps, segments, outline = [], [], [], []
    part = pin = None
    lines = text.split("\n")
    if len(lines) > _MAX_BVR_LINES:
        raise BoardTooLarge("too many text lines")
    i = 0
    while i < len(lines):
        t = lines[i].strip(); i += 1
        if not t:
            continue
        key, _, val = t.partition(" ")
        val = val.strip()
        if key == "PART_NAME":
            part = {"ref": _label(val), "side": "top", "mount": "SMD", "mfg": None, "inferred": False}
        elif part is not None and pin is None and key == "PART_SIDE":
            part["side"] = "bottom" if val.upper().startswith("B") else "top"
        elif part is not None and pin is None and key == "PART_MOUNT":
            part["mount"] = val
        elif part is not None and pin is None and key == "PART_MFGCODE":
            part["mfg"] = _label(val)
        elif key == "PIN_ID" and part is not None:
            pin = {"ref": part["ref"], "pin": None, "name": None, "x": None, "y": None, "r": 0, "net": None,
                   "side": part["side"]}
        elif pin is not None and key == "PIN_NUMBER":
            pin["pin"] = val
        elif pin is not None and key == "PIN_NAME":
            pin["name"] = val or None
        elif pin is not None and key == "PIN_SIDE":
            pin["side"] = "bottom" if val.upper().startswith("B") else "both" if val.upper().startswith(("A", "T/B")) else "top"
        elif pin is not None and key == "PIN_ORIGIN":
            f = val.split()
            if len(f) >= 2:
                pin["x"], pin["y"] = round(_num(f[0]), 2), round(_num(f[1]), 2)
        elif pin is not None and key == "PIN_RADIUS":
            pin["r"] = abs(_num(val.split()[0])) if val else 0
        elif pin is not None and key == "PIN_NET":
            pin["net"] = _label(val) if val else None
        elif key == "PIN_END" and pin is not None:
            if pin["x"] is not None:
                if len(pads) >= _MAX_PINS:
                    raise BoardTooLarge("too many pins")
                if part["mount"].upper().startswith("T"):
                    pin["side"] = "both"
                pin["pin1"] = pin["pin"] in ("1", "A1") or pin["name"] in ("1", "A1")
                pads.append(pin)
            pin = None
        elif key == "PART_END" and part is not None:
            comps.append(part); part = None
        elif key in ("OUTLINE_SEGMENTED", "OUTLINE_POINTS"):
            f = val.split()
            nums = [_num(x) for x in f]
            if key == "OUTLINE_SEGMENTED":
                segments = [nums[k:k + 4] for k in range(0, len(nums) - 3, 4)]
            else:
                outline = [nums[k:k + 2] for k in range(0, len(nums) - 1, 2)]
    if not pads:
        raise MalformedBoard("BVR without pins")
    seen = set()
    for p in pads:                         # file-order first pad per part, as a fallback marker
        p["ordinalFirst"] = p["ref"] not in seen; seen.add(p["ref"])
    bounds = _bounds_from(pads)
    comps = [dict(c, bounds=bounds[c["ref"]]) for c in comps if c["ref"] in bounds]
    return {"format": "bvr3", "units": "mil", "outline": outline, "segments": segments, "pads": pads,
            "components": comps, "yUp": True}


def parse(raw):
    if not raw or not raw.strip(b"\x00 \t\r\n"):
        raise UnsupportedBoard("Boardview is empty or has no readable file content")
    head = raw[:64]
    if raw[:4] == _BRD_SIG:
        raw = decode_brd(raw).rstrip(b"\x00").replace(b"\x00", b" ")   # some exports pad with NULs
    elif head.startswith(b"dd:1.3?,") or head.startswith(b"dd:1"):
        text = decode_bdv(raw).decode("latin-1")
        return _parse_asc(text)
    elif b"BVRAW_FORMAT_3" in head:
        text = raw.decode("latin-1").replace("\r\n", "\n").replace("\r", "\n")
        return _parse_bvr3(text)
    elif raw[:4] in (b"\x04\x15\x13\x00", b"\x03\x10\x13\x00"):
        raise UnsupportedBoard("Cadence Allegro binary .brd: not readable here yet (FlexBV opens it)")
    elif head.startswith(b"$HEADER"):
        raise UnsupportedBoard("GenCAD .cad: not readable here yet")
    if raw.count(b"\r") + raw.count(b"\n") > _MAX_LINE_BREAKS:
        raise BoardTooLarge("too many text lines")
    try:
        text = raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        try:
            text = raw.decode("latin-1") if raw[:11] == b"str_length:" else None
        except UnicodeDecodeError:
            text = None
        if text is None:
            raise UnsupportedBoard("Unsupported boardview format") from None
    if "\x00" in text:
        raise UnsupportedBoard("Unsupported boardview format")
    lines = [line for source in text.replace("\r\n", "\n").replace("\r", "\n").split("\n")
             if (line := source.strip())]
    if lines and lines[0].startswith("str_length:"):
        out = _parse_test_link(lines)
        out["yUp"] = True
        return out
    for start, line in enumerate(lines[:2]):
        if line.startswith("BRDOUT:"):
            return _parse_brd2(lines, start)
    raise UnsupportedBoard("Unsupported boardview format")
