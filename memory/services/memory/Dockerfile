FROM node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS ui
WORKDIR /build
COPY package.json package-lock.json ./
COPY packages/ui/package.json ./packages/ui/
COPY services/memory/ui/package.json ./services/memory/ui/
RUN npm ci --workspace agent-memory-ui --include-workspace-root=false --no-audit --no-fund
COPY packages/ui/colors.css ./packages/ui/
COPY services/memory/ui ./services/memory/ui
RUN npm run build --workspace agent-memory-ui

FROM python:3.13.18-slim-bookworm@sha256:f0fa218d5b06f9b9235024fa061cde2cb141f726de52134471053d2d9b5324a3

WORKDIR /app
ENV PYTHONDONTWRITEBYTECODE=1 \
    MEMORY_BIND=0.0.0.0 \
    MEMORY_DB_PATH=/data/memory.sqlite3

RUN install -d -m 0700 -o 10001 -g 10001 /data
COPY services/memory/memory.py services/memory/dream_api.py services/memory/dreams.py services/memory/dream_rank.py services/memory/dream_embedding.py ./
COPY --from=ui /build/services/memory/ui/dist/ ./ui/dist/

USER 10001:10001
EXPOSE 8782
CMD ["python", "-m", "memory"]
