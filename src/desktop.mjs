import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { assertChatScope, codexChatLimit, codexChatWindowReached, desktopSidecar, digest, directory, error, folderUris, must, sharedFolder, UUID, workspaceFolder, workspaceUris, wslHost } from './config.mjs';
import { antigravityBaseline, antigravityLastInput, antigravityPage, codexResult, codexUserText, isReturn, observeAntigravityLog } from './transcript.mjs';
import { upstream } from './upstream.mjs';
import { antigravityLinuxParent, conversationApi, inferWslTransport } from './wsl.mjs';
import { conversationRequest, followUpArgs } from './options.mjs';
import { warmCatalog } from './model-cache.mjs';
import { verifiedRejection } from './creation-failure.mjs';

const execute = promisify(execFile);
const skippedSources = new Set(['CLI', 'VSCODE', 'VISUAL_STUDIO', 'SDK', 'PYTHON_SDK'].map(name => `CORTEX_TRAJECTORY_SOURCE_${name}`));
const idleStatus = 'CASCADE_RUN_STATUS_IDLE';
const projectIdPattern = UUID;
const antigravityChatLimit = 100;
const codexObservationPages = 5;
// In 2.7.11 the relay can reconnect after the first third of its 30s
// deadline. A 10s caller timeout would discard the recovered read.
const relayReadTimeoutMs = 32000;
const processEvidenceTtl = 45000;
const validPid = pid => Number.isSafeInteger(pid) && pid > 0 && pid <= 0x7fffffff;
const validStart = time => typeof time === 'string' && /^[1-9]\d{0,18}$/.test(time);

function boundedChat(row) {
  return { id: row.id, title: row.title, projectId: row.projectId, status: row.status, roots: row.roots };
}

function selectProject(matches, roots, candidates, missingMessage) {
  if (matches.length === 1) return matches[0];
  const fault = matches.length === 0
    ? { code: 'PROJECT_MATCH_NOT_FOUND', message: missingMessage, details: { roots } }
    : { code: 'PROJECT_MATCH_AMBIGUOUS', message: 'Several projects match the shared folder', details: { candidates } };
  throw Object.assign(error(fault.code, fault.message, 'not_sent'), fault.details);
}

function makeLink(id, root, codex, antigravityProjectId) {
  const codexIdentity = { projectId: codex.projectId, hostId: codex.hostId };
  const savedPath = codex.projectKind === 'remote' && codex.path !== root.path ? { savedPath: codex.path } : {};
  const link = { id, root, codex: { ...codexIdentity, ...savedPath }, antigravity: { projectId: antigravityProjectId } };
  if (id !== undefined) return link;
  return { ...link, id: `auto-${digest([root, codexIdentity, link.antigravity]).slice(0, 16)}`, dynamic: true };
}

const projectCandidate = (root, codex, antigravityProjectId) => ({ root: root.path, codexProjectId: codex.projectId,
  codexLabel: codex.label, antigravityProjectId });

function codexReceipt(chatId, result) {
  const firstTurn = result?.firstTurn;
  const turnId = result?.turnId ?? firstTurn?.id;
  const bound = result?.threadId === chatId && typeof turnId === 'string' && turnId.trim().length > 0 &&
    (firstTurn?.id === undefined || firstTurn.id === turnId);
  return { chatId, status: firstTurn?.status ?? result?.status, ...(bound ? { nativeTurnId: turnId } : {}) };
}

function codexModelSettings({ model, effort }) {
  return { ...(model === undefined ? {} : { model }), ...(effort === undefined ? {} : { thinking: effort }) };
}

function codexCreationArgs(link, target, prompt, options) {
  return { prompt, title: target.title, target: { type: 'project', projectId: link.codex.projectId,
    environment: { type: 'local' } }, ...codexModelSettings(options) };
}

function codexCreationReceipt(link, result) {
  const chatId = result?.threadId;
  if (!UUID.test(chatId) || result.hostId !== link.codex.hostId || result.status === 'outcome-unknown' ||
      result.firstTurn?.status === 'outcome-unknown' || result.success === false || result.isError === true) {
    throw error('CODEX_CREATION_UNKNOWN', 'The relay did not confirm native chat creation', 'unknown');
  }
  return codexReceipt(chatId, result);
}

