/**
 * `ncl app …` — operator commands for the app channel. Host-only except `feedback` and the streams commands:
 * an agent can never pair devices, wire conversations or change avatars.
 *
 *   ncl app pair --user <handle> [--name <display name>]
 *   ncl app connect --user <handle> --agent <folder> [--home]
 *   ncl app devices [--user <handle>]
 *   ncl app revoke --id <device id>
 *   ncl app avatar --agent <folder> [--file <image>] [--color <#rrggbb>]
 *   ncl app notify --user <handle> --text <text> [--sender <name>] [--agent <folder>]
 *   ncl app feedback [--days 7] [--user <handle>]   (agents: own conversations only)
 *   ncl app streams | streams live --stream <s> | streams practice --stream <s> | practice [--days 1] [--all]
 *       (proactive streams, see streams.ts; `live` is approval-gated for agents)
 *   ncl app subjects | subjects close --subject <s> | subjects reopen --subject <s>   (reopen: approval for agents)
 *   ncl app items [--days 14] | items close --message <id> --item <id> --why <text>
 *   ncl app watch | watch suggest --user <h> --text <t> | watch add (host) | watch remove --id <id>
 */
import { randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';

import { getAgentGroup, getAgentGroupByFolder } from '../../db/agent-groups.js';
import {
  createMessagingGroup,
  createMessagingGroupAgent,
  getMessagingGroupAgentByPair,
  getMessagingGroupByPlatform,
  getMessagingGroupAgents,
  getMessagingGroupsByAgentGroup,
} from '../../db/messaging-groups.js';
import { register } from '../../cli/registry.js';
import { readEnvFile } from '../../env.js';
import { projectDestinationsToSessions } from '../../cli/resources/destinations.js';
import { addMember } from '../../modules/permissions/db/agent-group-members.js';
import { upsertUser } from '../../modules/permissions/db/users.js';
import { resolveWiringDefaults } from '../channel-defaults.js';
import { agentConversationId, FOLDER_RE, homeConversationId, parseConversationId, parseHandle } from './ids.js';
import { getChannelAdapter } from '../channel-registry.js';
import { TIMEZONE } from '../../config.js';
import { appDeliver, getAppStore, publishAppMessage } from './instance.js';
import { validateRichCard } from './rich.js';
import type { WatchLine } from './store.js';
import { formatFeedback, summarizeFeedback } from './feedback.js';
import {
  outcomeWindowStart,
  readStreams,
  STEP_DOWN_WINDOW_DAYS,
  STREAM_RE,
  SUBJECT_MUTE_DAYS,
  SUBJECT_RE,
  writeStreamMode,
  type StreamMode,
} from './streams.js';

const CHANNEL = 'app';

function str(raw: Record<string, unknown>, key: string, required = true): string | undefined {
  const v = raw[key];
  if (v === undefined || v === null || v === true) {
    if (required) throw new Error(`--${key} is required`);
    return undefined;
  }
  return String(v);
}

function handleArg(raw: Record<string, unknown>): string {
  const h = parseHandle(str(raw, 'user')!);
  if (!h) throw new Error('--user must be a handle like "alex" (lowercase letters, digits, dashes; max 32)');
  return h;
}

function publicUrl(): string | null {
  const v = process.env.APP_CHANNEL_PUBLIC_URL || readEnvFile(['APP_CHANNEL_PUBLIC_URL']).APP_CHANNEL_PUBLIC_URL;
  return v ? v.replace(/\/+$/, '') : null;
}

register({
  name: 'app-pair',
  description:
    'Create a one-time pairing code (10 minutes) for a person\'s phone or tablet. Creates the user app:<handle> if needed. Usage: ncl app pair --user <handle> [--name "Display Name"]',
  access: 'open',
  hostOnly: true,
  resource: 'app',
  parseArgs: (raw) => ({ handle: handleArg(raw), name: str(raw, 'name', false) ?? null }),
  handler: async ({ handle, name }: { handle: string; name: string | null }) => {
    await upsertUser({ id: `app:${handle}`, kind: CHANNEL, display_name: name, created_at: new Date().toISOString() });
    const { code, expiresAt } = getAppStore().createPairCode(handle, name);
    const server = publicUrl();
    const link = server ? `bono://pair?server=${encodeURIComponent(server)}&code=${code}` : null;
    return { user: `app:${handle}`, code, expiresAt, server, link };
  },
  formatHuman: (d: { user: string; code: string; expiresAt: string; server: string | null; link: string | null }) =>
    [
      `Pairing code for ${d.user}: ${d.code}`,
      `Expires: ${d.expiresAt}`,
      d.server ? `Server: ${d.server}` : 'Server: (set APP_CHANNEL_PUBLIC_URL to include it)',
      d.link ? `Link (render as QR, e.g. qrencode -t ansiutf8 '<link>'): ${d.link}` : '',
    ]
      .filter(Boolean)
      .join('\n'),
});

register({
  name: 'app-connect',
  description:
    "Create and wire an app conversation: --home makes the person's Home chat (approvals land there) answered by --agent; otherwise a direct chat with that agent. Also adds the person as a member of the agent group. Usage: ncl app connect --user <handle> --agent <folder> [--home]",
  access: 'open',
  hostOnly: true,
  resource: 'app',
  parseArgs: (raw) => {
    const folder = str(raw, 'agent')!;
    if (!FOLDER_RE.test(folder)) throw new Error('--agent must be an agent group folder');
    return { handle: handleArg(raw), folder, home: raw.home === true || raw.home === 'true' };
  },
  handler: async ({ handle, folder, home }: { handle: string; folder: string; home: boolean }) => {
    const ag = await getAgentGroupByFolder(folder);
    if (!ag) throw new Error(`agent group not found: ${folder}`);
    const now = new Date().toISOString();
    const userId = `app:${handle}`;
    await upsertUser({ id: userId, kind: CHANNEL, display_name: null, created_at: now });

    const platformId = home ? homeConversationId(handle) : agentConversationId(handle, folder);
    let mg = await getMessagingGroupByPlatform(CHANNEL, platformId);
    if (!mg) {
      mg = {
        id: `mg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        channel_type: CHANNEL,
        platform_id: platformId,
        instance: CHANNEL,
        // Becomes the agent's destination name (app-<handle>-home), which tells it the message came from the app.
        name: home ? `app ${handle} home` : `app ${handle} ${ag.name}`,
        is_group: 0,
        unknown_sender_policy: 'strict',
        created_at: now,
      };
      await createMessagingGroup(mg);
    }

    let wired = false;
    if (!(await getMessagingGroupAgentByPair(mg.id, ag.id))) {
      const defaults = resolveWiringDefaults(CHANNEL, false, ag.name, CHANNEL);
      await createMessagingGroupAgent({
        id: randomUUID(),
        messaging_group_id: mg.id,
        agent_group_id: ag.id,
        engage_mode: defaults.engage_mode,
        engage_pattern: defaults.engage_pattern,
        sender_scope: 'known',
        ignored_message_policy: 'drop',
        session_mode: defaults.session_mode,
        priority: 0,
        created_at: now,
      });
      await projectDestinationsToSessions(ag.id);
      wired = true;
    }
    await addMember({ user_id: userId, agent_group_id: ag.id, added_by: null, added_at: now });
    return { conversation: platformId, messagingGroupId: mg.id, agent: folder, wired };
  },
});

register({
  name: 'app-share',
  description:
    'Create and wire a shared app chat several people see (e.g. the Family chat), answered by --agent. Every member is added to the agent group. The app channel shows it only to the users listed in APP_SHARED_CONVERSATIONS (e.g. "app:family=alex,bob"), so set that too and restart. Usage: ncl app share --name <name> --agent <folder> --users <handle,handle>',
  access: 'open',
  hostOnly: true,
  resource: 'app',
  parseArgs: (raw) => {
    const name = parseHandle(str(raw, 'name')!);
    if (!name) throw new Error('--name must be lowercase letters, digits and dashes');
    const folder = str(raw, 'agent')!;
    if (!FOLDER_RE.test(folder)) throw new Error('--agent must be an agent group folder');
    const handles = [
      ...new Set(
        str(raw, 'users')!
          .split(',')
          .map((h) => parseHandle(h.trim())),
      ),
    ];
    if (handles.some((h) => !h) || handles.length < 2)
      throw new Error('--users needs at least two handles, comma-separated');
    if (handles.includes(name)) throw new Error('--name must not be one of the users');
    return { name, folder, handles: handles as string[] };
  },
  handler: async ({ name, folder, handles }: { name: string; folder: string; handles: string[] }) => {
    const ag = await getAgentGroupByFolder(folder);
    if (!ag) throw new Error(`agent group not found: ${folder}`);
    const now = new Date().toISOString();
    const platformId = `app:${name}`;
    let mg = await getMessagingGroupByPlatform(CHANNEL, platformId);
    if (!mg) {
      mg = {
        id: `mg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        channel_type: CHANNEL,
        platform_id: platformId,
        instance: CHANNEL,
        // Becomes the agent's destination name (app-<name>-shared).
        name: `app ${name} shared`,
        is_group: 1,
        unknown_sender_policy: 'strict',
        created_at: now,
      };
      await createMessagingGroup(mg);
    }
    let wired = false;
    if (!(await getMessagingGroupAgentByPair(mg.id, ag.id))) {
      const defaults = resolveWiringDefaults(CHANNEL, false, ag.name, CHANNEL);
      await createMessagingGroupAgent({
        id: randomUUID(),
        messaging_group_id: mg.id,
        agent_group_id: ag.id,
        engage_mode: defaults.engage_mode,
        engage_pattern: defaults.engage_pattern,
        sender_scope: 'known',
        ignored_message_policy: 'drop',
        session_mode: defaults.session_mode,
        priority: 0,
        created_at: now,
      });
      await projectDestinationsToSessions(ag.id);
      wired = true;
    }
    for (const handle of handles) {
      const userId = `app:${handle}`;
      await upsertUser({ id: userId, kind: CHANNEL, display_name: null, created_at: now });
      await addMember({ user_id: userId, agent_group_id: ag.id, added_by: null, added_at: now });
    }
    return {
      conversation: platformId,
      messagingGroupId: mg.id,
      agent: folder,
      users: handles,
      wired,
      env: `APP_SHARED_CONVERSATIONS=${platformId}=${handles.join(',')}`,
    };
  },
});

register({
  name: 'app-devices',
  description: 'List paired app devices. Usage: ncl app devices [--user <handle>]',
  access: 'open',
  hostOnly: true,
  resource: 'app',
  parseArgs: (raw) => {
    const u = str(raw, 'user', false);
    const handle = u ? parseHandle(u) : null;
    if (u && !handle) throw new Error('invalid --user');
    return { handle };
  },
  handler: async ({ handle }: { handle: string | null }) =>
    getAppStore()
      .listDevices(handle ?? undefined)
      .map((d) => ({
        id: d.id,
        user: `app:${d.userHandle}`,
        name: d.name,
        created_at: d.createdAt,
        last_seen_at: d.lastSeenAt,
        revoked_at: d.revokedAt,
        push: d.apnsToken !== null,
      })),
});

register({
  name: 'app-revoke',
  description: 'Revoke a paired device; its token stops working immediately. Usage: ncl app revoke --id <device id>',
  access: 'open',
  hostOnly: true,
  resource: 'app',
  parseArgs: (raw) => ({ id: str(raw, 'id')! }),
  handler: async ({ id }: { id: string }) => {
    if (!getAppStore().revokeDevice(id)) throw new Error(`no active device ${id}`);
    return { revoked: id };
  },
});

register({
  name: 'app-avatar',
  description:
    "Set an agent's avatar image (PNG/JPEG/WebP/SVG, square works best) and/or accent colour shown in the app. Usage: ncl app avatar --agent <folder> [--file <path>] [--color #rrggbb]",
  access: 'open',
  hostOnly: true,
  resource: 'app',
  parseArgs: (raw) => {
    const folder = str(raw, 'agent')!;
    if (!FOLDER_RE.test(folder)) throw new Error('--agent must be an agent group folder');
    const file = str(raw, 'file', false);
    const color = str(raw, 'color', false);
    if (color && !/^#[0-9a-fA-F]{6}$/.test(color)) throw new Error('--color must look like #3b82f6');
    if (!file && !color) throw new Error('give --file and/or --color');
    return { folder, file, color };
  },
  handler: async ({ folder, file, color }: { folder: string; file?: string; color?: string }) => {
    if (!(await getAgentGroupByFolder(folder))) throw new Error(`agent group not found: ${folder}`);
    const store = getAppStore();
    let avatarFile: string | undefined;
    if (file) {
      const ext = path.extname(file).toLowerCase();
      if (!['.png', '.jpg', '.jpeg', '.webp', '.svg'].includes(ext))
        throw new Error('avatar must be .png, .jpg, .webp or .svg');
      const data = fs.readFileSync(file);
      if (data.length > 5 * 1024 * 1024) throw new Error('avatar larger than 5 MB');
      avatarFile = `${folder}-${Date.now()}${ext}`;
      fs.writeFileSync(path.join(store.avatarsDir, avatarFile), data, { mode: 0o600 });
      const previous = store.getAgentMeta(folder)?.avatarFile;
      if (previous) fs.rmSync(path.join(store.avatarsDir, path.basename(previous)), { force: true });
    }
    return store.setAgentMeta(folder, { avatarFile, color });
  },
});

register({
  name: 'app-notify',
  description:
    "Post a one-line notice from a host job into a person's Home chat in the app (with push), or with --agent into their existing chat with that agent. Agents never see it. Usage: ncl app notify --user <handle> --text <text> | --card <json> [--sender <name>] [--agent <folder>] [--category notice|suggestion|brief|done|failed] [--items '<json action items>'] [--card '<json rich card>'] (--text is optional with --card; a card with an id replaces the earlier one in that chat)",
  access: 'open',
  hostOnly: true,
  resource: 'app',
  parseArgs: (raw) => {
    const text = (str(raw, 'text', false) ?? '').trim();
    if (text.length > 2000) throw new Error('--text must be at most 2000 characters');
    const sender = str(raw, 'sender', false)?.trim().slice(0, 60) || null;
    const category = str(raw, 'category', false) ?? 'notice';
    if (!['notice', 'suggestion', 'brief', 'done', 'failed'].includes(category))
      throw new Error('--category must be notice, suggestion, brief, done or failed');
    const itemsRaw = str(raw, 'items', false);
    let items: unknown = undefined;
    if (itemsRaw) {
      try {
        items = JSON.parse(itemsRaw);
      } catch {
        throw new Error('--items must be a JSON array');
      }
    }
    const agent = str(raw, 'agent', false) ?? null;
    if (agent !== null && !FOLDER_RE.test(agent)) throw new Error('--agent must be an agent group folder');
    const cardRaw = str(raw, 'card', false);
    let card: unknown = undefined;
    if (cardRaw) {
      try {
        card = validateRichCard(JSON.parse(cardRaw));
      } catch {
        throw new Error('--card must be JSON');
      }
      if (!card) throw new Error('--card needs at least a title');
    }
    if (!text && !card) throw new Error('--text or --card is required');
    return { handle: handleArg(raw), text, sender, category, items, agent, card };
  },
  handler: async ({
    handle,
    text,
    sender,
    category,
    items,
    agent,
    card,
  }: {
    handle: string;
    text: string;
    sender: string | null;
    category: string;
    items?: unknown;
    agent?: string | null;
    card?: unknown;
  }) => {
    const adapter = getChannelAdapter(CHANNEL);
    if (!adapter) throw new Error('the app channel is not running');
    const conversation = agent ? agentConversationId(handle, agent) : homeConversationId(handle);
    // Only into a chat that already exists: a notice must not create a conversation the person never set up.
    if (agent && !(await getMessagingGroupByPlatform(CHANNEL, conversation)))
      throw new Error(`no app chat with ${agent} for ${handle}; run ncl app connect first`);
    const id = await adapter.deliver(conversation, null, {
      kind: 'chat',
      content: {
        text,
        category,
        ...(sender ? { sender } : {}),
        ...(items ? { items } : {}),
        ...(card ? { rich: card } : {}),
      },
    });
    if (!id) throw new Error('nothing was delivered');
    return { conversation, id };
  },
});

register({
  name: 'app-feedback',
  description:
    'How useful the app suggestions, briefs and digests were: Useful / Not useful taps and what happened to item buttons, with the hit rate and the misses. An agent sees only its own conversations. Use it in the weekly review to tune what you raise. Usage: ncl app feedback [--days 7] [--user <handle>]',
  access: 'open',
  resource: 'feedback',
  parseArgs: (raw) => {
    const days = Number(str(raw, 'days', false) ?? 7);
    if (!Number.isInteger(days) || days < 1 || days > 90) throw new Error('--days must be 1..90');
    const user = str(raw, 'user', false);
    return { days, handle: user ? handleArg(raw) : null };
  },
  handler: async ({ days, handle }: { days: number; handle: string | null }, ctx) => {
    const since = new Date(Date.now() - days * 86_400_000).toISOString();
    let scope: string[] | undefined;
    if (ctx.caller === 'agent') {
      const groups = await getMessagingGroupsByAgentGroup(ctx.agentGroupId);
      scope = groups.filter((g) => g.channel_type === CHANNEL).map((g) => g.platform_id);
    }
    const rows = getAppStore()
      .feedbackSince(since, scope)
      .filter((r) => !handle || r.userHandle === handle);
    // Agent replies carry no sender name; name them after the agent wired to the conversation.
    const names = new Map<string, string | null>();
    for (const r of rows) {
      if (r.sender) continue;
      if (!names.has(r.conversationId)) {
        const mg = await getMessagingGroupByPlatform(CHANNEL, r.conversationId);
        const wired = mg ? await getMessagingGroupAgents(mg.id) : [];
        const agent = wired[0] ? await getAgentGroup(wired[0].agent_group_id) : undefined;
        names.set(r.conversationId, agent?.name ?? null);
      }
      r.sender = names.get(r.conversationId) ?? null;
    }
    return summarizeFeedback(rows, since);
  },
  formatHuman: formatFeedback,
});

// ── Proactive streams (streams.ts): practice mode, cooldown, automatic step-down ──

interface StreamRow {
  stream: string;
  mode: StreamMode | 'new';
  since: string | null;
  reason: string | null;
  sent21d: number;
  held21d: number;
  hits: number;
  misses: number;
  hitRate: number | null;
}

register({
  name: 'app-streams',
  description:
    "Proactive streams (the `stream:` in a message's hidden kind line): mode (live / practice / new), recent sent and held counts, and the hit rate that decides a step-down (15+ outcomes under 50% → practice). Usage: ncl app streams",
  access: 'open',
  resource: 'streams',
  parseArgs: () => ({}),
  handler: async (): Promise<StreamRow[]> => {
    const store = getAppStore();
    const state = readStreams();
    const since = new Date(Date.now() - STEP_DOWN_WINDOW_DAYS * 86_400_000).toISOString();
    const activity = new Map(store.streamActivity(since).map((a) => [a.stream, a]));
    const names = new Set([...Object.keys(state), ...activity.keys()]);
    return [...names].sort().map((stream) => {
      const entry = state[stream];
      const o = store.streamOutcomes(stream, outcomeWindowStart(entry));
      const rated = o.hits + o.misses;
      return {
        stream,
        mode: entry?.mode ?? 'new',
        since: entry?.since ?? null,
        reason: entry?.reason ?? null,
        sent21d: activity.get(stream)?.sent ?? 0,
        held21d: activity.get(stream)?.held ?? 0,
        hits: o.hits,
        misses: o.misses,
        hitRate: rated ? o.hits / rated : null,
      };
    });
  },
  formatHuman: (rows: StreamRow[]) =>
    rows.length
      ? rows
          .map(
            (r) =>
              `${r.stream}: ${r.mode}${r.since ? ` since ${r.since.slice(0, 10)}` : ''}${r.reason ? ` (${r.reason})` : ''} · 21 d: ${r.sent21d} sent, ${r.held21d} held · ${r.hits} hits / ${r.misses} misses${r.hitRate === null ? '' : ` (${Math.round(r.hitRate * 100)}%)`}`,
          )
          .join('\n')
      : 'No proactive streams yet.',
});

function streamArg(raw: Record<string, unknown>): string {
  const s = String(raw.stream ?? '').toLowerCase();
  if (!STREAM_RE.test(s)) throw new Error('--stream must be a name like "bono.stale-tasks" (a-z, 0-9, dots, dashes)');
  return s;
}

register({
  name: 'app-streams-live',
  description:
    'Put a proactive stream live: its messages are sent instead of kept for the digest. Widens reach, so agents need the owner to approve. Usage: ncl app streams live --stream <name> [--reason <text>]',
  access: 'approval',
  resource: 'streams',
  parseArgs: (raw) => ({ stream: streamArg(raw), reason: str(raw, 'reason', false) }),
  preApproval: async (raw) => {
    const s = streamArg(raw);
    return `Proactive stream "${s}": ${readStreams()[s]?.mode ?? 'new (practice)'} → live. Its messages will be sent to the app instead of shown in the evening digest.`;
  },
  handler: async ({ stream, reason }: { stream: string; reason?: string }, ctx) =>
    writeStreamMode(stream, 'live', { by: ctx.caller === 'agent' ? `agent ${ctx.agentGroupId}` : 'host', reason }),
});

register({
  name: 'app-streams-practice',
  description:
    'Put a proactive stream back in practice: its messages are kept as "would have sent" for the evening digest (ncl app practice). Narrows reach; any agent may do it when a person asks. Usage: ncl app streams practice --stream <name> [--reason <text>]',
  access: 'open',
  resource: 'streams',
  parseArgs: (raw) => ({ stream: streamArg(raw), reason: str(raw, 'reason', false) }),
  handler: async ({ stream, reason }: { stream: string; reason?: string }, ctx) =>
    writeStreamMode(stream, 'practice', {
      by: ctx.caller === 'agent' ? `agent ${ctx.agentGroupId}` : 'host',
      reason,
    }),
});

register({
  name: 'app-practice',
  description:
    'Proactive messages that were kept instead of sent (stream in practice, new, cooling down after Not useful, or stepped down), for the evening digest\'s "Would have sent" section. Messages about a closed subject are left out unless --all. An agent sees only its own conversations. Usage: ncl app practice [--days 1] [--all]',
  access: 'open',
  resource: 'streams',
  parseArgs: (raw) => {
    const days = Number(str(raw, 'days', false) ?? 1);
    if (!Number.isInteger(days) || days < 1 || days > 30) throw new Error('--days must be 1..30');
    return { days, all: raw.all === true || raw.all === 'true' };
  },
  handler: async ({ days, all }: { days: number; all: boolean }, ctx) => {
    const scope = await agentScope(ctx);
    const since = new Date(Date.now() - days * 86_400_000).toISOString();
    // Messages about a subject the person closed stay out of the digest unless asked for (--all).
    return getAppStore()
      .heldSince(since, scope)
      .filter((h) => all || h.reason !== 'muted')
      .map((h) => ({
        stream: h.stream,
        reason: h.reason,
        at: h.createdAt,
        conversation: h.conversationId,
        text: h.text,
        items: h.items?.map((i) => i.title) ?? [],
      }));
  },
  formatHuman: (rows: Array<{ stream: string; reason: string; at: string; text: string; items: string[] }>) =>
    rows.length
      ? rows
          .map(
            (r) =>
              `## ${r.stream} (${r.reason}) ${r.at.slice(0, 16).replace('T', ' ')}\n${r.text}${r.items.length ? `\nItems: ${r.items.join('; ')}` : ''}`,
          )
          .join('\n\n')
      : 'Nothing held.',
});

// ── Shared scope helpers ──

/** An agent's own app conversations; undefined for the host (everything). */
async function agentScope(ctx: { caller: string; agentGroupId?: string }): Promise<string[] | undefined> {
  if (ctx.caller !== 'agent') return undefined;
  const groups = await getMessagingGroupsByAgentGroup(ctx.agentGroupId!);
  return groups.filter((g) => g.channel_type === CHANNEL).map((g) => g.platform_id);
}

/** People an agent talks to in the app (from its conversation ids); undefined for the host. */
async function agentHandles(ctx: { caller: string; agentGroupId?: string }): Promise<string[] | undefined> {
  const scope = await agentScope(ctx);
  if (!scope) return undefined;
  return [...new Set(scope.map((c) => parseConversationId(c)?.handle).filter((h): h is string => !!h))];
}

function by(ctx: { caller: string; agentGroupId?: string }): string {
  return ctx.caller === 'agent' ? `agent ${ctx.agentGroupId}` : 'host';
}

/** YYYY-MM-DD today in the install timezone. */
function today(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TIMEZONE }).format(new Date());
}

