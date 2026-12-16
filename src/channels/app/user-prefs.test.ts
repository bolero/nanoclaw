import fs from 'fs';
import type http from 'http';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { allocateFreePort } from '../../test-utils/free-port.js';
import { createAppHttpServer, EventHub, type AppApiDeps } from './http.js';
import { AppStore } from './store.js';
import { TopicScopeRegistry } from './topics.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-user-prefs-'));
let store: AppStore;
let server: http.Server;
let base: string;
let tokenA: string;
let tokenB: string;

beforeAll(async () => {
  store = new AppStore(dir);
  const a = store.createPairCode('user-a', 'User A');
  tokenA = store.redeemPairCode(a.code, 'phone-a')!.token;
  const b = store.createPairCode('user-b', 'User B');
  tokenB = store.redeemPairCode(b.code, 'phone-b')!.token;

  const deps: AppApiDeps = {
    store,
    topics: new TopicScopeRegistry('app.main', []),
    listConversations: async () => [],
    conversationExists: async () => true,
    userDisplayName: async () => 'User',
    sendInbound: async () => {
      throw new Error('unused');
    },
    cardAction: async (_d, m) => m,
    answerCard: async (_d, m) => m,
    itemAction: async (_d, m) => m,
    dashboard: () => null,
  };
  server = createAppHttpServer(deps, new EventHub());
  const port = await allocateFreePort('127.0.0.1');
  base = `http://127.0.0.1:${port}`;
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('per-user prefs API', () => {
  it('stores and isolates prefs per user handle', async () => {
    const initRes = await fetch(`${base}/v1/me/prefs`, {
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    expect(initRes.status).toBe(200);
    expect(await initRes.json()).toEqual({ prefs: {}, updatedAt: null });

    const putRes = await fetch(`${base}/v1/me/prefs`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prefs: { collapsed: ['x-school'], hidden: ['row|1'] } }),
    });
    expect(putRes.status).toBe(200);

    const getA = (await (
      await fetch(`${base}/v1/me/prefs`, { headers: { Authorization: `Bearer ${tokenA}` } })
    ).json()) as { prefs: Record<string, unknown>; updatedAt: string };
    expect(getA.prefs).toEqual({ collapsed: ['x-school'], hidden: ['row|1'] });
    expect(getA.updatedAt).toBeTruthy();

    const getB = (await (
      await fetch(`${base}/v1/me/prefs`, { headers: { Authorization: `Bearer ${tokenB}` } })
    ).json()) as { prefs: Record<string, unknown>; updatedAt: string | null };
    expect(getB.prefs).toEqual({});
  });
});