export function summarizeAntigravityRows(rows) {
  return rows.flatMap(row => {
    if (!UUID.test(row.conversation_id) || !UUID.test(row.project_id) || row.killed || skippedSources.has(row.source)) return [];
    let workspace;
    try { workspace = workspaceUris(row.workspace_uris); } catch { return []; }
    return [{ id: row.conversation_id, title: row.title, projectId: row.project_id, roots: workspace.roots,
      ...(workspace.missingRoots.length ? { missingRoots: workspace.missingRoots } : {}), status: row.not_fully_idle ? 'busy' : row.status }];
  });
}

export function createWindowsProcessGuard(readAncestry, {
  run = execute, getParentPid = () => process.ppid, clock = () => performance.now()
} = {}) {
  const shell = path.win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  let verified;
  async function inspect(ids, includePaths) {
    const script = `
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$ids = @(${ids.join(',')})
function Read-ProcessEvidence([bool] $includePath) {
  Get-Process -Id $ids -ErrorAction SilentlyContinue | ForEach-Object {
    try {
      $p = $_
      $started = $p.StartTime.ToFileTimeUtc().ToString([Globalization.CultureInfo]::InvariantCulture)
      $image = if ($includePath) { $p.Path } else { $null }
      if (-not $p.HasExited) { [pscustomobject]@{ pid = $p.Id; processStart = $started; image = $image } }
    } catch { }
  }
}
${includePaths
    ? '$images = @(Read-ProcessEvidence $true); @{ images = $images; live = @(Read-ProcessEvidence $false) } | ConvertTo-Json -Compress'
    : '@{ live = @(Read-ProcessEvidence $false) } | ConvertTo-Json -Compress'}
`;
    const { stdout } = await run(shell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      { windowsHide: true, timeout: 7000, maxBuffer: 16384 });
    const result = JSON.parse(stdout);
    return { live: new Map(result.live.map(row => [row.pid, row])),
      images: includePaths ? new Map(result.images.map(row => [row.pid, row])) : undefined };
  }
  const sameInstances = (ancestry, actual) => ancestry.every(row => actual.get(row.pid)?.processStart === row.processStart);

  return async () => {
    const parentPid = getParentPid();
    try {
      must(validPid(parentPid), 'SENDER_UNVERIFIED', 'Antigravity host ancestry is unavailable');
      if (verified?.parentPid === parentPid && clock() < verified.expiresAt) {
        const cached = verified;
        const { live } = await inspect(cached.ancestry.map(row => row.pid), false);
        if (getParentPid() === parentPid && clock() < cached.expiresAt && sameInstances(cached.ancestry, live)) return;
      }
      verified = undefined;
      const ancestry = await readAncestry({ parentPid });
      must(Array.isArray(ancestry) && ancestry.length <= 8 && ancestry[0]?.pid === parentPid &&
        ancestry.every((row, index) => validPid(row.pid) && validStart(row.processStart) &&
          (index === 0 || row.pid === ancestry[index - 1].parentPid)) &&
        new Set(ancestry.map(row => row.pid)).size === ancestry.length,
      'SENDER_UNVERIFIED', 'Antigravity host ancestry is invalid');
      const { images, live } = await inspect([...ancestry.map(row => row.pid), process.pid], true);
      const childStart = live.get(process.pid)?.processStart;
      // Windows records the parent PID at creation. Matching every creation time
      // across both snapshots also rules out PID reuse while resolving images.
      must(getParentPid() === parentPid && sameInstances(ancestry, images) && sameInstances(ancestry, live) &&
        validStart(childStart) && BigInt(ancestry[0].processStart) <= BigInt(childStart),
      'SENDER_UNVERIFIED', 'Antigravity host ancestry changed');
      const programs = ancestry.map(row => images.get(row.pid)?.image?.toLowerCase() ?? '');
      const languageServer = programs.findIndex(file => file.endsWith('\\resources\\bin\\language_server.exe'));
      const app = languageServer < 0 ? null : programs[languageServer].replace(/\\resources\\bin\\language_server\.exe$/, '\\antigravity.exe');
      must(app && programs.indexOf(app) > languageServer, 'SENDER_UNVERIFIED', 'This process was not launched by the Antigravity Desktop language server');
      verified = { parentPid, ancestry, expiresAt: clock() + processEvidenceTtl };
    } catch (cause) {
      verified = undefined;
      if (cause?.code === 'SENDER_UNVERIFIED') throw cause;
      throw error('SENDER_UNVERIFIED', 'Antigravity host ancestry is unavailable', 'not_sent');
    }
  };
}

