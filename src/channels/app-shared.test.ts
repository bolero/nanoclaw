/**
 * Shared app chat (APP_SHARED_CONVERSATIONS): one Family chat two people see, answered by
 * one agent. Each message is stored once; both members read, post and stream it, outsiders
 * cannot, and the router sees who sent each message.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { ChannelAdapter, ChannelSetup, InboundMessage } from './adapter.js';
import { createAppAdapter } from './app.js';
import { setAppStoreForTests } from './app/instance.js';
import { SharedConversations } from './app/shared.js';
import { AppStore } from './app/store.js';
import { lookup } from '../cli/registry.js';
import { allocateFreePort } from '../test-utils/free-port.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-app-shared-'));
let store: AppStore;
let adapter: ChannelAdapter;
let base: string;
const inbound: Array<{ platformId: string; message: InboundMessage }> = [];

const setup: ChannelSetup = {
  onInbound(platformId, _threadId, message) {
    inbound.push({ platformId, message });
  },
  onInboundEvent() {},
  onMetadata() {},
  onAction() {},
};

async function ncl(name: string, args: Record<string, unknown>): Promise<any> {
  const def = lookup(name);
  if (!def) throw new Error(`no command ${name}`);
  return def.handler(def.parseArgs(args), { caller: 'host' });
}

async function api(token: string, method: string, p: string, body?: unknown) {
  const res = await fetch(base + p, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: (await res.json().catch(() => null)) as any };
}

async function pair(handle: string, name: string): Promise<string> {
  const { code } = await ncl('app-pair', { user: handle, name });
  const res = await fetch(base + '/v1/pair', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: code.toLowerCase(), deviceName: name }),
  });
  return ((await res.json()) as { token: string }).token;
}

beforeAll(async () => {
  const { initTestDb, runMigrations } = await import('../db/index.js');
  await runMigrations(await initTestDb());
  const { createAgentGroup } = await import('../db/agent-groups.js');
  const now = new Date().toISOString();
  await createAgentGroup({ id: 'ag-bono', name: 'bono', folder: 'bono', agent_provider: null, created_at: now });
  await createAgentGroup({ id: 'ag-family', name: 'Pip', folder: 'family', agent_provider: null, created_at: now });
  store = new AppStore(dir);
  setAppStoreForTests(store);
  const port = await allocateFreePort('127.0.0.1');
  base = `http://127.0.0.1:${port}`;
  adapter = createAppAdapter(
    { port, host: '127.0.0.1', publicUrl: null, shared: SharedConversations.parse('app:family=alex,bob') },
    store,
  );
  await adapter.setup(setup);
});

afterAll(async () => {
  await adapter.teardown();
  setAppStoreForTests(null);
  store.close();
  const { closeDb } = await import('../db/index.js');
  await closeDb();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('SharedConversations.parse', () => {
  it('needs two members and a name that is not one of them', () => {
    const s = SharedConversations.parse('app:family=alex,bob; app:solo=alex; app:alex=alex,bob; bad=alex,bob');
    expect(s.members('app:family')).toEqual(['alex', 'bob']);
    expect(s.isShared('app:solo')).toBe(false);
    // A name that is a member's handle would shadow their Home chat: the member is dropped, leaving too few.
    expect(s.isShared('app:alex')).toBe(false);
    expect(s.title('app:family')).toBe('Family');
  });
});

describe('shared Family chat', () => {
  let alex: string;
  let bob: string;
  let carol: string;

  it('is listed for both members and nobody else', async () => {
    const wired = await ncl('app-share', { name: 'family', agent: 'family', users: 'alex,bob' });
    expect(wired).toMatchObject({
      conversation: 'app:family',
      wired: true,
      env: 'APP_SHARED_CONVERSATIONS=app:family=alex,bob',
    });
    await ncl('app-connect', { user: 'alex', agent: 'bono', home: true });
    await ncl('app-connect', { user: 'carol', agent: 'bono', home: true });
    alex = await pair('alex', 'Alex');
    bob = await pair('bob', 'Bob');
    carol = await pair('carol', 'Carol');

    const forAlex = (await api(alex, 'GET', '/v1/conversations')).json.conversations;
    expect(forAlex.map((c: { id: string }) => c.id)).toEqual(['app:alex', 'app:family']);
    expect(forAlex[1]).toMatchObject({ kind: 'agent', title: 'Family', shared: true, agents: [{ folder: 'family' }] });
    expect((await api(bob, 'GET', '/v1/conversations')).json.conversations.map((c: { id: string }) => c.id)).toEqual([
      'app:family',
    ]);
    expect((await api(carol, 'GET', '/v1/conversations')).json.conversations.map((c: { id: string }) => c.id)).toEqual([
      'app:carol',
    ]);
  });

  it('lets both members post and read, with the sender on each message, and keeps outsiders out', async () => {
    expect((await api(alex, 'POST', '/v1/conversations/app%3Afamily/messages', { text: 'trip?' })).status).toBe(200);
    expect((await api(bob, 'POST', '/v1/conversations/app%3Afamily/messages', { text: 'dinner?' })).status).toBe(200);
    expect(inbound.map((i) => [i.platformId, (i.message.content as any).senderId])).toEqual([
      ['app:family', 'app:alex'],
      ['app:family', 'app:bob'],
    ]);
    await adapter.deliver('app:family', null, {
      kind: 'chat',
      content: { text: 'Pip here' },
      files: [{ filename: 'plan.txt', data: Buffer.from('plan') }],
    });

    const page = (await api(bob, 'GET', '/v1/conversations/app%3Afamily/messages')).json.messages;
    expect(page.map((m: { text: string }) => m.text)).toEqual(['Pip here', 'dinner?', 'trip?']);
    for (const token of [alex, bob]) {
      const sync = (await api(token, 'GET', '/v1/sync?after=0')).json.messages.filter(
        (m: { conversationId: string }) => m.conversationId === 'app:family',
      );
      expect(sync).toHaveLength(3);
      const file = await fetch(`${base}/v1/files/${page[0].files[0].id}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(await file.text()).toBe('plan');
    }

    expect((await api(carol, 'GET', '/v1/conversations/app%3Afamily/messages')).status).toBe(404);
    expect((await api(carol, 'POST', '/v1/conversations/app%3Afamily/messages', { text: 'hi' })).status).toBe(404);
    expect(
      (await api(carol, 'GET', '/v1/sync?after=0')).json.messages.some(
        (m: { conversationId: string }) => m.conversationId === 'app:family',
      ),
    ).toBe(false);
    expect(
      (await fetch(`${base}/v1/files/${page[0].files[0].id}`, { headers: { Authorization: `Bearer ${carol}` } }))
        .status,
    ).toBe(404);
  });

  it("streams one member's message to the other", async () => {
    const controller = new AbortController();
    const sse = await fetch(`${base}/v1/events`, {
      headers: { Authorization: `Bearer ${bob}` },
      signal: controller.signal,
    });
    const reader = sse.body!.getReader();
    await api(alex, 'POST', '/v1/conversations/app%3Afamily/messages', { text: 'live from alex' });
    let received = '';
    while (!received.includes('live from alex')) {
      const { value, done } = await reader.read();
      if (done) break;
      received += new TextDecoder().decode(value);
    }
    controller.abort();
    expect(received).toContain('"conversationId":"app:family"');
  });
});
