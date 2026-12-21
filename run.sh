#!/usr/bin/env bash
# Start WorkBenchy on the Studio. The Hermes API key is read from
# ~/.hermes/.env at launch and passed only as an environment variable, so it is
# never written into this OneDrive-synced folder.
set -euo pipefail
cd "$(dirname "$0")"
colima status >/dev/null 2>&1 || colima start
if [[ -z "${AI_API_KEY:-}" && -f "$HOME/.hermes/.env" ]]; then
  AI_API_KEY="$(grep -E '^API_SERVER_KEY=' "$HOME/.hermes/.env" | head -1 | cut -d= -f2- | tr -d '"'"'"'')"
  export AI_API_KEY
fi
export LAN_IP="${LAN_IP:-$(ipconfig getifaddr en0 2>/dev/null || true)}"
docker compose up -d --build "$@"
echo "WorkBenchy: https://${LAN_IP:-localhost}:8443/  (or http://${LAN_IP:-localhost}:8780/)"
