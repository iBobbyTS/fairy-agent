// Generated from dream-project.ts by npm run build:plugin.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { devNull } from 'node:os';
import { join, normalize } from 'node:path';
import { promisify } from 'node:util';
const git = promisify(execFile);
export const digest = (value) => createHash('sha256').update(value).digest('hex');
// Compare network repository identities only. Local paths (including file:)
// and Git helpers are device-local, never shared across machines.
export function repository(remote) {
    const scp = /^(?:[^@/:\s]+@)?(\[[^\]]+\]|[^@/:\s]+):([^/].*)$/.exec(remote);
    try {
        const url = new URL(scp ? `ssh://${scp[1]}/${scp[2]}` : remote);
        if (!['https:', 'http:', 'ssh:', 'git:'].includes(url.protocol) || !url.hostname)
            return;
        let path = url.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
        if (!path || /[:\\]/.test(path))
            return;
        const host = url.hostname.toLowerCase();
        if (host === 'github.com')
            path = path.toLowerCase();
        const standard = (url.protocol === 'ssh:' && url.port === '22') || (url.protocol === 'git:' && url.port === '9418');
        return `${host}${url.port && !standard ? ':' + url.port : ''}/${path}`;
    }
    catch {
        return;
    }
}
export async function projectScope(root, device) {
    const directory = join(root, '.git');
    try {
        const entry = await lstat(directory);
        if (entry.isFile() || entry.isDirectory()) {
            // Explicit --git-dir also handles linked worktrees. Do not walk up to a
            // parent checkout or consult global remotes, includes, rewrites or credentials.
            const { stdout } = await git('git', [
                '--git-dir=' + directory, 'config', '--local', '--no-includes', '--null', '--get-regexp', '^remote[.].*[.]url$',
            ], { windowsHide: true, timeout: 800, maxBuffer: 65536, encoding: 'utf8', env: {
                    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
                    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull, GIT_TERMINAL_PROMPT: '0',
                } });
            const others = [];
            for (const pair of stdout.split('\0')) {
                const [key, value] = pair.split('\n');
                const id = value && repository(value);
                if (!id)
                    continue;
                if (key === 'remote.origin.url')
                    return 'git:' + digest(id);
                others.push(id);
            }
            if (others.length)
                return 'git:' + digest(others.sort()[0]);
        }
    }
    catch { /* Missing repository, remote, or Git executable: use device isolation. */ }
    return 'local:' + digest(JSON.stringify([device, normalize(root)]));
}
