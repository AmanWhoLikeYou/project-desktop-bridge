import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { digest, error, must, prepareState, stateDir, UUID } from './config.mjs';

export const finalStates = new Set(['completed', 'failed', 'interrupted', 'unverified']);
const databaseFile = path.join(stateDir, 'bridge.sqlite');
const readLink = (db, id) => JSON.parse(db.prepare('SELECT data FROM links WHERE id = ?').get(id)?.data ?? 'null');
const heartbeatInterval = 12000;
const checkpointInterval = 5 * 60000;

export function createSidecarMaintenance(store, id, clock = () => performance.now()) {
  let nextHeartbeat = -Infinity;
  let nextCheckpoint = clock() + checkpointInterval;
  return () => {
    const now = clock();
    if (now >= nextHeartbeat) {
      store.heartbeat(id);
      nextHeartbeat = now + heartbeatInterval;
    }
    if (now >= nextCheckpoint) {
      nextCheckpoint = now + checkpointInterval;
      store.checkpointWal();
    }
  };
}

export function installedLink(id) {
  if (!existsSync(databaseFile)) return null;
  const db = new DatabaseSync(databaseFile, { readOnly: true, timeout: 500 });
  try { return readLink(db, id); }
  finally { db.close(); }
}

export function recordStopHook(linkId, event) {
  if (event?.hookEventName !== 'Stop' || typeof event.conversationId !== 'string' || !UUID.test(event.conversationId) ||
      typeof event.fullyIdle !== 'boolean' || typeof event.terminationReason !== 'string' ||
      !/^[A-Z][A-Z0-9_]{0,79}$/.test(event.terminationReason) ||
      !Array.isArray(event.workspacePaths) || !existsSync(databaseFile)) return;
  const db = new DatabaseSync(databaseFile, { timeout: 50 });
  try {
    const root = readLink(db, linkId)?.root.path;
    if (!root || !event.workspacePaths.some(value => {
      if (typeof value !== 'string' || !path.isAbsolute(value)) return false;
      const normalized = path.resolve(value);
      return (process.platform === 'win32' ? normalized.toLowerCase() : normalized) === root;
    })) return;
    db.prepare(`INSERT INTO hook_events (link, conversation, fully_idle, reason, observed) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(link, conversation, fully_idle) DO UPDATE SET reason = excluded.reason, observed = excluded.observed`)
      .run(linkId, event.conversationId.toLowerCase(), Number(event.fullyIdle), event.terminationReason, Date.now());
  } finally { db.close(); }
}

export function openStore(filename) {
  if (filename === undefined) {
    prepareState();
    filename = databaseFile;
  }
  const db = new DatabaseSync(filename, { timeout: 5000 });
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS links (id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY, link TEXT NOT NULL, origin TEXT NOT NULL, request TEXT NOT NULL,
      state TEXT NOT NULL, seq INTEGER NOT NULL, data TEXT NOT NULL, UNIQUE(link, origin, request)
    );
    CREATE INDEX IF NOT EXISTS job_queue ON jobs(link, state);
    CREATE TABLE IF NOT EXISTS workers (id TEXT PRIMARY KEY, observed INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS hook_events (
      link TEXT NOT NULL, conversation TEXT NOT NULL, fully_idle INTEGER NOT NULL, reason TEXT NOT NULL,
      observed INTEGER NOT NULL, PRIMARY KEY (link, conversation, fully_idle)
    );`);
  const readJob = row => row ? { id: row.id, state: row.state, seq: row.seq, ...JSON.parse(row.data) } : null;
  const rowById = db.prepare('SELECT * FROM jobs WHERE id = ?');
  const read = id => readJob(rowById.get(id));
  const edit = db.prepare('UPDATE jobs SET state = ?, seq = seq + 1, data = ? WHERE id = ? AND seq = ?');
  const terminal = [...finalStates];
  const pendingJobs = db.prepare(`SELECT * FROM jobs WHERE link = ? AND (
    state IN ('queued','dispatching','delivery_unknown','accepted','running','needs_input') OR
    (state IN (${terminal.map(() => '?').join(',')}) AND json_extract(data,'$.returnState') IN ('pending','sending','unknown'))
  ) ORDER BY rowid`);
  const idleHook = db.prepare('SELECT 1 FROM hook_events WHERE link = ? AND fully_idle = 1 LIMIT 1');
  const anyHook = db.prepare('SELECT 1 FROM hook_events WHERE link = ? LIMIT 1');
  const takeHooks = db.prepare('DELETE FROM hook_events WHERE link = ? RETURNING conversation, fully_idle, reason, observed');
  const checkpoint = db.prepare('PRAGMA wal_checkpoint(PASSIVE)');
  return {
    link(id) { return readLink(db, id); },
    links() { return db.prepare('SELECT data FROM links ORDER BY id').all().map(row => JSON.parse(row.data)); },
    addLink(link) { db.prepare('INSERT INTO links VALUES (?, ?)').run(link.id, JSON.stringify(link)); },
    heartbeat(id) { db.prepare('INSERT INTO workers VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET observed = excluded.observed').run(id, Date.now()); },
    checkpointWal() { return checkpoint.get(); },
    lastHeartbeat(id) { return db.prepare('SELECT observed FROM workers WHERE id = ?').get(id)?.observed ?? null; },
    hasIdleHook(id) { return Boolean(idleHook.get(id)); },
    takeHookEvents(id) { return anyHook.get(id) ? takeHooks.all(id) : []; },
    submit(input) {
      const origin = `${input.origin.provider}:${input.origin.id}`;
      const fingerprint = digest([input.target, input.prompt, input.returnMode, input.account]);
      const id = randomUUID();
      db.prepare(`INSERT OR IGNORE INTO jobs VALUES (?, ?, ?, ?, 'queued', 0, ?)`).run(id, input.linkId, origin, input.requestId,
        JSON.stringify({ ...input, fingerprint, createdAt: Date.now(), returnState: 'not_started' }));
      const saved = readJob(db.prepare('SELECT * FROM jobs WHERE link = ? AND origin = ? AND request = ?').get(input.linkId, origin, input.requestId));
      must(saved.fingerprint === fingerprint, 'REQUEST_CONFLICT', 'This request ID already names different work');
      return saved;
    },
    read,
    pending(linkId) {
      return pendingJobs.all(linkId, ...terminal).map(readJob);
    },
    update(job, state, changes = {}) {
      const { id, seq, state: previous, ...data } = job;
      const update = edit.run(state, JSON.stringify({ ...data, ...changes }), id, seq);
      return update.changes ? read(id) : null;
    },
    owned(id, origin, account) {
      const job = read(id);
      if (!job || job.origin.provider !== origin.provider || job.origin.id !== origin.id || job.account !== account) {
        throw error('JOB_NOT_FOUND', 'No job is available to this conversation');
      }
      return job;
    },
    close() { db.close(); }
  };
}
