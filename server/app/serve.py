"""Run HTTP (8780) and HTTPS (8443) in ONE process so live rooms are shared by both."""
import asyncio
import os

import uvicorn


async def main():
    common = dict(app="app.main:app", host="0.0.0.0", proxy_headers=True, ws_max_size=64 << 20)
    servers = [uvicorn.Server(uvicorn.Config(port=8780, **common))]
    key, cert = os.environ.get("SSL_KEY", "/certs/server.key"), os.environ.get("SSL_CERT", "/certs/server.crt")
    if os.path.exists(cert):
        servers.append(uvicorn.Server(uvicorn.Config(port=8443, ssl_keyfile=key, ssl_certfile=cert, **common)))
    await asyncio.gather(*(s.serve() for s in servers))


if __name__ == "__main__":
    asyncio.run(main())
