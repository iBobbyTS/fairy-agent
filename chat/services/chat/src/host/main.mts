import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createRuntime, registerQuestions, type FairyRuntime } from '../../../../packages/runtime/index.mjs';
import ChatCompaction from './chat-compaction.mjs';
import { countTokens } from './dream-tokens.mjs';
import { configureChat } from './chat.mjs';

interface ChatOptions { home?: string; persona?: string; setup?: (runtime: FairyRuntime) => void }

export function startChat({ home = process.env.FAIRY_HOME, persona, setup }: ChatOptions = {}) {
  if (!home) throw new Error('FAIRY_HOME is required for Chat.');
  const runtime: FairyRuntime = createRuntime({
    home, providerTools: true, countTokens, includeRuntimeContext: false,
    persona: persona ?? readFileSync(new URL('../../runtime/persona.md', import.meta.url), 'utf8').trim(),
    summarize: (input, agent, signal) => new ChatCompaction(runtime).summarize(input, agent, signal),
  });
  registerQuestions(runtime);
  setup?.(runtime);
  configureChat(runtime);
  return runtime;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const runtime = startChat();
  process.once('SIGTERM', () => void runtime.dispose());
  process.once('SIGINT', () => void runtime.dispose());
}
