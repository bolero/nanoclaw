/**
 * Cross-session FTS5 search (`ncl sessions search`) and safe closed-session
 * disk pruning (`ncl sessions prune`, host-only).
 *
 * Inspired by Hermes's SQLite FTS5 session recall: every session's inbound
 * and outbound messages are indexed incrementally into a dedicated host-side
 * SQLite FTS5 database (`data/session-search.db`). Once a closed session is
 * indexed, its searchable text remains available even after its raw session
 * directory under `data/v2-sessions/` is pruned.
 *
 * SCOPING: custom operations bypass the dispatcher's generic post-handler
 * scope filter, so `sessionSearch` self-scopes strictly:
 * - Agent callers can only ever search their own `ctx.agentGroupId`.
 * - Each indexed row carries a `scope` (`chat` | `task` | `other`) and a
 *   `messaging_group_id` (the chat id for `chat` sessions, or the task's
 *   `originMessagingGroupId` for `task` sessions when present).
 * - Agent callers in a chat (`ctx.messagingGroupId` set) only see rows from
 *   their own chat (`scope IN ('chat', 'task') AND messaging_group_id = ?`)
 *   or their own `session_id` — never another chat, detached private chats,
 *   unbound `[lookup]` sessions (`scope = 'other'`), or tasks from another DM.
 * - Agent callers without a bound chat (e.g. scheduled task runs) only see
 *   their own `session_id`.
 */
import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';

import { DATA_DIR, TIMEZONE } from '../../config.js';
import { getAgentGroup } from '../../db/agent-groups.js';
import { getDb } from '../../db/connection.js';
import { getSessionsByAgentGroup, isTaskThread } from '../../db/sessions.js';
import { log } from '../../log.js';
import { sessionContextPath, sessionDir, withExistingMailboxSession } from '../../session-manager.js';
import { formatLocalStamp } from '../../timezone.js';
import type { Session } from '../../types.js';
import type { CallerContext } from '../../cli/frame.js';

export const SEARCH_DEFAULT_LIMIT = 20;
export const SEARCH_MAX_LIMIT = 100;
export const SEARCH_SNIPPET_MAX_CHARS = 220;
export const PRUNE_DEFAULT_DAYS = 14;
const INDEX_HISTORY_CAP = 5000;
const SCHEMA_VERSION = 2;

export type SessionSearchScope = 'chat' | 'task' | 'other';

export interface SearchHit {
  sessionId: string;
  agentGroupId: string;
  messagingGroupId: string | null;
  scope: SessionSearchScope;
  timestamp: string;
  direction: 'in' | 'out';
  kind: string;
  sender: string;
  snippet: string;
  text: string;
}

export interface PruneResult {
  dryRun: boolean;
  cutoff: string;
  indexed: number;
  pruned: number;
  skipped: number;
  bytesFreed: number;
  prunedIds: string[];
}

function searchDbPath(): string {
  return path.join(DATA_DIR, 'session-search.db');
}

