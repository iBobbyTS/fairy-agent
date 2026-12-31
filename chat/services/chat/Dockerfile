# syntax=docker/dockerfile:1.11.0
# The compiled JavaScript and browser assets are portable across image targets.
FROM --platform=$BUILDPLATFORM node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS build-ui
WORKDIR /app/chat
COPY package.json package-lock.json ./
COPY services/chat/package.json ./services/chat/
COPY packages/contracts/package.json ./packages/contracts/
COPY packages/ui/package.json ./packages/ui/
RUN --mount=type=cache,target=/root/.npm npm ci --no-audit --no-fund
COPY packages/contracts/chat.ts packages/contracts/document-merge.ts ./packages/contracts/
# Only the explicitly allowed UI sources in Dockerfile.dockerignore enter the build.
COPY packages/ui/ ./packages/ui/
COPY services/chat/tsconfig.host.json services/chat/tsconfig.ui.json services/chat/vite.config.ts ./services/chat/
COPY services/chat/scripts/build.mjs ./services/chat/scripts/
COPY services/chat/src ./services/chat/src
COPY services/chat/runtime ./services/chat/runtime
COPY services/chat/executor/broker-target.d.mts services/chat/executor/client.d.mts ./services/chat/executor/
RUN npm run build:ui --workspace agent-chat

FROM build-ui AS build
COPY packages/runtime/ ./packages/runtime/
RUN npm run build:host --workspace agent-chat

FROM node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends ripgrep && rm -rf /var/lib/apt/lists/*
WORKDIR /app/chat
COPY package.json package-lock.json ./
COPY services/chat/package.json ./services/chat/
COPY packages/contracts/package.json ./packages/contracts/
COPY packages/ui/package.json ./packages/ui/
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev --no-audit --no-fund
# Same MIT-licensed DeepSeek V4 tokenizer as Memory, outside this build context.
ADD --chmod=0444 --checksum=sha256:8f9f37ca37fdc4f5fd36d5cf4d3b0e8392edb4e894fd10cc0d70b4957c8633cf https://huggingface.co/deepseek-ai/DeepSeek-V4-Flash/resolve/60d8d70770c6776ff598c94bb586a859a38244f1/tokenizer.json /app/chat/services/chat/runtime/tokenizer/tokenizer.json
ADD --chmod=0444 --checksum=sha256:f2c6c602815669d292889e5be8c802f2ed950653b77999b1584e8e6aed25d040 https://huggingface.co/deepseek-ai/DeepSeek-V4-Flash/resolve/60d8d70770c6776ff598c94bb586a859a38244f1/LICENSE /app/chat/services/chat/runtime/tokenizer/LICENSE
COPY --chmod=0444 packages/contracts/document-merge.ts ./packages/contracts/
COPY --chmod=0444 packages/runtime/*.mjs ./packages/runtime/
COPY --chmod=0444 packages/runtime/adapters/*.mjs ./packages/runtime/adapters/
COPY --from=build /app/chat/services/chat/dist ./services/chat/dist
COPY services/chat/runtime ./services/chat/runtime
COPY services/chat/executor/broker-target.mjs ./services/chat/executor/
COPY services/chat/executor/client.mjs ./services/chat/executor/
COPY services/chat/scripts/check-executor.mjs ./services/chat/scripts/
# Keep the NAS preflight command stable across upgrades and rollbacks.
RUN mkdir -p /app/services/chat/scripts \
    && ln -s /app/chat/services/chat/scripts/check-executor.mjs /app/services/chat/scripts/check-executor.mjs \
    && chmod -R a+rX services/chat packages package.json \
    && mkdir -p /data /workspace && chown node:node /data /workspace \
    && install -d -m 0700 -o node -g node /run/chat-sandbox
USER node
WORKDIR /workspace
ENV FAIRY_HOME=/data
RUN node --input-type=module -e "import '/app/chat/packages/runtime/index.mjs'"
ENTRYPOINT ["node", "/app/chat/services/chat/dist/host/main.mjs"]

FROM runtime AS probe
COPY --chmod=0444 services/chat/test/probe/observer.mjs /app/chat/services/chat/test/probe/
USER root
RUN chmod 0555 /app/chat/services/chat/test /app/chat/services/chat/test/probe
USER node
RUN test -r /app/chat/services/chat/test/probe/observer.mjs

FROM python:3.13.18-slim-bookworm@sha256:f0fa218d5b06f9b9235024fa061cde2cb141f726de52134471053d2d9b5324a3 AS sandbox-download
ADD --checksum=sha256:2e064d3fb8172471d39d741348efa722349c40b96301f69968dff714999c584b https://github.com/brettcannon/cpython-wasi-build/releases/download/v3.14.7/python-3.14.7-wasi_sdk-24.zip /python.zip
RUN python -m zipfile -e /python.zip /python-wasi

FROM sandbox-download AS wasmtime-amd64
ADD --checksum=sha256:a18020674fac4107f329bc9ed720ea9c88e4b30a61e8a527787bcce051123d32 https://github.com/bytecodealliance/wasmtime/releases/download/v51.0.0/wasmtime-v51.0.0-x86_64-linux.tar.xz /wasmtime.tar.xz

FROM sandbox-download AS wasmtime-arm64
ADD --checksum=sha256:a263f34aefad1b24ba4d9ca635ddfea415f4acfe3f3f1bb6d4525c34fc6a7397 https://github.com/bytecodealliance/wasmtime/releases/download/v51.0.0/wasmtime-v51.0.0-aarch64-linux.tar.xz /wasmtime.tar.xz

FROM wasmtime-${TARGETARCH} AS sandbox-build
RUN python -m tarfile --filter data -e /wasmtime.tar.xz /build \
    && install -m 0755 /build/wasmtime-*/wasmtime /usr/local/bin/wasmtime \
    && install -m 0644 /build/wasmtime-*/LICENSE /build/wasmtime-LICENSE \
    && wasmtime compile --target "$(uname -m)-unknown-linux-gnu" -W epoch-interruption=y \
        -o /python-wasi/python.cwasm /python-wasi/python.wasm

