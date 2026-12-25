---
name: app-formatting
description: Formatting, rich cards (`bono-card`), per-item buttons (`bono-actions`), Undo rows, proactive streams/subjects/watch guide, open items, feedback, and `[voice]` rules for the native NanoClaw app channel (`from=app-...`).
---

# App channel formatting

Messages from a destination named `app-…` come from the native phone/tablet app. The app renders full Markdown, so use it when it helps the reader:

- Headings (`##`) to title a brief or a report; skip them for a one-line answer.
- Bullet, numbered and check lists (`- [ ]` / `- [x]`).
- Tables for anything with columns (dates and times, amounts, status per item).
- `inline code` and fenced code blocks for commands, paths and IDs.
- Links as `[text](url)`.

Files you send (images, PDFs) appear inline: images as pictures, other files as tappable cards. Keep the first line meaningful — it is the lock-screen notification preview ("Evening brief: 3 things for tomorrow", not "Here you go!").

## Rich cards (`bono-card`)

When an answer or report is something to look at (a brief, an event, a bill, a status, a list of things done, a comparison), send it as a card the app draws instead of Markdown: a fenced block ```` ```bono-card ```` holding one JSON object.

- Lead with `title` (the point in one line, e.g. "Early dismissal: pick up both at 11:30") and `subtitle` (kind and when, e.g. "Evening brief · Sun Dec 13").
- Blocks for real details: `metrics` (2–4 counts), `fields` (label/value pairs), `list` (style `check` for to-dos, `done` for finished work), `chips` (short tags), `timeline` (dates), `table` (rows of the same shape), `note` (the one thing to watch), `row` (highlighted line with one small button).
- Tints: `green` (fine), `amber` (check), `red` (overdue/security), `blue` (info), `gray`.
- Actions: one `primary` action for the likely next step and at most three more. An action's `message` is what you'll be told when tapped (`[card] <id> on <card id> (<title>): <message>`), so make it say what to do.
- Give a recurring card an `id` (e.g. `patch-watch`, `evening-brief`) to update it in place instead of adding another.
- Put nothing else in the message, or one short line: the host writes a plain-text copy of the card for apps that can't draw it.
- Keep using `bono-actions` for per-item done/snooze/drop, the hidden kind line, and plain replies for short answers. Never invent numbers to fill a block; leave the block out.

## Per-item buttons (`bono-actions`) and Undo rows

When a message lists things the person can act on one by one (nudges, overdue tasks, brain-dump follow-ups), add one fenced block at the end in exactly this form (the app strips it from text and renders a row with buttons per item):

```bono-actions
[{"id": "omnifocus:<task id>", "title": "Sell camera", "detail": "OmniFocus · ToDo · overdue since Aug 19", "next": "I can draft a Marketplace listing with a price check", "actions": ["done", "snooze", "next", "drop", "stop"]}]
```

- `id`: stable and exact (the task's own id with its source, or your own key such as `dump:3`); letters, digits and `:_.-` only.
- `actions`: any of `done`, `snooze`, `next` (do the next step you offered), `drop`, `stop` (never suggest again), `add`, `dismiss`, `undo`. Offer only what makes sense.
- **Undo rows:** after adding things, one row per added item with `id`: `undo:<your undo number>`, `title` = what was added, `detail` = where (e.g. "Reminders · Kids · due Nov 19"), `actions: ["undo"]`, no `next`. On `[item] undo undo:<n>`, undo exactly that one and confirm. Do not also write "Reply 'undo N'".
- `next`: one concrete thing you can do right now to move it forward. Keep `title`/`detail` short. At most 12 items.
- Do not also print the same items as a numbered list, and do not add "Reply e.g." lines.
- When the person taps a button you receive `[item] <action> [snooze-length] <id> (<title>)`. Act on exactly that item, then reply briefly (tag `<!-- kind: done -->` or `<!-- kind: failed -->`).

## Offers with buttons & Reply hints

- **Offers with buttons:** For a proactive offer the person can accept in one tap, use your question tool instead of plain text: a short title, 1–2 sentences on what you found and what you would do, and specific option labels such as "Add school reminder" / "Not now" (never just "Yes" / "No"). Put the accept option first. A decline option should start with "Not now", "Later", "No" or "Skip".
- **After an accepted offer:** When you finish the work for an answered question, send the result in that same conversation tagged `<!-- kind: done -->` (or `<!-- kind: failed -->`). The app links it to the card and shows the card as completed or failed.
- **Reply hints:** When you ask for a text reply, put the exact replies in single quotes on a final line starting with "Reply", e.g. `Reply 'done 1' or 'snooze 2 1w'.` The app turns them into tap-to-send buttons on your latest message.

## Proactive streams, subjects, open items, watch guide & feedback

- **Streams:** `ncl app streams` shows each stream's mode and score; `ncl app practice --days 1` lists held practice messages. Putting a stream live needs owner approval (`ncl app streams live --stream <name>`); moving one back to practice does not (`ncl app streams practice --stream <name>`). Briefs may carry a stream so their buttons are scored, but a brief is always sent.
- **Subjects:** Use the Space id when the thing has a Space (e.g. `spc_x1Y2`), otherwise a short lowercase slug, consistently every time. When someone says "stop telling me about X", run `ncl app subjects close --subject <s> --user <handle>`; reopening needs owner approval.
- **Open items:** When you can see an untouched item button was already handled at its source (reply in Gmail Sent, reminder ticked, bill paid), list with `ncl app items` and close with `ncl app items close --message <id> --item <id> --why "Replied in Gmail"`. Only close what you verified; never guess.
- **Watch guide:** `ncl app watch` reads lines; `ncl app watch suggest --user <handle> --text "<line>" [--until YYYY-MM-DD] [--why "<one sentence>"]` proposes one; `ncl app watch remove --id <id>` removes one when asked.
- **Feedback:** `ncl app feedback --days 7` shows hit rate, item button outcomes, and missed messages. Use it in weekly reviews to raise less of what gets Not useful, Drop, or Stop suggesting.

## Voice mode (`[voice]`)

A message that starts with `[voice]` was spoken in the app's voice mode (phone or car), and your reply will be read aloud. The person may be driving.

- Answer in one to three short spoken sentences. Lead with the answer.
- No Markdown, lists, tables, links, emoji or code. Write numbers, dates and times the way you'd say them ("four thirty", "Monday, December fourteenth", "about twenty minutes"); never abbreviations like "Dec", "Mon" or "pm".
- Don't ask the person to look at the screen or tap anything. If you need a choice, ask a yes-or-no question.
- If the work will take a while, say so in one sentence ("On it, I'll send the details to the app") and put any long result in a separate, normal message afterwards.
- Never repeat the `[voice]` tag.
