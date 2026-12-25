/**
 * App channel store — the channel's own SQLite file (`data/app-channel/app.db`).
 *
 * Holds what only this channel needs: paired devices (token hashes), one-time
 * pairing codes, the message log the phone syncs from, file metadata and
 * per-agent display settings. NanoClaw's central and session DBs stay the
 * source of truth for routing; this log is a delivery mirror so a phone that
 * was offline can catch up (`rev` is a monotonically increasing change
 * counter: every insert or update stamps a new rev, clients sync with
 * `after=<last rev seen>`).
 */
import type { RichCard } from './rich.js';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

import Database from 'better-sqlite3';

export type MessageDirection = 'in' | 'out';
export type MessageKind = 'text' | 'card';

export interface CardOption {
  label: string;
  selectedLabel: string;
  value: string;
  style?: 'primary' | 'danger' | 'default';
}

export interface CardData {
  questionId: string;
  title: string;
  question: string;
  options: CardOption[];
  /** Set once answered (by a tap here or a terminal edit from the host). */
  resolution?: string;
  answeredBy?: string;
  answeredAt?: string;
  /**
   * Lifecycle after the answer: working (accepted, the agent is on it), declined, completed
   * or failed (set when the agent's next done/failed message arrives; see linkCardResult).
   */
  status?: CardStatus;
  /** The message that reported the outcome. */
  resultMessageId?: string;
}

export type CardStatus = 'working' | 'declined' | 'completed' | 'failed';

/** Per-item actions on an agent message (briefs, suggestions): one row per item in the app. */
export const ITEM_ACTIONS = ['done', 'snooze', 'next', 'drop', 'stop', 'add', 'dismiss', 'undo'] as const;
export type ItemAction = (typeof ITEM_ACTIONS)[number];
export interface ActionItem {
  /** Stable id the agent understands, e.g. "omnifocus:gg9DRW" or "bill:18c2f". */
  id: string;
  title: string;
  detail?: string;
  /** The concrete next step the agent offers ("I can draft the email"). */
  next?: string;
  actions: ItemAction[];
  /**
   * Set when the person acts: done, snoozed, dropped, stopped, sent (next/add), dismissed. `resolved` is set by an
   * agent that saw the item handled at its source (replied in Gmail, ticked in Reminders): neither a hit nor a miss.
   */
  state?: 'done' | 'snoozed' | 'dropped' | 'stopped' | 'sent' | 'dismissed' | 'undone' | 'resolved';
  stateLabel?: string;
  stateAt?: string;
}

/** What an outgoing message is, for the app's Home: set by the agent's hidden kind tag or the sender. */
export type MessageCategory = 'brief' | 'suggestion' | 'done' | 'failed' | 'notice';
export const MESSAGE_CATEGORIES: readonly MessageCategory[] = ['brief', 'suggestion', 'done', 'failed', 'notice'];

export interface FileRef {
  id: string;
  filename: string;
  mimeType: string;
  size: number;
}

export interface AppMessage {
  id: string;
  rev: number;
  conversationId: string;
  userHandle: string;
  direction: MessageDirection;
  kind: MessageKind;
  text: string;
  card: CardData | null;
  files: FileRef[];
  senderName: string | null;
  failure: boolean;
  category: MessageCategory | null;
  items: ActionItem[] | null;
  /** The person's verdict on an agent message (suggestions, briefs, digests). */
  feedback: Feedback | null;
  /** Set when the person archived it from Home (swipe) or every item on a suggestion was handled. */
  archivedAt: string | null;
  /** What it is about, from the hidden kind line (`subject: japan-trip`); see subjects in streams.ts. */
  subject: string | null;
  /** A structured card the app draws natively (rich.ts), or null. */
  rich: RichCard | null;
  createdAt: string;
  updatedAt: string;
  /** Set only while a private text is held in memory: clients must drop the text then and never save it. */
  expiresAt?: string;
}

export type Feedback = 'useful' | 'not_useful';

/** A proactive message kept instead of sent (practice mode, cooldown or step-down). */
export interface HeldMessage {
  id: string;
  conversationId: string;
  userHandle: string;
  stream: string;
  reason: string;
  category: MessageCategory | null;
  senderName: string | null;
  text: string;
  items: ActionItem[] | null;
  subject?: string | null;
  createdAt: string;
}

/** A subject a person closed in one conversation: messages about it are held until `until`. */
export interface SubjectMute {
  conversationId: string;
  subject: string;
  until: string;
  reason: string;
  createdAt: string;
}

/** An item button nobody has pressed yet, for agents to check against its source. */
export interface OpenItem {
  messageId: string;
  conversationId: string;
  userHandle: string;
  itemId: string;
  title: string;
  detail: string | null;
  sender: string | null;
  createdAt: string;
}

export type WatchLineState = 'active' | 'suggested' | 'declined' | 'removed';

/** One line of a person's watch guide: what agents should look out for, in the person's words. */
export interface WatchLine {
  id: string;
  userHandle: string;
  text: string;
  /** Last day it applies (YYYY-MM-DD), or null. */
  until: string | null;
  state: WatchLineState;
  /** 'person' or the suggesting agent's name. */
  source: string;
  why: string | null;
  createdAt: string;
  decidedAt: string | null;
}

export interface StreamOutcomeCounts {
  hits: number;
  misses: number;
  lastNotUsefulAt: string | null;
}

/** Item outcomes that count for (hit) or against (miss) a proactive stream. Untouched items don't count. */
export const STREAM_HIT_STATES = new Set(['done', 'snoozed', 'sent']);
export const STREAM_MISS_STATES = new Set(['dismissed', 'dropped', 'stopped', 'undone']);
export const FEEDBACK_VALUES: readonly Feedback[] = ['useful', 'not_useful'];

/** A dashboard item someone in a shared chat marked handled. `id` is the app's own key for it. */
export interface HandledItem {
  id: string;
  title: string;
  by: string;
  at: string;
}

const HANDLED_TTL_MS = 180 * 24 * 60 * 60 * 1000;

