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
});
