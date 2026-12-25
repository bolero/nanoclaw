/**
 * Tests for FTS5 cross-session search (`ncl sessions search`) and safe
 * closed-session disk pruning (`ncl sessions prune`).
 */
import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../config.js', async () => {
  const actual = await vi.importActual<typeof import('../../config.js')>('../../config.js');
  return { ...actual, DATA_DIR: '/tmp/nanoclaw-test-cross-session-search' };
});

import { closeDb, createAgentGroup, initTestDb, runMigrations } from '../../db/index.js';
import { createMessagingGroup } from '../../db/messaging-groups.js';
import { createSession, updateSession } from '../../db/sessions.js';
import { initSessionFolder, sessionDir, writeOutboundDirect, writeSessionMessage } from '../../session-manager.js';
import type { CallerContext } from '../../cli/frame.js';
import { formatSearchHits, pruneClosedSessions, sessionSearch } from './search.js';

const TEST_DIR = '/tmp/nanoclaw-test-cross-session-search';
const AG_A = 'ag-alpha';
const AG_B = 'ag-beta';
const MG_A1 = 'mg-chat-a1';
const MG_A2 = 'mg-chat-a2';
const MG_B1 = 'mg-chat-b1';
const SESS_A1 = 'sess-a1';
const SESS_A_OTHER_CHAT = 'sess-a-other-chat';
const SESS_A_TASK = 'sess-a-task';
const SESS_B1 = 'sess-b1';

const HOST: CallerContext = { caller: 'host' };
const AGENT_A_CHAT1: CallerContext = {
  caller: 'agent',
  sessionId: SESS_A1,
  agentGroupId: AG_A,
  messagingGroupId: MG_A1,
};
const AGENT_A_CHAT2: CallerContext = {
  caller: 'agent',
  sessionId: SESS_A_OTHER_CHAT,
  agentGroupId: AG_A,
  messagingGroupId: MG_A2,
};
const AGENT_A_TASK: CallerContext = {
  caller: 'agent',
  sessionId: SESS_A_TASK,
  agentGroupId: AG_A,
  messagingGroupId: '',
};
const AGENT_B: CallerContext = {
  caller: 'agent',
  sessionId: SESS_B1,
  agentGroupId: AG_B,
  messagingGroupId: MG_B1,
};

async function writeIn(
  ag: string,
  sess: string,
  id: string,
  timestamp: string,
  text: string,
  extra?: Record<string, unknown>,
) {
  await writeSessionMessage(ag, sess, {
    id,
    kind: 'chat',
    timestamp,
    platformId: 'D1',
    channelType: extra?.echo ? 'session-echo' : 'app',
    threadId: null,
    content: JSON.stringify({ text, sender: 'Owner', senderId: 'app:owner', ...extra }),
  });
}

beforeEach(async () => {
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  const db = await initTestDb();
  await runMigrations(db);

  for (const [id, name, folder] of [
    [AG_A, 'Alpha', 'alpha'],
    [AG_B, 'Beta', 'beta'],
  ] as const) {
    await createAgentGroup({ id, name, folder, agent_provider: null, created_at: '2026-08-01T00:00:00.000Z' });
  }

  for (const [id, pid] of [
    [MG_A1, 'app:a1'],
    [MG_A2, 'app:a2'],
    [MG_B1, 'app:b1'],
  ] as const) {
    await createMessagingGroup({
      id,
      channel_type: 'app',
      instance: 'app',
      platform_id: pid,
      name: id,
      is_group: 0,
      unknown_sender_policy: 'strict',
      created_at: '2026-08-01T00:00:00.000Z',
    });
  }

  // Active chat 1 in AG_A
  await createSession({
    id: SESS_A1,
    agent_group_id: AG_A,
    messaging_group_id: MG_A1,
    thread_id: null,
    agent_provider: null,
    status: 'active',
    container_status: 'stopped',
    last_active: '2026-12-20T10:00:00.000Z',
    created_at: '2026-12-01T00:00:00.000Z',
  });
  initSessionFolder(AG_A, SESS_A1);

  // Separate private chat 2 in AG_A
  await createSession({
    id: SESS_A_OTHER_CHAT,
    agent_group_id: AG_A,
    messaging_group_id: MG_A2,
    thread_id: null,
    agent_provider: null,
    status: 'active',
    container_status: 'stopped',
    last_active: '2026-12-20T10:00:00.000Z',
    created_at: '2026-12-01T00:00:00.000Z',
  });
  initSessionFolder(AG_A, SESS_A_OTHER_CHAT);

  // Old closed task session in AG_A (messaging_group_id = null)
  await createSession({
    id: SESS_A_TASK,
    agent_group_id: AG_A,
    messaging_group_id: null,
    thread_id: 'system:tasks:old-job',
    agent_provider: null,
    status: 'closed',
    container_status: 'stopped',
    last_active: '2026-01-01T10:00:00.000Z',
    created_at: '2026-01-01T00:00:00.000Z',
  });
  initSessionFolder(AG_A, SESS_A_TASK);

  // Session in AG_B
  await createSession({
    id: SESS_B1,
    agent_group_id: AG_B,
    messaging_group_id: MG_B1,
    thread_id: null,
    agent_provider: null,
    status: 'active',
    container_status: 'stopped',
    last_active: '2026-12-20T10:00:00.000Z',
    created_at: '2026-12-01T00:00:00.000Z',
  });
  initSessionFolder(AG_B, SESS_B1);
});

