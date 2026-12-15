import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { defaultCodexEffort, defaultCodexModel, desktopWorker, digest, directory, error } from '../src/config.mjs';
import { createDesktop } from '../src/desktop.mjs';
import { registerBridgeTools } from '../src/main.mjs';
import { openStore } from '../src/store.mjs';
import { returnMarker } from '../src/transcript.mjs';
import { upstream } from '../src/upstream.mjs';
import { submitJob, workDesktop, workOnce } from '../src/worker.mjs';
import { conversationRequest, followUpArgs, targetOptions } from '../src/options.mjs';

const account = 'test-account';
const { z } = await import('zod').catch(() => upstream().mcp());
const resource = folder => ({ folderUri: pathToFileURL(folder).href });

function mcpTools(provider, store, desktop, meta) {
  const tools = new Map();
  registerBridgeTools({ registerTool: (name, config, handler) => tools.set(name, { ...config, handler }) }, z, provider, store, desktop);
  return {
    tools,
    async call(name, input) {
      const { handler, inputSchema } = tools.get(`bridge_${name}`);
      const response = await handler(z.object(inputSchema).parse(input), { _meta: meta });
      return response.structuredContent;
    }
  };
}

async function fixture(t) {
  const temp = realpathSync.native(tmpdir());
  const home = mkdtempSync(path.join(temp, 'project-bridge-auto-'));
  const connections = new Set();
  t.after(() => {
    for (const store of connections) store.close();
    assert.equal(path.dirname(realpathSync.native(home)), temp);
    rmSync(home, { recursive: true });
  });
  const agHome = path.join(home, '.gemini', 'antigravity');
  const projectFolder = path.join(home, '.gemini', 'config', 'projects');
  const primary = path.join(home, 'primary');
  const secondary = path.join(home, 'secondary');
  const outside = path.join(home, 'outside');
  for (const folder of [agHome, projectFolder, primary, secondary, outside]) mkdirSync(folder, { recursive: true });
  const root = directory(primary);
  const codex = { projectId: randomUUID(), label: 'Codex primary', path: primary, hostId: 'local', projectKind: 'local' };
  const alternate = { ...codex, projectId: randomUUID(), label: 'Codex secondary', path: secondary };
  const ag = { projectId: randomUUID(), chatId: randomUUID() };
  const native = { id: randomUUID(), kind: 'codex', hostId: codex.hostId, cwd: primary, projectId: codex.projectId, status: { type: 'idle' } };
  const senderTurn = { id: randomUUID(), items: [] };
  const agMeta = { 'antigravity.google/conversation_id': ag.chatId, 'antigravity.google/workspace_paths': [primary, secondary] };
  const snapshots = new Map([[native.id, { thread: native, turns: [senderTurn] }]]);
  const saveAgProject = (id, folders, settings = {}) => writeFileSync(path.join(projectFolder, `${id}.json`), JSON.stringify({
    id, name: 'Antigravity fixture', projectResources: { resources: folders.map(resource) }, ...settings
  }));
  saveAgProject(ag.projectId, [primary, secondary]);
  const summary = new DatabaseSync(path.join(agHome, 'conversation_summaries.db'));
  summary.exec(`CREATE TABLE conversation_summaries (
    conversation_id, title, workspace_uris, project_id, status, not_fully_idle, killed, source, app_data_dir, last_modified_time
  )`);
  summary.prepare('INSERT INTO conversation_summaries VALUES (?,?,?,?,?,?,?,?,?,?)').run(ag.chatId, 'Fixture chat',
    JSON.stringify([primary, secondary].map(folder => resource(folder).folderUri)), ag.projectId,
    'CASCADE_RUN_STATUS_IDLE', 0, 0, 'DESKTOP', 'antigravity', 1);
  summary.close();
  const transcript = path.join(agHome, 'brain', ag.chatId, '.system_generated', 'logs', 'transcript.jsonl');
  mkdirSync(path.dirname(transcript), { recursive: true });
  writeFileSync(transcript, JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'fixture text' }) + '\n');

  const relay = { projects: [codex], operations: [], timeouts: new Map(), writes: [], create: null };
  class NativeDesktopRelay {
    async requestDesktop(operation, args, options) {
      await options.beforeSend?.();
      relay.operations.push(operation);
      relay.timeouts.set(operation, options.timeoutMs);
      if (operation === 'list_projects') return { result: { projects: relay.projects } };
      if (operation === 'list_threads') return { result: { threads: [...snapshots.values()].map(row => row.thread) } };
      if (operation === 'read_thread') return { result: snapshots.get(args.threadId) };
      if (operation !== 'create_thread') assert.fail(`Unexpected native operation ${operation}`);
      relay.writes.push(args);
      await relay.create?.();
      const thread = { ...native, id: randomUUID(), status: { type: 'active' } };
      const firstTurn = { id: randomUUID(), status: 'inProgress', items: [{ type: 'userMessage', content: [{ type: 'text', text: args.prompt }] }] };
      snapshots.set(thread.id, { thread, turns: [firstTurn] });
      return { result: { threadId: thread.id, hostId: thread.hostId, firstTurn } };
    }
  }
  const pid = process.ppid;
  const parent = pid + 1;
  const ancestry = [{ pid, parentPid: parent, processStart: '200' }, { pid: parent, parentPid: 0, processStart: '100' }];
  const live = [...ancestry, { pid: process.pid, processStart: '300' }];
  const images = [
    { ...ancestry[0], image: 'C:\\Antigravity\\resources\\bin\\language_server.exe' },
    { ...ancestry[1], image: 'C:\\Antigravity\\antigravity.exe' }
  ];
  const modules = {
    native: { NativeDesktopRelay, desktopTaskSocketPath() {}, accountRelaySocketPath() {} },
    accounts: { readBridgeAccounts() {}, requireBridgeAccounts: () => ({ codex: account }), assertAccountIdentity() {} },
    creationReceipts: { creationRequestHash: digest },
    agConfig: { readAntigravityConfigurationJson: async file => JSON.parse(await readFile(file, 'utf8')) },
    processEvidence: { readProcessAncestry: async () => ancestry },
    codexSender: { resolveCodexSenderContext: async meta => meta?.codex === true
      ? { status: 'verified', threadId: native.id, turnId: senderTurn.id, cwd: primary }
      : { status: 'unavailable' } }
  };
  relay.warmups = 0;
  const desktop = await createDesktop({ home, modules, remoteDispatch: null, warmModels: async () => { relay.warmups++; },
    run: async () => ({ stdout: JSON.stringify({ live, images }) }) });
  const storeFile = path.join(home, 'bridge.sqlite');
  const open = () => {
    const store = openStore(storeFile);
    connections.add(store);
    return store;
  };
  const close = store => { connections.delete(store); store.close(); };
  const registered = { id: 'paired', root, codex: { projectId: codex.projectId, hostId: 'local' }, antigravity: { projectId: ag.projectId } };
  return { home, root, primary, secondary, outside, codex, alternate, ag, agMeta, senderTurn, desktop, relay, snapshots, saveAgProject,
    registered, open, close };
}

