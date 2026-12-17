import { Context } from '@deepseek-ai/cordis';
import { LocalCredentialProvider } from '@deepseek-ai/dsh-credentials-local';
import { join } from 'node:path';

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
  const path = join(process.env.DSH_HOME, '.credentials.yaml');
  const provider = new LocalCredentialProvider(new Context(), { path, watch: false });
  await provider.set(key, value);
} catch {
  console.error('No valid OpenCode Go credential was installed.');
  process.exitCode = 1;
}
