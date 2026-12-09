import { readFileSync } from 'node:fs';
import path from 'node:path';
import { codexChatLimit, codexChatWindowReached, error, must, UUID } from './config.mjs';
import { upstream } from './upstream.mjs';

// WSL launches this helper via Windows interop. The existing companion keeps
// its account binding and Codex Desktop keeps ownership of the remote turn.
try {
  const input = JSON.parse(readFileSync(0, 'utf8'));
  const operation = process.argv[2] ?? 'create_thread';
  const args = input.args ?? input;
  must(process.platform === 'win32' && UUID.test(input.projectId) && /^remote-wsl:[\w.-]+$/.test(input.hostId) &&
    path.posix.isAbsolute(input.root) && ['list_projects', 'list_threads', 'read_thread', 'create_thread', 'send_message_to_thread'].includes(operation),
  'INVALID_WSL_REQUEST', 'Expected an allowlisted request for an exact Ubuntu project');
  const { native, accounts } = await upstream().relay();
  const accountContext = accounts.requireBridgeAccounts(accounts.readBridgeAccounts(), { providers: ['codex'] });
  must(input.account === undefined || input.account === accountContext.codex, 'WSL_ACCOUNT_MISMATCH', 'The Windows companion and Ubuntu client use different Codex accounts');
  const relay = new native.NativeDesktopRelay({ accountSocketPath: native.accountRelaySocketPath() });
  const verifyAccount = () => accounts.assertAccountIdentity(accountContext);
  const invoke = async (method, parameters, verify = verifyAccount, creationReceiptId) => {
    const response = await relay.requestDesktop(method, parameters, { accountContext, creationReceiptId,
      timeoutMs: 45000, beforeSend: verify });
    verifyAccount();
    return response.result;
  };
  const scope = row => row?.hostId === input.hostId && row.cwd === input.root &&
    (row.projectId === undefined || row.projectId === input.projectId);
  const checkProject = async () => {
    const result = await invoke('list_projects', {});
    const projects = (result?.projects ?? []).filter(project => project.projectId === input.projectId &&
      project.hostId === input.hostId && project.projectKind === 'remote' && project.path === input.root);
    must(projects.length === 1, 'WSL_PROJECT_SCOPE', 'The exact Codex Desktop Ubuntu project is unavailable');
    return projects;
  };
  const read = async (threadId, options = {}) => {
    must(UUID.test(threadId), 'INVALID_WSL_THREAD', 'An exact Codex chat ID is required');
    const result = await invoke('read_thread', { threadId, turnLimit: options.turnLimit ?? 1,
      includeOutputs: options.includeOutputs ?? false, maxOutputCharsPerItem: options.maxOutputCharsPerItem ?? 16000,
      ...(options.cursor ? { cursor: options.cursor } : {}) });
    must(result.thread?.id === threadId && result.thread.kind === 'codex' && scope(result.thread), 'WSL_THREAD_SCOPE', 'The chat is not in this Ubuntu project');
    return result;
  };
  let result;
  if (operation === 'list_projects') result = { projects: await checkProject() };
  else if (operation === 'list_threads') {
    await checkProject();
    const inventory = await invoke('list_threads', { limit: codexChatLimit });
    result = { threads: (inventory.threads ?? []).filter(scope), pinnedThreads: (inventory.pinnedThreads ?? []).filter(scope),
      truncated: codexChatWindowReached(inventory) };
  } else if (operation === 'read_thread') {
    await checkProject();
    result = await read(args.threadId, args);
  } else {
    must(typeof args.prompt === 'string' && args.prompt.length > 0 && args.prompt.length <= 13000 && !args.prompt.includes('\0'),
      'INVALID_WSL_PROMPT', 'A bounded test or collaboration message is required');
    if (operation === 'send_message_to_thread') {
      const before = async () => {
        await checkProject();
        const snapshot = await read(args.threadId);
        must(['idle', 'notLoaded'].includes(snapshot.thread.status?.type), 'TARGET_BUSY', 'The Ubuntu target is busy');
      };
      result = await invoke(operation, { threadId: args.threadId, prompt: args.prompt }, before);
    } else {
      must(UUID.test(input.receiptId) && typeof args.title === 'string' && args.title.length <= 100,
        'INVALID_WSL_CREATION', 'A receipt and bounded title are required for Ubuntu chat creation');
      result = await invoke('create_thread', {
        title: args.title, prompt: args.prompt,
        target: { type: 'project', projectId: input.projectId, environment: { type: 'local' } }
      }, async () => { await checkProject(); verifyAccount(); }, input.receiptId);
      if (!UUID.test(result?.threadId) || result.hostId !== input.hostId) throw error('WSL_CREATION_UNKNOWN', 'The companion did not confirm the new Ubuntu chat', 'unknown');
    }
  }
  // The Linux worker uses the original receipt fields to bind the native turn.
  console.log(JSON.stringify(result));
} catch (exception) {
  const unsent = exception.reachedCompanion === false || (exception.sent === false && exception.reachedCompanion !== true);
  console.error(JSON.stringify({ code: exception.code ?? 'WSL_NATIVE_ERROR', message: exception.message,
    deliveryState: exception.code === 'WSL_CREATION_UNKNOWN' ? 'unknown' : exception.deliveryState ?? (unsent ? 'not_sent' : 'unknown') }));
  process.exitCode = 1;
}
