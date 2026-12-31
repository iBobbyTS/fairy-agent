// Generated from delegations.ts by npm run build:plugin.
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
export const pluginPath = '/api/fairy-internal/delegation';
const idPattern = /^[A-Za-z0-9_-]{1,160}$/;
function answerText(event) {
    const message = event.data?.message;
    if (event.surfaceOp !== 'append' || event.sourceEventSeqs?.length || event.data?.interrupted ||
        message?.role !== 'assistant' || message.source?.kind !== 'model' || !Array.isArray(message.content) ||
        message.content.some(block => block.type === 'tool-call') ||
        event.data?.stream?.some(({ chunk }) => chunk?.type === 'finish' && chunk.reason?.kind !== 'stop'))
        return;
    // Preserve the exact public text, not the provider stream, reasoning or replay state.
    return message.content.map(block => block.type === 'text' && typeof block.text === 'string' ? block.text : '').join('');
}
// Use the same correlation rules for live events and replay after an interrupted receipt write.
function observe(entry, tracking, event) {
    const { type, data } = event;
    if (type === 'turn/start') {
        if (tracking.seen)
            return { ...entry, state: 'failed', detail: 'DSH did not confirm the delegated turn.' };
        tracking.turn = data?.turn;
        tracking.mixed = false;
    }
    if (type === 'user/message' && (!event.surfaceOp || event.surfaceOp === 'append') && !event.sourceEventSeqs?.length) {
        if (data?.id === entry.messageId) {
            tracking.seen = true;
            return { ...entry, state: 'running' };
        }
        // A human can steer or join this turn. Runtime context is not a new user prompt.
        if (!data?.source || data.source.kind === 'user')
            tracking.mixed = true;
    }
    if (!tracking.seen || (tracking.turn !== undefined && data?.turn !== undefined && data.turn !== tracking.turn))
        return;
    if (type === 'step/start')
        tracking.answer = undefined;
    if (type === 'assistant/message' && entry.replyMode === 'resume') {
        tracking.turn ??= data?.turn;
        tracking.answer = answerText(event);
    }
    if (type !== 'turn/end')
        return;
    if (data?.reason?.kind !== 'completed')
        return { ...entry, state: 'failed', detail: 'Open the DSH session for the turn outcome.' };
    if (entry.replyMode !== 'resume')
        return { ...entry, state: 'completed' };
    if (tracking.mixed || !tracking.answer?.trim()) {
        return { ...entry, state: 'failed', detail: 'Open the DSH session: no unambiguous final answer was available.' };
    }
    return { ...entry, state: 'completed', finalAnswer: tracking.answer };
}
async function catalog(ctx, workspaces, archived) {
    const titles = new Map();
    try {
        // DSH list reads cached projections for cold sessions, without starting an agent.
        const rows = await ctx.get?.('sessionController')?.list?.({}, AbortSignal.timeout(5000));
        for (const row of rows?.items ?? []) {
            const title = row.projections?.values.title;
            if (title)
                titles.set(row.sessionId, title);
        }
    }
    catch { /* Registry IDs remain available if the title service is unavailable. */ }
    const hidden = new Set(archived);
    return workspaces.map(({ id, title, sessionIds }) => ({
        id, label: title,
        sessions: sessionIds.filter(key => idPattern.test(key) && !hidden.has(key)).map(key => {
            let label = titles.get(key);
            if (!label) {
                const session = ctx.sessions?.get(key);
                try {
                    if (session)
                        label = ctx.get?.('sessionTitle')?.get?.(session)?.title;
                }
                catch { /* use the ID */ }
            }
            return { id: key, label: label || key };
        }),
    }));
}
function writePrivate(path, value) {
    writeFileSync(path + '.new', JSON.stringify(value), { mode: 0o600, flush: true });
    renameSync(path + '.new', path);
}
function matches(given, expected) {
    if (!given)
        return false;
    const actual = Buffer.from(given), secret = Buffer.from(expected);
    return actual.length === secret.length && timingSafeEqual(actual, secret);
}
function reply(response, status, data) {
    response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    response.end(JSON.stringify(data));
}
async function read(request) {
    let size = 0;
    const chunks = [];
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > 32_768) {
            request.resume();
            throw new Error('too_large');
        }
        chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString());
}
export function installDelegations(ctx, path, key) {
    const sessions = ctx.get?.('sessionController');
    const workspaces = ctx.get?.('workspaceRegistry');
    if (!ctx.webServer?.register || !sessions || !workspaces)
        return false;
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    let entries = {};
    try {
        entries = JSON.parse(readFileSync(path, 'utf8'));
    }
    catch (error) {
        if (error.code !== 'ENOENT')
            throw error;
    }
    const active = new Map();
    const pending = new Set();
    let dirty = false;
    const answers = path + '.answers';
    const answerFile = (id) => join(answers, createHash('sha256').update(id).digest('hex') + '.json');
    function persist(next) {
        // Commit the answer before its receipt. Do not load or rewrite all historical
        // answers for every status change in an unrelated session.
        for (const entry of Object.values(next)) {
            if (entry.finalAnswer === undefined)
                continue;
            mkdirSync(answers, { recursive: true, mode: 0o700 });
            writePrivate(answerFile(entry.requestId), entry.finalAnswer);
            next[entry.requestId] = { ...entry, finalAnswer: undefined };
        }
        writePrivate(path, next);
        dirty = false;
    }
    function save(entry) {
        const next = { ...entries, [entry.requestId]: entry };
        // Admission must be durable before followup. A transient error after admission
        // must not break the DSH turn: retain its result and retry on the next poll.
        if (entry.state === 'accepted')
            persist(next);
        else {
            try {
                persist(next);
            }
            catch {
                dirty = true;
            }
        }
        entries = next;
    }
    async function receipt(response, entry, status = 200) {
        const { requestId, sessionId } = entry;
        try {
            if (entry.state !== 'completed' && entry.state !== 'failed' && active.get(sessionId)?.id !== requestId) {
                // An old in-flight receipt may have missed its final write on shutdown.
                // Recover from the exact committed input, never submit the instruction again.
                const query = ctx.get?.('sessionQuery');
                const tracking = { id: requestId };
                let recovered = entry;
                if (query) {
                    const { events } = await query.readSession(sessionId).catch(error => {
                        if (error?.code === 'SESSION_QUERY_SESSION_NOT_FOUND')
                            return { events: [] };
                        throw error;
                    });
                    for (const event of events) {
                        recovered = observe(recovered, tracking, event) ?? recovered;
                        if (recovered.state === 'completed' || recovered.state === 'failed')
                            break;
                    }
                }
                if (recovered.state !== 'completed' && recovered.state !== 'failed') {
                    if (ctx.agents?.get(sessionId)?.status === 'running')
                        return reply(response, 503, { error: 'dispatch_pending' });
                    recovered = { ...entry, state: 'failed', detail: 'DSH stopped during execution. Inspect the original session before retrying.' };
                }
                if (entries[requestId] === entry)
                    save(recovered);
            }
            if (dirty)
                persist(entries);
            const { state, detail, replyMode } = entries[requestId];
            const answer = state === 'completed' && replyMode === 'resume'
                ? { replyMode, finalAnswer: JSON.parse(readFileSync(answerFile(requestId), 'utf8')) } : undefined;
            return reply(response, status, { requestId, state, sessionId, detail, ...answer });
        }
        catch {
            return reply(response, 503, { error: 'receipt_unavailable' });
        }
    }
    ctx.on('session/event', (session, event) => {
        const tracking = active.get(session.id);
        if (!tracking)
            return;
        const next = observe(entries[tracking.id], tracking, event);
        if (!next)
            return;
        save(next);
        if (next.state === 'completed' || next.state === 'failed')
            active.delete(session.id);
    });
    for (const name of ['approval/request', 'user-questions/request'])
        ctx.on(name, async (request, next) => {
            const id = request.agent?.session?.id;
            const tracking = id && active.get(id);
            if (!tracking || !tracking.seen)
                return next();
            tracking.waiting = (tracking.waiting ?? 0) + 1;
            if (tracking.waiting === 1)
                save({ ...entries[tracking.id], state: 'waiting_input' });
            try {
                return await next();
            }
            finally {
                tracking.waiting--;
                if (tracking.waiting === 0 && entries[tracking.id].state === 'waiting_input') {
                    save({ ...entries[tracking.id], state: 'running' });
                }
            }
        }, { prepend: true });
    const register = ctx.webServer.register.bind(ctx.webServer);
    ctx.effect(() => register({ kind: 'exact', path: pluginPath, async handler(request, response) {
            const secret = request.headers['x-fairy-local-dispatch'];
            if (!matches(typeof secret === 'string' ? secret : undefined, key))
                return reply(response, 403, { error: 'forbidden' });
            const query = new URL(request.url ?? '/', 'http://localhost').searchParams;
            if (request.method === 'GET') {
                const requestId = query.get('requestId');
                if (!requestId)
                    return reply(response, 200, { workspaces: await catalog(ctx, workspaces.list(), workspaces.archivedSessionIds) });
                if (!idPattern.test(requestId) || !Object.hasOwn(entries, requestId))
                    return reply(response, 404, { error: 'not_found' });
                return receipt(response, entries[requestId]);
            }
            if (request.method !== 'POST' || request.headers['content-type']?.split(';')[0] !== 'application/json') {
                return reply(response, 405, { error: 'method_not_allowed' });
            }
            let body;
            try {
                body = await read(request);
            }
            catch {
                return reply(response, 400, { error: 'bad_request' });
            }
            const { requestId, source, target, instruction, replyMode = 'none' } = body ?? {};
            const workspaceId = target?.workspaceId;
            const originId = source?.module === 'chat' ? source.threadId : source?.module === 'ambient' ? source.assistantId : undefined;
            if (typeof requestId !== 'string' || !idPattern.test(requestId) || typeof originId !== 'string' || !idPattern.test(originId) ||
                (replyMode !== 'none' && replyMode !== 'status' && !(replyMode === 'resume' && source.module === 'ambient')) ||
                target?.module !== 'code' || Object.hasOwn(target, 'workspace') || typeof workspaceId !== 'string' || !idPattern.test(workspaceId) ||
                (target.sessionId !== undefined && (typeof target.sessionId !== 'string' || !idPattern.test(target.sessionId))) ||
                typeof instruction !== 'string' || !instruction.trim() || instruction.length > 12000)
                return reply(response, 400, { error: 'bad_request' });
            const fingerprint = createHash('sha256').update(JSON.stringify([source.module, originId, source.branchId, source.runId,
                workspaceId, target.sessionId, instruction,
                ...(replyMode === 'none' ? [] : [replyMode, target.deviceId])])).digest('hex');
            if (Object.hasOwn(entries, requestId)) {
                return entries[requestId].fingerprint === fingerprint ? receipt(response, entries[requestId])
                    : reply(response, 409, { error: 'request_id_conflict' });
            }
            if (pending.has(requestId))
                return reply(response, 503, { error: 'dispatch_pending' });
            const workspace = workspaces.get(workspaceId);
            if (!workspace || (target.sessionId && (!workspace.sessionIds.includes(target.sessionId) || workspaces.archivedSessionIds.includes(target.sessionId)))) {
                return reply(response, 404, { error: 'target_not_found' });
            }
            pending.add(requestId);
            try {
                const hash = createHash('sha256').update('fairy-code:' + requestId).digest('hex');
                const requestedSession = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
                const sessionId = target.sessionId ?? (await sessions.create({ workspaceId, sessionId: requestedSession })).sessionId;
                const result = await sessions.resolveAgent(sessionId);
                const agent = 'error' in result ? undefined : 'agent' in result ? result.agent : result;
                if (!agent || agent.status === 'running' || active.has(sessionId))
                    return reply(response, 503, { error: 'session_unavailable' });
                if (!workspaces.get(workspaceId)?.sessionIds.includes(sessionId) || workspaces.archivedSessionIds.includes(sessionId))
                    return reply(response, 404, { error: 'target_not_found' });
                const messageId = randomUUID();
                const entry = { requestId, fingerprint, messageId, sessionId, replyMode, state: 'accepted' };
                save(entry);
                active.set(sessionId, { id: requestId, seen: false });
                try {
                    agent.followup({ id: messageId, role: 'user', source: { kind: 'agent-message', form: 'relay', senderSessionId: originId },
                        content: [{ type: 'text', text: `Fairy ${source.module} delegated this task (${requestId}).\n\n${instruction}` }] });
                }
                catch {
                    active.delete(sessionId);
                    save({ ...entry, state: 'failed', detail: 'DSH could not start the task.' });
                }
                const finishWithoutEvent = () => {
                    if (active.get(sessionId)?.id !== requestId)
                        return;
                    save({ ...entries[requestId], state: 'failed', detail: 'DSH became idle before confirming the task outcome.' });
                    active.delete(sessionId);
                };
                void agent.whenIdle?.().then(finishWithoutEvent, finishWithoutEvent).catch(() => { });
                return receipt(response, entries[requestId], 202);
            }
            catch {
                return reply(response, 503, { error: 'session_unavailable' });
            }
            finally {
                pending.delete(requestId);
            }
        } }), 'fairy: private delegation route');
    return true;
}
