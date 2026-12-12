import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmdirSync, unlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { must, UUID } from '../src/config.mjs';

// Give the upstream bootstrap helper a short-lived, private stdio connection.
// Never attach a new user's executor to a shared, possibly unrelated server.
export async function createExecutor(root, native, codexHome) {
  const { resolveCodexBin } = await import(pathToFileURL(path.join(root, 'src/platform.mjs')));
  const bin = resolveCodexBin(process.env.CODEX_EXE);
  must(path.isAbsolute(bin) && /\.exe$/i.test(bin), 'CODEX_NOT_FOUND',
    '找不到 codex.exe。请先安装并启动 Codex Desktop，或将 CODEX_BIN 指向 codex.exe。');
  const staging = mkdtempSync(path.join(tmpdir(), 'bridge-relay-'));
  const env = { ...process.env, CODEX_HOME: staging };
  const child = spawn(bin, ['app-server', '--listen', 'stdio://'], {
    env: { ...process.env, CODEX_HOME: codexHome }, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore']
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let pending, failure, sequence = 0;
  function stop(error) {
    failure = error;
    pending?.reject(error);
  }
  child.on('error', stop);
  child.stdin.on('error', stop);
  child.once('close', () => stop(new Error('Codex app-server 已退出，请检查客户端和登录状态。')));
  lines.on('line', line => {
    let reply;
    try { reply = JSON.parse(line); } catch { return; }
    if (!pending || reply.id !== pending.id || reply.method) return;
    if (reply.error) pending.reject(new Error(reply.error.message));
    else pending.resolve(reply.result);
  });
  const send = message => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  async function call(method, params) {
    if (failure) throw failure;
    const id = ++sequence;
    const timer = setTimeout(() => stop(new Error('Codex app-server 超时 ' + method)), 45000);
    try {
      return await new Promise((resolve, reject) => {
        pending = { id, resolve, reject };
        send({ id, method, params });
      });
    } finally {
      clearTimeout(timer);
      pending = undefined;
    }
  }
  try {
    await call('initialize', { clientInfo: { name: 'project-desktop-bridge', version: '1.0.0' } });
    send({ method: 'initialized', params: {} });
    // Write the upstream helper's output to staging. The real native-relay.json
    // is committed with both clients' configuration by applyInstall.
    const releaseThread = threadId => call('thread/unsubscribe', { threadId });
    const { threadId } = await native.bootstrapRelayThread({ call, releaseThread }, { cwd: homedir(), env });
    return threadId;
  } finally {
    lines.close();
    child.stdin.end();
    const timer = setTimeout(() => child.kill(), 3000);
    timer.unref();
    child.once('close', () => clearTimeout(timer));
    const file = native.relayConfigPath(env);
    if (path.dirname(file) === staging && existsSync(file)) unlinkSync(file);
    rmdirSync(staging);
  }
}

export async function planRelay(file, create) {
  const before = existsSync(file) ? readFileSync(file, 'utf8') : null;
  const config = before === null ? {} : JSON.parse(before.replace(/^\uFEFF/, ''));
  must(config && typeof config === 'object' && !Array.isArray(config), 'RELAY_CONFIG', '中继配置格式有误 ' + file);
  const fields = [];
  if (!config.relayThreadId) {
    config.relayThreadId = await create();
    config.createdAt = new Date().toISOString();
    fields.push('relayThreadId', 'createdAt');
  }
  must(typeof config.relayThreadId === 'string' && UUID.test(config.relayThreadId),
    'RELAY_CONFIG', '中继线程 ID 无效，请检查 ' + file);
  if (config.desktopTasks !== true) {
    config.desktopTasks = true;
    fields.push('desktopTasks');
  }
  return fields.length ? [{ file, before, after: JSON.stringify(config, null, 2) + '\n', fields }] : [];
}
