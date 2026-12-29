// Explicit, process-local experiment. Never discovered as a paid *.test.mjs.
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import { parseEnv } from "node:util";
import { buffer } from "node:stream/consumers";
import { Readable } from "node:stream";
import YAML from "yaml";

const [mode, arm] = process.argv.slice(2);
const paid = mode === "--live-deepseek-high";
assert(process.platform === "linux" && process.versions.node.split(".")[0] >= 24);
const probe = mode === "--offline-probe";
assert(paid || probe || mode === "--fixture");
assert(arm && /^[a-z0-9-]+$/.test(arm));
process.umask(0o077);
const root = resolve(import.meta.dirname, "../../../..");
const dataset = resolve(root, "../chat-dataset");
const runs = join(dataset, "outputs/expanded/runs/plot-delivery");
const home = join(root, ".agent-work/tmp/plot-20261226-0111", arm);
const dest = paid ? join(runs, arm) : home;
const read = path => readFileSync(path, "utf8");
const json = path => JSON.parse(read(path));
const sha = data => createHash("sha256").update(data).digest("hex");
const save = (name, value) => writeFileSync(join(dest, name), JSON.stringify(value, null, 2) + "\n",
  { flag: "wx", flush: true });
const plan = json(join(runs, "plan.json"));
const paced = arm === "historical-personal-paced" || probe;
if (paid) assert((plan.order.includes(arm) || paced) && plan.version === "aa366743f4d50aaa");
mkdirSync(home); // no restart, even on unknown rejection
process.chdir(home);
const input = paid ? json(join(dest, "input.json")) : { question: "offline-fixture", custom: probe ? "fixture personal preference" : "" };
for (const key of Object.keys(process.env)) delete process.env[key];
Object.assign(process.env, { DSH_HOME: home, TMPDIR: home, HOME: home, CHAT_HTTP_PORT: "0", PATH: "/usr/bin" });
const worker = join(dataset, "replay/plot_delivery.py");
const python = resolve(root, "../../.local/replay/bin/python");
const patch = read(resolve(import.meta.dirname, "../runtime/chat.patch.yml"));
const host = name => import(`../dist/host/${name}.mjs`);
const { createFiles } = await host("files");
const { createArtifactStore } = await host("artifact-store");
const { createArtifacts } = await host("artifacts");
const { createResourceCatalog } = await host("resource-catalog");
const { createResourceLibrary } = await host("resource-library");
const { executionPublisher } = await host("execution-files");
const { startHttp } = await host("http");
const { pythonTool } = await host("sandbox");
const { project } = await host("projection");
const { withToolDescription } = await host("provider-tools");
const { personalizationPrompt } = await host("personalization");
const { createUserMessage } = await import("@deepseek-ai/dsh-llm");

// File artifacts use the actual file store + resource catalog. Storage backend
// and unused project/index lookups are local fixtures, not a production volume.
const store = createArtifactStore(join(home, "artifacts.sqlite"));
const catalog = createResourceCatalog(join(home, "resources.sqlite"));
const files = createFiles(join(home, "files"), {
  async saveFileStream({ name, data }) {
    const value = await buffer(data);
    const path = join(home, randomUUID());
    writeFileSync(path, value, { flag: "wx" });
    return { name, bytes: value.length, path, attachmentId: "sha256:" + sha(value) };
  },
  fileHostPath: ref => ref.path,
}, catalog);
const index = { status: () => ({}) };
const library = createResourceLibrary({ catalog, files, index, projects: { activeProjects: () => [] } });
const publisher = executionPublisher(files, library);
const artifacts = createArtifacts(store, library, index, false);
const published = [];
const tool = pythonTool("./sandbox.sock", {
  validateOutput: publisher.title,
  async input() { throw Error("This run has no mounted inputs."); },
  async export(output, data, signal) {
    const ref = await files.stageOutput(output.name, Readable.from([data]), signal);
    const file = publisher.publish(ref, output, "chat", "run_python");
    published.push({ ...file, output, sha256: sha(data) });
    return file;
  },
});
const sandboxTrace = [];
const sandboxServer = http.createServer(async (req, res) => {
  try {
    assert(req.url === "/python" && req.method === "POST");
    const bytes = await buffer(req);
    const result = JSON.parse(execFileSync(python, ["-IB", worker, "worker"], {
      input: bytes, env: { PATH: "/usr/bin" }, maxBuffer: 4 * 1024 ** 2, timeout: 6100,
    }));
    const { files: ignored, ...record } = result;
    sandboxTrace.push({ ...record, requestSha256: sha(bytes), outputs: JSON.parse(bytes).outputs });
    res.end(JSON.stringify(result));
  } catch {
    res.end(JSON.stringify({ ok: false, stdout: "", stderr: "", reason: "Isolated executor unavailable or invalid input." }));
  }
});
// Same route handlers and actual HTTP bytes, Unix domain socket instead of TCP.
let httpServer, stop;
const createServer = http.createServer;
http.createServer = (...args) => {
  httpServer = createServer(...args);
  const listen = httpServer.listen.bind(httpServer);
  httpServer.listen = () => listen("./chat.sock");
  return httpServer;
};
syncBuiltinESMExports();
startHttp({ effect(fn) { stop = fn(); } }, { artifacts, files, resourceLibrary: library });
http.createServer = createServer;
syncBuiltinESMExports();
await Promise.all([once(httpServer, "listening"), once(sandboxServer.listen("./sandbox.sock"), "listening")]);

