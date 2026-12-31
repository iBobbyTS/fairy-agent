# Fairy DSH Remote Host

Fairy's **Code** and **Port Forward** tabs reach DeepSeek Harness Desktop over the existing private Cloudflare Tunnel. Each computer runs a loopback bridge and a Desktop plugin. The plugin publishes the running Host's address to a private local registry and supplies notification events. Both device-side components live in `dsh-remote-host/`. The [Web frontend](../web-frontend/README.md) owns the Worker routes, Access and notification delivery.

## Build the Desktop plugin

Use Node 22 or later and run these commands from `dsh-remote-host/` in a monorepo checkout, or from the root of a standalone release checkout.

```sh
npm ci
npm run check:plugin
npm test
npm run pack:plugin
```

The output is `dsh-cloudflare-registry-<version>.tgz`. GitHub Actions also packages it as the `dsh-desktop-plugin` workflow artifact. Install the archive through **DeepSeek Harness Desktop → Plugin Manager**, then restart Desktop and check that the listed version matches the archive. Carry out this step on each computer. The macOS Desktop build can also install with `dsh plugin --profile desktop add -w /absolute/path/to/package.tgz` if it accepts CLI profile writes.

Update the version in [the plugin manifest](integrations/dsh/plugin/package.json) when editing the plugin. Run `npm run build:plugin` to regenerate its checked-in JavaScript.

## Private Code delegation

Use plugin 0.9.0 or newer on each destination. A workspace lists only non-archived session IDs and titles. Different sessions may run concurrently; a busy session returns a retryable error. Retrying with the same request ID checks the original receipt and never prompts the agent again after admission.

Only `replyMode: "resume"` from Ambient returns the final public text of the matching completed turn. A turn mixed with another human prompt, interrupted, or lacking a clear final text cannot supply a resume answer. The device keeps private receipts in `delegations.json` beside the registry, and full resume answers in `delegations.json.answers/` for retries. Protect these files as conversation data: visible model replies may themselves contain sensitive information. Keep both together when backing up or restoring the device.

## Optional Code Dream integration

Set `FAIRY_DREAM_URL` (origin only) and `FAIRY_DREAM_TOKEN` (the Code credential) in the **Desktop Host** environment on each participating computer, not the browser or the bridge. Both are required. Use HTTPS; HTTP is restricted to loopback or trusted private IPv4 addresses. Redirects are not followed. The Host sends filtered messages to `/v1/dream/ingest` and reads the current project view from `/v1/dream/context`. The central model maintains the goals and timeline, not the project introduction or navigation.

The plugin uses the original session project directory, not the current shell directory. Only its own Git remote is considered (`origin` first, then a deterministic network remote). Equivalent SSH and HTTPS addresses share a hashed project key across devices and branches. Without a usable network remote or Git executable, the key is private to the device and project path. Parent and nested repositories are never searched.

Only new top-level user messages and final visible assistant results are candidates for daily consolidation. The plugin skips relays, injected context, reasoning, tool calls, raw attachments and interrupted responses. It filters common credentials, source snippets and local paths before queueing. An ordinary fork starts a new thread: only new events are sent, never the inherited history or parent reference. The plugin does not extract directory hints from final answers. These checks cannot identify every secret in free text. Leave the integration disabled when messages must not leave the machine.

On startup and one minute after each pass, the Host checks DSH’s local workspace registry. Only a registered main directory with an ordinary Code session rooted there qualifies. `/v1/dream/project-claim` sends just the project key and device ID. The first online claimant gets a ten-minute lease on a new project or after daily consolidation of new messages. The service never chooses a directory. The Host rechecks the registration, physical directory and project key before reading project metadata and again before saving results.

The Host derives a short introduction from explicit package metadata, languages, module names and project layout, and a navigation note from selected relative paths. It inspects a bounded set of directories and common manifests without running project code, reading README text or calling a model. Only these finished notes (up to 1,200 characters each) and assignment identifiers go to `/v1/dream/project-complete`, never the repository, source or full tree. Insufficient evidence leaves existing notes untouched. Unacknowledged results are cached privately by server, device and project and replayed unchanged, including on restart. Invalid or superseded assignments are discarded.

Keep the `dreams/` directory beside the private Host registry local to each device. It contains a random device ID and a per-server outbox of filtered messages, not the service token. Delivery runs on startup and on new input. A failed delivery schedules a retry after 30 seconds; an empty outbox has no timer. The notebook outbox is separate from the old queue. Neither old pending deliveries nor session history are backfilled.

