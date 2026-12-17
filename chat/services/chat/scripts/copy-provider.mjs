import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

try {
  const args = process.argv.slice(2);
  const deepseek = args[0] === '--deepseek';
  if (deepseek) args.shift();
  const [path = join(process.env.DSH_HOME || join(homedir(), '.dsh'), '.credentials.yaml')] = args;
  const key = deepseek ? 'DEEPSEEK_API_KEY' : 'OPENCODE_GO_API_KEY';
  let value;
  try {
    value = parse(await readFile(path, 'utf8'))?.refs?.[key];
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (!deepseek) value ||= process.env[key];
  if (typeof value !== 'string' || !value.trim()) throw Error();

  const composeFile = fileURLToPath(new URL('../compose.yaml', import.meta.url));
  const compose = ['-f', composeFile];
  if (process.env.CHAT_PROBE === '1') {
    const probeFile = fileURLToPath(new URL('../test/probe/compose.yaml', import.meta.url));
    compose.push('-p', 'agent-chat-probe', '-f', probeFile);
  }
  const child = spawn('docker', [
    'compose', ...compose, 'run', '--rm', '-T', '--no-deps',
    '--entrypoint', 'node', 'chat', '/app/runtime/install-provider.mjs',
  ], { stdio: ['pipe', 'inherit', 'inherit'] });
  child.stdin.on('error', () => {});
  child.stdin.end(JSON.stringify({ refs: { [key]: value } }));
  const [code] = await once(child, 'exit');
  if (code !== 0) throw Error();
  console.log(`Installed the ${deepseek ? 'DeepSeek Official' : 'OpenCode Go'} credential in the Chat Docker volume.`);
} catch {
  console.error('Could not import the selected provider credential from the local DSH store.');
  process.exitCode = 1;
}
