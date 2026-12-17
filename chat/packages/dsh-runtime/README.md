# Fairy DSH base image

The `dsh-base` target in the [Chat Dockerfile](../../services/chat/Dockerfile) installs Node and the locked DSH distribution. The runtime is at `/opt/fairy/dsh` and `dsh` is on `PATH`. Chat extends this layer with its own plugin, profile and dependencies. Its DSH imports resolve to the same installed modules as the base CLI.

```sh
docker buildx build --platform linux/amd64 --target dsh-base --load \
  --tag fairy-dsh-base:RELEASE -f services/chat/Dockerfile .
docker run --rm --platform linux/amd64 fairy-dsh-base:RELEASE dsh --version
```

Publish this artifact to a trusted registry when another build needs it, then pin that consumer to the base image digest. The NAS bundle records the locally built base image ID in `build.json`. A runtime deployment must supply its own profile manifest and patches, run under a non-root UID, and set `DSH_HOME` to its writable volume. Ambient can derive its own image, start its own native DSH profile and use a separate volume and credentials. It can upgrade independently of Chat. The base contains no running service or operator data.

The root lock supplies the DSH packages used by TypeScript and Chat tests. When upgrading DSH, update the pinned packages in `services/chat/package.json` and `packages/dsh-runtime/package.json` and regenerate their respective locks. Run the Chat checks and boot the amd64 image before promoting it.
