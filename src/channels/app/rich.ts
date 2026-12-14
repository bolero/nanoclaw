/**
 * Rich cards: a structured message the app draws natively (header, title, blocks, buttons) instead of Markdown.
 *
 * An agent sends one as a fenced block in its message:
 *
 *   ```bono-card
 *   {"title": "Early dismissal: pick up both at 11:30", "kind": "event", "blocks": [...], "actions": [...]}
 *   ```
 *
 * Text outside the fence stays the message text (shown under the card, and used when an app can't draw it).
 * A card with an `id` replaces the earlier card with that id in the same conversation (within 7 days) instead of
 * adding a new message. Unknown block types and fields are dropped, never the whole card; a card that fails
 * validation is left as plain text. Inspired by Hermit's hermes_card blocks (github.com/ellingtonsp/hermit).
 */
export const TINTS = ['green', 'red', 'amber', 'blue', 'gray'] as const;
export type Tint = (typeof TINTS)[number];

export interface RichAction {
  id: string;
  label: string;
  style?: 'primary' | 'secondary';
  /** What the agent is told when tapped; defaults to the label. */
  message?: string;
  /** Opens this https URL on the device instead of messaging the agent. */
  url?: string;
}

export type RichBlock =
  | { type: 'text'; text: string }
  | { type: 'metrics'; items: Array<{ value: string; label: string; tint?: Tint }> }
  | { type: 'fields'; columns?: 1 | 2; items: Array<{ label: string; value: string; tint?: Tint }> }
  | {
      type: 'list';
      title?: string;
      columns?: 1 | 2;
      style?: 'check' | 'done' | 'plain';
      items: Array<{ text: string; detail?: string; trailing?: string }>;
    }
  | { type: 'chips'; title?: string; items: Array<{ text: string; tint?: Tint }> }
  | { type: 'note'; text: string; tint?: Tint }
  | { type: 'row'; text: string; detail?: string; tint?: Tint; action?: RichAction }
  | { type: 'timeline'; title?: string; items: Array<{ when: string; what: string }> }
  | {
      type: 'table';
      columns: string[];
      rows: Array<Array<string | { text: string; tint?: Tint }>>;
    };

export interface RichCard {
  /** Update-in-place key within a conversation, e.g. "patch-watch". */
  id?: string;
  /** What sort of card this is, e.g. "brief", "event", "bill", "report", "status". Free text, shown nowhere. */
  kind?: string;
  /** Second header line, e.g. "Evening brief · Sun Dec 13". */
  subtitle?: string;
  badge?: { text: string; tint?: Tint };
  title: string;
  summary?: string;
  /** Calendar tile beside the title. */
  date?: { weekday: string; day: string; month: string };
  /** What the card is about (a Space id or slug), shown as a small label. */
  subject?: string;
  blocks: RichBlock[];
  actions?: RichAction[];
  /** Set by the host when a button is tapped. */
  taken?: Array<{ actionId: string; label: string; at: string; by: string }>;
}

const ID_RE = /^[A-Za-z0-9:_.-]{1,80}$/;
const MAX_BLOCKS = 16;
const MAX_ITEMS = 24;
const MAX_ACTIONS = 4;

function s(v: unknown, max: number): string | undefined {
  if (typeof v !== 'string' && typeof v !== 'number') return undefined;
  const t = String(v).trim();
  return t ? t.slice(0, max) : undefined;
}

function tint(v: unknown): Tint | undefined {
  return TINTS.includes(v as Tint) ? (v as Tint) : undefined;
}

function obj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function arr(v: unknown, max = MAX_ITEMS): unknown[] {
  return Array.isArray(v) ? v.slice(0, max) : [];
}

function compact<T extends object>(o: T): T {
  for (const k of Object.keys(o) as Array<keyof T>) if (o[k] === undefined) delete o[k];
  return o;
}

export function validateAction(raw: unknown): RichAction | null {
  const a = obj(raw);
  if (!a) return null;
  const label = s(a.label, 40);
  const id =
    s(a.id, 80) ??
    (label
      ? label
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .slice(0, 40)
      : undefined);
  if (!label || !id || !ID_RE.test(id)) return null;
  const url = s(a.url, 500);
  return compact({
    id,
    label,
    style: a.style === 'primary' || a.style === 'secondary' ? (a.style as RichAction['style']) : undefined,
    message: s(a.message, 500),
    url: url && /^https:\/\//.test(url) ? url : undefined,
  });
}