function subjectArg(raw: Record<string, unknown>): string {
  const s = String(raw.subject ?? '');
  if (!SUBJECT_RE.test(s)) throw new Error('--subject must be a Space id or a slug like "japan-trip"');
  return s;
}

/** Conversations a subject command acts on: --conversation (host) or --user among the agent's own. */
async function subjectConversations(
  raw: { conversation?: string; user?: string },
  ctx: { caller: string; agentGroupId?: string },
): Promise<string[]> {
  const scope = await agentScope(ctx);
  let picked: string[];
  if (raw.conversation) picked = [raw.conversation];
  else if (scope) picked = scope;
  else throw new Error('--conversation is required from the host');
  if (raw.user) picked = picked.filter((c) => parseConversationId(c)?.handle === raw.user);
  if (scope) picked = picked.filter((c) => scope.includes(c));
  if (picked.length === 0) throw new Error('no matching app conversation');
  return picked;
}

// ── Closed subjects (streams.ts) ──

register({
  name: 'app-subjects',
  description:
    'Subjects people closed (Not useful, or every item turned down) and until when: messages about them (the `subject:` in the hidden kind line) are held for 90 days. Check before raising something again under a new name. An agent sees only its own conversations. Usage: ncl app subjects',
  access: 'open',
  resource: 'streams',
  parseArgs: () => ({}),
  handler: async (_args: Record<string, never>, ctx) => getAppStore().subjectMutes(await agentScope(ctx)),
  formatHuman: (rows: Array<{ conversationId: string; subject: string; until: string; reason: string }>) =>
    rows.length
      ? rows.map((r) => `${r.subject} (${r.conversationId}) until ${r.until.slice(0, 10)}: ${r.reason}`).join('\n')
      : 'No closed subjects.',
});

