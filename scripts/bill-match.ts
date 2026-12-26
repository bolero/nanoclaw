/**
 * Does an open reminder already cover a bill email? Shared by the mail review and the bills scripts.
 */
export interface TaskRef {
  source: 'omnifocus' | 'reminders';
  title: string;
  due?: string;
}

/** Every last-4 the text actually shows, so a model-made number is never trusted on its own. */
export function last4sInText(text: string): string[] {
  const out = new Set<string>();
  const re = /(?:ending(?: in)?|ends in|account|card)[^0-9\n]{0,24}?(\d{4})\b|(?:\.{2,}|…|x{1,}|\*{2,})\s?(\d{4})\b/gi;
  for (const m of text.matchAll(re)) out.add(m[1] ?? m[2]);
  return [...out];
}

/** Card and account numbers a mail shows: last fours, plus the five digits Amex uses ("Account ending : 81001"). */
export function accountNumbersInText(text: string): string[] {
  const out = new Set(last4sInText(text));
  const re = /(?:ending(?: in)?|ends in)[^0-9\n]{0,24}?(\d{5})\b|(?:x{2,}|\*{2,})[\s-]?(\d{5})\b/gi;
  for (const m of text.matchAll(re)) out.add(m[1] ?? m[2]);
  return [...out];
}

/** Same number, or one is the last four of the other's five. */
const sameNumber = (a: string, b: string) =>
  a === b || (a.length > b.length && a.endsWith(b)) || (b.length > a.length && b.endsWith(a));

const ISSUER_ALIASES: [RegExp, string][] = [
  [/^(amex|american express)\b/i, 'Amex'],
  [/^(chase|jpmorgan)\b/i, 'Chase'],
  [/^(citi|citibank)\b/i, 'Citi'],
  [/^(capital one)\b/i, 'Capital One'],
  [/^(bank of america|bofa)\b/i, 'Bank of America'],
  [/^(wells fargo)\b/i, 'Wells Fargo'],
  [/^(apple card|apple|goldman sachs)\b/i, 'Apple'],
  [/^(pg&e|pacific gas)/i, 'PG&E'],
  [/^(xfinity|comcast)\b/i, 'Xfinity'],
  [/^u\.?s\.? bank\b|^u\.?s\.?$/i, 'US Bank'],
];

export function normIssuer(s: string): string {
  const t = s.trim().replace(/[.,]$/, '');
  for (const [re, name] of ISSUER_ALIASES) if (re.test(t)) return name;
  return t.replace(/\b(inc|llc|n\.a\.|bank|card services|services)\b\.?/gi, '').trim() || t;
}

const clean = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** Words many companies or reminders share: they never tie a bill to a reminder on their own. */
const GENERIC = new Set(
  (
    'bill bills billing payment payments pay card cards credit debit inc llc the statement autopay visa mastercard ' +
    'bank banking union federal national financial finance america american company services service insurance ' +
    'mobile account auto loan mortgage home check transfer from for and with due monthly annual water energy electric'
  ).split(' '),
);

/** True when a reminder title names the company that sent the bill. */
export function namesCompany(payee: string, title: string): boolean {
  const company = clean(normIssuer(payee));
  const t = clean(title);
  // The full name counts even when each word is generic ("Bank of America"), but not inside a transfer.
  const phrase = company.split(' ').some((w) => w.length >= 2 && !['bill', 'payment', 'card', 'credit'].includes(w));
  if (phrase && ` ${t} `.includes(` ${company} `) && !/^transfer\b/.test(t)) return true;
  // The title's own alias: "American Express payment" for Amex.
  if (phrase && clean(normIssuer(title)) === company) return true;
  const words = new Set(t.split(' '));
  return company.split(' ').some((w) => w.length >= 3 && !GENERIC.has(w) && words.has(w));
}

export type BillMatch =
  | { kind: 'covered'; task: TaskRef }
  /** The company has numbered reminders, but none for this card or account: a new one. */
  | { kind: 'new_account' }
  /** No reminder names this company. */
  | { kind: 'unknown' };

/** Card or account number first, then the company. */
export function matchBill(payee: string, accountNumbers: string[], tasks: TaskRef[]): BillMatch {
  // A year right after "card" or "account" is not an account number.
  const numbers = accountNumbers.filter((n) => !/^20[23]\d$/.test(n));
  const numbersIn = (t: TaskRef) => t.title.match(/\b\d{4,5}\b/g) ?? [];
  const company = tasks.filter((t) => namesCompany(payee, t.title));
  const exact = company.find((t) => numbersIn(t).some((n) => numbers.some((m) => sameNumber(n, m))));
  if (exact) return { kind: 'covered', task: exact };
  if (company.length === 0) return { kind: 'unknown' };
  if (numbers.length > 0 && company.some((t) => numbersIn(t).length > 0)) return { kind: 'new_account' };
  return { kind: 'covered', task: company[0] };
}

type Items = { items?: { id?: string; title: string; dueDate?: string }[] };

/**
 * Open reminders that stand for bills: everything in the bills list, plus any reminder elsewhere that says
 * "bill". Someone without such a list gets only the search.
 */
export async function billTasksFromReminders(
  call: (tool: string, args: Record<string, unknown>) => Promise<unknown>,
  list = 'Bills',
): Promise<TaskRef[]> {
  const lists = (await call('reminder_lists', {})) as Items;
  const name = (lists.items ?? []).find((l) => l.title.trim().toLowerCase() === list.trim().toLowerCase())?.title;
  const found = [
    ...(name
      ? (((await call('reminders_in_list', { list_name: name, include_completed: false })) as Items).items ?? [])
      : []),
    ...(((await call('search_reminders', { query: 'bill', include_completed: false })) as Items).items ?? []),
  ];
  const seen = new Set<string>();
  return found
    .filter((t) => {
      const k = t.id ?? `${t.title}|${t.dueDate}`;
      return !seen.has(k) && seen.add(k);
    })
    .map((t) => ({ source: 'reminders' as const, title: t.title, due: t.dueDate }));
}
