import { spawnSync } from 'node:child_process';

// Workers Builds invokes Wrangler independently of GitHub Actions.
if (process.env.WORKERS_CI === '1') {
  const { status, error } = spawnSync(process.execPath, [
    process.env.npm_execpath, 'run', 'test:edge-contracts',
  ], { stdio: 'inherit' });
  if (error) throw error;
  process.exitCode = status ?? 1;
}
