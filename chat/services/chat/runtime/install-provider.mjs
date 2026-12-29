import { createModels } from '../../../packages/runtime/llm.mjs';

try {
  let input = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    input += chunk;
    if (input.length > 8192) throw Error();
  }
  const entries = Object.entries(JSON.parse(input).refs);
  if (entries.length !== 1) throw Error();
  const [[key, value]] = entries;
  if (!['OPENCODE_GO_API_KEY', 'DEEPSEEK_API_KEY'].includes(key) ||
      typeof value !== 'string' || !value.trim()) throw Error();
  const home = process.env.FAIRY_HOME;
  if (!home) throw Error('Set FAIRY_HOME.');
  const { credentials } = createModels({home});
  await credentials.set(key, value);
} catch {
  console.error('No valid Fairy credential was installed.');
  process.exitCode = 1;
}