afterEach(async () => {
  await closeDb();
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
});

describe('sessionSearch', () => {
  it('finds matching inbound and outbound messages across own chat + task sessions with porter stemming', async () => {
    await writeIn(AG_A, SESS_A1, 'in-1', '2026-12-20T10:00:00.000Z', 'Renewed the dentist appointment for Thursday');
    await writeIn(AG_A, SESS_A_TASK, 'in-2', '2026-01-01T10:00:00.000Z', 'Archived the quarterly tax statement');
    await writeOutboundDirect(AG_A, SESS_A1, {
      id: 'out-1',
      kind: 'chat',
      platformId: 'D1',
      channelType: 'app',
      threadId: null,
      content: JSON.stringify({ text: 'Confirmed dentist reminder added.' }),
    });

    const hits = await sessionSearch({ query: 'dentist' }, AGENT_A_CHAT1);
    expect(hits).toHaveLength(2);
    expect(hits.map((h) => h.direction).sort()).toEqual(['in', 'out']);

    // Porter stemming: "archiving" matches "Archived" in own task session
    const stemHits = await sessionSearch({ query: 'archiving tax' }, AGENT_A_CHAT1);
    expect(stemHits).toHaveLength(1);
    expect(stemHits[0].sessionId).toBe(SESS_A_TASK);
  });

  it('strictly isolates agent callers by BOTH agent group and chat (messaging_group_id)', async () => {
    await writeIn(AG_A, SESS_A1, 'in-a1', '2026-12-20T10:00:00.000Z', 'Chat1 secret pineapple');
    await writeIn(AG_A, SESS_A_OTHER_CHAT, 'in-a2', '2026-12-20T10:00:00.000Z', 'Chat2 secret pineapple');
    await writeIn(AG_A, SESS_A_TASK, 'in-at', '2026-12-20T10:00:00.000Z', 'Task secret pineapple');
    await writeIn(AG_B, SESS_B1, 'in-b', '2026-12-20T10:00:00.000Z', 'Beta secret pineapple');

    // Chat 1 sees Chat 1 + own task session, NEVER Chat 2 or Group B
    const chat1Hits = await sessionSearch({ query: 'pineapple', group: AG_B }, AGENT_A_CHAT1);
    expect(chat1Hits.map((h) => h.sessionId).sort()).toEqual([SESS_A1, SESS_A_TASK].sort());

    // Chat 2 sees Chat 2 + own task session, NEVER Chat 1
    const chat2Hits = await sessionSearch({ query: 'pineapple' }, AGENT_A_CHAT2);
    expect(chat2Hits.map((h) => h.sessionId).sort()).toEqual([SESS_A_OTHER_CHAT, SESS_A_TASK].sort());

    // Scheduled task session sees ONLY task sessions, never private chat messages
    const taskHits = await sessionSearch({ query: 'pineapple' }, AGENT_A_TASK);
    expect(taskHits.map((h) => h.sessionId)).toEqual([SESS_A_TASK]);

    // Group B sees only Group B
    const bHits = await sessionSearch({ query: 'pineapple' }, AGENT_B);
    expect(bHits.map((h) => h.sessionId)).toEqual([SESS_B1]);

    // Host sees all 4
    const hostHits = await sessionSearch({ query: 'pineapple' }, HOST);
    expect(hostHits).toHaveLength(4);
  });

  it('uses FTS5 snippet() so matches deep in long messages stay visible in human output', async () => {
    const padding = 'lorem ipsum dolor sit amet '.repeat(25); // >600 chars
    await writeIn(
      AG_A,
      SESS_A1,
      'in-long',
      '2026-12-20T10:00:00.000Z',
      `${padding} Confirmation code ZEBRA99 verified.`,
    );

    const hits = await sessionSearch({ query: 'ZEBRA99' }, AGENT_A_CHAT1);
    expect(hits).toHaveLength(1);
    const rendered = formatSearchHits(hits, 'UTC');
    expect(rendered).toContain('ZEBRA99');
  });

  it('handles punctuation queries gracefully, skips echoes, and auto-migrates legacy schema', async () => {
    // Seed a legacy 7-column FTS table without messaging_group_id
    const legacy = new Database(path.join(TEST_DIR, 'session-search.db'));
    legacy.exec(`
      CREATE TABLE indexed_sessions (session_id TEXT PRIMARY KEY, agent_group_id TEXT NOT NULL, last_active TEXT NOT NULL, indexed_at TEXT NOT NULL, message_count INTEGER NOT NULL);
      CREATE VIRTUAL TABLE messages_fts USING fts5(session_id UNINDEXED, agent_group_id UNINDEXED, timestamp UNINDEXED, direction UNINDEXED, kind UNINDEXED, sender, text);
    `);
    legacy.close();

    await writeIn(AG_A, SESS_A1, 'in-p', '2026-12-20T10:00:00.000Z', 'Ticket INC-42: router rebooted');
    await writeIn(AG_A, SESS_A1, 'in-echo', '2026-12-20T10:01:00.000Z', 'Ticket INC-42: router rebooted', {
      echo: { surface: 'dm-thread', label: 'sibling' },
    });

    const hits = await sessionSearch({ query: 'INC-42:' }, AGENT_A_CHAT1);
    expect(hits).toHaveLength(1);
    expect(formatSearchHits(hits, 'UTC')).toContain('sess-a1|in|Owner|Ticket INC-42: router rebooted');
  });
});

