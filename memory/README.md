# Fairy Memory

Private Dream service using Python and SQLite. Chat settings provide owner management. See [the service guide](services/memory/README.md) for role credentials, model selection and storage.

## Test

From `memory/`, use Python 3.12 or newer and install the pinned local tokenizer runtime. They use temporary databases and model fixtures.

```sh
cd services/memory
python3 -m venv .venv
.venv/bin/python -m pip install --only-binary=:all: -r requirements.txt
.venv/bin/python -B -m unittest discover -s tests
```

## Build the NAS image

Run these commands from `memory/` at the selected monorepo commit. Use only this component directory as the build context. The image contains the Python service and its offline tokenizer; the host port in [NAS Compose](services/memory/compose.nas.yaml) is loopback-only.

```sh
release=$(git rev-parse --short=12 HEAD)
docker buildx build --platform linux/amd64 \
  --tag "fairy-memory:$release" --output "type=docker,dest=fairy-memory-$release.tar" \
  --file services/memory/Dockerfile .
shasum -a 256 "fairy-memory-$release.tar" > "fairy-memory-$release.tar.sha256"
```

Use the [platform release guide](../platform-docs/docs/release.md) for coordinated releases. The imported image tag must match `MEMORY_RELEASE`.
