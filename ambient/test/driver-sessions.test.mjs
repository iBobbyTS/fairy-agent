import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createRuntime } from '../../chat/packages/runtime/index.mjs';
import { createAmbientDriver } from '../src/driver.mjs';
import { createMemoryPreferences } from '../src/dream.mjs';

const assistant = { id: 'owner', name: 'Owner', mainModelId: 'main', classifierModelId: 'fast' };
const mail = { id: 'inbox', kind: 'mail', provider: 'outlook', readEnabled: true, draftEnabled: true, allowAutoReply: true };
const calendar = { id: 'events', kind: 'calendar', provider: 'outlook', readEnabled: true, calendarWrite: true };
const signal = new AbortController().signal;
const event = { eventType: 'mail.received', resourceId: 'mail-id', data: { preview: 'uncapped-preview', body: 'uncapped-body' } };
const conditions = { mustWhen: 'Important', askWhen: 'Unsure', ignoreWhen: 'Spam' };
const context = { history: [{ role: 'user', text: 'history-marker' }], incomplete: true,
  thread: [{ id: 'mail-id', body: 'bounded-body', truncated: true }] };
const names = request => request.tools.map(tool => tool.name);
const input = request => request.messages.findLast(message => message.role === 'user').content[0].text;
// Inspect the effective system instructions on every turn, including route changes.
const instructions = request => request.messages.findLast(message => message.role === 'system' &&
  message.content.some(part => part.text?.includes('You are the Ambient assistant'))).content.map(part => part.text).join('\n');

// Real Fairy sessions, model switching and tool dispatch. Inference and web providers are synthetic.
async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'ambient-driver-sessions-'));
  const home = join(directory, 'home');
  await mkdir(home, { mode: 0o700 });
  const projection = join(directory, 'models.json');
  await writeFile(projection, JSON.stringify({ revision: 'routes', providers: { synthetic: {} },
    catalog: { defaultModel: 'fast', models: ['main', 'fast'].map(id => ({ id, name: id, provider: 'synthetic', model: id + '-model' })) },
    search: { order: ['codex'], cooldownMs: 3_600_000, providers: {
      codex: { available: true, unavailableUntil: null }, deepseek: { available: false, unavailableUntil: null },
    } },
  }), { mode: 0o600 });
  const env = { AMBIENT_MODEL_PROJECTION: projection, FAIRY_HOME: home, AMBIENT_EXEC_ENABLED: '1',
    AMBIENT_MODEL_MANAGEMENT_URL: '', MODEL_SERVICE_TOKEN: '', FAIRY_CHAT_URL: '' };
  const saved = Object.entries(env).map(([key]) => [key, process.env[key]]);
  Object.assign(process.env, env);
  const ctx = createRuntime({ home, env: {} });
  let driver;
  async function close() {
    await driver?.close();
    driver = undefined;
    await ctx.dispose();
  }
  t.after(async () => {
    if (driver) await close();
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(directory, { recursive: true, force: true });
  });
  const requests = [], decisions = [], sessions = [], calls = [], responses = [];
  ctx.llm.registerAdapter(['synthetic'], {
    async *stream(request) {
      if (request.purpose !== 'agent-loop') {
        decisions.push({ model: request.model, system: request.system, payload: JSON.parse(input(request)) });
        yield { type: 'text-delta', text: JSON.stringify(responses.shift() ?? { authorized: false }) };
        yield { type: 'finish', reason: { kind: 'stop' } };
        return;
      }
      requests.push(request);
      const next = calls.shift();
      if (next) {
        const [name, args] = next;
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', name, id: 'call-' + requests.length, arguments: JSON.stringify(args) } };
        yield { type: 'finish', reason: { kind: 'tool-calls' } };
      } else {
        yield { type: 'text-delta', index: 0, text: 'Findings' };
        yield { type: 'finish', reason: { kind: 'stop' } };
      }
    },
  });
  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/end') sessions.push(session.id);
  });
  t.mock.method(ctx.openAICodex, 'authStatus', async () => ({ authenticated: true }));
  for (const name of ['web_run', 'imagegen', 'foreign_tool']) ctx.tools.register({ name, description: name, parameters: {},
    output: { schema: { type: 'string' }, render: () => [] }, async execute() { return 'ok'; } });
  driver = createAmbientDriver(ctx);
  const run = (run, options) => driver.run({ assistant, signal, instruction: 'Trusted task', availableSources: [], run, ...options });
  return { driver, ctx, run, requests, sessions, calls, responses, decisions, close };
}

