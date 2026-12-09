/* eslint-disable @typescript-eslint/no-explicit-any -- test helpers parse loose JSON */
/** Hestia: local-model-only conversation answered by the host, never routed, never previewed. */
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import type { ChannelAdapter, ChannelSetup } from '../adapter.js';
import { createAppAdapter } from '../app.js';
import { setAppStoreForTests } from './instance.js';
import { HESTIA_PRIVATE_TTL_MS, HESTIA_TEXT, hestiaReply, readHestiaConfig, type HestiaConfig } from './hestia.js';
import { demoRecords } from './hestia-records.js';
import { AppStore } from './store.js';
import { lookup } from '../../cli/registry.js';
import { allocateFreePort } from '../../test-utils/free-port.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-hestia-'));
let ollama: http.Server;
let ollamaUrl: string;
let respond: (body: any) => { status?: number; json: unknown } = () => ({ json: {} });
const seen: any[] = [];
const intent = (i: string) => () => ({ json: { message: { content: JSON.stringify({ intent: i }) } } });

beforeAll(async () => {
  ollama = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = JSON.parse(raw);
      seen.push(body);
      const r = respond(body);
      res.writeHead(r.status ?? 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(r.json));
    });
  });
  const port = await allocateFreePort('127.0.0.1');
  await new Promise<void>((r) => ollama.listen(port, '127.0.0.1', r));
  ollamaUrl = `http://127.0.0.1:${port}`;
});
afterAll(async () => {
  await new Promise((r) => ollama.close(r));
  fs.rmSync(dir, { recursive: true, force: true });
});
afterEach(() => {
  seen.length = 0;
});

const auditFile = path.join(dir, 'audit.jsonl');
const config = () => ({
  folder: 'hestia',
  users: ['alex'],
  ollamaUrl,
  model: 'm',
  records: null as HestiaConfig['records'],
  auditFile,
});
const demo = () => ({ ...config(), records: demoRecords });
const pick = (i: string, record: string, field: string) => () => ({
  json: { message: { content: JSON.stringify({ intent: i, record, field }) } },
});

describe('hestia config', () => {
  it('is off unless folder, users and url are all set', () => {
    const env: Record<string, string> = {
      HESTIA_FOLDER: 'hestia',
      HESTIA_USERS: 'alex, sam',
      HESTIA_OLLAMA_URL: 'http://x/',
    };
    expect(readHestiaConfig((k) => env[k])).toMatchObject({
      folder: 'hestia',
      users: ['alex', 'sam'],
      ollamaUrl: 'http://x',
    });
    for (const k of Object.keys(env)) expect(readHestiaConfig((n) => (n === k ? undefined : env[n]))).toBeNull();
  });
});

describe('hestia replies', () => {
  it('answers with fixed text only, whatever the model says', async () => {
    for (const [i, text] of [
      ['help', HESTIA_TEXT.help],
      ['unknown', HESTIA_TEXT.unknown],
      ['lookup', HESTIA_TEXT.notConnected],
      ['expiry', HESTIA_TEXT.notConnected],
      ['list', HESTIA_TEXT.notConnected],
      ['tell', HESTIA_TEXT.notConnected],
    ]) {
      respond = intent(i!);
      expect(await hestiaReply(config(), 'alex', 'hello', false)).toEqual({ text, failure: false });
    }
  });

  it('refuses other people and attachments without calling the model', async () => {
    expect((await hestiaReply(config(), 'sam', 'hi', false)).text).toBe(HESTIA_TEXT.notAllowed);
    expect((await hestiaReply(config(), 'alex', 'hi', true)).text).toBe(HESTIA_TEXT.attachment);
    expect(seen).toHaveLength(0);
  });

  it('fails closed on an error, bad JSON, an invented intent or an unreachable model', async () => {
    for (const r of [
      () => ({ status: 500, json: {} }),
      () => ({ json: { message: { content: 'not json' } } }),
      intent('rm -rf'),
    ]) {
      respond = r;
      expect(await hestiaReply(config(), 'alex', 'hi', false)).toEqual({ text: HESTIA_TEXT.offline, failure: true });
    }
    const port = await allocateFreePort('127.0.0.1');
    const down = { ...config(), ollamaUrl: `http://127.0.0.1:${port}` };
    expect((await hestiaReply(down, 'alex', 'hi', false)).text).toBe(HESTIA_TEXT.offline);
  });
});

