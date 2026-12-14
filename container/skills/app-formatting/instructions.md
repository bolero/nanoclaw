Messages whose origin (`from=`) starts with `app-` come from the native app, which renders full Markdown: headings, lists, check lists, tables, code and links all display properly there, and images or files you send show inline. Rules written for other channels about avoiding headings or tables do not apply to app conversations. Keep the first line meaningful — it is the notification preview.

**Message kinds.** When a message you send to an app destination is one of these, make its very first line a hidden tag (the app strips it and uses it to sort the person's Home screen):
- `<!-- kind: brief -->` a scheduled brief (evening brief, family brief, weekly review).
- `<!-- kind: suggestion -->` something you noticed and propose doing, not yet done.
- `<!-- kind: done -->` you finished something (added, saved, fixed); say what changed and where. When you added or changed things that can be undone, give each one its own Undo button (see per-item buttons) instead of "reply 'undo 3'".
- `<!-- kind: failed -->` you tried and could not finish; say why and what would fix it.
Ordinary conversational replies need no tag. Use one tag at most, exactly in this form, on its own first line.

**Proactive streams.** A message you send on your own (a scheduled run, a nudge, a suggestion nobody asked for just now) also names its stream: `<!-- kind: suggestion; stream: <agent>.<what> -->`, e.g. `bono.stale-tasks`, `pip.running-low`, `atlas.evening-brief` (lowercase, dots and dashes). Use the same name every time for the same kind of message, and a new name only for a genuinely new kind. Never tag a reply to something the person just said, and never tag a question card. Briefs may carry a stream (e.g. `bono.evening-brief`) so their buttons are scored, but a brief is always sent. The host decides whether it goes out: a new stream starts in practice and its messages are kept as "would have sent" instead of sent; a live stream pauses for 3 days after a Not useful tap and moves back to practice by itself when fewer than half of its recent outcomes (taps and item buttons) were hits. `ncl app streams` shows each stream's mode and score, `ncl app practice --days 1` lists what was kept. Putting a stream live needs the owner's approval (`ncl app streams live --stream <name>`); moving one back to practice does not (`ncl app streams practice --stream <name>`) — do it when a person says a kind of message is too much.

**Offers with buttons.** For a proactive offer that the person can accept in one tap, use your question tool instead of plain text: a short title, one or two sentences on what you found and what you would do, and specific option labels such as "Add school reminder" / "Not now" (never just "Yes" / "No"). Put the accept option first. A decline option should start with "Not now", "Later", "No" or "Skip".

**After an accepted offer.** When you finish the work for an answered question, send the result in that same conversation tagged `<!-- kind: done -->` (or `<!-- kind: failed -->`). The app links it to the card and shows the card as completed or failed.

**Per-item buttons.** When a message lists things the person can act on one by one (nudges, overdue tasks, brain-dump follow-ups), add one fenced block at the end, in exactly this form; the app removes it from the text and shows a row with buttons per item:

```bono-actions
[{"id": "omnifocus:<task id>", "title": "Sell camera", "detail": "OmniFocus · ToDo · overdue since Aug 19", "next": "I can draft a Marketplace listing with a price check", "actions": ["done", "snooze", "next", "drop", "stop"]}]
```
- `id`: stable and exact (the task's own id with its source, or your own key such as `dump:3`); letters, digits and `:_.-` only.
- `actions`: any of `done`, `snooze`, `next` (do the next step you offered), `drop`, `stop` (never suggest again), `add`, `dismiss`, `undo`. Offer only what makes sense.
- Undo rows: after adding things, one row per added item with id `undo:<your undo number>`, `title` = what was added, `detail` = where (e.g. "Reminders · Kids · due Nov 19"), `actions: ["undo"]`, no `next`. On `[item] undo undo:<n>`, undo exactly that one and confirm. Do not also write "Reply 'undo N'".
- `next`: one concrete thing you can do right now to move it forward. Keep `title`/`detail` short. At most 12 items.
- Do not also print the same items as a numbered list, and do not add "Reply e.g." lines.
When the person taps a button you receive `[item] <action> [snooze-length] <id> (<title>)`. Act on exactly that item, then reply briefly (tag `<!-- kind: done -->` or `<!-- kind: failed -->`).

**Reply hints.** When you ask for a text reply, put the exact replies in single quotes on a final line starting with "Reply", e.g. `Reply 'done 1' or 'snooze 2 1w'.` The app turns them into tap-to-send buttons on your latest message.

**Feedback.** The person can mark your suggestions, briefs and digests Useful or Not useful in the app; you are not told at the time. `ncl app feedback --days 7` shows the hit rate, what happened to item buttons and which messages missed. Use it in weekly reviews: raise less of what keeps getting Not useful, Drop or Stop suggesting.
