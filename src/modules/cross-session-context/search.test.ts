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
const SESS_A_DETACHED = 'sess-a-detached';
const SESS_A_TASK_MG1 = 'sess-a-task-mg1';
const SESS_A_TASK_UNBOUND = 'sess-a-task-unbound';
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
  sessionId: SESS_A_TASK_UNBOUND,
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

  // Detached private chat / unbound lookup session (messaging_group_id = null, non-task thread)
  await createSession({
    id: SESS_A_DETACHED,
    agent_group_id: AG_A,
    messaging_group_id: null,
    thread_id: null,
    agent_provider: null,
    status: 'closed',
    container_status: 'stopped',
    last_active: '2026-12-19T10:00:00.000Z',
    created_at: '2026-12-01T00:00:00.000Z',
  });
  initSessionFolder(AG_A, SESS_A_DETACHED);

  // Task session originating from chat 1
  await createSession({
    id: SESS_A_TASK_MG1,
    agent_group_id: AG_A,
    messaging_group_id: null,
    thread_id: 'system:tasks:chat1-job',
    agent_provider: null,
    status: 'closed',
    container_status: 'stopped',
    last_active: '2026-01-01T10:00:00.000Z',
    created_at: '2026-01-01T00:00:00.000Z',
  });
  initSessionFolder(AG_A, SESS_A_TASK_MG1);

  // Unbound scheduled task session (no originMessagingGroupId)
  await createSession({
    id: SESS_A_TASK_UNBOUND,
    agent_group_id: AG_A,
    messaging_group_id: null,
    thread_id: 'system:tasks:unbound-job',
    agent_provider: null,
    status: 'closed',
    container_status: 'stopped',
    last_active: '2026-01-01T10:00:00.000Z',
    created_at: '2026-01-01T00:00:00.000Z',
  });
  initSessionFolder(AG_A, SESS_A_TASK_UNBOUND);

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
  it('indexes outbound replies even when sessions.last_active does not change', async () => {
    await writeIn(AG_A, SESS_A1, 'in-1', '2026-12-20T10:00:00.000Z', 'Initial dentist question');

    // First search indexes the session before outbound reply exists
    const before = await sessionSearch({ query: 'dentist' }, AGENT_A_CHAT1);
    expect(before).toHaveLength(1);

    // Outbound reply does NOT update sessions.last_active, yet search must pick it up
    await writeOutboundDirect(AG_A, SESS_A1, {
      id: 'out-1',
      kind: 'chat',
      platformId: 'D1',
      channelType: 'app',
      threadId: null,
      content: JSON.stringify({ text: 'Confirmed dentist reminder added.' }),
    });

    const after = await sessionSearch({ query: 'dentist' }, AGENT_A_CHAT1);
    expect(after).toHaveLength(2);
    expect(after.map((h) => h.direction).sort()).toEqual(['in', 'out']);
  });

  it('isolates chats, detached sessions, unbound tasks, and other groups strictly', async () => {
    await writeIn(AG_A, SESS_A1, 'in-a1', '2026-12-20T10:00:00.000Z', 'Chat1 secret pineapple');
    await writeIn(AG_A, SESS_A_OTHER_CHAT, 'in-a2', '2026-12-20T10:00:00.000Z', 'Chat2 secret pineapple');
    await writeIn(AG_A, SESS_A_DETACHED, 'in-det', '2026-12-19T10:00:00.000Z', 'Detached private pineapple');
    await writeIn(AG_A, SESS_A_TASK_MG1, 'in-t1', '2026-12-20T10:00:00.000Z', 'Chat1 task pineapple', {
      originMessagingGroupId: MG_A1,
    });
    await writeIn(AG_A, SESS_A_TASK_UNBOUND, 'in-tu', '2026-12-20T10:00:00.000Z', 'Unbound task pineapple');
    await writeIn(AG_B, SESS_B1, 'in-b', '2026-12-20T10:00:00.000Z', 'Beta secret pineapple');

    // Chat 1 sees ONLY Chat 1 + tasks originating from Chat 1 (never Chat 2, detached, unbound task, or Group B)
    const chat1Hits = await sessionSearch({ query: 'pineapple', group: AG_B }, AGENT_A_CHAT1);
    expect(chat1Hits.map((h) => h.sessionId).sort()).toEqual([SESS_A1, SESS_A_TASK_MG1].sort());

    // Chat 2 sees ONLY Chat 2 (not Chat 1's task, not detached, not unbound task)
    const chat2Hits = await sessionSearch({ query: 'pineapple' }, AGENT_A_CHAT2);
    expect(chat2Hits.map((h) => h.sessionId)).toEqual([SESS_A_OTHER_CHAT]);

    // Unbound task caller sees ONLY its own session
    const taskHits = await sessionSearch({ query: 'pineapple' }, AGENT_A_TASK);
    expect(taskHits.map((h) => h.sessionId)).toEqual([SESS_A_TASK_UNBOUND]);

    // Host sees all 6
    const hostHits = await sessionSearch({ query: 'pineapple' }, HOST);
    expect(hostHits).toHaveLength(6);
  });

  it('uses FTS5 snippet() so matches deep in long messages stay visible in human output', async () => {
    const padding = 'lorem ipsum dolor sit amet '.repeat(25);
    await writeIn(
      AG_A,
      SESS_A1,
      'in-long',
      '2026-12-20T10:00:00.000Z',
      `${padding} Confirmation code ZEBRA99 verified.`,
    );

    const hits = await sessionSearch({ query: 'ZEBRA99' }, AGENT_A_CHAT1);
    expect(hits).toHaveLength(1);
    expect(formatSearchHits(hits, 'UTC')).toContain('ZEBRA99');
  });

  it('preserves archived rows from pruned sessions during non-destructive schema migration', async () => {
    // Seed a legacy 7-column FTS table containing an archived row whose disk dir is already gone
    fs.rmSync(sessionDir(AG_A, SESS_A_TASK_UNBOUND), { recursive: true, force: true });
    const legacy = new Database(path.join(TEST_DIR, 'session-search.db'));
    legacy.exec(`
      CREATE TABLE indexed_sessions (session_id TEXT PRIMARY KEY, agent_group_id TEXT NOT NULL, last_active TEXT NOT NULL, indexed_at TEXT NOT NULL, message_count INTEGER NOT NULL);
      CREATE VIRTUAL TABLE messages_fts USING fts5(session_id UNINDEXED, agent_group_id UNINDEXED, timestamp UNINDEXED, direction UNINDEXED, kind UNINDEXED, sender, text);
    `);
    legacy
      .prepare(
        'INSERT INTO messages_fts (session_id, agent_group_id, timestamp, direction, kind, sender, text) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(SESS_A_TASK_UNBOUND, AG_A, '2026-01-01T10:00:00.000Z', 'in', 'chat', 'Owner', 'Archived heirloom recipe');
    legacy.close();

    // Opening search migrates non-destructively and retains the pruned session's row!
    const hits = await sessionSearch({ query: 'heirloom' }, HOST);
    expect(hits).toHaveLength(1);
    expect(hits[0].sessionId).toBe(SESS_A_TASK_UNBOUND);
    expect(hits[0].scope).toBe('task');
  });

  it('skips corrupt mailboxes without breaking search for healthy sessions', async () => {
    await writeIn(AG_A, SESS_A1, 'in-ok', '2026-12-20T10:00:00.000Z', 'Healthy session marigold');
    // Corrupt SESS_A_OTHER_CHAT's inbound.db
    fs.writeFileSync(path.join(sessionDir(AG_A, SESS_A_OTHER_CHAT), 'inbound.db'), 'not a sqlite file');

    const hits = await sessionSearch({ query: 'marigold' }, AGENT_A_CHAT1);
    expect(hits).toHaveLength(1);
    expect(hits[0].sessionId).toBe(SESS_A1);
  });
});

