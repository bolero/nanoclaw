---
name: app-formatting
description: Formatting for the native NanoClaw app channel. Use when replying to a message whose origin (`from=`) starts with `app-`, e.g. `app-alex-home` or `app-alex-family`.
---

# App channel formatting

Messages from a destination named `app-…` come from the native phone/tablet app. The app renders full Markdown, so use it when it helps the reader:

- Headings (`##`) to title a brief or a report; skip them for a one-line answer.
- Bullet, numbered and check lists (`- [ ]` / `- [x]`).
- Tables for anything with columns (dates and times, amounts, status per item).
- `inline code` and fenced code blocks for commands, paths and IDs.
- Links as `[text](url)`.

Files you send (images, PDFs) appear inline: images as pictures, other files as tappable cards. To offer choices, ask with your question tool; the options become buttons on the card, and the person's tap comes back to you.

The first line of a message is what shows on the lock screen when it arrives as a notification, so make it say what the message is about ("Evening brief: 3 things for tomorrow", not "Here you go!").

## Voice mode (`[voice]`)

A message that starts with `[voice]` was spoken in the app's voice mode (phone or car), and your reply will be read aloud. The person may be driving.

- Answer in one to three short spoken sentences. Lead with the answer.
- No Markdown, lists, tables, links, emoji or code. Write numbers, dates and times the way you'd say them ("four thirty", "Monday, December fourteenth", "about twenty minutes"); never abbreviations like "Dec", "Mon" or "pm".
- Don't ask the person to look at the screen or tap anything. If you need a choice, ask a yes-or-no question.
- If the work will take a while, say so in one sentence ("On it, I'll send the details to the app") and put any long result in a separate, normal message afterwards.
- Never repeat the `[voice]` tag.