register({
  name: 'app-subjects-close',
  description:
    'Close a subject when a person says to drop it: messages about it are held for 90 days. Narrows reach, so any agent may do it. Usage: ncl app subjects close --subject <s> [--user <handle>] [--reason <text>] (host: --conversation <id>)',
  access: 'open',
  resource: 'streams',
  parseArgs: (raw) => ({
    subject: subjectArg(raw),
    conversation: str(raw, 'conversation', false),
    user: raw.user !== undefined ? handleArg(raw) : undefined,
    reason: str(raw, 'reason', false),
  }),
  handler: async (args: { subject: string; conversation?: string; user?: string; reason?: string }, ctx) => {
    const until = new Date(Date.now() + SUBJECT_MUTE_DAYS * 86_400_000).toISOString();
    return (await subjectConversations(args, ctx)).map((c) =>
      getAppStore().muteSubject(c, args.subject, until, args.reason ?? `closed by ${by(ctx)}`),
    );
  },
});

register({
  name: 'app-subjects-reopen',
  description:
    'Reopen a closed subject so messages about it are sent again. Widens reach, so agents need the owner to approve. Usage: ncl app subjects reopen --subject <s> [--user <handle>] (host: --conversation <id>)',
  access: 'approval',
  resource: 'streams',
  parseArgs: (raw) => ({
    subject: subjectArg(raw),
    conversation: str(raw, 'conversation', false),
    user: raw.user !== undefined ? handleArg(raw) : undefined,
  }),
  preApproval: async (raw) =>
    `Reopen the closed subject "${subjectArg(raw)}": messages about it will be sent again instead of held.`,
  handler: async (args: { subject: string; conversation?: string; user?: string }, ctx) => {
    const reopened = (await subjectConversations(args, ctx)).filter((c) =>
      getAppStore().unmuteSubject(c, args.subject),
    );
    return { reopened };
  },
});