describe('pruneClosedSessions', () => {
  it('force-indexes outbound replies before deleting and skips unreadable/missing mailboxes', async () => {
    await writeIn(AG_A, SESS_A_TASK_MG1, 'in-old', '2026-01-01T10:00:00.000Z', 'Espresso check', {
      originMessagingGroupId: MG_A1,
    });
    await updateSession(SESS_A_TASK_MG1, { last_active: '2026-01-01T10:00:00.000Z' });

    // Index mid-run before outbound reply lands
    await sessionSearch({ query: 'Espresso' }, HOST);

    // Outbound reply arrives after initial index
    await writeOutboundDirect(AG_A, SESS_A_TASK_MG1, {
      id: 'out-final',
      kind: 'chat',
      platformId: 'D1',
      channelType: 'app',
      threadId: null,
      content: JSON.stringify({ text: 'Warranty expires for espresso machine in May.' }),
    });

    // Make SESS_A_TASK_UNBOUND unreadable (missing inbound.db) — prune MUST skip it!
    fs.rmSync(path.join(sessionDir(AG_A, SESS_A_TASK_UNBOUND), 'inbound.db'));

    const real = await pruneClosedSessions({ days: 14 }, HOST);
    expect(real.pruned).toBe(1);
    expect(real.prunedIds).toEqual([SESS_A_TASK_MG1]);
    expect(real.skipped).toBe(1);
    expect(fs.existsSync(sessionDir(AG_A, SESS_A_TASK_MG1))).toBe(false);
    expect(fs.existsSync(sessionDir(AG_A, SESS_A_TASK_UNBOUND))).toBe(true);

    // Final outbound reply was indexed before deletion and remains searchable!
    const hits = await sessionSearch({ query: 'warranty espresso' }, AGENT_A_CHAT1);
    expect(hits).toHaveLength(1);
    expect(hits[0].sessionId).toBe(SESS_A_TASK_MG1);
  });

  it('rejects non-host callers', async () => {
    await expect(pruneClosedSessions({ days: 14 }, AGENT_A_CHAT1)).rejects.toThrow('operator-only');
  });
});