function validateBlock(raw: unknown): RichBlock | null {
  const b = obj(raw);
  if (!b) return null;
  switch (b.type) {
    case 'text': {
      const text = s(b.text, 2000);
      return text ? { type: 'text', text } : null;
    }
    case 'metrics': {
      const items = arr(b.items, 4)
        .map(obj)
        .filter((i): i is Record<string, unknown> => !!i)
        .map((i) => compact({ value: s(i.value, 16)!, label: s(i.label, 30)!, tint: tint(i.tint) }))
        .filter((i) => i.value && i.label);
      return items.length ? { type: 'metrics', items } : null;
    }
    case 'fields': {
      const items = arr(b.items)
        .map(obj)
        .filter((i): i is Record<string, unknown> => !!i)
        .map((i) => compact({ label: s(i.label, 40)!, value: s(i.value, 200)!, tint: tint(i.tint) }))
        .filter((i) => i.label && i.value);
      return items.length
        ? compact({ type: 'fields' as const, columns: b.columns === 2 ? (2 as const) : undefined, items })
        : null;
    }
    case 'list': {
      const items = arr(b.items)
        .map((i) => (typeof i === 'string' ? { text: i } : obj(i)))
        .filter((i): i is Record<string, unknown> => !!i)
        .map((i) => compact({ text: s(i.text, 200)!, detail: s(i.detail, 200), trailing: s(i.trailing, 30) }))
        .filter((i) => i.text);
      const style =
        b.style === 'check' || b.style === 'done' || b.style === 'plain'
          ? (b.style as 'check' | 'done' | 'plain')
          : undefined;
      return items.length
        ? compact({
            type: 'list' as const,
            title: s(b.title, 60),
            columns: b.columns === 2 ? (2 as const) : undefined,
            style,
            items,
          })
        : null;
    }
    case 'chips': {
      const items = arr(b.items)
        .map((i) => (typeof i === 'string' ? { text: i } : obj(i)))
        .filter((i): i is Record<string, unknown> => !!i)
        .map((i) => compact({ text: s(i.text, 40)!, tint: tint(i.tint) }))
        .filter((i) => i.text);
      return items.length ? compact({ type: 'chips' as const, title: s(b.title, 60), items }) : null;
    }
    case 'note': {
      const text = s(b.text, 600);
      return text ? compact({ type: 'note' as const, text, tint: tint(b.tint) }) : null;
    }
    case 'row': {
      const text = s(b.text, 200);
      if (!text) return null;
      return compact({
        type: 'row' as const,
        text,
        detail: s(b.detail, 200),
        tint: tint(b.tint),
        action: b.action ? (validateAction(b.action) ?? undefined) : undefined,
      });
    }
    case 'timeline': {
      const items = arr(b.items)
        .map(obj)
        .filter((i): i is Record<string, unknown> => !!i)
        .map((i) => ({ when: s(i.when, 30)!, what: s(i.what, 200)! }))
        .filter((i) => i.when && i.what);
      return items.length ? compact({ type: 'timeline' as const, title: s(b.title, 60), items }) : null;
    }
    case 'table': {
      const columns = arr(b.columns, 5)
        .map((c) => s(c, 30))
        .filter((c): c is string => !!c);
      if (!columns.length) return null;
      const rows = arr(b.rows, 30)
        .filter(Array.isArray)
        .map((r) =>
          (r as unknown[]).slice(0, columns.length).map((c) => {
            const o = obj(c);
            if (o) return compact({ text: s(o.text, 60) ?? '', tint: tint(o.tint) });
            return s(c, 60) ?? '';
          }),
        );
      return rows.length ? { type: 'table', columns, rows } : null;
    }
    default:
      return null;
  }
}

