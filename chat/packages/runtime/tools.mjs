import Ajv from 'ajv';

export class ToolArgsError extends Error {
  code = 'INVALID_ARGS';
  constructor(issues) {
    super(`Invalid arguments: ${[issues].flat().join('; ')}`);
  }
}

export class ToolContextUnavailableError extends Error {
  code = 'TOOL_CONTEXT_UNAVAILABLE';
}

export function isJsonSchemaRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Authoring shorthand puts required on each field. Providers and validators both
// consume the same JSON schema, including the objects inside array items.
function schemaOf(field) {
  const { required, ...schema } = field;
  if (schema.type === 'json') delete schema.type;
  if (Array.isArray(required)) schema.required = required;
  if (schema.properties) {
    const entries = Object.entries(schema.properties);
    schema.properties = Object.fromEntries(entries.map(([name, child]) => [name, schemaOf(child)]));
    const keys = entries.filter(([, child]) => child.required === true).map(([name]) => name);
    if (keys.length) schema.required = keys;
  }
  if (schema.items) schema.items = schemaOf(schema.items);
  return schema;
}

const ajv = new Ajv({ strict: false, strictNumbers: true, ownProperties: true });
const validators = new WeakMap();
function validate(schema, value) {
  let check = validators.get(schema);
  if (!check) {
    check = ajv.compile(schema);
    // Per-agent wrappers have finite lifetimes. Keep only a weak cache.
    ajv.removeSchema(schema);
    validators.set(schema, check);
  }
  if (check(value)) return;
  const { keyword, instancePath, params, message } = check.errors[0];
  const detail = keyword === 'type' && params.type === 'string' ? 'must be a string'
    : keyword === 'required' ? `missing required property ${JSON.stringify(params.missingProperty)}`
    : keyword === 'additionalProperties' ? `unexpected property ${JSON.stringify(params.additionalProperty)}` : message;
  throw new ToolArgsError(`${instancePath || 'input'}: ${detail}`);
}

export function defineTool({ parameters = {}, execute, output, ...definition }) {
  const schema = schemaOf({ type: 'object', properties: parameters, additionalProperties: false });
  return {
    ...definition, parameters: schema,
    ...(output && { output: { ...output, schema: schemaOf(output.schema) } }),
    async execute(args, context) {
      // Direct calls from a provider wrapper must also validate before I/O.
      validate(schema, args);
      return execute(args, context);
    },
  };
}

function register(map, tool) {
  if (map.has(tool.name)) throw new Error(`Tool already registered: ${tool.name}`);
  map.set(tool.name, tool);
  return () => { if (map.get(tool.name) === tool) map.delete(tool.name); };
}

export class AgentToolRegistry {
  #tools = new Map();
  #allowed = new WeakMap();

