import { Readable } from 'node:stream';
import { createHttpHandler } from '../src/http.mjs';
import { createAmbient } from '../src/service.mjs';
import { createAmbientDriver } from '../src/driver.mjs';
import { createStore } from '../src/store.mjs';

export const timeStart = Date.parse('2026-12-02T09:00Z');
export function fixture(driver, events = [], peers = { code() {}, chat() {} },
  sources = [{id: 'outlook-main:mail', kind: 'mail', provider: 'outlook', readEnabled: true, allowAutoReply: false}], logger = { warn() {} }, extra = {}) {
  let current = timeStart;
  const store = createStore(':memory:');
  const calls = [];
  const service = createAmbient({
    store, driver, now: () => current, logger, ...extra,
    async connector(path, body) {
      calls.push({ path, body });
      if (path === '/internal/v1/sources') return {sources};
      if (path.startsWith('/internal/v1/events?')) {
        const cursor = Number(path.split('=')[1]);
        const selected = events.filter(event => event.cursor > cursor);
        return {events: selected, cursor: selected.at(-1)?.cursor ?? cursor};
      }
      return {result: 'ok'};
    },
    peers,
  });
  return { service, store, calls, advance(ms) { current += ms; }, async close() { await service.stop(); store.close(); } };
}

// Call the real HTTP handler with a request stream and response sink, including its auth and error mapping.
export function httpCall(service, token = 'fairy-test-token-0123456789abcdef') {
  const handler = createHttpHandler(service, { token, logger: { warn() {} } });
  return async (method, url, body) => {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
    Object.assign(req, { method, url, headers: { authorization: 'Bearer ' + token } });
    const res = { statusCode: 200, setHeader() {}, end(value) { this.body = value; } };
    await handler(req, res);
    return [res.statusCode, JSON.parse(res.body)];
  };
}

// A small in-memory attachment store with the surface of ctx.attachments that Ambient uses, for the service tests.
export function attachmentStore(limits = {}) {
  let serial = 0;
  const files = [];
  const images = [];
  return {
    files, images,
    imageLimits: { maxImageBytes: 50 * 1024 * 1024, maxImagesPerMessage: 20, maxMessageImageBytes: 200 * 1024 * 1024, ...limits },
    async saveFileStream({ name, data }) {
      const chunks = [];
      for await (const chunk of data) chunks.push(Buffer.from(chunk));
      const bytes = Buffer.concat(chunks);
      const ref = { attachmentId: 'sha256:' + String(++serial).padStart(64, '0'), name, bytes: bytes.length };
      files.push({ ref, bytes });
      return ref;
    },
    readFileStream(ref) {
      const found = files.find(item => item.ref === ref);
      return (async function* () { if (!found) throw new Error('No attachment.'); yield found.bytes; })();
    },
    async saveImage({ mediaType, data, name }) {
      const ref = { attachmentId: 'sha256:' + String(++serial).padStart(64, 'x'), mediaType,
        bytes: data.length, width: 1, height: 1, name };
      images.push({ ref, data: Buffer.from(data) });
      return ref;
    },
    isAttachmentError() { return false; },
  };
}

export function chatInputOf(bytes) {
  return async (_revisionId, _signal) => new Response(Buffer.from(bytes), { status: 200,
    headers: { 'content-length': String(Buffer.byteLength(bytes)) } });
}

// Tool tests select a model through the environment instead of the model projection.
export function testModel(t) {
  const saved = [['AMBIENT_MODEL_PROJECTION', process.env.AMBIENT_MODEL_PROJECTION],
    ['AMBIENT_MODEL_PROVIDER', process.env.AMBIENT_MODEL_PROVIDER], ['AMBIENT_MODEL', process.env.AMBIENT_MODEL]];
  delete process.env.AMBIENT_MODEL_PROJECTION;
  process.env.AMBIENT_MODEL_PROVIDER = 'test';
  process.env.AMBIENT_MODEL = 'test-model';
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
}

export function artifactDriver(script, llm = {}, extra = {}) {
  const registered = [];
  let registry;
  let restricted;
  const steered = [];
  const followed = [];
  const agent = {
    id: 'ambient-run-agent',
    session: { seq: 0 },
    model: { current: () => ({ provider: 'test', model: 'test-model' }), select() {} },
    followup() {},
    whenIdle: async () => {},
    cancel() {},
    status: 'running',
    steer(message) { steered.push(message); },
  };
  let work;
  agent.followup = message => { followed.push(message); work = Promise.resolve().then(script); };
  agent.whenIdle = () => work;
  const ctx = {
    llm,
    ...extra,
    agents: {
      async create({ setup }) {
        setup({
          on() {}, systemPrompt: { section() {}, context() {} },
          tools: {
            restrict(filter) { restricted = filter; },
            include(source) {
              registry = source;
              registered.splice(0, registered.length, ...Array.from(source.names(), name => source.get(name)));
            },
            guard() {},
          },
        }, agent);
        return { agent, dispose: async () => {} };
      },
    },
    sessions: {
      async flush() {},
      async listSessions() { return []; },
      async observeSession() {
        return { events: [
          { seq: 1, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Opened.' }] } } },
          { seq: 2, type: 'turn/end', data: { reason: { kind: 'completed' } } },
        ], [Symbol.dispose]() {} };
      },
    },
  };
  const available = (name, caller = agent) => Boolean(registry.get(name, caller));
  return { driver: createAmbientDriver(ctx), registered, available, agent, steered, followed, get restricted() { return restricted; } };
}

export const brief = messages => messages.map(message => [message.role, message.text, message.pending ?? false]);
