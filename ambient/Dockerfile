# syntax=docker/dockerfile:1.11.0
FROM node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530
# The named chat context supplies the same locked runtime and broker client as Chat.
WORKDIR /app/chat
COPY --from=chat package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev --workspaces=false --no-audit --no-fund
COPY --from=chat --chmod=0444 packages/runtime/*.mjs ./packages/runtime/
COPY --from=chat --chmod=0444 packages/runtime/adapters/*.mjs ./packages/runtime/adapters/
WORKDIR /app/ambient
COPY --from=chat --chmod=0444 services/chat/executor/client.mjs services/chat/executor/broker-target.mjs ./executor/
COPY src ./src
COPY runtime ./runtime
RUN chmod -R a+rX src runtime executor ../chat/packages ../chat/package.json \
    && mkdir -p /data /workspace && chown node:node /data /workspace
USER node
RUN node --input-type=module -e "import '../chat/packages/runtime/index.mjs'; import './executor/client.mjs'"
WORKDIR /workspace
ENV FAIRY_HOME=/data AMBIENT_HOST=0.0.0.0
EXPOSE 8784
ENTRYPOINT ["/bin/sh", "/app/ambient/runtime/start.sh"]