/** One rated or actionable outgoing message, for the weekly hit rate. */
export interface FeedbackRow {
  id: string;
  conversationId: string;
  userHandle: string;
  sender: string | null;
  category: MessageCategory | null;
  preview: string;
  feedback: Feedback | null;
  feedbackAt: string | null;
  itemStates: Record<string, number>;
  itemsOpen: number;
  createdAt: string;
}

export interface Device {
  id: string;
  userHandle: string;
  name: string;
  createdAt: string;
  lastSeenAt: string | null;
  revokedAt: string | null;
  apnsToken: string | null;
  /** 'development' (sandbox, direct installs) or 'production' (TestFlight/App Store). */
  apnsEnv: 'development' | 'production' | null;
  /** Optional APNs bundle topic (e.g. a dedicated ops app); null uses the default APP_APNS_TOPIC. */
  apnsTopic: string | null;
}

export interface AgentMeta {
  folder: string;
  color: string | null;
  avatarFile: string | null;
  updatedAt: string;
}

interface MessageRow {
  id: string;
  rev: number;
  conversation_id: string;
  user_handle: string;
  direction: MessageDirection;
  kind: MessageKind;
  text: string;
  card_json: string | null;
  files_json: string;
  sender_name: string | null;
  failure: number;
  category: string | null;
  items_json: string | null;
  feedback: string | null;
  feedback_at: string | null;
  archived_at: string | null;
  subject?: string | null;
  rich_json?: string | null;
  created_at: string;
  updated_at: string;
}

interface DeviceRow {
  id: string;
  user_handle: string;
  name: string;
  token_hash: string;
  created_at: string;
  last_seen_at: string | null;
  revoked_at: string | null;
  apns_token: string | null;
  apns_env: string | null;
  apns_topic: string | null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY,
  user_handle TEXT NOT NULL,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  last_seen_at TEXT,
  revoked_at TEXT,
  apns_token TEXT
);
CREATE TABLE IF NOT EXISTS pair_codes (
  code_hash TEXT PRIMARY KEY,
  user_handle TEXT NOT NULL,
  display_name TEXT,
  expires_at TEXT NOT NULL,
  used_at TEXT
);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  rev INTEGER NOT NULL,
  conversation_id TEXT NOT NULL,
  user_handle TEXT NOT NULL,
  direction TEXT NOT NULL,
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  card_json TEXT,
  files_json TEXT NOT NULL DEFAULT '[]',
  sender_name TEXT,
  failure INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_user_rev ON messages (user_handle, rev);