// ── Open items: close the ones already handled at their source ──

register({
  name: 'app-items',
  description:
    'Item buttons nobody has pressed yet on messages still on Home (Undo-only items left out), oldest first, with message and item ids. Check each against its source (sent mail, Reminders, OmniFocus, the bill) and close the ones already handled with `ncl app items close`. An agent sees only its own conversations. Usage: ncl app items [--days 14]',
  access: 'open',
  resource: 'items',
  parseArgs: (raw) => {
    const days = Number(str(raw, 'days', false) ?? 14);
    if (!Number.isInteger(days) || days < 1 || days > 90) throw new Error('--days must be 1..90');
    return { days };
  },
  handler: async ({ days }: { days: number }, ctx) =>
    getAppStore().openItems(new Date(Date.now() - days * 86_400_000).toISOString(), await agentScope(ctx)),
  formatHuman: (rows: Array<{ messageId: string; itemId: string; title: string; createdAt: string }>) =>
    rows.length
      ? rows.map((r) => `${r.createdAt.slice(0, 10)} ${r.messageId} ${r.itemId}: ${r.title}`).join('\n')
      : 'No open items.',
});

register({
  name: 'app-items-close',
  description:
    'Mark an item as already handled at its source (you saw the reply in Gmail, the reminder ticked, the bill paid), so it stops waiting on every device. --why is shown on the item ("Replied in Gmail"). Counts as neither a hit nor a miss. Only for things you checked, never a guess. Usage: ncl app items close --message <id> --item <id> --why <text>',
  access: 'open',
  resource: 'items',
  parseArgs: (raw) => {
    const why = str(raw, 'why')!.trim();
    if (!why || why.length > 80) throw new Error('--why must be 1..80 characters');
    return { message: str(raw, 'message')!, item: str(raw, 'item')!, why };
  },
  handler: async ({ message, item, why }: { message: string; item: string; why: string }, ctx) => {
    const store = getAppStore();
    const m = store.getMessage(message);
    const scope = await agentScope(ctx);
    if (!m || m.direction !== 'out' || (scope && !scope.includes(m.conversationId))) throw new Error('no such message');
    const it = m.items?.find((i) => i.id === item);
    if (!it) throw new Error('no such item on that message');
    if (it.state) throw new Error(`already handled (${it.state})`);
    let updated = store.setItemState(m.id, it.id, 'resolved', why)!;
    if (updated.category === 'suggestion' && updated.items?.every((i) => i.state)) {
      updated = store.setArchived(updated.id, true)!;
    }
    publishAppMessage(updated);
    return { message: updated.id, item: it.id, state: 'resolved', archived: !!updated.archivedAt };
  },
});

