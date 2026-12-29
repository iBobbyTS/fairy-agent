// Preload only in a disposable local Chat process: NODE_OPTIONS=--import=/absolute/path/to/model.mjs
import { randomUUID } from 'node:crypto';
import { upload, reuse } from './commands.mjs';

const model = 'deepseek-flash';
const localFetch = globalThis.fetch;
const smoke = process.env.FAIRY_DEV_SMOKE === '1';
const issued = new Set();
const hint = '本地调试模式：这是模拟回复，未调用真实模型。单独发送 /demo 可试用交互组件。';
const demo = [
  '本地调试示例（模拟回复）：每张票 12 元，拖动滑块查看总价。',
  '',
  '```openui-v1',
  'root = Col([quantity, total])',
  '$tickets = 2',
  'quantity = Slider($tickets, 1, 10, 1, "票数")',
  'total = Text("总价：" + @Format($tickets * 12) + " 元")',
  '```',
].join('\n');

function reply(body) {
  // First-turn organization is a separate, tool-free JSON request.
  if (!body.tools?.length) return '{}';
  const last = body.messages.at(-1);
  if (last?.role !== 'user') return hint;
  const blocks = typeof last.content === 'string' ? [{ type: 'text', text: last.content }] : last.content;
  const result = blocks.find(block => block.type === 'tool_result');
  if (result) return result.is_error ? '本地调试：工具执行失败，未重试。' : '本地调试：工具已返回，请检查交付文件。';

  const texts = blocks.filter(block => block.type === 'text').map(block => block.text.trim());
  if (texts.includes('/demo')) return demo;
  if (!smoke || !body.tools.some(tool => tool.name === 'run_container')) return hint;
  const request = texts.find(text => text.startsWith('fairy-smoke:'));
  const match = /^fairy-smoke:(upload|reuse) ([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/.exec(request);
  if (!match || issued.has(request)) return hint;
  const [, action, id] = match;
  // Only the revision ID can vary. Never interpret message text as a command or path.
  if (action === 'upload') {
    const handles = texts.find(text => text.startsWith('Chat attachment handles:\n'));
    if (!handles) return hint;
    let file;
    try { file = JSON.parse(handles.split('\n')[1]); } catch { return hint; }
    if (file?.id !== id || file.name !== 'executor-fixture.bin') return hint;
    issued.add(request);
    return {
      description: '校验上传的测试文件', command: upload,
      inputs: [{ revision_id: id, alias: 'sample.bin' }],
      outputs: [{ name: 'executor-smoke.txt' }],
      timeout_seconds: 300,
    };
  }
  if (!issued.has(`fairy-smoke:upload ${id}`)) return hint;
  issued.add(request);
  return {
    description: '复用已校验的测试文件', command: reuse,
    inputs: [],
    outputs: [{ name: 'executor-reuse.txt' }],
    timeout_seconds: 300,
  };
}

function stream(answer) {
  const tool = typeof answer !== 'string';
  const frames = [
    { type: 'message_start', message: { id: randomUUID(), type: 'message', role: 'assistant', model, content: [],
      usage: { input_tokens: 0, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: tool
      ? { type: 'tool_use', id: `toolu_${randomUUID()}`, name: 'run_container', input: {} }
      : { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: tool
      ? { type: 'input_json_delta', partial_json: JSON.stringify(answer) }
      : { type: 'text_delta', text: answer } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null },
      usage: { output_tokens: 0 } },
    { type: 'message_stop' },
  ];
  return new Response(frames.map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(''),
    { headers: { 'Content-Type': 'text/event-stream' } });
}

globalThis.fetch = async (input, init) => {
  const url = new URL(input.url ?? input);
  if (['http:', 'https:'].includes(url.protocol) && ['localhost', '127.0.0.1'].includes(url.hostname)) {
    return localFetch(input, { ...init, redirect: 'error' });
  }
  if (url.origin === 'https://api.deepseek.com') {
    if (url.pathname === '/models') return Response.json({ object: 'list', data: [
      { id: model, object: 'model', owned_by: 'deepseek', api_capabilities: { anthropic_messages: {} } },
    ] });
    if (url.pathname === '/anthropic/v1/messages') {
      return stream(reply(JSON.parse(init?.body ?? await input.clone().text())));
    }
  }
  throw new Error('External fetch blocked by the local Chat fixture.');
};
