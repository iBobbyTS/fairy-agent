# syntax=docker/dockerfile:1.11.0
FROM --platform=$BUILDPLATFORM node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS panel
WORKDIR /app/web
COPY web/package.json web/package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --no-audit --no-fund
COPY web ./
RUN npm run build

FROM node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530
WORKDIR /app
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev --no-audit --no-fund \
    && install -d -m 0700 -o node -g node /data
COPY src src
COPY runtime runtime
COPY --from=panel /app/web/dist/panel.js ./web/dist/panel.js
USER node
ENV DSH_HOME=/data DSH_TELEMETRY_DISABLED=1
ENTRYPOINT ["/bin/sh", "/app/runtime/start.sh"]