const task = () => ({ target: { title: 'Bridge test' }, prompt: 'Return the receipt', requestId: randomUUID() });

const validationError = () => error('NATIVE_DISPATCH_FAILED',
  'create_thread could not validate reasoning effort "high" for model "gpt-6.3-astra". Use a model and reasoning combination listed in the tool description, or omit thinking.', 'unknown');

test('a lost creation reply stays unknown until a matching pre-creation rejection is verified', async t => {
  const f = await fixture(t);
  const store = f.open();
  store.heartbeat(desktopWorker);
  const { jobId } = await mcpTools('antigravity', store, f.desktop, f.agMeta)
    .call('submit', { ...task(), model: 'gpt-6.3-astra', effort: 'high' });
  f.relay.create = () => { throw new Error('connection lost'); };
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  await workDesktop(store, f.desktop);
  for (const receipt of [{ status: 'missing' }, { status: 'failed', error: new Error('unknown') },
    { status: 'failed', error: validationError() }]) {
    assert.equal(store.read(jobId).state, 'delivery_unknown');
    now += 16000;
    await workDesktop(store, { ...f.desktop, creationReceipt: async () => receipt });
  }
  assert.equal(store.read(jobId).state, 'queued');
  assert.equal(f.relay.writes.length, 1);
});

for (const outcome of ['success', 'rejected', 'lost']) {
  test('Codex validation retry after restart preserves request and limits reservations: ' + outcome, async t => {
    const f = await fixture(t);
    let store = f.open();
    store.heartbeat(desktopWorker);
    const input = { ...task(), model: 'gpt-6.3-astra', effort: 'high' };
    const { jobId } = await mcpTools('antigravity', store, f.desktop, f.agMeta).call('submit', input);
    f.relay.create = () => {
      if (f.relay.writes.length === 1 || outcome === 'rejected') throw validationError();
      if (outcome === 'lost') throw new Error('response lost');
    };
    await workDesktop(store, f.desktop);
    const retry = store.read(jobId);
    assert.equal(retry.state, 'queued');
    assert.ok(retry.creationReceiptId && retry.creationReceiptId !== jobId);
    f.close(store);
    store = f.open();
    let now = retry.retryAt + 1;
    t.mock.method(Date, 'now', () => now);
    const ids = [];
    const worker = { ...f.desktop, send(...args) { ids.push(args[5]); return f.desktop.send(...args); } };
    await Promise.all([workDesktop(store, worker), workDesktop(store, worker)]);
    assert.deepEqual(ids, [retry.creationReceiptId]);
    assert.equal(f.relay.warmups, 2);
    assert.equal(f.relay.writes.length, 2);
    assert.deepEqual(f.relay.writes[1], f.relay.writes[0]);
    assert.equal(f.relay.writes[1].thinking, 'high');
    assert.equal(store.read(jobId).state, { success: 'accepted', rejected: 'failed', lost: 'delivery_unknown' }[outcome]);
    if (outcome === 'lost') {
      now += 5000;
      const recovered = [];
      await workDesktop(store, { ...worker, creationReceipt: async (_, id) => { recovered.push(id); return { status: 'pending' }; } });
      assert.deepEqual(recovered, ids);
      assert.equal(f.relay.writes.length, 2);
    }
  });
}