export async function createDesktop({ home = homedir(), modules, sidecarGuard, remoteDispatch = inferWslTransport(),
  run = execute, transcriptBytes, globalWorker = false, conversation = conversationApi,
  warmModels = warmCatalog } = {}) {
  const { native, creationReceipts, accounts, codexSender, agConfig, processEvidence } = modules ?? await upstream().desktop();
  const relay = new native.NativeDesktopRelay({ socketPath: native.desktopTaskSocketPath(), accountSocketPath: native.accountRelaySocketPath() });
  const agHome = path.join(home, '.gemini');
  const agProjectDirectory = path.join(agHome, 'config', 'projects');
  const hostId = remoteDispatch ? wslHost : 'local';
  const projectKind = remoteDispatch ? 'remote' : 'local';
  const confirmAgProcess = remoteDispatch ? () => antigravityLinuxParent(home)
    : createWindowsProcessGuard(options => processEvidence.readProcessAncestry(options), { run });

  function account() { return accounts.requireBridgeAccounts(accounts.readBridgeAccounts(), { providers: ['codex'] }).codex; }
  async function dispatch(operation, args, fingerprint = account(), options = {}) {
    const identity = { codex: fingerprint };
    const recheck = () => accounts.assertAccountIdentity(identity);
    const verifyReply = result => {
      try { recheck(); }
      catch (exception) {
        if (['create_thread', 'send_message_to_thread'].includes(operation)) {
          throw error(exception.code, 'The Codex account could not be reverified after dispatch', 'unknown');
        }
        throw exception;
      }
      return result;
    };
    recheck();
    if (remoteDispatch) {
      await options.check?.();
      return verifyReply(await remoteDispatch(operation, args, fingerprint, options));
    }
    const recoverableRead = operation === 'list_projects' || operation === 'read_thread';
    const response = await relay.requestDesktop(operation, args, {
      timeoutMs: options.timeoutMs ?? (recoverableRead ? relayReadTimeoutMs : 10000),
      accountContext: identity, creationReceiptId: options.receiptId,
      beforeSend: async () => { recheck(); await options.check?.(); recheck(); }
    });
    return verifyReply(response.result);
  }

  async function agProject(id) {
    must(projectIdPattern.test(id), 'INVALID_PROJECT', 'An Antigravity project ID is required');
    const project = await agConfig.readAntigravityConfigurationJson(path.join(agProjectDirectory, `${id}.json`));
    must(project.id === id, 'PROJECT_SCOPE_CHANGED', 'Antigravity project identity changed');
    const uris = (project.projectResources?.resources ?? []).map(resource => resource.folderUri ?? resource.gitFolder?.folderUri).filter(Boolean);
    const sidecarId = project.sidecar?.sidecarId;
    const generatedSidecar = typeof sidecarId === 'string' && project.name === sidecarId;
    return { id, title: project.name, roots: uris.length ? folderUris(uris) : [], generatedSidecar };
  }

  const projects = fingerprint => dispatch('list_projects', {}, fingerprint);
  const onHost = row => row.hostId === hostId && row.projectKind === projectKind;

  async function matchingCodexProjects(roots, fingerprint, projectId) {
    const identities = new Map(roots.map(root => [root.path, root.identity]));
    const inventory = await projects(fingerprint);
    return (inventory.projects ?? []).flatMap(codex => {
      if (!onHost(codex) || !UUID.test(codex.projectId) || (projectId && codex.projectId !== projectId)) return [];
      try {
        const root = directory(codex.path);
        return identities.get(root.path) === root.identity ? [{ root, codex }] : [];
      } catch (exception) {
        if (!['ENOENT', 'ENOTDIR', 'INVALID_DIRECTORY'].includes(exception.code)) throw exception;
        return [];
      }
    });
  }

  async function matchingAgProjects(root) {
    let entries;
    try { entries = await readdir(agProjectDirectory, { withFileTypes: true }); }
    catch (exception) {
      if (exception.code === 'ENOENT') return [];
      throw exception;
    }
    const matches = [];
    for (const entry of entries) {
      const id = path.basename(entry.name, '.json');
      if (!entry.isFile() || entry.name !== `${id}.json` || !UUID.test(id)) continue;
      try {
        const project = await agProject(id);
        if (!project.generatedSidecar && project.roots.includes(root.path)) matches.push(project);
      } catch (exception) {
        if (!['ENOENT', 'WORKSPACE_UNAVAILABLE'].includes(exception.code)) throw exception;
      }
    }
    return matches;
  }

  async function matchPair(root, fingerprint, { id, codexProjectId } = {}) {
    const [codexMatches, agMatches] = await Promise.all([matchingCodexProjects([root], fingerprint, codexProjectId), matchingAgProjects(root)]);
    const matches = codexMatches.flatMap(({ codex }) => agMatches.map(ag => ({ codex, ag })));
    const { codex, ag } = selectProject(matches, [root.path], matches.map(match => projectCandidate(root, match.codex, match.ag.id)),
      'Both desktops must have a saved project for the shared folder');
    return makeLink(id, root, codex, ag.id);
  }

  function agRows(filter, value, limit) {
    const db = new DatabaseSync(path.join(agHome, 'antigravity', 'conversation_summaries.db'), { readOnly: true, timeout: 3000 });
    try {
      const field = filter === 'id' ? 'conversation_id' : 'project_id';
      const rows = db.prepare(`SELECT conversation_id,title,workspace_uris,project_id,status,not_fully_idle,killed,source
        FROM conversation_summaries WHERE app_data_dir = ? AND ${field} = ? ORDER BY last_modified_time DESC LIMIT ?`).all('antigravity', value, limit);
      return { rows: summarizeAntigravityRows(rows), truncated: rows.length >= limit };
    } finally { db.close(); }
  }

  async function validateLink(link, fingerprint = account()) {
    must(link.codex.hostId === hostId, 'HOST_MISMATCH', 'The project link belongs to a different host');
    if (link.dynamic) {
      const expected = makeLink(undefined, link.root, link.codex, link.antigravity.projectId);
      must(link.id === expected.id, 'PROJECT_SCOPE_CHANGED', 'The automatic route identity changed');
    }
    let codex, antigravity;
    try {
      [codex, antigravity] = await Promise.all([dispatch('list_projects', {}, fingerprint, { link }), agProject(link.antigravity.projectId)]);
    } catch (cause) {
      if (link.dynamic && ['ENOENT', 'WORKSPACE_UNAVAILABLE'].includes(cause.code)) {
        throw error('PROJECT_SCOPE_CHANGED', 'The original shared project is no longer available', 'not_sent');
      }
      throw cause;
    }
    const matches = (codex.projects ?? []).filter(row => row.projectId === link.codex.projectId && onHost(row));
    must(matches.length === 1, 'PROJECT_SCOPE_CHANGED', 'The saved Codex project is missing or ambiguous');
    must(!link.dynamic || !antigravity.generatedSidecar, 'PROJECT_SCOPE_CHANGED', 'A generated Sidecar cannot be a destination');
    const root = sharedFolder(link.root.path, [directory(matches[0].path).path], antigravity.roots);
    must(root.identity === link.root.identity, 'PROJECT_SCOPE_CHANGED', 'The original shared directory was replaced');
    return { codex: matches[0], antigravity };
  }

  function agChat(link, id) { return assertChatScope(link, 'antigravity', agRows('id', id, 2).rows[0]); }

  async function readCodexThread(link, id, fingerprint, options = {}) {
    const nativeChat = await dispatch('read_thread', { threadId: id, ...(remoteDispatch ? {} : { hostId: 'local' }), turnLimit: options.limit ?? 1,
      includeOutputs: options.includeOutputs ?? true, maxOutputCharsPerItem: 16000, ...(options.cursor ? { cursor: options.cursor } : {}) }, fingerprint, { link });
    const row = nativeChat?.thread;
    must(row?.id === id && row.kind === 'codex' && row.hostId === (link?.codex.hostId ?? hostId) && typeof row.cwd === 'string',
      'CHAT_OUT_OF_SCOPE', 'An exact Codex Desktop chat on this host is required');
    return nativeChat;
  }

  async function codexChat(link, id, fingerprint, options) {
    const nativeChat = await readCodexThread(link, id, fingerprint, options);
    const row = nativeChat.thread;
    const record = { ...row, roots: [directory(row.cwd).path], projectId: row.projectId ?? link.codex.projectId };
    assertChatScope(link, 'codex', record);
    return { ...nativeChat, thread: record };
  }

  async function readAgSource(meta, link) {
    await confirmAgProcess();
    const id = meta?.['antigravity.google/conversation_id'];
    const parent = meta?.['antigravity.google/parent_conversation_id'];
    const root = meta?.['antigravity.google/root_conversation_id'];
    must(typeof id === 'string' && UUID.test(id) && !parent && (!root || root === id), 'SENDER_UNVERIFIED', 'A root Antigravity Desktop chat is required');
    const row = link ? agChat(link, id) : agRows('id', id, 2).rows[0];
    must(row, 'SENDER_UNVERIFIED', 'The Antigravity chat has no verified workspace');
    const workspaces = meta['antigravity.google/workspace_paths'];
    let folders;
    if (workspaces !== undefined) {
      folders = Array.isArray(workspaces) && workspaces.map(workspaceFolder);
      must(folders && folders.every(folder => folder.exists ? row.roots.includes(folder.path) : row.missingRoots?.includes(folder.path)),
        'SENDER_UNVERIFIED', 'Antigravity workspace metadata did not match the current desktop chat');
    }
    return { row, folders };
  }

  function agOrigin({ row, folders }, link) {
    must(!folders || folders.some(folder => folder.exists && folder.path === link.root.path),
      'SENDER_UNVERIFIED', 'Antigravity workspace metadata did not include the shared folder');
    let lastInput;
    try { lastInput = antigravityLastInput(row.id, home, transcriptBytes); }
    catch (exception) { if (exception.code !== 'HISTORY_UNAVAILABLE') throw exception; }
    return { provider: 'antigravity', id: row.id, resultTurn: typeof lastInput === 'string' && isReturn(lastInput) };
  }

  async function readCodexSource(meta, link, fingerprint) {
    const inspect = id => link ? codexChat(link, id, fingerprint) : readCodexThread(null, id, fingerprint, { includeOutputs: !remoteDispatch });
    if (remoteDispatch) {
      const initial = codexSender.readCodexSenderContext(meta);
      must(initial.status === 'verified' || initial.requiresDesktopEvidence === true, 'SENDER_UNVERIFIED', initial.reason ?? 'Ubuntu sender metadata could not be verified');
      const live = await inspect(initial.threadId);
      const turn = live.turns?.[0];
      const current = codexSender.readCodexSenderContext(meta);
      must((current.status === 'verified' || current.requiresDesktopEvidence === true) &&
        current.threadId === initial.threadId && current.turnId === initial.turnId &&
        live.thread.status?.type === 'active' &&
        turn?.id === initial.turnId && turn.status === 'inProgress', 'SENDER_UNVERIFIED', 'The native Ubuntu host did not confirm the exact active turn');
      return { thread: live.thread, origin: { provider: 'codex', id: initial.threadId, resultTurn: codexUserText(turn).some(isReturn) } };
    }
    const identity = await codexSender.resolveCodexSenderContext(meta, { inspectDesktopTask: async id => {
      const data = await inspect(id);
      return { thread: data.thread, latestTurnId: data.turns?.[0]?.id };
    } });
    must(identity.status === 'verified' && (!link || directory(identity.cwd).path === link.root.path),
      'SENDER_UNVERIFIED', identity.reason ?? 'Codex sender could not be verified');
    const state = await inspect(identity.threadId);
    if (!link) must(directory(identity.cwd).path === directory(state.thread.cwd).path,
      'SENDER_UNVERIFIED', 'The native Codex chat workspace differs from the sender context');
    return { thread: state.thread, origin: { provider: 'codex', id: identity.threadId,
      resultTurn: codexUserText(state.turns?.find(turn => turn.id === identity.turnId)).some(isReturn) } };
  }

  async function source(provider, meta, link, fingerprint) {
    if (provider === 'antigravity') return agOrigin(await readAgSource(meta, link), link);
    return (await readCodexSource(meta, link, fingerprint)).origin;
  }

  async function resolveSource(provider, meta, fingerprint, selected) {
    if (provider === 'antigravity') {
      const verified = await readAgSource(meta);
      const { row, folders } = verified;
      const activeRoots = folders ? [...new Set(folders.filter(folder => folder.exists).map(folder => folder.path))] : row.roots;
      must(activeRoots.length > 0, 'SENDER_UNVERIFIED', 'The Antigravity chat has no active workspace folders');
      const root = selected === undefined ? null : directory(selected);
      must(!root || activeRoots.includes(root.path), 'CHAT_OUT_OF_SCOPE', 'The selected folder is outside the active Antigravity workspace');
      const roots = root ? [root.path] : activeRoots;
      const candidates = await matchingCodexProjects(root ? [root] : roots.map(directory), fingerprint);
      const match = selectProject(candidates, roots, candidates.map(candidate => projectCandidate(candidate.root, candidate.codex, row.projectId)),
        'Codex Desktop has no saved project for the Antigravity source folders');
      const link = makeLink(undefined, match.root, match.codex, row.projectId);
      return { link, origin: agOrigin(verified, link) };
    }
    const { thread, origin } = await readCodexSource(meta, null, fingerprint);
    const root = directory(thread.cwd);
    must(selected === undefined || directory(selected).path === root.path, 'CHAT_OUT_OF_SCOPE', 'The selected folder differs from the source Codex workspace');
    const link = await matchPair(root, fingerprint, { codexProjectId: thread.projectId });
    return { link, origin: remoteDispatch ? await source(provider, meta, link, fingerprint) : origin };
  }

  async function validateSidecar(link) {
    must(sidecarGuard && (remoteDispatch || process.env.ANTIGRAVITY_AGENTAPI_EXE) && process.env.ANTIGRAVITY_LS_ADDRESS,
      'ANTIGRAVITY_SIDECAR_REQUIRED', 'Open Antigravity with this project sidecar enabled');
    await sidecarGuard();
    const config = await agConfig.readAntigravityConfigurationJson(path.join(agHome, 'config', 'config.json'));
    const assignment = config.sidecars?.[globalWorker ? desktopSidecar : `project-bridge-${link.id}`];
    must(assignment?.enabled === true && (globalWorker ? link.dynamic : assignment.projectId === link.antigravity.projectId),
      'SIDECAR_PROJECT_CHANGED', 'Sidecar is disabled or not assigned to this route');
  }

  async function agCommand(link, operation, ...args) {
    await validateSidecar(link);
    const executable = remoteDispatch ? antigravityLinuxParent(home).binary : realpathSync.native(process.env.ANTIGRAVITY_AGENTAPI_EXE);
    must(path.basename(executable).toLowerCase() === (remoteDispatch ? 'language_server' : 'language_server.exe'), 'AGENTAPI_PATH', 'Antigravity provided an unsupported Agent API executable');
    const mutation = operation !== 'get-conversation-metadata';
    try {
      const { stdout } = await execute(executable, ['agentapi', operation, ...args], { encoding: 'utf8', timeout: 30000, maxBuffer: 1024 * 1024, windowsHide: true });
      const result = JSON.parse(stdout);
      if (!result || result.error || result.success === false) throw new Error('Request rejected');
      return result;
    } catch { throw error('ANTIGRAVITY_NATIVE_REQUEST', 'The Antigravity Agent API did not confirm the request', mutation ? 'unknown' : 'not_sent'); }
  }

  async function verifyAgNative(link, id) {
    const before = agChat(link, id);
    must(before.status === idleStatus, 'TARGET_BUSY', 'The Antigravity target is busy');
    if (globalWorker || remoteDispatch) {
      await validateSidecar(link);
      const result = await conversation('GetConversation', { conversationId: id });
      const chat = result.conversation ?? result;
      must(chat.id === id && chat.metadata?.projectId === link.antigravity.projectId, 'CHAT_OUT_OF_SCOPE', 'The Antigravity API reported a different project');
      must(chat.state?.runState === 'RUN_STATE_IDLE', 'TARGET_BUSY', 'The Antigravity target became busy');
      return;
    }
    const result = await agCommand(link, 'get-conversation-metadata', id);
    const meta = result.metadata ?? result.response?.conversationMetadata?.metadata ?? result.response?.conversation_metadata?.metadata ?? result.payload?.conversationMetadata?.metadata ?? result.payload?.conversation_metadata?.metadata ?? result.conversationMetadata?.metadata ?? result.conversation_metadata?.metadata;
    must(meta && (meta.projectId ?? meta.project_id) === link.antigravity.projectId && folderUris(meta.workspaceUris ?? meta.workspace_uris).includes(link.root.path), 'CHAT_OUT_OF_SCOPE', 'The Antigravity Agent API returned a different project');
    must(agChat(link, id).status === idleStatus, 'TARGET_BUSY', 'The Antigravity target became busy');
  }

  return {
    account, agProject, validateLink, source, resolveSource, matchPair, projects,
    transcriptBaseline(link, id) {
      agChat(link, id);
      return antigravityBaseline(id, home);
    },
    async list(link, provider, fingerprint) {
      if (provider === 'antigravity') {
        const { rows, truncated } = agRows('project', link.antigravity.projectId, antigravityChatLimit);
        return { chats: rows.filter(row => row.roots.includes(link.root.path)).map(boundedChat), truncated, limit: antigravityChatLimit };
      }
      const inventory = await dispatch('list_threads', { limit: codexChatLimit }, fingerprint, { link });
      const rows = [...(inventory.pinnedThreads ?? []), ...(inventory.threads ?? [])];
      const chats = [...new Map(rows.flatMap(row => {
        if (row.kind !== 'codex' || row.hostId !== link.codex.hostId || row.projectId !== link.codex.projectId || typeof row.cwd !== 'string') return [];
        try { return directory(row.cwd).path === link.root.path ? [[row.id, boundedChat({ ...row, roots: [link.root.path] })]] : []; }
        catch { return []; }
      })).values()];
      return { chats, truncated: codexChatWindowReached(inventory), limit: codexChatLimit };
    },
    async read(link, provider, id, fingerprint, options = {}) {
      if (provider === 'codex') {
        const data = await codexChat(link, id, fingerprint, options);
        return { chat: boundedChat(data.thread), nextCursor: data.page?.nextCursor ?? null, turns: data.turns?.map(turn => ({
          id: turn.id, status: turn.status, messages: [...codexUserText(turn).map(text => ({ role: 'user', text })),
            ...(turn.items ?? []).filter(item => item.type === 'agentMessage' && typeof item.text === 'string').map(item => ({ role: 'assistant', text: item.text, phase: item.phase }))]
        })) ?? [] };
      }
      const chat = agChat(link, id);
      return { chat: boundedChat(chat), ...antigravityPage(id, home, { ...options, maxRecordBytes: transcriptBytes }) };
    },
    creationRequestHash(link, target, prompt, options) {
      return creationReceipts.creationRequestHash(codexCreationArgs(link, target, prompt, options));
    },
    async creationReceipt(link, receiptId, requestHash, fingerprint) {
      const args = { receiptId, requestHash };
      let receipt;
      try { receipt = await dispatch('get_creation_receipt', args, fingerprint, { link }); }
      catch (exception) {
        if (remoteDispatch) throw exception;
        receipt = verifiedRejection(exception, native, creationReceipts, fingerprint, args, link.codex.projectId);
        if (!receipt) throw exception;
        accounts.assertAccountIdentity({ codex: fingerprint });
      }
      if (receipt?.status !== 'completed') return receipt;
      const binding = codexCreationReceipt(link, receipt.result);
      // The Windows gateway has already scoped the returned chat for WSL callers.
      if (!remoteDispatch) await codexChat(link, binding.chatId, fingerprint, { includeOutputs: false });
      return { ...binding, status: 'completed' };
    },
    async send(link, provider, target, prompt, fingerprint, receiptId = randomUUID(), options = {}) {
      const check = () => validateLink(link, fingerprint);
      await check();
      if (provider === 'codex') {
        if (target.chatId) {
          const checkTarget = async () => {
            await check();
            const { thread } = await codexChat(link, target.chatId, fingerprint);
            must(['idle', 'notLoaded'].includes(thread.status?.type), 'TARGET_BUSY', 'The Codex target is busy');
          };
          await checkTarget();
          const result = await dispatch('send_message_to_thread', { threadId: target.chatId, prompt, ...codexModelSettings(options) },
            fingerprint, { link, check: checkTarget, timeoutMs: 40000 });
          if (result?.status === 'outcome-unknown' || result?.firstTurn?.status === 'outcome-unknown' ||
              result?.success === false || result?.isError === true ||
              (result?.threadId !== undefined && result.threadId !== target.chatId)) {
            throw error('CODEX_DELIVERY_UNKNOWN', 'The native relay did not confirm delivery to the selected chat', 'unknown');
          }
          return codexReceipt(target.chatId, result);
        }
        if (options.model && warmModels) await warmModels();
        const result = await dispatch('create_thread', codexCreationArgs(link, target, prompt, options),
          fingerprint, { link, check, receiptId, timeoutMs: 45000 });
        return codexCreationReceipt(link, result);
      }
      if (target.chatId) {
        await verifyAgNative(link, target.chatId);
        await check();
        await agCommand(link, ...followUpArgs(target.chatId, prompt, options.model));
        return { chatId: target.chatId };
      }
      if (globalWorker || remoteDispatch) {
        await validateSidecar(link);
        const result = await conversation('CreateConversation', conversationRequest(link, target, prompt, options.model));
        const chat = result.conversation ?? result;
        if (!UUID.test(chat.id) || chat.metadata?.projectId !== link.antigravity.projectId) throw error('ANTIGRAVITY_CREATION_UNKNOWN', 'Conversation API did not confirm the paired project', 'unknown');
        return { chatId: chat.id };
      }
      const result = await agCommand(link, 'new-conversation', '--title=' + target.title,
        ...(options.model ? ['--model=' + options.model] : []), prompt);
      const id = result.conversationId ?? result.conversation_id ?? result.response?.conversationId ?? result.response?.conversation_id ?? result.payload?.conversationId ?? result.payload?.conversation_id;
      if (!UUID.test(id)) throw error('ANTIGRAVITY_CREATION_UNKNOWN', 'Agent API did not return a confirmed chat ID', 'unknown');
      return { chatId: id };
    },
    async observe(link, provider, id, marker, fingerprint, nativeTurnId, previousTranscript) {
      if (provider === 'codex') {
        const data = await codexChat(link, id, fingerprint, { limit: 5 });
        let outcome = codexResult(data.turns ?? [], marker, nativeTurnId);
        let cursor = data.page?.nextCursor;
        const visited = new Set();
        while (nativeTurnId && !outcome && cursor && !visited.has(cursor) && visited.size < codexObservationPages - 1) {
          visited.add(cursor);
          const page = await codexChat(link, id, fingerprint, { limit: 5, cursor });
          outcome = codexResult(page.turns ?? [], marker, nativeTurnId);
          cursor = page.page?.nextCursor;
        }
        const latest = data.turns?.[0];
        const idle = ['idle', 'notLoaded'].includes(data.thread.status?.type);
        const active = Boolean(outcome?.state === 'running' && latest?.id === outcome.nativeTurnId &&
          latest.status === 'inProgress' && data.thread.status?.type === 'active');
        if (active && data.thread.status.activeFlags?.some(flag => ['waitingOnApproval', 'waitingOnUserInput'].includes(flag))) {
          outcome.state = 'needs_input';
        }
        return { outcome, idle, active };
      }
      const row = agChat(link, id);
      const idle = row.status === idleStatus;
      const { transcript, caughtUp, result } = observeAntigravityLog(id, home, marker, idle, previousTranscript, transcriptBytes);
      if (!result) return { outcome: null, idle: idle && caughtUp, active: false, transcript };
      const { active = false, ...outcome } = result;
      return { outcome, idle: idle && caughtUp, active, transcript };
    }
  };
}
