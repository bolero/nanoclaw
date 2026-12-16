/**
 * App channel — a native phone/tablet client talking to NanoClaw over HTTP.
 *
 * The host runs a small JSON + Server-Sent-Events API on a loopback port
 * (APP_CHANNEL_PORT, off when unset). Publish it privately, e.g. with
 * `tailscale serve`, which provides the TLS certificate iOS requires; the
 * adapter itself never listens on a public interface by default.
 *
 * Model:
 *  - A person pairs a device with a one-time code (`ncl app pair --user <handle>`)
 *    and gets a revocable bearer token; the device acts as NanoClaw user
 *    `app:<handle>`. Roles and memberships work exactly as on other channels.
 *  - Each conversation is a DM-shaped messaging group: `app:<handle>` (Home,
 *    also where approvals and cold DMs land) and `app:<handle>:<agentFolder>`
 *    for a direct chat with one agent. `ncl app connect` creates and wires them.
 *  - Every message in and out is mirrored into the channel's own store
 *    (data/app-channel/) so phones can sync history and catch up after being
 *    offline. Agents write full Markdown; files are served back over the API.
 *  - ask_question cards (approvals, agent questions) become native buttons;
 *    taps return through onAction like any other channel.
 *
 * See src/channels/app/http.ts for the API, docs/app-channel.md for setup.
 */
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { TIMEZONE } from '../config.js';
import { getAgentGroup } from '../db/agent-groups.js';
import { getPendingApproval } from '../db/sessions.js';
import { isOwnerOnlyAction } from '../modules/approvals/primitive.js';
import {
  getMessagingGroupAgents,
  getMessagingGroupByPlatform,
  getMessagingGroupsByChannel,
} from '../db/messaging-groups.js';
import { readEnvFile } from '../env.js';
import { readSpeechConfig, SPEECH_ENV_KEYS, type SpeechConfig } from './app/speech.js';
import { log } from '../log.js';
import { getUser } from '../modules/permissions/db/users.js';
import type { ChannelAdapter, ChannelDefaults, ChannelSetup, OutboundMessage } from './adapter.js';
import { normalizeOptions, type RawOption } from './ask-question.js';
import { isQuietNow, readQuietHours } from '../quiet-hours.js';
import { registerChannelAdapter } from './channel-registry.js';
import { createAppHttpServer, EventHub, type AppApiDeps, type ConversationSummary } from './app/http.js';
import {
  HESTIA_ENV_KEYS,
  HESTIA_PRIVATE_TTL_MS,
  HESTIA_TEXT,
  hestiaExpiring,
  hestiaRecords,
  hestiaReply,
  hestiaReveal,
  readHestiaConfig,
  type HestiaConfig,
} from './app/hestia.js';
import { conversationOwner, parseConversationId } from './app/ids.js';
import { SharedConversations } from './app/shared.js';
import { TopicScopeRegistry } from './app/topics.js';
import {
  closeSubjectIfRejected,
  decideStream,
  outcomeWindowStart,
  parseHeaderFields,
  readStreams,
  STREAM_RE,
  SUBJECT_RE,
  writeStreamMode,
} from './app/streams.js';
import { getAppStore, setAppDeliver, setAppPublisher } from './app/instance.js';
import { extractRichCard, richToMarkdown, validateRichCard, type RichAction, type RichCard } from './app/rich.js';
import {
  ApnsClient,
  decidePush,
  isDeadToken,
  parseQuietHours,
  previewLine,
  type ApnsResult,
  type PushConfig,
} from './app/push.js';
import {
  ITEM_ACTIONS,
  MESSAGE_CATEGORIES,
  newId,
  type ActionItem,
  type ItemAction,
  type AppMessage,
  type AppStore,
  type CardData,
  type FileRef,
  type MessageCategory,
} from './app/store.js';
import './app/commands.js';

export const APP_CHANNEL = 'app';

/**
 * Every conversation is a private 1:1 between a paired person and their
 * agent(s): every message engages, senders are checked against the wiring
 * (strict — the device token already proves who is talking), no threads.
 */
export const APP_DEFAULTS: ChannelDefaults = {
  dm: { engageMode: 'pattern', engagePattern: '.', threads: false, unknownSenderPolicy: 'strict' },
  group: { engageMode: 'pattern', engagePattern: '.', threads: false, unknownSenderPolicy: 'strict' },
  mentions: 'dm-only',
};

const ENV_KEYS = [
  'APP_CHANNEL_PORT',
  'APP_CHANNEL_HOST',
  'APP_CHANNEL_PUBLIC_URL',
  'APP_APNS_KEY_FILE',
  'APP_APNS_KEY_ID',
  'APP_APNS_TEAM_ID',
  'APP_APNS_TOPIC',
  'APP_APNS_TOPICS',
  'APP_PUSH_QUIET_HOURS',
  'APP_PUSH_URGENT_AGENTS',
  'APP_DASHBOARD_FILE',
  'APP_SHARED_CONVERSATIONS',
  ...HESTIA_ENV_KEYS,
  ...SPEECH_ENV_KEYS,
];