/** A clean card, or null when it has no title. */
export function validateRichCard(raw: unknown): RichCard | null {
  const c = obj(raw);
  if (!c) return null;
  const title = s(c.title, 160);
  if (!title) return null;
  const id = s(c.id, 80);
  const date = obj(c.date);
  const badge = obj(c.badge);
  const subject = s(c.subject, 80);
  const actions = arr(c.actions, MAX_ACTIONS)
    .map(validateAction)
    .filter((a): a is RichAction => !!a)
    .filter((a, i, all) => all.findIndex((x) => x.id === a.id) === i);
  return compact({
    id: id && ID_RE.test(id) ? id : undefined,
    kind: s(c.kind, 30),
    subtitle: s(c.subtitle, 80),
    badge: badge && s(badge.text, 24) ? compact({ text: s(badge.text, 24)!, tint: tint(badge.tint) }) : undefined,
    title,
    summary: s(c.summary, 400),
    date:
      date && s(date.day, 3) && s(date.month, 9)
        ? { weekday: s(date.weekday, 9) ?? '', day: s(date.day, 3)!, month: s(date.month, 9)! }
        : undefined,
    subject: subject && /^[A-Za-z0-9][A-Za-z0-9._:-]{1,79}$/.test(subject) ? subject : undefined,
    blocks: arr(c.blocks, MAX_BLOCKS)
      .map(validateBlock)
      .filter((b): b is RichBlock => !!b),
    actions: actions.length ? actions : undefined,
  });
}

/** Pull a ```bono-card fence out of a message. The rest stays the message text. */
export function extractRichCard(text: string): { text: string; rich: RichCard | null } {
  const m = /\n?```bono-card[ \t]*\n([\s\S]*?)\n```[ \t]*/.exec(text);
  if (!m) return { text, rich: null };
  let rich: RichCard | null = null;
  try {
    rich = validateRichCard(JSON.parse(m[1]));
  } catch {
    rich = null;
  }
  if (!rich) return { text, rich: null };
  return {
    text: (text.slice(0, m.index) + text.slice(m.index + m[0].length)).replace(/\n{3,}/g, '\n\n').trim(),
    rich,
  };
}

/** Every action on a card, buttons and row buttons alike. */
export function richActions(card: RichCard): RichAction[] {
  const out = [...(card.actions ?? [])];
  for (const b of card.blocks) if (b.type === 'row' && b.action) out.push(b.action);
  return out;
}

function cellText(c: string | { text: string }): string {
  return typeof c === 'string' ? c : c.text;
}

/**
 * A plain Markdown copy of a card, stored as the message text so apps that can't draw cards (older builds, the
 * watch, previews, the agent's own history) still get the whole content.
 */
export function richToMarkdown(card: RichCard): string {
  const out: string[] = [];
  if (card.subtitle) out.push(`_${card.subtitle}_`);
  const date = card.date ? `${card.date.weekday} ${card.date.month} ${card.date.day}: ` : '';
  out.push(`**${date}${card.title}**`);
  if (card.summary) out.push(card.summary);
  for (const b of card.blocks) {
    switch (b.type) {
      case 'text':
        out.push(b.text);
        break;
      case 'metrics':
        out.push(b.items.map((i) => `${i.value} ${i.label}`).join(' · '));
        break;
      case 'fields':
        out.push(b.items.map((i) => `- ${i.label}: ${i.value}`).join('\n'));
        break;
      case 'list': {
        const mark = b.style === 'done' ? '✓ ' : b.style === 'check' ? '☐ ' : '';
        const lines = b.items.map(
          (i) => `- ${mark}${i.text}${i.trailing ? ` (${i.trailing})` : ''}${i.detail ? ` — ${i.detail}` : ''}`,
        );
        out.push([b.title ? `**${b.title}**` : '', ...lines].filter(Boolean).join('\n'));
        break;
      }
      case 'chips':
        out.push(`${b.title ? `**${b.title}:** ` : ''}${b.items.map((i) => i.text).join(' · ')}`);
        break;
      case 'note':
        out.push(`> ${b.text}`);
        break;
      case 'row':
        out.push(`**${b.text}**${b.detail ? ` — ${b.detail}` : ''}`);
        break;
      case 'timeline':
        out.push(
          [b.title ? `**${b.title}**` : '', ...b.items.map((i) => `- ${i.when}: ${i.what}`)].filter(Boolean).join('\n'),
        );
        break;
      case 'table':
        out.push(b.rows.map((r) => `- ${r.map(cellText).filter(Boolean).join(' · ')}`).join('\n'));
        break;
    }
  }
  return out.join('\n\n');
}
