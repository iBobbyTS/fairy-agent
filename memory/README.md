# Fairy Memory

Private Dream service using Python and SQLite. Chat settings provide owner management. See [the service guide](services/memory/README.md) for role credentials, model selection and storage.

## Test

From `memory/`, run the standard-library tests with Python 3.12 or newer. They use temporary databases and model fixtures.

```sh
(cd services/memory && python3 -B -m unittest discover -s tests)
```

## Build the NAS image

Build from a clean `memory/` checkout on the build machine. The image contains only the Python service; the host port in [NAS Compose](services/memory/compose.nas.yaml) is loopback-only.

```sh
release=v0.1.0
docker buildx build --platform linux/amd64 \
  --tag "fairy-memory:$release" --output "type=docker,dest=fairy-memory-$release.tar" \
  --file services/memory/Dockerfile .
shasum -a 256 "fairy-memory-$release.tar" > "fairy-memory-$release.tar.sha256"
```

Use the [platform release guide](../platform-docs/docs/release.md) for coordinated releases. The imported image tag must match `MEMORY_RELEASE`.
