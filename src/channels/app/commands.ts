/**
 * `ncl app …` — operator commands for the app channel. Host-only except `feedback`:
 * an agent can never pair devices, wire conversations or change avatars.
 *
 *   ncl app pair --user <handle> [--name <display name>]
 *   ncl app connect --user <handle> --agent <folder> [--home]
 *   ncl app devices [--user <handle>]
 *   ncl app revoke --id <device id>
 *   ncl app avatar --agent <folder> [--file <image>] [--color <#rrggbb>]
 *   ncl app notify --user <handle> --text <text> [--sender <name>] [--agent <folder>]
 *   ncl app feedback [--days 7] [--user <handle>]   (agents: own conversations only)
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
import { agentConversationId, FOLDER_RE, homeConversationId, parseHandle } from './ids.js';
import { getChannelAdapter } from '../channel-registry.js';
import { getAppStore } from './instance.js';
import { formatFeedback, summarizeFeedback } from './feedback.js';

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
    "Post a one-line notice from a host job into a person's Home chat in the app (with push), or with --agent into their existing chat with that agent. Agents never see it. Usage: ncl app notify --user <handle> --text <text> [--sender <name>] [--agent <folder>] [--category notice|suggestion|brief|done|failed] [--items '<json action items>']",
  access: 'open',
  hostOnly: true,
  resource: 'app',
  parseArgs: (raw) => {
    const text = str(raw, 'text')!.trim();
    if (!text || text.length > 2000) throw new Error('--text must be 1..2000 characters');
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
    return { handle: handleArg(raw), text, sender, category, items, agent };
  },
  handler: async ({
    handle,
    text,
    sender,
    category,
    items,
    agent,
  }: {
    handle: string;
    text: string;
    sender: string | null;
    category: string;
    items?: unknown;
    agent?: string | null;
  }) => {
    const adapter = getChannelAdapter(CHANNEL);
    if (!adapter) throw new Error('the app channel is not running');
    const conversation = agent ? agentConversationId(handle, agent) : homeConversationId(handle);
    // Only into a chat that already exists: a notice must not create a conversation the person never set up.
    if (agent && !(await getMessagingGroupByPlatform(CHANNEL, conversation)))
      throw new Error(`no app chat with ${agent} for ${handle}; run ncl app connect first`);
    const id = await adapter.deliver(conversation, null, {
      kind: 'chat',
      content: { text, category, ...(sender ? { sender } : {}), ...(items ? { items } : {}) },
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