function createV2Schema(db: Database.Database, tableName = 'messages_fts'): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS indexed_sessions (
      session_id TEXT PRIMARY KEY,
      agent_group_id TEXT NOT NULL,
      last_active TEXT NOT NULL,
      indexed_at TEXT NOT NULL,
      message_count INTEGER NOT NULL
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS ${tableName} USING fts5(
      session_id UNINDEXED,
      agent_group_id UNINDEXED,
      messaging_group_id UNINDEXED,
      scope UNINDEXED,
      timestamp UNINDEXED,
      direction UNINDEXED,
      kind UNINDEXED,
      sender,
      text,
      tokenize='porter unicode61'
    );
  `);
}

function deriveScope(session: Pick<Session, 'messaging_group_id' | 'thread_id'> | undefined): {
  scope: SessionSearchScope;
  messagingGroupId: string;
} {
  if (!session) return { scope: 'other', messagingGroupId: '' };
  if (session.messaging_group_id) {
    return { scope: 'chat', messagingGroupId: session.messaging_group_id };
  }
  if (isTaskThread(session.thread_id)) {
    return { scope: 'task', messagingGroupId: '' };
  }
  return { scope: 'other', messagingGroupId: '' };
}

/**
 * Open `data/session-search.db` and non-destructively migrate older schemas
 * in a transaction so already-pruned sessions never lose their archived rows.
 */
async function openSearchDb(): Promise<Database.Database> {
  const dbPath = searchDbPath();
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');

  const userVersion = db.pragma('user_version', { simple: true }) as number;
  const cols = db.prepare("PRAGMA table_info('messages_fts')").all() as Array<{ name: string }>;

  if (cols.length === 0) {
    createV2Schema(db);
    db.pragma(`user_version = ${SCHEMA_VERSION}`);
    return db;
  }

  const hasScope = cols.some((c) => c.name === 'scope');
  const hasMg = cols.some((c) => c.name === 'messaging_group_id');

  if (userVersion < SCHEMA_VERSION || !hasScope || !hasMg) {
    // Non-destructive copy: preserve all existing archived rows (even for pruned sessions).
    const allSessions = await getDb().all<Session>('SELECT * FROM sessions');
    const sessionMap = new Map(allSessions.map((s) => [s.id, s]));

    const oldRows = db
      .prepare(
        hasMg
          ? 'SELECT session_id, agent_group_id, messaging_group_id, timestamp, direction, kind, sender, text FROM messages_fts'
          : "SELECT session_id, agent_group_id, '' AS messaging_group_id, timestamp, direction, kind, sender, text FROM messages_fts",
      )
      .all() as Array<{
      session_id: string;
      agent_group_id: string;
      messaging_group_id: string;
      timestamp: string;
      direction: string;
      kind: string;
      sender: string;
      text: string;
    }>;

    const migrate = db.transaction(() => {
      db.exec('DROP TABLE IF EXISTS messages_fts_v2');
      createV2Schema(db, 'messages_fts_v2');
      const ins = db.prepare(
        'INSERT INTO messages_fts_v2 (session_id, agent_group_id, messaging_group_id, scope, timestamp, direction, kind, sender, text) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      );
      for (const r of oldRows) {
        const s = sessionMap.get(r.session_id);
        const derived = deriveScope(s);
        const mg = derived.messagingGroupId || r.messaging_group_id || '';
        const scope: SessionSearchScope = derived.scope !== 'other' ? derived.scope : mg ? 'chat' : 'other';
        ins.run(r.session_id, r.agent_group_id, mg, scope, r.timestamp, r.direction, r.kind, r.sender, r.text);
      }
      db.exec('DROP TABLE messages_fts');
      db.exec('ALTER TABLE messages_fts_v2 RENAME TO messages_fts');
      db.pragma(`user_version = ${SCHEMA_VERSION}`);
    });
    migrate();
  }

  return db;
}

function parseMessageText(raw: string): {
  text: string;
  sender: string | null;
  isEcho: boolean;
  originMessagingGroupId: string | null;
} {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const isEcho = parsed.echo !== undefined && parsed.echo !== null;
    const originMessagingGroupId =
      typeof parsed.originMessagingGroupId === 'string' && parsed.originMessagingGroupId.length > 0
        ? parsed.originMessagingGroupId
        : null;
    const text =
      typeof parsed.text === 'string' && parsed.text.length > 0
        ? parsed.text
        : typeof parsed.action === 'string'
          ? `[${parsed.action}]`
          : '';
    return {
      text,
      sender: typeof parsed.sender === 'string' ? parsed.sender : null,
      isEcho,
      originMessagingGroupId,
    };
  } catch {
    return { text: raw, sender: null, isEcho: false, originMessagingGroupId: null };
  }
}

/**
 * Compute a fast freshness marker from both inbound.db and outbound.db so
 * outbound replies (which do not bump `sessions.last_active`) always trigger
 * re-indexing.
 */
function mailboxFreshnessMarker(dir: string, fallback: string): string | null {
  const inPath = path.join(dir, 'inbound.db');
  const outPath = path.join(dir, 'outbound.db');
  try {
    const inStat = fs.statSync(inPath);
    const outStat = fs.statSync(outPath);
    return `${Math.floor(inStat.mtimeMs)}:${inStat.size}|${Math.floor(outStat.mtimeMs)}:${outStat.size}`;
  } catch {
    // One or both DB files missing
    return fs.existsSync(inPath) || fs.existsSync(outPath) ? fallback : null;
  }
}

async function listTargetSessions(agentGroupId?: string): Promise<Session[]> {
  if (agentGroupId) return getSessionsByAgentGroup(agentGroupId);
  return getDb().all<Session>('SELECT * FROM sessions');
}

interface IndexSingleResult {
  indexed: boolean;
  ok: boolean;
  hitCap: boolean;
}

async function indexSingleSession(
  db: Database.Database,
  session: Session,
  groupNames: Map<string, string>,
  opts: { force?: boolean } = {},
): Promise<IndexSingleResult> {
  const dir = sessionDir(session.agent_group_id, session.id);
  if (!fs.existsSync(dir)) {
    return { indexed: false, ok: false, hitCap: false };
  }

  const marker = mailboxFreshnessMarker(dir, session.last_active ?? session.created_at);
  if (!marker) {
    // Directory exists without valid mailbox DBs — cannot safely index or prune.
    return { indexed: false, ok: false, hitCap: false };
  }

  if (!opts.force) {
    const prev = db
      .prepare<[string], { last_active: string }>('SELECT last_active FROM indexed_sessions WHERE session_id = ?')
      .get(session.id);
    if (prev && prev.last_active === marker) {
      return { indexed: false, ok: true, hitCap: false };
    }
  }

  let agentName = groupNames.get(session.agent_group_id);
  if (!agentName) {
    agentName = (await getAgentGroup(session.agent_group_id))?.name ?? 'agent';
    groupNames.set(session.agent_group_id, agentName);
  }

  let history:
    | {
        inbound: Array<{ timestamp: string; kind: string; content: string }>;
        outbound: Array<{ timestamp: string; kind: string; content: string }>;
      }
    | undefined;
  try {
    history = await withExistingMailboxSession(session.agent_group_id, session.id, (mailbox) => ({
      inbound: mailbox.getInboundHistory(INDEX_HISTORY_CAP),
      outbound: mailbox.getOutboundHistory(INDEX_HISTORY_CAP),
    }));
  } catch (err) {
    log.warn('Skipping corrupt or unreadable session mailbox during search index', {
      sessionId: session.id,
      agentGroupId: session.agent_group_id,
      err: String(err),
    });
    return { indexed: false, ok: false, hitCap: false };
  }

  if (!history) {
    return { indexed: false, ok: false, hitCap: false };
  }

  const hitCap = history.inbound.length >= INDEX_HISTORY_CAP || history.outbound.length >= INDEX_HISTORY_CAP;

  const base = deriveScope(session);
  let taskOriginMg = '';
  const rows: Array<{
    timestamp: string;
    direction: 'in' | 'out';
    kind: string;
    sender: string;
    text: string;
  }> = [];

  for (const r of history.inbound) {
    const { text, sender, isEcho, originMessagingGroupId } = parseMessageText(r.content);
    if (base.scope === 'task' && !taskOriginMg && originMessagingGroupId) {
      taskOriginMg = originMessagingGroupId;
    }
    // Skip cross-session ambient echoes so the same message isn't indexed N times.
    if (isEcho || !text.trim()) continue;
    rows.push({ timestamp: r.timestamp, direction: 'in', kind: r.kind, sender: sender ?? '', text });
  }
  for (const r of history.outbound) {
    const { text } = parseMessageText(r.content);
    if (!text.trim()) continue;
    rows.push({ timestamp: r.timestamp, direction: 'out', kind: r.kind, sender: agentName, text });
  }

  const mgId = base.scope === 'chat' ? base.messagingGroupId : base.scope === 'task' ? taskOriginMg : '';
  const nowIso = new Date().toISOString();

  const deleteRows = db.prepare('DELETE FROM messages_fts WHERE session_id = ?');
  const insertRow = db.prepare(
    'INSERT INTO messages_fts (session_id, agent_group_id, messaging_group_id, scope, timestamp, direction, kind, sender, text) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  const upsertMeta = db.prepare(`
    INSERT INTO indexed_sessions (session_id, agent_group_id, last_active, indexed_at, message_count)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(session_id) DO UPDATE SET
      last_active = excluded.last_active,
      indexed_at = excluded.indexed_at,
      message_count = excluded.message_count
  `);

  const apply = db.transaction(() => {
    deleteRows.run(session.id);
    for (const row of rows) {
      insertRow.run(
        session.id,
        session.agent_group_id,
        mgId,
        base.scope,
        row.timestamp,
        row.direction,
        row.kind,
        row.sender,
        row.text,
      );
    }
    upsertMeta.run(session.id, session.agent_group_id, marker, nowIso, rows.length);
  });
  apply();

  return { indexed: true, ok: true, hitCap };
}

/**
 * Incrementally index sessions into `data/session-search.db`.
 * Skips sessions whose inbound/outbound DB markers haven't changed (or whose
 * raw session directory was already pruned).
 */
export async function syncSessionSearchIndex(db: Database.Database, agentGroupId?: string): Promise<number> {
  const sessions = await listTargetSessions(agentGroupId);
  const groupNames = new Map<string, string>();
  let indexedCount = 0;

  for (const session of sessions) {
    const res = await indexSingleSession(db, session, groupNames);
    if (res.indexed) indexedCount++;
  }

  return indexedCount;
}

function escapeFtsTokens(raw: string): string {
  const tokens = raw
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/"/g, '""'))
    .filter((t) => t.length > 0);
  if (tokens.length === 0) return '';
  return tokens.map((t) => `"${t}"`).join(' ');
}

function queryFts(
  db: Database.Database,
  ftsQuery: string,
  agentGroupId: string | undefined,
  agentScope: { enforce: false } | { enforce: true; messagingGroupId: string | null; callerSessionId: string },
  sessionId: string | undefined,
  limit: number,
): SearchHit[] {
  const clauses: string[] = ['messages_fts MATCH ?'];
  const params: unknown[] = [ftsQuery];
  if (agentGroupId) {
    clauses.push('agent_group_id = ?');
    params.push(agentGroupId);
  }
  if (agentScope.enforce) {
    if (agentScope.messagingGroupId) {
      // Caller in a chat sees its own chat + tasks originating from that chat + its own session.
      clauses.push("((scope IN ('chat', 'task') AND messaging_group_id = ?) OR session_id = ?)");
      params.push(agentScope.messagingGroupId, agentScope.callerSessionId);
    } else {
      // Unbound/task caller sees only its own session (never private chats or detached sessions).
      clauses.push('session_id = ?');
      params.push(agentScope.callerSessionId);
    }
  }
  if (sessionId) {
    clauses.push('session_id = ?');
    params.push(sessionId);
  }
  params.push(limit);

  // Column indices: 0=session_id, 1=agent_group_id, 2=messaging_group_id, 3=scope,
  // 4=timestamp, 5=direction, 6=kind, 7=sender, 8=text.
  const sql = `
    SELECT
      session_id,
      agent_group_id,
      messaging_group_id,
      scope,
      timestamp,
      direction,
      kind,
      sender,
      snippet(messages_fts, 8, '', '', '…', 32) AS hit_snippet,
      text
    FROM messages_fts
    WHERE ${clauses.join(' AND ')}
    ORDER BY bm25(messages_fts), timestamp DESC
    LIMIT ?
  `;
  const rows = db.prepare(sql).all(...params) as Array<{
    session_id: string;
    agent_group_id: string;
    messaging_group_id: string;
    scope: SessionSearchScope;
    timestamp: string;
    direction: 'in' | 'out';
    kind: string;
    sender: string;
    hit_snippet: string;
    text: string;
  }>;
  return rows.map((r) => ({
    sessionId: r.session_id,
    agentGroupId: r.agent_group_id,
    messagingGroupId: r.messaging_group_id || null,
    scope: r.scope,
    timestamp: r.timestamp,
    direction: r.direction,
    kind: r.kind,
    sender: r.sender,
    snippet: r.hit_snippet || r.text,
    text: r.text,
  }));
}

/**
 * Handler for `ncl sessions search`. Syncs the FTS5 index incrementally for
 * the caller's scope, then runs full-text search across past and active sessions.
 */
export async function sessionSearch(args: Record<string, unknown>, ctx: CallerContext): Promise<SearchHit[]> {
  const rawQuery = typeof args.query === 'string' ? args.query.trim() : '';
  if (!rawQuery) throw new Error('query is required');

  const limitRaw = Number(args.limit ?? SEARCH_DEFAULT_LIMIT);
  const limit =
    Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(Math.floor(limitRaw), SEARCH_MAX_LIMIT) : SEARCH_DEFAULT_LIMIT;

  const sessionId = typeof args.session === 'string' && args.session.length > 0 ? args.session : undefined;
  const requestedGroup =
    typeof args.group === 'string' && args.group.length > 0
      ? args.group
      : typeof args.agent_group_id === 'string' && args.agent_group_id.length > 0
        ? args.agent_group_id
        : undefined;

  const scopeGroupId = ctx.caller === 'agent' ? ctx.agentGroupId : requestedGroup;
  const agentScope =
    ctx.caller === 'agent'
      ? ({
          enforce: true,
          messagingGroupId: ctx.messagingGroupId || null,
          callerSessionId: ctx.sessionId,
        } as const)
      : ({ enforce: false } as const);

  const db = await openSearchDb();
  try {
    await syncSessionSearchIndex(db, scopeGroupId);
    try {
      return queryFts(db, rawQuery, scopeGroupId, agentScope, sessionId, limit);
    } catch {
      const safe = escapeFtsTokens(rawQuery);
      if (!safe) return [];
      return queryFts(db, safe, scopeGroupId, agentScope, sessionId, limit);
    }
  } finally {
    db.close();
  }
}

function cell(value: string): string {
  return value.replace(/\s+/g, ' ').replace(/\|/g, '/').trim().slice(0, SEARCH_SNIPPET_MAX_CHARS);
}

/** Human rendering: `timestamp|session_id|direction|sender|snippet`. */
export function formatSearchHits(hits: SearchHit[], timezone: string = TIMEZONE): string {
  if (hits.length === 0) return 'No matching session messages found.';
  return hits
    .map(
      (h) =>
        `${formatLocalStamp(new Date(h.timestamp), timezone)}|${h.sessionId}|${h.direction}|${cell(h.sender)}|${cell(h.snippet)}`,
    )
    .join('\n');
}

function dirSizeBytes(dirPath: string): number {
  let total = 0;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      total += dirSizeBytes(full);
    } else if (entry.isFile()) {
      try {
        total += fs.statSync(full).size;
      } catch {
        // ignore races
      }
    }
  }
  return total;
}

/**
 * Handler for `ncl sessions prune` (host-only).
 * Force-indexes each closed, stopped candidate session older than `--days` into
 * `session-search.db` immediately before removing its raw directory. Skips any
 * session whose mailbox is unreadable/corrupt or exceeds the indexing cap.
 */
export async function pruneClosedSessions(args: Record<string, unknown>, ctx: CallerContext): Promise<PruneResult> {
  if (ctx.caller !== 'host') {
    throw new Error('sessions prune is operator-only');
  }

  const daysRaw = Number(args.days ?? PRUNE_DEFAULT_DAYS);
  const days = Number.isFinite(daysRaw) && daysRaw >= 0 ? daysRaw : PRUNE_DEFAULT_DAYS;
  const dryRun = args.dry_run === true || args.dry_run === 'true';
  const groupFilter =
    typeof args.group === 'string' && args.group.length > 0
      ? args.group
      : typeof args.agent_group_id === 'string' && args.agent_group_id.length > 0
        ? args.agent_group_id
        : undefined;

  const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
  const sessions = await listTargetSessions(groupFilter);

  const db = await openSearchDb();
  const groupNames = new Map<string, string>();
  let indexed = 0;
  let pruned = 0;
  let skipped = 0;
  let bytesFreed = 0;
  const prunedIds: string[] = [];

  try {
    for (const s of sessions) {
      if (s.status !== 'closed' || s.container_status !== 'stopped') continue;
      const stamp = s.last_active ?? s.created_at;
      if (stamp >= cutoff) continue;

      const dir = sessionDir(s.agent_group_id, s.id);
      if (!fs.existsSync(dir)) continue;

      // Always force-index the candidate right before pruning so outbound
      // replies are never lost, and never delete unreadable or capped sessions.
      const res = await indexSingleSession(db, s, groupNames, { force: true });
      if (res.indexed) indexed++;
      if (!res.ok || res.hitCap) {
        skipped++;
        continue;
      }

      const size = dirSizeBytes(dir);
      if (dryRun) {
        pruned++;
        bytesFreed += size;
        prunedIds.push(s.id);
        continue;
      }

      try {
        fs.rmSync(dir, { recursive: true, force: true });
        const ctxFile = sessionContextPath(s.agent_group_id, s.id);
        if (fs.existsSync(ctxFile)) fs.rmSync(ctxFile, { force: true });
        pruned++;
        bytesFreed += size;
        prunedIds.push(s.id);
      } catch {
        // e.g. root-owned leftover mount stub; skip without aborting the sweep
        skipped++;
      }
    }
  } finally {
    db.close();
  }

  return { dryRun, cutoff, indexed, pruned, skipped, bytesFreed, prunedIds };
}

export function formatPruneResult(result: PruneResult): string {
  const mb = (result.bytesFreed / (1024 * 1024)).toFixed(2);
  const mode = result.dryRun ? 'Dry run' : 'Pruned';
  return `${mode}: ${result.pruned} closed session dir(s) (${mb} MiB), indexed ${result.indexed}, skipped ${result.skipped} (cutoff ${result.cutoff}).`;
}