test('only recoverable Codex reads wait through the 2.7.11 relay reconnect window', async t => {
  const { desktop, registered, relay } = await fixture(t);
  const { chats } = await desktop.list(registered, 'codex', account);
  await desktop.read(registered, 'codex', chats[0].id, account);
  await desktop.send(registered, 'codex', task().target, 'Check the relay', account);
  for (const op of ['list_projects', 'read_thread']) {
    assert.ok(relay.timeouts.get(op) > 30000 && relay.timeouts.get(op) < 35000);
  }
  assert.equal(relay.timeouts.get('list_threads'), 10000);
  assert.equal(relay.timeouts.get('create_thread'), 45000);
  assert.equal(relay.writes.length, 1);
});

test('global worker recovers an inline Antigravity job after restart without registration or duplicate sends', async t => {
  const f = await fixture(t);
  let store = f.open();
  const submit = mcpTools('codex', store, f.desktop, { codex: true }).call;
  store.heartbeat(desktopWorker);
  const input = { ...task(), model: 'gemini-4-hydrogen', effort: 'high' };
  const queued = await submit('submit', input);
  assert.equal(queued.state, 'queued');
  const job = store.read(queued.jobId);
  assert.equal(job.model, 'gemini-4-hydrogen-high');
  assert.deepEqual(store.links(), []);
  assert.deepEqual(store.pendingRoutes(), [job.route]);
  assert.equal((await submit('submit', input)).jobId, job.id);
  assert.equal((await submit('submit', { ...input, effort: 'low' })).code, 'REQUEST_CONFLICT');
  f.close(store);
  store = f.open();
  let sent = 0;
  const worker = { ...f.desktop, async send(link, provider, target, prompt, fingerprint, id, options) {
    assert.deepEqual(link, job.route);
    assert.equal(provider, 'antigravity');
    assert.equal(options.model, job.model);
    assert.ok(prompt.startsWith('[Project Bridge task ' + id + ']'));
    sent++;
    return { chatId: f.ag.chatId };
  }, async observe() { return { outcome: { state: 'completed', result: 'AG verified', observedModel: 'actual-id' } }; } };
  await workOnce(store, worker, job.route);
  assert.equal(sent, 0);
  await Promise.all([workDesktop(store, worker), workDesktop(store, worker)]);
  await workDesktop(store, worker);
  assert.equal(sent, 1);
  assert.deepEqual(store.pendingRoutes(), []);
  const { call } = mcpTools('codex', store, f.desktop, { codex: true });
  const result = await call('wait_job', { jobId: job.id, timeoutMs: 50 });
  assert.equal(result.result, 'AG verified');
  assert.equal(result.requestedModel, job.model);
  assert.equal(result.observedModel, 'actual-id');
  assert.equal(result.targetChatId, f.ag.chatId);
});

test('both directions use the global queue first and inline Codex work can recover after a lost heartbeat', async t => {
  const f = await fixture(t);
  const store = f.open();
  store.heartbeat(desktopWorker);
  const { call } = mcpTools('antigravity', store, f.desktop, f.agMeta);
  const first = await call('submit', { ...task(), model: 'gpt-6.3-astra', effort: 'medium' });
  assert.equal(first.state, 'queued');
  assert.equal(f.relay.writes.length, 0);
  await workDesktop(store, f.desktop);
  assert.equal(store.read(first.jobId).state, 'accepted');
  assert.equal(f.relay.writes[0].model, 'gpt-6.3-astra');
  const second = await call('submit', task());
  assert.equal(second.state, 'queued');
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 121000);
  assert.equal((await call('get_job', { jobId: second.jobId })).state, 'accepted');
  assert.equal(f.relay.writes.length, 2);
  store.heartbeat(desktopWorker);
  await workDesktop(store, f.desktop);
  assert.equal(f.relay.writes.length, 2);
});

