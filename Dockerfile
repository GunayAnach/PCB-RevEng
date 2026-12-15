FROM python:3.12-slim
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
RUN apt-get update && apt-get install -y --no-install-recommends libglib2.0-0 openssl \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY server/requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY server/app ./app
COPY server/entrypoint.sh /entrypoint.sh
COPY . ./web
RUN chmod +x /entrypoint.sh
EXPOSE 8780 8443
ENTRYPOINT ["/entrypoint.sh"]
