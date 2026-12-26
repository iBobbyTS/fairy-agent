import assert from 'node:assert/strict';

export const name = 'agent-chat-smoke-observer';
export const inject = ['llm', 'attachments'];

const markers = ['PARENT_K67R', 'OLD_Z46X', 'SUFFIX_J62S', 'EDIT_Q54V',
  'MEMORY_QUERY_B17V'];
const retrieved = 'MEMORY_FACT_W62L';
const allowedTools = new Set([
  'convert_time', 'calculate', 'preview_ui', 'openui_reference',
  'ask_user_question', 'read', 'run_python', 'search_memory', 'search_chat_history', 'update_memory', 'web_search', 'web_fetch', 'list_project_sources',
  'list_scheduled_tasks', 'view_scheduled_task', 'propose_scheduled_task', 'edit_scheduled_task', 'delete_scheduled_task',
  'search_chats', 'read_chat_excerpt', 'search_project', 'read_document', 'git_inspect', 'github_research', 'http_request',
  'chat_list_project', 'artifact_search', 'artifact_read', 'artifact_edit', 'create_scheduled_task', 'run_container',
]);

export function apply(ctx) {
  // A fork may add workspace-specific guidance. The invariant is one prefix, without evidence.
  void (async () => {
    const bytes = Buffer.from('isolated attachment sample');
    const ref = await ctx.attachments.saveFile({ data: bytes, name: 'sample.txt' });
    const stored = [];
    for await (const chunk of ctx.attachments.readFileStream(ref)) stored.push(chunk);
    if (!Buffer.concat(stored).equals(bytes)) throw Error();
    console.log('PROBE attachment round trip passed');
  })().catch(() => console.error('PROBE attachment round trip failed'));

  ctx.on('llm/stream', (options, next) => {
    if (options.tools?.some(tool => !allowedTools.has(tool.name))) {
      throw new Error('The Chat profile exposed a tool outside its allowlist');
    }
    const plain = message => message.content.filter(block => block.type === 'text').map(block => block.text).join('');
    if (!options.tools?.length) return next();
    const system = options.messages.filter(message => message.role === 'system');
    assert.equal(system.length, 1);
    assert.equal(options.messages[0], system[0]);
    const prefix = plain(system[0]);
    assert.equal(prefix.split('## Optional interactive content').length, 2);
    assert.match(prefix, /Code global, Ambient global, Chat global/);
    assert.ok(!prefix.includes(retrieved), 'Memory must stay out of the system prefix');
    const user = options.messages.filter(message => message.role === 'user' && message.source?.kind === 'user');
    const latestContext = options.messages.findLast(message => message.source?.kind === 'runtime-context');
    const prompt = user.at(-1);
    const marker = markers.find(marker => prompt && plain(prompt).includes(marker));
    if (marker) {
      if (marker === 'MEMORY_QUERY_B17V') assert.ok(latestContext && plain(latestContext).includes(retrieved));
      console.log('PROBE request ' + JSON.stringify({
        marker, userMarkers: user.flatMap(message => markers.filter(marker => plain(message).includes(marker))),
        contextHasMemory: Boolean(latestContext && plain(latestContext).includes(retrieved)),
        userHasMemory: user.some(message => plain(message).includes(retrieved)),
        route: [options.provider, options.model],
        tools: options.tools?.map(tool => tool.name),
      }));
    }
    return next();
  });
}