describe('hestia records', () => {
  it('answers a lookup privately, with titles and labels but no value in the prompt or audit', async () => {
    respond = pick('lookup', 'demo-passport', 'number');
    const reply = await hestiaReply(demo(), 'alex', 'passport number?', false);
    expect(reply).toEqual({ text: 'Demo passport, number: DEMO-000123', failure: false, private: true });
    expect(JSON.stringify(seen)).toContain('Demo passport');
    expect(JSON.stringify(seen)).not.toContain('DEMO-000123');
    const lines = fs.readFileSync(auditFile, 'utf8');
    expect(lines).toContain('"record":"demo-passport"');
    expect(lines).not.toContain('DEMO-000123');
    expect(lines).not.toContain('passport number?');
  });

  it('answers expiry and list privately', async () => {
    respond = pick('expiry', 'demo-car', 'none');
    expect(await hestiaReply(demo(), 'alex', 'x', false)).toMatchObject({
      text: 'Demo car insurance expires 2027-01-31.',
      private: true,
    });
    respond = pick('list', 'none', 'none');
    expect((await hestiaReply(demo(), 'alex', 'x', false)).private).toBe(true);
  });

  it('offers every household record to every Hestia user', async () => {
    respond = pick('list', 'none', 'none');
    const both = { ...demo(), users: ['alex', 'sam'] };
    for (const who of ['alex', 'sam'])
      expect((await hestiaReply(both, who, 'x', false)).text).toContain('Demo car insurance');
  });

  it("refuses a field the record doesn't have and an unmatched record", async () => {
    for (const [r, f] of [
      ['demo-passport', 'phone'],
      ['none', 'number'],
      ['invented', 'number'],
    ]) {
      respond = pick('lookup', r!, f!);
      expect((await hestiaReply(demo(), 'alex', 'x', false)).text).toBe(HESTIA_TEXT.noRecord);
    }
  });

  it('fails closed when records cannot be read or the audit line cannot be written', async () => {
    respond = pick('lookup', 'demo-passport', 'number');
    const broken = { list: demoRecords.list, read: () => Promise.reject(new Error('down')) };
    expect((await hestiaReply({ ...config(), records: broken }, 'alex', 'x', false)).text).toBe(
      HESTIA_TEXT.recordsFailed,
    );
    expect((await hestiaReply({ ...demo(), auditFile: dir }, 'alex', 'x', false)).text).toBe(HESTIA_TEXT.recordsFailed);
  });
});

