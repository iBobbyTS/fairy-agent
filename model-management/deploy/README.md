# Model Management on the NAS

Run from `model-management/` in a clean, committed monorepo on a workstation with Docker Buildx. The release tag uses the monorepo commit, but the build context is only this component. The release archive contains a Linux amd64 image and an image configuration digest the NAS verifies after import.

```sh
deploy/release.sh build ../.agent-work/models-release
FAIRY_NAS_SSH_CONFIG=/path/to/ssh-config \
  deploy/release.sh nas-apply fairy-nas ../.agent-work/models-release
```

The first NAS apply creates the private Docker network and the Chat, Ambient and Memory configuration volumes. It generates the admin token on a new installation. Later releases reuse the management data volume and its admin token.

In the root-only `/volume1/docker/fairy-model-management/.env`, set `OPENCODE_GO_API_KEY` and/or `DEEPSEEK_API_KEY` and a separate random `MODEL_SERVICE_TOKEN` shared with the Chat and Ambient runtimes. For a new Memory assignment, leave `MODEL_DEFAULT_MEMORY_MODEL` unset for Codex or set an exact catalogue ID or an empty value to disable it (see [initial settings](../README.md#run-and-test)). Reapply the release after changes. Empty keys preserve saved credentials.

For Codex, install the locked Node dependencies with `npm ci` on the workstation. The helper uses `node src/codex-cli.mjs` on both ends. Run:

```sh
FAIRY_NAS_SSH_CONFIG=/path/to/ssh-config deploy/release.sh codex-login fairy-nas
```

For local development use `deploy/release.sh codex-login-local` with the running colima-fairy stack. For NAS an explicit SSH port can be supplied via `FAIRY_NAS_SSH_PORT`. Authenticate each environment separately.

Complete browser sign-in on the workstation (localhost:1455). The action skips an already signed-in container. Append `--force` if reauthorization is required. Login output including the authorization URL is suppressed. The script transfers the verified temporary credential over SSH stdin as the container user, checks `status --json` again inside MM, and removes the temporary home. Allow one minute for MM to detect the change. Never distribute the refresh token or copy the credential into a release bundle.

For first-time Web setup, create a VPC service on the existing NAS Tunnel targeting `model-management:8782`. Set the Worker's `MODEL_ADMIN_TOKEN` secret using the value stored in the root-owned `/volume1/docker/fairy-model-management/.env` file. Pipe it directly to Wrangler's standard input. The Worker binding is `NAS_MODELS`. No host port is published.

Chat, Ambient and Memory mount only their own external volume (`fairy-models_chat`, `fairy-models_ambient` or `fairy-models_memory`) read-only. MM writes their private projections automatically. Use the Model panel for assignments, Dream reasoning effort and search order.

To roll back the management UI and service, reapply the previous verified release bundle. Its data volume and published files are retained. The Chat release has its own rollback.

For complete host recovery, back up the private Compose data volume and the project's root-only `.env` through the NAS backup mechanism. Restore both before applying the release. Preserve the matching Worker admin secret and service bearer, or rotate each with its consumers. MM regenerates all three projections. Without backups, provision new keys and authorize Codex again.
