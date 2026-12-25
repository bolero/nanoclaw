/**
 * App channel HTTP API.
 *
 * Plain HTTP on a loopback port; publish it with `tailscale serve` (which
 * terminates TLS with a real *.ts.net certificate). Every route except
 * /v1/health and /v1/pair needs `Authorization: Bearer <device token>`.
 *
 *   GET  /v1/health                       → { ok }
 *   POST /v1/pair                         { code, deviceName } → { token, deviceId, user }
 *   GET  /v1/me                           → { user, device }
 *   GET  /v1/conversations                → { conversations: [...] }
 *   GET  /v1/conversations/:id/messages   ?before=<iso>&limit= → { messages } (newest first)
 *   POST /v1/conversations/:id/messages   { text, clientId?, voice?, attachments?: [{ name, mimeType, data(base64) }] }
 *   GET  /v1/feed                         ?before=<iso>&limit= → { needsYou, messages }
 *   GET  /v1/sync                         ?after=<rev>&limit= → { messages, rev, more }
 *   POST /v1/actions                      { messageId, value } → { message }
 *   GET  /v1/events                       SSE: message | typing events; honours Last-Event-ID / ?after=
 *   GET  /v1/files/:id                    raw bytes
 *   GET  /v1/agents/:folder/avatar        image bytes (404 when none set)
 *   GET  /v1/dashboard                    → { generatedAt, timezone, boards } (only boards whose audience includes you)
 *   POST /v1/speech                     { text, voice? } → audio/mpeg (503 when no TTS server is set up)
 *   PUT  /v1/devices/me/push              { apnsToken | null, environment: development|production }
 *
 * Conversation ids are the channel's platform ids (see ./ids.ts) and are
 * always checked against the caller's own handle.
 */
import fs from 'fs';
import http from 'http';
import path from 'path';

import { log } from '../../log.js';
import { HestiaUnavailable } from './hestia.js';
import { SharedConversations } from './shared.js';
import { richActions, type RichAction } from './rich.js';
import { synthesize, SpeechError, type SpeechConfig } from './speech.js';
import { closeSubjectIfRejected, reopenSubjectIfTapCleared } from './streams.js';
import { TopicScopeRegistry } from './topics.js';
import {
  FEEDBACK_VALUES,
  type ActionItem,
  type AppMessage,
  type AppStore,
  type Device,
  type Feedback,
  type ItemAction,
} from './store.js';

export interface ConversationSummary {
  id: string;
  kind: 'home' | 'agent';
  title: string;
  agents: Array<{ folder: string; name: string; color: string | null; avatarUrl: string | null }>;
  lastMessage: AppMessage | null;
  /** Another app user also has a chat with this conversation's agent (e.g. a family agent). */
  shared: boolean;
}

export interface UploadedAttachment {
  name: string;
  mimeType: string;
  data: Buffer;
}

/** What the HTTP layer needs from the adapter; injected so tests can stub it. */
export interface AppApiDeps {
  store: AppStore;
  listConversations(userHandle: string): Promise<ConversationSummary[]>;
  /** True when this conversation is wired (exists as a messaging group with an agent). */
  conversationExists(conversationId: string): Promise<boolean>;
  userDisplayName(userHandle: string): Promise<string | null>;
  sendInbound(
    device: Device,
    conversationId: string,
    text: string,
    attachments: UploadedAttachment[],
    clientId: string | null,
    agentText?: string,
  ): Promise<AppMessage>;
  answerCard(device: Device, message: AppMessage, value: string): Promise<AppMessage>;
  /** A tapped button on a rich card (rich.ts). */
  cardAction(device: Device, message: AppMessage, action: RichAction): Promise<AppMessage>;
  itemAction(
    device: Device,
    message: AppMessage,
    item: ActionItem,
    action: ItemAction,
    arg: string | null,
  ): Promise<AppMessage>;
  /** Dashboard boards this user may see (null = no dashboard configured). */
  dashboard(userHandle: string): unknown;
  /** Chats several users share (e.g. the Family chat); none when omitted. */
  shared?: SharedConversations;
  /** Server-derived per-app topic scoping (APP_APNS_TOPICS). */
  topics?: TopicScopeRegistry;
  /**
   * True when a card asks for an owner-only (ops) approval. Those may be answered only from a
   * device registered on one of our apps (APNs topic set), never from a bare test or old token.
   */
  ownerOnlyCard?(message: AppMessage): Promise<boolean>;
  /** Natural voices for voice mode; off when null or omitted. */
  speech?: SpeechConfig | null;
  /** Hestia's Private tab (household records); off when null or omitted. */
  hestia?: {
    records(userHandle: string): Promise<unknown[]>;
    expiring(userHandle: string, days: number): Promise<unknown[]>;
    reveal(userHandle: string, recordId: string, field: string): Promise<string>;
  } | null;
}