describe('hestia in the app channel', () => {
  const sent: any[] = [];
  const routed: string[] = [];
  let store: AppStore;
  let adapter: ChannelAdapter;
  let base: string;
  let token: string;

  beforeAll(async () => {
    const { initTestDb, runMigrations } = await import('../../db/index.js');
    const db = await initTestDb();
    await runMigrations(db);
    const { createAgentGroup } = await import('../../db/agent-groups.js');
    const now = new Date().toISOString();
    for (const f of ['hestia', 'bono'])
      await createAgentGroup({ id: `ag-${f}`, name: f, folder: f, agent_provider: null, created_at: now });
    store = new AppStore(dir);
    setAppStoreForTests(store);
    const port = await allocateFreePort('127.0.0.1');
    base = `http://127.0.0.1:${port}`;
    const push = {
      keyFile: '',
      keyId: 'K',
      teamId: 'T',
      topic: 'x',
      quietHours: null,
      urgentAgents: ['hestia'],
      timezone: 'UTC',
    };
    adapter = createAppAdapter({ port, host: '127.0.0.1', publicUrl: null, push, hestia: demo() }, store, {
      async send(_t, _e, payload) {
        sent.push(payload);
        return { ok: true, status: 200 };
      },
      close() {},
    });
    const setup: ChannelSetup = {
      onInbound: (platformId) => void routed.push(platformId),
      onInboundEvent() {},
      onMetadata() {},
      onAction() {},
    };
    await adapter.setup(setup);
    const ncl = async (name: string, args: Record<string, unknown>) => {
      const def = lookup(name)!;
      return def.handler(def.parseArgs(args), { caller: 'host' });
    };
    await ncl('app-connect', { user: 'alex', agent: 'hestia' });
    await ncl('app-connect', { user: 'alex', agent: 'bono' });
    const { code } = (await ncl('app-pair', { user: 'alex', name: 'Alex' })) as { code: string };
    const res = await fetch(`${base}/v1/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      // The main app registers its APNs topic; the Private tab answers only that app.
      body: JSON.stringify({ code, deviceName: 'p', topic: 'x' }),
    });
    token = ((await res.json()) as { token: string }).token;
    store.setApnsToken(store.listDevices('alex')[0]!.id, 'ab'.repeat(32), 'development');
  });
  afterAll(async () => {
    await adapter.teardown();
    setAppStoreForTests(null);
    store.close();
    const { closeDb } = await import('../../db/index.js');
    await closeDb();
  });

  const post = (conv: string, text: string) =>
    fetch(`${base}/v1/conversations/${encodeURIComponent(conv)}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ text }),
    });

  const api = (p: string, body?: unknown) =>
    fetch(`${base}/v1/hestia/${p}`, {
      method: body ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: body ? JSON.stringify(body) : undefined,
    });

  it('serves the Private tab: labels and expiry without values, one audited value on reveal', async () => {
    const list = await api('records');
    expect(list.headers.get('cache-control')).toBe('no-store');
    const text = await list.text();
    expect(text).toContain('Demo passport');
    expect(text).not.toContain('DEMO-000123');

    const soon = (await (await api('expiring?days=366')).json()) as any;
    expect(soon.records.map((r: any) => r.id)).toEqual(['demo-car']); // the 2031 passport is outside the window

    const reveal = await api('reveal', { record: 'demo-passport', field: 'number' });
    expect(reveal.headers.get('cache-control')).toBe('no-store');
    expect(await reveal.json()).toEqual({ value: 'DEMO-000123' });
    const audit = fs.readFileSync(auditFile, 'utf8').trim().split('\n').at(-1)!;
    expect(JSON.parse(audit)).toMatchObject({
      user: 'alex',
      intent: 'reveal',
      record: 'demo-passport',
      outcome: 'revealed',
    });
    expect(audit).not.toContain('DEMO-000123');

    expect((await api('reveal', { record: 'demo-passport', field: 'phone' })).status).toBe(404);
    expect((await api('reveal', { record: 'demo-passport' })).status).toBe(400);
    expect(seen).toHaveLength(0); // the Private tab never calls the model
  });

  it('never previews message text in a push', async () => {
    sent.length = 0;
    await adapter.deliver('app:alex:hestia', null, { kind: 'chat', content: { text: 'secret value 123' } });
    await new Promise((r) => setTimeout(r, 50));
    expect(sent.length).toBeGreaterThan(0);
    expect(JSON.stringify(sent)).not.toContain('secret');
  });

  it('is answered by the host: never routed to an agent, other chats still are', async () => {
    respond = intent('help');
    expect((await post('app:alex:hestia', 'hi')).status).toBe(200);
    expect((await post('app:alex:bono', 'hi')).status).toBe(200);
    let last = null;
    for (let i = 0; i < 40 && last?.direction !== 'out'; i++) {
      await new Promise((r) => setTimeout(r, 25));
      last = store.lastMessage('app:alex:hestia');
    }
    expect(last).toMatchObject({ direction: 'out', text: HESTIA_TEXT.connected, senderName: 'Hestia' });
    expect(routed).toEqual(['app:alex:bono']);
    expect(seen).toHaveLength(1);
  });

  it('keeps a value in memory only: served to the owner, absent from disk, gone after 10 minutes', async () => {
    const get = async (p: string) =>
      (await (await fetch(`${base}${p}`, { headers: { authorization: `Bearer ${token}` } })).json()) as any;
    respond = pick('lookup', 'demo-passport', 'number');
    const before = store.latestRev();
    const stream = new AbortController();
    const events = await fetch(`${base}/v1/events?after=${before}`, {
      headers: { authorization: `Bearer ${token}` },
      signal: stream.signal,
    });
    const reader = events.body!.getReader();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: Date.now() });
    try {
      await post('app:alex:hestia', 'passport number?');
      let live = '';
      while (!live.includes('DEMO-000123')) live += new TextDecoder().decode((await reader.read()).value);
      expect(live).toContain('"expiresAt"');

      const page = `/v1/conversations/${encodeURIComponent('app:alex:hestia')}/messages`;
      const held = (await get(`/v1/sync?after=${before}`)).messages.find((m: any) => m.direction === 'out');
      expect(held.text).toContain('DEMO-000123');
      expect(JSON.stringify(await get(page))).toContain('DEMO-000123');
      // Lists and other readers only ever see the placeholder.
      expect(store.getMessage(held.id)!.text).toBe(HESTIA_TEXT.deleted);
      expect(JSON.stringify(await get('/v1/conversations'))).not.toContain('DEMO-000123');
      expect(JSON.stringify(await get('/v1/feed'))).not.toContain('DEMO-000123');
      // A later write to the row must not copy the value into it.
      store.setArchived(held.id, true);
      expect(JSON.stringify(sent)).not.toContain('DEMO-000123');

      await vi.advanceTimersByTimeAsync(HESTIA_PRIVATE_TTL_MS + 1000);
      const after = (await get(`/v1/sync?after=${held.rev}`)).messages.find((m: any) => m.id === held.id);
      expect(after.text).toBe(HESTIA_TEXT.deleted);
      expect(after.expiresAt).toBeUndefined();
      expect(JSON.stringify(await get(page))).not.toContain('DEMO-000123');
    } finally {
      vi.useRealTimers();
      stream.abort();
    }
    for (const f of fs.readdirSync(dir).filter((n) => n.startsWith('app.db')))
      expect(fs.readFileSync(path.join(dir, f)).includes('DEMO-000123')).toBe(false);
  });
});
