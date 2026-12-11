import assert from 'node:assert/strict';
import { execFileSync, execSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { directory, folderUris, workspaceFolder } from '../src/config.mjs';
import { createDesktop } from '../src/desktop.mjs';
import { openStore } from '../src/store.mjs';
import { antigravityBaseline, antigravityPage, observeAntigravityLog, returnMarker, taskMarker } from '../src/transcript.mjs';
import { waitForStopHook, workOnce } from '../src/worker.mjs';

const here = directory(process.cwd());
const link = { id: 'collaboration', root: here, antigravity: { projectId: randomUUID() } };
const pid = process.ppid;
const parent = pid + 1;
const idleStatus = 'CASCADE_RUN_STATUS_IDLE';
const main = fileURLToPath(new URL('../src/main.mjs', import.meta.url));
const installer = fileURLToPath(new URL('../src/install.mjs', import.meta.url));
const user = (step_index, content) => ({ step_index, type: 'USER_INPUT', source: 'USER_EXPLICIT', content });
const reply = (step_index, content) => ({ step_index, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', content });
const line = record => JSON.stringify(record) + '\n';

function isolatedDirectory(t, close = () => {}) {
  const parentDir = realpathSync.native(tmpdir());
  const folder = mkdtempSync(path.join(parentDir, 'project-bridge-antigravity-'));
  t.after(() => {
    close();
    assert.equal(path.dirname(realpathSync.native(folder)), parentDir);
    rmSync(folder, { recursive: true });
  });
  return folder;
}

function transcriptFixture(folder) {
  const id = randomUUID();
  const home = path.join(folder, 'profile');
  const ag = path.join(home, '.gemini', 'antigravity');
  const file = path.join(ag, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
  mkdirSync(path.dirname(file), { recursive: true });
  return { home, ag, id, file };
}

async function antigravityDesktop({ home, ag, id, workspacePaths = [here.path], projectId = link.antigravity.projectId }, transcriptBytes, hiddenChats = 0) {
  const summary = new DatabaseSync(path.join(ag, 'conversation_summaries.db'));
  summary.exec(`CREATE TABLE conversation_summaries (
    conversation_id, title, workspace_uris, project_id, status, not_fully_idle, killed, source, app_data_dir, last_modified_time
  )`);
  const insert = summary.prepare('INSERT INTO conversation_summaries VALUES (?,?,?,?,?,?,?,?,?,?)');
  const workspace = JSON.stringify(workspacePaths.map(folder => pathToFileURL(folder).href));
  insert.run(id, 'isolated chat', workspace, projectId, idleStatus, 0, 0, 'DESKTOP', 'antigravity', 1);
  for (let i = 0; i < hiddenChats; ++i) {
    insert.run(randomUUID(), 'filtered chat', workspace, projectId, idleStatus, 0, 1, 'DESKTOP', 'antigravity', 0);
  }
  summary.close();
  const ancestry = [{ pid, parentPid: parent, processStart: '200' }, { pid: parent, parentPid: 0, processStart: '100' }];
  const modules = {
    native: { NativeDesktopRelay: class {}, desktopTaskSocketPath() {}, accountRelaySocketPath() {} },
    processEvidence: { readProcessAncestry: async () => ancestry }
  };
  const live = [...ancestry, { pid: process.pid, processStart: '300' }];
  const images = [
    { ...ancestry[0], image: 'C:\\Antigravity\\resources\\bin\\language_server.exe' },
    { ...ancestry[1], image: 'C:\\Antigravity\\antigravity.exe' }
  ];
  const run = async () => ({ stdout: JSON.stringify({ live, images }) });
  return createDesktop({ home, run, transcriptBytes, modules, remoteDispatch: null });
}

test('Antigravity list reports the raw window limit and a missing transcript explains older chat compatibility', async t => {
  const fixture = transcriptFixture(isolatedDirectory(t));
  const desktop = await antigravityDesktop(fixture, undefined, 99);
  const result = await desktop.list(link, 'antigravity', 'test-account');
  assert.deepEqual(result.chats.map(chat => chat.id), [fixture.id]);
  assert.equal(result.limit, 100);
  assert.equal(result.truncated, true);
  await assert.rejects(desktop.read(link, 'antigravity', fixture.id, 'test-account'), {
    code: 'HISTORY_UNAVAILABLE', message: /older.*local transcript.*Antigravity generates one/i
  });
});

test('a deleted Antigravity workspace folder permits pairing and only matches recorded source metadata', async t => {
  const folder = isolatedDirectory(t);
  const shared = path.join(folder, 'shared');
  const extra = path.join(folder, 'extra');
  const deleted = path.join(folder, '赋安机器狗');
  for (const workspace of [shared, extra, deleted]) mkdirSync(workspace);
  rmdirSync(deleted);

  const fixture = transcriptFixture(folder);
  const projectId = randomUUID();
  const codexProjectId = randomUUID();
  const workspacePaths = [shared, deleted, extra];
  const agProjectsDir = path.join(fixture.home, '.gemini', 'config', 'projects');
  mkdirSync(agProjectsDir, { recursive: true });
  writeFileSync(path.join(agProjectsDir, projectId + '.json'), JSON.stringify({ id: projectId, name: 'Antigravity fixture',
    projectResources: { resources: workspacePaths.map(value => ({ folderUri: pathToFileURL(value).href })) } }));
  const desktop = await antigravityDesktop({ ...fixture, workspacePaths, projectId });
  writeFileSync(fixture.file, line(user(0, 'saved input')));

  const upstream = path.join(folder, 'upstream');
  mkdirSync(path.join(upstream, 'src'), { recursive: true });
  writeFileSync(path.join(upstream, 'package.json'), '{"version":"2.7.8"}');
  const nativeProject = { projectId: codexProjectId, label: 'Codex fixture', hostId: 'local', projectKind: 'local', path: shared };
  const modules = {
    'native-relay': `export function desktopTaskSocketPath() {} export function accountRelaySocketPath() {}
      export class NativeDesktopRelay { async requestDesktop(op) {
        if (op === 'list_projects') return { result: { projects: [${JSON.stringify(nativeProject)}] } };
        if (op === 'list_threads') return { result: { threads: [] } };
        throw new Error('Unexpected operation ' + op);
      } }`,
    'native-creation-receipts': 'export function creationRequestHash() {}',
    'bridge-account-context': `export function readBridgeAccounts() {} export function assertAccountIdentity() {}
      export function requireBridgeAccounts() { return { codex: 'test-account' }; }`,
    'codex-sender-context': 'export function readCodexSenderContext() {} export function resolveCodexSenderContext() {}',
    'antigravity-sender-context': `import { readFile } from 'node:fs/promises';
      export async function readAntigravityConfigurationJson(file) { return JSON.parse(await readFile(file, 'utf8')); }`,
    'claude-sender-context': 'export function readProcessAncestry() {}'
  };
  for (const [name, content] of Object.entries(modules)) writeFileSync(path.join(upstream, 'src', name + '.mjs'), content);
  const cli = (...args) => spawnSync(process.execPath, [main, ...args], { encoding: 'utf8', windowsHide: true,
    env: { ...process.env, USERPROFILE: fixture.home, HOME: fixture.home, WSL_DISTRO_NAME: '',
      PROJECT_BRIDGE_UPSTREAM: upstream, PROJECT_BRIDGE_STATE: path.join(folder, 'state') } });
  const pair = cli('pair', 'multi-root', codexProjectId, projectId, shared);
  assert.equal(pair.status, 0, pair.stderr);
  const paired = JSON.parse(pair.stdout).link;
  assert.deepEqual(paired.root, directory(shared));
  const shortcut = cli('pair', 'multi-root', shared);
  assert.equal(shortcut.status, 0, shortcut.stderr);
  assert.deepEqual(JSON.parse(shortcut.stdout).link, paired);
  const unmatched = cli('pair', 'unmatched', extra);
  assert.equal(unmatched.status, 1);
  assert.deepEqual(JSON.parse(unmatched.stderr).roots, [directory(extra).path]);
  assert.equal(JSON.parse(unmatched.stderr).code, 'PROJECT_MATCH_NOT_FOUND');
  const duplicateProjectId = randomUUID();
  writeFileSync(path.join(agProjectsDir, duplicateProjectId + '.json'), JSON.stringify({ id: duplicateProjectId,
    projectResources: { resources: [{ folderUri: pathToFileURL(shared).href }] } }));
  const ambiguous = cli('pair', 'ambiguous', shared);
  assert.equal(ambiguous.status, 1);
  const ambiguity = JSON.parse(ambiguous.stderr);
  assert.equal(ambiguity.code, 'PROJECT_MATCH_AMBIGUOUS');
  assert.deepEqual(new Set(ambiguity.candidates.map(candidate => candidate.antigravityProjectId)), new Set([projectId, duplicateProjectId]));
  const explicit = cli('pair', 'explicit', codexProjectId, projectId, shared);
  assert.equal(explicit.status, 0, explicit.stderr);
  const probe = cli('probe', paired.id);
  assert.equal(probe.status, 0, probe.stderr);
  const [chat] = JSON.parse(probe.stdout).chats.antigravity;
  assert.equal(chat.id, fixture.id);
  assert.deepEqual(chat.roots, [directory(shared).path, directory(extra).path].sort());

  const meta = { 'antigravity.google/conversation_id': fixture.id, 'antigravity.google/workspace_paths': [shared, deleted + path.sep] };
  assert.deepEqual(await desktop.source('antigravity', meta, paired, 'test-account'), {
    provider: 'antigravity', id: fixture.id, resultTurn: false
  });
  assert.equal((await desktop.read(paired, 'antigravity', fixture.id, 'test-account')).chat.id, fixture.id);
  await assert.rejects(desktop.source('antigravity', {
    ...meta, 'antigravity.google/workspace_paths': [shared, path.join(folder, 'invented')]
  }, paired, 'test-account'), { code: 'SENDER_UNVERIFIED' });
  await assert.rejects(desktop.source('antigravity', {
    ...meta, 'antigravity.google/workspace_paths': [extra, deleted]
  }, paired, 'test-account'), { code: 'SENDER_UNVERIFIED' });

  renameSync(shared, path.join(folder, 'original-shared'));
  assert.deepEqual((await desktop.list(paired, 'antigravity', 'test-account')).chats, []);
  await assert.rejects(desktop.source('antigravity', meta, paired, 'test-account'), { code: 'CHAT_OUT_OF_SCOPE' });
  const missingRoot = cli('probe', paired.id);
  assert.equal(missingRoot.status, 1);
  assert.equal(JSON.parse(missingRoot.stderr).code, 'ENOENT');
  mkdirSync(shared);
  const replacedRoot = cli('probe', paired.id);
  assert.equal(replacedRoot.status, 1);
  assert.equal(JSON.parse(replacedRoot.stderr).code, 'PROJECT_SCOPE_CHANGED');
});

test('workspace parsing requires an existing directory and rejects malformed and non-directory entries', t => {
  const folder = isolatedDirectory(t);
  const uri = pathToFileURL(folder);
  const file = path.join(folder, 'file.txt');
  writeFileSync(file, 'fixture');
  assert.throws(() => folderUris([pathToFileURL(path.join(folder, 'deleted'))]), { code: 'WORKSPACE_UNAVAILABLE' });
  assert.throws(() => folderUris([uri, pathToFileURL(file)]), { code: 'INVALID_DIRECTORY' });
  assert.throws(() => folderUris([uri, pathToFileURL(path.join(file, 'nested', 'missing'))]), { code: 'ENOTDIR' });
  assert.throws(() => folderUris([uri, pathToFileURL(path.parse(folder).root)]), { code: 'INVALID_DIRECTORY' });
  assert.throws(() => folderUris([uri, 'https://example.test/workspace']), { code: 'ERR_INVALID_URL_SCHEME' });
  assert.throws(() => workspaceFolder('relative/workspace'), { code: 'INVALID_DIRECTORY' });
});

function jobRequest(provider, id, returnMode = 'inline') {
  return { linkId: link.id, account: 'test-account', requestId: randomUUID(), returnMode,
    origin: { provider, id: randomUUID() }, target: { chatId: id }, prompt: 'test task' };
}

test('a transcript beyond 16 MiB supports source identity, recent pages, and incremental observation', async t => {
  const fixture = transcriptFixture(isolatedDirectory(t));
  const { home, id, file } = fixture;
  const receipt = returnMarker(randomUUID());
  const tool = line({ step_index: 1, type: 'TOOL_RESULT', content: 'x'.repeat(32 * 1024) });
  writeFileSync(file, line(user(0, `<USER_REQUEST>\n${receipt}\nDelivered result\n</USER_REQUEST>`)) + tool.repeat(520) +
    line(reply(2, 'before')) + line(reply(3, 'latest')));
  assert.ok(statSync(file).size > 16 * 1024 * 1024);
  const desktop = await antigravityDesktop(fixture, 64 * 1024);
  const meta = { 'antigravity.google/conversation_id': id, 'antigravity.google/workspace_paths': [here.path] };
  assert.deepEqual(await desktop.source('antigravity', meta, link, 'test-account'), { provider: 'antigravity', id, resultTurn: true });
  await assert.rejects(desktop.source('antigravity', { ...meta, 'antigravity.google/conversation_id': randomUUID() }, link),
    { code: 'CHAT_OUT_OF_SCOPE' });
  await assert.rejects(desktop.source('antigravity', { ...meta, 'antigravity.google/workspace_paths': [home] }, link),
    { code: 'SENDER_UNVERIFIED' });
  await assert.rejects(desktop.source('antigravity', { ...meta, 'antigravity.google/parent_conversation_id': randomUUID() }, link),
    { code: 'SENDER_UNVERIFIED' });
  const recent = await desktop.read(link, 'antigravity', id, 'test-account', { limit: 2 });
  assert.deepEqual(recent.messages.map(row => row.text), ['before', 'latest']);
  assert.match(recent.nextCursor, /^v1:/);
  appendFileSync(file, line(user(4, 'a newer input')));
  assert.equal((await desktop.source('antigravity', meta, link, 'test-account')).resultTurn, false);
  const older = await desktop.read(link, 'antigravity', id, 'test-account', { cursor: recent.nextCursor, limit: 2 });
  assert.deepEqual(older.messages.map(row => row.role), ['user']);
  assert.match(older.messages[0].text, /Delivered result/);
  assert.equal(older.nextCursor, null);
  const legacy = await desktop.read(link, 'antigravity', id, 'test-account', { cursor: '3', limit: 1 });
  assert.deepEqual(legacy.messages.map(row => row.text), ['before']);

  const marker = taskMarker(randomUUID());
  const baseline = desktop.transcriptBaseline(link, id);
  assert.equal(baseline.offset, statSync(file).size);
  assert.deepEqual(antigravityBaseline(randomUUID(), home), { offset: 0, identity: null });
  const input = line(user(5, marker));
  const final = Buffer.from(line(reply(6, '回答完整 🧪')));
  const split = final.indexOf(Buffer.from('🧪')) + 2;
  appendFileSync(file, Buffer.concat([Buffer.from(input), final.subarray(0, split)]));
  const waiting = await desktop.observe(link, 'antigravity', id, marker, 'test-account', undefined, baseline);
  assert.equal(waiting.outcome.state, 'running');
  assert.equal(waiting.idle, false);
  assert.equal(waiting.transcript.offset, baseline.offset + Buffer.byteLength(input));
  appendFileSync(file, final.subarray(split));
  const finished = await desktop.observe(link, 'antigravity', id, marker, 'test-account', '5', waiting.transcript);
  assert.deepEqual(finished.outcome, { state: 'completed', nativeTurnId: '5', result: '回答完整 🧪' });
  assert.equal(finished.transcript.offset, statSync(file).size);
});

test('incremental checkpoints discard pre-dispatch bytes, reset on truncate or replacement, and reject stale paging', t => {
  const { home, id, file } = transcriptFixture(isolatedDirectory(t));
  const marker = taskMarker(randomUUID());
  const preceding = line(user(0, marker)) + line(reply(1, 'old result'));
  writeFileSync(file, preceding + '{"step_index":2');
  const baseline = antigravityBaseline(id, home);
  assert.equal(baseline.skipPartial, true);
  appendFileSync(file, ',"type":"TOOL_RESULT"}\n' + line(user(3, marker)) + line(reply(4, 'fresh answer')));
  const first = observeAntigravityLog(id, home, marker, true, baseline);
  assert.deepEqual(first.result, { state: 'completed', nativeTurnId: '3', result: 'fresh answer' });
  const recent = antigravityPage(id, home, { limit: 1 });

  writeFileSync(file, line(user(0, 'new conversation history')));
  const afterTruncate = observeAntigravityLog(id, home, marker, true, first.transcript);
  assert.equal(afterTruncate.transcript.identity, first.transcript.identity);
  assert.ok(afterTruncate.transcript.offset < first.transcript.offset);
  assert.equal(afterTruncate.result, null);
  assert.throws(() => antigravityPage(id, home, { cursor: recent.nextCursor }), { code: 'INVALID_CURSOR' });

  writeFileSync(file, line(user(0, 'rewrite past previous offset')) + line(reply(1, 'x'.repeat(512))));
  const afterRegrow = observeAntigravityLog(id, home, marker, true, afterTruncate.transcript);
  assert.equal(afterRegrow.result, null);
  assert.equal(afterRegrow.transcript.offset, statSync(file).size);
  const replacement = path.join(path.dirname(file), 'replacement.jsonl');
  writeFileSync(replacement, line(user(0, marker)) + line(reply(1, 'replacement answer')));
  renameSync(replacement, file);
  const replaced = observeAntigravityLog(id, home, marker, true, afterRegrow.transcript);
  assert.notEqual(replaced.transcript.identity, afterRegrow.transcript.identity);
  assert.equal(replaced.result.result, 'replacement answer');
});

test('an oversized line cannot let a later human reply finish a marked execution', t => {
  const { home, id, file } = transcriptFixture(isolatedDirectory(t));
  const marker = taskMarker(randomUUID());
  writeFileSync(file, '');
  let checkpoint = antigravityBaseline(id, home);
  const budget = 256;
  appendFileSync(file, line(user(0, marker)) + line(reply(1, 'candidate before unreadable boundary')) +
    line(user(2, 'long human question'.repeat(50))) + line(reply(3, 'answer to the human')));
  let observation;
  let scans = 0;
  do {
    observation = observeAntigravityLog(id, home, marker, true, checkpoint, budget);
    assert.ok(observation.transcript.offset - checkpoint.offset <= budget);
    assert.equal(observation.result.state, 'running');
    checkpoint = observation.transcript;
    assert.ok(++scans < 10);
  } while (!observation.caughtUp);
  assert.equal(observation.result.active, false);
});

test('all Antigravity transcript readers reject a hard-linked backing file', t => {
  const { home, id, file } = transcriptFixture(isolatedDirectory(t));
  writeFileSync(file, line(user(0, 'test')));
  linkSync(file, path.join(path.dirname(file), 'other.jsonl'));
  assert.throws(() => antigravityBaseline(id, home), { code: 'HISTORY_PATH' });
  assert.throws(() => antigravityPage(id, home), { code: 'HISTORY_PATH' });
  assert.throws(() => observeAntigravityLog(id, home, taskMarker(randomUUID()), true), { code: 'HISTORY_PATH' });
});

test('a redirected Antigravity log directory cannot escape the transcript hierarchy', t => {
  const folder = isolatedDirectory(t);
  const { home, id, file } = transcriptFixture(folder);
  const outside = path.join(folder, 'outside-transcript.jsonl');
  writeFileSync(outside, line(user(0, 'outside the chat')));
  const realpath = realpathSync.native;
  t.mock.method(realpathSync, 'native', requested => requested === file ? outside : realpath(requested));
  assert.throws(() => antigravityBaseline(id, home), { code: 'HISTORY_PATH' });
  assert.throws(() => antigravityPage(id, home), { code: 'HISTORY_PATH' });
});

test('dispatch and notification persist the Antigravity baseline before native mutation', async t => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  const id = randomUUID();
  const original = store.submit(jobRequest('codex', id));
  const returnJob = store.submit(jobRequest('antigravity', randomUUID(), 'notify'));
  store.update(returnJob, 'completed', { returnState: 'pending', result: 'ready' });
  const baseline = { offset: 42, identity: '1:2' };
  const captured = [];
  const desktop = {
    validateLink: async () => {},
    transcriptBaseline(_link, chatId) { captured.push(chatId); return baseline; },
    async send(_link, provider, target) {
      assert.equal(provider, 'antigravity');
      if (target.chatId === id) assert.deepEqual(store.read(original.id).transcript, baseline);
      else assert.deepEqual(store.read(returnJob.id).returnTranscript, baseline);
      throw new Error('Receipt unavailable');
    },
    async observe(_link, _provider, target, _marker, _account, _turnId, checkpoint) {
      assert.ok([id, returnJob.origin.id].includes(target));
      assert.deepEqual(checkpoint, baseline);
      return { outcome: null, idle: false };
    }
  };
  await workOnce(store, desktop, link);
  assert.deepEqual(captured, [id, returnJob.origin.id]);
  assert.equal(store.read(original.id).state, 'delivery_unknown');
  assert.equal(store.read(returnJob.id).returnState, 'sending');
  const now = Math.max(store.read(original.id).retryAt, store.read(returnJob.id).retryAt);
  t.mock.method(Date, 'now', () => now);
  await workOnce(store, desktop, link);
  assert.equal(captured.length, 2);
});

test('Stop Hook writes scoped events and wakes reconciliation without attributing the human turn', async t => {
  let store;
  const folder = isolatedDirectory(t, () => store?.close());
  const fixture = transcriptFixture(folder);
  const { id, file } = fixture;
  writeFileSync(file, '');
  store = openStore(path.join(folder, 'bridge.sqlite'));
  store.addLink(link);
  const job = store.submit(jobRequest('codex', id));
  store.update(job, 'running', {
    targetChatId: id, retryAt: Date.now() + 60000, transcript: antigravityBaseline(id, fixture.home)
  });
  appendFileSync(file, line(user(0, taskMarker(job.id))) + line(user(1, 'manual follow-up')) + line(reply(2, 'human reply')));
  const env = { ...process.env, PROJECT_BRIDGE_STATE: folder };
  const event = {
    hookEventName: 'Stop', conversationId: id, workspacePaths: [here.path], fullyIdle: true, terminationReason: 'USER_CANCELED',
    executionNum: 0, continuationActive: false, transcriptPath: 'untrusted location', lastUserInput: 'do not store'
  };
  const emit = value => JSON.parse(execFileSync(process.execPath, [main, 'hook', 'stop', link.id], {
    env, input: JSON.stringify(value), encoding: 'utf8', windowsHide: true
  }));
  assert.deepEqual(emit({ ...event, workspacePaths: [path.join(folder, 'another-project')] }), { decision: 'stop' });
  assert.deepEqual(store.takeHookEvents(link.id), []);
  emit({ ...event, fullyIdle: false });
  assert.equal(store.hasIdleHook(link.id), false);
  const notIdle = store.takeHookEvents(link.id);
  assert.equal(notIdle.length, 1);
  assert.equal(notIdle[0].fully_idle, 0);
  assert.equal(notIdle[0].reason, 'USER_CANCELED');
  assert.equal(Object.hasOwn(notIdle[0], 'lastUserInput'), false);
  const desktop = await antigravityDesktop(fixture);
  let observations = 0;
  const workerDesktop = { ...desktop, validateLink: async () => {}, async observe(...args) {
    observations++;
    return desktop.observe(...args);
  } };
  await workOnce(store, workerDesktop, link);
  assert.equal(observations, 0);
  const waking = waitForStopHook(store, link.id);
  emit(event);
  assert.equal(store.hasIdleHook(link.id), true);
  await waking;
  await workOnce(store, workerDesktop, link);
  assert.equal(observations, 1);
  assert.equal(store.hasIdleHook(link.id), false);
  const current = store.read(job.id);
  assert.equal(current.state, 'running');
  assert.equal(current.nativeTurnId, '0');
  assert.equal(current.result, undefined);
  assert.ok(current.idleDeadline > Date.now());
});

test('Windows install preview emits an executable Stop hook and rejects a conflicting group', { skip: process.platform !== 'win32' }, t => {
  let store;
  const folder = isolatedDirectory(t, () => store?.close());
  const settings = path.join(folder, '.gemini', 'config');
  const hooksFile = path.join(settings, 'hooks.json');
  mkdirSync(settings, { recursive: true });
  store = openStore(path.join(folder, 'bridge.sqlite'));
  store.addLink(link);
  const env = { ...process.env, USERPROFILE: folder, PROJECT_BRIDGE_STATE: folder };
  const options = { env, encoding: 'utf8', windowsHide: true };
  const other = JSON.stringify({ custom: { Stop: [{ command: 'echo custom' }] } }) + '\n';
  writeFileSync(hooksFile, other);
  const plan = JSON.parse(execFileSync(process.execPath, [installer, link.id], options));
  assert.equal(plan.applied, false);
  assert.equal(plan.hook.file, hooksFile);
  assert.ok(plan.files.includes(hooksFile));
  assert.equal(readFileSync(hooksFile, 'utf8'), other);
  assert.equal(existsSync(path.join(folder, '.codex', 'config.toml')), false);
  const response = execSync(plan.hook.config.Stop[0].command, { ...options, input: JSON.stringify({
    hookEventName: 'Stop', conversationId: randomUUID(), workspacePaths: [here.path], fullyIdle: true, terminationReason: 'NO_TOOL_CALL'
  }) });
  assert.deepEqual(JSON.parse(response), { decision: 'stop' });
  assert.equal(store.takeHookEvents(link.id).length, 1);
  writeFileSync(hooksFile, JSON.stringify({ [plan.hook.name]: { Stop: [{ command: 'echo existing' }] } }));
  const conflict = spawnSync(process.execPath, [installer, link.id], options);
  assert.equal(conflict.status, 1);
  assert.match(conflict.stderr, /HOOK_CONFIG_CONFLICT/);
  const update = JSON.parse(execFileSync(process.execPath, [installer, link.id, '--update'], options));
  assert.equal(update.applied, false);
  assert.deepEqual(update.changes.find(change => change.file === hooksFile).fields, [plan.hook.name + '.Stop[0].command']);
  assert.match(readFileSync(hooksFile, 'utf8'), /echo existing/);
});
