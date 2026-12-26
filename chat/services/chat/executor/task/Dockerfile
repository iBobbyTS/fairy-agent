FROM debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0

LABEL app.chat.executor.environment="public-v1"

RUN apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
        bash binutils bzip2 ca-certificates clang curl ffmpeg file fontconfig fonts-noto-cjk git jq libc6-dev libimage-exiftool-perl llvm make openssh-client \
        poppler-data poppler-utils python3 python3-numpy python3-openpyxl python3-pandas python3-pil python3-pip python3-pypdf \
        python3-tifffile python3-venv qpdf ripgrep unzip xz-utils zip zstd \
    && rm -rf /var/lib/apt/lists/*

RUN python3 -m pip install --no-cache-dir --disable-pip-version-check --break-system-packages \
        'python-docx==1.2.0' 'python-pptx==1.0.2' 'reportlab==4.3.1'

RUN install -d -m 0755 /opt/chat-executor
COPY --chown=0:0 --chmod=0644 runner.py capabilities.py /opt/chat-executor/
RUN mkdir -p /input /out /work \
    && /usr/bin/python3 -I -B /opt/chat-executor/capabilities.py > /opt/chat-executor/capabilities.json

ENV LANG=C.UTF-8 LC_ALL=C.UTF-8
WORKDIR /work
COPY --chown=0:0 --chmod=0644 file-guide.md /opt/chat-executor/file-guide.md
USER 65534:65534
ENTRYPOINT ["/usr/bin/python3", "-I", "-B", "/opt/chat-executor/runner.py"]