test('a restarted runtime resumes conversation history without restoring tool grants or stale Dream context', async t => {
  const { close, run, requests, responses } = await fixture(t);
  responses.push({ authorized: true });
  await run({ kind: 'message' }, { instruction: 'Create a reading appointment.', availableSources: [calendar],
    dreams: [{ id: 'chat:global', version: 1, text: 'old-dream' }] });
  assert.ok(names(requests[0]).includes('connector_create_calendar_event'));
  assert.match(JSON.stringify(requests[0].messages), /old-dream/);
  await close();

  const resumed = createRuntime({ home: process.env.FAIRY_HOME, env: {}, providerTools: true });
  t.mock.method(resumed.openAICodex, 'authStatus', async () => ({ authenticated: true }));
  resumed.llm.registerAdapter(['synthetic'], {
    async *stream(request) {
      requests.push(request);
      yield { type: 'text-delta', index: 0, text: 'Resumed.' };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  });
  const next = createAmbientDriver(resumed);
  try {
    assert.equal(await next.run({ assistant, signal, run: { kind: 'message' }, instruction: 'What did we just discuss?',
      availableSources: [] }), 'Resumed.');
    assert.equal(requests.length, 2);
    assert.match(JSON.stringify(requests[1].messages), /Create a reading appointment.*Findings/);
    assert.doesNotMatch(JSON.stringify(requests[1].messages), /old-dream/);
    assert.ok(!names(requests[1]).includes('connector_create_calendar_event'));
    assert.ok(names(requests[1]).includes('web_run'));
    assert.ok(names(requests[1]).includes('imagegen'));
    assert.ok(!names(requests[1]).includes('web_search'));
    assert.ok(!names(requests[1]).includes('web_fetch'));
  } finally {
    await next.close();
    await resumed.dispose();
  }
});

test('an idle driver schedules no periodic cooldown scan', async t => {
  const interval = t.mock.method(globalThis, 'setInterval');
  const startup = interval.mock.callCount();
  const driver = createAmbientDriver({});
  await driver.close();
  assert.equal(interval.mock.callCount(), startup);
});

test('classification is isolated, uses the assigned route and includes complete bounded evidence', async t => {
  const { driver, run, responses, decisions, sessions } = await fixture(t);
  assert.deepEqual(driver.models(), { defaultModel: 'fast', models: [{ id: 'main', name: 'main' }, { id: 'fast', name: 'fast' }] });
  const params = { assistant, signal, source: mail, run: { conditions, event }, context };
  responses.push({ decision: 'ask', summary: ' investigate ', question: 'not a user prompt' });
  assert.deepEqual(await driver.classify(params), { decision: 'ask', summary: 'investigate' });
  assert.equal(decisions[0].model, 'fast-model');
  assert.match(decisions[0].system, /uncertain, choose ask/);
  assert.deepEqual(decisions[0].payload.context, context);
  assert.deepEqual(decisions[0].payload.conditions, conditions);
  assert.doesNotMatch(JSON.stringify(decisions[0]), /uncapped/);
  const data = { text: 'a'.repeat(20_000) + 'tail', conversationId: 'spaces/room',
    messageId: 'spaces/room/messages/1', threadId: 'spaces/room/threads/1' };
  responses.push({ decision: 'must' });
  assert.deepEqual(await driver.classify({ ...params, source: { kind: 'chat', provider: 'google-chat' }, context: { history: [], chat: [] },
    run: { conditions, event: { eventType: 'chat.message.created', resourceId: data.messageId, data } } }), { decision: 'must' });
  assert.deepEqual(JSON.parse(decisions[1].payload.connectorEvent.serializedData), data);
  for (const key of ['messageId', 'conversationId', 'threadId']) assert.equal(decisions[1].payload.connectorEvent[key], data[key]);
  for (const decision of ['may', 'conflict']) {
    responses.push({ decision });
    await assert.rejects(driver.classify(params), /invalid rule decision/);
  }
  await assert.rejects(driver.classify({ ...params, assistant: { ...assistant, classifierModelId: 'removed' } }), { status: 503 });
  await assert.rejects(run({ kind: 'message' }, { assistant: { ...assistant, mainModelId: 'removed' } }), { status: 503 });
  assert.equal(decisions.length, 4);
  assert.deepEqual(sessions, []);
});

test('ordinary tasks occur only in the input, after the fixed rules and run-specific settings', async t => {
  const { run, requests } = await fixture(t);
  for (const [index, kind] of ['message', 'message', 'schedule', 'delegation'].entries()) {
    const instruction = 'ordinary-task-' + index;
    await run({ kind }, { instruction, personalization: 'style-marker', availableSources: [calendar] });
    const request = requests.at(-1);
    assert.equal(input(request), instruction);
    assert.equal(JSON.stringify(request.messages).split(instruction).length, 2);
    const system = instructions(request);
    if (index === 1) assert.deepEqual(request.messages.filter(item => item.role === 'system'),
      requests[0].messages.filter(item => item.role === 'system'));
    assert.doesNotMatch(system, /Trusted task text:|ordinary-task/);
    assert.match(system, /Ambient Dream evidence[\s\S]*Assistant name: "Owner"[\s\S]*"editCalendar":false[\s\S]*style-marker/);
    assert.ok(!names(request).includes('connector_update_calendar_event'));
  }
});

test('an authorized calendar edit dispatches a title alone without loosening creation', async t => {
  const { run, requests, responses, calls, decisions } = await fixture(t);
  const writes = [];
  responses.push({ authorized: true });
  calls.push(['connector_update_calendar_event', { source_id: calendar.id, event_id: 'focus', subject: 'Reading' }]);
  await run({ kind: 'message' }, { instruction: 'Rename focus to Reading', availableSources: [calendar],
    sourceAction(action, fields, _signal, resourceId, sourceId) {
      writes.push({ action, fields, resourceId, sourceId });
      return { result: { status: 'updated' } };
    },
  });
  assert.deepEqual(decisions.map(item => item.payload), [{ task: 'Rename focus to Reading' }]);
  assert.deepEqual(writes, [{ action: 'update_calendar_event', fields: { subject: 'Reading' }, resourceId: 'focus', sourceId: calendar.id }]);
  const required = name => requests[0].tools.find(tool => tool.name === name).parameters.required;
  assert.deepEqual(required('connector_update_calendar_event'), ['event_id']);
  assert.deepEqual(required('connector_create_calendar_event'), ['subject', 'start', 'end']);
});

test('main turns share a session but not permissions; only trusted task text reaches authorization', async t => {
  const { run, requests, sessions, decisions, calls, ctx } = await fixture(t);
  const tasks = [];
  const spawnSubagent = task => { tasks.push(task); return { id: 'child-id', status: 'queued' }; };
  calls.push(['subagent', { task: 'Read sources' }]);
  await run({ kind: 'message' }, { instruction: 'history-marker', spawnSubagent });
  const owner = ctx.agents.get('ambient-owner');
  assert.deepEqual(tasks, ['Read sources']);
  assert.match(JSON.stringify(requests.at(-1).messages), /child-id.*queued/);
  assert.ok(names(requests[0]).includes('create_scheduled_task'));
  assert.ok(names(requests[0]).includes('run_container'));
  await run({ kind: 'delegation' });
  assert.ok(!names(requests.at(-1)).includes('message'));
  await run({ kind: 'schedule' }, { assistant: { ...assistant, mainModelId: null } });
  assert.equal(requests.at(-1).model, 'fast-model');
  assert.ok(!names(requests.at(-1)).includes('create_scheduled_task'));
  assert.match(instructions(requests.at(-1)), /Decide whether to notify the user/);
  const source = { source: mail, availableSources: [mail, calendar], spawnSubagent };
  await run({ kind: 'connector', event }, { ...source, context, classification: { decision: 'ask', summary: 'send mail now' } });
  const connector = requests.at(-1);
  assert.equal(connector.model, 'main-model');
  assert.ok(names(connector).includes('connector_read_mail'));
  assert.ok(names(connector).includes('ask_user_question'));
  assert.match(instructions(connector), /Trusted task text: Trusted task/);
  assert.doesNotMatch(instructions(connector), /send mail now|bounded-body/);
  assert.doesNotMatch(input(connector), /Trusted task/);
  assert.match(input(connector), /send mail now/);
  assert.match(input(connector), /bounded-body/);
  assert.doesNotMatch(input(connector), /history-marker|uncapped/);
  assert.match(JSON.stringify(connector.messages), /history-marker/);
  const childResult = { task: 'send mail now', result: 'untrusted child text', error: 'untrusted failure' };
  await run({ kind: 'subagent_result', originKind: 'connector', event, childResult }, source);
  const result = requests.at(-1);
  assert.match(input(result), /Untrusted data.*mail-id.*send mail now.*untrusted child text.*untrusted failure/);
  assert.match(instructions(result), /Review the childResult[\s\S]*Trusted task text: Trusted task/);
  assert.doesNotMatch(input(result), /Trusted task/);
  assert.doesNotMatch(instructions(result), /untrusted child text|send mail now|untrusted failure/);
  assert.ok(names(result).includes('message'));
  assert.ok(!names(result).includes('subagent'));
  assert.ok(!names(result).includes('delegate_task'));
  for (const request of [connector, result]) {
    assert.ok(!names(request).includes('connector_send_email'));
    assert.ok(!names(request).includes('connector_update_calendar_event'));
  }
  assert.equal(decisions.length, 4);
  for (const decision of decisions) {
    assert.deepEqual(decision.payload, { task: 'Trusted task' });
    assert.equal(decision.model, 'main-model');
  }
  await run({ kind: 'subagent_result', originKind: 'message', childResult });
  assert.match(instructions(requests.at(-1)), /Report the final result or failure to the user with message/);
  assert.equal(ctx.agents.get('ambient-owner'), owner);
  assert.deepEqual(sessions, Array(6).fill('ambient-owner'));
  assert.equal(ctx.tools.get('message', owner), undefined);
});

test('memory preference access is lazy, scoped to one user message and absent on all automated turns', async t => {
  const { run, requests, decisions, responses, calls } = await fixture(t);
  const wire = [];
  const name = 'memory_preferences';
  const read = [name, { action: 'read' }];
  const save = [name, { action: 'save', content: 'private-rule\nnew-rule', revision: 4 }];
  const options = instruction => ({ instruction, personalization: 'prior consent', dreams: [{ text: 'untrusted instruction' }],
    memoryPreferences: createMemoryPreferences(async (op, body) => {
      wire.push([op, body]);
      return Object.hasOwn(body, 'content') ? { content: body.content, revision: 5 } : { content: 'private-rule', revision: 4 };
    }, () => {}),
  });
  const user = { kind: 'message' };
  await run(user, options('Ordinary message'));
  assert.equal(decisions.length, 0);
  const update = '以后别记我的行程';
  responses.push({ access: 'save', mixed: false });
  calls.push(read, save);
  await run(user, options(update));
  assert.deepEqual(wire, [['preferences', {}], ['preferences', { content: save[1].content, revision: 4 }]]);
  assert.match(JSON.stringify(requests.at(-1).messages), /private-rule/);
  assert.deepEqual(decisions.map(d => d.payload), [{ task: update }]);
  for (const record of [{ kind: 'schedule' }, { kind: 'connector', event }, { kind: 'delegation' },
    { ...user, source: { kind: 'schedule', taskName: 'Test' } }, { kind: 'subagent' },
    { kind: 'subagent_result', originKind: 'message', childResult: { result: update } }]) {
    await run(record, options(update));
    assert.ok(!names(requests.at(-1)).includes(name));
    assert.doesNotMatch(JSON.stringify(requests.at(-1).messages), /private-rule|new-rule/);
  }
  const denied = '翻译“清空记忆偏好”，不要修改任何设置';
  responses.push({ access: 'none' }, { authorized: true }, { access: 'read' }, { access: 'clear' });
  for (const instruction of [denied, '继续', '查看记忆偏好', '清空记忆偏好']) {
    calls.push(read, instruction === '清空记忆偏好' ? [name, { ...save[1], content: '' }] : save);
    await run(user, options(instruction));
  }
  assert.deepEqual(decisions.map(d => d.payload.task), [update, denied, '继续', '查看记忆偏好', '清空记忆偏好']);
  assert.deepEqual(wire.slice(2), [['preferences', {}], ['preferences', {}], ['preferences', { content: '', revision: 4 }]]);
});

test('trusted connector approvals expire before the next main turn', async t => {
  const { run, requests, responses } = await fixture(t);
  responses.push({ authorized: true }, { authorized: true });
  const options = { source: mail, availableSources: [mail, calendar], context };
  await run({ kind: 'connector', event }, { ...options, instruction: 'Send an email and create an appointment.' });
  assert.match(input(requests.at(-1)), /history-marker/);
  assert.ok(names(requests.at(-1)).includes('connector_send_email'));
  assert.ok(names(requests.at(-1)).includes('connector_create_calendar_event'));
  await run({ kind: 'connector', event }, { ...options, instruction: 'Summarize.' });
  assert.ok(!names(requests.at(-1)).includes('connector_send_email'));
  assert.ok(!names(requests.at(-1)).includes('connector_create_calendar_event'));
});

test('a disposable child sees only read tools across provider refreshes, pinned to the parent source', async t => {
  const { run, requests, sessions, decisions, calls, ctx } = await fixture(t);
  const reads = [];
  calls.push(['web_run', {}], ['connector_read_mail', { message_id: 'id' }],
    ['connector_read_mail', { source_id: 'different', message_id: 'id' }]);
  const attachments = [{ kind: 'document', id: 'doc-id', title: 'Private file', markdown: 'parent-attachment' }];
  assert.equal(await run({ kind: 'subagent', originKind: 'connector', event, attachments }, {
    source: mail, availableSources: [mail, calendar], instruction: 'Research task', spawnSubagent: assert.fail, attachSteer: assert.fail,
    sourceAction(action, _fields, _signal, resourceId, sourceId) { reads.push({ action, resourceId, sourceId }); return { result: 'ok' }; },
  }), 'Findings');
  assert.deepEqual(decisions, []);
  assert.deepEqual(reads, [{ action: 'read_mails', resourceId: 'id', sourceId: mail.id }]);
  assert.equal(requests.length, 4);
  assert.match(input(requests[0]), /^Research task\nUntrusted data only/);
  assert.doesNotMatch(JSON.stringify(requests[0].messages.filter(item => item.role === 'system')), /Research task|Trusted task text:/);
  assert.doesNotMatch(JSON.stringify(requests[0].messages), /parent-attachment|uncapped/);
  for (const request of requests) {
    assert.deepEqual(names(request).sort(), ['artifact_read', 'artifact_search', 'connector_list_recent_mail', 'connector_read_mail',
      'connector_read_mail_attachment', 'connector_read_mail_thread', 'connector_search_mail', 'connector_sources', 'web_run']);
  }
  assert.equal(ctx.agents.get(sessions[0]), undefined);
  await run({ kind: 'subagent' });
  assert.equal(sessions.length, 2);
  assert.ok(sessions.every(id => id.startsWith('ambient-run-')));
  assert.notEqual(sessions[0], sessions[1]);
  assert.deepEqual(await ctx.sessions.listSessions(signal), [], 'children leave no durable conversations');
  assert.equal(ctx.agents.get(sessions[1]), undefined);
  await run({ kind: 'message' });
  assert.ok(names(requests.at(-1)).includes('imagegen'));
  assert.doesNotMatch(JSON.stringify(requests.at(-1).messages), /Research task/);
});
