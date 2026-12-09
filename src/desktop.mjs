import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { assertChatScope, codexChatLimit, codexChatWindowReached, directory, error, folderUris, must, sharedFolder, UUID, wslHost } from './config.mjs';
import { antigravityBaseline, antigravityLastInput, antigravityPage, codexResult, codexUserText, isReturn, observeAntigravityLog } from './transcript.mjs';
import { upstream } from './upstream.mjs';
import { antigravityLinuxParent, conversationApi, inferWslTransport } from './wsl.mjs';

const execute = promisify(execFile);
const skippedSources = new Set(['CLI', 'VSCODE', 'VISUAL_STUDIO', 'SDK', 'PYTHON_SDK'].map(name => `CORTEX_TRAJECTORY_SOURCE_${name}`));
const idleStatus = 'CASCADE_RUN_STATUS_IDLE';
const projectIdPattern = UUID;
const antigravityChatLimit = 100;
const codexObservationPages = 5;
const processEvidenceTtl = 45000;
const validPid = pid => Number.isSafeInteger(pid) && pid > 0 && pid <= 0x7fffffff;
const validStart = time => typeof time === 'string' && /^[1-9]\d{0,18}$/.test(time);

function boundedChat(row) {
  return { id: row.id, title: row.title, projectId: row.projectId, status: row.status, roots: row.roots };
}

function codexReceipt(chatId, result) {
  const firstTurn = result?.firstTurn;
  const turnId = result?.turnId ?? firstTurn?.id;
  const bound = result?.threadId === chatId && typeof turnId === 'string' && turnId.trim().length > 0 &&
    (firstTurn?.id === undefined || firstTurn.id === turnId);
  return { chatId, status: firstTurn?.status ?? result?.status, ...(bound ? { nativeTurnId: turnId } : {}) };
}

