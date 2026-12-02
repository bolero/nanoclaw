/* eslint-disable @typescript-eslint/no-explicit-any -- test helpers parse loose JSON */
/** Hestia: local-model-only conversation answered by the host, never routed, never previewed. */
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import type { ChannelAdapter, ChannelSetup } from '../adapter.js';
import { createAppAdapter } from '../app.js';
import { setAppStoreForTests } from './instance.js';
import { HESTIA_TEXT, hestiaReply, readHestiaConfig } from './hestia.js';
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

const config = () => ({ folder: 'hestia', users: ['alex'], ollamaUrl, model: 'm' });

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
    adapter = createAppAdapter({ port, host: '127.0.0.1', publicUrl: null, push, hestia: config() }, store, {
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
      body: JSON.stringify({ code, deviceName: 'p' }),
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
    expect(last).toMatchObject({ direction: 'out', text: HESTIA_TEXT.help, senderName: 'Hestia' });
    expect(routed).toEqual(['app:alex:bono']);
    expect(seen).toHaveLength(1);
  });
});
