import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { upstream } from './upstream.mjs';

// Select one Desktop app-server in this logon session. The upstream resolver
// then verifies the packaged Desktop ancestry, binary paths and pipe owner.
// Do not accept a pipe from an unrelated client's environment or command line.
async function desktopPipe(native) {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '$session = (Get-Process -Id $PID).SessionId',
    '$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
    "$servers = Get-CimInstance Win32_Process -Filter \"Name='codex.exe'\" | Where-Object {",
    "  $_.SessionId -eq $session -and $_.CommandLine -match '\\sapp-server(\\s|$)' -and",
    '  (Invoke-CimMethod -InputObject $_ -MethodName GetOwnerSid).Sid -eq $sid -and',
    "  (Get-Process -Id $_.ParentProcessId -ErrorAction SilentlyContinue).Name -eq 'ChatGPT'",
    '}',
    '@($servers) | ForEach-Object { $_.ProcessId }'
  ].join('\n');
  const shell = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const { stdout } = await promisify(execFile)(shell, ['-NoProfile', '-NonInteractive', '-Command', script],
    { windowsHide: true, timeout: 4500 });
  if (!/^[1-9]\d*$/.test(stdout.trim())) return null;
  return native.resolveNativeToolsPipePath({
    parentPid: Number(stdout.trim()), env: { ...process.env, CODEX_APP_TOOLS_PIPE_PATH: undefined },
    readParentCommandLine: async () => null
  });
}

export function withDesktopRecovery(native, discover = desktopPipe) {
  const relay = new native.NativeDesktopRelay({
    socketPath: native.desktopTaskSocketPath(), accountSocketPath: native.accountRelaySocketPath()
  });
  if (process.platform !== 'win32' || !native.resolveNativeToolsPipePath) return relay;
  let discovery;
  return { async requestDesktop(operation, args, options) {
    const started = Date.now();
    try {
      return await relay.requestDesktop(operation, args, options);
    } catch (failure) {
      // Never replay an uncertain write, a server rejection, or an account failure.
      if (failure.code !== 'RELAY_UNREACHABLE' || failure.sent !== false ||
          failure.reachedCompanion !== false || !failure.message.includes('connect ENOENT ') ||
          !options.accountContext?.codex) throw failure;
      discovery ??= discover(native).finally(() => { discovery = undefined; });
      const socketPath = await discovery.catch(() => null);
      if (!socketPath) throw failure;
      const adapter = upstream();
      const companion = await adapter.companion();
      const receipts = operation === 'get_creation_receipt' ? await adapter.receipts() : null;
      await options.beforeSend?.();
      const timeoutMs = (options.timeoutMs ?? 30000) - (Date.now() - started);
      if (timeoutMs <= 0) throw failure;
      // Use the same account-bound handler, executor, scope checks and creation
      // receipts as the MCP companion. No additional public pipe or daemon.
      const nativeTools = new native.NativeToolsClient({ socketPath, timeoutMs });
      try {
        const { accountRelay } = companion.createRelayServers({ nativeTools, signalExit: false });
        // The bridge binds only Codex. The 2.7.11 reader otherwise expects
        // both Claude and Codex on a receipt written with just one provider.
        if (receipts) accountRelay.creationReceipts = new receipts.NativeCreationReceipts({ accountProviders: ['codex'] });
        const payload = { v: native.ACCOUNT_RELAY_PROTOCOL_VERSION, operation, arguments: args,
          accountContext: options.accountContext,
          ...(options.creationReceiptId ? { creationReceiptId: options.creationReceiptId } : {}) };
        const response = await companion.handleRelayRequest(payload, accountRelay);
        if (response.ok && response.v === payload.v && response.operation === operation) return response;
        const fault = response.error;
        const error = new native.NativeRelayError(fault?.message ?? 'Invalid Desktop response',
          fault?.code ?? 'RELAY_BAD_RESPONSE', { ...fault, reachedCompanion: fault?.sent !== false });
        if (fault?.sent === false) error.sent = false;
        throw error;
      } finally {
        nativeTools.close();
      }
    }
  } };
}
