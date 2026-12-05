// All SDK imports happen here, after the host has selected a pinned package
// and constructed a credential-free worker environment. No CLI, subprocess,
// filesystem tools, provider keys, MCP or project resource discovery.
import { readFile } from 'node:fs/promises';
import { findPackageJSON, syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { workerData, parentPort } from 'node:worker_threads';

const provider = 'theia-host';
const api = 'theia-host-decisions';
const modelId = 'host-transport';
const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const errorText = error => error instanceof Error ? error.message : String(error);

async function loadAI(entry) {
  const spec = '@earendil-works/pi-ai';
  const base = pathToFileURL(entry), manifest = findPackageJSON(spec, base);
  // ESM package lookup from the admitted SDK, never CJS global paths/NODE_PATH.
  // The fork aliases this dependency; stock pins the published upstream name.
  const [sdk, ai] = await Promise.all([findPackageJSON(base), manifest].map(async p => JSON.parse(await readFile(p, 'utf8'))));
  const installed = ai.name === spec ? ai.version : `npm:${ai.name}@${ai.version}`;
  if (sdk.dependencies?.[spec] !== installed || ai.exports?.['.']?.import !== './dist/index.js') {
    throw new Error('Unexpected pi-ai dependency of the pinned SDK');
  }
  return import(new URL(ai.exports['.'].import, pathToFileURL(manifest)).href);
}

function isolatedResources(sdk) {
  const extensions = { extensions: [], errors: [], runtime: sdk.createExtensionRuntime() };
  return {
    getExtensions: () => extensions, getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }), getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }), getSystemPrompt: () => 'Use only the tools supplied by Theia.',
    getSystemPromptSource: () => undefined, getAppendSystemPrompt: () => [], getAppendSystemPromptSources: () => [],
    extendResources() {}, async reload() {},
  };
}

const receipts = messages => messages.filter(m => m.role === 'toolResult').map(m => ({
  id: m.toolCallId, name: m.toolName, ok: !m.isError,
}));

function publish(stream, model, decision, id) {
  // Adapt exactly one host decision to pi-ai's standard provider protocol.
  // Usage is intentionally zero: only the caller's transport meters tokens.
  const message = { role: 'assistant', api: model.api, provider: model.provider, model: model.id,
    timestamp: Date.now(), usage: { ...zero, totalTokens: 0, cost: { ...zero, total: 0 } }, content: [], stopReason: 'pending' };
  stream.push({ type: 'start', partial: { ...message } });
  const block = decision.type === 'tool' ? { type: 'toolCall', id, name: decision.name, arguments: decision.args }
    : { type: 'text', text: decision.text };
  message.content = [block];
  if (block.type === 'toolCall') {
    stream.push({ type: 'toolcall_start', contentIndex: 0, partial: message });
    stream.push({ type: 'toolcall_end', contentIndex: 0, toolCall: block, partial: message });
    message.stopReason = 'toolUse';
  } else {
    stream.push({ type: 'text_start', contentIndex: 0, partial: message });
    stream.push({ type: 'text_delta', contentIndex: 0, delta: block.text, partial: message });
    stream.push({ type: 'text_end', contentIndex: 0, content: block.text, partial: message });
    message.stopReason = 'stop';
  }
  stream.push({ type: 'done', reason: message.stopReason, message }); stream.end();
}

async function senpiSessionOptions({ sdk, root, settings, model, bridge }) {
  const authStorage = sdk.AuthStorage.inMemory();
  const modelRuntime = await sdk.ModelRuntime.create({ agentDir: root, modelsPath: null, credentials: authStorage,
    settingsManager: settings, allowModelNetwork: false, refreshOnCreate: false });
  await modelRuntime.registerProvider(provider, { api, baseUrl: model.baseUrl,
    // Fork admission requires a nonempty string; no external credential.
    apiKey: 'theia-local-callback', streamSimple: bridge, models: [model],
  }, { refresh: false });
  return { modelRuntime, authStorage, modelRegistry: new sdk.ModelRegistry(modelRuntime, authStorage),
    model: modelRuntime.getModel(provider, modelId), sessionManager: sdk.SessionManager.inMemory(root),
    favoriteModels: [], toolRuntime: 'in-process', autoTitleSessions: false, sessionEnv: {}, executionPipelineWitness() {} };
}

