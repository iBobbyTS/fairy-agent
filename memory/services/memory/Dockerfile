FROM python:3.13.18-slim-bookworm@sha256:f0fa218d5b06f9b9235024fa061cde2cb141f726de52134471053d2d9b5324a3

WORKDIR /app
ENV PYTHONDONTWRITEBYTECODE=1 \
    MEMORY_BIND=0.0.0.0 \
    DREAM_DB_PATH=/data/dream.sqlite3

COPY --chmod=0644 services/memory/requirements.txt ./
RUN python -m pip install --no-cache-dir --only-binary=:all: -r requirements.txt
COPY --chmod=0644 services/memory/tokenizer/tokenizer.json services/memory/tokenizer/LICENSE ./tokenizer/

RUN chmod 0555 tokenizer && install -d -m 0700 -o 10001 -g 10001 /data
COPY --chmod=0644 services/memory/memory.py services/memory/dream_api.py services/memory/dreams.py \
    services/memory/dream_topics.py services/memory/dream_timeline.py services/memory/dream_rank.py \
    services/memory/dream_tokens.py ./

USER 10001:10001
RUN python -c "from dream_tokens import count; count('hello')"
EXPOSE 8782
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s \
    CMD ["python", "-c", "from http.client import HTTPConnection; c = HTTPConnection('127.0.0.1', 8782, timeout=2); c.request('GET', '/health'); exit(c.getresponse().status != 200)"]
CMD ["python", "-m", "memory"]