test('global worker refuses a shifted project and host before dispatch', async t => {
  const f = await fixture(t);
  const store = f.open();
  store.heartbeat(desktopWorker);
  const { jobId } = await mcpTools('codex', store, f.desktop, { codex: true }).call('submit', task());
  const { route } = store.read(jobId);
  await assert.rejects(f.desktop.validateLink({ ...route, id: 'auto-invalid' }), { code: 'PROJECT_SCOPE_CHANGED' });
  await assert.rejects(f.desktop.validateLink({ ...route, codex: { ...route.codex, hostId: 'remote-wsl:Ubuntu' } }), { code: 'HOST_MISMATCH' });
  f.saveAgProject(f.ag.projectId, [f.outside]);
  let sends = 0;
  await workDesktop(store, { ...f.desktop, send: async () => { sends++; } });
  assert.equal(sends, 0);
  assert.equal(store.read(jobId).state, 'failed');
  assert.equal(store.read(jobId).diagnostic.code, 'PROJECT_SCOPE_CHANGED');
  assert.equal(store.pendingRoutes().length, 0);
});

test('reloading from an older MCP cannot duplicate an already queued named request', async t => {
  const f = await fixture(t);
  const store = f.open();
  store.addLink(f.registered);
  store.heartbeat(f.registered.id);
  const { call } = mcpTools('codex', store, f.desktop, { codex: true });
  const input = task();
  const named = await call('submit', { ...input, linkId: 'paired' });
  assert.equal(named.state, 'queued');
  assert.equal((await call('submit', input)).jobId, named.jobId);
  assert.equal((await call('get_job', { jobId: named.jobId })).jobId, named.jobId);
  assert.equal((await call('submit', { ...input, prompt: 'changed' })).code, 'REQUEST_CONFLICT');
  assert.equal(store.pendingRoutes().length, 0);
});

test('global notify returns once to the originating native chat in both directions', async t => {
  const f = await fixture(t);
  const store = f.open();
  store.heartbeat(desktopWorker);
  const writes = [];
  const jobs = [];
  for (const [provider, meta] of [['codex', {codex:true}], ['antigravity', f.agMeta]]) {
    const response = await mcpTools(provider, store, f.desktop, meta).call('submit', { ...task(), returnMode: 'notify' });
    assert.equal(response.state, 'queued');
    jobs.push(store.read(response.jobId));
  }
  assert.equal(store.pendingRoutes().length, 1);
  const worker = { ...f.desktop, async send(link, provider, target, prompt) {
    writes.push({ provider, target, prompt });
    return { chatId: target.chatId ?? randomUUID() };
  }, async observe() { return { outcome: { state: 'completed', result: 'ok' } }; } };
  for (let round=0; round<5; round++) await workDesktop(store, worker);
  assert.equal(writes.length, 4);
  for (const job of jobs) {
    assert.equal(store.read(job.id).returnState, 'delivered');
    const receipt = writes.find(w => w.prompt.startsWith(returnMarker(job.id)));
    assert.equal(receipt.provider, job.origin.provider);
    assert.equal(receipt.target.chatId, job.origin.id);
  }
  assert.deepEqual(store.pendingRoutes(), []);
});

test('native agent model variants, titles and follow-up attribution do not silently discard effort', () => {
  const ag = (model, effort) => targetOptions('antigravity', { model, effort }).model;
  assert.equal(ag('gemini-4-neon','xhigh'), 'gemini-4-neon-xhigh');
  assert.equal(ag('gemini-4-neon-high','high'), 'gemini-4-neon-high');
  for (const args of [['pro','high'], ['gemini-3.8-flash','high'], ['gemini-4-neon-low','high'], [undefined,'high']]) {
    assert.throws(() => ag(...args), { code: 'UNSUPPORTED_OPTION' });
  }
  assert.throws(() => ag('--profile=x'), { code: 'INVALID_MODEL' });
  assert.deepEqual(followUpArgs('chat', 'body'), ['send-message', 'chat', 'body']);
  assert.deepEqual(followUpArgs('chat', 'body', 'pro'), ['send-message', '--as-user', '--model=pro', 'chat', 'body']);
  assert.deepEqual(conversationRequest({ antigravity: { projectId: 'ag' } }, { title: '中文' }, 'body', 'flash'),
    { projectId: 'ag', title: '中文', model: 'flash', prompt: [{ text: 'body' }] });
});

