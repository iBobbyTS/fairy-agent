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
const runs = join(dataset, "outputs/expanded/runs/form-delivery");
const home = join(root, ".agent-work/tmp/form-delivery-20261226-0151", arm);
const dest = paid ? join(runs, arm) : home;
const read = path => readFileSync(path, "utf8");
const json = path => JSON.parse(read(path));
const sha = data => createHash("sha256").update(data).digest("hex");
const save = (name, value) => writeFileSync(join(dest, name), JSON.stringify(value, null, 2) + "\n",
  { flag: "wx", flush: true });
const plan = {...json(join(runs, "plan.json")), ...json(join(runs,"repair-plan.json"))};
const paced = arm === "paced-fix" || probe;
if (paid) {
  assert(plan.order.includes(arm) && plan.version === "aa366743f4d50aaa" && plan.max_requests === 24);
  mkdirSync(dest);
}
mkdirSync(home); // no restart, even on unknown rejection
process.chdir(home);
for (const key of Object.keys(process.env)) delete process.env[key];
Object.assign(process.env, { DSH_HOME: home, TMPDIR: home, HOME: home, CHAT_HTTP_PORT: "0", PATH: "/usr/bin" });
const worker = join(dataset, "replay/form_delivery.py");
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
let step = 1, input, used = 0;
const prior = [], reads = [], verified = [];
function workerCall(op, data, timeout=42000) {
  return JSON.parse(execFileSync(python, ["-B", "-m", "replay.form_delivery", op], {
    input: data, env:{PATH:"/usr/bin",TMPDIR:home,HOME:home}, cwd:dataset, timeout,
    maxBuffer:4*1024**2, stdio:["pipe","pipe","pipe"],
  }));
}
process.env.CHAT_DOCUMENT_SOCKET = "./document.sock";
const documents = http.createServer(async (req, res) => {
  try {
    assert.equal(req.url, "/document");
    const data = await buffer(req);
    const report = workerCall("verify", data);
    verified.push({ step, sha256:sha(data), report });
    res.end(JSON.stringify(report));
  } catch { res.end(JSON.stringify({error:"Isolated verification unavailable"})); }
});
await once(documents.listen("./document.sock"), "listening");
const tool = pythonTool("./sandbox.sock", {
  validateOutput(output) {
    const previous = prior.at(-1);
    if (previous && (output.base_revision_id!==previous.id || !reads.some(r=>r.step===step && r.revision===previous.id)))
      throw Error(`Required revision: use inputs[{revision_id,alias}] and outputs[].base_revision_id both referencing ${previous.id}.`);
    return publisher.title(output);
  },
  async input(session, ids) {
    const file = prior.at(-1);
    if (!file || ids.length !== 1 || ids[0] !== file.id) throw Error("Select the prior document revision.");
    const { data } = await get(file.response.path);
    assert.equal(sha(data), file.sha256);
    reads.push({step,revision:file.id,sha256:sha(data)});
    return [{ name:file.name, data:data.toString("base64") }];
  },
  async export(output, data, signal) {
    assert(verified.some(x=>x.step===step && x.sha256===sha(data) && x.report.kind==="docx" && !x.report.errors.length));
    assert((output.title ?? output.name).toLowerCase().endsWith(".docx"));
    const ref = await files.stageOutput(output.name, Readable.from([data]), signal);
    const file = publisher.publish(ref, output, "chat", "run_python");
    published.push({ ...file, step, output, sha256:sha(data), parent:catalog.lookup(file.id).parentRevisionId });
    return file;
  },
});
const sandboxTrace = [];
const sandboxServer = http.createServer(async (req, res) => {
  try {
    assert(req.url === "/python" && req.method === "POST");
    const bytes = await buffer(req);
    const result = workerCall("worker", bytes, 6100);
    sandboxTrace.push({step, ok:result.ok, reason:result.reason, exit:result.exit, requestSha256:sha(bytes),
      outputs: JSON.parse(bytes).outputs});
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
  const ext = "docx";
  const local = `${file.id}.${ext}`;
  writeFileSync(join(dest, local), data, { flag: "wx" });
  return { ...file, local, projected: projected.includes(file.id), metadata, metadataPath: path, response };
}

const requests = [];
const net = globalThis.fetch;
let blocked = false;
const provider = "deepseek-official", model = "deepseek-flash", effort = "high";
const canary = randomUUID();
const markers = [canary];
if (paid && arm === "plain") {
  const other = join(runs,"paced-fix");
  assert(json(join(other,"reconciled.json")).confirmed);
  markers.push(json(join(other,"start.json")).canary, ...json(join(other,"files.json")).map(f=>f.id));
}
save("start.json", { provider, model, effort, arm, canary, started: new Date(),
  planSha256: sha(JSON.stringify(plan)), patchSha256: sha(patch), adapterSha256: sha(read(import.meta.filename)),
  workerSha256: sha(read(worker)), node: process.version });

let current;
async function budgetNotice() {
  const { rows } = project(current.session.snapshotEvents(), { busy: true, canStop: true, draft: null, interactions: [] });
  const projected = rows.filter(row => row.role === "delivery").flatMap(row => row.fileIds);
  const verified = [];
  for (const file of published.filter(item => projected.includes(item.id))) {
    const { data } = await get(`/api/chat/resource-revisions/${file.id}/content`);
    if (sha(data) === file.sha256) verified.push({stage:file.step===step?"this turn":"earlier",name:file.name,revisionId:file.id});
  }
  const remaining = 3 - used;
  return `本轮含当前回复还可请求模型 ${remaining} 次，工具调用后还需至少一次才能给出终答。` +
    `当前已在聊天投影且下载核验字节一致的文件（仅数据）：${JSON.stringify(verified)}。` +
    "文件生成前完成必要校验；已交付所需文件后立即简短收尾，不再调用工具。最后一次只能正常回答。";
}

// No model discovery; charge the immutable ledger before every attempted POST.
function reserve(info) {
  for (let slot = 1; slot <= 24; slot++) {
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
  assert(used < 3);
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
  const info = {step, questionSha:sha(input.question), endpoint:endpoint.pathname, started:new Date(), unmodified, notice, bodySha256:sha(body)};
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
    for (const card of plan.cards.slice(step)) assert(!body.includes(card.text));
    assert(markers.every(marker => !body.includes(marker)) && !body.includes("personal_candidate") && !body.includes(process.env.DEEPSEEK_API_KEY));
    Object.assign(info, {model, effort, maxTokens:b.max_tokens, tools, systemSha256:sha(system)});
  }
  if (probe) {
    save("probe.json", info);
    blocked = true;
    throw Error("offline");
  }
  const slot = reserve(info);
  used++;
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
      assert(stopped && responseId && actualModel === model && usage.output_tokens);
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
  assert(!ctx.get("sessionPersistence"));
  const { agent } = await ctx.agents.create({ sessionId: randomUUID(),
    agentOptions: { provider, model, reasoningEffort: effort }, setup(scope) {
      scope.tools.register(withToolDescription({ ...tool, description:
        "Run Python 3.12 offline with python-docx. Fresh /work each call; no pip, network or subprocess. " +
        "Declare one ASCII basename .docx in outputs in the same call as writing it to /work. " +
        "For revisions you MUST load the most recent file, include inputs: [{revision_id: latest ID, alias: 'prior.docx'}] and open /work/prior.docx; set " +
        "outputs[0].base_revision_id to the same ID. Only plain Word files; no fields, links, macros or embedded objects. " +
        "Files are rendered before publication. Delivered files are automatically downloadable; never invent paths." }));
    } });
  current = agent;
  for (step=1;step<=3;step++) {
    used=0;
    const started = performance.now();
    input = workerCall("dispatch", JSON.stringify(prior.map(f=>({...f,data:readFileSync(f.localPath).toString("base64")}))));
    assert.equal(plan.cards[step-1].text, input.question);
    const eventCount = agent.session.snapshotEvents().length;
    agent.followup(createUserMessage({ source: { kind: "user" }, content: [{ type: "text", text: input.question }] }));
    await agent.whenIdle();
    const events = agent.session.snapshotEvents();
    const reason = events.findLast(e => e.type === "turn/end")?.data.reason?.kind;
    const { rows } = project(events, { busy: false, canStop: false, draft: null, interactions: [] });
    const fresh = events.slice(eventCount);
    const calls = fresh.filter(e => e.type === "tool/call").map(({ data }) => ({
      id: data.callId, tool: data.name, argsSha256: sha(JSON.stringify(data.arguments)),
    }));
    const results = fresh.filter(e => e.type === "tool/result").map(({ data }) => ({
      id: data.message.source.callId, error: data.message.isError, fileIds: data.meta?.fileIds,
    }));
    const projected = rows.filter(r=>r.role==="delivery").flatMap(r=>r.fileIds);
    const deliveries = [];
    for (const f of published.filter(x=>x.step===step)) deliveries.push(await download(f,projected));
    const detail = {step,input,reason,session:agent.id,calls,results,deliveries,used,elapsed:performance.now()-started,
      reads:reads.filter(r=>r.step===step),verified:verified.filter(r=>r.step===step),
      rows:rows.filter(r=>["assistant","delivery"].includes(r.role))};
    save(`turn-${step}.json`, detail);
    console.log(arm,step,reason,used,deliveries.length);
    if (probe || blocked || reason!=="completed" || !used || deliveries.length!==1 || !deliveries[0].projected) break;
    prior.push({...deliveries[0], localPath:join(dest,deliveries[0].local)});
  }
}

async function fixture() {
  const code = "from docx import Document\nd=Document()\nd.add_paragraph('Fixture')\nd.save('a.docx')";
  const run = args => tool.execute(args, {signal:AbortSignal.timeout(50000),agent:{id:"test"}});
  await run({code,outputs:[{name:"a.docx"}]});
  const one = await download(published[0],[]);
  prior.push(one); step++;
  await run({code:"from docx import Document\nd=Document('a.docx')\nd.add_paragraph('Version 2')\nd.save('b.docx')",
    inputs:[{revision_id:one.id,alias:"a.docx"}],outputs:[{name:"b.docx",base_revision_id:one.id}]});
  const two = await download(published[1],[]);
  assert(one.resourceId===two.resourceId && two.parent===one.id && reads.length===1);
  assert.equal(sha((await get(one.response.path)).data), one.sha256);
  console.log("two pinned versions verified");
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
  if (paid || probe) await generate(ctx); else await fixture();
  if (probe) assert.equal(json("probe.json").effort,"high");
  save("files.json",prior.map(({localPath,...f})=>f));
  save("closed.json",{confirmed:!blocked && requests.every(x=>json(join(dest,`receipt-${x.slot}.json`)).status===200),
    completed:prior.length,elapsedMs:performance.now()-start,requests,reads,sandboxTrace,verified});
  if (paid && (blocked || prior.length!==3)) process.exitCode=2;
} catch (error) {
  if (!paid) throw error;
  save("halt.json", {step, blocked, used, verified, reads, requests, sandboxTrace});
  console.error(arm, error.name, error.stack?.split("\n").find(line => line.includes("form-delivery.mjs:") && line.includes(" at "))?.match(/mjs:\d+/)?.[0]);
  process.exitCode = 1;
} finally {
  stop();
  sandboxServer.close();
  documents.close();
  catalog.close();
  store.close();
  await ctx?.fiber.dispose();
}