// ── Watch guide: what agents should look out for, in each person's words ──

const WATCH_DECLINE_DAYS = 90;
const WATCH_OPEN_SUGGESTIONS = 3;

function untilArg(raw: Record<string, unknown>): string | null {
  const u = str(raw, 'until', false);
  if (u === undefined) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(u)) throw new Error('--until must be YYYY-MM-DD');
  return u;
}

function watchTextArg(raw: Record<string, unknown>): string {
  const t = str(raw, 'text')!.trim().replace(/\s+/g, ' ');
  if (t.length < 3 || t.length > 200) throw new Error('--text must be 3..200 characters');
  return t;
}

register({
  name: 'app-watch',
  description:
    "The watch guide: each person's lines on what to look out for and what to skip (their own first), plus suggestions still waiting for their tap. Read it before every proactive run and follow it: a person's line beats your own judgment. An agent sees the people it talks to. Usage: ncl app watch [--user <handle>]",
  access: 'open',
  resource: 'watch',
  parseArgs: (raw) => ({ user: raw.user !== undefined ? handleArg(raw) : undefined }),
  handler: async ({ user }: { user?: string }, ctx) => {
    const handles = await agentHandles(ctx);
    let list = handles ?? (user ? [user] : []);
    if (!handles && !user) throw new Error('--user is required from the host');
    if (user) list = list.filter((h) => h === user);
    return getAppStore().watchLines(list, today());
  },
  formatHuman: (rows: WatchLine[]) =>
    rows.length
      ? rows
          .map(
            (l) =>
              `${l.userHandle}: ${l.state === 'suggested' ? '(suggested, waiting) ' : ''}${l.text}${l.until ? ` (until ${l.until})` : ''} [${l.id}${l.source === 'person' ? '' : `, from ${l.source}`}]`,
          )
          .join('\n')
      : 'The watch guide is empty.',
});

