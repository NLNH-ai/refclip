FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS js
FROM python:3.12-slim-bookworm@sha256:632b142d1919e68b62ff253ce73cec78dc0ea7ae7809f096f50e36311ac3d0b2

RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates tini libatomic1 libstdc++6 \
    && rm -rf /var/lib/apt/lists/*
COPY --from=js /usr/local/bin/node /usr/local/bin/node
WORKDIR /app
COPY requirements.txt ./
RUN pip install --no-cache-dir --disable-pip-version-check -r requirements.txt \
    && node --version && python -I -m yt_dlp --version && ffmpeg -version
COPY app.py reel.py ./
ENV PYTHONDONTWRITEBYTECODE=1 PORT=10000 REFCLIP_YOUTUBE_PROVIDER=webdownloader
USER 65534:65534
EXPOSE 10000
ENTRYPOINT ["/usr/bin/tini", "--"]
# Debian's /bin/sh sets file size in 512-byte blocks. This also covers streams
# without an announced length and the final ffmpeg merge.
CMD ["sh", "-c", "ulimit -f 196608 && exec uvicorn app:app --host 0.0.0.0 --port \"$PORT\" --workers 1 --no-access-log"]
