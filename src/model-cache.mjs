import { spawn } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';

// Before this TTL the CLI itself reuses the file, so early probes cannot refresh it.
export async function freshCatalog(file, now = Date.now()) {
  try {
    const entry = JSON.parse(await readFile(file, 'utf8'));
    const age = now - Date.parse(entry.fetched_at);
    return age >= 0 && age < 300000 && Array.isArray(entry.models) && entry.models.length > 0;
  } catch { return false; }
}

async function desktopCli() {
  if (process.platform === 'linux') {
    return path.join(homedir(), '.local/share/codex/desktop-cli/public/current/codex');
  }
  if (process.platform !== 'win32') return;
  const apps = path.join(process.env.ProgramFiles, 'WindowsApps');
  const versions = (await readdir(apps)).filter(name =>
    /^OpenAI\.Codex_[\d.]+_(x64|arm64)__2p2nqsd0c76g0$/i.test(name));
  const current = versions.sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))[0];
  if (current) return path.join(apps, current, 'app/resources/codex.exe');
}

// One short-lived App Server on the target host. Never send prompts or credentials.
// A successful RPC may contain fallback models after a refresh timeout. Only a
// fresh cache timestamp confirms that Desktop can reuse the result.
export async function refreshCatalog(executable, file, launch = spawn, timeout = 13000) {
  const child = launch(executable, ['app-server', '--listen', 'stdio://'], {
    cwd: homedir(), windowsHide: true, stdio: ['pipe', 'pipe', 'ignore']
  });
  const lines = createInterface({ input: child.stdout });
  const replies = lines[Symbol.asyncIterator]();
  const stop = () => { lines.close(); child.kill(); };
  child.on('error', () => lines.close());
  child.stdin.on('error', () => lines.close());
  const timer = setTimeout(stop, timeout);
  const send = (method, params, id) => child.stdin.write(JSON.stringify({ method, params, id }) + '\n');
  try {
    send('initialize', { clientInfo: { name: 'project_desktop_bridge', title: 'Project Desktop Bridge', version: '1.0' } }, 0);
    let expected = 0;
    for await (const line of replies) {
      const reply = JSON.parse(line);
      if (reply.id !== expected) continue;
      if (reply.error) return false;
      if (expected === 0) send('initialized', {});
      else if (await freshCatalog(file)) return true;
      else if (expected >= 2) return false;
      send('model/list', { includeHidden: false, limit: 100, cursor: null }, ++expected);
    }
    return false;
  } finally {
    clearTimeout(timer);
    lines.close();
    child.stdin.end();
    if (child.exitCode === null && !child.killed) {
      const cleanup = setTimeout(() => child.kill(), 1000);
      child.once('close', () => clearTimeout(cleanup));
    }
  }
}

let pending;
export async function warmCatalog() {
  const file = path.join(process.env.CODEX_HOME || path.join(homedir(), '.codex'), 'models_cache.json');
  if (await freshCatalog(file)) return true;
  pending ??= desktopCli().then(exe => exe ? refreshCatalog(exe, file) : false)
    .catch(() => false).finally(() => { pending = undefined; });
  return pending;
}
