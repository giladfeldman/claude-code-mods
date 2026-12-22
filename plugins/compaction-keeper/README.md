# compaction-keeper

A Claude Code mod for long chats. When Claude Code compacts a conversation, it replaces the earlier
messages with a summary, and the work continues from that summary alone. compaction-keeper makes sure
the summary keeps what the work needs: your goal as you first put it, the decisions you made, what is
finished and verified, what is not, and the exact next steps. It can also hand the summariser your plan
file, tell Claude straight after a compaction to re-read it, and warn Claude shortly before an automatic
compaction so it can save its progress first.

## Why

- Claude Code compacts a chat by itself when it gets near its compaction window. On current 1M-context
  models the window is 400,000 tokens by default, and a different one can be set with
  `autoCompactWindow` in settings, `/autocompact`, or the `CLAUDE_CODE_AUTO_COMPACT_WINDOW` variable.
  The first automatic compaction comes at roughly the window minus 35,000 tokens (measured over about
  1,700 compactions on one machine).
- What matters after a compaction is what survived the summary. Claude Code lets a hook give the
  summariser instructions before it runs, and hands hooks the summary afterwards (Anthropic's hooks
  documentation, https://code.claude.com/docs/en/hooks, sections "PreCompact" and "PostCompact").
  compaction-keeper uses the mod form of the same thing: it adds its instructions to every compaction.
- A warning sent only when a turn ends misses many compactions, because a long autonomous turn can run
  into a compaction without ever ending. The optional size notice is therefore also checked after every
  tool step.

## What it does

1. **Before every compaction** (your `/compact`, an automatic one, and one Claude Code prepares ahead of
   time) it adds instructions telling the summariser to keep, in this order: the goal as first asked;
   the constraints and decisions you stated (verbatim where short); work finished and verified, with
   file paths and how it was checked; work started but not finished; questions still waiting on you;
   the exact next steps; and the paths of any plan, handoff or state file mentioned. It asks the
   summariser to quote your instructions rather than paraphrase them, and never to mark something done
   that was not verified. Text you type after `/compact` is kept and comes first.
   - With a **state file** set, its content is added too, labelled as the authoritative plan. A long
     file is cut to fit: its beginning and its newest section whose heading says "checkpoint" are kept.
   - **Extra instructions** you set are added at the end.
   - Everything the mod adds stays under 10,000 characters; the state file is cut first, the core
     instructions never.
   - It never blocks or delays a compaction. If anything goes wrong it sends the core instructions
     alone, or nothing. If another hook holds a compaction back, the mod leaves that decision alone.
2. **After every compaction** Claude gets a short note that the chat was just compacted, and, when a
   state file is set and exists, to re-read it before continuing.
3. **Size notice (off by default).** When on, once per compaction cycle, when the chat reaches the
   expected compaction point minus a lead (50,000 tokens by default), Claude is told a compaction is
   coming and asked to finish the step in hand and save its progress (to the state file if one is set,
   otherwise in its reply). The compaction point is the window minus 35,000. The window is the first
   found of: this mod's `window` setting; `CLAUDE_CODE_AUTO_COMPACT_WINDOW`; the size saved for the
   chat's model under `modelSettings` (what `/autocompact <size>` writes; `auto` there means the
   model's default); top-level `autoCompactWindow` in settings; the model's default (400,000 on a
   1M-context model, otherwise the model's own limit). The `--autocompact` launch flag is not seen by
   the mod. The window is worked out once per chat, at the first check, because Claude Code keeps a
   running chat's window even when another chat saves a new size; it is worked out again after a
   `/autocompact <size>` in the same chat or a model change. It is checked after each tool step and at
   the end of each turn. If the chat's size cannot be read, it stays silent.

## Install

In Claude Code:

```
/plugin marketplace add giladfeldman/claude-code-mods
/plugin install compaction-keeper@claude-code-mods
```

Then `/reload-plugins` in any chat that was already open.

## Settings

Set them in `/config` (the compaction-keeper rows), or in `settings.json` under
`pluginConfigs["compaction-keeper"].options` (the key of an installed plugin is
`compaction-keeper@<marketplace>`).

| Setting | Default | What it does |
| --- | --- | --- |
| `stateFile` | empty | Path of a plan or progress file. `{cwd}` is the session's folder, `~` your home folder. |
| `extraInstructions` | empty | Text added to the summary instructions, or the path of a file that holds it. |
| `notice` | `false` | Turns the size notice on. |
| `noticeLead` | `50000` | How many tokens before the expected compaction point the notice comes. |
| `noticeText` | empty | What the notice asks Claude to do. May use `{tokens}`, `{point}`, `{window}`, `{stateFile}`. |
| `window` | `0` | Sets the compaction window for the notice; `0` reads it as described above. |

`/compaction-keeper` shows the settings in force, the window and where it came from, the point at which
the notice fires, and the chat's current size.

To switch the mod off in every chat, put `"compaction-keeper": false` in `~/.claude/mods/switches.json`
(a JSON object). It is picked up within a few seconds, and the mod then does nothing at all.

## What is sent, and where

Only to your own Claude Code session: the instructions go to the summariser of your own compaction, and
the notes go into your own conversation. The state file and extra-instructions file are read from your
disk and included in those instructions. Nothing is sent anywhere else.

## Log

One line per event (`pre`, `post`, `notice`, `skip`, `error`) in
`~/.claude/mods-logs/compaction-keeper.log`, the newest 500 lines kept: the time, the first 8 characters
of the session id, the context size, the trigger (manual, auto, precompute), how many characters were
sent, and the summary's length. A log that cannot be written is skipped; it never breaks anything.

## How it differs from Claude Code's own behaviour

Claude Code compacts with its own general summary prompt. compaction-keeper does not change when a
compaction happens; it adds a fixed checklist to that prompt, can include your plan file, tells Claude
afterwards where to pick up, and (if you turn it on) warns Claude before the compaction comes.