The service returns only this project’s introduction, current goals and directory navigation to Code (`code:unit:<scope>`). Chat and Ambient instead see a read-only `code:global` projection of project introductions, goals and recent timelines. Current rules and explicit user requests or corrections take precedence. The Host withdraws stale sections and tagged summary copies, including when the new store is empty or unavailable. Context requests time out after 2.5 seconds.

For an optional integration check from a Desktop shell after `npm run check:plugin`, run `ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" tests/dreams.dsh.mjs`. It uses the installed DSH services, temporary sessions, workspace storage and a loopback fixture without loading a user profile.

## Update an existing Mac or PC

1. Keep the old checkout and the current plugin archive or installed version available for rollback. Allow a short interruption to that device's active Code and Port Forward connections.
2. Install the new Fairy plugin archive through the Desktop Plugin Manager and restart Desktop. The plugin loads the code bundled in the installed archive. Changing a Bridge version has no effect on the installed plugin.
3. Install the bridge from the trusted device release source described below using the existing dashboard host, loopback port and user account. Pass the existing Windows registry directory and task name if customized. The installer reuses the existing bridge key. The existing Tunnel and Port Forward registry stay in use.
4. Check the local `/bridge/status` response for `state: ready` and the installed `pluginVersion`. For a managed bridge, also check the active commit in `bridge-updates/active.json`; the bridge reports it as `commit` in `/bridge/status`. In Fairy, open an existing Code session, confirm live updates connect and open one configured Port Forward service.

Managed updates require a trusted Git checkout with an `origin` and noninteractive read access to `origin/main` as the logged-in device user. **Only enroll from a monorepo on a device authorized for the entire repository and its history.** The private Git cache clones the repository. Each release checks out only `dsh-remote-host/`; changes elsewhere do not restart the bridge, and status reports the actual running commit. If full repository access is not allowed, keep using a separately authorized standalone release source. Do not grant new access just to enable automatic updates.

Install from `integrations/dsh/`. Managed updates use only `bridge-updates/`; other update directories and metadata are not read or modified. An existing `bridge-updates/repository` stays bound to its enrolled origin and layout: reinstalling from a different source is refused. Managed updates retain the last healthy release. An unenrolled bridge stays on the locally installed checkout unless the operator opts in.

### Roll back a managed bridge

Re-running an old checkout's installer is **not** a managed-bridge rollback. The existing `bridge-updates/repository` keeps its enrolled seed, the supervisor prefers the persisted `active.json`, and automatic promotion keeps following `origin/main`. A reinstall can therefore keep running the newer commit.

To pin an older commit, run the installer from a trusted checkout that contains this rollback support. Put the full 40-character commit in a variable so the shell cannot parse a placeholder as redirection.

macOS:

```sh
OLD_SHA='<old-commit-sha>'   # replace with the full 40-character commit
node integrations/dsh/device/install.mjs "$HOME/.dsh-cloudflare" "$(command -v git)" \
  --rollback "$OLD_SHA"
```

Windows:

```powershell
$OldSha = '<old-commit-sha>'
node .\integrations\dsh\device\install.mjs "$env:USERPROFILE\.dsh-cloudflare" (Get-Command git).Source --rollback $OldSha
```

This writes `bridge-updates/pin.json` and replaces the installed supervisor, but it does not restart a running bridge. Restart the supervisor to apply the pin immediately:

```sh
launchctl kickstart -k "gui/$(id -u)/dev.dsh.cloudflare-bridge"
```

```powershell
Stop-ScheduledTask -TaskName dsh-cloudflare-bridge
Start-ScheduledTask -TaskName dsh-cloudflare-bridge
```

Pin only a release in the managed repository with `integrations/dsh/mac/bridge.mjs`. The supervisor health-checks the pinned commit, makes it active, persists it to `active.json`, and stops promoting `origin/main` until the lock is removed. The lock survives restarts and update cycles. Verify the old SHA in `bridge-updates/active.json` and `updates.log`; the bridge reports it in `/bridge/status` as `commit`. The existing sessions, key, Tunnel, Desktop profile and Port Forward settings stay in use. If the pinned release fails its health check, the supervisor logs the failure and does not silently fall back to main.

