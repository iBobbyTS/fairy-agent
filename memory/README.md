# Fairy Memory

Python and SQLite service for centrally generated Dreams. See [the service guide](services/memory/README.md) for private deployment and API access. Chat’s settings manage Dreams; the standalone Svelte page only manages the separate legacy records.

## Build and test

```sh
npm ci
npm run check
npm run build
npm test
```

The vendored `@agent/ui` workspace is version 0.1.0 from the Fairy platform snapshot `41dc7e3`. Theme updates should use the corresponding version from [web-frontend](https://github.com/fairy-agent-system/web-frontend).

## Manual NAS release

From a clean checkout on the build machine, set a release name such as `v0.1.0` and build the NAS image. The Docker archive can be installed on an amd64 NAS using its existing Docker CLI.

```sh
release=v0.1.0
docker buildx build --platform linux/amd64 \
  --tag "fairy-memory:$release" --output "type=docker,dest=fairy-memory-$release.tar" \
  --file services/memory/Dockerfile .
shasum -a 256 "fairy-memory-$release.tar" > "fairy-memory-$release.tar.sha256"
```

Transfer the archive, checksum, and [NAS Compose file](services/memory/compose.nas.yaml) to the NAS by SSH. From that directory, verify the checksum with `sha256sum -c`, then use `docker image load --input` to import the archive. Set the same `MEMORY_RELEASE` and set a private `MEMORY_SERVICE_TOKEN` in the NAS project environment. Start the stack with `docker compose -f compose.nas.yaml up -d`. The management port binds to loopback; for local administration open it through an SSH forward. To roll back an image while keeping the data volume, select the previous release and run the same Compose command. Back up the volume before changing its data format.