export function summarizeAntigravityRows(rows) {
  return rows.flatMap(row => {
    if (!UUID.test(row.conversation_id) || !UUID.test(row.project_id) || row.killed || skippedSources.has(row.source)) return [];
    let roots;
    try { roots = folderUris(row.workspace_uris); } catch { return []; }
    return [{ id: row.conversation_id, title: row.title, projectId: row.project_id, roots, status: row.not_fully_idle ? 'busy' : row.status }];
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
  run = execute, transcriptBytes } = {}) {
  const { native, accounts, codexSender, agConfig, processEvidence } = modules ?? await upstream().desktop();
  const relay = new native.NativeDesktopRelay({ socketPath: native.desktopTaskSocketPath(), accountSocketPath: native.accountRelaySocketPath() });
  const agHome = path.join(home, '.gemini');
  const confirmAgProcess = remoteDispatch ? () => antigravityLinuxParent(home)
    : createWindowsProcessGuard(options => processEvidence.readProcessAncestry(options), { run });

  function account() { return accounts.requireBridgeAccounts(accounts.readBridgeAccounts(), { providers: ['codex'] }).codex; }
  async function dispatch(operation, args, fingerprint = account(), options = {}) {
    const identity = { codex: fingerprint };
    const recheck = () => accounts.assertAccountIdentity(identity);
    recheck();
    if (remoteDispatch) {
      await options.check?.();
      const result = await remoteDispatch(operation, args, fingerprint, options);
      recheck();
      return result;
    }
    const response = await relay.requestDesktop(operation, args, {
      timeoutMs: options.timeoutMs ?? 10000, accountContext: identity, creationReceiptId: options.receiptId,
      beforeSend: async () => { recheck(); await options.check?.(); recheck(); }
    });
    recheck();
    return response.result;
  }

  async function agProject(id) {
    must(projectIdPattern.test(id), 'INVALID_PROJECT', 'An Antigravity project ID is required');
    const project = await agConfig.readAntigravityConfigurationJson(path.join(agHome, 'config', 'projects', `${id}.json`));
    must(project.id === id, 'PROJECT_SCOPE_CHANGED', 'Antigravity project identity changed');
    const uris = (project.projectResources?.resources ?? []).map(resource => resource.folderUri ?? resource.gitFolder?.folderUri).filter(Boolean);
    return { id, title: project.name, roots: uris.length ? folderUris(uris) : [] };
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
    must(link.codex.hostId === (remoteDispatch ? wslHost : 'local'), 'HOST_MISMATCH', 'The project link belongs to a different host');
    const [codex, antigravity] = await Promise.all([dispatch('list_projects', {}, fingerprint, { link }), agProject(link.antigravity.projectId)]);
    const matches = (codex.projects ?? []).filter(row => row.projectId === link.codex.projectId && row.hostId === link.codex.hostId && row.projectKind === (remoteDispatch ? 'remote' : 'local'));
    must(matches.length === 1, 'PROJECT_SCOPE_CHANGED', 'The saved Codex project is missing or ambiguous');
    const root = sharedFolder(link.root.path, [directory(matches[0].path).path], antigravity.roots);
    must(root.identity === link.root.identity, 'PROJECT_SCOPE_CHANGED', 'The original shared directory was replaced');
    return { codex: matches[0], antigravity };
  }

  function agChat(link, id) { return assertChatScope(link, 'antigravity', agRows('id', id, 2).rows[0]); }

  async function codexChat(link, id, fingerprint, options = {}) {
    const nativeChat = await dispatch('read_thread', { threadId: id, ...(remoteDispatch ? {} : { hostId: 'local' }), turnLimit: options.limit ?? 1,
      includeOutputs: true, maxOutputCharsPerItem: 16000, ...(options.cursor ? { cursor: options.cursor } : {}) }, fingerprint, { link });
    const row = nativeChat?.thread;
    must(row?.id === id && row.kind === 'codex' && row.hostId === link.codex.hostId && typeof row.cwd === 'string', 'CHAT_OUT_OF_SCOPE', 'An exact Codex Desktop chat on the paired host is required');
    const record = { ...row, roots: [directory(row.cwd).path], projectId: row.projectId ?? link.codex.projectId };
    assertChatScope(link, 'codex', record);
    return { ...nativeChat, thread: record };
  }

  async function source(provider, meta, link, fingerprint) {
    if (provider === 'antigravity') {
      await confirmAgProcess();
      const id = meta?.['antigravity.google/conversation_id'];
      const parent = meta?.['antigravity.google/parent_conversation_id'];
      const root = meta?.['antigravity.google/root_conversation_id'];
      must(typeof id === 'string' && UUID.test(id) && !parent && (!root || root === id), 'SENDER_UNVERIFIED', 'A root Antigravity Desktop chat is required');
      const row = agChat(link, id);
      const workspaces = meta['antigravity.google/workspace_paths'];
      if (workspaces !== undefined) {
        const paths = Array.isArray(workspaces) && workspaces.map(value => directory(value).path);
        must(paths && paths.includes(link.root.path) && paths.every(value => row.roots.includes(value)), 'SENDER_UNVERIFIED', 'Antigravity workspace metadata did not match the current desktop chat');
      }
      let lastInput;
      try { lastInput = antigravityLastInput(id, home, transcriptBytes); }
      catch (exception) { if (exception.code !== 'HISTORY_UNAVAILABLE') throw exception; }
      return { provider, id, resultTurn: typeof lastInput === 'string' && isReturn(lastInput) };
    }
    const inspect = id => codexChat(link, id, fingerprint);
    if (remoteDispatch) {
      const initial = codexSender.readCodexSenderContext(meta);
      must(initial.status === 'verified' || initial.requiresDesktopEvidence === true, 'SENDER_UNVERIFIED', initial.reason ?? 'Ubuntu sender metadata could not be verified');
      const live = await inspect(initial.threadId);
      const turn = live.turns?.[0];
      const current = codexSender.readCodexSenderContext(meta);
      must((current.status === 'verified' || current.requiresDesktopEvidence === true) &&
        current.threadId === initial.threadId && current.turnId === initial.turnId &&
        live.thread.hostId === link.codex.hostId && live.thread.status?.type === 'active' &&
        turn?.id === initial.turnId && turn.status === 'inProgress', 'SENDER_UNVERIFIED', 'The native Ubuntu host did not confirm the exact active turn');
      return { provider, id: initial.threadId, resultTurn: codexUserText(turn).some(isReturn) };
    }
    const identity = await codexSender.resolveCodexSenderContext(meta, { inspectDesktopTask: async id => {
      const data = await inspect(id);
      return { thread: data.thread, latestTurnId: data.turns?.[0]?.id };
    } });
    must(identity.status === 'verified' && directory(identity.cwd).path === link.root.path, 'SENDER_UNVERIFIED', identity.reason ?? 'Codex sender could not be verified');
    const state = await inspect(identity.threadId);
    return { provider, id: identity.threadId, resultTurn: codexUserText(state.turns?.find(turn => turn.id === identity.turnId)).some(isReturn) };
  }

  async function validateSidecar(link) {
    must(sidecarGuard && (remoteDispatch || process.env.ANTIGRAVITY_AGENTAPI_EXE) && process.env.ANTIGRAVITY_LS_ADDRESS,
      'ANTIGRAVITY_SIDECAR_REQUIRED', 'Open Antigravity with this project sidecar enabled');
    await sidecarGuard();
    const config = await agConfig.readAntigravityConfigurationJson(path.join(agHome, 'config', 'config.json'));
    const assignment = config.sidecars?.[`project-bridge-${link.id}`];
    must(assignment?.enabled === true && assignment.projectId === link.antigravity.projectId, 'SIDECAR_PROJECT_CHANGED', 'Sidecar is not assigned to the paired Antigravity project');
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
    if (remoteDispatch) {
      await validateSidecar(link);
      const result = await conversationApi('GetConversation', { conversationId: id });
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
    account, agProject, validateLink, source,
    transcriptBaseline(link, id) {
      agChat(link, id);
      return antigravityBaseline(id, home);
    },
    projects: fingerprint => dispatch('list_projects', {}, fingerprint),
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
    async send(link, provider, target, prompt, fingerprint, receiptId = randomUUID()) {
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
          const result = await dispatch('send_message_to_thread', { threadId: target.chatId, prompt }, fingerprint, { link, check: checkTarget, timeoutMs: 40000 });
          if (result?.status === 'outcome-unknown' || result?.firstTurn?.status === 'outcome-unknown' ||
              result?.success === false || result?.isError === true ||
              (result?.threadId !== undefined && result.threadId !== target.chatId)) {
            throw error('CODEX_DELIVERY_UNKNOWN', 'The native relay did not confirm delivery to the selected chat', 'unknown');
          }
          return codexReceipt(target.chatId, result);
        }
        const result = await dispatch('create_thread', { prompt, title: target.title, target: { type: 'project', projectId: link.codex.projectId,
          environment: { type: 'local' } } }, fingerprint, { link, check, receiptId, timeoutMs: 45000 });
        const chatId = result?.threadId;
        if (!UUID.test(chatId) || result.hostId !== link.codex.hostId || result.status === 'outcome-unknown' ||
            result.firstTurn?.status === 'outcome-unknown' || result.success === false || result.isError === true) {
          throw error('CODEX_CREATION_UNKNOWN', 'The relay did not confirm native chat creation', 'unknown');
        }
        return codexReceipt(chatId, result);
      }
      if (target.chatId) {
        await verifyAgNative(link, target.chatId);
        await check();
        await agCommand(link, 'send-message', target.chatId, prompt);
        return { chatId: target.chatId };
      }
      if (remoteDispatch) {
        await validateSidecar(link);
        const result = await conversationApi('CreateConversation', { projectId: link.antigravity.projectId, title: target.title, prompt: [{ text: prompt }] });
        const chat = result.conversation ?? result;
        if (!UUID.test(chat.id) || chat.metadata?.projectId !== link.antigravity.projectId) throw error('ANTIGRAVITY_CREATION_UNKNOWN', 'Conversation API did not confirm the paired project', 'unknown');
        return { chatId: chat.id };
      }
      const result = await agCommand(link, 'new-conversation', prompt);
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
        const idle = data.thread.status?.type === 'idle';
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