async function run({ root, entry, runtime, instruction, definitions }) {
  // On Node 24, os.homedir() can return the login account's real home in a
  // worker even when its private process.env.HOME is replaced. Pin both the
  // CJS and named ESM views before importing any third-party SDK code.
  os.homedir = () => root;
  os.userInfo = options => {
    const field = text => options?.encoding === 'buffer' ? Buffer.from(text) : text;
    return { username: field('theia'), homedir: field(root), shell: null, uid: -1, gid: -1 };
  };
  process.cwd = () => root;
  syncBuiltinESMExports();
  globalThis.fetch = async () => { throw new Error('SDK network access is disabled; use Theia transport'); };
  const [sdk, ai] = await Promise.all([import(pathToFileURL(entry).href), loadAI(entry)]);
  const settings = sdk.SettingsManager.inMemory({ cacheWarming: 'off', compaction: { enabled: false }, retry: { enabled: false, maxRetries: 0 } });
  const waiting = new Map();
  let requestId = 0, callSeq = 0, terminal = false, closedLocally = false;
  parentPort.on('message', ({ id, value }) => { const done = waiting.get(id); if (done) { waiting.delete(id); done(value); } });
  function ask(type, fields) {
    return new Promise(resolve => { const id = ++requestId; waiting.set(id, resolve); parentPort.postMessage({ type, id, ...fields }); });
  }
  const allowed = new Set(definitions.map(d => d.name));
  const exactTools = names => names.length === allowed.size && new Set(names).size === allowed.size && names.every(n => allowed.has(n));
  function bridge(model, context) {
    const stream = ai.createAssistantMessageEventStream();
    void (async () => {
      if (model.id !== modelId || model.provider !== provider || model.api !== api ||
          !exactTools(ai.getCurrentTools(context.messages).map(t => t.name))) throw new Error('Unexpected SDK provider or tool surface');
      // Prefer native tool termination. If an SDK asks for one final turn,
      // publish its empty close locally, without invoking a host decision.
      if (closedLocally) throw new Error('SDK continued after local terminal closure');
      const decision = terminal ? { type: 'finish', text: '' } : await ask('decision', { receipts: receipts(context.messages) });
      closedLocally = terminal;
      if (decision.type === 'tool' && !allowed.has(decision.name)) throw new Error('Tool is not allowed');
      publish(stream, model, decision, `theia-${++callSeq}`);
    })().catch(err => { parentPort.postMessage({ type: 'error', message: errorText(err) }); stream.end(); });
    return stream;
  }
  const descriptor = { id: modelId, name: 'Theia host transport', provider, api, baseUrl: 'https://theia-host.invalid',
    input: ['text'], reasoning: false, contextWindow: 128000, maxTokens: 8192, cost: zero };
  const configure = runtime === 'pi' ? (await import('./sdk-stock.mjs')).stockSessionOptions : senpiSessionOptions;
  const options = await configure({ sdk, ai, root, settings, model: descriptor, bridge });
  if (options.model?.id !== modelId || options.model.provider !== provider || options.model.api !== api) {
    throw new Error('Unable to register Theia host transport');
  }
  const customTools = definitions.map(({ terminal: stop, ...def }) => ({
    ...def, label: def.name, executionMode: 'sequential',
    async execute(callId, args, signal) {
      signal?.throwIfAborted();
      await ask('invoke', { callId, name: def.name, args });
      signal?.throwIfAborted();
      terminal = stop;
      // Actual result stays in Theia. The SDK transcript authenticates the
      // sequence by toolCallId; the next host decision consumes that ledger.
      return { content: [{ type: 'text', text: callId }], details: {}, terminate: stop };
    },
  }));
  const { session, modelFallbackMessage } = await sdk.createAgentSession({ ...options, cwd: root, agentDir: root,
    resourceLoader: isolatedResources(sdk), settingsManager: settings, scopedModels: [],
    thinkingLevel: 'off', noTools: 'builtin', tools: [...allowed], customTools });
  try {
    if (modelFallbackMessage || !(session instanceof sdk.AgentSession) || session.model?.id !== modelId ||
        session.model.provider !== provider || session.model.api !== api || !exactTools(session.getActiveToolNames())) {
      throw new Error('Invalid SDK session, model or tool allowlist');
    }
    const off = session.subscribe(event => {
      if (event.type === 'tool_execution_end') parentPort.postMessage({ type: 'end', callId: event.toolCallId, name: event.toolName, ok: !event.isError });
    });
    try { await session.prompt(instruction, { expandPromptTemplates: false }); } finally { off(); }
    const messages = session.messages, tail = messages.findLast(m => m.role === 'assistant');
    if (!tail || (tail.stopReason !== 'stop' && !(terminal && tail.stopReason === 'toolUse'))) throw new Error('SDK did not finish the requested turn');
    return { type: 'complete', receipts: receipts(messages), text: terminal ? '' : tail.content.filter(c => c.type === 'text').map(c => c.text).join('') };
  } finally { session.dispose(); }
}

if (parentPort) {
  try { parentPort.postMessage(await run(workerData)); }
  catch (error) { parentPort.postMessage({ type: 'error', message: errorText(error) }); }
}
