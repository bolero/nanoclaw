/**
 * Shared app conversations: one chat several app users see, e.g. the household's Family
 * chat (`app:family` with bolero and jordan) answered by the family agent. Each message is
 * still stored once; members read it through these checks instead of `conversationOwner`.
 *
 * Config: APP_SHARED_CONVERSATIONS="app:family=bolero,jordan" (several separated by `;`).
 * A shared id is `app:<name>` where <name> is not a member's handle, so it never collides
 * with a personal Home chat.
 */
import { conversationOwner, parseHandle } from './ids.js';

export class SharedConversations {
  private readonly byId: ReadonlyMap<string, readonly string[]>;

  constructor(entries: Iterable<[string, readonly string[]]> = []) {
    this.byId = new Map(entries);
  }

  static parse(raw: string | undefined | null): SharedConversations {
    const out: Array<[string, string[]]> = [];
    for (const part of (raw ?? '').split(';')) {
      const [idRaw, membersRaw] = part.split('=');
      const id = idRaw?.trim() ?? '';
      const name = /^app:([a-z0-9-]{1,32})$/.exec(id)?.[1];
      if (!name) continue;
      const members = [...new Set((membersRaw ?? '').split(',').map((m) => parseHandle(m.trim())))].filter(
        (m): m is string => !!m && m !== name,
      );
      if (members.length >= 2) out.push([id, members]);
    }
    return new SharedConversations(out);
  }

  /** Members of a shared conversation, or null when it is not shared. */
  members(conversationId: string): readonly string[] | null {
    return this.byId.get(conversationId) ?? null;
  }

  isShared(conversationId: string): boolean {
    return this.byId.has(conversationId);
  }

  /** Shared conversations this user belongs to. */
  idsFor(handle: string): string[] {
    return [...this.byId].filter(([, m]) => m.includes(handle)).map(([id]) => id);
  }

  /** The user's own conversation, or a shared one they belong to. */
  canSee(handle: string, conversationId: string): boolean {
    const members = this.byId.get(conversationId);
    if (members) return members.includes(handle);
    return conversationOwner(conversationId) === handle;
  }

  /** Display title: `app:family` -> "Family". */
  title(conversationId: string): string {
    const name = conversationId.slice('app:'.length);
    return name.charAt(0).toUpperCase() + name.slice(1);
  }

  /** Who receives live events and pushes for a conversation. */
  audience(conversationId: string, fallbackHandle: string): readonly string[] {
    return this.byId.get(conversationId) ?? [fallbackHandle];
  }
}
