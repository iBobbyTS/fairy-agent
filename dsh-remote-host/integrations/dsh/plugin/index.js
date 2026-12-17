// Generated from index.ts by npm run build:plugin.
/** DSH Desktop profile Cordis plugin: publish ONLY to 0600 local file the current
 * random Host port/token (never over HTTP). App owns the actual running Host.
 */
import { mkdir, writeFile, rename, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import { installDelegations } from './delegations.js';
import { installDreams } from './dreams.js';
import { installNotifications } from './notifications.js';
import pkg from './package.json' with { type: 'json' };
export const name = 'dsh-cloudflare-registry';
export const inject = ['webServer', 'connection', 'sessions', 'agents'];
const file = process.env.DSH_BRIDGE_REGISTRY || join(homedir(), '.dsh-cloudflare', 'host.json');
export function apply(ctx) {
    const dir = dirname(file);
    installNotifications(ctx, join(dir, 'notifications.json'), join(dir, 'views.json'));
    if (process.env.FAIRY_DREAM_URL && process.env.FAIRY_DREAM_TOKEN) {
        ctx.inject?.(['systemPrompt'], scope => installDreams(scope, join(dir, 'dreams')));
    }
    const key = randomBytes(32).toString('hex');
    let delegationKey;
    const setupDelegations = (scope) => {
        try {
            if (installDelegations(scope, join(dir, 'delegations.json'), key))
                delegationKey = key;
        }
        catch {
            console.warn('[dsh-cf-registry] Cannot initialize delegation storage.');
        }
    };
    if (ctx.inject)
        ctx.inject(['workspaceRegistry', 'sessionController'], setupDelegations);
    else
        setupDelegations(ctx);
    let busy = false;
    async function publish() {
        if (busy)
            return;
        busy = true;
        try {
            const port = ctx.webServer.port;
            if (!Number.isSafeInteger(port) || port < 1 || port > 65535)
                return;
            const origin = `http://127.0.0.1:${port}`;
            // New Hosts publish browser entries through WebServer rather than Connection.
            let url = ctx.connection.authenticatedUrl?.(origin);
            if (!url) {
                const entries = [];
                ctx.emit(ctx.webServer, 'webserver/entry-url', origin, entries);
                url = entries.find(entry => entry.open && entry.label === 'dsh web')?.url;
            }
            if (!url || !URL.canParse(url) || new URL(url).origin !== origin)
                return;
            await mkdir(dir, { recursive: true, mode: 0o700 });
            const temp = file + '.' + process.pid + '.tmp';
            await writeFile(temp, JSON.stringify({ port, url, updatedAt: new Date().toISOString(), pid: process.pid, pluginVersion: pkg.version, delegationKey }), { mode: 0o600 });
            await rename(temp, file);
        }
        catch (e) {
            console.warn('[dsh-cf-registry] cannot write local registry:', e instanceof Error ? e.message : e);
        }
        finally {
            busy = false;
        }
    }
    ctx.effect(() => {
        void publish();
        const timer = setInterval(() => void publish(), 2000);
        return () => { clearInterval(timer); void unlink(file).catch(() => { }); };
    }, 'dsh-cf-registry: local Host discovery');
}
