import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { openaiCodexProvider } from '@earendil-works/pi-ai/providers/openai-codex';
import { codexAccount, privateHome } from './credentials.mjs';

async function login() {
  const browser = process.platform === 'darwin' ? 'open' : 'xdg-open';
  const failure = new AbortController();
  const signal = AbortSignal.any([failure.signal, AbortSignal.timeout(5 * 60_000)]);
  return openaiCodexProvider().auth.oauth.login({
    signal,
    async prompt(request) {
      if (request.type === 'select') return 'browser';
      if (request.type !== 'manual_code') throw new Error('Browser login required.');
      // Only the local callback may complete the exchange. Do not read secrets from the terminal.
      await once(request.signal ?? signal, 'abort', { signal });
      throw new Error('Login cancelled.');
    },
    notify(event) {
      if (event.type === 'auth_url') {
        execFile(browser, [event.url], error => { if (error) failure.abort(); });
      }
    },
  }, { agentName: 'fairy' });
}

async function readImport() {
  let input = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) {
    input += chunk;
    if (input.length > 65_536) throw new Error('Credential too large.');
  }
  return JSON.parse(input);
}

async function run([command, ...args]) {
  if (!['login', 'logout', 'status', 'import', 'refresh'].includes(command) ||
      (args.length && !(command === 'status' && args.length === 1 && args[0] === '--json'))) {
    console.error('Usage: node src/codex-cli.mjs login | status [--json] | import | refresh | logout');
    process.exitCode = 64;
    return;
  }
  const account = codexAccount(await privateHome());
  switch (command) {
    case 'login': return account.import({ version: 1, credential: await login() });
    case 'logout': return account.logout();
    case 'import': return account.import(await readImport());
    case 'refresh': {
      const current = await account.read();
      if (!current) throw new Error('Not signed in.');
      return account.refresh(current);
    }
    case 'status': {
      const current = await account.read();
      const status = current?.expires > Date.now() ? 'signed-in' : 'signed-out';
      console.log(args.length ? JSON.stringify({ status }) : status);
      if (status === 'signed-out') process.exitCode = 1;
    }
  }
}

run(process.argv.slice(2)).catch(() => {
  // Parser, browser and OAuth errors can contain secrets.
  console.error('Codex account operation failed. Check FAIRY_HOME, private files and browser sign-in.');
  process.exitCode = 2;
});