To leave the lock and resume managed promotion, run the same installer with `--resume`, then restart the service or wait for the next update cycle. The newest healthy `origin/main` descendant of the active commit is promoted:

```sh
node integrations/dsh/device/install.mjs "$HOME/.dsh-cloudflare" "$(command -v git)" --resume
```

```powershell
node .\integrations\dsh\device\install.mjs "$env:USERPROFILE\.dsh-cloudflare" (Get-Command git).Source --resume
```

An unenrolled bridge has no `bridge-updates/` supervisor or lock; to roll it back, point its launch agent or scheduled task at the old checkout and restart it. To roll back the **Desktop plugin**, install the previous archive manually and restart Desktop. The plugin archive and bridge release are independent.

### macOS

Run from the normal logged-in user's session.

```sh
DSH_DASHBOARD_HOST=fairy.ibobby.app ./integrations/dsh/mac/install-launch-agent.sh
```

A standalone Mac bridge uses a loopback launchd socket at `127.0.0.1:39391`. Use `DSH_MANAGED_UPDATES=1` to opt in to resident, Bridge-only updates. A current `bridge-updates/` enrollment remains managed. The separate Tunnel continues to run independently of Desktop.

```sh
curl -fsS -H "x-dsh-bridge-key: $(cat "$HOME/.dsh-cloudflare/bridge.key")" \
  http://127.0.0.1:39391/bridge/status
```

### Windows

Run in an ordinary PowerShell window as the user running Desktop.

```powershell
.\integrations\dsh\windows\install-bridge.ps1 -DashboardHost fairy.ibobby.app
```

The scheduled task stays resident and its retry trigger re-arms it if it stops. Use `-ManagedUpdates` to opt in to Bridge-only updates, or `-DryRun` to inspect the installation. Preserve any nondefault `-BridgePort`, `-RegistryDir`, `-TaskName` and `-WatchdogMinutes` values during an upgrade. Keep the same key by running the upgrade with the default key settings.

```powershell
$key = (Get-Content -Raw "$env:USERPROFILE\.dsh-cloudflare\bridge.key").Trim()
Invoke-RestMethod -Headers @{ 'x-dsh-bridge-key' = $key } http://127.0.0.1:39391/bridge/status
```

The bridge runs in the same signed-in Windows session as Desktop. Local diagnostics are in `bridge.log` for a standalone bridge or `updates.log` for a managed bridge, inside the registry directory.

### Add a new computer

Install the official Desktop app, Node and the packaged plugin. Launch Desktop once and initialize the bridge with the appropriate installer above. In Cloudflare, create the computer's private Tunnel and VPC Service targeting the bridge's loopback address. Configure its Worker binding and matching bridge-key secret in the [Web frontend](../web-frontend/README.md). Keep device access behind the existing dashboard Access policy. Treat the local Host registry, bridge key and Tunnel credential as private.

When enabling authentication for Desktop proxy traffic, release the Worker that sends the existing per-device Bridge Key before updating the bridge on either computer. Verify that the Worker proxies ordinary HTTP and WebSocket requests and that a direct request without the key receives 403. The Windows tunnel installer sets its public ingress to 404. The private VPC service still targets the bridge's loopback port.

## Port Forward

The per-device `port-forward.json` file lives beside the local Host registry. The default directory is `~/.dsh-cloudflare` on macOS and `%USERPROFILE%\.dsh-cloudflare` on Windows.

```json
[
  {"title":"Local dashboard","port":8766,"protocol":"http"}
]
```

Each port must be unique, between 1 and 65535, and different from the bridge's own port. The bridge reloads the file on request. It forwards HTTP, trusted HTTPS and WebSocket upgrades to services on `127.0.0.1`. Forwarded applications use a dedicated browser origin and Access application. Applications on that origin share its browser trust boundary. Use the [Web frontend's tests](../web-frontend/README.md) for end-to-end Worker routing checks.

## Diagnostics

A healthy bridge reports `ready` when Desktop and its Host registry are available. `app_stopped` means the bridge is reachable and Desktop is closed. `host_starting` means Desktop is running and its registry is still unavailable. If Fairy cannot reach the connector, check that the computer is online, the bridge answers on loopback, and the original Tunnel remains connected.

The plugin writes completion, failure, question and approval events to the private local notification spool. While a session is visible on Desktop or in the remote UI, its completion notification is suppressed. Fairy delivers phone notifications from those events through the existing Worker.
