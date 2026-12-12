import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { desktopWorker, digest, error, must, other, prepareState, stateDir, UUID } from './config.mjs';

export const finalStates = new Set(['completed', 'failed', 'interrupted', 'unverified']);
const databaseFile = path.join(stateDir, 'bridge.sqlite');
const readLink = (db, id) => JSON.parse(db.prepare('SELECT data FROM links WHERE id = ?').get(id)?.data ?? 'null');
const heartbeatInterval = 12000;
const checkpointInterval = 5 * 60000;

function requestFingerprint({ target, prompt, returnMode, account, model, effort }) {
  const fields = [target, prompt, returnMode, account];
  if (model !== undefined || effort !== undefined) fields.push({ model: model?.trim(), effort });
  return digest(fields);
}

function occupiedTarget(state, job, host) {
  const terminal = finalStates.has(state);
  const returning = terminal && ['sending', 'unknown'].includes(job.returnState);
  const chat = returning ? job.origin.id : !terminal && state !== 'queued' ? job.targetChatId ?? job.target.chatId : null;
  return chat ? JSON.stringify([returning ? job.origin.provider : other(job.origin.provider), job.account, host, chat.toLowerCase()]) : null;
}

function migrateOccupancy(db) {
  const hasColumn = () => db.prepare("SELECT 1 FROM pragma_table_info('jobs') WHERE name = 'occupied_target_key'").get();
  if (hasColumn()) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    if (!hasColumn()) {
      db.exec('ALTER TABLE jobs ADD COLUMN occupied_target_key TEXT');
      const read = db.prepare(`SELECT jobs.id, state, jobs.data, json_extract(links.data, '$.codex.hostId') AS host
        FROM jobs LEFT JOIN links ON links.id = jobs.link
        WHERE state IN ('dispatching','delivery_unknown','accepted','running','needs_input')
          OR json_extract(jobs.data, '$.returnState') IN ('sending','unknown') ORDER BY jobs.rowid`);
      const set = db.prepare('UPDATE jobs SET occupied_target_key = ?, data = ? WHERE id = ?');
      const occupied = new Set();
      for (const row of read.all()) {
        const job = JSON.parse(row.data);
        const key = occupiedTarget(row.state, job, job.hostId ?? row.host ?? 'local');
        if (!key) continue;
        // An older bridge could already have sent several jobs to the same chat.
        // Each must block further sends until its own delivery is reconciled.
        if (occupied.has(key)) set.run(null, JSON.stringify({ ...job, contendedTargetKey: key }), row.id);
        else {
          set.run(key, row.data, row.id);
          occupied.add(key);
        }
      }
      db.exec(`CREATE UNIQUE INDEX job_occupied_target ON jobs(occupied_target_key) WHERE occupied_target_key IS NOT NULL;
        CREATE INDEX job_contended_target ON jobs(json_extract(data, '$.contendedTargetKey'))
        WHERE json_extract(data, '$.contendedTargetKey') IS NOT NULL;`);
    }
    db.exec('COMMIT');
  } catch (exception) {
    db.exec('ROLLBACK');
    throw exception;
  }
}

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
    const root = linkId === desktopWorker
      ? db.prepare("SELECT json_extract(data, '$.route.root.path') AS path FROM jobs WHERE json_extract(data, '$.route.dynamic')=1 AND (json_extract(data, '$.targetChatId')=? OR json_extract(data, '$.origin.id')=?) ORDER BY rowid DESC LIMIT 1").get(event.conversationId, event.conversationId)?.path
      : readLink(db, linkId)?.root.path;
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
    CREATE INDEX IF NOT EXISTS job_origin_request ON jobs(origin, request);
    CREATE TABLE IF NOT EXISTS workers (id TEXT PRIMARY KEY, observed INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS hook_events (
      link TEXT NOT NULL, conversation TEXT NOT NULL, fully_idle INTEGER NOT NULL, reason TEXT NOT NULL,
      observed INTEGER NOT NULL, PRIMARY KEY (link, conversation, fully_idle)
    );`);
  try { migrateOccupancy(db); }
  catch (exception) { db.close(); throw exception; }
  const readJob = row => row ? { id: row.id, state: row.state, seq: row.seq, ...JSON.parse(row.data) } : null;
  const rowById = db.prepare('SELECT * FROM jobs WHERE id = ?');
  const read = id => readJob(rowById.get(id));
  const hostForLink = db.prepare("SELECT json_extract(data, '$.codex.hostId') AS host FROM links WHERE id = ?");
  const edit = db.prepare(`WITH occupied AS MATERIALIZED (
    SELECT EXISTS(SELECT 1 FROM jobs WHERE occupied_target_key = $key AND id <> $id) AS taken
  ) UPDATE jobs SET state = $state, seq = seq + 1,
      occupied_target_key = CASE WHEN occupied.taken THEN NULL ELSE $key END,
      data = CASE WHEN occupied.taken THEN json_set($data, '$.contendedTargetKey', $key) ELSE $data END
    FROM occupied WHERE jobs.id = $id AND jobs.seq = $seq AND
      (NOT $claim OR (NOT occupied.taken AND NOT EXISTS(SELECT 1 FROM jobs AS contender
        WHERE json_extract(contender.data, '$.contendedTargetKey') = $key AND contender.id <> $id)))
    RETURNING *`);
  const byRequest = db.prepare('SELECT * FROM jobs WHERE link = ? AND origin = ? AND request = ?');
  const previousRequests = db.prepare('SELECT link FROM jobs WHERE origin = ? AND request = ? LIMIT 2');
  const requestOrigin = input => `${input.origin.provider}:${input.origin.id}`;
  const existingRequest = (input, legacyOptions) => {
    const saved = readJob(byRequest.get(input.linkId, requestOrigin(input), input.requestId));
    if (saved) {
      const legacyFingerprint = legacyOptions && requestFingerprint({ ...input, ...legacyOptions });
      must(saved.fingerprint === requestFingerprint(input) || saved.fingerprint === legacyFingerprint,
        'REQUEST_CONFLICT', 'This request ID already names different work');
    }
    return saved;
  };
  const terminal = [...finalStates];
  const pending = `(
    state IN ('queued','dispatching','delivery_unknown','accepted','running','needs_input') OR
    (state IN (${terminal.map(() => '?').join(',')}) AND json_extract(data,'$.returnState') IN ('pending','sending','unknown'))
  )`;
  const pendingJobs = db.prepare(`SELECT * FROM jobs WHERE link = ? AND ${pending} ORDER BY rowid`);
  const routes = db.prepare(`SELECT link, json_extract(data,'$.route') AS route FROM jobs
    WHERE link GLOB 'auto-*' AND ${pending} AND json_extract(data,'$.route.dynamic')=1 GROUP BY link`);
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
    existingRequest,
    submit(input) {
      const fingerprint = requestFingerprint(input);
      const id = randomUUID();
      db.prepare(`INSERT INTO jobs (id, link, origin, request, state, seq, data) VALUES (?, ?, ?, ?, 'queued', 0, ?)
        ON CONFLICT(link, origin, request) DO NOTHING`).run(id, input.linkId, requestOrigin(input), input.requestId,
        JSON.stringify({ ...input, fingerprint, createdAt: Date.now(), returnState: 'not_started' }));
      return existingRequest(input);
    },
    read,
    previousLinks(origin, requestId) {
      return previousRequests.all(requestOrigin({ origin }), requestId).map(row => row.link);
    },
    pendingRoutes() {
      return routes.all(...terminal).map(({ link, route }) => {
        const snapshot = JSON.parse(route);
        must(snapshot.id === link, 'PROJECT_SCOPE_CHANGED', 'Invalid job route');
        return snapshot;
      });
    },
    pending(linkId) {
      return pendingJobs.all(linkId, ...terminal).map(readJob);
    },
    update(job, state, changes = {}) {
      const { id, seq, state: previous, contendedTargetKey, ...data } = job;
      const next = { ...data, ...changes };
      const key = occupiedTarget(state, next, next.hostId ?? hostForLink.get(job.linkId)?.host ?? 'local');
      const claim = (previous === 'queued' && state === 'dispatching') ||
        (job.returnState === 'pending' && next.returnState === 'sending');
      return readJob(edit.get({ id, seq, state, data: JSON.stringify(next), key, claim: Number(claim) }));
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
