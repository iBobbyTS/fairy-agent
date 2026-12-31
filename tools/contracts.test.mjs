import assert from "node:assert/strict";
import {randomBytes, randomUUID} from "node:crypto";
import {once} from "node:events";
import {createConnector} from "../connector/src/connector.mjs";
import {createConnectorServer} from "../connector/src/server.mjs";
import {openStore} from "../connector/src/store.mjs";
import {createAmbient} from "../ambient/src/service.mjs";
import {peerClient} from "../ambient/src/interop.mjs";
import {createStore} from "../ambient/src/store.mjs";
import {mkdirSync, mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {defaultOrder, openSearchState, searchOrder} from "../model-management/src/search.mjs";
import * as chat from "../chat/services/chat/dist/host/search-providers.mjs";
import * as ambient from "../ambient/src/search-providers.mjs";

import {projectionWriter} from "../model-management/src/projections.mjs";
import {assignmentRevision, openAssignments} from "../model-management/src/assignments.mjs";
import {createRuntime} from "../chat/packages/runtime/index.mjs";
import {readModelProjection} from "../chat/services/chat/dist/host/model-projection.mjs";
import {createModelSelector} from "../ambient/src/model.mjs";
import {goProfile} from "../model-management/src/providers.mjs";
import {createArtifactStore} from "../chat/services/chat/dist/host/artifact-store.mjs";
import {documentHistory} from "../web-frontend/tests/fixtures/document-history.mjs";
import {modelCatalog, searchProviders} from "../web-frontend/tests/fixtures/settings-panels.mjs";

test("the Ambient model sees the same operations as Chat, with explicit host-specific grants", async t => {
  const {createAmbientDriver} = await import("../ambient/src/driver.mjs");
  const {createConnectorTools} = await import("../chat/services/chat/dist/host/connector-tools.mjs");
  const {scheduledTaskTools} = await import("../chat/services/chat/dist/host/scheduled-task-tools.mjs");
  const {ambientMessageSearch, ambientMessageExcerpt, delegationTools} = await import("../chat/services/chat/dist/host/delegation-tools.mjs");
  const {artifactTools} = await import("../chat/services/chat/dist/host/artifacts.mjs");
  const {calculateTool} = await import("../chat/services/chat/dist/host/calculate.mjs");
  const {convertTimeTool} = await import("../chat/services/chat/dist/host/convert-time.mjs");
  const home = mkdtempSync(join(tmpdir(), "tool-contract-"));
  const previous = process.env;
  process.env = {PATH: previous.PATH, AMBIENT_MODEL_PROVIDER: "synthetic", AMBIENT_MODEL: "local"};
  const runtime = createRuntime({home, env: {}});
  const driver = createAmbientDriver(runtime);
  t.after(async () => { process.env = previous; await driver.close(); await runtime.dispose(); rmSync(home, {recursive: true}); });
  const requests = [];
  runtime.llm.registerAdapter(["synthetic"], {async *stream(request) {
    if (request.purpose === "agent-loop") requests.push(request);
    yield {type: "text-delta", index: 0, text: request.purpose === "agent-loop" ? "Done" : '{"authorized":true}'};
    yield {type: "finish", reason: {kind: "stop"}};
  }});
  const sources = [
    {id: "mail", provider: "outlook", kind: "mail", readEnabled: true, draftEnabled: true, allowAutoReply: true},
    {id: "calendar", provider: "outlook", kind: "calendar", readEnabled: true, calendarWrite: true},
    {id: "chat", provider: "google-chat", kind: "chat", readEnabled: true},
  ];
  await driver.run({assistant: {id: "owner", name: "Owner", preset: "code_manager"}, instruction: "Create an appointment",
    signal: new AbortController().signal, run: {kind: "message"}, availableSources: sources,
    delegate() {}, codeTargets() {}, searchAmbientMessages() {}, readAmbientExcerpt() {}});
  const actual = new Map(requests[0].tools.map(tool => [tool.name, tool.parameters]));
  const connectors = createConnectorTools("https://connector.invalid", "x".repeat(32), () => undefined).tools;
  const library = artifactTools({});
  const shared = [calculateTool, convertTimeTool, library.create, library.read, library.edit,
    ambientMessageSearch({}), ambientMessageExcerpt({}), ...scheduledTaskTools({}, () => "branch"),
    ...delegationTools({}, () => ({}), () => true), ...connectors.map(item => item.definition)];
  assert.equal(connectors.length, 19);
  assert.equal(actual.has("connector_list_recent_mail"), false);
  for (const {name, parameters} of shared) {
    const expected = structuredClone(parameters);
    const seen = structuredClone(actual.get(name));
    assert.ok(seen, name);
    if (name.startsWith("connector_") && name !== "connector_sources") {
      assert.ok(expected.required.includes("source_id"));
      expected.required = expected.required.filter(k => k !== "source_id" && !(name === "connector_read_mail_attachment" && k === "message_id"));
      if (!expected.required.length) delete expected.required;
    }
    if (name === "artifact_edit") delete expected.properties.create_revision;
    if (name === "delegate_task") {
      assert.deepEqual(expected.properties.module.enum, ["ambient", "code"]);
      assert.deepEqual(seen.properties.module.enum, ["chat", "code"]);
      delete expected.properties.assistant_id; delete expected.properties.module;
      delete seen.properties.thread_id; delete seen.properties.branch_id; delete seen.properties.module;
    }
    assert.deepEqual(seen, expected, name);
  }
});

test("Portal settings fixtures can be applied by the model service", t => {
  const dir = mkdtempSync(join(tmpdir(), "fairy-model-access-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const assignments = openAssignments(join(dir, "assignments.json"), {
    provider: "opencode-go", piProfiles: {"opencode-go": goProfile},
  });
  for (const entry of modelCatalog) assert.equal(assignments.supportsMemory(entry), entry.memorySupported, entry.id);
  assert.deepEqual(searchProviders.order, defaultOrder);
  assert.deepEqual(searchProviders.items.map(item => item.id), defaultOrder);
  const access = {
    chat: {models: ["pro"], defaultModel: "pro"},
    ambient: {models: ["flash", "other:vision"], defaultModel: "other:vision"},
    memory: {models: ["flash", "pro"], defaultModel: "pro"},
  };
  assignments.update(modelCatalog, access, {order: searchProviders.order}, assignmentRevision(assignments.current(modelCatalog)));
  assert.deepEqual(assignments.current(modelCatalog), access);
});

test("Portal groups saves and lists exact checkpoints like Chat", t => {
  let now = Date.parse("2026-12-10T02:00:00Z");
  const store = createArtifactStore(":memory:", () => now);
  t.after(() => store.close());
  const first = store.create({title: "Plan", markdown: "Initial"}, "user");
  const history = documentHistory(first);
  let editSessionId = randomUUID();
  for (const [i, saveKind] of ["auto", "auto", "auto", "explicit", "auto"].entries()) {
    if (i === 4) editSessionId = randomUUID();
    now += 5000;
    const change = {editSessionId, saveKind, baseRevisionId: history.read().revisionId,
      title: "Plan v2", markdown: "Note " + i, operationId: randomUUID()};
    const {document} = store.edit(first.id, change, "user");
    const saved = history.save(change, document.revisionId, document.updatedAt);
    assert.equal(saved.versionId, document.versionId);
  }
  const groups = history.revisions();
  assert.deepEqual(groups.map(group => group.saveCount), [1, 4, 1]);
  for (const versionId of [undefined, ...groups.map(group => group.versionId)]) {
    const rows = store.revisions(first.id, versionId).items;
    assert.deepEqual(history.revisions(versionId), rows.map(row => ({...row})));
    for (const row of rows) {
      assert.equal(history.read(row.revisionId).markdown, store.read(first.id, row.revisionId).markdown);
    }
  }
});

test("published search order, exclusions and cooldowns agree on both surfaces", async t => {
  const dir = mkdtempSync(join(tmpdir(), "fairy-search-"));
  t.after(() => rmSync(dir, {recursive: true}));
  const path = join(dir, "state.json");
  const until = Date.now() + 60_000;
  openSearchState(path).mark({provider: "codex", until});
  const publisher = openSearchState(path);
  const directories = {chat: join(dir, "chat"), ambient: join(dir, "ambient"), memory: join(dir, "memory")};
  for (const directory of Object.values(directories)) mkdirSync(directory);
  const assignments = openAssignments(join(dir, "assignments.json"), {});
  const model = {id: "example", provider: "deepseek-official", model: "example", efforts: [], defaultEffort: null};
  const selection = {models: [model.id], defaultModel: model.id};
  assignments.update([model], {chat: selection, ambient: selection, memory: {models: [], defaultModel: null}},
    undefined, assignmentRevision(assignments.current([model])));
  const providers = {project: async () => ({[model.provider]: {}})};
  const publish = projectionWriter({directories, assignments, providers});
  const chatRuntime = createRuntime(), ambientRuntime = createRuntime();
  t.after(() => Promise.all([chatRuntime.dispose(), ambientRuntime.dispose()]));
  const reader = readModelProjection(chatRuntime, () => {}, join(directories.chat, "models.json"));
  const select = createModelSelector(ambientRuntime, {AMBIENT_MODEL_PROJECTION: join(directories.ambient, "models.json")});
  assert.deepEqual(chat.searchTools, ambient.searchTools);
  for (const [order, now, expected] of [
    [defaultOrder, until - 1, "deepseek"],
    [defaultOrder, until, "codex"],
    [["codex"], until - 1, undefined],
    [["deepseek", "codex"], until, "deepseek"],
    [[], until, undefined],
  ]) {
    const raw = publisher.current(searchOrder(order), {codex: true, deepseek: true});
    await publish([model], {search: raw});
    assert.equal(chat.selectSearch(reader.search(), {}, now), expected);
    assert.equal(ambient.selectSearch(select.search(), {}, now), expected);
    await publish([model], {search: {...raw, order: ["future-provider"]}});
    assert.equal(reader.search(), undefined);
    assert.equal(select.search(), undefined);
    assert.equal((await reader.catalog()).defaultModel, model.id);
    assert.equal((await select()).model, model.model);
    for (const runtime of [chatRuntime, ambientRuntime]) {
      assert.equal((await runtime.llm.resolveModelInfo(model.provider, model.model)).id, model.model);
      await assert.rejects(runtime.llm.resolveModelInfo(model.provider, "unassigned"), {code: "MODEL_UNAVAILABLE"});
    }
  }
});

test("a committed Outlook event wakes Ambient with the configured thread and main context", {timeout: 8000}, async t => {
  const token = "local-integration-only".repeat(2);
  const at = Date.parse("2026-12-02T09:00Z");
  const now = () => at;
  const database = openStore(":memory:", randomBytes(32).toString("base64"));
  const mail = (id, offset) => ({id, receivedDateTime: new Date(at + offset).toISOString(),
    conversationId: "thread", subject: "Review", bodyPreview: "preview", body: {content: id + " content", contentType: "text"}});
  const inbox = mail("new", 1000);
  const graph = {
    authorize: ({state}) => state, exchange: async () => ({access_token: "test", refresh_token: "test-refresh"}),
    continuation: link => link,
    async request(_token, path) {
      if (path.startsWith("me?")) return {id: "a", mail: "a@example.test"};
      if (path.startsWith("me/messages/new?")) return inbox;
      if (path.startsWith("me/messages?")) return {value: [inbox, mail("previous", -1000), mail("old", -2000)]};
      return {value: path.includes("inbox") ? [inbox] : [], "@odata.deltaLink": "delta"};
    },
  };
  const upstream = createConnector({store: database, graph, now});
  const server = createConnectorServer({connector: upstream, token});
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const store = createStore(":memory:");
  const decided = Promise.withResolvers();
  const service = createAmbient({store, now, connector: peerClient(`http://127.0.0.1:${server.address().port}`, token, {}, true),
    driver: {
      async classify({context}) { return {decision: "ask", summary: context.thread[1]?.body}; },
      async run(turn) { decided.resolve(turn); return "silent"; },
    }});
  t.after(async () => {
    await service.stop();
    await upstream.stop();
    server.close();
    server.closeAllConnections();
    store.close();
    database.db.close();
  });
  const account = await upstream.finishConnect({state: upstream.startConnect(), code: "read"});
  assert.equal(account.provider, "outlook");
  assert.equal("allowAutoReply" in account, false);
  assert.equal(account.permissions.mailSend, false);
  assert.equal(account.chatPermissions.mailSend, false);
  const source = upstream.sources().find(item => item.kind === "mail");
  assert.equal(source.provider, "outlook");
  assert.equal(source.readEnabled, true);
  assert.equal(source.allowAutoReply, false);
  const sourceId = source.id;
  const assistant = service.createAssistant({name: "Work", emailThreadCount: 2});
  store.put("message", {id: "last", role: "user", text: "Focus until noon"}, assistant.id);
  const before = service.messages(assistant.id);
  assert.equal(before.length, 1);
  const rule = await service.createRule(assistant.id, {type: "connector", sourceId, askWhen: "Review"});
  const request = once(server, "request");
  service.start();
  const [req] = await request;
  assert.equal(req.url, "/internal/v1/events?after=0&wait=25");
  upstream.startPolling();
  const turn = await decided.promise;
  assert.equal(turn.assistant.id, assistant.id);
  assert.deepEqual(turn.classification, {decision: "ask", summary: "previous content"});
  assert.deepEqual(turn.context.thread.map(message => message.id), ["new", "previous"]);
  assert.equal(turn.context.history[0].text, "Focus until noon");
  await t.waitFor(() => {
    const run = service.runs(assistant.id, rule.id).find(item => item.id === turn.run.id);
    assert.equal(run?.status, "completed");
  });
  assert.deepEqual(service.messages(assistant.id), before);
  assert.equal(store.get("config", "connector-cursor").cursor, 1);
});
