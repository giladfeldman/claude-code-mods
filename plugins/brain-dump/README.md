# brain-dump

A Claude Code mod for people who start a chat by talking: a voice note, a long stream of
thoughts. Before such a message is sent, brain-dump offers to turn it into a short brief
with four parts (THE JOB, THE WHY, THE GUARDRAILS, DONE MEANS). If something important is
missing or two instructions clash, it first asks you up to three quick questions. The brief
then lands in the prompt box, so you read it, edit it and press Enter yourself. Your
original words are kept under the brief, so nothing you said is lost.

## When it kicks in

- **First message, 60 words or more.** On the first message of a chat (or the first after
  `/clear`), if it is loose prose of 60+ words, you are asked whether to shape it or send it
  as is. Text that is already structured (headings, a list, a code block, or a brief that
  already has THE JOB) is left alone, and so is anything you type while Claude is working.
- **Any message, starting with `braindump`.** Start a message with `braindump` (also
  `brain dump` or `brain-dump`, any case, optionally followed by `:` or `,`) and it is
  shaped straight away, at any length, even mid-turn. The keyword itself is removed.

Slash commands and prompts that do not come from you (automations, scheduled tasks, other
mods) always pass straight through. If shaping fails for any reason, your message is sent
as you typed it (without the keyword), and a short notice says why.

## Install

In Claude Code:

```
/plugin marketplace add giladfeldman/claude-code-mods
/plugin install brain-dump@claude-code-mods
```

Then `/reload-plugins` in any chat that was already open.

## Turning it on and off

- `/shape` turns shaping on or off. The choice is remembered across sessions.
- To switch the mod off in every chat, put `"brain-dump": false` in
  `~/.claude/mods/switches.json` (a JSON object). It is picked up within a few seconds.

## Files it writes

- Log: `~/.claude/mods-logs/brain-dump.log` (one line per event: shaped, questions asked,
  failures). A failed gap check logs the first 80 characters of the model's reply, which can
  echo words from your message.
- Attachments: the prompt box holds text only, so images and PDFs you attached are saved to
  `~/.claude/mods-logs/brain-dump-attachments/` and listed at the end of the brief, for
  Claude to open. If they cannot be saved, nothing is shaped and your message goes out with
  its attachments as usual.

## Privacy

Shaping sends your message (and your answers to its questions) to the Sonnet model through
your own Claude Code session, in two short calls. Nothing goes anywhere else.

## Inspiration

The idea of shaping a brain dump into a brief was popularised by Ben AI (https://www.benai.co); this is an independent implementation.