/** Rules for a voice-mode reply, sent with every [voice] message (see the app-formatting skill). */
export const VOICE_HINT =
  '(Voice mode: your reply is read aloud, maybe while driving. Answer in one to three short spoken sentences, ' +
  'plain text, no Markdown, lists or headings. Say dates, times and numbers in words, e.g. "Monday, December ' +
  'fourteenth", "five thirty in the evening". If there is more, give the top items and offer to send the rest to the app.)';

export const MAX_BODY_BYTES = 30 * 1024 * 1024;
const SSE_HEARTBEAT_MS = 25_000;
const PAIR_FAILURE_WINDOW_MS = 10 * 60 * 1000;
const PAIR_FAILURE_LIMIT = 20;

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

interface EventClient {
  res: http.ServerResponse;
  allowConversation?: (conversationId: string) => boolean;
}

/** Live SSE subscribers per user handle, and which devices have the app open. */
export class EventHub {
  private readonly clients = new Map<string, Set<EventClient>>();
  private readonly liveDevices = new Map<string, number>();

  constructor(
    private readonly present: (m: AppMessage) => AppMessage = (m) => m,
    private readonly shared: SharedConversations = new SharedConversations(),
  ) {}

  add(
    userHandle: string,
    res: http.ServerResponse,
    deviceId?: string,
    allowConversation?: (conversationId: string) => boolean,
  ): void {
    let set = this.clients.get(userHandle);
    if (!set) {
      set = new Set();
      this.clients.set(userHandle, set);
    }
    set.add({ res, allowConversation });
    if (deviceId) this.liveDevices.set(deviceId, (this.liveDevices.get(deviceId) ?? 0) + 1);
  }

  remove(userHandle: string, res: http.ServerResponse, deviceId?: string): void {
    const set = this.clients.get(userHandle);
    if (set) {
      for (const c of set) {
        if (c.res === res) {
          set.delete(c);
          break;
        }
      }
      if (set.size === 0) this.clients.delete(userHandle);
    }
    if (deviceId) {
      const n = (this.liveDevices.get(deviceId) ?? 1) - 1;
      if (n > 0) this.liveDevices.set(deviceId, n);
      else this.liveDevices.delete(deviceId);
    }
  }

  /** True while this device holds an open event stream (the app is on screen). */
  isDeviceLive(deviceId: string): boolean {
    return this.liveDevices.has(deviceId);
  }

  publishMessage(message: AppMessage): void {
    const data = this.present(message);
    for (const handle of this.shared.audience(message.conversationId, message.userHandle)) {
      this.send(handle, 'message', data, message.rev, message.conversationId);
    }
  }

  publishTyping(userHandle: string, conversationId: string, status: string | null): void {
    for (const handle of this.shared.audience(conversationId, userHandle)) {
      this.send(handle, 'typing', { conversationId, status }, undefined, conversationId);
    }
  }

  hasClients(userHandle: string): boolean {
    return (this.clients.get(userHandle)?.size ?? 0) > 0;
  }

