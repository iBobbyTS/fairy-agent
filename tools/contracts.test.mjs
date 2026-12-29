import assert from "node:assert/strict";
import {randomBytes} from "node:crypto";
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
import {openAssignments} from "../model-management/src/assignments.mjs";
import {createRuntime} from "../chat/packages/runtime/index.mjs";
import {readModelProjection} from "../chat/services/chat/dist/host/model-projection.mjs";
import {createModelSelector} from "../ambient/src/model.mjs";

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
  assignments.update([model], {chat: selection, ambient: selection, memory: {models: [], defaultModel: null}});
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
  await upstream.finishConnect({state: upstream.startConnect(), code: "read"});
  const sourceId = upstream.sources().find(item => item.kind === "mail").id;
  const assistant = service.createAssistant({name: "Work", emailThreadCount: 2});
  store.put("message", {id: "last", role: "user", text: "Focus until noon"}, assistant.id);
  await service.createRule(assistant.id, {type: "connector", sourceId, askWhen: "Review"});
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
  assert.equal(service.messages(assistant.id).length, 1);
  assert.equal(store.get("config", "connector-cursor").cursor, 1);
});