describe('pruneClosedSessions', () => {
  it('indexes closed sessions before deleting disk dirs and preserves FTS5 recall afterward', async () => {
    await writeIn(AG_A, SESS_A_TASK, 'in-old', '2026-01-01T10:00:00.000Z', 'Warranty expires for espresso machine');
    await updateSession(SESS_A_TASK, { last_active: '2026-01-01T10:00:00.000Z' });
    await writeIn(AG_A, SESS_A1, 'in-act', '2026-12-20T10:00:00.000Z', 'Active conversation stays on disk');

    const dry = await pruneClosedSessions({ days: 14, dry_run: true }, HOST);
    expect(dry.dryRun).toBe(true);
    expect(dry.pruned).toBe(1);
    expect(dry.prunedIds).toEqual([SESS_A_TASK]);
    expect(fs.existsSync(sessionDir(AG_A, SESS_A_TASK))).toBe(true);

    const real = await pruneClosedSessions({ days: 14 }, HOST);
    expect(real.pruned).toBe(1);
    expect(real.prunedIds).toEqual([SESS_A_TASK]);
    expect(fs.existsSync(sessionDir(AG_A, SESS_A_TASK))).toBe(false);
    expect(fs.existsSync(sessionDir(AG_A, SESS_A1))).toBe(true);

    const hits = await sessionSearch({ query: 'espresso warranty' }, AGENT_A_CHAT1);
    expect(hits).toHaveLength(1);
    expect(hits[0].sessionId).toBe(SESS_A_TASK);

    await writeIn(AG_A, SESS_A1, 'in-new', '2026-12-21T10:00:00.000Z', 'Another message');
    await updateSession(SESS_A1, { last_active: '2026-12-21T10:00:00.000Z' });
    const hitsAfter = await sessionSearch({ query: 'espresso' }, AGENT_A_CHAT1);
    expect(hitsAfter).toHaveLength(1);
  });

  it('rejects non-host callers', async () => {
    await expect(pruneClosedSessions({ days: 14 }, AGENT_A_CHAT1)).rejects.toThrow('operator-only');
  });
});
