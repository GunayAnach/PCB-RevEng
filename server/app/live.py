"""Live rooms: server-relayed multiplayer + an AI editor.

Browser side (js/hc-live.js) plugs a WebSocket into upstream's multiplayer as one
"peer", so the existing WebRTC sync code (state cores, cursors, selections, chat,
image sharing, host rights) works unchanged — no invite/reply codes, any device on
the LAN joins a named room.

  WS  /mp/ws?room=bench&name=Gunay   first socket in a room is the HOST (authoritative)

AI editor (Hermes, scripts): commands are executed INSIDE the host's page by the app's
own functions (footprint generator, net merge, undo) and the result syncs to everyone
like a human guest's edit.

  GET  /api/live                      rooms + members
  POST /api/live/{room}/cmd           {"ops":[...], "note":"why"} → per-op results
                                      (see js/hc-live.js HCLive.OPS for the op list)
"""
import asyncio
import itertools
import json
import time


def _j(o):
    return json.dumps(o, separators=(",", ":"))

from fastapi import APIRouter, HTTPException, WebSocket, WebSocketDisconnect

router = APIRouter()
AI_ID = "hermes-ai"
AI_NAME = "Hermes AI"
AI_COLOR = "#ff3df2"


class Member:
    def __init__(self, ws: WebSocket, name: str):
        self.ws = ws
        self.name = name[:32] or "guest"
        self.mp_id = None          # peer id announced in its "hi"
        self.host = False
        self.joined = time.time()
        self.lock = asyncio.Lock()

    async def send(self, s: str):
        async with self.lock:
            await self.ws.send_text(s)


class Room:
    def __init__(self, name):
        self.name = name
        self.members: list[Member] = []
        self.pending: dict[str, asyncio.Future] = {}

    @property
    def host(self):
        return next((m for m in self.members if m.host), None)

    async def broadcast(self, s: str, except_: Member | None = None):
        for m in list(self.members):
            if m is not except_:
                try:
                    await m.send(s)
                except Exception:  # noqa: BLE001
                    pass


rooms: dict[str, Room] = {}

# ---- chat history: kept per room name (outlives the room), persisted in the data volume ----
import os
from pathlib import Path as _P
DATA = _P(os.environ.get("DATA_DIR", "/data"))
HIST_MAX = 300
_hist: dict[str, list] = {}


def _hist_file(room):
    return DATA / f"chat-{room}.json"


def history(room):
    if room not in _hist:
        try:
            _hist[room] = json.loads(_hist_file(room).read_text())[-HIST_MAX:]
        except (OSError, ValueError):
            _hist[room] = []
    return _hist[room]


def remember_chat(room, raw):
    try:
        m = json.loads(raw)
    except ValueError:
        return
    h = history(room)
    h.append({"name": str(m.get("name", ""))[:32], "color": str(m.get("color", ""))[:9],
              "text": str(m.get("text", ""))[:255], "ts": int(time.time())})
    del h[:-HIST_MAX]
    try:
        DATA.mkdir(parents=True, exist_ok=True)
        _hist_file(room).write_text(json.dumps(h))
    except OSError:
        pass
_seq = itertools.count(1)


def _room(name: str) -> Room:
    name = "".join(ch for ch in name if ch.isalnum() or ch in "-_")[:40] or "bench"
    return rooms.setdefault(name, Room(name))


@router.websocket("/mp/ws")
async def mp_ws(ws: WebSocket, room: str = "bench", name: str = ""):
    await ws.accept()
    r = _room(room)
    me = Member(ws, name)
    me.host = r.host is None
    r.members.append(me)
    await me.send(_j({"t": "_role", "host": me.host, "room": r.name,
                              "members": [m.name for m in r.members]}))
    await me.send(_j({"t": "_history", "items": history(r.name)}))
    if not me.host and r.host:
        # host re-broadcasts its full core on its next tick (newcomer gets the board)
        await r.host.send(_j({"t": "_joined", "name": me.name}))
    try:
        while True:
            raw = await ws.receive_text()
            if raw.startswith('{"t":"_'):
                try:
                    m = json.loads(raw)
                except ValueError:
                    continue
                if m.get("t") == "_airesult":
                    f = r.pending.pop(str(m.get("id")), None)
                    if f and not f.done():
                        f.set_result(m.get("results"))
                continue
            if me.mp_id is None and raw.startswith('{"t":"hi"'):
                try:
                    me.mp_id = json.loads(raw).get("from")
                except ValueError:
                    pass
            if raw.startswith('{"t":"chat"'):
                remember_chat(r.name, raw)
            if raw.startswith('{"t":"bye"'):
                continue   # a bye would drop the whole relay peer on the others
            await r.broadcast(raw, except_=me)
    except WebSocketDisconnect:
        pass
    finally:
        if me in r.members:
            r.members.remove(me)
        if me.mp_id:
            await r.broadcast(_j({"t": "_left", "from": me.mp_id, "name": me.name}))
        if me.host and r.members:
            # promote the longest-connected member; it already holds the synced board
            nxt = min(r.members, key=lambda m: m.joined)
            nxt.host = True
            await nxt.send(_j({"t": "_role", "host": True, "room": r.name, "promoted": True}))
        if not r.members:
            for f in r.pending.values():
                if not f.done():
                    f.set_result(None)
            rooms.pop(r.name, None)


@router.get("/api/live")
def live_rooms():
    return {"rooms": [{"room": r.name, "members": [{"name": m.name, "host": m.host} for m in r.members]}
                      for r in rooms.values()]}


@router.post("/api/live/{room}/cmd")
async def live_cmd(room: str, body: dict):
    r = rooms.get(room)
    if not r or not r.host:
        raise HTTPException(404, f"room '{room}' has no host page open — open the app and join the room")
    ops = body.get("ops")
    if not isinstance(ops, list) or not ops:
        raise HTTPException(400, "ops must be a non-empty list")
    cid = str(next(_seq))
    fut = asyncio.get_running_loop().create_future()
    r.pending[cid] = fut
    await r.host.send(_j({"t": "_aiops", "id": cid, "ops": ops, "note": str(body.get("note", ""))[:255],
                                  "who": {"id": AI_ID, "name": AI_NAME, "color": AI_COLOR}}))
    try:
        res = await asyncio.wait_for(fut, timeout=float(body.get("timeout", 120)))
    except asyncio.TimeoutError:
        r.pending.pop(cid, None)
        raise HTTPException(504, "host page did not answer (tab asleep or closed?)")
    if res is None:
        raise HTTPException(410, "room closed")
    return {"room": r.name, "results": res}
