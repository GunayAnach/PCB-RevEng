# Footprint preview renderer (2D SVG + 3D PNG) — official KiCad image incl. libraries & 3D models.
# amd64 only upstream; on Apple Silicon it runs under emulation (results are cached).
FROM kicad/kicad:10.0.8-full
USER root
# JLCPCB / LCSC part import (symbol + footprint + 3D model) into the global library on /cache/lib
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends python3-pip >/dev/null \
 && python3 -m pip install -q --break-system-packages --root-user-action=ignore easyeda2kicad \
 && rm -rf /var/lib/apt/lists/* /root/.cache
COPY tools/fp-preview-server.py /opt/fp-preview-server.py
COPY tools/board-preview-build.py /opt/board-preview-build.py
ENV FP_CACHE=/cache/img FP_PORT=8791 XDG_CACHE_HOME=/cache/xdg
ENV FP_USER_LIB=/cache/lib
RUN mkdir -p /cache/img /cache/xdg /cache/lib && chown -R kicad:kicad /cache
USER kicad
EXPOSE 8791
ENTRYPOINT ["python3", "-u", "/opt/fp-preview-server.py"]
