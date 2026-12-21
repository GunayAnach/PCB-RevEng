# WorkBenchy: deployment, sign-in and Hermes plan

Status: plan, 2026-12-21. WorkBenchy = this repo (formerly PCB RevEng, internal use only).

## Today (Mac Studio)
- `compose.yaml` runs two containers: `workbenchy` (FastAPI + web app, 8780 HTTP / 8443 HTTPS) and `workbenchy-fp` (KiCad 10 renderer).
  - Volumes keep their old names (`pcbreveng_certs`, `pcbreveng_data`, `pcbreveng_fpcache`), so the TLS cert, room chat history and footprint cache survive.
- Deploy: `cd ~/.hermes/tools/pcb-reveng-checkout && git pull --ff-only && COMPOSE_PROJECT_NAME=workbenchy LAN_IP=192.168.2.170 ./run.sh`.
- Docker starts at login (Homebrew service `colima`); the containers restart on their own (`unless-stopped`).
- Bind mounts:
  - `/Volumes/AI-Models/OneDrive/Business Projects` → `/projects` (read-only);
  - `/Volumes/AI-Models/OneDrive/Schematics` → `/schematics` (read-write, Donor Search).
- AI: `AI_BASE_URL` → Hermes API server on the host (`:8642/v1`), key read from `~/.hermes/.env` by `run.sh` at launch and never written to disk in the repo.

## Moving to the server (when the NAS sync is settled)
Everything that matters is either in the image, in the bind-mounted folders, or in rebuildable volumes, so the move is "same compose, different paths":
1. The server has a OneDrive-synced copy of `Schematics` (NAS). It is the only writer besides WorkBenchy itself: one sync tool per tree, never rsync alongside a bisync.
2. Set the env on the server: `SCHEMATICS_DIR`, `PROJECTS_DIR`, `AI_BASE_URL` (Hermes API on the server or the Studio), `AI_API_KEY` from the server's secret store, and `LAN_IP`.
3. `docker compose up -d --build`. `workbenchy-fp` is amd64-native there (faster than emulation on the Studio).
4. Old volumes: copy only `pcbreveng_data` if the room chat history matters. The cert is regenerated and the caches rebuild.

## Sign-in
- **People (browser):** put WorkBenchy behind the same Authelia forward-auth as the other HouseControl hosts, at a hostname on the server's reverse proxy. Nothing in the app needs to change; WorkBenchy trusts the proxy's `Remote-User` header for display names in live rooms.
- **Hermes (machine):** an MCP endpoint in the same container (`/mcp`, streamable HTTP) protected by a bearer token (`WB_MCP_TOKEN`, from the secret store; Authelia bypass rule for `/mcp` only). Register it in Hermes with `manage_connections install` (url + header `Authorization: Bearer ${WB_MCP_TOKEN}`). Move to OAuth later if Authelia's OIDC provider is enabled.

## Hermes tools (MCP, phase 3)
| Tool | Does |
|---|---|
| `donor_search(q)` | same as the Donor tab search (look-alikes, wildcards, lot codes, aliases) |
| `donor_boards(filter)` | board list with photo / boardview / parts state |
| `donor_board(board)` | one board's parts.json + files |
| `donor_alias(marking, mpn)` | teach the alias table |
| `board_open(board, ref?)` | open a board in the user's open WorkBenchy page (live room) and zoom to a part |
| `board_box(board, ref, marking, rect_mm, side)` | add a box (review-tagged) |
| `board_summary` / `board_ops` | the existing `hclive.py` summary / ops, as MCP |
| `boardview_import(board)` | parse the folder's boardview into suggested boxes (phase 2) |

The live-room bridge (`/api/live/<room>/cmd`) already exists; the MCP tools wrap it plus the `/api/donor/*` endpoints, so no logic is duplicated.