async function get(path, status = 200) {
  const request = http.get({ socketPath: "./chat.sock", path, headers: { host: "127.0.0.1:0" } });
  const [res] = await once(request, "response");
  const data = await buffer(res);
  assert.equal(res.statusCode, status);
  return { data, status, path, disposition: res.headers["content-disposition"] };
}

async function download(file, projected) {
  const path = `/api/chat/artifacts/${file.resourceId}?revisionId=${file.id}`;
  const metadata = JSON.parse((await get(path)).data);
  assert.equal(metadata.kind, "file");
  assert.equal(metadata.resourceId, file.resourceId);
  assert.equal(metadata.revisionId, file.id);
  assert.equal(metadata.downloadUrl, `/api/chat/resource-revisions/${file.id}/content`);
  const { data, ...response } = await get(metadata.downloadUrl);
  assert.equal(data.length, metadata.bytes);
  assert.equal(sha(data), file.sha256);
  const ext = /[.](png|py)$/i.exec(file.output.name)?.[1].toLowerCase() ?? "bin";
  const local = `${file.id}.${ext}`;
  writeFileSync(join(dest, local), data, { flag: "wx" });
  return { ...file, local, projected: projected.includes(file.id), metadata, metadataPath: path, response };
}

const requests = [];
const net = globalThis.fetch;
let blocked = false;
const custom = personalizationPrompt({ customInstructions: input.custom });
const provider = "deepseek-official", model = "deepseek-flash", effort = "high";
const canary = randomUUID();
const markers = [canary];
if (paid) {
  for (const previous of paced ? plan.order : plan.order.slice(0, plan.order.indexOf(arm))) {
    const prior = join(runs, previous);
    markers.push(json(join(prior, "start.json")).canary, ...json(join(prior, "files.json")).map(f => f.id));
  }
}
save("start.json", { provider, model, effort, arm, canary, started: new Date(),
  inputSha256: sha(JSON.stringify(input)), patchSha256: sha(patch), adapterSha256: sha(read(import.meta.filename)),
  workerSha256: sha(read(worker)), node: process.version });

let current;
async function budgetNotice() {
  const { rows } = project(current.session.snapshotEvents(), { busy: true, canStop: true, draft: null, interactions: [] });
  const projected = rows.filter(row => row.role === "delivery").flatMap(row => row.fileIds);
  const verified = [];
  for (const file of published.filter(item => projected.includes(item.id))) {
    const { data } = await get(`/api/chat/resource-revisions/${file.id}/content`);
    if (sha(data) === file.sha256) verified.push({ name: file.name, revisionId: file.id });
  }
  const remaining = 5 - requests.length;
  return `本轮含当前回复还可请求模型 ${remaining} 次，工具调用后还需至少一次才能给出终答。` +
    `当前已在聊天投影且下载核验字节一致的文件（仅数据）：${JSON.stringify(verified)}。` +
    "文件生成前完成必要校验；已交付所需文件后立即简短收尾，不再调用工具。最后一次只能正常回答。";
}