register({
  name: 'app-watch-suggest',
  description:
    'Suggest a line for a person\'s watch guide, e.g. after they say "tell me when Dana replies about the lease". It reaches them as a card with Add and Not this; nothing is used until they tap Add. A line they turned down can\'t be suggested again for 90 days, and at most 3 wait at once. Usage: ncl app watch suggest --user <handle> --text <line> [--until YYYY-MM-DD] [--why <text>] (host: --agent <folder>)',
  access: 'open',
  resource: 'watch',
  parseArgs: (raw) => {
    const agent = str(raw, 'agent', false);
    if (agent !== undefined && !FOLDER_RE.test(agent)) throw new Error('--agent must be an agent group folder');
    const why = str(raw, 'why', false)?.trim().slice(0, 200);
    return { user: handleArg(raw), text: watchTextArg(raw), until: untilArg(raw), why, agent };
  },
  handler: async (args: { user: string; text: string; until: string | null; why?: string; agent?: string }, ctx) => {
    const store = getAppStore();
    const scope = await agentScope(ctx);
    let conversation: string;
    let source = 'host';
    if (scope) {
      const own = scope.find((c) => {
        const p = parseConversationId(c);
        return p?.handle === args.user && p.folder;
      });
      if (!own) throw new Error(`you have no app chat with ${args.user}`);
      conversation = own;
      source = (ctx.caller === 'agent' ? (await getAgentGroup(ctx.agentGroupId))?.name : null) ?? 'agent';
    } else {
      if (!args.agent) throw new Error('--agent is required from the host');
      conversation = agentConversationId(args.user, args.agent);
      if (!(await getMessagingGroupByPlatform(CHANNEL, conversation)))
        throw new Error(`no app chat with ${args.agent} for ${args.user}`);
    }
    if (store.liveWatchLine(args.user, args.text)) throw new Error('that line is already in the guide or waiting');
    const declined = store.declinedWatchLine(
      args.user,
      args.text,
      new Date(Date.now() - WATCH_DECLINE_DAYS * 86_400_000).toISOString(),
    );
    if (declined) throw new Error(`turned down on ${declined.decidedAt?.slice(0, 10)}; don't suggest it again yet`);
    const waiting = store.watchLines([args.user], today()).filter((l) => l.state === 'suggested').length;
    if (waiting >= WATCH_OPEN_SUGGESTIONS) throw new Error(`${waiting} suggestions already wait for ${args.user}`);

    const deliver = appDeliver();
    const line = store.addWatchLine({
      userHandle: args.user,
      text: args.text,
      until: args.until,
      state: 'suggested',
      source,
      why: args.why,
    });
    const body = `Add this to your watch guide?${args.why ? `\n\n${args.why}` : ''}`;
    await deliver(conversation, null, {
      kind: 'chat',
      content: {
        text: body,
        category: 'suggestion',
        items: [
          {
            id: `watch:${line.id}`,
            title: args.text,
            ...(args.until ? { detail: `Until ${args.until}` } : {}),
            actions: ['add', 'dismiss'],
          },
        ],
      },
    });
    return line;
  },
});

