import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { must, wslHost } from '../src/config.mjs';
import { planInstall, applyInstall } from '../src/install.mjs';
import { defaultRoot, packageRoot, runtimeDirectory, runtimeHome, upstream, upstreamName } from '../src/upstream.mjs';
import { createExecutor, planRelay } from './relay.mjs';

const repo = path.resolve(import.meta.dirname, '..');
const json = file => JSON.parse(readFileSync(file, 'utf8'));
const version = json(path.join(repo, 'package.json')).dependencies[upstreamName];

async function verify(root) {
  const manifest = json(path.join(root, 'package.json'));
  must(manifest.name === upstreamName && manifest.version === version, 'UPSTREAM_VERSION', '上游版本与锁文件不一致');
  const bridge = upstream(root);
  const [{ native }] = await Promise.all([bridge.desktop(), bridge.mcp(), bridge.sidecar()]);
  for (const file of ['mcp-supervisor', 'native-relay-companion', 'platform']) {
    must(existsSync(path.join(root, 'src', file + '.mjs')), 'UPSTREAM_INCOMPATIBLE', '缺少上游文件 ' + file);
  }
  return native;
}

async function dependencies() {
  const directory = runtimeDirectory();
  const root = packageRoot(directory);
  must(!process.env.PROJECT_BRIDGE_UPSTREAM || path.resolve(process.env.PROJECT_BRIDGE_UPSTREAM) === root,
    'UPSTREAM_OVERRIDE', '已设置 PROJECT_BRIDGE_UPSTREAM。使用锁定版本前请先移除该覆盖设置。');
  console.log('Node.js ' + process.version + ' / ' + upstreamName + ' ' + version);
  if (!existsSync(directory)) {
    mkdirSync(runtimeHome, { recursive: true, mode: 0o700 });
    const stage = mkdtempSync(path.join(runtimeHome, 'install-'));
    for (const file of ['package.json', 'package-lock.json']) copyFileSync(path.join(repo, file), path.join(stage, file));
    const npm = path.resolve(path.dirname(process.execPath), process.platform === 'win32' ? '.' : '../lib',
      'node_modules/npm/bin/npm-cli.js');
    console.log('正在安装锁定的依赖…');
    execFileSync(process.execPath, [npm, 'ci', '--ignore-scripts', '--no-fund', '--no-audit', '--no-update-notifier', '--prefer-offline'],
      { cwd: stage, stdio: 'inherit', windowsHide: true });
    // Never run npm ci in a working checkout or in a running relay's directory.
    await verify(packageRoot(stage));
    renameSync(stage, directory);
  }
  must(defaultRoot() === root, 'UPSTREAM_OVERRIDE', '运行时没有选中锁定的依赖');
  return { root, native: await verify(root) };
}

function planGateway(node) {
  must(node && path.isAbsolute(node) && existsSync(node), 'WINDOWS_NODE', '请通过 Windows 的 install.cmd --wsl Ubuntu 安装。');
  const file = path.join(runtimeHome, 'windows-node.json');
  const before = existsSync(file) ? readFileSync(file, 'utf8') : null;
  const after = JSON.stringify(node) + '\n';
  return before === after ? [] : [{ file, before, after, fields: ['windowsNode'] }];
}

async function install() {
  must(process.platform === 'win32' || wslHost, 'HOST', '请在 Windows 或 Ubuntu WSL 中安装。');
  const codexHome = path.resolve(process.env.CODEX_HOME || path.join(homedir(), '.codex'));
  const { root, native } = await dependencies();
  if (!wslHost) {
    const launcher = path.join(import.meta.dirname, 'native-relay.mjs');
    const loaded = execFileSync(process.execPath, [launcher, root, '--version'], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
    must(loaded.trim() === version, 'RELAY_VERSION', '中继加载的版本不正确');
    const { createReleaseSnapshot } = await import(pathToFileURL(path.join(root, 'src/release-snapshot.mjs')));
    createReleaseSnapshot(root);
  }
  async function plan(bootstrap) {
    const updates = planInstall(null, { update: true, codexHome, relayRoot: wslHost ? undefined : root }).updates;
    if (wslHost) return updates.concat(planGateway(process.argv[2]));
    const file = native.relayConfigPath({ CODEX_HOME: codexHome });
    return updates.concat(await planRelay(file, () => {
      must(bootstrap, 'CONFIG_CHANGED', '中继配置发生变化，请重试。');
      console.log('正在初始化 Codex 原生中继…');
      return createExecutor(root, native, codexHome);
    }));
  }
  const updates = await plan(true);
  const backup = applyInstall(updates);
  if (backup) console.log('已更新 ' + updates.length + ' 个文件，备份位于 ' + backup);
  else console.log('配置已是最新。');
  must((await plan(false)).length === 0, 'CONFIG_CHANGED', '客户端配置发生变化，请关闭客户端后重试。');
  console.log((wslHost ?? 'Windows') + ' 依赖及配置检查通过。');
}

if (import.meta.main) {
  try { await install(); }
  catch (error) {
    console.error('安装失败', error.message, error.cause?.message ?? '');
    process.exitCode = 1;
  }
}