test('Antigravity matches live physical directories independently of same-host and foreign registrations', async t => {
  const f = await fixture(t);
  const store = f.open();
  const { call } = mcpTools('antigravity', store, f.desktop, f.agMeta);
  const resolve = root => f.desktop.resolveSource('antigravity', f.agMeta, account, root);
  store.addLink(f.registered);
  assert.equal((await resolve()).link.dynamic, true);
  assert.deepEqual(f.relay.operations, ['list_projects']);
  const foreign = { ...f.registered, codex: { ...f.registered.codex, hostId: 'remote-wsl:Other' } };
  const alias = path.join(f.home, 'primary-alias');
  symlinkSync(f.primary, alias, process.platform === 'win32' ? 'junction' : 'dir');
  f.relay.projects = [{ ...f.codex, path: alias }, { ...f.alternate, projectKind: 'remote' }, { ...f.alternate, hostId: foreign.codex.hostId }];
  store.addLink({ ...foreign, id: 'foreign' });
  const automatic = (await resolve()).link;
  assert.match(automatic.id, /^auto-[a-f0-9]{16}$/);
  assert.equal(automatic.dynamic, true);
  assert.deepEqual(automatic.root, f.root);
  assert.deepEqual((await resolve(alias)).link, automatic);
  assert.deepEqual((await call('list_chats', {})).chats.map(chat => chat.projectId), [f.codex.projectId]);

  f.relay.projects = [];
  assert.deepEqual(await call('list_chats', {}), { code: 'PROJECT_MATCH_NOT_FOUND',
    message: 'Codex Desktop has no saved project for the Antigravity source folders', roots: [f.root.path, directory(f.secondary).path] });
  f.relay.projects = [f.codex, f.alternate];
  const ambiguous = await call('list_chats', {});
  assert.equal(ambiguous.code, 'PROJECT_MATCH_AMBIGUOUS');
  assert.deepEqual(ambiguous.candidates, f.relay.projects.map(row => ({ root: directory(row.path).path, codexProjectId: row.projectId,
    codexLabel: row.label, antigravityProjectId: f.ag.projectId })));
  const alternateLink = (await resolve(f.secondary)).link;
  assert.equal(alternateLink.codex.projectId, f.alternate.projectId);
  assert.equal((await call('list_chats', { root: f.outside })).code, 'CHAT_OUT_OF_SCOPE');
  await assert.rejects(f.desktop.resolveSource('antigravity', { ...f.agMeta, 'antigravity.google/workspace_paths': [f.outside] }, account),
    { code: 'SENDER_UNVERIFIED' });

  store.addLink({ ...alternateLink, id: 'alternate', dynamic: undefined });
  assert.deepEqual(await call('list_chats', {}), ambiguous);
  assert.deepEqual((await call('list_chats', { linkId: f.registered.id, root: f.outside })).chats.map(chat => chat.projectId), [f.codex.projectId]);
  assert.equal((await call('list_chats', { linkId: 'unknown' })).code, 'LINK_NOT_FOUND');
  assert.equal((await call('submit', { ...task(), linkId: 'paired' })).code, 'WORKER_UNAVAILABLE');
  store.heartbeat(f.registered.id);
  const queued = await call('submit', { ...task(), linkId: 'paired' });
  assert.equal(queued.state, 'queued');
  assert.equal(store.read(queued.jobId).linkId, f.registered.id);
  assert.equal(store.read(queued.jobId).model, defaultCodexModel);
  assert.equal(f.relay.writes.length, 0);
});

test('Antigravity automatic matching only uses active folders from the sender metadata when supplied', async t => {
  const f = await fixture(t);
  const store = f.open();
  const workspacePaths = 'antigravity.google/workspace_paths';
  const meta = { ...f.agMeta, [workspacePaths]: [f.primary] };
  const { call } = mcpTools('antigravity', store, f.desktop, meta);
  f.relay.projects = [f.codex, f.alternate];
  assert.deepEqual((await call('list_chats', {})).chats.map(chat => chat.projectId), [f.codex.projectId]);

  const secondary = await f.desktop.matchPair(directory(f.secondary), account, { id: 'secondary' });
  store.addLink(secondary);
  assert.equal((await f.desktop.resolveSource('antigravity', meta, account)).link.dynamic, true);
  assert.equal((await call('list_chats', { root: f.secondary })).code, 'CHAT_OUT_OF_SCOPE');

  store.addLink(f.registered);
  assert.equal((await f.desktop.resolveSource('antigravity', meta, account)).link.dynamic, true);
  const empty = mcpTools('antigravity', store, f.desktop, { ...f.agMeta, [workspacePaths]: [] });
  assert.equal((await empty.call('list_chats', {})).code, 'SENDER_UNVERIFIED');
  f.relay.projects = [f.alternate];
  await assert.rejects(f.desktop.resolveSource('antigravity', meta, account), {
    code: 'PROJECT_MATCH_NOT_FOUND', roots: [f.root.path]
  });
});

