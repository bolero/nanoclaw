/**
 * Server-side device checks: household records only from the main app, and owner-only
 * approval cards never answered from a device that never registered with one of our apps.
 */
import fs from 'fs';
import type http from 'http';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { allocateFreePort } from '../../test-utils/free-port.js';
import { createAppHttpServer, EventHub, type AppApiDeps } from './http.js';
import { AppStore, type AppMessage } from './store.js';
import { TopicScopeRegistry } from './topics.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-app-scope-'));
let store: AppStore;
let server: http.Server;
let base: string;
const answered: string[] = [];

async function call(token: string, method: string, p: string, body?: unknown): Promise<number> {
  const res = await fetch(base + p, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  await res.text();
  return res.status;
}

function pairDevice(topic: string | null): string {
  const { code } = store.createPairCode('owner', 'Owner');
  const result = store.redeemPairCode(code, 'phone')!;
  if (topic) store.setDeviceTopic(result.device.id, topic);
  return result.token;
}

function card(questionId: string): AppMessage {
  return store.insertMessage({
    id: `msg-${questionId}`,
    conversationId: 'app:owner',
    userHandle: 'owner',
    direction: 'out',
    kind: 'card',
    text: 'Approve?',
    files: [],
    senderName: 'Agent',
    failure: false,
    card: {
      questionId,
      title: 'Approval',
      question: 'Approve?',
      options: [
        { label: 'Approve', selectedLabel: 'Approved', value: 'approve' },
        { label: 'Reject', selectedLabel: 'Rejected', value: 'reject' },
      ],
    },
  } as never);
}

beforeAll(async () => {
  store = new AppStore(dir);
  const deps: AppApiDeps = {
    store,
    topics: new TopicScopeRegistry('app.main', [['app.ops', 'ops']]),
    listConversations: async () => [],
    conversationExists: async () => true,
    userDisplayName: async () => 'Owner',
    sendInbound: async () => {
      throw new Error('unused');
    },
    cardAction: async (_device, message) => message,
    answerCard: async (_device, message) => {
      answered.push(message.card!.questionId);
      return message;
    },
    itemAction: async (_d, m) => m,
    dashboard: () => null,
    ownerOnlyCard: async (m) => m.card!.questionId.startsWith('ops-'),
    hestia: {
      records: async () => [],
      expiring: async () => [],
      reveal: async () => 'secret',
    },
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

describe('household records', () => {
  it('answer only devices on the main app topic', async () => {
    expect(await call(pairDevice('app.main'), 'GET', '/v1/hestia/records')).toBe(200);
    expect(await call(pairDevice('app.ops'), 'GET', '/v1/hestia/records')).toBe(403);
    expect(await call(pairDevice(null), 'POST', '/v1/hestia/reveal', { record: 'r', field: 'f' })).toBe(403);
  });
});

describe('owner-only approval cards', () => {
  it('refuse a device with no app topic and accept a registered app', async () => {
    const bare = pairDevice(null);
    const ops = card('ops-1');
    expect(await call(bare, 'POST', '/v1/actions', { messageId: ops.id, value: 'approve' })).toBe(403);
    expect(answered).not.toContain('ops-1');
    expect(await call(pairDevice('app.main'), 'POST', '/v1/actions', { messageId: ops.id, value: 'approve' })).toBe(
      200,
    );
    expect(answered).toContain('ops-1');
  });

  it('leave ordinary cards to any device', async () => {
    const plain = card('ask-1');
    expect(await call(pairDevice(null), 'POST', '/v1/actions', { messageId: plain.id, value: 'reject' })).toBe(200);
  });
});