  register(tool) { return register(this.#tools, tool); }
  set(agent, names) { this.#allowed.set(agent, new Set(names)); }
  names() { return this.#tools.keys(); }
  get(name, agent) {
    if (agent === undefined || this.#allowed.get(agent)?.has(name)) return this.#tools.get(name);
  }
}

function parseArguments(input) {
  if (typeof input === 'string') {
    try { input = JSON.parse(input); }
    catch { throw new ToolArgsError('Expected valid JSON.'); }
  }
  if (!isJsonSchemaRecord(input)) throw new ToolArgsError('Expected an object.');
  return input;
}

async function invoke(tool, args, execution) {
  const { signal, name } = execution;
  let timer;
  if (tool.timeoutMs > 0) {
    const deadline = new AbortController();
    timer = setTimeout(() => deadline.abort(new Error(`${name} timed out after ${tool.timeoutMs}ms`)), tool.timeoutMs);
    execution.signal = AbortSignal.any([signal, deadline.signal]);
  }
  const active = execution.signal;
  const cancelled = Promise.withResolvers();
  const abort = () => cancelled.reject(active.reason);
  active.throwIfAborted();
  active.addEventListener('abort', abort, { once: true });
  try {
    // Check the final exposed schema, not just the underlying definition.
    validate(tool.parameters, args);
    const value = await Promise.race([tool.execute(args, execution), cancelled.promise]);
    active.throwIfAborted();
    const { output } = tool;
    if (output?.schema) {
      try { validate(output.schema, value); }
      catch { throw new Error(`Invalid output from ${name}.`); }
    }
    const content = output?.render ? output.render(args, value)
      : [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value ?? null) }];
    const meta = (output?.presentationMeta ?? tool.presentationMeta)?.(args, value);
    return { content, value, isError: false, ...(meta != null && { meta }) };
  } finally {
    clearTimeout(timer);
    active.removeEventListener('abort', abort);
  }
}

class Tools {
  #parent;
  #agent;
  #scopes;
  #local = new Map();
  #registries = new Set();
  #guards = new Set();
  #restrictions = new Set();

  constructor(parent, agent) {
    this.#parent = parent;
    if (agent) this.bind(agent);
  }

  bind(agent) {
    const root = this.#parent ?? this;
    root.#scopes ??= new WeakMap();
    if (this.#agent || root.#scopes.has(agent)) throw new Error('Tool scope already bound.');
    root.#scopes.set(agent, this);
    this.#agent = agent;
  }

  register(tool) { return register(this.#local, tool); }
  include(registry) {
    this.#registries.add(registry);
    return () => this.#registries.delete(registry);
  }
  guard(check) {
    this.#guards.add(check);
    return () => this.#guards.delete(check);
  }
  restrict({ allow }) {
    const names = new Set(allow);
    this.#restrictions.add(names);
    return () => this.#restrictions.delete(names);
  }

  #scope(agent) {
    if (this.#agent && agent !== this.#agent) return;
    // Once agents are bound, an unknown identity cannot bypass all child
    // restrictions by falling back to the host's definition catalog.
    if (this.#scopes && agent !== undefined) return this.#scopes.get(agent);
    return this;
  }

  #visible(agent) {
    const tools = this.#parent ? this.#parent.#visible(agent) : new Map();
    for (const allow of this.#restrictions) {
      for (const name of tools.keys()) if (!allow.has(name)) tools.delete(name);
    }
    for (const registry of this.#registries) {
      for (const name of registry.names()) {
        // A deselected overlay still owns its name. Never fall through to an
        // unrestricted implementation of the same tool in an outer scope.
        const tool = registry.get(name, agent);
        if (tool) tools.set(name, tool);
        else tools.delete(name);
      }
    }
    for (const [name, tool] of this.#local) tools.set(name, tool);
    return tools;
  }

  get(name, agent = this.#agent) { return this.#scope(agent)?.#visible(agent).get(name); }
  getAll(agent = this.#agent) { return [...(this.#scope(agent)?.#visible(agent).values() ?? [])]; }
  schemas(agent) {
    return this.getAll(agent).map(({ name, description, parameters }) => ({
      name, description, parameters: structuredClone(parameters),
    }));
  }

  async execute(call, context = {}) {
    const { agent = this.#agent, signal = new AbortController().signal, callId = call.id } = context;
    const { name } = call;
    const execution = { ...context, agent, signal, name, callId };
    try {
      signal.throwIfAborted();
      const scope = this.#scope(agent);
      for (let current = scope; current; current = current.#parent) {
        for (const guard of current.#guards) {
          const denial = await guard(execution);
          if (denial !== undefined) throw new ToolContextUnavailableError(denial);
        }
      }
      signal.throwIfAborted();
      // Resolve after all asynchronous guards, never from a prior step's schemas.
      const tool = agent && scope?.#visible(agent).get(name);
      if (!tool) throw new ToolContextUnavailableError(`Tool unavailable: ${name}`);
      return await invoke(tool, parseArguments(call.arguments), execution);
    } catch (error) {
      signal.throwIfAborted();
      const text = error instanceof Error ? error.message : String(error);
      return { isError: true, content: [{ type: 'text', text }] };
    }
  }
}

export function createTools(parent, agent) { return new Tools(parent, agent); }
