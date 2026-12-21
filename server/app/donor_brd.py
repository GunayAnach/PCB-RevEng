# SPDX-License-Identifier: Apache-2.0
# Format handling adapted from Wrench Board by Alexis Chapellier,
# v1.1.1 (e555f354ccb1ea2c6c4433747abe93e03b144a06),
# api/board/parser/{brd2,test_link}.py; see donor_brd.LICENSE.
# Modified for bounded input, WorkBenchy's logical pad schema, and alignment
# of bottom pads to the outline as specified by OpenBoardView's BRD2 reader.
"""Plain-text .brd import only; no physical routing or measurement data."""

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
    n_outline, n_parts, n_pins, n_nails = map(_count, _fields(counts, 4, "var_data"))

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


def parse(raw):
    if not raw or not raw.strip(b"\x00 \t\r\n"):
        raise UnsupportedBoard("Boardview is empty or has no readable file content")
    if raw.count(b"\r") + raw.count(b"\n") > _MAX_LINE_BREAKS:
        raise BoardTooLarge("too many text lines")
    try:
        text = raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        raise UnsupportedBoard("Unsupported boardview; expected a plain-text .brd export") from None
    if "\x00" in text:
        raise UnsupportedBoard("Unsupported boardview; expected a plain-text .brd export")
    lines = [line for source in text.replace("\r\n", "\n").replace("\r", "\n").split("\n")
             if (line := source.strip())]
    if lines and lines[0].startswith("str_length:"):
        return _parse_test_link(lines)
    for start, line in enumerate(lines[:2]):
        if line.startswith("BRDOUT:"):
            return _parse_brd2(lines, start)
    raise UnsupportedBoard("Unsupported boardview; expected a plain-text .brd export")