export interface AppChannelConfig {
  port: number;
  host: string;
  publicUrl: string | null;
  /** Push is on only when the APNs key file, key id, team id and topic are all set. */
  push?: PushConfig | null;
  /** JSON written by a dashboard collector (default: <store>/dashboard.json). */
  dashboardFile?: string | null;
  /** Conversation answered by the host with a local model only (nanoclaw:local). */
  hestia?: HestiaConfig | null;
  /** Chats several app users share (APP_SHARED_CONVERSATIONS), e.g. the Family chat. */
  shared?: SharedConversations;
  /** Server-derived per-app topic scoping (APP_APNS_TOPICS). */
  topics?: TopicScopeRegistry;
  /** Natural voices for voice mode (APP_TTS_URL); off when null. */
  speech?: SpeechConfig | null;
}

/** What delivery needs from APNs; ApnsClient in production, a stub in tests. */
export interface PushSender {
  send(
    token: string,
    env: 'development' | 'production',
    payload: Record<string, unknown>,
    opts?: { collapseId?: string; priority?: 5 | 10; topic?: string },
  ): Promise<ApnsResult>;
  close(): void;
}

export function readAppChannelConfig(): AppChannelConfig | null {
  const env = readEnvFile(ENV_KEYS);
  const rawPort = process.env.APP_CHANNEL_PORT || env.APP_CHANNEL_PORT;
  if (!rawPort) return null;
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid APP_CHANNEL_PORT ${JSON.stringify(rawPort)}`);
  }
  const get = (k: string): string | undefined => process.env[k] || env[k] || undefined;
  const keyFile = get('APP_APNS_KEY_FILE');
  const keyId = get('APP_APNS_KEY_ID');
  const teamId = get('APP_APNS_TEAM_ID');
  const topic = get('APP_APNS_TOPIC');
  const push: PushConfig | null =
    keyFile && keyId && teamId && topic
      ? {
          keyFile: keyFile.replace(/^~(?=\/)/, os.homedir()),
          keyId,
          teamId,
          topic,
          quietHours: parseQuietHours(get('APP_PUSH_QUIET_HOURS')),
          urgentAgents: (get('APP_PUSH_URGENT_AGENTS') ?? '')
            .split(',')
            .map((a) => a.trim())
            .filter(Boolean),
          timezone: TIMEZONE,
          isQuiet: (now: Date) => isQuietNow(readQuietHours(), TIMEZONE, now),
        }
      : null;
  return {
    port,
    host: get('APP_CHANNEL_HOST') || '127.0.0.1',
    publicUrl: (get('APP_CHANNEL_PUBLIC_URL') || '').replace(/\/+$/, '') || null,
    push,
    dashboardFile: get('APP_DASHBOARD_FILE')?.replace(/^~(?=\/)/, os.homedir()) ?? null,
    hestia: readHestiaConfig(get),
    shared: SharedConversations.parse(get('APP_SHARED_CONVERSATIONS')),
    topics: TopicScopeRegistry.parse(get('APP_APNS_TOPICS'), topic ?? null),
    speech: readSpeechConfig(get),
  };
}

/** Plain text of an outbound message, tolerant of the shapes delivery produces. */
function outboundText(content: Record<string, unknown>): string {
  if (typeof content.text === 'string') return content.text;
  if (typeof content.markdown === 'string') return content.markdown;
  return '';
}

function guessMime(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  const map: Record<string, string> = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.heic': 'image/heic',
    '.pdf': 'application/pdf',
    '.txt': 'text/plain',
    '.md': 'text/markdown',
    '.csv': 'text/csv',
    '.json': 'application/json',
  };
  return map[ext] ?? 'application/octet-stream';
}

export function createAppAdapter(
  config: AppChannelConfig,
  store: AppStore = getAppStore(),
  pushSender?: PushSender | null,
): ChannelAdapter {
  const shared = config.shared ?? new SharedConversations();
  const topics = config.topics ?? new TopicScopeRegistry(config.push?.topic ?? null);
  const hub = new EventHub((m) => store.present(m), shared);
  // `ncl app` commands (items close, watch guide) change messages from outside a request; they publish through here.
  setAppPublisher((m) => hub.publishMessage(m));
  const privateTimers = new Set<NodeJS.Timeout>();
  let setupConfig: ChannelSetup | null = null;
  let server: ReturnType<typeof createAppHttpServer> | null = null;
  let push: PushSender | null = pushSender ?? null;

  /** The agents answering a conversation, highest priority first. */
  async function conversationAgents(conversationId: string): Promise<Array<{ folder: string; name: string }>> {
    const mg = await getMessagingGroupByPlatform(APP_CHANNEL, conversationId);
    if (!mg) return [];
    const wirings = (await getMessagingGroupAgents(mg.id)).sort((a, b) => b.priority - a.priority);
    const out: Array<{ folder: string; name: string }> = [];
    for (const w of wirings) {
      const ag = await getAgentGroup(w.agent_group_id);
      if (ag) out.push({ folder: ag.folder, name: ag.name });
    }
    return out;
  }

  /**
   * Push a message to everyone who sees its conversation (the owner, or every member of a
   * shared chat), except `exclude` (the member who wrote it).
   */
  async function notify(message: AppMessage, exclude: string | null = null): Promise<void> {
    for (const recipient of shared.audience(message.conversationId, message.userHandle)) {
      if (recipient === exclude) continue;
      await notifyOne(message, recipient);
    }
  }

  async function notifyOne(message: AppMessage, recipient: string): Promise<void> {
    if (!push || !config.push) return;
    // Only devices whose app scope covers this conversation (with Relay fallback until a dedicated app has a push token).
    const hasPushTopic = (t: string): boolean => store.hasActivePushDeviceWithTopic(recipient, t);
    const targets = store
      .pushTargets(recipient)
      .filter(
        (d) => !hub.isDeviceLive(d.id) && topics.allowsConversation(d.apnsTopic, message.conversationId, hasPushTopic),
      );
    if (targets.length === 0) return;
    const agent = (await conversationAgents(message.conversationId))[0] ?? null;
    const decision = decidePush({
      isCard: message.kind === 'card',
      lastInboundAt: store.lastInboundAt(message.conversationId),
      createdAt: message.createdAt,
      live: false,
      agentFolder: agent?.folder ?? null,
      config: config.push,
    });
    if (!decision.send) {
      log.debug('App push skipped', { reason: decision.reason });
      return;
    }
    // In a shared chat a member's own message is titled with their name ("Jordan in Family").
    const title =
      message.direction === 'in' && shared.isShared(message.conversationId)
        ? `${message.senderName ?? message.userHandle} in ${shared.title(message.conversationId)}`
        : (agent?.name ?? 'Bono');
    const body =
      config.hestia && agent?.folder === config.hestia.folder
        ? 'New message' // never preview a private answer on the lock screen or through Apple
        : message.kind === 'card' && message.card
          ? previewLine(`${message.card.title}: ${message.card.question}`)
          : message.rich
            ? previewLine(message.rich.title)
            : previewLine(message.text) || (message.files.length ? 'Sent an attachment' : 'New message');
    const sharedIds = shared.idsFor(recipient);
    for (const device of targets) {
      const badge = store.countOpenCards(recipient, sharedIds, (convId) =>
        topics.allowsConversation(device.apnsTopic, convId, hasPushTopic),
      );
      const payload = {
        aps: {
          alert: { title, body },
          badge,
          sound: decision.level === 'passive' ? undefined : 'default',
          'thread-id': message.conversationId,
          'interruption-level': decision.level,
        },
        conversationId: message.conversationId,
        messageId: message.id,
      };
      const result = await push.send(device.apnsToken!, device.apnsEnv ?? 'development', payload, {
        collapseId: message.id,
        priority: decision.level === 'passive' ? 5 : 10,
        topic: device.apnsTopic ?? config.push.topic,
      });
      if (result.ok) continue;
      if (isDeadToken(result)) store.clearApnsToken(device.apnsToken!);
      log.warn('App push failed', { deviceId: device.id, status: result.status, reason: result.reason });
    }
  }

  let dashCache: {
    mtimeMs: number;
    data: { boards?: Array<{ audience?: unknown }> } & Record<string, unknown>;
  } | null = null;

  /** Boards from the collector's file whose audience lists this handle; audience itself is not sent. */
  function dashboardFor(handle: string): unknown {
    const file = config.dashboardFile ?? path.join(store.dir, 'dashboard.json');
    // No file yet (collector not set up) = no dashboard.
    const st = fs.statSync(file, { throwIfNoEntry: false });
    if (!st) return null;
    if (!dashCache || dashCache.mtimeMs !== st.mtimeMs) {
      try {
        dashCache = { mtimeMs: st.mtimeMs, data: JSON.parse(fs.readFileSync(file, 'utf8')) };
        // eslint-disable-next-line no-catch-all/no-catch-all -- a bad file means "no dashboard", never a 500
      } catch (err) {
        log.warn('App dashboard file unreadable', { err });
        return null;
      }
    }
    const { boards, ...rest } = dashCache.data;
    const visible = (Array.isArray(boards) ? boards : [])
      .filter((b) => Array.isArray(b.audience) && (b.audience as unknown[]).includes(handle))
      .map(({ audience: _audience, ...board }) => board);
    return { ...rest, boards: visible };
  }

  async function conversationExists(conversationId: string): Promise<boolean> {
    const mg = await getMessagingGroupByPlatform(APP_CHANNEL, conversationId);
    if (!mg) return false;
    return (await getMessagingGroupAgents(mg.id)).length > 0;
  }

  async function listConversations(handle: string): Promise<ConversationSummary[]> {
    const all = await getMessagingGroupsByChannel(APP_CHANNEL);
    // Which app users talk to each agent folder: more than one means the agent is shared.
    const usersByFolder = new Map<string, Set<string>>();
    for (const mg of all) {
      const p = parseConversationId(mg.platform_id);
      if (!p?.folder) continue;
      if (!usersByFolder.has(p.folder)) usersByFolder.set(p.folder, new Set());
      usersByFolder.get(p.folder)!.add(p.handle);
    }
    const mine = new Set(shared.idsFor(handle));
    const mgs = all.filter((mg) =>
      shared.isShared(mg.platform_id) ? mine.has(mg.platform_id) : conversationOwner(mg.platform_id) === handle,
    );
    const out: ConversationSummary[] = [];
    for (const mg of mgs) {
      const wirings = (await getMessagingGroupAgents(mg.id)).sort((a, b) => b.priority - a.priority);
      if (wirings.length === 0) continue;
      const agents: ConversationSummary['agents'] = [];
      for (const w of wirings) {
        const ag = await getAgentGroup(w.agent_group_id);
        if (!ag) continue;
        const meta = store.getAgentMeta(ag.folder);
        agents.push({
          folder: ag.folder,
          name: ag.name,
          color: meta?.color ?? null,
          avatarUrl: meta?.avatarFile
            ? `/v1/agents/${encodeURIComponent(ag.folder)}/avatar?v=${encodeURIComponent(meta.updatedAt)}`
            : null,
        });
      }
      const parsed = parseConversationId(mg.platform_id);
      if (shared.isShared(mg.platform_id)) {
        out.push({
          id: mg.platform_id,
          kind: 'agent',
          title: shared.title(mg.platform_id),
          agents,
          lastMessage: store.lastMessage(mg.platform_id),
          shared: true,
        });
        continue;
      }
      const kind = parsed?.folder ? 'agent' : 'home';
      out.push({
        id: mg.platform_id,
        kind,
        title: kind === 'home' ? 'Home' : (agents[0]?.name ?? parsed?.folder ?? mg.platform_id),
        agents,
        lastMessage: store.lastMessage(mg.platform_id),
        shared: !!parsed?.folder && (usersByFolder.get(parsed.folder)?.size ?? 0) > 1,
      });
    }
    // Home first, then most recently active.
    return out.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'home' ? -1 : 1;
      return (b.lastMessage?.createdAt ?? '').localeCompare(a.lastMessage?.createdAt ?? '');
    });
  }

  async function answerHestia(
    hestia: HestiaConfig,
    conversationId: string,
    handle: string,
    text: string,
    hasAttachments: boolean,
  ): Promise<void> {
    const reply = await hestiaReply(hestia, handle, text, hasAttachments);
    const message = store.insertMessage({
      id: newId('out'),
      conversationId,
      userHandle: handle,
      direction: 'out',
      kind: 'text',
      text: reply.private ? HESTIA_TEXT.deleted : reply.text,
      card: null,
      files: [],
      senderName: 'Hestia',
      failure: reply.failure,
    });
    if (reply.private) {
      store.holdPrivateText(message.id, reply.text, Date.now() + HESTIA_PRIVATE_TTL_MS);
      const timer = setTimeout(() => {
        privateTimers.delete(timer);
        const dropped = store.dropPrivateText(message.id);
        if (dropped) hub.publishMessage(dropped);
      }, HESTIA_PRIVATE_TTL_MS);
      timer.unref();
      privateTimers.add(timer);
    }
    hub.publishMessage(message);
    await notify(message);
  }

  const deps: AppApiDeps = {
    store,
    shared,
    topics,
    speech: config.speech ?? null,
    dashboard: dashboardFor,
    listConversations,
    conversationExists,
    async ownerOnlyCard(message) {
      const approval = message.card ? await getPendingApproval(message.card.questionId) : undefined;
      if (!approval) return false;
      let payload: Record<string, unknown> | null = null;
      /* eslint-disable no-catch-all/no-catch-all -- unreadable payload: judge by the action alone */
      try {
        payload = JSON.parse(approval.payload) as Record<string, unknown>;
      } catch {
        payload = null;
      }
      /* eslint-enable no-catch-all/no-catch-all */
      return isOwnerOnlyAction(approval.action, payload);
    },
    hestia: config.hestia
      ? {
          records: (handle) => hestiaRecords(config.hestia!, handle),
          expiring: (handle, days) => hestiaExpiring(config.hestia!, handle, days),
          reveal: (handle, record, field) => hestiaReveal(config.hestia!, handle, record, field),
        }
      : null,

    async userDisplayName(handle) {
      return (await getUser(`app:${handle}`))?.display_name ?? null;
    },

    async sendInbound(device, conversationId, text, attachments, clientId, agentText) {
      if (!setupConfig) throw new Error('app channel not set up');
      const id = clientId ? `in_${device.id}_${clientId}` : newId('in');
      const existing = store.getMessage(id);
      if (existing) return existing; // client retry — already accepted

      const senderName = (await getUser(`app:${device.userHandle}`))?.display_name ?? device.userHandle;
      const files: FileRef[] = attachments.map((a) =>
        store.saveFile(id, device.userHandle, a.name, a.mimeType, a.data),
      );
      const message = store.insertMessage({
        id,
        conversationId,
        userHandle: device.userHandle,
        direction: 'in',
        kind: 'text',
        text,
        card: null,
        files,
        senderName,
        failure: false,
      });
      hub.publishMessage(message);
      // The other members of a shared chat hear about it like any new message.
      if (shared.isShared(conversationId))
        void notify(message, device.userHandle).catch((err) => log.warn('App push threw', { err }));

      if (config.hestia && parseConversationId(conversationId)?.folder === config.hestia.folder) {
        // Answered here: the message goes to no router, container or agent session.
        void answerHestia(config.hestia, conversationId, device.userHandle, text, attachments.length > 0);
        return message;
      }

      await setupConfig.onInbound(conversationId, null, {
        id,
        kind: 'chat',
        timestamp: message.createdAt,
        isMention: true,
        isGroup: false,
        content: {
          text: agentText ?? text,
          sender: senderName,
          senderId: `app:${device.userHandle}`,
          senderName,
          ...(attachments.length
            ? {
                attachments: attachments.map((a) => ({
                  type: a.mimeType.startsWith('image/') ? 'image' : 'file',
                  name: a.name,
                  mimeType: a.mimeType,
                  size: a.data.length,
                  data: a.data.toString('base64'),
                })),
              }
            : {}),
        },
      });
      return message;
    },

    async itemAction(device, message, item, action, arg) {
      if (!setupConfig) throw new Error('app channel not set up');
      const snooze = action === 'snooze' ? (arg && /^(\d{1,2}[dw]|\d{4}-\d{2}-\d{2})$/.test(arg) ? arg : '1d') : null;
      const outcome: Record<ItemAction, [NonNullable<ActionItem['state']>, string]> = {
        done: ['done', 'Done'],
        snooze: ['snoozed', `Snoozed ${snooze ?? ''}`.trim()],
        next: ['sent', 'Asked bono to do the next step'],
        drop: ['dropped', 'Dropped'],
        stop: ['stopped', "Won't suggest again"],
        add: ['sent', 'Asked bono to add it'],
        dismiss: ['dismissed', 'Dismissed'],
        undo: ['undone', 'Undo requested'],
      };
      const state = outcome[action][0];
      let label = outcome[action][1];
      // A watch-guide suggestion (`watch:<line id>`) is decided here, by the person's tap: an agent can suggest a
      // line but never accept one.
      const watchId = item.id.startsWith('watch:') ? item.id.slice('watch:'.length) : null;
      if (watchId && (action === 'add' || action === 'dismiss')) {
        const line = store.getWatchLine(watchId);
        if (!line || line.userHandle !== device.userHandle) throw new Error('not your watch guide');
        if (line.state === 'suggested') store.setWatchLineState(line.id, action === 'add' ? 'active' : 'declined');
        label = action === 'add' ? 'Added to your watch guide' : 'Not this';
      }
      // A hotel booking the mail review added (`hotel:<key>`): Undo is applied on the host, by the person's tap.
      const hotelKey = item.id.startsWith('hotel:') ? item.id.slice('hotel:'.length) : null;
      if (hotelKey && action === 'undo') {
        queueHotelUndo(hotelKey, device.userHandle);
        label = 'Removing from the calendar and Reminders';
      }
      let updated = store.setItemState(message.id, item.id, state, label)!;
      // A suggestion leaves Home once every item on it has been acted on.
      if (updated.category === 'suggestion' && updated.items?.every((i) => i.state)) {
        updated = store.setArchived(updated.id, true)!;
      }
      closeSubjectIfRejected(store, updated);
      hub.publishMessage(updated);
      // The person sees a short line; the agent gets the exact item id and verb.
      const shown = `${label} · ${item.title}`.slice(0, 200);
      const agentText = `[item] ${action}${snooze ? ` ${snooze}` : ''} ${item.id} (${item.title})`;
      await this.sendInbound(device, message.conversationId, shown, [], null, agentText);
      return updated;
    },

    async answerCard(device, message, value) {
      if (!setupConfig) throw new Error('app channel not set up');
      const card = message.card!;
      const option = card.options.find((o) => o.value === value)!;
      const senderName = (await getUser(`app:${device.userHandle}`))?.display_name ?? device.userHandle;
      setupConfig.onAction(card.questionId, value, `app:${device.userHandle}`, {
        messageId: message.id,
        platformId: message.conversationId,
        threadId: null,
      });
      // Show the answer right away, like the chat-sdk bridge does; a terminal
      // edit from the host (approvals) replaces the resolution text later.
      const updated = store.updateMessage(message.id, {
        card: {
          ...card,
          resolution: `${option.selectedLabel} by ${senderName}`,
          answeredBy: `app:${device.userHandle}`,
          answeredAt: new Date().toISOString(),
          status: isDecline(option) ? 'declined' : 'working',
        },
      })!;
      hub.publishMessage(updated);
      return updated;
    },

    async cardAction(device, message, action: RichAction) {
      if (!setupConfig) throw new Error('app channel not set up');
      const rich = message.rich!;
      const taken = [
        ...(rich.taken ?? []),
        { actionId: action.id, label: action.label, at: new Date().toISOString(), by: `app:${device.userHandle}` },
      ];
      const updated = store.replaceRich(message.id, { ...rich, taken })!;
      hub.publishMessage(updated);
      // The person sees the button's label; the agent gets the card, the button id and what the button asks for.
      const shown = `${action.label} · ${rich.title}`.slice(0, 200);
      const agentText = `[card] ${action.id} on ${rich.id ?? message.id} (${rich.title}): ${action.message ?? action.label}`;
      await this.sendInbound(device, message.conversationId, shown, [], null, agentText);
      return updated;
    },
  };

  const adapter: ChannelAdapter = {
    name: APP_CHANNEL,
    channelType: APP_CHANNEL,
    supportsThreads: false,
    defaults: APP_DEFAULTS,

    async setup(cfg: ChannelSetup): Promise<void> {
      setupConfig = cfg;
      store.pruneCodes();
      server = createAppHttpServer(deps, hub);
      await new Promise<void>((resolve, reject) => {
        server!.once('error', reject);
        server!.listen(config.port, config.host, () => {
          server!.off('error', reject);
          resolve();
        });
      });
      if (!push && config.push) {
        try {
          push = new ApnsClient(config.push);
          // eslint-disable-next-line no-catch-all/no-catch-all -- a bad key turns push off; the channel still runs
        } catch (err) {
          log.error('App channel: APNs key could not be loaded, push is off', { err });
        }
      }
      log.info('App channel listening', { host: config.host, port: config.port, push: push !== null });
    },

    async teardown(): Promise<void> {
      hub.closeAll();
      for (const timer of privateTimers) clearTimeout(timer);
      privateTimers.clear();
      if (!pushSender) {
        push?.close();
        push = null;
      }
      if (server) {
        const s = server;
        server = null;
        await new Promise<void>((resolve) => s.close(() => resolve()));
        s.closeAllConnections?.();
      }
      setupConfig = null;
    },

    isConnected(): boolean {
      return server?.listening ?? false;
    },

    async deliver(platformId, _threadId, message: OutboundMessage): Promise<string | undefined> {
      const parsed = parseConversationId(platformId);
      if (!parsed) {
        log.warn('App channel: refusing delivery to a malformed conversation id');
        return undefined;
      }
      const content = (message.content ?? {}) as Record<string, unknown>;

      if (content.operation === 'edit' && typeof content.messageId === 'string') {
        const existing = store.getMessage(content.messageId);
        if (!existing || existing.conversationId !== platformId) return undefined;
        const terminal = content.terminalCard as { resolution?: unknown } | undefined;
        let updated: AppMessage | null;
        if (existing.card && terminal && typeof terminal.resolution === 'string') {
          const declined = /\b(den(y|ied)|declin|reject|expired|cancel)/i.test(terminal.resolution);
          updated = store.updateMessage(existing.id, {
            card: {
              ...existing.card,
              resolution: terminal.resolution,
              status: declined ? 'declined' : (existing.card.status ?? 'working'),
              answeredAt: existing.card.answeredAt ?? new Date().toISOString(),
            },
          });
        } else {
          updated = store.updateMessage(existing.id, { text: outboundText(content) });
        }
        if (updated) hub.publishMessage(updated);
        return undefined;
      }

      if (content.operation === 'reaction') return undefined; // no reactions in the app yet

      const id = newId('out');
      let card: CardData | null = null;
      const tagged = extractCategory(outboundText(content));
      const carded = extractRichCard(tagged.text);
      const rich: RichCard | null = carded.rich ?? (content.rich ? validateRichCard(content.rich) : null);
      const listed = extractItems(carded.text);
      // Apps that draw cards ignore the text; everything else (older builds, watch, history) gets a full copy.
      let text = rich ? [listed.text, richToMarkdown(rich)].filter(Boolean).join('\n\n') : listed.text;
      const items = listed.items ?? (Array.isArray(content.items) ? validateItems(content.items) : null);
      if (content.type === 'ask_question') {
        if (
          typeof content.questionId !== 'string' ||
          typeof content.title !== 'string' ||
          !Array.isArray(content.options)
        ) {
          throw new Error('ask_question card is missing questionId, title or options');
        }
        card = {
          questionId: content.questionId,
          title: content.title,
          question: typeof content.question === 'string' ? content.question : '',
          options: normalizeOptions(content.options as RawOption[]),
        };
        text = card.question;
      }

      const files: FileRef[] = (message.files ?? []).map((f) =>
        store.saveFile(id, parsed.handle, f.filename, guessMime(f.filename), f.data),
      );
      if (!text && !card && !rich && files.length === 0) return undefined;

      const category =
        tagged.category ??
        (isCategory(content.category) ? content.category : content.failureNotice === true ? 'failed' : null);
      const senderName = typeof content.sender === 'string' ? content.sender : null;

      // A subject the person closed in this conversation stays closed for 90 days, whatever the stream
      // (app/streams.ts). Same exemptions as streams: cards never wait, briefs carry the digest.
      const mute =
        tagged.subject && !card && category !== 'brief' ? store.subjectMute(platformId, tagged.subject) : null;
      if (mute) {
        const heldId = newId('held');
        store.insertHeld({
          id: heldId,
          conversationId: platformId,
          userHandle: parsed.handle,
          stream: tagged.stream ?? '-',
          reason: 'muted',
          category,
          senderName,
          text: text || rich?.title || '',
          items,
          subject: tagged.subject,
        });
        log.info('App channel: message about a closed subject held', { subject: tagged.subject });
        return heldId;
      }

      // Proactive streams: practice mode, cooldown and step-down (app/streams.ts). Cards never wait, and briefs
      // (which carry the "would have sent" digest) are only scored, never held.
      if (tagged.stream && !card && category !== 'brief') {
        const streams = readStreams();
        const entry = streams[tagged.stream];
        const decision = decideStream(entry, store.streamOutcomes(tagged.stream, outcomeWindowStart(entry)));
        if (!decision.send) {
          const heldId = newId('held');
          store.insertHeld({
            id: heldId,
            conversationId: platformId,
            userHandle: parsed.handle,
            stream: tagged.stream,
            reason: decision.reason,
            category,
            senderName,
            text: text || rich?.title || '',
            items,
            subject: tagged.subject ?? null,
          });
          log.info('App channel: proactive message held', { stream: tagged.stream, reason: decision.reason });
          if (decision.reason === 'stepped-down') {
            writeStreamMode(tagged.stream, 'practice', { by: 'host', reason: decision.detail });
            const notice = store.insertMessage({
              id: newId('out'),
              conversationId: platformId,
              userHandle: parsed.handle,
              direction: 'out',
              kind: 'text',
              text:
                `Moved "${tagged.stream}" back to practice: ${decision.detail} in the last weeks. ` +
                'Its messages will show in the evening digest as "would have sent" until you put it live again.',
              card: null,
              files: [],
              senderName,
              failure: false,
              category: 'notice',
            });
            hub.publishMessage(notice);
          }
          return heldId;
        }
      }

      // A card with an id replaces the earlier one in this conversation (7 days) where it sits. It pushes again only
      // when its title changed (a new state, not a refresh).
      if (rich?.id && !card) {
        const prior = store.findRichCard(platformId, rich.id, new Date(Date.now() - 7 * 86_400_000).toISOString());
        if (prior) {
          const updated = store.replaceRich(prior.id, rich, { text, items })!;
          hub.publishMessage(updated);
          if (prior.rich?.title !== rich.title) notify(updated).catch((err) => log.warn('App push threw', { err }));
          return prior.id;
        }
      }

      const stored = store.insertMessage({
        id,
        rich,
        stream: tagged.stream ?? null,
        subject: tagged.subject ?? null,
        conversationId: platformId,
        userHandle: parsed.handle,
        direction: 'out',
        kind: card ? 'card' : 'text',
        text,
        card,
        files,
        senderName,
        failure: content.failureNotice === true,
        items,
        category,
      });
      hub.publishMessage(stored);
      const linked = store.linkCardResult(platformId, stored);
      if (linked) hub.publishMessage(linked);
      hub.publishTyping(parsed.handle, platformId, null);
      notify(stored).catch((err) => log.warn('App push threw', { err }));
      return id;
    },

    async setTyping(platformId, _threadId, status): Promise<void> {
      const owner = conversationOwner(platformId);
      if (owner) hub.publishTyping(owner, platformId, status ?? 'typing');
    },

    /** Home conversation id for a user handle — approvals and cold DMs land there. */
    async openDM(userHandle: string): Promise<string> {
      return `app:${userHandle}`;
    },
  };

  setAppDeliver((conversationId, threadId, message) =>
    adapter.deliver(conversationId, threadId, message as OutboundMessage),
  );
  return adapter;
}

/**
 * Agents may start a message with a hidden first line `<!-- kind: suggestion -->` (brief,
 * suggestion, done, failed, notice). It is stripped and stored as the message category.
 */
export function extractCategory(text: string): {
  text: string;
  category: MessageCategory | null;
  stream?: string;
  subject?: string;
} {
  const m = /^\s*<!--\s*(kind\s*:[^>]*?)\s*-->[ \t]*\r?\n?/i.exec(text);
  if (!m) return { text, category: null };
  const fields = parseHeaderFields(m[1]);
  const kind = (fields.kind ?? '').toLowerCase();
  const stream = (fields.stream ?? '').toLowerCase();
  const subject = fields.subject ?? '';
  return {
    text: text.slice(m[0].length),
    category: isCategory(kind) ? kind : null,
    ...(STREAM_RE.test(stream) ? { stream } : {}),
    ...(SUBJECT_RE.test(subject) ? { subject } : {}),
  };
}

function isCategory(v: unknown): v is MessageCategory {
  return typeof v === 'string' && (MESSAGE_CATEGORIES as readonly string[]).includes(v);
}

const ITEM_ID = /^[A-Za-z0-9:_.\-]{1,120}$/;

/**
 * Queue an Undo for a hotel booking the local mail review added (scripts/mail-hotels.ts) and run the review's
 * undo-only pass now, so the events and reminder go within a minute rather than at the next 15-minute run.
 */
export function queueHotelUndo(key: string, userHandle: string, root = process.cwd()): void {
  if (!/^[a-z0-9-]{1,100}$/.test(key)) return;
  const dir = path.join(root, 'data', 'mail-review');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.appendFileSync(path.join(dir, 'hotel-undo.jsonl'), JSON.stringify({ key, user: userHandle }) + '\n', {
    mode: 0o600,
  });
  const runner = path.join(root, 'homelab', 'run-mail-review-local.sh');
  if (!fs.existsSync(runner)) return;
  const child = spawn(runner, ['--undo-only'], { cwd: root, detached: true, stdio: 'ignore' });
  child.on('error', (err) => log.warn('hotel undo run failed to start', { err: String(err) }));
  child.unref();
}

/** Validate an agent-supplied item list: at most 12 items, known actions, bounded text. */
export function validateItems(raw: unknown): ActionItem[] | null {
  if (!Array.isArray(raw)) return null;
  const clip = (v: unknown, n: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : undefined);
  const out: ActionItem[] = [];
  for (const r of raw.slice(0, 12)) {
    if (!r || typeof r !== 'object') continue;
    const o = r as Record<string, unknown>;
    const id = typeof o.id === 'string' ? o.id.trim() : '';
    const title = clip(o.title, 160);
    if (!ITEM_ID.test(id) || !title || out.some((x) => x.id === id)) continue;
    const actions = (Array.isArray(o.actions) ? o.actions : []).filter((a): a is ItemAction =>
      (ITEM_ACTIONS as readonly string[]).includes(a as string),
    );
    if (actions.length === 0) continue;
    const item: ActionItem = { id, title, actions: [...new Set(actions)] };
    const detail = clip(o.detail, 160);
    const next = clip(o.next, 200);
    if (detail) item.detail = detail;
    if (next) item.next = next;
    out.push(item);
  }
  return out.length ? out : null;
}

/** Agents attach items as a fenced ```bono-actions JSON block; it is removed from the text. */
export function extractItems(text: string): { text: string; items: ActionItem[] | null } {
  const m = /\n?```bono-actions[ \t]*\n([\s\S]*?)\n```[ \t]*/.exec(text);
  if (!m) return { text, items: null };
  let items: ActionItem[] | null = null;
  try {
    items = validateItems(JSON.parse(m[1]));
  } catch {
    items = null;
  }
  return {
    text: (text.slice(0, m.index) + text.slice(m.index + m[0].length)).replace(/\n{3,}/g, '\n\n').trim(),
    items,
  };
}

/** "No", "Not now", "Later", "Deny", "Skip"... */
export function isDecline(option: { label: string; value: string }): boolean {
  const re = /^(no\b|not now|later|deny|decline|reject|cancel|dismiss|skip|ignore|stop)/i;
  return re.test(option.value.trim()) || re.test(option.label.trim());
}

registerChannelAdapter(APP_CHANNEL, {
  factory: () => {
    const config = readAppChannelConfig();
    if (!config) return null;
    return createAppAdapter(config);
  },
  defaults: APP_DEFAULTS,
});
