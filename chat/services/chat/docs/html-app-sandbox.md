# Run a self-contained HTML answer in Fairy Chat

This opt-in feature is for low-sensitivity, local interactive answers (e.g. a simulator or drawing). Markdown and OpenUI still work without it. It is **not** a hardened environment for arbitrary adversarial code or sensitive data. Never give the runner user secrets or access to host APIs.

## Local check

From `chat/`, after `node ../tools/shared.mjs sync chat`, use a fresh Compose project with the existing standalone overlay. Choose unused loopback ports; do not point a public deployment at client loopback.

```sh
docker-compose -p fairy-app-test -f services/chat/compose.yaml -f services/chat/test/compose.standalone.yaml -f services/chat/compose.html-sandbox.yaml up --build
```

Open `http://localhost:18781` (not `127.0.0.1`). The separate site is `http://127.0.0.1:18782`. For an existing Chat build, the runner can also run alone: `CHAT_PARENT_ORIGIN=http://localhost:18781 node services/chat/runtime/html-sandbox.mjs`. Configure **the Chat process** with `CHAT_HTML_SANDBOX_ORIGIN=http://127.0.0.1:18782` and restart that test instance. Without the setting, Chat does not advertise the feature or supply a run origin. The server has no npm dependencies, mounts or user data. Configure the model through the normal Chat setup.

Test a complete **assistant** answer (not a user message) containing:

````markdown
```fairy-app-v1
<!doctype html><meta charset="utf-8">
<button id="count">0</button>
<script>document.querySelector("button").onclick = e => e.target.textContent++;</script>
```
````

The card displays its own trusted controls. Choose Run, click the counter, then restart or stop. No auto-execution on receipt, streaming, page restore or selecting another answer. The 128 KiB source stays in the assistant message; transient state disappears on stop. The host removes the frame on page hide and after five minutes; this is not an OS resource limit. Ordinary `html` blocks remain source.

## Deployment boundary

- Use an independent HTTPS site on a separate registrable domain with **no cookies, service workers, redirects, auth proxy, third-party resources or shared endpoints**. Use exact canonical origins without paths or trailing slashes. The client rejects same-host and common sibling cases; its conservative last-two-label test is not a public-suffix registry or a replacement for provisioning. Only one exact Chat origin is accepted by a runner. Loopback HTTP is for tests only.
- Proxy only `GET /v1/` to this service without changing security headers. No Chat credentials, user files or conversation data go to it. Configure the embedding portal’s `frame-src` to allow the runner where applicable. Do not add `unsafe-inline` to the Chat policy. The fixed boot page needs inline script on the **runner**; the inner application inherits its CSP restrictions.
- The host verifies the opaque frame source, one-use fragment nonce and port, then sends just the selected block by MessageChannel. No HTML in request URLs, database or server-side evaluation by the runner. A second opaque frame contains the program. It receives no port back into the host. No file import/export, clipboard bridge, microphone, permission broker, cross-run state or automatic execution of Artifact contents.
- Both frames grant only scripts. The runner uses restrictive CSP and Permissions Policy. Tests exercise DOM/storage restrictions, blocked fetch, CSS, canvas, a user-initiated zero-gain audio graph and teardown in Chrome and WebKit. Do not infer complete egress prevention, guaranteed process separation, CPU/memory limits or immunity to browser bugs, misleading UI, sound or resource exhaustion. For confidential data or a strict no-egress requirement use an independently isolated network-denied VM with resource limits instead; do not enable this mode. Native shells require their own bridge/navigation review.

## Regression checks

From `chat/services/chat/`: `npm run build:host && npm run check:ui && node --test test/html-app*.test.mjs`. Browser cases require local Chrome or Chromium and Playwright WebKit. Set `PLAYWRIGHT_BROWSERS_PATH` if using a private browser cache. No external requests or model calls are needed.