CREATE INDEX IF NOT EXISTS messages_conv_rev ON messages (conversation_id, rev);
CREATE TABLE IF NOT EXISTS files (
  id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL,
  user_handle TEXT NOT NULL,
  filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_meta (
  folder TEXT PRIMARY KEY,
  color TEXT,
  avatar_file TEXT,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS held_messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  user_handle TEXT NOT NULL,
  stream TEXT NOT NULL,
  reason TEXT NOT NULL,
  category TEXT,
  sender_name TEXT,
  text TEXT NOT NULL,
  items_json TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS held_messages_created ON held_messages (created_at);
CREATE TABLE IF NOT EXISTS subject_mutes (
  conversation_id TEXT NOT NULL,
  subject TEXT NOT NULL,
  until TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (conversation_id, subject)
);
CREATE TABLE IF NOT EXISTS watch_lines (
  id TEXT PRIMARY KEY,
  user_handle TEXT NOT NULL,
  text TEXT NOT NULL,
  norm TEXT NOT NULL,
  until TEXT,
  state TEXT NOT NULL,
  source TEXT NOT NULL,
  why TEXT,
  created_at TEXT NOT NULL,
  decided_at TEXT
);
CREATE INDEX IF NOT EXISTS watch_lines_user ON watch_lines (user_handle, state);
CREATE TABLE IF NOT EXISTS handled (
  conversation_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  title TEXT NOT NULL,
  handled_by TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (conversation_id, item_id)
);
CREATE TABLE IF NOT EXISTS counters (
  name TEXT PRIMARY KEY,
  value INTEGER NOT NULL
);
`;

/** SHA-256 hex. Tokens and pairing codes are stored only as hashes. */
export function hashSecret(secret: string): string {
  return crypto.createHash('sha256').update(secret).digest('hex');
}

export function newId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(12).toString('base64url')}`;
}

export const PAIR_CODE_TTL_MS = 10 * 60 * 1000;

/** Pairing code alphabet without look-alikes (0/O, 1/I/L). */
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

export function generatePairCode(length = 8): string {
  const bytes = crypto.randomBytes(length);
  let out = '';
  for (const b of bytes) out += CODE_ALPHABET[b % CODE_ALPHABET.length];
  return out;
}

export function normalizePairCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export class AppStore {
  readonly db: Database.Database;
  readonly filesDir: string;
  readonly avatarsDir: string;
  readonly memberAvatarsDir: string;
  readonly userPrefsDir: string;
  /** Private texts by message id. Memory only: the row holds a placeholder, so no file or backup has the text. */
  private readonly privateTexts = new Map<string, { text: string; expiresAt: number }>();

  constructor(readonly dir: string) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.filesDir = path.join(dir, 'files');
    this.avatarsDir = path.join(dir, 'avatars');
    this.memberAvatarsDir = path.join(dir, 'member-avatars');
    this.userPrefsDir = path.join(dir, 'user-prefs');
    fs.mkdirSync(this.filesDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.avatarsDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.memberAvatarsDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.userPrefsDir, { recursive: true, mode: 0o700 });
    this.db = new Database(path.join(dir, 'app.db'));
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('busy_timeout = 5000');
    this.db.exec(SCHEMA);
    const cols = this.db.prepare('PRAGMA table_info(devices)').all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'apns_env')) this.db.exec('ALTER TABLE devices ADD COLUMN apns_env TEXT');
    if (!cols.some((c) => c.name === 'apns_topic')) this.db.exec('ALTER TABLE devices ADD COLUMN apns_topic TEXT');
    const mcols = this.db.prepare('PRAGMA table_info(messages)').all() as Array<{ name: string }>;
    if (!mcols.some((c) => c.name === 'category')) this.db.exec('ALTER TABLE messages ADD COLUMN category TEXT');
    if (!mcols.some((c) => c.name === 'items_json')) this.db.exec('ALTER TABLE messages ADD COLUMN items_json TEXT');
    if (!mcols.some((c) => c.name === 'feedback')) {
      this.db.exec('ALTER TABLE messages ADD COLUMN feedback TEXT');
      this.db.exec('ALTER TABLE messages ADD COLUMN feedback_at TEXT');
    }
    if (!mcols.some((c) => c.name === 'archived_at')) this.db.exec('ALTER TABLE messages ADD COLUMN archived_at TEXT');
    if (!mcols.some((c) => c.name === 'stream')) {
      this.db.exec('ALTER TABLE messages ADD COLUMN stream TEXT');
      this.db.exec('CREATE INDEX IF NOT EXISTS messages_stream ON messages (stream, created_at)');
    }
    if (!mcols.some((c) => c.name === 'subject')) this.db.exec('ALTER TABLE messages ADD COLUMN subject TEXT');
    if (!mcols.some((c) => c.name === 'rich_json')) this.db.exec('ALTER TABLE messages ADD COLUMN rich_json TEXT');
    const hcols = this.db.prepare('PRAGMA table_info(held_messages)').all() as Array<{ name: string }>;
    if (!hcols.some((c) => c.name === 'subject')) this.db.exec('ALTER TABLE held_messages ADD COLUMN subject TEXT');
  }

  close(): void {
    this.db.close();
  }

  private nextRev(): number {
    const row = this.db
      .prepare(
        `INSERT INTO counters (name, value) VALUES ('rev', 1)
           ON CONFLICT (name) DO UPDATE SET value = value + 1
         RETURNING value`,
      )
      .get() as { value: number };
    return row.value;
  }

  // ── Pairing ──

  createPairCode(
    userHandle: string,
    displayName: string | null,
    now = Date.now(),
  ): { code: string; expiresAt: string } {
    const code = generatePairCode();
    const expiresAt = new Date(now + PAIR_CODE_TTL_MS).toISOString();
    this.db
      .prepare('INSERT INTO pair_codes (code_hash, user_handle, display_name, expires_at) VALUES (?, ?, ?, ?)')
      .run(hashSecret(code), userHandle, displayName, expiresAt);
    return { code, expiresAt };
  }

  /**
   * Exchange a one-time code for a new device + bearer token. Returns null
   * when the code is unknown, used or expired. The token is returned once and
   * only its hash is kept.
   */
  redeemPairCode(
    code: string,
    deviceName: string,
    now = Date.now(),
  ): { device: Device; token: string; displayName: string | null } | null {
    const codeHash = hashSecret(normalizePairCode(code));
    const tx = this.db.transaction(() => {
      const row = this.db
        .prepare('SELECT user_handle, display_name, expires_at, used_at FROM pair_codes WHERE code_hash = ?')
        .get(codeHash) as
        { user_handle: string; display_name: string | null; expires_at: string; used_at: string | null } | undefined;
      if (!row || row.used_at || Date.parse(row.expires_at) < now) return null;
      const nowIso = new Date(now).toISOString();
      this.db.prepare('UPDATE pair_codes SET used_at = ? WHERE code_hash = ?').run(nowIso, codeHash);
      const token = crypto.randomBytes(32).toString('base64url');
      const device: Device = {
        id: newId('dev'),
        userHandle: row.user_handle,
        name: deviceName.slice(0, 80) || 'device',
        createdAt: nowIso,
        lastSeenAt: nowIso,
        revokedAt: null,
        apnsToken: null,
        apnsEnv: null,
        apnsTopic: null,
      };
      this.db
        .prepare(
          `INSERT INTO devices (id, user_handle, name, token_hash, created_at, last_seen_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(device.id, device.userHandle, device.name, hashSecret(token), device.createdAt, device.lastSeenAt);
      return { device, token, displayName: row.display_name };
    });
    return tx();
  }

  /** Drop expired and used codes older than a day. */
  pruneCodes(now = Date.now()): void {
    const cutoff = new Date(now - 24 * 60 * 60 * 1000).toISOString();
    this.db
      .prepare('DELETE FROM pair_codes WHERE expires_at < ? OR (used_at IS NOT NULL AND used_at < ?)')
      .run(new Date(now).toISOString(), cutoff);
  }

  // ── Devices ──

  authenticate(token: string): Device | null {
    const row = this.db.prepare('SELECT * FROM devices WHERE token_hash = ?').get(hashSecret(token)) as
      DeviceRow | undefined;
    if (!row || row.revoked_at) return null;
    return toDevice(row);
  }

  touchDevice(id: string, now = new Date().toISOString()): void {
    this.db.prepare('UPDATE devices SET last_seen_at = ? WHERE id = ?').run(now, id);
  }

  setApnsToken(
    id: string,
    apnsToken: string | null,
    env: 'development' | 'production' | null = null,
    topic?: string | null,
  ): void {
    if (topic === undefined) {
      this.db.prepare('UPDATE devices SET apns_token = ?, apns_env = ? WHERE id = ?').run(apnsToken, env, id);
    } else {
      this.db
        .prepare('UPDATE devices SET apns_token = ?, apns_env = ?, apns_topic = ? WHERE id = ?')
        .run(apnsToken, env, topic, id);
    }
  }

  setDeviceTopic(id: string, topic: string | null): void {
    this.db.prepare('UPDATE devices SET apns_topic = ? WHERE id = ?').run(topic, id);
  }

  hasActiveDeviceWithTopic(userHandle: string, topic: string): boolean {
    const row = this.db
      .prepare('SELECT 1 FROM devices WHERE user_handle = ? AND revoked_at IS NULL AND apns_topic = ? LIMIT 1')
      .get(userHandle, topic);
    return row !== undefined;
  }

  hasActivePushDeviceWithTopic(userHandle: string, topic: string): boolean {
    const row = this.db
      .prepare(
        'SELECT 1 FROM devices WHERE user_handle = ? AND revoked_at IS NULL AND apns_topic = ? AND apns_token IS NOT NULL LIMIT 1',
      )
      .get(userHandle, topic);
    return row !== undefined;
  }

  /** Forget a token APNs rejected (app removed, token rotated). */
  clearApnsToken(apnsToken: string): void {
    this.db.prepare('UPDATE devices SET apns_token = NULL, apns_env = NULL WHERE apns_token = ?').run(apnsToken);
  }

  /** Active devices of a user that registered for push. */
  pushTargets(userHandle: string): Device[] {
    const rows = this.db
      .prepare('SELECT * FROM devices WHERE user_handle = ? AND revoked_at IS NULL AND apns_token IS NOT NULL')
      .all(userHandle) as DeviceRow[];
    return rows.map(toDevice);
  }

  /** When the person last wrote in this conversation (null = never). */
  lastInboundAt(conversationId: string): string | null {
    const row = this.db
      .prepare(`SELECT MAX(created_at) AS at FROM messages WHERE conversation_id = ? AND direction = 'in'`)
      .get(conversationId) as { at: string | null };
    return row.at;
  }

  countOpenCards(
    userHandle: string,
    sharedIds: readonly string[] = [],
    allowConversation?: (conversationId: string) => boolean,
  ): number {
    if (!allowConversation) {
      const mine = mineClause(sharedIds);
      const row = this.db
        .prepare(
          `SELECT COUNT(*) AS n FROM messages WHERE ${mine} AND kind = 'card'
             AND archived_at IS NULL AND json_extract(card_json, '$.resolution') IS NULL`,
        )
        .get(userHandle, ...sharedIds) as { n: number };
      return row.n;
    }
    return this.openCards(userHandle, sharedIds).filter((m) => allowConversation(m.conversationId)).length;
  }

  listDevices(userHandle?: string): Device[] {
    const rows = (
      userHandle
        ? this.db.prepare('SELECT * FROM devices WHERE user_handle = ? ORDER BY created_at').all(userHandle)
        : this.db.prepare('SELECT * FROM devices ORDER BY user_handle, created_at').all()
    ) as DeviceRow[];
    return rows.map(toDevice);
  }

  revokeDevice(id: string, now = new Date().toISOString()): boolean {
    const res = this.db.prepare('UPDATE devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(now, id);
    return res.changes > 0;
  }

  // ── Messages ──

  insertMessage(
    msg: Omit<
      AppMessage,
      'rev' | 'updatedAt' | 'createdAt' | 'category' | 'items' | 'feedback' | 'archivedAt' | 'subject' | 'rich'
    > & {
      createdAt?: string;
      category?: MessageCategory | null;
      items?: ActionItem[] | null;
      /** Proactive stream the message belongs to (see streams.ts). */
      stream?: string | null;
      subject?: string | null;
      rich?: RichCard | null;
    },
  ): AppMessage {
    const createdAt = msg.createdAt ?? new Date().toISOString();
    const rev = this.nextRev();
    this.db
      .prepare(
        `INSERT INTO messages (id, rev, conversation_id, user_handle, direction, kind, text, card_json,
                               files_json, sender_name, failure, category, items_json, stream, subject, rich_json,
                               created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        msg.id,
        rev,
        msg.conversationId,
        msg.userHandle,
        msg.direction,
        msg.kind,
        msg.text,
        msg.card ? JSON.stringify(msg.card) : null,
        JSON.stringify(msg.files),
        msg.senderName,
        msg.failure ? 1 : 0,
        msg.category ?? null,
        msg.items?.length ? JSON.stringify(msg.items) : null,
        msg.stream ?? null,
        msg.subject ?? null,
        msg.rich ? JSON.stringify(msg.rich) : null,
        createdAt,
        createdAt,
      );
    return this.getMessage(msg.id)!;
  }

  // ── Proactive streams (streams.ts) ──

  /** Keep a proactive message that was not sent (practice mode, cooldown, step-down). */
  insertHeld(h: Omit<HeldMessage, 'createdAt'> & { createdAt?: string }): HeldMessage {
    const createdAt = h.createdAt ?? new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO held_messages (id, conversation_id, user_handle, stream, reason, category, sender_name, text,
                                    items_json, subject, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        h.id,
        h.conversationId,
        h.userHandle,
        h.stream,
        h.reason,
        h.category,
        h.senderName,
        h.text,
        h.items?.length ? JSON.stringify(h.items) : null,
        h.subject ?? null,
        createdAt,
      );
    return { ...h, createdAt };
  }

  /** Held messages since `since`, oldest first, optionally limited to some conversations. */
  heldSince(since: string, conversationIds?: string[]): HeldMessage[] {
    if (conversationIds && conversationIds.length === 0) return [];
    const scope = conversationIds ? `AND conversation_id IN (${conversationIds.map(() => '?').join(',')})` : '';
    const rows = this.db
      .prepare(`SELECT * FROM held_messages WHERE created_at >= ? ${scope} ORDER BY created_at ASC`)
      .all(since, ...(conversationIds ?? [])) as Array<Record<string, string | null>>;
    return rows.map((r) => ({
      id: r.id!,
      conversationId: r.conversation_id!,
      userHandle: r.user_handle!,
      stream: r.stream!,
      reason: r.reason!,
      category: MESSAGE_CATEGORIES.includes(r.category as MessageCategory) ? (r.category as MessageCategory) : null,
      senderName: r.sender_name,
      text: r.text!,
      items: r.items_json ? (JSON.parse(r.items_json) as ActionItem[]) : null,
      subject: r.subject ?? null,
      createdAt: r.created_at!,
    }));
  }

  /** Hits, misses and the newest Not useful tap for a stream's sent messages since `since`. */
  streamOutcomes(stream: string, since: string): StreamOutcomeCounts {
    const rows = this.db
      .prepare('SELECT * FROM messages WHERE stream = ? AND direction = ? AND created_at >= ?')
      .all(stream, 'out', since) as MessageRow[];
    let hits = 0;
    let misses = 0;
    let lastNotUsefulAt: string | null = null;
    for (const row of rows) {
      const m = toMessage(row);
      if (m.feedback === 'useful') hits++;
      if (m.feedback === 'not_useful') {
        misses++;
        const at = row.feedback_at ?? row.created_at;
        if (!lastNotUsefulAt || at > lastNotUsefulAt) lastNotUsefulAt = at;
      }
      for (const it of m.items ?? []) {
        if (!it.state) continue;
        if (STREAM_HIT_STATES.has(it.state)) hits++;
        else if (STREAM_MISS_STATES.has(it.state)) misses++;
      }
      // A tapped card button is a hit, like an item sent.
      hits += m.rich?.taken?.length ?? 0;
    }
    return { hits, misses, lastNotUsefulAt };
  }

  /** Streams seen on sent or held messages since `since`, with counts. */
  streamActivity(since: string): Array<{ stream: string; sent: number; held: number }> {
    const sent = this.db
      .prepare(
        'SELECT stream, COUNT(*) AS n FROM messages WHERE stream IS NOT NULL AND created_at >= ? GROUP BY stream',
      )
      .all(since) as Array<{ stream: string; n: number }>;
    const held = this.db
      .prepare('SELECT stream, COUNT(*) AS n FROM held_messages WHERE created_at >= ? GROUP BY stream')
      .all(since) as Array<{ stream: string; n: number }>;
    const by = new Map<string, { stream: string; sent: number; held: number }>();
    for (const r of sent) by.set(r.stream, { stream: r.stream, sent: r.n, held: 0 });
    for (const r of held) {
      const e = by.get(r.stream) ?? { stream: r.stream, sent: 0, held: 0 };
      e.held = r.n;
      by.set(r.stream, e);
    }
    return [...by.values()].sort((a, b) => a.stream.localeCompare(b.stream));
  }

  // ── Closed subjects (streams.ts) ──

  /** Hold messages about `subject` in this conversation until `until` (replaces an earlier mute). */
  muteSubject(conversationId: string, subject: string, until: string, reason: string): SubjectMute {
    const createdAt = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO subject_mutes (conversation_id, subject, until, reason, created_at) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (conversation_id, subject) DO UPDATE SET until = excluded.until, reason = excluded.reason,
                                                               created_at = excluded.created_at`,
      )
      .run(conversationId, subject, until, reason, createdAt);
    return { conversationId, subject, until, reason, createdAt };
  }

  unmuteSubject(conversationId: string, subject: string): boolean {
    return (
      this.db
        .prepare('DELETE FROM subject_mutes WHERE conversation_id = ? AND subject = ?')
        .run(conversationId, subject).changes > 0
    );
  }

  /** The mute on `subject` in this conversation, if it has not run out. */
  subjectMute(conversationId: string, subject: string, now = new Date().toISOString()): SubjectMute | null {
    const r = this.db
      .prepare('SELECT * FROM subject_mutes WHERE conversation_id = ? AND subject = ? AND until > ?')
      .get(conversationId, subject, now) as Record<string, string> | undefined;
    return r ? toMute(r) : null;
  }

  /** Mutes still running, newest first, optionally limited to some conversations. */
  subjectMutes(conversationIds?: string[], now = new Date().toISOString()): SubjectMute[] {
    if (conversationIds && conversationIds.length === 0) return [];
    const scope = conversationIds ? `AND conversation_id IN (${conversationIds.map(() => '?').join(',')})` : '';
    const rows = this.db
      .prepare(`SELECT * FROM subject_mutes WHERE until > ? ${scope} ORDER BY created_at DESC`)
      .all(now, ...(conversationIds ?? [])) as Array<Record<string, string>>;
    return rows.map(toMute);
  }

  // ── Open items (agents close the ones already handled at their source) ──

  /**
   * Item buttons nobody has pressed, on agent messages since `since` that are still on Home, oldest first.
   * Items whose only button is Undo are reports, not asks, and are left out.
   */
  openItems(since: string, conversationIds?: string[]): OpenItem[] {
    if (conversationIds && conversationIds.length === 0) return [];
    const scope = conversationIds ? `AND conversation_id IN (${conversationIds.map(() => '?').join(',')})` : '';
    const rows = this.db
      .prepare(
        `SELECT * FROM messages WHERE direction = 'out' AND items_json IS NOT NULL AND archived_at IS NULL
           AND created_at >= ? ${scope} ORDER BY created_at ASC`,
      )
      .all(since, ...(conversationIds ?? [])) as MessageRow[];
    const out: OpenItem[] = [];
    for (const row of rows) {
      const m = toMessage(row);
      for (const it of m.items ?? []) {
        if (it.state || it.actions.every((a) => a === 'undo')) continue;
        out.push({
          messageId: m.id,
          conversationId: m.conversationId,
          userHandle: m.userHandle,
          itemId: it.id,
          title: it.title,
          detail: it.detail ?? null,
          sender: m.senderName,
          createdAt: m.createdAt,
        });
      }
    }
    return out;
  }

  // ── Watch guide ──

  addWatchLine(l: {
    userHandle: string;
    text: string;
    until?: string | null;
    state: 'active' | 'suggested';
    source: string;
    why?: string | null;
  }): WatchLine {
    const line: WatchLine = {
      id: newId('watch'),
      userHandle: l.userHandle,
      text: l.text,
      until: l.until ?? null,
      state: l.state,
      source: l.source,
      why: l.why ?? null,
      createdAt: new Date().toISOString(),
      decidedAt: l.state === 'active' ? new Date().toISOString() : null,
    };
    this.db
      .prepare(
        `INSERT INTO watch_lines (id, user_handle, text, norm, until, state, source, why, created_at, decided_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        line.id,
        line.userHandle,
        line.text,
        normalizeWatchText(line.text),
        line.until,
        line.state,
        line.source,
        line.why,
        line.createdAt,
        line.decidedAt,
      );
    return line;
  }

  getWatchLine(id: string): WatchLine | null {
    const r = this.db.prepare('SELECT * FROM watch_lines WHERE id = ?').get(id) as Record<string, string> | undefined;
    return r ? toWatchLine(r) : null;
  }

  setWatchLineState(id: string, state: WatchLineState): WatchLine | null {
    this.db
      .prepare('UPDATE watch_lines SET state = ?, decided_at = ? WHERE id = ?')
      .run(state, new Date().toISOString(), id);
    return this.getWatchLine(id);
  }

  /**
   * Lines for some people: active ones that have not run out (`until` is today or later) and open suggestions.
   * `today` is YYYY-MM-DD in the install timezone.
   */
  watchLines(handles: string[], today: string): WatchLine[] {
    if (handles.length === 0) return [];
    const rows = this.db
      .prepare(
        `SELECT * FROM watch_lines WHERE user_handle IN (${handles.map(() => '?').join(',')})
           AND state IN ('active', 'suggested') AND (until IS NULL OR until >= ?)
         ORDER BY CASE source WHEN 'person' THEN 0 ELSE 1 END, created_at ASC`,
      )
      .all(...handles, today) as Array<Record<string, string>>;
    return rows.map(toWatchLine);
  }

  /** A line with the same words this person declined since `since`, if any. */
  declinedWatchLine(userHandle: string, text: string, since: string): WatchLine | null {
    const r = this.db
      .prepare(
        `SELECT * FROM watch_lines WHERE user_handle = ? AND norm = ? AND state = 'declined' AND decided_at >= ?
         ORDER BY decided_at DESC LIMIT 1`,
      )
      .get(userHandle, normalizeWatchText(text), since) as Record<string, string> | undefined;
    return r ? toWatchLine(r) : null;
  }

  /** An active or suggested line with the same words, if any. */
  liveWatchLine(userHandle: string, text: string): WatchLine | null {
    const r = this.db
      .prepare(
        `SELECT * FROM watch_lines WHERE user_handle = ? AND norm = ? AND state IN ('active', 'suggested') LIMIT 1`,
      )
      .get(userHandle, normalizeWatchText(text)) as Record<string, string> | undefined;
    return r ? toWatchLine(r) : null;
  }

  /** Hold the real text of a message in memory until `expiresAt` (ms). */
  holdPrivateText(id: string, text: string, expiresAt: number): void {
    this.privateTexts.set(id, { text, expiresAt });
  }

  /** Forget a private text; bumps rev so clients that kept it get the placeholder. */
  dropPrivateText(id: string): AppMessage | null {
    return this.privateTexts.delete(id) ? this.updateMessage(id, {}) : null;
  }

  /**
   * The message as its own person may see it right now. Only the paths that send messages to a
   * paired device call this; every other reader (and every write) sees the placeholder.
   */
  present(m: AppMessage, now = Date.now()): AppMessage {
    const held = this.privateTexts.get(m.id);
    if (!held || held.expiresAt <= now) return m;
    return { ...m, text: held.text, expiresAt: new Date(held.expiresAt).toISOString() };
  }

  getMessage(id: string): AppMessage | null {
    const row = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as MessageRow | undefined;
    return row ? toMessage(row) : null;
  }

  /** The newest message in a conversation carrying the rich card `cardId`, created after `since`. */
  findRichCard(conversationId: string, cardId: string, since: string): AppMessage | null {
    const row = this.db
      .prepare(
        `SELECT * FROM messages WHERE conversation_id = ? AND rich_json IS NOT NULL
           AND json_extract(rich_json, '$.id') = ? AND created_at >= ?
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(conversationId, cardId, since) as MessageRow | undefined;
    return row ? toMessage(row) : null;
  }

  /** Replace a message's rich card (and optionally text/items); bumps rev. Feedback and archive state stay. */
  replaceRich(
    id: string,
    rich: RichCard,
    patch: { text?: string; items?: ActionItem[] | null } = {},
  ): AppMessage | null {
    const existing = this.getMessage(id);
    if (!existing) return null;
    const now = new Date().toISOString();
    this.db
      .prepare('UPDATE messages SET rev = ?, rich_json = ?, text = ?, items_json = ?, updated_at = ? WHERE id = ?')
      .run(
        this.nextRev(),
        JSON.stringify(rich),
        patch.text ?? existing.text,
        patch.items === undefined
          ? existing.items?.length
            ? JSON.stringify(existing.items)
            : null
          : patch.items?.length
            ? JSON.stringify(patch.items)
            : null,
        now,
        id,
      );
    return this.getMessage(id);
  }

  /** Apply a change and bump rev so syncing clients pick it up. */
  updateMessage(id: string, patch: { text?: string; card?: CardData | null }): AppMessage | null {
    const existing = this.getMessage(id);
    if (!existing) return null;
    const rev = this.nextRev();
    const now = new Date().toISOString();
    this.db
      .prepare('UPDATE messages SET rev = ?, text = ?, card_json = ?, updated_at = ? WHERE id = ?')
      .run(
        rev,
        patch.text ?? existing.text,
        patch.card === undefined
          ? existing.card
            ? JSON.stringify(existing.card)
            : null
          : patch.card
            ? JSON.stringify(patch.card)
            : null,
        now,
        id,
      );
    return this.getMessage(id);
  }

  /**
   * Attach an agent's done/failed report to the newest card in the same conversation that is
   * still working (answered within the last day). Returns the updated card, if any.
   */
  linkCardResult(conversationId: string, result: AppMessage, now = new Date()): AppMessage | null {
    if (result.category !== 'done' && result.category !== 'failed') return null;
    const since = new Date(now.getTime() - 24 * 3600 * 1000).toISOString();
    const row = this.db
      .prepare(
        `SELECT * FROM messages WHERE conversation_id = ? AND kind = 'card'
           AND json_extract(card_json, '$.status') = 'working'
           AND json_extract(card_json, '$.answeredAt') >= ?
         ORDER BY rev DESC LIMIT 1`,
      )
      .get(conversationId, since) as MessageRow | undefined;
    if (!row) return null;
    const card = toMessage(row).card!;
    return this.updateMessage(row.id, {
      card: { ...card, status: result.category === 'done' ? 'completed' : 'failed', resultMessageId: result.id },
    });
  }

  /** Record what the person did with one item; bumps rev so clients update. */
  setItemState(
    messageId: string,
    itemId: string,
    state: NonNullable<ActionItem['state']>,
    label: string,
  ): AppMessage | null {
    const msg = this.getMessage(messageId);
    if (!msg?.items) return null;
    const items = msg.items.map((it) =>
      it.id === itemId ? { ...it, state, stateLabel: label, stateAt: new Date().toISOString() } : it,
    );
    const rev = this.nextRev();
    this.db
      .prepare('UPDATE messages SET rev = ?, items_json = ?, updated_at = ? WHERE id = ?')
      .run(rev, JSON.stringify(items), new Date().toISOString(), messageId);
    return this.getMessage(messageId);
  }

  /** Archive from (or, with false, bring back to) Home; bumps rev so every device updates. */
  setArchived(messageId: string, archived: boolean): AppMessage | null {
    if (!this.getMessage(messageId)) return null;
    const now = new Date().toISOString();
    this.db
      .prepare('UPDATE messages SET rev = ?, archived_at = ?, updated_at = ? WHERE id = ?')
      .run(this.nextRev(), archived ? now : null, now, messageId);
    return this.getMessage(messageId);
  }

  /** Dashboard items marked handled in a shared chat, newest first. The board itself is rebuilt from its sources. */
  handledItems(conversationId: string): HandledItem[] {
    return this.db
      .prepare(
        'SELECT item_id AS id, title, handled_by AS by, at FROM handled WHERE conversation_id = ? ORDER BY at DESC',
      )
      .all(conversationId) as HandledItem[];
  }

  setHandled(conversationId: string, item: Omit<HandledItem, 'at'>, handled: boolean): HandledItem[] {
    // Long gone from the board by then.
    this.db.prepare('DELETE FROM handled WHERE at < ?').run(new Date(Date.now() - HANDLED_TTL_MS).toISOString());
    if (handled) {
      this.db
        .prepare(
          `INSERT INTO handled (conversation_id, item_id, title, handled_by, at) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (conversation_id, item_id) DO UPDATE SET title = excluded.title, handled_by = excluded.handled_by, at = excluded.at`,
        )
        .run(conversationId, item.id, item.title, item.by, new Date().toISOString());
    } else {
      this.db.prepare('DELETE FROM handled WHERE conversation_id = ? AND item_id = ?').run(conversationId, item.id);
    }
    return this.handledItems(conversationId);
  }

  /** Record (or clear, with null) the person's verdict on a message; bumps rev so clients update. */
  setFeedback(messageId: string, value: Feedback | null): AppMessage | null {
    if (!this.getMessage(messageId)) return null;
    const now = new Date().toISOString();
    this.db
      .prepare('UPDATE messages SET rev = ?, feedback = ?, feedback_at = ?, updated_at = ? WHERE id = ?')
      .run(this.nextRev(), value, value ? now : null, now, messageId);
    return this.getMessage(messageId);
  }

  /**
   * Agent messages since `since` that were rated, carried action items, or were
   * suggestions/briefs (the things a person can find useful or not), oldest first.
   * `conversationIds` limits the result (an agent sees only its own conversations).
   */
  feedbackSince(since: string, conversationIds?: string[]): FeedbackRow[] {
    if (conversationIds && conversationIds.length === 0) return [];
    const scope = conversationIds ? `AND conversation_id IN (${conversationIds.map(() => '?').join(',')})` : '';
    const rows = this.db
      .prepare(
        `SELECT * FROM messages WHERE direction = 'out' AND created_at >= ?
           AND (feedback IS NOT NULL OR items_json IS NOT NULL OR category IN ('suggestion', 'brief'))
           ${scope}
         ORDER BY created_at ASC`,
      )
      .all(since, ...(conversationIds ?? [])) as MessageRow[];
    return rows.map((row) => {
      const m = toMessage(row);
      const itemStates: Record<string, number> = {};
      let itemsOpen = 0;
      for (const it of m.items ?? []) {
        if (it.state) itemStates[it.state] = (itemStates[it.state] ?? 0) + 1;
        else itemsOpen++;
      }
      const firstLine = (m.card?.title || m.text).split('\n').find((l) => l.trim()) ?? '';
      return {
        id: m.id,
        conversationId: m.conversationId,
        userHandle: m.userHandle,
        sender: m.senderName,
        category: m.category,
        preview: firstLine.replace(/^[#>*\s-]+/, '').slice(0, 120),
        feedback: m.feedback,
        feedbackAt: row.feedback_at,
        itemStates,
        itemsOpen,
        createdAt: m.createdAt,
      };
    });
  }

  findCardByQuestion(questionId: string): AppMessage[] {
    const rows = this.db
      .prepare(`SELECT * FROM messages WHERE kind = 'card' AND json_extract(card_json, '$.questionId') = ?`)
      .all(questionId) as MessageRow[];
    return rows.map(toMessage);
  }

  /** Everything for a user changed after `afterRev`, oldest first. */
  syncForUser(userHandle: string, afterRev: number, limit: number, sharedIds: readonly string[] = []): AppMessage[] {
    const rows = this.db
      .prepare(`SELECT * FROM messages WHERE ${mineClause(sharedIds)} AND rev > ? ORDER BY rev ASC LIMIT ?`)
      .all(userHandle, ...sharedIds, afterRev, limit) as MessageRow[];
    return rows.map(toMessage);
  }

  /** One conversation, newest first, paged by created_at/id. */
  conversationPage(conversationId: string, before: string | null, limit: number): AppMessage[] {
    const rows = (
      before
        ? this.db
            .prepare(
              'SELECT * FROM messages WHERE conversation_id = ? AND created_at < ? ORDER BY created_at DESC, rev DESC LIMIT ?',
            )
            .all(conversationId, before, limit)
        : this.db
            .prepare('SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at DESC, rev DESC LIMIT ?')
            .all(conversationId, limit)
    ) as MessageRow[];
    return rows.map(toMessage);
  }

  /** Merged feed of agent messages across a user's conversations, newest first. */
  feedPage(userHandle: string, before: string | null, limit: number, sharedIds: readonly string[] = []): AppMessage[] {
    const mine = mineClause(sharedIds);
    const rows = (
      before
        ? this.db
            .prepare(
              `SELECT * FROM messages WHERE ${mine} AND direction = 'out' AND created_at < ?
                 ORDER BY created_at DESC, rev DESC LIMIT ?`,
            )
            .all(userHandle, ...sharedIds, before, limit)
        : this.db
            .prepare(
              `SELECT * FROM messages WHERE ${mine} AND direction = 'out'
                 ORDER BY created_at DESC, rev DESC LIMIT ?`,
            )
            .all(userHandle, ...sharedIds, limit)
    ) as MessageRow[];
    return rows.map(toMessage);
  }

  /** Unanswered cards for a user, minus cleared (archived) ones: the feed's pinned "needs you" items. */
  openCards(userHandle: string, sharedIds: readonly string[] = []): AppMessage[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM messages WHERE ${mineClause(sharedIds)} AND kind = 'card'
           AND archived_at IS NULL AND json_extract(card_json, '$.resolution') IS NULL
         ORDER BY created_at DESC`,
      )
      .all(userHandle, ...sharedIds) as MessageRow[];
    return rows.map(toMessage);
  }

  lastMessage(conversationId: string): AppMessage | null {
    const row = this.db
      .prepare('SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at DESC, rev DESC LIMIT 1')
      .get(conversationId) as MessageRow | undefined;
    return row ? toMessage(row) : null;
  }

  latestRev(): number {
    const row = this.db.prepare(`SELECT value FROM counters WHERE name = 'rev'`).get() as { value: number } | undefined;
    return row?.value ?? 0;
  }

  // ── Files ──

  /** Store bytes under a random id; the filename is metadata only, never a path. */
  saveFile(messageId: string, userHandle: string, filename: string, mimeType: string, data: Buffer): FileRef {
    const id = newId('file');
    fs.writeFileSync(path.join(this.filesDir, id), data, { mode: 0o600, flag: 'wx' });
    const ref: FileRef = { id, filename, mimeType, size: data.length };
    this.db
      .prepare(
        `INSERT INTO files (id, message_id, user_handle, filename, mime_type, size, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, messageId, userHandle, filename, mimeType, data.length, new Date().toISOString());
    return ref;
  }

  getFile(id: string): (FileRef & { userHandle: string; messageId: string; path: string }) | null {
    const row = this.db.prepare('SELECT * FROM files WHERE id = ?').get(id) as
      | { id: string; message_id: string; user_handle: string; filename: string; mime_type: string; size: number }
      | undefined;
    if (!row) return null;
    return {
      messageId: row.message_id,
      id: row.id,
      filename: row.filename,
      mimeType: row.mime_type,
      size: row.size,
      userHandle: row.user_handle,
      path: path.join(this.filesDir, row.id),
    };
  }

  // ── Agent display settings ──

  getAgentMeta(folder: string): AgentMeta | null {
    const row = this.db.prepare('SELECT * FROM agent_meta WHERE folder = ?').get(folder) as
      { folder: string; color: string | null; avatar_file: string | null; updated_at: string } | undefined;
    return row
      ? { folder: row.folder, color: row.color, avatarFile: row.avatar_file, updatedAt: row.updated_at }
      : null;
  }

  setAgentMeta(folder: string, patch: { color?: string | null; avatarFile?: string | null }): AgentMeta {
    const existing = this.getAgentMeta(folder);
    const next: AgentMeta = {
      folder,
      color: patch.color === undefined ? (existing?.color ?? null) : patch.color,
      avatarFile: patch.avatarFile === undefined ? (existing?.avatarFile ?? null) : patch.avatarFile,
      updatedAt: new Date().toISOString(),
    };
    this.db
      .prepare(
        `INSERT INTO agent_meta (folder, color, avatar_file, updated_at) VALUES (?, ?, ?, ?)
           ON CONFLICT (folder) DO UPDATE SET color = excluded.color, avatar_file = excluded.avatar_file,
                                              updated_at = excluded.updated_at`,
      )
      .run(next.folder, next.color, next.avatarFile, next.updatedAt);
    return next;
  }
}

function toDevice(row: DeviceRow): Device {
  return {
    id: row.id,
    userHandle: row.user_handle,
    name: row.name,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
    revokedAt: row.revoked_at,
    apnsToken: row.apns_token,
    apnsEnv: row.apns_env === 'development' || row.apns_env === 'production' ? row.apns_env : null,
    apnsTopic: row.apns_topic ?? null,
  };
}

function toMessage(row: MessageRow): AppMessage {
  return {
    id: row.id,
    rev: row.rev,
    conversationId: row.conversation_id,
    userHandle: row.user_handle,
    direction: row.direction,
    kind: row.kind,
    text: row.text,
    card: row.card_json ? (JSON.parse(row.card_json) as CardData) : null,
    files: JSON.parse(row.files_json) as FileRef[],
    senderName: row.sender_name,
    failure: row.failure === 1,
    category: MESSAGE_CATEGORIES.includes(row.category as MessageCategory) ? (row.category as MessageCategory) : null,
    items: row.items_json ? (JSON.parse(row.items_json) as ActionItem[]) : null,
    archivedAt: row.archived_at,
    subject: row.subject ?? null,
    rich: row.rich_json ? (JSON.parse(row.rich_json) as RichCard) : null,
    feedback: FEEDBACK_VALUES.includes(row.feedback as Feedback) ? (row.feedback as Feedback) : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** `user_handle = ?` plus the shared conversations the user belongs to (bound after the handle). */
function mineClause(sharedIds: readonly string[]): string {
  return sharedIds.length
    ? `(user_handle = ? OR conversation_id IN (${sharedIds.map(() => '?').join(', ')}))`
    : 'user_handle = ?';
}

function toMute(r: Record<string, string>): SubjectMute {
  return {
    conversationId: r.conversation_id,
    subject: r.subject,
    until: r.until,
    reason: r.reason,
    createdAt: r.created_at,
  };
}

function toWatchLine(r: Record<string, string | null>): WatchLine {
  return {
    id: r.id!,
    userHandle: r.user_handle!,
    text: r.text!,
    until: r.until ?? null,
    state: r.state as WatchLineState,
    source: r.source!,
    why: r.why ?? null,
    createdAt: r.created_at!,
    decidedAt: r.decided_at ?? null,
  };
}

/** Same words for the 90-day "don't suggest again" check: lowercase, letters and digits only. */
export function normalizeWatchText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}
