import { createHash } from 'node:crypto';
import { mkdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const distro = process.env.WSL_DISTRO_NAME ?? process.env.PROJECT_BRIDGE_WSL_DISTRO;
export const wslHost = process.platform === 'linux' && /^[\w.-]+$/.test(distro ?? '') ? `remote-wsl:${distro}` : null;
export const stateDir = path.resolve(process.env.PROJECT_BRIDGE_STATE || (wslHost ? path.join(homedir(), '.local', 'state', 'project-desktop-bridge') : fileURLToPath(new URL('../.bridge-local/', import.meta.url))));
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const other = provider => provider === 'codex' ? 'antigravity' : 'codex';
export const codexChatLimit = 50;

export function codexChatWindowReached(inventory) {
  const threads = inventory.threads ?? [];
  const pinned = inventory.pinnedThreads ?? [];
  const ids = new Set([...threads, ...pinned].map(thread => thread.id));
  return inventory.truncated === true || inventory.hasMore === true || inventory.page?.hasMore === true ||
    Boolean(inventory.nextCursor ?? inventory.page?.nextCursor) ||
    threads.length >= codexChatLimit || pinned.length >= codexChatLimit || ids.size >= codexChatLimit;
}

export function error(code, message, deliveryState) {
  return Object.assign(new Error(message), { code, deliveryState });
}

export function must(condition, code, message) {
  if (!condition) throw error(code, message, 'not_sent');
}

export function directory(value) {
  must(typeof value === 'string' && path.isAbsolute(value), 'INVALID_DIRECTORY', 'An absolute directory is required');
  const physical = realpathSync.native(value);
  const stat = statSync(physical, { bigint: true });
  must(stat.isDirectory() && path.parse(physical).root !== physical, 'INVALID_DIRECTORY', 'Select a project folder');
  return { path: process.platform === 'win32' ? physical.toLowerCase() : physical, identity: `${stat.dev}:${stat.ino}` };
}

export function folderUris(values) {
  const uris = typeof values === 'string' ? JSON.parse(values) : values;
  must(Array.isArray(uris) && uris.length, 'WORKSPACE_UNAVAILABLE', 'The desktop did not report workspace folders');
  return [...new Set(uris.map(uri => directory(fileURLToPath(uri)).path))].sort();
}

export function sharedFolder(selected, left, right) {
  const selectedRoot = directory(selected);
  must(left.includes(selectedRoot.path) && right.includes(selectedRoot.path), 'PROJECT_SCOPE_CHANGED', 'The selected folder must belong to both saved projects');
  return selectedRoot;
}

export function assertChatScope(link, provider, row) {
  const roots = row?.roots ?? [];
  must(row?.projectId === link[provider].projectId && roots.includes(link.root.path), 'CHAT_OUT_OF_SCOPE', 'The chat is outside this paired project and folder');
  if (provider === 'codex') must(row.hostId === link.codex.hostId, 'HOST_MISMATCH', 'The Codex chat is on a different host');
  return row;
}

export function prepareState() {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
}

