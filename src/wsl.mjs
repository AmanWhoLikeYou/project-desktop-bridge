import { execFile, spawn } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { directory, error, must, wslHost } from './config.mjs';
import { runtimeHome } from './upstream.mjs';

const exec = promisify(execFile);
const gatewayConfig = path.join(runtimeHome, 'windows-node.json');
function windowsNode() {
  if (process.env.PROJECT_BRIDGE_WINDOWS_NODE) return process.env.PROJECT_BRIDGE_WINDOWS_NODE;
  if (!existsSync(gatewayConfig)) return '/mnt/c/Program Files/nodejs/node.exe';
  const node = JSON.parse(readFileSync(gatewayConfig, 'utf8'));
  must(typeof node === 'string' && path.isAbsolute(node) && path.basename(node).toLowerCase() === 'node.exe',
    'WSL_GATEWAY_PATH', 'Reinstall the Windows gateway with install.cmd --wsl Ubuntu');
  return node;
}
const gatewaySource = fileURLToPath(new URL('./wsl-native.mjs', import.meta.url));

export function createWslPathResolver(run = exec) {
  const translations = new Map();
  return async (hostId, source) => {
    const key = JSON.stringify([hostId, source]);
    let translation = translations.get(key);
    if (!translation) {
      translation = Promise.resolve().then(async () => {
        const { stdout } = await run('/usr/bin/wslpath', ['-w', source], { encoding: 'utf8', timeout: 3000 });
        const windowsPath = stdout.trim();
        must(path.win32.isAbsolute(windowsPath) && !/[\r\n\0]/.test(windowsPath), 'WSL_GATEWAY_PATH', 'WSL did not return an absolute gateway path');
        return windowsPath;
      }).catch(cause => {
        translations.delete(key);
        throw cause;
      });
      translations.set(key, translation);
    }
    return translation;
  };
}

const resolveGatewayPath = createWslPathResolver();

export function inferWslTransport(run = runGateway) {
  return wslHost ? async (operation, args, account, { link, receiptId } = {}) => {
    const discovery = !link && ['list_projects', 'read_thread'].includes(operation);
    must(discovery || link?.codex.hostId === wslHost, 'WSL_HOST_MISMATCH', 'Select a project saved on this Ubuntu host');
    const projectPath = link?.codex.savedPath;
    if (projectPath !== undefined) {
      // The gateway checks the saved path, while Linux can verify its physical directory.
      const physical = directory(projectPath);
      must(physical.path === link.root.path && physical.identity === link.root.identity,
        'PROJECT_SCOPE_CHANGED', 'The saved Codex path no longer points to the shared directory');
    }
    return run(operation, { args, account, receiptId, projectId: link?.codex.projectId, hostId: wslHost, root: link?.root.path, projectPath });
  } : null;
}

