/* eslint-disable @typescript-eslint/no-explicit-any, no-catch-all/no-catch-all -- test helpers parse loose JSON */
/**
 * App channel end to end: ncl wiring + pairing → HTTP API → router hand-off,
 * outbound delivery → sync/feed/SSE, cards → onAction → terminal edit, and
 * the per-user isolation the token gives.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { ChannelAdapter, ChannelSetup, InboundMessage } from './adapter.js';
import { createAppAdapter } from './app.js';
import { agentConversationId, parseConversationId, parseHandle } from './app/ids.js';
import { VOICE_HINT } from './app/http.js';
import { setAppStoreForTests } from './app/instance.js';
import { AppStore } from './app/store.js';
import { lookup } from '../cli/registry.js';
import { allocateFreePort } from '../test-utils/free-port.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-app-channel-'));
let store: AppStore;
let adapter: ChannelAdapter;
let base: string;

const inbound: Array<{ platformId: string; message: InboundMessage }> = [];
const actions: Array<{ questionId: string; value: string; userId: string; messageId?: string }> = [];

const setup: ChannelSetup = {
  onInbound(platformId, _threadId, message) {
    inbound.push({ platformId, message });
  },
  onInboundEvent() {},
  onMetadata() {},
  onAction(questionId, value, userId, address) {
    actions.push({ questionId, value, userId, messageId: address?.messageId });
  },
};

async function ncl(name: string, args: Record<string, unknown>): Promise<unknown> {
  const def = lookup(name);
  if (!def) throw new Error(`no command ${name}`);
  return def.handler(def.parseArgs(args), { caller: 'host' });
}

async function api(
  token: string | null,
  method: string,
  p: string,
  body?: unknown,
): Promise<{ status: number; json: any }> {
  const res = await fetch(base + p, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, json };
}

async function pair(handle: string, name: string): Promise<string> {
  const { code } = (await ncl('app-pair', { user: handle, name })) as { code: string };
  const res = await api(null, 'POST', '/v1/pair', { code: code.toLowerCase(), deviceName: `${name}'s phone` });
  expect(res.status).toBe(200);
  return res.json.token as string;
}

beforeAll(async () => {
  const { initTestDb, runMigrations } = await import('../db/index.js');
  const db = await initTestDb();
  await runMigrations(db);
  const { createAgentGroup } = await import('../db/agent-groups.js');
  const now = new Date().toISOString();
  await createAgentGroup({ id: 'ag-bono', name: 'Bono', folder: 'bono', agent_provider: null, created_at: now });
  await createAgentGroup({ id: 'ag-family', name: 'Family', folder: 'family', agent_provider: null, created_at: now });

  store = new AppStore(dir);
  setAppStoreForTests(store);
  const port = await allocateFreePort('127.0.0.1');
  base = `http://127.0.0.1:${port}`;
  adapter = createAppAdapter({ port, host: '127.0.0.1', publicUrl: null }, store);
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

describe('ids', () => {
  it('parses home and agent conversations and rejects anything else', () => {
    expect(parseConversationId('app:alex')).toEqual({ handle: 'alex', folder: null });
    expect(parseConversationId(agentConversationId('alex', 'family'))).toEqual({ handle: 'alex', folder: 'family' });
    expect(parseConversationId('telegram:1')).toBeNull();
    expect(parseConversationId('app:Alex')).toBeNull();
    expect(parseConversationId('app:alex:fam:x')).toBeNull();
    expect(parseHandle('app:alex')).toBe('alex');
    expect(parseHandle('../x')).toBeNull();
  });
});

describe('app channel', () => {
  let alex: string;
  let bob: string;

  it('wires conversations and pairs devices with one-time codes', async () => {
    const home = (await ncl('app-connect', { user: 'alex', agent: 'bono', home: true })) as {
      conversation: string;
      wired: boolean;
    };
    expect(home).toMatchObject({ conversation: 'app:alex', wired: true });
    expect(await ncl('app-connect', { user: 'alex', agent: 'bono', home: true })).toMatchObject({ wired: false });
    await ncl('app-connect', { user: 'alex', agent: 'family' });
    await ncl('app-connect', { user: 'bob', agent: 'family' });

    alex = await pair('alex', 'Alex');
    bob = await pair('bob', 'Bob');

    // A code works once.
    const { code } = (await ncl('app-pair', { user: 'alex' })) as { code: string };
    expect((await api(null, 'POST', '/v1/pair', { code })).status).toBe(200);
    expect((await api(null, 'POST', '/v1/pair', { code })).status).toBe(401);

    const me = await api(alex, 'GET', '/v1/me');
    expect(me.json.user).toEqual({ id: 'app:alex', handle: 'alex', name: 'Alex' });
  });

  it("lists only the caller's conversations, Home first", async () => {
    const res = await api(alex, 'GET', '/v1/conversations');
    expect(res.json.conversations.map((c: { id: string }) => c.id)).toEqual(['app:alex', 'app:alex:family']);
    expect(res.json.conversations[0]).toMatchObject({
      kind: 'home',
      title: 'Home',
      agents: [{ folder: 'bono', name: 'Bono' }],
    });
    const bobs = await api(bob, 'GET', '/v1/conversations');
    expect(bobs.json.conversations.map((c: { id: string }) => c.id)).toEqual(['app:bob:family']);
  });

  it('hands sent messages to the router as the paired user, with attachments', async () => {
    const res = await api(alex, 'POST', '/v1/conversations/app%3Aalex/messages', {
      text: 'receipt attached',
      clientId: 'c1',
      attachments: [{ name: 'r.jpg', mimeType: 'image/jpeg', data: Buffer.from('jpegbytes').toString('base64') }],
    });
    expect(res.status).toBe(200);
    expect(inbound).toHaveLength(1);
    const content = inbound[0]!.message.content as Record<string, any>;
    expect(inbound[0]!.platformId).toBe('app:alex');
    expect(content).toMatchObject({ text: 'receipt attached', senderId: 'app:alex', senderName: 'Alex' });
    expect(Buffer.from(content.attachments[0].data, 'base64').toString()).toBe('jpegbytes');

    // Retrying with the same clientId does not send twice.
    await api(alex, 'POST', '/v1/conversations/app%3Aalex/messages', { text: 'receipt attached', clientId: 'c1' });
    expect(inbound).toHaveLength(1);

    // Another user's conversation is invisible.
    expect((await api(bob, 'POST', '/v1/conversations/app%3Aalex/messages', { text: 'hi' })).status).toBe(404);
    expect((await api(bob, 'GET', '/v1/conversations/app%3Aalex/messages')).status).toBe(404);
  });

  it('tags voice-mode messages for the agent but stores them as said', async () => {
    const res = await api(alex, 'POST', '/v1/conversations/app%3Aalex/messages', {
      text: 'when is swim practice',
      clientId: 'v1',
      voice: true,
    });
    expect(res.status).toBe(200);
    expect(res.json.message.text).toBe('when is swim practice');
    const content = inbound.at(-1)!.message.content as Record<string, any>;
    expect(content.text).toBe(`[voice] when is swim practice\n\n${VOICE_HINT}`);

    // Without the flag the agent gets the plain text.
    await api(alex, 'POST', '/v1/conversations/app%3Aalex/messages', { text: 'typed', clientId: 'v2' });
    expect((inbound.at(-1)!.message.content as Record<string, any>).text).toBe('typed');
  });

  it('stores outbound messages and files for sync, and streams them over SSE', async () => {
    const controller = new AbortController();
    const sse = await fetch(`${base}/v1/events`, {
      headers: { Authorization: `Bearer ${alex}` },
      signal: controller.signal,
    });
    const reader = sse.body!.getReader();

    const id = await adapter.deliver('app:alex', null, {
      kind: 'chat',
      content: { text: '## Done\n- filed' },
      files: [{ filename: 'chart.png', data: Buffer.from('pngbytes') }],
    });
    expect(id).toMatch(/^out_/);

    let received = '';
    while (!received.includes('## Done')) {
      const { value, done } = await reader.read();
      if (done) break;
      received += new TextDecoder().decode(value);
    }
    controller.abort();
    expect(received).toContain('event: message');

    const sync = await api(alex, 'GET', '/v1/sync?after=0');
    const out = sync.json.messages.find((m: { id: string }) => m.id === id);
    expect(out).toMatchObject({ direction: 'out', text: '## Done\n- filed', conversationId: 'app:alex' });
    const file = await fetch(`${base}/v1/files/${out.files[0].id}`, { headers: { Authorization: `Bearer ${alex}` } });
    expect(file.headers.get('content-type')).toBe('image/png');
    expect(await file.text()).toBe('pngbytes');
    expect(
      (await fetch(`${base}/v1/files/${out.files[0].id}`, { headers: { Authorization: `Bearer ${bob}` } })).status,
    ).toBe(404);
  });

  it('holds proactive messages of new or practice streams and sends live ones', async () => {
    process.env.APP_STREAMS_FILE = path.join(dir, 'app-streams.json');
    try {
      const held = await adapter.deliver('app:alex', null, {
        kind: 'chat',
        content: { text: '<!-- kind: suggestion; stream: test.fresh -->\nWould you like X?' },
      });
      expect(held).toMatch(/^held_/);
      const sync = await api(alex, 'GET', '/v1/sync?after=0');
      expect(sync.json.messages.some((m: { text: string }) => m.text.includes('Would you like X?'))).toBe(false);
      const practice = (await ncl('app-practice', {})) as Array<{ stream: string; reason: string; text: string }>;
      expect(practice).toContainEqual(
        expect.objectContaining({ stream: 'test.fresh', reason: 'new', text: 'Would you like X?' }),
      );

      const brief = await adapter.deliver('app:alex', null, {
        kind: 'chat',
        content: { text: '<!-- kind: brief; stream: test.brief -->\nEvening brief' },
      });
      expect(brief).toMatch(/^out_/);

      await ncl('app-streams-live', { stream: 'test.fresh' });
      const sent = await adapter.deliver('app:alex', null, {
        kind: 'chat',
        content: { text: '<!-- kind: suggestion; stream: test.fresh -->\nNow for real.' },
      });
      expect(sent).toMatch(/^out_/);
      expect(store.getMessage(sent!)).toMatchObject({ text: 'Now for real.', category: 'suggestion' });
      const streams = (await ncl('app-streams', {})) as Array<{ stream: string; mode: string; sent21d: number }>;
      expect(streams.find((s) => s.stream === 'test.fresh')).toMatchObject({ mode: 'live', sent21d: 1 });
    } finally {
      delete process.env.APP_STREAMS_FILE;
    }
  });

  it('holds messages about a subject the person closed, for 90 days, until the tap is taken back', async () => {
    const first = await adapter.deliver('app:alex', null, {
      kind: 'chat',
      content: { text: '<!-- kind: suggestion; subject: spc_Ab-9 -->\nFlights to Tokyo dropped.' },
    });
    expect(store.getMessage(first!)).toMatchObject({ subject: 'spc_Ab-9' });
    expect((await api(alex, 'POST', '/v1/feedback', { messageId: first, value: 'not_useful' })).status).toBe(200);
    const subjects = (await ncl('app-subjects', {})) as Array<{ subject: string; until: string }>;
    expect(subjects).toContainEqual(expect.objectContaining({ subject: 'spc_Ab-9', conversationId: 'app:alex' }));

    const again = await adapter.deliver('app:alex', null, {
      kind: 'chat',
      content: { text: '<!-- kind: suggestion; stream: test.other; subject: spc_Ab-9 -->\nTokyo hotels too.' },
    });
    expect(again).toMatch(/^held_/);
    // Another conversation is not affected.
    expect(
      await adapter.deliver('app:alex:family', null, {
        kind: 'chat',
        content: { text: '<!-- kind: notice; subject: spc_Ab-9 -->\nFamily trip note' },
      }),
    ).toMatch(/^out_/);
    // Left out of the digest unless asked for.
    expect(
      ((await ncl('app-practice', {})) as Array<{ text: string }>).some((h) => h.text === 'Tokyo hotels too.'),
    ).toBe(false);
    expect(
      ((await ncl('app-practice', { all: true })) as Array<{ text: string }>).some(
        (h) => h.text === 'Tokyo hotels too.',
      ),
    ).toBe(true);

    // Taking the tap back reopens the subject.
    await api(alex, 'POST', '/v1/feedback', { messageId: first, value: 'clear' });
    expect(
      await adapter.deliver('app:alex', null, {
        kind: 'chat',
        content: { text: '<!-- kind: suggestion; subject: spc_Ab-9 -->\nBack again.' },
      }),
    ).toMatch(/^out_/);
  });

  it('lets an agent close items already handled at their source, without scoring them', async () => {
    const id = await adapter.deliver('app:alex', null, {
      kind: 'chat',
      content: {
        text: '<!-- kind: suggestion -->\nMail to answer',
        items: [
          { id: 'mailaction:t1', title: 'Reply to Dana', actions: ['done', 'dismiss'] },
          { id: 'undo:x', title: 'Archived 3 newsletters', actions: ['undo'] },
        ],
      },
    });
    const open = (await ncl('app-items', {})) as Array<{ messageId: string; itemId: string }>;
    expect(open.filter((o) => o.messageId === id).map((o) => o.itemId)).toEqual(['mailaction:t1']);
    const closed = (await ncl('app-items-close', { message: id, item: 'mailaction:t1', why: 'Replied in Gmail' })) as {
      archived: boolean;
    };
    expect(closed.archived).toBe(false); // the Undo-only item is still untouched
    expect(store.getMessage(id!)!.items![0]).toMatchObject({ state: 'resolved', stateLabel: 'Replied in Gmail' });
    await expect(ncl('app-items-close', { message: id, item: 'mailaction:t1', why: 'again' })).rejects.toThrow(
      /already handled/,
    );
    expect(((await ncl('app-items', {})) as Array<{ messageId: string }>).some((o) => o.messageId === id)).toBe(false);
  });

  it('adds a watch-guide line only when the person taps Add, and remembers a No', async () => {
    const line = (await ncl('app-watch-suggest', {
      user: 'bob',
      agent: 'family',
      text: 'Flag school mail the same day',
      why: 'You asked about the swim forms.',
    })) as { id: string; state: string };
    expect(line.state).toBe('suggested');
    const msg = store.syncForUser('bob', 0, 1000).find((m) => m.items?.some((i) => i.id === `watch:${line.id}`))!;
    expect(msg.conversationId).toBe('app:bob:family');

    // Alex can't decide Bob's line.
    expect(
      (await api(alex, 'POST', '/v1/items', { messageId: msg.id, itemId: `watch:${line.id}`, action: 'add' })).status,
    ).toBe(404);
    const tapped = await api(bob, 'POST', '/v1/items', {
      messageId: msg.id,
      itemId: `watch:${line.id}`,
      action: 'add',
    });
    expect(tapped.status).toBe(200);
    expect(tapped.json.message.items[0]).toMatchObject({ state: 'sent', stateLabel: 'Added to your watch guide' });
    const guide = (await ncl('app-watch', { user: 'bob' })) as Array<{ text: string; state: string }>;
    expect(guide).toContainEqual(expect.objectContaining({ text: 'Flag school mail the same day', state: 'active' }));
    await expect(
      ncl('app-watch-suggest', { user: 'bob', agent: 'family', text: 'flag school mail, the same day!' }),
    ).rejects.toThrow(/already/);

    const no = (await ncl('app-watch-suggest', { user: 'bob', agent: 'family', text: 'Skip newsletters' })) as {
      id: string;
    };
    const noMsg = store.syncForUser('bob', 0, 1000).find((m) => m.items?.some((i) => i.id === `watch:${no.id}`))!;
    await api(bob, 'POST', '/v1/items', { messageId: noMsg.id, itemId: `watch:${no.id}`, action: 'dismiss' });
    await expect(ncl('app-watch-suggest', { user: 'bob', agent: 'family', text: 'Skip newsletters' })).rejects.toThrow(
      /turned down/,
    );
    expect(((await ncl('app-watch', { user: 'bob' })) as Array<{ id: string }>).map((l) => l.id)).toEqual([line.id]);
  });

  it('stores rich cards, updates one with the same id in place, and sends button taps to the agent', async () => {
    const card = (state: string) =>
      `Patch report.\n\`\`\`bono-card\n${JSON.stringify({
        id: 'patch-watch',
        title: `vps-01: ${state}`,
        blocks: [{ type: 'metrics', items: [{ value: '25', label: 'updates' }] }],
        actions: [{ id: 'patch', label: 'Patch vps-01', style: 'primary', message: 'Apply updates on vps-01' }],
      })}\n\`\`\``;
    const first = await adapter.deliver('app:alex', null, { kind: 'chat', content: { text: card('reboot needed') } });
    expect(store.getMessage(first!)).toMatchObject({ rich: { title: 'vps-01: reboot needed' } });
    expect(store.getMessage(first!)!.text).toBe('Patch report.\n\n**vps-01: reboot needed**\n\n25 updates');
    const second = await adapter.deliver('app:alex', null, { kind: 'chat', content: { text: card('up to date') } });
    expect(second).toBe(first);
    expect(store.getMessage(first!)!.rich!.title).toBe('vps-01: up to date');

    const before = inbound.length;
    const tap = await api(alex, 'POST', '/v1/card-actions', { messageId: first, actionId: 'patch' });
    expect(tap.status).toBe(200);
    expect(tap.json.message.rich.taken[0]).toMatchObject({ actionId: 'patch', label: 'Patch vps-01' });
    expect((inbound.at(-1)!.message.content as Record<string, any>).text).toBe(
      '[card] patch on patch-watch (vps-01: up to date): Apply updates on vps-01',
    );
    expect(inbound.length).toBe(before + 1);
    expect((await api(alex, 'POST', '/v1/card-actions', { messageId: first, actionId: 'patch' })).status).toBe(409);
    expect((await api(alex, 'POST', '/v1/card-actions', { messageId: first, actionId: 'nope' })).status).toBe(400);
    expect((await api(bob, 'POST', '/v1/card-actions', { messageId: first, actionId: 'patch' })).status).toBe(404);
  });

  it('turns ask_question into a pinned card whose tap goes to onAction', async () => {
    const id = await adapter.deliver('app:alex', null, {
      kind: 'chat-sdk',
      content: {
        type: 'ask_question',
        questionId: 'q1',
        title: 'Deploy?',
        question: 'Ship it?',
        options: ['Approve', { label: 'Reject', value: 'no' }],
      },
    });
    const feed = await api(alex, 'GET', '/v1/feed');
    expect(feed.json.needsYou.map((m: { id: string }) => m.id)).toEqual([id]);

    expect((await api(alex, 'POST', '/v1/actions', { messageId: id, value: 'maybe' })).status).toBe(400);
    expect((await api(bob, 'POST', '/v1/actions', { messageId: id, value: 'no' })).status).toBe(404);
    const answered = await api(alex, 'POST', '/v1/actions', { messageId: id, value: 'no' });
    expect(answered.json.message.card.resolution).toBe('Reject by Alex');
    expect(actions).toEqual([{ questionId: 'q1', value: 'no', userId: 'app:alex', messageId: id }]);
    expect((await api(alex, 'POST', '/v1/actions', { messageId: id, value: 'no' })).status).toBe(409);
    expect((await api(alex, 'GET', '/v1/feed')).json.needsYou).toEqual([]);

    await adapter.deliver('app:alex', null, {
      kind: 'chat',
      content: {
        operation: 'edit',
        messageId: id,
        terminalCard: { title: 'Deploy?', question: 'Ship it?', resolution: 'Rejected' },
      },
    });
    expect(store.getMessage(id!)!.card!.resolution).toBe('Rejected');
  });

  it('serves only the dashboard boards whose audience includes the caller', async () => {
    expect((await api(alex, 'GET', '/v1/dashboard')).status).toBe(404);
    fs.writeFileSync(
      path.join(dir, 'dashboard.json'),
      JSON.stringify({
        version: 1,
        generatedAt: '2026-11-13T12:00:00Z',
        timezone: 'UTC',
        boards: [
          { id: 'today', title: 'Today', audience: ['alex'], sections: [] },
          { id: 'ops', title: 'Ops', audience: ['someone-else'], sections: [] },
        ],
      }),
    );
    const res = await api(alex, 'GET', '/v1/dashboard');
    expect(res.json).toEqual({
      version: 1,
      generatedAt: '2026-11-13T12:00:00Z',
      timezone: 'UTC',
      boards: [{ id: 'today', title: 'Today', sections: [] }],
    });
    expect((await api(bob, 'GET', '/v1/dashboard')).json.boards).toEqual([]);
  });

  it('rejects revoked and unknown tokens', async () => {
    expect((await api('nope', 'GET', '/v1/me')).status).toBe(401);
    const device = store.listDevices('bob')[0]!;
    await ncl('app-revoke', { id: device.id });
    expect((await api(bob, 'GET', '/v1/me')).status).toBe(401);
  });

  it('returns the Home conversation for cold DMs', async () => {
    expect(await adapter.openDM!('alex')).toBe('app:alex');
  });
});

describe('app channel push', () => {
  const sent: Array<{ token: string; env: string; payload: any }> = [];
  let pushAdapter: ChannelAdapter;
  let pushBase: string;

  beforeAll(async () => {
    const port = await allocateFreePort('127.0.0.1');
    pushBase = `http://127.0.0.1:${port}`;
    pushAdapter = createAppAdapter(
      {
        port,
        host: '127.0.0.1',
        publicUrl: null,
        push: { keyFile: '', keyId: 'K', teamId: 'T', topic: 'x', quietHours: null, urgentAgents: [], timezone: 'UTC' },
      },
      store,
      {
        async send(token, env, payload) {
          sent.push({ token, env, payload });
          return token === 'dead'.repeat(16) ? { ok: false, status: 410 } : { ok: true, status: 200 };
        },
        close() {},
      },
    );
    await pushAdapter.setup(setup);
    const alexDevice = store.listDevices('alex').find((d) => !d.revokedAt)!;
    store.setApnsToken(alexDevice.id, 'ab'.repeat(32), 'development');
  });

  afterAll(async () => {
    await pushAdapter.teardown();
  });

  async function settle(): Promise<void> {
    await new Promise((r) => setTimeout(r, 50));
  }

  it('pushes when an agent speaks first, with agent name and a clean first line', async () => {
    sent.length = 0;
    await pushAdapter.deliver('app:alex:family', null, {
      kind: 'chat',
      content: { text: '## School\nConcert on Thursday' },
    });
    await settle();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.env).toBe('development');
    expect(sent[0]!.payload.aps).toMatchObject({
      alert: { title: 'Family', body: 'School' },
      'thread-id': 'app:alex:family',
      'interruption-level': 'active',
    });
    expect(sent[0]!.payload.conversationId).toBe('app:alex:family');
  });

  it('stays quiet for replies, but always pushes a card with the open-card badge', async () => {
    sent.length = 0;
    await pushAdapter.deliver('app:alex', null, { kind: 'chat', content: { text: 'Done.' } });
    await settle();
    expect(sent).toHaveLength(0);
    await pushAdapter.deliver('app:alex', null, {
      kind: 'chat-sdk',
      content: {
        type: 'ask_question',
        questionId: 'q-push',
        title: 'Restart?',
        question: 'Restart gatus?',
        options: ['Yes', 'No'],
      },
    });
    await settle();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.payload.aps.alert).toEqual({ title: 'Bono', body: 'Restart?: Restart gatus?' });
    expect(sent[0]!.payload.aps.badge).toBe(1);
  });

  it('skips only the device that has the app open', async () => {
    // Two fresh alex devices against the push adapter; device A opens the event stream.
    const pairHere = async (name: string): Promise<{ token: string; deviceId: string }> => {
      const { code } = (await ncl('app-pair', { user: 'alex' })) as { code: string };
      const res = await fetch(`${pushBase}/v1/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code, deviceName: name }),
      });
      return (await res.json()) as { token: string; deviceId: string };
    };
    for (const d of store.listDevices('alex')) store.setApnsToken(d.id, null);
    const a = await pairHere('ipad');
    const b = await pairHere('phone');
    store.setApnsToken(a.deviceId, 'aa'.repeat(32), 'development');
    store.setApnsToken(b.deviceId, 'bb'.repeat(32), 'development');

    const controller = new AbortController();
    const sse = await fetch(`${pushBase}/v1/events`, {
      headers: { Authorization: `Bearer ${a.token}` },
      signal: controller.signal,
    });
    await sse.body!.getReader().read(); // ': connected'

    sent.length = 0;
    await pushAdapter.deliver('app:alex:family', null, { kind: 'chat', content: { text: 'Pick-up moved to 4 pm' } });
    await settle();
    controller.abort();
    expect(sent.map((x) => x.token)).toEqual(['bb'.repeat(32)]);
  });

  it('drops a token APNs says is gone', async () => {
    const alexDevice = store.listDevices('alex').find((d) => !d.revokedAt)!;
    store.setApnsToken(alexDevice.id, 'dead'.repeat(16), 'production');
    await pushAdapter.deliver('app:alex:family', null, { kind: 'chat', content: { text: 'Another update' } });
    await settle();
    expect(store.listDevices('alex').find((d) => d.id === alexDevice.id)!.apnsToken).toBeNull();
  });
});
