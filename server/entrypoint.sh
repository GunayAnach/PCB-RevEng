#!/bin/sh
# HTTP on 8780 and HTTPS (self-signed, generated once into the certs volume) on 8443.
# HTTPS gives the browser a "secure context", which the app's key vault needs.
set -e
CERT=/certs/server.crt
KEY=/certs/server.key
if [ ! -f "$CERT" ]; then
  openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -keyout "$KEY" -out "$CERT" \
    -subj "/CN=pcb-retracer" \
    -addext "subjectAltName=DNS:localhost,DNS:pcb-retracer,IP:127.0.0.1${LAN_IP:+,IP:$LAN_IP}" >/dev/null 2>&1
fi
uvicorn app.main:app --host 0.0.0.0 --port 8780 --proxy-headers &
exec uvicorn app.main:app --host 0.0.0.0 --port 8443 --ssl-keyfile "$KEY" --ssl-certfile "$CERT"