  closeAll(): void {
    for (const set of this.clients.values()) for (const c of set) c.res.end();
    this.clients.clear();
  }

  private send(userHandle: string, event: string, data: unknown, id?: number, conversationId?: string): void {
    const set = this.clients.get(userHandle);
    if (!set) return;
    const frame = `${id !== undefined ? `id: ${id}\n` : ''}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of set) {
      if (conversationId && client.allowConversation && !client.allowConversation(conversationId)) continue;
      /* eslint-disable no-catch-all/no-catch-all -- one dead stream must not stop delivery to the others */
      try {
        client.res.write(frame);
      } catch (err) {
        log.debug('App SSE write failed', { err });
      }
      /* eslint-enable no-catch-all/no-catch-all */
    }
  }
}

export function createAppHttpServer(deps: AppApiDeps, hub: EventHub): http.Server {
  const pairFailures: number[] = [];

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://app.local');
    const parts = url.pathname.split('/').filter(Boolean);
    const method = req.method ?? 'GET';

    if (parts[0] !== 'v1') throw new HttpError(404, 'not found');
    const route = parts.slice(1);

    if (method === 'GET' && route[0] === 'health' && route.length === 1) {
      return json(res, 200, { ok: true });
    }

    if (method === 'POST' && route[0] === 'pair' && route.length === 1) {
      const now = Date.now();
      while (pairFailures.length && pairFailures[0]! < now - PAIR_FAILURE_WINDOW_MS) pairFailures.shift();
      if (pairFailures.length >= PAIR_FAILURE_LIMIT) throw new HttpError(429, 'too many attempts, try later');
      const body = await readJson(req);
      const code = typeof body.code === 'string' ? body.code : '';
      const deviceName = typeof body.deviceName === 'string' ? body.deviceName : 'device';
      const topics = deps.topics ?? new TopicScopeRegistry();
      const rawTopic = typeof body.topic === 'string' && body.topic.trim() ? body.topic.trim() : null;
      if (rawTopic && !topics.isAllowedTopic(rawTopic)) {
        throw new HttpError(400, 'unknown apns topic');
      }
      const result = code ? deps.store.redeemPairCode(code, deviceName) : null;
      if (!result) {
        pairFailures.push(now);
        throw new HttpError(401, 'invalid or expired code');
      }
      if (rawTopic) deps.store.setDeviceTopic(result.device.id, rawTopic);
      log.info('App device paired', { deviceId: result.device.id, user: result.device.userHandle, topic: rawTopic });
      return json(res, 200, {
        token: result.token,
        deviceId: result.device.id,
        user: await userPayload(result.device.userHandle),
      });
    }

    const device = authenticate(req);
    deps.store.touchDevice(device.id);
    const handle = device.userHandle;
    const shared = deps.shared ?? new SharedConversations();
    const topics = deps.topics ?? new TopicScopeRegistry();
    const sharedIds = shared.idsFor(handle);
    const allowConversation = (conversationId: string): boolean =>
      topics.allowsConversation(device.apnsTopic, conversationId, (t) =>
        deps.store.hasActivePushDeviceWithTopic(handle, t),
      );
    /** A message in one of this user's conversations allowed for this device's app scope. */
    const canSeeMessage = (m: AppMessage) =>
      (m.userHandle === handle || shared.canSee(handle, m.conversationId)) && allowConversation(m.conversationId);

    if (method === 'GET' && route[0] === 'me' && route.length === 1) {
      return json(res, 200, { user: await userPayload(handle), device: publicDevice(device) });
    }

    if (method === 'GET' && route[0] === 'conversations' && route.length === 1) {
      const all = await deps.listConversations(handle);
      return json(res, 200, { conversations: all.filter((c) => allowConversation(c.id)) });
    }

    if (route[0] === 'conversations' && route.length === 3 && route[2] === 'messages') {
      const conversationId = decodeURIComponent(route[1]!);
      if (
        !shared.canSee(handle, conversationId) ||
        !allowConversation(conversationId) ||
        !(await deps.conversationExists(conversationId))
      ) {
        throw new HttpError(404, 'no such conversation');
      }
      if (method === 'GET') {
        const messages = deps.store.conversationPage(conversationId, url.searchParams.get('before'), limitParam(url));
        return json(res, 200, { messages: messages.map((m) => deps.store.present(m)) });
      }
      if (method === 'POST') {
        const body = await readJson(req);
        const text = typeof body.text === 'string' ? body.text : '';
        const attachments = parseAttachments(body.attachments);
        if (!text.trim() && attachments.length === 0) throw new HttpError(400, 'empty message');
        const clientId =
          typeof body.clientId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(body.clientId) ? body.clientId : null;
        // Voice mode: the person hears the reply instead of reading it. The chat shows their words as said;
        // the agent sees a [voice] tag plus the rules inline (the app-formatting skill alone was skipped).
        const agentText = body.voice === true && text.trim() ? `[voice] ${text}\n\n${VOICE_HINT}` : undefined;
        const message = await deps.sendInbound(device, conversationId, text, attachments, clientId, agentText);
        return json(res, 200, { message });
      }
    }

    if (method === 'GET' && route[0] === 'feed' && route.length === 1) {
      return json(res, 200, {
        needsYou: deps.store.openCards(handle, sharedIds).filter((m) => allowConversation(m.conversationId)),
        messages: deps.store
          .feedPage(handle, url.searchParams.get('before'), limitParam(url), sharedIds)
          .filter((m) => allowConversation(m.conversationId)),
      });
    }

    if (method === 'GET' && route[0] === 'sync' && route.length === 1) {
      const after = Number(url.searchParams.get('after') ?? '0') || 0;
      const limit = limitParam(url, 500);
      const rawMessages = deps.store.syncForUser(handle, after, limit, sharedIds);
      const rev = rawMessages.length ? rawMessages[rawMessages.length - 1]!.rev : after;
      const messages = rawMessages.filter((m) => allowConversation(m.conversationId));
      return json(res, 200, {
        messages: messages.map((m) => deps.store.present(m)),
        rev,
        more: rawMessages.length === limit,
      });
    }

    if (method === 'POST' && route[0] === 'actions' && route.length === 1) {
      const body = await readJson(req);
      const messageId = typeof body.messageId === 'string' ? body.messageId : '';
      const value = typeof body.value === 'string' ? body.value : '';
      const message = deps.store.getMessage(messageId);
      if (!message || !canSeeMessage(message) || message.kind !== 'card' || !message.card) {
        throw new HttpError(404, 'no such card');
      }
      if (message.card.resolution) throw new HttpError(409, 'already answered');
      if (!message.card.options.some((o) => o.value === value)) throw new HttpError(400, 'unknown option');
      if (!device.apnsTopic && (await deps.ownerOnlyCard?.(message))) {
        throw new HttpError(403, 'answer this from the Relay or Argus app');
      }
      return json(res, 200, { message: await deps.answerCard(device, message, value) });
    }

    if (method === 'POST' && route[0] === 'items' && route.length === 1) {
      const body = await readJson(req);
      const message = deps.store.getMessage(typeof body.messageId === 'string' ? body.messageId : '');
      if (!message || !canSeeMessage(message) || !message.items) throw new HttpError(404, 'no such message');
      const item = message.items.find((i) => i.id === body.itemId);
      if (!item) throw new HttpError(404, 'no such item');
      const action = body.action as ItemAction;
      if (!item.actions.includes(action)) throw new HttpError(400, 'action not offered for this item');
      if (item.state) throw new HttpError(409, 'already handled');
      const arg = typeof body.arg === 'string' ? body.arg.slice(0, 20) : null;
      return json(res, 200, { message: await deps.itemAction(device, message, item, action, arg) });
    }

    if (method === 'POST' && route[0] === 'speech' && route.length === 1) {
      if (!deps.speech) throw new HttpError(503, 'no voice server');
      const body = await readJson(req);
      const text = typeof body.text === 'string' ? body.text : '';
      const voice = typeof body.voice === 'string' ? body.voice : null;
      let audio: Buffer;
      try {
        audio = await synthesize(deps.speech, text, voice);
      } catch (err) {
        if (err instanceof SpeechError) throw new HttpError(400, err.message);
        log.warn('App speech failed', { err: String(err) });
        throw new HttpError(503, 'voice server unavailable');
      }
      res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': audio.length, 'Cache-Control': 'no-store' });
      res.end(audio);
      return;
    }

    if (method === 'POST' && route[0] === 'card-actions' && route.length === 1) {
      const body = await readJson(req);
      const message = deps.store.getMessage(typeof body.messageId === 'string' ? body.messageId : '');
      if (!message || !canSeeMessage(message) || !message.rich) throw new HttpError(404, 'no such card');
      const action = richActions(message.rich).find((a) => a.id === body.actionId);
      if (!action || action.url) throw new HttpError(400, 'no such button');
      if (message.rich.taken?.some((t) => t.actionId === action.id)) throw new HttpError(409, 'already tapped');
      return json(res, 200, { message: await deps.cardAction(device, message, action) });
    }

    if (method === 'POST' && route[0] === 'archive' && route.length === 1) {
      const body = await readJson(req);
      // One message ({messageId}) or several ({messageIds}, e.g. "Archive all updates").
      const ids: string[] = Array.isArray(body.messageIds)
        ? body.messageIds.filter((x: unknown): x is string => typeof x === 'string').slice(0, 500)
        : [typeof body.messageId === 'string' ? body.messageId : ''];
      const updated: AppMessage[] = [];
      for (const id of ids) {
        const message = deps.store.getMessage(id);
        if (!message || !canSeeMessage(message)) continue;
        const m = deps.store.setArchived(message.id, body.archived !== false)!;
        hub.publishMessage(m);
        updated.push(m);
      }
      if (updated.length === 0) throw new HttpError(404, 'no such message');
      return json(res, 200, Array.isArray(body.messageIds) ? { messages: updated } : { message: updated[0] });
    }

    if (method === 'POST' && route[0] === 'feedback' && route.length === 1) {
      const body = await readJson(req);
      const message = deps.store.getMessage(typeof body.messageId === 'string' ? body.messageId : '');
      if (!message || !canSeeMessage(message) || message.direction !== 'out') {
        throw new HttpError(404, 'no such message');
      }
      const value = body.value === null || body.value === 'clear' ? null : body.value;
      if (value !== null && !FEEDBACK_VALUES.includes(value as Feedback)) {
        throw new HttpError(400, 'value must be useful, not_useful or clear');
      }
      const updated = deps.store.setFeedback(message.id, value as Feedback | null)!;
      if (!closeSubjectIfRejected(deps.store, updated)) reopenSubjectIfTapCleared(deps.store, updated);
      hub.publishMessage(updated);
      return json(res, 200, { message: updated });
    }

    if (route[0] === 'hestia' && route.length === 2) {
      const hestia = deps.hestia;
      if (!hestia) throw new HttpError(404, 'hestia is off');
      // Household records only from the main app (default APNs topic), never from a dedicated
      // app such as Argus or from a device that never registered with an app.
      if (topics.defaultTopic && device.apnsTopic !== topics.defaultTopic) {
        throw new HttpError(403, 'not-allowed');
      }
      const private_ = { 'Cache-Control': 'no-store' };
      try {
        if (method === 'GET' && route[1] === 'records') {
          return json(res, 200, { records: await hestia.records(handle) }, private_);
        }
        if (method === 'GET' && route[1] === 'expiring') {
          const days = Math.min(Math.max(Number(url.searchParams.get('days')) || 60, 1), 366);
          return json(res, 200, { records: await hestia.expiring(handle, days) }, private_);
        }
        if (method === 'POST' && route[1] === 'reveal') {
          const body = await readJson(req);
          const record = typeof body.record === 'string' ? body.record : '';
          const field = typeof body.field === 'string' ? body.field : '';
          if (!record || !field) throw new HttpError(400, 'record and field required');
          return json(res, 200, { value: await hestia.reveal(handle, record, field) }, private_);
        }
      } catch (err) {
        if (!(err instanceof HestiaUnavailable)) throw err;
        const status = { 'not-allowed': 403, 'not-connected': 409, 'records-failed': 503, 'no-such-field': 404 }[
          err.reason
        ];
        throw new HttpError(status, err.reason);
      }
    }

    if (method === 'GET' && route[0] === 'dashboard' && route.length === 1) {
      const board = deps.dashboard(handle);
      if (!board) throw new HttpError(404, 'no dashboard');
      return json(res, 200, board);
    }

    if (method === 'GET' && route[0] === 'events' && route.length === 1) {
      return openEventStream(req, res, url, handle, device.id, sharedIds, allowConversation);
    }

    if (method === 'GET' && route[0] === 'files' && route.length === 2) {
      const file = deps.store.getFile(route[1]!);
      const fileMessage = file ? deps.store.getMessage(file.messageId) : null;
      if (!file || (file.userHandle !== handle && !(fileMessage && canSeeMessage(fileMessage)))) {
        throw new HttpError(404, 'no such file');
      }
      res.writeHead(200, {
        'Content-Type': file.mimeType,
        'Content-Length': String(file.size),
        'Content-Disposition': `inline; filename="${encodeURIComponent(file.filename)}"`,
        'Cache-Control': 'private, max-age=31536000, immutable',
      });
      fs.createReadStream(file.path).pipe(res);
      return;
    }

    if (method === 'GET' && route[0] === 'agents' && route.length === 3 && route[2] === 'avatar') {
      const meta = deps.store.getAgentMeta(decodeURIComponent(route[1]!));
      if (!meta?.avatarFile) throw new HttpError(404, 'no avatar');
      const file = path.join(deps.store.avatarsDir, path.basename(meta.avatarFile));
      if (!fs.existsSync(file)) throw new HttpError(404, 'no avatar');
      res.writeHead(200, { 'Content-Type': imageType(file), 'Cache-Control': 'private, max-age=300' });
      fs.createReadStream(file).pipe(res);
      return;
    }

    if (route[0] === 'member-avatars') {
      const validSlug = (raw: string): string => {
        const slug = decodeURIComponent(raw).toLowerCase();
        if (!/^[a-z0-9_-]{1,32}$/.test(slug)) throw new HttpError(400, 'invalid member avatar slug');
        return slug;
      };

      if (method === 'GET' && route.length === 1) {
        const avatars: Record<string, { updatedAt: string; url: string }> = {};
        if (fs.existsSync(deps.store.memberAvatarsDir)) {
          for (const entry of fs.readdirSync(deps.store.memberAvatarsDir)) {
            if (!entry.endsWith('.jpg')) continue;
            const slug = entry.slice(0, -4);
            if (!/^[a-z0-9_-]{1,32}$/.test(slug)) continue;
            const stat = fs.statSync(path.join(deps.store.memberAvatarsDir, entry));
            const ms = Math.floor(stat.mtimeMs);
            avatars[slug] = {
              updatedAt: new Date(ms).toISOString(),
              url: `/v1/member-avatars/${slug}?v=${ms}`,
            };
          }
        }
        return json(res, 200, { avatars });
      }

      if (route.length === 2) {
        const slug = validSlug(route[1]!);
        const file = path.join(deps.store.memberAvatarsDir, `${slug}.jpg`);

        if (method === 'GET') {
          if (!fs.existsSync(file)) throw new HttpError(404, 'no avatar');
          res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=300' });
          fs.createReadStream(file).pipe(res);
          return;
        }

        if (method === 'PUT') {
          const body = await readJson(req);
          if (typeof body.data !== 'string' || !body.data) {
            throw new HttpError(400, 'missing image data');
          }
          const buf = Buffer.from(body.data, 'base64');
          if (buf.length === 0 || buf.length > 2 * 1024 * 1024) {
            throw new HttpError(413, 'avatar image too large');
          }
          const isJpeg = buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xd8;
          const isPng = buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
          if (!isJpeg && !isPng) {
            throw new HttpError(400, 'avatar must be jpeg or png');
          }
          const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
          fs.writeFileSync(tmp, buf, { mode: 0o600 });
          fs.renameSync(tmp, file);
          const stat = fs.statSync(file);
          const ms = Math.floor(stat.mtimeMs);
          return json(res, 200, {
            ok: true,
            updatedAt: new Date(ms).toISOString(),
            url: `/v1/member-avatars/${slug}?v=${ms}`,
          });
        }

        if (method === 'DELETE') {
          fs.rmSync(file, { force: true });
          return json(res, 200, { ok: true });
        }
      }
    }

    if (route[0] === 'me' && route[1] === 'prefs' && route.length === 2) {
      const safeHandle = handle.toLowerCase().replace(/[^a-z0-9_-]/g, '_');
      const file = path.join(deps.store.userPrefsDir, `${safeHandle}.json`);
      if (method === 'GET') {
        if (!fs.existsSync(file)) return json(res, 200, { prefs: {}, updatedAt: null });
        try {
          const parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) as {
            prefs?: Record<string, unknown>;
            updatedAt?: string;
          };
          return json(res, 200, {
            prefs: parsed.prefs && typeof parsed.prefs === 'object' ? parsed.prefs : {},
            updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
          });
        } catch {
          return json(res, 200, { prefs: {}, updatedAt: null });
        }
      }
      if (method === 'PUT') {
        const body = await readJson(req);
        if (!body.prefs || typeof body.prefs !== 'object' || Array.isArray(body.prefs)) {
          throw new HttpError(400, 'prefs must be an object');
        }
        const updatedAt = new Date().toISOString();
        const encoded = JSON.stringify({ prefs: body.prefs, updatedAt });
        if (Buffer.byteLength(encoded, 'utf-8') > 64 * 1024) {
          throw new HttpError(413, 'prefs too large');
        }
        const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
        fs.writeFileSync(tmp, encoded, { mode: 0o600 });
        fs.renameSync(tmp, file);
        return json(res, 200, { ok: true, updatedAt });
      }
    }

    // Things on the dashboard that anyone in a shared chat marked handled, for everyone in it.
    if (route[0] === 'conversations' && route[2] === 'handled' && route.length === 3) {
      const conversationId = decodeURIComponent(route[1]!);
      if (!sharedIds.includes(conversationId) || !allowConversation(conversationId)) {
        throw new HttpError(404, 'no such conversation');
      }
      if (method === 'GET') return json(res, 200, { items: deps.store.handledItems(conversationId) });
      if (method === 'POST') {
        const body = await readJson(req);
        const id = typeof body.id === 'string' ? body.id : '';
        if (!id || id.length > 500) throw new HttpError(400, 'id must be 1 to 500 characters');
        const title = typeof body.title === 'string' ? body.title.slice(0, 200) : '';
        const items = deps.store.setHandled(conversationId, { id, title, by: handle }, body.handled !== false);
        return json(res, 200, { items });
      }
    }

    if (method === 'PUT' && route[0] === 'devices' && route[1] === 'me' && route[2] === 'push' && route.length === 3) {
      const body = await readJson(req);
      const token =
        typeof body.apnsToken === 'string' && /^[0-9a-fA-F]{32,200}$/.test(body.apnsToken) ? body.apnsToken : null;
      const env = body.environment === 'production' ? 'production' : 'development';
      let topic: string | null | undefined = undefined;
      if ('topic' in body) {
        if (body.topic === null || body.topic === '') {
          topic = null;
        } else if (typeof body.topic === 'string' && topics.isAllowedTopic(body.topic.trim())) {
          topic = body.topic.trim();
        } else {
          throw new HttpError(400, 'unknown apns topic');
        }
      }
      deps.store.setApnsToken(device.id, token, token ? env : null, topic);
      return json(res, 200, { ok: true });
    }

    throw new HttpError(404, 'not found');
  }

  function authenticate(req: http.IncomingMessage): Device {
    const header = req.headers.authorization ?? '';
    const match = /^Bearer\s+(\S+)$/.exec(header);
    const device = match ? deps.store.authenticate(match[1]!) : null;
    if (!device) throw new HttpError(401, 'unauthorized');
    return device;
  }

  async function userPayload(handle: string): Promise<{ id: string; handle: string; name: string | null }> {
    return { id: `app:${handle}`, handle, name: await deps.userDisplayName(handle) };
  }

  function openEventStream(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
    handle: string,
    deviceId: string,
    sharedIds: readonly string[] = [],
    allowConversation?: (conversationId: string) => boolean,
  ): void {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(': connected\n\n');
    // Replay anything the client missed, then go live.
    const lastId = Number(req.headers['last-event-id'] ?? url.searchParams.get('after') ?? 'NaN');
    if (Number.isFinite(lastId)) {
      for (const row of deps.store.syncForUser(handle, lastId, 500, sharedIds)) {
        if (allowConversation && !allowConversation(row.conversationId)) continue;
        const message = deps.store.present(row);
        res.write(`id: ${message.rev}\nevent: message\ndata: ${JSON.stringify(message)}\n\n`);
      }
    }
    hub.add(handle, res, deviceId, allowConversation);
    const heartbeat = setInterval(() => res.write(': ping\n\n'), SSE_HEARTBEAT_MS);
    req.on('close', () => {
      clearInterval(heartbeat);
      hub.remove(handle, res, deviceId);
    });
  }

  return http.createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      if (err instanceof HttpError) {
        if (!res.headersSent) json(res, err.status, { error: err.message });
        else res.end();
        return;
      }
      log.error('App channel request failed', { method: req.method, path: req.url?.split('?')[0], err });
      if (!res.headersSent) json(res, 500, { error: 'internal error' });
      else res.end();
    });
  });
}

function publicDevice(d: Device): Record<string, unknown> {
  return {
    id: d.id,
    name: d.name,
    createdAt: d.createdAt,
    lastSeenAt: d.lastSeenAt,
    push: d.apnsToken !== null,
    topic: d.apnsTopic,
  };
}

function json(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
    ...headers,
  });
  res.end(data);
}

function limitParam(url: URL, max = 200): number {
  const raw = Number(url.searchParams.get('limit') ?? '50');
  if (!Number.isFinite(raw) || raw < 1) return 50;
  return Math.min(Math.floor(raw), max);
}

async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'body too large');
    chunks.push(chunk as Buffer);
  }
  if (size === 0) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    return parsed as Record<string, unknown>;
  } catch {
    throw new HttpError(400, 'invalid JSON');
  }
}

function parseAttachments(raw: unknown): UploadedAttachment[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > 10) throw new HttpError(400, 'invalid attachments');
  return raw.map((a) => {
    const obj = (a ?? {}) as Record<string, unknown>;
    if (typeof obj.data !== 'string' || typeof obj.name !== 'string') throw new HttpError(400, 'invalid attachment');
    return {
      name: obj.name.slice(0, 200),
      mimeType: typeof obj.mimeType === 'string' ? obj.mimeType.slice(0, 100) : 'application/octet-stream',
      data: Buffer.from(obj.data, 'base64'),
    };
  });
}

function imageType(file: string): string {
  const ext = path.extname(file).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.svg') return 'image/svg+xml';
  return 'application/octet-stream';
}
