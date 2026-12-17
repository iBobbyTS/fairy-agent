import assert from "node:assert/strict";
import {mkdirSync, mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {defaultOrder, openSearchState, searchOrder} from "../model-management/src/search.mjs";
import * as chat from "../chat/services/chat/dist/host/search-providers.mjs";
import * as ambient from "../ambient/src/search-providers.mjs";

import {projectionWriter} from "../model-management/src/projections.mjs";
import {openAssignments} from "../model-management/src/assignments.mjs";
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
  const ctx = {get() {}, llm: {listProviders: () => [{id: model.provider}]}};
  const reader = readModelProjection(ctx, () => {}, join(directories.chat, "models.json"));
  const select = createModelSelector(ctx, {AMBIENT_MODEL_PROJECTION: join(directories.ambient, "models.json")});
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
  }
});