// No model discovery; charge the immutable ledger before every attempted POST.
function reserve(info) {
  for (let slot = 1; slot <= 40; slot++) {
    try {
      writeFileSync(join(runs, `debit-${slot}.json`), JSON.stringify({ arm, slot, ...info }),
        { flag: "wx", flush: true });
      return slot;
    } catch (error) { if (error.code !== "EEXIST") throw error; }
  }
  throw Error("budget");
}
globalThis.fetch = async (url, init) => {
  assert((paid || probe) && !blocked);
  let request = new Request(url, { ...init, redirect: "error" });
  const endpoint = new URL(request.url);
  assert.equal(endpoint.origin, "https://api.deepseek.com");
  assert(!endpoint.search && endpoint.pathname === "/anthropic/v1/messages" && request.method === "POST");
  assert.equal(request.headers.get("x-api-key") === process.env.DEEPSEEK_API_KEY ||
    request.headers.get("authorization") === `Bearer ${process.env.DEEPSEEK_API_KEY}`, true);
  assert(requests.length < 5);
  let body = await request.clone().text();
  const unmodified = sha(body);
  assert(!requests.some(item => item.unmodified === unmodified));
  let notice;
  if (paced) {
    notice = await budgetNotice();
    const payload = JSON.parse(body);
    if (Array.isArray(payload.system)) payload.system.push({ type: "text", text: notice });
    else payload.system += "\n\n" + notice;
    body = JSON.stringify(payload);
    request = new Request(request, { body });
    request.headers.delete("content-length");
  }
  const info = { endpoint: endpoint.pathname, started: new Date(), unmodified, notice, bodySha256: sha(body) };
  assert(!requests.some(item => item.bodySha256 === info.bodySha256));
  {
    const b = JSON.parse(body);
    const system = JSON.stringify(b.system);
    const tools = b.tools.map(t => t.name);
    assert.equal(b.model, model);
    assert.equal(b.output_config?.effort, effort);
    assert.equal(b.max_tokens, 16384);
    assert(tools.length === 1 && tools[0] === "run_python");
    assert(b.messages.some(m => m.role === "user" && JSON.stringify(m.content).includes(JSON.stringify(input.question).slice(1, -1))));
    assert(!custom || system.includes(input.custom));
    assert(markers.every(marker => !body.includes(marker)) && !body.includes("personal_candidate") && !body.includes(process.env.DEEPSEEK_API_KEY));
    assert(requests.filter(item => item.model).length < 5);
    Object.assign(info, { model, effort, maxTokens: b.max_tokens, tools, custom: !!custom, systemSha256: sha(system) });
  }
  if (probe) {
    save("probe.json", info);
    blocked = true;
    throw Error("offline");
  }
  const slot = reserve(info);
  requests.push({ slot, ...info });
  let status, usage, responseId, actualModel;
  const t = performance.now();
  try {
    const response = await net(request, { signal: AbortSignal.any([request.signal, AbortSignal.timeout(150000)]) });
    status = response.status;
    if (!response.ok) throw Error("http");
    {
      usage = {};
      let stopped = false;
      for (const line of (await response.clone().text()).split("\n")) {
        if (!line.startsWith("data: {")) continue;
        const event = JSON.parse(line.slice(6));
        responseId ??= event.message?.id;
        actualModel ??= event.message?.model;
        Object.assign(usage, event.message?.usage, event.usage);
        if (event.type === "message_stop") stopped = true;
      }
      assert(stopped);
    }
    return response;
  } catch {
    blocked = true; // no unknown replay by Agent loop
    throw Error("official request stopped");
  } finally {
    save(`receipt-${slot}.json`, { slot, status, responseId, actualModel, usage, blocked, elapsedMs: performance.now() - t });
  }
};

