// Generated from notifications.ts by npm run build:plugin.
import { readFile, mkdir, writeFile, rename } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
export function endKind(reason) {
    if (reason?.kind === 'completed')
        return 'completed';
    if (reason?.kind === 'error' || reason?.kind === 'interrupted' || (reason?.kind === 'aborted' && reason.reason?.kind === 'hook'))
        return 'failed';
    return null;
}
export function isMain(session) {
    return Boolean(session?.header?.cwd) && session?.header?.origin !== 'subagent';
}
// A session counts as "on screen" while any Web UI instance (the Desktop window
// or the phone's framed DSH UI) reported viewing it within VIEW_TTL.
const VIEW_TTL = 30_000, VIEW_PATH = '/api/dsh-cf-notifications/view';
const loopback = (address) => {
    if (typeof address !== 'string')
        return false;
    const value = address.toLowerCase();
    if (value === '::1')
        return true;
    const ip = value.startsWith('::ffff:') ? value.slice(7) : value;
    const parts = ip.split('.');
    return parts.length === 4 && parts[0] === '127' && parts.every(part => /^\d{1,3}$/.test(part) && Number(part) <= 255);
};
const loopbackHostHeader = (value) => {
    if (typeof value !== 'string')
        return false;
    const name = value.trim().toLowerCase().replace(/:\d+$/, '');
    return name === 'localhost' || loopback(name);
};
// Only live Host events are observed. Opening history never generates notifications.
// The bridge reads this bounded private spool; no DSH token or chat body is exported.
// Each event carries just enough context for the phone push to say where and what:
// the project folder name and the sidebar session title (which the title service
// may derive from the first prompt), never full paths or message bodies.
export function installNotifications(ctx, file, viewsFile) {
    let events = [];
    let closed = false, chain = Promise.resolve();
    const recentFailure = new Map();
    const timers = new Set();
    // Viewing reports arrive from every Web UI instance through VIEW_PATH. Each
    // reporter owns one key, so the Desktop window and the phone frame coexist.
    const views = new Map();
    let viewsChain = Promise.resolve();
    let viewTimer;
    let lastViewsText = null;
    const viewsReady = viewsFile ? readFile(viewsFile, 'utf8').then(raw => {
        const data = JSON.parse(raw);
        if (data && typeof data === 'object' && !Array.isArray(data))
            lastViewsText = JSON.stringify(data);
    }).catch(() => { }) : Promise.resolve();
    const ready = readFile(file, 'utf8').then(raw => {
        const data = JSON.parse(raw);
        if (!Array.isArray(data) || data.some(e => typeof e?.project !== 'string' || typeof e.name !== 'string'))
            return false;
        events = data;
        return true;
    }).catch(error => error.code === 'ENOENT');
    // One clean line of text: the title service already strips control characters,
    // and our own whitespace fold and length cap bound whatever else slips through.
    const cleanText = (value, cap) => String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, cap);
    const projectOf = (session) => cleanText(String(session?.header?.cwd || '').split(/[\\/]/).filter(Boolean).pop(), 60);
    const titleOf = (session) => {
        try {
            const service = ctx.get?.('sessionTitle');
            return typeof service?.get === 'function' ? cleanText(service.get(session)?.title, 120) : '';
        }
        catch {
            return '';
        }
    };
    function emit(session, kind, id) {
        if (closed || !isMain(session))
            return;
        chain = chain.then(async () => {
            if (!await ready)
                throw Error('invalid notification spool');
            const now = Date.now();
            if (events.some(e => e.id === id))
                return;
            events = events.filter(e => e.time > now - 86400000).slice(-999);
            events.push({ id, kind, sessionId: String(session.id), time: now, project: projectOf(session), name: titleOf(session) });
            await mkdir(dirname(file), { recursive: true, mode: 0o700 });
            const temp = file + '.' + process.pid + '.tmp';
            await writeFile(temp, JSON.stringify(events), { mode: 0o600 });
            await rename(temp, file);
        }).catch(() => console.warn('[dsh-cf-notifications] spool write failed'));
    }
    const viewedNow = (id) => {
        if (!viewsFile)
            return false;
        const now = Date.now(), sessionId = String(id);
        for (const view of views.values())
            if (view.sessionId === sessionId && now - view.time < VIEW_TTL)
                return true;
        return false;
    };
    // Prune first, then rewrite only on change: the bridge TTL-filters again, so a
    // stale file can never mute pushes after every reporter disappeared.
    async function writeViews() {
        if (!viewsFile)
            return;
        await viewsReady;
        const now = Date.now();
        for (const [client, view] of views)
            if (now - view.time >= VIEW_TTL)
                views.delete(client);
        const sessions = {};
        for (const [, view] of [...views].sort((a, b) => b[1].time - a[1].time).slice(0, 32))
            sessions[view.sessionId] = view.time;
        const text = JSON.stringify(sessions);
        if (text === lastViewsText)
            return;
        await mkdir(dirname(viewsFile), { recursive: true, mode: 0o700 });
        const temp = viewsFile + '.' + process.pid + '.tmp';
        await writeFile(temp, text, { mode: 0o600 });
        await rename(temp, viewsFile);
        lastViewsText = text;
    }
    // Only the first expiring reporter needs a wake. Renewals, removals and
    // delayed writes all recompute the deadline from the latest reports.
    function scheduleViews(retry) {
        clearTimeout(viewTimer);
        if (closed || !views.size)
            return;
        const now = Date.now();
        let delay = retry ? 10_000 : VIEW_TTL;
        for (const view of views.values())
            delay = Math.min(delay, view.time + VIEW_TTL - now);
        viewTimer = setTimeout(persistViews, Math.max(0, delay));
        viewTimer.unref();
    }
    function persistViews() {
        viewsChain = viewsChain.then(writeViews).then(() => scheduleViews(false), () => {
            console.warn('[dsh-cf-notifications] views write failed');
            scheduleViews(true);
        });
    }
    function reportView(client, sessionId) {
        if (closed || !viewsFile)
            return;
        if (sessionId === null)
            views.delete(client);
        else
            views.set(client, { sessionId, time: Date.now() });
        persistViews();
    }
    async function handleView(req, res) {
        const reply = (status, data) => { const body = JSON.stringify(data); res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(body); };
        try {
            if (req.method !== 'POST')
                return reply(405, { ok: false, error: 'method_not_allowed' });
            // Exact routes bypass RPC trust, so apply the same loopback fence the
            // usage-stats routes use: peer socket first, Host header second.
            if (!loopback(req.socket?.remoteAddress) || !loopbackHostHeader(req.headers?.host))
                return reply(403, { ok: false, error: 'forbidden' });
            if (String(req.headers?.['content-type'] || '').split(';')[0].trim().toLowerCase() !== 'application/json')
                return reply(403, { ok: false, error: 'forbidden' });
            const chunks = [];
            let size = 0;
            for await (const chunk of req) {
                const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                size += data.length;
                if (size > 4096)
                    return reply(413, { ok: false, error: 'too_large' });
                chunks.push(data);
            }
            let body = null;
            try {
                body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            }
            catch { }
            const client = typeof body?.client === 'string' ? body.client.slice(0, 200) : '';
            const sessionId = body?.sessionId == null ? null : (typeof body.sessionId === 'string' ? body.sessionId.slice(0, 200) : '');
            if (!client || sessionId === '')
                return reply(400, { ok: false, error: 'bad_request' });
            reportView(client, sessionId);
            return reply(200, { ok: true });
        }
        catch {
            return reply(500, { ok: false, error: 'internal' });
        }
    }
    if (viewsFile) {
        // A Host restart invalidates every previous reporter: clear the file once.
        persistViews();
        if (typeof ctx.webServer?.register === 'function') {
            ctx.effect(() => ctx.webServer?.register?.({ kind: 'exact', path: VIEW_PATH, handler: handleView }), 'dsh-cf-notifications: view route');
        }
    }
    ctx.on('session/event', (session, event) => {
        if (!isMain(session) || event.type !== 'turn/end')
            return;
        const kind = endKind(event.data?.reason);
        if (!kind)
            return;
        if (kind === 'failed')
            recentFailure.set(String(session.id), Date.now());
        if (kind === 'completed') {
            const inbox = ctx.agents.get(session.id)?.inbox;
            if ([...(inbox?.nextTurn || []), ...(inbox?.nextStep || [])].some(m => m.source?.kind === 'user'))
                return;
            // Someone is already watching this conversation (Desktop window or phone
            // frame): a completion push would only repeat what is on screen. Other
            // kinds still notify, and other sessions' completions are untouched.
            if (viewedNow(session.id))
                return;
        }
        emit(session, kind, `${session.id}:end:${event.seq}`);
    });
    // DSH relays failures outside a recorded turn on this channel as well.
    // The normal turn/error pair is collapsed into the recorded end notification.
    ctx.on('api-session/error', sessionId => {
        const timer = setTimeout(() => {
            timers.delete(timer);
            if (Date.now() - (recentFailure.get(String(sessionId)) || 0) < 1000)
                return;
            recentFailure.set(String(sessionId), Date.now());
            emit(ctx.sessions.get(sessionId), 'failed', randomUUID());
        }, 100);
        timers.add(timer);
    });
    // Observe, always delegate unchanged, and cancel promptly on resolution/abort.
    // An immediately auto-approved request never becomes a human notification.
    for (const name of ['approval/request', 'user-questions/request']) {
        ctx.on(name, async (request, next) => {
            const session = request.agent?.session;
            const intent = request.questions?.[0]?.intent?.kind;
            const kind = name === 'approval/request' || intent === 'approval' ? 'approval' : intent === 'plan-review' ? null : 'question';
            let timer;
            const stop = () => { if (timer !== undefined) {
                clearTimeout(timer);
                timers.delete(timer);
            } };
            if (kind && isMain(session) && !request.signal?.aborted) {
                const id = randomUUID();
                const pending = setTimeout(() => { timers.delete(pending); emit(session, kind, id); }, 800);
                timer = pending;
                timers.add(pending);
                request.signal?.addEventListener('abort', stop, { once: true });
            }
            try {
                return await next();
            }
            finally {
                stop();
                request.signal?.removeEventListener('abort', stop);
            }
        }, { prepend: true });
    }
    const flush = async () => { await chain; await viewsChain; };
    ctx.effect(() => () => {
        closed = true;
        clearTimeout(viewTimer);
        for (const timer of timers)
            clearTimeout(timer);
        timers.clear();
        return flush();
    }, 'dsh-cf-notifications');
    return { flush };
}