test('two-argument pair discovery returns a repeatable registered link and reports ambiguous or missing projects', async t => {
  const f = await fixture(t);
  const match = () => f.desktop.matchPair(f.root, account, { id: f.registered.id });
  const automatic = await match();
  assert.deepEqual(automatic, f.registered);
  assert.equal(Object.hasOwn(automatic, 'dynamic'), false);
  assert.deepEqual(await match(), automatic);

  const duplicate = randomUUID();
  f.saveAgProject(duplicate, [f.primary]);
  await assert.rejects(match, exception => {
    assert.equal(exception.code, 'PROJECT_MATCH_AMBIGUOUS');
    assert.deepEqual(new Set(exception.candidates.map(candidate => candidate.antigravityProjectId)), new Set([duplicate, f.ag.projectId]));
    return true;
  });

  f.relay.projects = [];
  await assert.rejects(match, { code: 'PROJECT_MATCH_NOT_FOUND', roots: [f.root.path] });
  f.relay.projects = [f.codex];
  for (const id of [duplicate, f.ag.projectId]) f.saveAgProject(id, [f.secondary]);
  await assert.rejects(match, { code: 'PROJECT_MATCH_NOT_FOUND', roots: [f.root.path] });
});

test('automatic pair and Codex discovery skip generated Sidecar projects while explicit IDs still resolve', async t => {
  const f = await fixture(t);
  const sidecarId = 'project-bridge-collaboration';
  const sidecar = { sidecarId };
  const generatedProjectId = randomUUID();
  f.saveAgProject(f.ag.projectId, [f.primary], { sidecar });
  f.saveAgProject(generatedProjectId, [f.primary], { name: sidecarId, sidecar,
    projectResources: { resources: [{ gitFolder: resource(f.primary) }] } });

  assert.deepEqual(await f.desktop.matchPair(f.root, account, { id: f.registered.id }), f.registered);
  const { link } = await f.desktop.resolveSource('codex', { codex: true }, account);
  assert.equal(link.dynamic, true);
  assert.equal(link.antigravity.projectId, f.ag.projectId);
  const { call } = mcpTools('codex', f.open(), f.desktop, { codex: true });
  assert.deepEqual((await call('list_chats', {})).chats.map(chat => chat.id), [f.ag.chatId]);

  const explicit = { ...f.registered, antigravity: { projectId: generatedProjectId } };
  const { antigravity } = await f.desktop.validateLink(explicit, account);
  assert.equal(antigravity.id, generatedProjectId);
  assert.equal(antigravity.generatedSidecar, true);
});

test('Codex automatically lists and reads Antigravity, ignores stale links and rejects ambiguous project files', async t => {
  const f = await fixture(t);
  const store = f.open();
  const { call } = mcpTools('codex', store, f.desktop, { codex: true });
  const listed = await call('list_chats', {});
  assert.deepEqual(listed.chats.map(chat => chat.id), [f.ag.chatId]);
  assert.equal((await call('read_chat', { chatId: f.ag.chatId })).chat.id, f.ag.chatId);
  const codexLink = (await f.desktop.resolveSource('codex', { codex: true }, account)).link;
  assert.deepEqual(codexLink, (await f.desktop.resolveSource('antigravity', f.agMeta, account)).link);
  assert.equal((await call('list_chats', { root: f.secondary })).code, 'CHAT_OUT_OF_SCOPE');

  assert.match((await call('submit', task())).message, /--global --apply/);
  assert.equal((await call('submit', { ...task(), model: defaultCodexModel })).code, 'INVALID_MODEL');
  const duplicate = randomUUID();
  f.saveAgProject(duplicate, [f.secondary]);
  f.saveAgProject(f.ag.projectId, [f.outside]);
  assert.deepEqual((await call('list_chats', {})).roots, [f.root.path]);
  assert.equal((await call('list_chats', {})).code, 'PROJECT_MATCH_NOT_FOUND');
  f.saveAgProject(duplicate, [f.primary]);
  f.saveAgProject(f.ag.projectId, [f.primary]);
  const ambiguous = await call('list_chats', {});
  assert.equal(ambiguous.code, 'PROJECT_MATCH_AMBIGUOUS');
  assert.deepEqual(new Set(ambiguous.candidates.map(candidate => candidate.antigravityProjectId)), new Set([duplicate, f.ag.projectId]));

  store.addLink(f.registered);
  store.heartbeat(f.registered.id);
  assert.equal((await call('list_chats', {})).code, 'PROJECT_MATCH_AMBIGUOUS');
  f.saveAgProject(duplicate, [f.secondary]);
  store.heartbeat(desktopWorker);
  f.senderTurn.items = [{ type: 'functionCallOutput', namespace: 'codex_app', name: 'send_message_to_thread', output: {
    text: `<codex_delegation><source_thread_id>original</source_thread_id><input>${returnMarker(randomUUID())}\nreceipt</input></codex_delegation>`
  } }];
  assert.equal((await call('submit', task())).code, 'RESULT_LOOP');
  f.senderTurn.items = [];
  const queued = await call('submit', task());
  assert.equal(queued.state, 'queued');
  const saved = store.read(queued.jobId);
  assert.equal(saved.linkId, codexLink.id);
  assert.equal(Object.hasOwn(saved, 'model'), false);
  assert.equal(Object.hasOwn(saved, 'effort'), false);
  store.addLink({ ...f.registered, id: 'stale', antigravity: { projectId: randomUUID() } });
  assert.equal((await call('list_chats', {})).chats[0].id, f.ag.chatId);
  assert.equal((await call('list_chats', { linkId: 'stale' })).code, 'ENOENT');
});

