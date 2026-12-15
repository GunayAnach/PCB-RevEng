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

# ---- @hermes in room chat: the AI reads the message (+ recent chat + board summary) and
# replies in the room, mentioning the asker so they get a notification. Answers only: chat
# never edits the board (edits stay with the reviewed AI-editor API).
import re
import httpx

AI_MENTION = re.compile(r"@(hermes|ai)\b", re.I)
AI_BASE = os.environ.get("AI_BASE_URL", "").rstrip("/")
AI_KEY = os.environ.get("AI_API_KEY", "")
AI_MODEL = os.environ.get("AI_MODEL", "hermes-agent")
_ai_busy: set[str] = set()


async def _host_ops(r, ops, timeout=20.0):
    if not r.host:
        return None
    cid = str(next(_seq))
    fut = asyncio.get_running_loop().create_future()
    r.pending[cid] = fut
    await r.host.send(_j({"t": "_aiops", "id": cid, "ops": ops, "note": "",
                          "who": {"id": AI_ID, "name": AI_NAME, "color": AI_COLOR}}))
    try:
        return await asyncio.wait_for(fut, timeout)
    except asyncio.TimeoutError:
        r.pending.pop(cid, None)
        return None


def _brief(summary):
    """compact board text for the prompt (refs, values, footprints, nets, pin nets)"""
    if not summary:
        return "(board summary unavailable)"
    lines = [f"Board {summary.get('board')} · {len(summary.get('components', []))} parts · "
             f"{len(summary.get('traces', []))} traces · {len(summary.get('vias', []))} vias · scale {summary.get('pxPerMm')} px/mm"]
    for c in summary.get("components", [])[:150]:
        size = (c.get("fpParams") or {}).get("size") or (c.get("fpParams") or {}).get("pkg") or ""
        pins = ", ".join(f"{p.get('num')}={p.get('net')}" for p in c.get("pins", []) if p.get("net"))
        lines.append(f"{c.get('ref')} {c.get('value') or '?'} [{c.get('fpId')} {size}] {c.get('side')}"
                     + (f" '{c.get('part')}'" if c.get("part") else "") + (f" pins: {pins}" if pins else "")
                     + (" MOD" if c.get("mod") else ""))
    lines.append("Nets: " + ", ".join(summary.get("nets", [])[:200]))
    sel = summary.get("selection")
    if sel:
        lines.append(f"Host's current selection: {sel}")
    return "\n".join(lines)


async def _post_ai(r, text):
    m = {"t": "chat", "from": AI_ID, "name": AI_NAME, "color": AI_COLOR, "text": text[:255]}
    raw = _j(m)
    remember_chat(r.name, raw)
    await r.broadcast(raw)


async def ai_answer(r, cm):
    asker = str(cm.get("name") or "someone")[:32]
    if r.name in _ai_busy:
        await _post_ai(r, f"@{asker} I'm still answering the previous question — ask again in a moment.")
        return
    _ai_busy.add(r.name)
    try:
        await r.broadcast(_j({"t": "_aistatus", "text": f"{AI_NAME} is reading @{asker}'s message…"}))
        res = await _host_ops(r, [{"op": "summary"}])
        summary = res[0].get("result") if res and res[0].get("ok") else None
        chat = "\n".join(f"{h['name']}: {h['text']}" for h in history(r.name)[-25:])
        system = ("You are Hermes AI, a participant in a live PCB reverse-engineering room (photo tracing tool, "
                  "KiCad export). Reply in plain text, 1-4 short sentences, under 230 characters, no markdown. "
                  "Be concrete about refs, nets and footprints. Say clearly when something is unverified from the "
                  "photos. You cannot change the board from chat: if an edit is needed, say what to change. "
                  "Do not run tools, commands or file operations for this reply. "
                  "Do not greet or address the user by name — your reply is already prefixed with their @mention.")
        user = f"Board:\n{_brief(summary)}\n\nRecent room chat (oldest first):\n{chat}\n\nAnswer {asker}'s latest message."
        headers = {"Content-Type": "application/json"}
        if AI_KEY:
            headers["Authorization"] = f"Bearer {AI_KEY}"
        async with httpx.AsyncClient(timeout=180) as c:
            resp = await c.post(f"{AI_BASE}/chat/completions", headers=headers,
                                json={"model": AI_MODEL, "stream": False,
                                      "messages": [{"role": "system", "content": system},
                                                   {"role": "user", "content": user}]})
        resp.raise_for_status()
        text = (resp.json().get("choices") or [{}])[0].get("message", {}).get("content") or ""
        text = " ".join(str(text).split())
        if not text:
            raise ValueError("empty reply")
        # the model often greets the asker itself ("@Gunay …", "Gunay, …") — drop that,
        # the line already starts with the @mention
        lead = re.compile(r"^(?:(?:(?:hi|hello|hey|thanks|thank you|ok|sure|yes|no)[\s,!]+)?@?(?:" + re.escape(asker) + r"|"
                          + re.escape(asker.replace(" ", "")) + r")\b[\s,:;.!—-]*)+", re.I)
        stripped = lead.sub("", text).strip()
        text = stripped or re.sub(r"\s*@?" + re.escape(asker) + r"\b", "", text, flags=re.I).strip() or text
        body = f"@{asker} {text}"
        # long answers go out as several chat lines (chat caps each line at 255)
        while body:
            cut = body if len(body) <= 250 else body[:250].rsplit(" ", 1)[0]
            await _post_ai(r, cut)
            body = body[len(cut):].strip()
    except Exception as e:  # noqa: BLE001
        await _post_ai(r, f"@{asker} sorry, I couldn't answer ({type(e).__name__}). Try again or ask in Hermes.")
    finally:
        _ai_busy.discard(r.name)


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
    await r.broadcast(_j({"t": "_members", "names": [m.name for m in r.members]}))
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
                try:
                    cm = json.loads(raw)
                except ValueError:
                    cm = {}
                if cm.get("name"):
                    me.name = str(cm["name"])[:32]
                txt = str(cm.get("text", ""))
                alone = len(r.members) == 1 and not re.match(r"\s*@(?!hermes\b|ai\b)\S", txt, re.I)
                if cm.get("from") != AI_ID and (alone or AI_MENTION.search(txt)):
                    asyncio.create_task(ai_answer(r, cm))
            elif raw.startswith('{"t":"hi"') or raw.startswith('{"t":"cur"'):
                try:
                    nm = json.loads(raw).get("name")
                    if nm:
                        me.name = str(nm)[:32]
                except ValueError:
                    pass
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
        await r.broadcast(_j({"t": "_members", "names": [m.name for m in r.members]}))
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
