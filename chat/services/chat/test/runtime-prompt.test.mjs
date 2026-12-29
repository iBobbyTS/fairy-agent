import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import SessionData from '@deepseek-ai/dsh-session-data-persisted';
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import YAML from 'yaml';

test('the Chat runtime prompt asks for clickable citations beside external-source claims', async t => {
  const runtime = new URL('../runtime/', import.meta.url);
  const launch = await readFile(new URL('start-chat.sh', runtime), 'utf8');
  assert.match(launch, /--patch \/app\/runtime\/chat\.patch\.yml\b/);
  const rows = YAML.parse(await readFile(new URL('chat.patch.yml', runtime), 'utf8'));
  const config = rows.find(row => row.id === 'system-prompt')?.config;
  const persona = config?.personaPrefix;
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

  // Assemble through DSH's real prompt registry with the same runtime config.
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  for (const plugin of [SessionData, SessionProjectionRegistry]) await ctx.plugin(plugin);
  await ctx.plugin(SystemPrompt, config);
  const assembly = await ctx.systemPrompt.assemble();
  const section = assembly.sections.find(section => section.name === 'deployment:persona-prefix');
  assert.ok(section);
  assert.match(section.text, /clickable Markdown link immediately after each key claim/);
  assert.match(section.text, /read-only, with built-in copy and CSV\/XLSX/);
  assert.match(section.text, /fenced CSV block is plain text/);
  assert.match(section.text, /version-sensitive troubleshooting/);
  assert.match(section.text, /Resolve relative dates in the requested location/);
  assert.match(section.text, /shared project sources.*artifact_search/);
  assert.match(section.text, /artifact_read.*nextOffset as offset.*nextOffset is null/);
});