async function runGateway(operation, payload) {
  const windowsPath = await resolveGatewayPath(payload.hostId, gatewaySource);
  const mutations = new Set(['create_thread', 'send_message_to_thread']);
  return new Promise((resolve, reject) => {
    const child = spawn(windowsNode(), [windowsPath, operation], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const output = [], detail = [];
    let bytes = 0;
    let stopped = false;
    const abort = (code, message) => {
      stopped = true;
      child.kill();
      reject(error(code, message, mutations.has(operation) ? 'unknown' : 'not_sent'));
    };
    const timer = setTimeout(() => abort('RELAY_TIMEOUT', 'The Windows Ubuntu gateway did not answer in time'), 55000);
    child.stdout.on('data', buffer => {
      bytes += buffer.length;
      if (bytes > 8 * 1024 * 1024) abort('RELAY_LIMIT', 'The Windows Ubuntu gateway result was too large');
      else output.push(buffer);
    });
    child.stderr.on('data', buffer => { if (detail.length < 20) detail.push(buffer); });
    child.stdin.on('error', () => {});
    child.on('error', cause => { clearTimeout(timer); reject(error('WSL_INTEROP_UNAVAILABLE', cause.message, 'not_sent')); });
    child.on('close', code => {
      clearTimeout(timer);
      if (stopped) return;
      try {
        if (code === 0) resolve(JSON.parse(Buffer.concat(output).toString('utf8')));
        else {
          const fault = JSON.parse(Buffer.concat(detail).toString('utf8').trim().split('\n').at(-1));
          reject(error(fault.code, fault.message, fault.deliveryState));
        }
      } catch { reject(error('WSL_GATEWAY_RESPONSE', 'The Windows Ubuntu gateway returned an unrecognized result', mutations.has(operation) ? 'unknown' : 'not_sent')); }
    });
    child.stdin.end(JSON.stringify(payload), 'utf8');
  });
}

export function antigravityLinuxParent(home = homedir()) {
  const installation = path.join(home, '.antigravity-server', 'bin') + '/';
  const uid = process.getuid();
  let pid = process.ppid;
  for (let depth = 0; pid > 1 && depth < 10; depth++) {
    const folder = `/proc/${pid}`;
    const text = readFileSync(`${folder}/status`, 'utf8');
    const binary = realpathSync(`${folder}/exe`);
    if (binary.startsWith(installation) && path.basename(binary) === 'language_server' && statSync(folder).uid === uid) {
      return { pid, binary, started: statSync(folder, { bigint: true }).birthtimeNs };
    }
    pid = Number(/^PPid:\s+(\d+)$/m.exec(text)?.[1]);
  }
  throw error('SENDER_UNVERIFIED', 'The Linux process was not launched by the Antigravity WSL host', 'not_sent');
}

export function guardLinuxSidecar(home) {
  const original = antigravityLinuxParent(home);
  return () => {
    const current = antigravityLinuxParent(home);
    must(original.pid === current.pid && original.binary === current.binary && original.started === current.started,
      'ANTIGRAVITY_SIDECAR_REQUIRED', 'The Antigravity WSL sidecar owner changed');
  };
}

export async function conversationApi(method, body) {
  const address = process.env.ANTIGRAVITY_LS_ADDRESS;
  const token = process.env.ANTIGRAVITY_CSRF_TOKEN;
  must(/^(?:127\.0\.0\.1|localhost|\[::1\]):[1-9]\d{0,4}$/.test(address ?? '') && token &&
    ['GetConversation', 'CreateConversation'].includes(method), 'ANTIGRAVITY_SIDECAR_REQUIRED', 'The Sidecar needs its host-provided local Conversation API');
  const mutation = method === 'CreateConversation';
  try {
    const response = await fetch(`http://${address}/product.v1.ConversationService/${method}`, { method: 'POST', redirect: 'error',
      headers: { 'Content-Type': 'application/json', 'Connect-Protocol-Version': '1', 'x-antigravity-csrf-token': token },
      body: JSON.stringify(body), signal: AbortSignal.timeout(30000) });
    if (!response.ok) {
      const fault = await response.json().catch(() => null);
      const code = /^[a-z_]{2,40}$/.test(fault?.code) ? fault.code : 'unknown';
      const detail = String(fault?.message ?? '').replace(/[\r\n\0]/g, ' ').replaceAll(token, '[redacted]').slice(0, 240);
      const rejected = response.status === 400 && code === 'invalid_argument';
      throw error('ANTIGRAVITY_CONVERSATION_API', `Antigravity ${method} HTTP ${response.status} (${code}) ${detail}`,
        rejected || !mutation ? 'not_sent' : 'unknown');
    }
    return await response.json();
  } catch (cause) {
    if (cause.code === 'ANTIGRAVITY_CONVERSATION_API') throw cause;
    throw error('ANTIGRAVITY_CONVERSATION_API', `Antigravity ${method} did not confirm the request (${cause.message})`, mutation ? 'unknown' : 'not_sent');
  }
}