register({
  name: 'app-watch-add',
  description:
    "Add a line to a person's watch guide in their own words (operator only; agents suggest). Usage: ncl app watch add --user <handle> --text <line> [--until YYYY-MM-DD]",
  access: 'open',
  hostOnly: true,
  resource: 'app',
  parseArgs: (raw) => ({ user: handleArg(raw), text: watchTextArg(raw), until: untilArg(raw) }),
  handler: async ({ user, text, until }: { user: string; text: string; until: string | null }) => {
    const store = getAppStore();
    if (store.liveWatchLine(user, text)) throw new Error('that line is already in the guide or waiting');
    return store.addWatchLine({ userHandle: user, text, until, state: 'active', source: 'person' });
  },
});

register({
  name: 'app-watch-remove',
  description:
    "Take a line out of a person's watch guide when they ask (or withdraw a suggestion). Usage: ncl app watch remove --id <watch id>",
  access: 'open',
  resource: 'watch',
  parseArgs: (raw) => ({ id: str(raw, 'id')! }),
  handler: async ({ id }: { id: string }, ctx) => {
    const store = getAppStore();
    const line = store.getWatchLine(id);
    const handles = await agentHandles(ctx);
    if (!line || (handles && !handles.includes(line.userHandle))) throw new Error('no such line');
    return store.setWatchLineState(id, 'removed');
  },
});