FROM node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS sandbox
COPY --from=sandbox-build /usr/local/bin/wasmtime /usr/local/bin/wasmtime
COPY --from=sandbox-build /build/wasmtime-LICENSE /usr/local/share/doc/wasmtime/LICENSE
COPY --from=sandbox-build /python-wasi/python.cwasm /opt/python-wasi/python.cwasm
COPY --from=sandbox-build /python-wasi/lib /opt/python-wasi/lib
COPY --from=sandbox-build /python-wasi/LICENSE /opt/python-wasi/LICENSE
COPY services/chat/runtime/fairy_display.py /opt/python-wasi/lib/python3.14/fairy_display.py
COPY services/chat/runtime/sandbox.mjs services/chat/runtime/display-table.mjs /app/
RUN chmod 0444 /app/sandbox.mjs /app/display-table.mjs /opt/python-wasi/lib/python3.14/fairy_display.py && install -d -m 0700 -o node -g node /run/chat-sandbox
USER node
RUN test -r /app/sandbox.mjs && test -r /opt/python-wasi/lib/python3.14/fairy_display.py
CMD ["node", "/app/sandbox.mjs"]

FROM node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS documents
RUN apt-get update && apt-get install -y --no-install-recommends python3-venv ffmpeg libgomp1 poppler-utils tesseract-ocr tesseract-ocr-eng tesseract-ocr-chi-sim libreoffice-writer libreoffice-calc libreoffice-impress fonts-noto-cjk \
    && python3 -m venv /opt/parser \
    && /opt/parser/bin/pip install --no-cache-dir 'pdfplumber==0.11.7' 'pypdf==5.9.0' 'python-docx==1.2.0' 'openpyxl==3.1.5' 'python-pptx==1.0.2' 'pywhispercpp==1.5.1' \
    && rm -rf /var/lib/apt/lists/* \
    && install -d -m 0700 -o node -g node /run/chat-documents
# Multilingual Whisper tiny, pinned at build time; the parser has no network at runtime.
ADD --chmod=0444 --checksum=sha256:be07e048e1e599ad46341c8d2a135645097a538221678b7acdd1b1919c6e1b21 https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-tiny.bin /opt/parser/ggml-tiny.bin
COPY services/chat/runtime/documents.mjs services/chat/runtime/documents.py services/chat/runtime/media.py /app/
RUN chmod 0644 /app/documents.mjs /app/documents.py /app/media.py
USER node
CMD ["node", "/app/documents.mjs"]

FROM node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS documents-relay
COPY services/chat/runtime/documents-relay.mjs /app/runtime/
COPY services/chat/executor/broker-target.mjs services/chat/executor/client.mjs /app/executor/
RUN chmod -R a+rX /app/runtime /app/executor && install -d -m 0700 -o node -g node /run/chat-documents
USER node
RUN test -r /app/runtime/documents-relay.mjs && test -r /app/executor/broker-target.mjs
CMD ["node", "/app/runtime/documents-relay.mjs"]

FROM node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS preview-base
RUN apt-get update && apt-get install -y --no-install-recommends chromium-headless-shell fonts-noto-cjk && rm -rf /var/lib/apt/lists/* && install -d -m 0700 -o node -g node /run/chat-preview

FROM preview-base AS preview
WORKDIR /app
COPY --from=build-ui /app/chat/node_modules/playwright-core ./node_modules/playwright-core
COPY --from=build-ui /app/chat/services/chat/dist/openui ./openui
COPY --chmod=0444 services/chat/runtime/preview.mjs ./
USER node
ENV HOME=/tmp
CMD ["node", "/app/preview.mjs"]

FROM node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS html-sandbox
COPY services/chat/runtime/html-sandbox.mjs /app/html-sandbox.mjs
USER node
CMD ["node", "/app/html-sandbox.mjs"]

FROM runtime AS chat
