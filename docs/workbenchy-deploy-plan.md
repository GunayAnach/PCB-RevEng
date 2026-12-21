# WorkBenchy: moving to Anach, sign-in and the Hermes connector

Status: plan + connector built, 2026-12-22. Nothing has been changed on Anach yet.

## Today (Mac Studio)
- `compose.yaml`: `workbenchy` (FastAPI + web app, 8780 HTTP / 8443 HTTPS) and `workbenchy-fp` (KiCad 10 renderer).
  Volumes keep their old names (`pcbreveng_certs`, `pcbreveng_data`, `pcbreveng_fpcache`).
- Deploy: `cd ~/.hermes/tools/pcb-reveng-checkout && git pull --ff-only && COMPOSE_PROJECT_NAME=workbenchy LAN_IP=192.168.2.170 ./run.sh`.
- Bind mounts: `/Volumes/AI-Models/OneDrive/Business Projects` → `/projects` (ro), `/Volumes/AI-Models/OneDrive/Schematics` → `/schematics` (rw).

## Hermes connector (built)
- Header chip **Hermes** (green = connected, red = not) opens *Connect to Hermes*: name, address, API key, model, Test, Save.
- Stored server-side in `/data/hermes.json` (data volume, mode 600). The key is write-only: the API never returns it.
- Container env (`AI_BASE_URL`, `AI_API_KEY`, `AI_MODEL`) stays the default; a saved connection overrides it; *Use defaults* forgets it.
- Everything AI goes through it: the `/ai/v1` relay (browser AI tools) and `@hermes` in live rooms.
- Checked 2026-12-22: from Anach, `http://192.168.2.170:8642/v1/models` answers 401 without a key, so the Studio's Hermes is reachable from Anach and only needs its API key.

## Anach (target), audited read-only 2026-12-22
- Linux Mint, x86_64, 8 CPUs, 23 GiB RAM (18 GiB available), 503 GB free on `/`. Plenty for both containers; `workbenchy-fp` runs natively on amd64 (no emulation, faster than on the Studio).
- Stack: `/home/user/hc/docker-compose.yml` (Ansible-generated), `service-nginx` + `service-authelia` + `service-cloudflared` (tunnel, `anach.housecontrol.au`), shared network `hc_hc_network`.
- **Port 8443 is taken by `unificontroller`**: WorkBenchy must not publish 8443 there. It is served through Nginx instead.
- **No Schematics copy on Anach yet**: this is the blocker (step 1).
- Anach is due to be rebuilt on Zorin, so every change goes into Ansible (hc-services role), not by hand.

## Move plan
1. **Schematics on Anach.** One sync tool per tree: OneDrive (rclone bisync or the OneDrive client) into `/home/user/hc/data/schematics`. Stop the Studio USB sync for that tree at cut-over so there are never two writers. Until then the Studio stays the WorkBenchy host.
2. **Compose service in Ansible** (`hc-services`): `workbenchy` + `workbenchy-fp`, built from the repo, joined to `hc_hc_network`, no host ports except `127.0.0.1:8780`. Bind mounts: schematics (rw), projects (ro). Volume `workbenchy_data` for `/data` (rooms, caches, `hermes.json`).
3. **Hostname + sign-in**: `workbenchy.anach.housecontrol.au` (or a LAN name) → Nginx → Authelia gate (2FA) → `workbenchy:8780`. Bypass only `/donor-upload.html` + `POST /api/donor/photo` from the LAN (phone uploads) and `/mcp` (bearer token, step 5).
4. **Connect Hermes**: Hermes chip on the new host → address `http://192.168.2.170:8642/v1` + the Studio Hermes API key, once. If Hermes moves later, change the address only.
5. **Hermes → WorkBenchy (agent tools, MCP)**: `/mcp` endpoint in the same container, bearer token `WB_MCP_TOKEN` from the Ansible vault, registered in Hermes as a remote MCP server (tools below).
6. **Cut-over**: copy `pcbreveng_data` → `workbenchy_data` if room history matters, deploy on Anach, verify, stop the Studio containers (keep images a week for rollback).

## Hermes tools over MCP (next phase)
| Tool | Does |
|---|---|
| `donor_search(q)` | the Donor search (look-alikes, wildcards, lot codes, aliases) |
| `donor_boards(filter)` | board list with photo / boardview / parts state |
| `donor_board(board)` | one board's parts, boxes, notes and files |
| `donor_alias(marking, mpn)` | teach the alias table |
| `board_open(board, ref?)` | open a board in the user's WorkBenchy page (live room) at a part |
| `board_box(board, ref, marking, rect, side)` | add a box (review-tagged) |
| `board_summary` / `board_ops` | the existing live-room summary / ops |

The live-room bridge (`/api/live/<room>/cmd`) and `/api/donor/*` already exist; MCP wraps them.
