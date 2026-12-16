import fs from 'fs';
import type http from 'http';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { allocateFreePort } from '../../test-utils/free-port.js';
import { createAppHttpServer, EventHub, type AppApiDeps } from './http.js';
import { AppStore } from './store.js';
import { TopicScopeRegistry } from './topics.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-member-avatars-'));
let store: AppStore;
let server: http.Server;
let base: string;
let token: string;

// Minimal valid JPEG header + EOI marker for test payloads.
const SAMPLE_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);

beforeAll(async () => {
  store = new AppStore(dir);
  const { code } = store.createPairCode('owner', 'Owner');
  token = store.redeemPairCode(code, 'phone')!.token;

  const deps: AppApiDeps = {
    store,
    topics: new TopicScopeRegistry('app.main', []),
    listConversations: async () => [],
    conversationExists: async () => true,
    userDisplayName: async () => 'Owner',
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

describe('member avatars API', () => {
  it('lists, uploads, fetches, and deletes member avatars', async () => {
    const emptyRes = await fetch(`${base}/v1/member-avatars`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(emptyRes.status).toBe(200);
    expect(await emptyRes.json()).toEqual({ avatars: {} });

    const putRes = await fetch(`${base}/v1/member-avatars/member-a`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: SAMPLE_JPEG.toString('base64') }),
    });
    expect(putRes.status).toBe(200);
    const putBody = (await putRes.json()) as { ok: boolean; updatedAt: string; url: string };
    expect(putBody.ok).toBe(true);
    expect(putBody.url).toMatch(/^\/v1\/member-avatars\/member-a\?v=\d+$/);

    const listRes = await fetch(`${base}/v1/member-avatars`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const listBody = (await listRes.json()) as { avatars: Record<string, { updatedAt: string; url: string }> };
    expect(Object.keys(listBody.avatars)).toEqual(['member-a']);

    const imgRes = await fetch(`${base}${putBody.url}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(imgRes.status).toBe(200);
    expect(imgRes.headers.get('content-type')).toBe('image/jpeg');
    expect(Buffer.from(await imgRes.arrayBuffer())).toEqual(SAMPLE_JPEG);

    const delRes = await fetch(`${base}/v1/member-avatars/member-a`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(delRes.status).toBe(200);

    const goneRes = await fetch(`${base}/v1/member-avatars/member-a`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(goneRes.status).toBe(404);
  });

  it('rejects invalid slugs, non-image payloads, and unauthenticated callers', async () => {
    const unauth = await fetch(`${base}/v1/member-avatars`);
    expect(unauth.status).toBe(401);

    const badSlug = await fetch(`${base}/v1/member-avatars/..%2Fetc`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: SAMPLE_JPEG.toString('base64') }),
    });
    expect(badSlug.status).toBe(400);

    const badBody = await fetch(`${base}/v1/member-avatars/member-b`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: Buffer.from('not-an-image').toString('base64') }),
    });
    expect(badBody.status).toBe(400);
  });
});