test('dynamic MCP submit, get and wait advance persisted jobs without a Sidecar', async t => {
  const f = await fixture(t);
  let store = f.open();
  let mcp = mcpTools('antigravity', store, f.desktop, f.agMeta);
  assert.deepEqual(Object.fromEntries([...mcp.tools].map(([name, tool]) => [name, tool.annotations.readOnlyHint])), {
    bridge_list_chats: true,
    bridge_read_chat: true,
    bridge_submit: false,
    bridge_get_job: true,
    bridge_wait_job: true
  });
  for (const tool of mcp.tools.values()) {
    assert.equal(tool.inputSchema.linkId.isOptional(), true);
    assert.equal(tool.inputSchema.root.isOptional(), true);
    assert.equal(tool.inputSchema.root.safeParse('relative').success, false);
  }
  assert.ok(mcp.tools.get('bridge_submit').inputSchema.model.description.includes(defaultCodexModel));
  assert.ok(mcp.tools.get('bridge_submit').inputSchema.effort.description.includes(defaultCodexEffort));
  const rejected = await mcp.call('submit', { ...task(), returnMode: 'notify' });
  assert.equal(rejected.code, 'WORKER_UNAVAILABLE');
  assert.equal(f.relay.writes.length, 0);

  const input = task();
  const accepted = await mcp.call('submit', input);
  assert.equal(accepted.state, 'accepted');
  const job = store.read(accepted.jobId);
  assert.equal(store.link(job.linkId), null);
  assert.equal(store.lastHeartbeat(job.linkId), null);
  assert.equal(job.model, defaultCodexModel);
  assert.equal(job.effort, defaultCodexEffort);
  assert.equal(f.relay.writes[0].model, defaultCodexModel);
  assert.equal(f.relay.writes[0].thinking, defaultCodexEffort);

  f.close(store);
  store = f.open();
  mcp = mcpTools('antigravity', store, f.desktop, f.agMeta);
  const running = await mcp.call('get_job', { jobId: accepted.jobId });
  assert.equal(running.state, 'running');
  const target = f.snapshots.get(running.targetChatId);
  target.thread.status = { type: 'idle' };
  target.turns[0].status = 'completed';
  target.turns[0].items.push({ type: 'agentMessage', phase: 'final_answer', text: 'native result' });
  const completed = await mcp.call('wait_job', { jobId: running.jobId, afterSeq: running.seq, timeoutMs: 100 });
  assert.equal(completed.state, 'completed');
  assert.equal(completed.result, 'native result');
  assert.equal((await mcp.call('submit', { ...input, model: defaultCodexModel, effort: defaultCodexEffort })).jobId, accepted.jobId);
  assert.equal(f.relay.writes.length, 1);
});

