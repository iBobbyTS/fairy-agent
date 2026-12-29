import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('the Chat runtime prompt asks for clickable citations beside external-source claims', async t => {
  const persona = await readFile(new URL('../runtime/persona.md', import.meta.url), 'utf8');
  assert.equal(typeof persona, 'string');
  assert.match(persona, /publish_answer_part BEFORE/);
  assert.match(persona, /comparative advantages as hypotheses/);
  assert.match(persona, /one screen/);
  assert.match(persona, /Plan the whole answer silently/);
  assert.match(persona, /never restart the same sequence/);
  assert.match(persona, /bullets for parallel facts/);
  assert.match(persona, /definition, calculation/);
  assert.doesNotMatch(persona, /ONE useful recommendation|2–4 practical steps/);
  assert.match(persona, /Start the continuation directly/);
  assert.doesNotMatch(persona, /Keep progress updates brief/);
  assert.match(persona, /never repeat or summarize it/);
  assert.doesNotMatch(persona, /put the conclusion in the final reply/);
  assert.match(persona, /a clickable Markdown link immediately after each key claim that relies on an external source, not only in a closing list/);
  assert.match(persona, /Cite only sources you actually retrieved that support the claim; never invent a source or search when the user forbids it/);

  // Start the production host with the generated prompt and no real listener or external model.
  const home = await mkdtemp(join(tmpdir(), 'chat-runtime-prompt-'));
  const previous = process.env;
  let ctx;
  t.after(async () => {
    await ctx?.dispose();
    t.mock.restoreAll();
    syncBuiltinESMExports();
    process.env = previous;
    await rm(home, { recursive: true, force: true });
  });
  process.env = { PATH: previous.PATH, FAIRY_HOME: home, CHAT_HTTP_PORT: '0' };
  t.mock.method(globalThis, 'fetch', () => assert.fail('Unexpected external request'));
  t.mock.method(http, 'createServer', () => ({ listen() {}, close() {}, closeAllConnections() {} }));
  syncBuiltinESMExports();
  const { startChat } = await import('../dist/host/main.mjs');
  ctx = startChat();
  const assembly = await ctx.systemPrompt.assemble();
  const section = assembly.sections.find(section => section.name === 'deployment:persona-prefix');
  assert.ok(section);
  assert.equal(section.text.trim(), persona.trim());
  assert.ok(ctx.tools.get('ask_user_question'));
  assert.ok(ctx.tools.get('publish_answer_part'));
  assert.match(section.text, /clickable Markdown link immediately after each key claim/);
  assert.match(section.text, /read-only, with built-in copy and CSV\/XLSX/);
  assert.match(section.text, /fenced CSV block is plain text/);
  assert.match(section.text, /version-sensitive troubleshooting/);
  assert.match(section.text, /Resolve relative dates in the requested location/);
  assert.match(section.text, /shared project sources.*artifact_search/);
  assert.match(section.text, /artifact_read.*nextOffset as offset.*nextOffset is null/);
});
