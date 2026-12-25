/**
 * Tests for FTS5 cross-session search (`ncl sessions search`) and safe
 * closed-session disk pruning (`ncl sessions prune`).
 */
import fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../config.js', async () => {
  const actual = await vi.importActual<typeof import('../../config.js')>('../../config.js');
  return { ...actual, DATA_DIR: '/tmp/nanoclaw-test-cross-session-search' };
});

import { closeDb, createAgentGroup, initTestDb, runMigrations } from '../../db/index.js';
import { createSession, updateSession } from '../../db/sessions.js';
import { initSessionFolder, sessionDir, writeOutboundDirect, writeSessionMessage } from '../../session-manager.js';
import type { CallerContext } from '../../cli/frame.js';
import { formatSearchHits, pruneClosedSessions, sessionSearch } from './search.js';

const TEST_DIR = '/tmp/nanoclaw-test-cross-session-search';
const AG_A = 'ag-alpha';
const AG_B = 'ag-beta';
const SESS_A1 = 'sess-a1';
const SESS_A2 = 'sess-a2';
const SESS_B1 = 'sess-b1';

const HOST: CallerContext = { caller: 'host' };
const AGENT_A: CallerContext = { caller: 'agent', sessionId: SESS_A1, agentGroupId: AG_A, messagingGroupId: 'mg-a' };
const AGENT_B: CallerContext = { caller: 'agent', sessionId: SESS_B1, agentGroupId: AG_B, messagingGroupId: 'mg-b' };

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

  // Active session in AG_A
  await createSession({
    id: SESS_A1,
    agent_group_id: AG_A,
    messaging_group_id: null,
    thread_id: null,
    agent_provider: null,
    status: 'active',
    container_status: 'stopped',
    last_active: '2026-12-20T10:00:00.000Z',
    created_at: '2026-12-01T00:00:00.000Z',
  });
  initSessionFolder(AG_A, SESS_A1);

  // Old closed session in AG_A
  await createSession({
    id: SESS_A2,
    agent_group_id: AG_A,
    messaging_group_id: null,
    thread_id: 'system:tasks:old-job',
    agent_provider: null,
    status: 'closed',
    container_status: 'stopped',
    last_active: '2026-01-01T10:00:00.000Z',
    created_at: '2026-01-01T00:00:00.000Z',
  });
  initSessionFolder(AG_A, SESS_A2);

  // Session in AG_B
  await createSession({
    id: SESS_B1,
    agent_group_id: AG_B,
    messaging_group_id: null,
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
  it('finds matching inbound and outbound messages across sessions with porter stemming', async () => {
    await writeIn(AG_A, SESS_A1, 'in-1', '2026-12-20T10:00:00.000Z', 'Renewed the dentist appointment for Thursday');
    await writeIn(AG_A, SESS_A2, 'in-2', '2026-01-01T10:00:00.000Z', 'Archived the quarterly tax statement');
    await writeOutboundDirect(AG_A, SESS_A1, {
      id: 'out-1',
      kind: 'chat',
      platformId: 'D1',
      channelType: 'app',
      threadId: null,
      content: JSON.stringify({ text: 'Confirmed dentist reminder added.' }),
    });

    const hits = await sessionSearch({ query: 'dentist' }, AGENT_A);
    expect(hits).toHaveLength(2);
    expect(hits.map((h) => h.direction).sort()).toEqual(['in', 'out']);

    // Porter stemming: "archiving" matches "Archived"
    const stemHits = await sessionSearch({ query: 'archiving tax' }, AGENT_A);
    expect(stemHits).toHaveLength(1);
    expect(stemHits[0].sessionId).toBe(SESS_A2);
  });

  it('strictly isolates agent callers to their own agent group', async () => {
    await writeIn(AG_A, SESS_A1, 'in-a', '2026-12-20T10:00:00.000Z', 'Alpha secret pineapple');
    await writeIn(AG_B, SESS_B1, 'in-b', '2026-12-20T10:00:00.000Z', 'Beta secret pineapple');

    const aHits = await sessionSearch({ query: 'pineapple', group: AG_B }, AGENT_A);
    expect(aHits).toHaveLength(1);
    expect(aHits[0].agentGroupId).toBe(AG_A);

    const bHits = await sessionSearch({ query: 'pineapple' }, AGENT_B);
    expect(bHits).toHaveLength(1);
    expect(bHits[0].agentGroupId).toBe(AG_B);

    const hostHits = await sessionSearch({ query: 'pineapple' }, HOST);
    expect(hostHits).toHaveLength(2);
  });

  it('handles punctuation queries gracefully and skips session-echo rows', async () => {
    await writeIn(AG_A, SESS_A1, 'in-p', '2026-12-20T10:00:00.000Z', 'Ticket INC-42: router rebooted');
    await writeIn(AG_A, SESS_A1, 'in-echo', '2026-12-20T10:01:00.000Z', 'Ticket INC-42: router rebooted', {
      echo: { surface: 'dm-thread', label: 'sibling' },
    });

    const hits = await sessionSearch({ query: 'INC-42:' }, AGENT_A);
    expect(hits).toHaveLength(1);
    expect(formatSearchHits(hits, 'UTC')).toContain('sess-a1|in|Owner|Ticket INC-42: router rebooted');
  });
});

describe('pruneClosedSessions', () => {
  it('indexes closed sessions before deleting disk dirs and preserves FTS5 recall afterward', async () => {
    await writeIn(AG_A, SESS_A2, 'in-old', '2026-01-01T10:00:00.000Z', 'Warranty expires for espresso machine');
    // writeSessionMessage bumps last_active to now(); backdate it to simulate an old closed session.
    await updateSession(SESS_A2, { last_active: '2026-01-01T10:00:00.000Z' });
    await writeIn(AG_A, SESS_A1, 'in-act', '2026-12-20T10:00:00.000Z', 'Active conversation stays on disk');

    // Dry run should not delete
    const dry = await pruneClosedSessions({ days: 14, dry_run: true }, HOST);
    expect(dry.dryRun).toBe(true);
    expect(dry.pruned).toBe(1);
    expect(dry.prunedIds).toEqual([SESS_A2]);
    expect(fs.existsSync(sessionDir(AG_A, SESS_A2))).toBe(true);

    // Real prune deletes only the old closed session dir
    const real = await pruneClosedSessions({ days: 14 }, HOST);
    expect(real.pruned).toBe(1);
    expect(real.prunedIds).toEqual([SESS_A2]);
    expect(fs.existsSync(sessionDir(AG_A, SESS_A2))).toBe(false);
    expect(fs.existsSync(sessionDir(AG_A, SESS_A1))).toBe(true);

    // Search STILL finds the pruned session's messages!
    const hits = await sessionSearch({ query: 'espresso warranty' }, AGENT_A);
    expect(hits).toHaveLength(1);
    expect(hits[0].sessionId).toBe(SESS_A2);

    // Re-syncing after new active messages does not wipe the pruned session's index
    await writeIn(AG_A, SESS_A1, 'in-new', '2026-12-21T10:00:00.000Z', 'Another message');
    await updateSession(SESS_A1, { last_active: '2026-12-21T10:00:00.000Z' });
    const hitsAfter = await sessionSearch({ query: 'espresso' }, AGENT_A);
    expect(hitsAfter).toHaveLength(1);
  });

  it('rejects non-host callers', async () => {
    await expect(pruneClosedSessions({ days: 14 }, AGENT_A)).rejects.toThrow('operator-only');
  });
});