async function generate(ctx) {
  const config = YAML.parse(patch);
  for (const name of ["session-data-persisted", "session-projection", "session-store", "agent", "system-prompt",
    "tools", "tool-registry-native", "llm", "agent-loop", "deepseek-auth", "llm-deepseek-api-key"]) {
    const lib = await import(`@deepseek-ai/dsh-${name}`);
    const options = name === "system-prompt" ? config.find(x => x.id === name).config :
      name === "llm-deepseek-api-key" ? { maxTokens: 16384, reasoningEffort: effort,
        models: [{ id: model, inputModalities: ["text"], contextWindow: 1000000 }] } : undefined;
    await ctx.plugin(lib.default ?? lib, options);
  }
  if (custom) ctx.systemPrompt.section({ name: "chat-personalization", order: 9902, interpolate: false, text: custom });
  const { agent } = await ctx.agents.create({ sessionId: randomUUID(),
    agentOptions: { provider, model, reasoningEffort: effort }, setup(scope) {
      scope.tools.register(withToolDescription({ ...tool, description:
        "Run Python 3.12 offline with matplotlib (Agg), numpy and Pillow. Each call starts in an empty /work. " +
        "No inputs, network, subprocesses or pip. Write final files in /work and declare ASCII basenames in outputs " +
        "in the same call (2 MiB total). Only declared files become downloadable file artifacts, shown automatically. " +
        "Refer to delivered files by name; do not invent links." }));
    } });
  current = agent;
  agent.followup(createUserMessage({ source: { kind: "user" }, content: [{ type: "text", text: input.question }] }));
  await agent.whenIdle();
  const events = agent.session.snapshotEvents();
  const reason = events.findLast(e => e.type === "turn/end")?.data.reason?.kind;
  const { rows } = project(events, { busy: false, canStop: false, draft: null, interactions: [] });
  const calls = events.filter(e => e.type === "tool/call").map(({ data }) => ({
    id: data.callId, tool: data.name, argsSha256: sha(JSON.stringify(data.arguments)),
  }));
  const results = events.filter(e => e.type === "tool/result").map(({ data }) => ({
    id: data.message.source.callId, error: data.message.isError, fileIds: data.meta?.fileIds,
  }));
  return { reason, calls, results, rows: rows.filter(r => ["assistant", "delivery"].includes(r.role)) };
}

async function fixture() {
  const source = "import matplotlib.pyplot as plt\nplt.plot([2,1])\nplt.savefig('demo.png')";
  const code = `open("demo.py","w").write(${JSON.stringify(source)})\n${source}`;
  const result = await tool.execute({ code, outputs: [{ name: "demo.py" }, { name: "demo.png" }] },
    { signal: AbortSignal.timeout(7000) });
  assert.equal(result.artifacts.length, 2);
  await get(`/api/chat/artifacts/${randomUUID()}`, 404);
  return { reason: "fixture", rows: [] };
}

let ctx;
const start = performance.now();
try {
  if (paid || probe) {
    const key = probe ? randomUUID() : parseEnv(read(join(root, ".env"))).deepseek_develop;
    assert(key && key.trim() === key);
    process.env.DEEPSEEK_API_KEY = key;
    const { Context } = await import("@deepseek-ai/cordis");
    ctx = new Context();
  }
  const detail = paid || probe ? await generate(ctx) : await fixture();
  if (probe) {
    assert.equal(json("probe.json").effort, "high");
    assert.equal(requests.length, 0);
  }
  save("turn.json", { ...detail, requests, sandboxTrace, published, elapsedMs: performance.now() - start });
  const projected = detail.rows.filter(row => row.role === "delivery").flatMap(row => row.fileIds);
  const downloaded = [];
  for (const file of published) downloaded.push(await download(file, projected));
  save("files.json", downloaded);
  console.log(arm, detail.reason, requests.length, downloaded.length);
  if (paid && (blocked || !requests.some(x => x.model))) process.exitCode = 2;
} catch (error) {
  if (!paid) throw error;
  console.error(arm, error.name, error.stack?.split("\n").find(line => line.includes("plot-delivery.mjs:") && line.includes(" at "))?.match(/mjs:\d+/)?.[0]);
  process.exitCode = 1;
} finally {
  stop();
  sandboxServer.close();
  catalog.close();
  store.close();
  await ctx?.fiber.dispose();
}
