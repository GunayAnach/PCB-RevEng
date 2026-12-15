# Footprint preview renderer (2D SVG + 3D PNG) — official KiCad image incl. libraries & 3D models.
# amd64 only upstream; on Apple Silicon it runs under emulation (results are cached).
FROM kicad/kicad:10.0.8-full
USER root
COPY tools/fp-preview-server.py /opt/fp-preview-server.py
ENV FP_CACHE=/cache FP_PORT=8791 HOME=/tmp
RUN mkdir -p /cache && chown kicad:kicad /cache
USER kicad
EXPOSE 8791
ENTRYPOINT ["python3", "-u", "/opt/fp-preview-server.py"]