test('MCP serializes concurrent inline dispatch and recovers an uncertain delivery across restart', async t => {
  const f = await fixture(t);
  let store = f.open();
  let mcp = mcpTools('antigravity', store, f.desktop, f.agMeta);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const queued = Promise.withResolvers();
  const secondInput = task();
  const save = store.submit;
  t.mock.method(store, 'submit', input => {
    const job = save(input);
    if (job.requestId === secondInput.requestId) queued.resolve();
    return job;
  });
  f.relay.create = async () => {
    entered.resolve();
    await release.promise;
    f.relay.create = null;
    throw error('RELAY_DELIVERY_UNCONFIRMED', 'Native reply lost', 'unknown');
  };
  const first = mcp.call('submit', task());
  await entered.promise;
  const second = mcp.call('submit', secondInput);
  await queued.promise;
  await nextTurn();
  assert.equal(f.relay.writes.length, 1);
  release.resolve();
  const [uncertain, accepted] = await Promise.all([first, second]);
  assert.equal(uncertain.state, 'delivery_unknown');
  assert.equal(accepted.state, 'accepted');
  const saved = store.read(uncertain.jobId);
  const snapshot = f.snapshots.get(accepted.targetChatId);
  snapshot.turns.unshift({ id: randomUUID(), status: 'completed', items: [
    { type: 'userMessage', content: [{ type: 'text', text: f.relay.writes[0].prompt }] },
    { type: 'agentMessage', phase: 'final_answer', text: 'recovered marker' }
  ] });
  f.desktop.creationReceipt = async () => null;
  f.close(store);
  store = f.open();
  mcp = mcpTools('antigravity', store, f.desktop, f.agMeta);
  t.mock.method(Date, 'now', () => saved.retryAt + 1);
  const observations = await Promise.all([
    mcp.call('get_job', { jobId: uncertain.jobId }),
    mcp.call('wait_job', { jobId: uncertain.jobId, afterSeq: uncertain.seq, timeoutMs: 50 })
  ]);
  for (const job of observations) {
    assert.equal(job.state, 'completed');
    assert.equal(job.recovered, true);
    assert.equal(job.result, 'recovered marker');
  }
  assert.equal(f.relay.writes.length, 2);
});

test('dynamic WSL jobs retain the same native target claim as registered jobs on that host', async t => {
  const f = await fixture(t);
  const store = f.open();
  const hostId = 'remote-wsl:Ubuntu';
  const paired = { ...f.registered, codex: { ...f.registered.codex, hostId } };
  const dynamic = { ...paired, id: 'auto-remote', dynamic: true };
  const windows = { ...f.registered, id: 'windows' };
  for (const link of [paired, windows]) {
    store.addLink(link);
    store.heartbeat(link.id);
  }
  const origin = { provider: 'antigravity', id: randomUUID() };
  const target = { chatId: randomUUID() };
  const sent = [];
  const desktop = { read: async () => {}, validateLink: async () => {}, async send(link) {
    sent.push(link.id);
    if (link.dynamic) throw error('RELAY_DELIVERY_UNCONFIRMED', 'Native reply lost', 'unknown');
    return { chatId: target.chatId };
  } };
  const enqueue = link => submitJob(store, desktop, link, origin, account, { ...task(), target });
  const uncertain = await enqueue(dynamic);
  const blocked = await enqueue(paired);
  const independent = await enqueue(windows);
  for (const link of [dynamic, paired, windows]) await workOnce(store, desktop, link);
  assert.deepEqual(sent, [dynamic.id, windows.id]);
  assert.equal(store.read(uncertain.jobId).hostId, hostId);
  assert.equal(store.read(uncertain.jobId).state, 'delivery_unknown');
  assert.equal(store.read(blocked.jobId).state, 'queued');
  assert.equal(store.read(independent.jobId).state, 'accepted');
});

test('environment overrides apply independently and only to omitted Codex options', () => {
  const config = new URL('../src/config.mjs', import.meta.url).href;
  const store = new URL('../src/store.mjs', import.meta.url).href;
  const worker = new URL('../src/worker.mjs', import.meta.url).href;
  const evaluated = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { randomUUID } from 'node:crypto';
    import { defaultCodexModel, defaultCodexEffort } from ${JSON.stringify(config)};
    import { openStore } from ${JSON.stringify(store)};
    import { submitJob } from ${JSON.stringify(worker)};
    assert.equal(defaultCodexModel, 'relay-selected-model');
    assert.equal(defaultCodexEffort, 'high');
    const store = openStore(':memory:');
    const link = { id: 'paired' };
    const origin = { provider: 'antigravity', id: randomUUID() };
    const enqueue = async (settings, provider = origin.provider) => {
      const result = await submitJob(store, {}, link, { ...origin, provider }, 'account', {
        requestId: randomUUID(), prompt: 'A task', target: { title: 'Test' }, ...settings
      });
      const { model, effort } = store.read(result.jobId);
      return [model, effort];
    };
    store.heartbeat(link.id);
    assert.deepEqual(await enqueue({ effort: 'ultra' }), ['relay-selected-model', 'ultra']);
    assert.deepEqual(await enqueue({ model: 'custom-model' }), ['custom-model', 'high']);
    assert.deepEqual(await enqueue({}, 'codex'), [undefined, undefined]);
    store.close();
  `], { encoding: 'utf8', windowsHide: true, env: { ...process.env,
    PROJECT_BRIDGE_DEFAULT_CODEX_MODEL: ' relay-selected-model ', PROJECT_BRIDGE_DEFAULT_CODEX_EFFORT: ' high ' } });
  assert.equal(evaluated.status, 0, evaluated.stderr);
});
