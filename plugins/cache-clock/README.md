# cache-clock

A Claude Code mod that shows how long this chat's prompt cache stays warm. It can keep the cache warm while you
step away, and it compacts a big chat that has gone cold before your next message goes in.

## Why it matters

Claude caches the start of the conversation for 5 minutes or 1 hour after it was last used. A message sent while
the cache is warm re-reads the whole chat at a small fraction of the normal price. Once the cache goes cold, the
whole chat is written to the cache again at full price or more.

## The band above the prompt

The band shows in the main chat after the first reply. It is not shown while Claude is working or while a survey
is open.

- **Warm:** `◔ cache warm` with:
  - the time left as m:ss;
  - a 20-cell bar;
  - the cache length and where it came from: "1 hour cache, as Anthropic's last reply set it", "5 min cache, a
    guess until the first reply" or "60 s demo cache, this chat only";
  - how many tokens a reply now would re-read cheaply.

  The colour is green above half, amber below half, and red in the last minute.
- **Cold:** `❄ cache cold since …` and how many tokens the next message re-reads at full cost. A chat of 150k+
  tokens adds a line suggesting compact-first or moving the work to a fresh chat.
- **Buttons:** **Keep warm**, **Auto keep warm** (1-hour caches only) and **Hide**. While keep warm runs, a stop
  button replaces the first two.
- **Status line:** while keep warm runs, it shows the ping count and the time to the next ping. It turns red if a
  ping failed or had to write the cache again.

The cache length is read from the chat's transcript after each reply.

## Keep warm

A ping is a tiny background request that re-reads the chat from the cache, which restarts its timer. It is never
written into the chat. Keep warm refuses to start before the first reply, on a cache that is already cold, at
300k+ tokens, and (auto only) on a cache shorter than 1 hour.

**Manual** (Keep warm, or `/keepwarm`) pings 45 s before the cache would go cold. It stops when:
- you send a message (typed or from the phone);
- 2 hours have passed, or it has sent 30 pings;
- you press stop, or type `/keepwarm off`.

**Auto** (Auto keep warm, or `/keepwarm auto`, 1-hour caches only) pings when the cache is 50 minutes old. Your
messages do not stop it. It stops when:
- 3 hours pass after your last message;
- two pings in a row find the chat the same size with no message from you in between;
- you press stop, or type `/keepwarm off`.

**Both modes** also stop when:
- the computer slept (the 1-second tick stalled for over 2 minutes);
- 3 pings in a row failed (it retries 20 s after each failure; no answer within 2 minutes counts as one, and an answer
  that still comes is counted after all). When the failures come from the network or an
  overloaded service, it goes on once a minute instead, for as long as the cache is still warm;
- the chat reaches 300k tokens, or is compacted;
- the cache is already cold when a ping is due;
- the mod is switched off, or the clock is hidden.

Every stop you did not cause yourself shows a toast with the reason. Only one ping is ever in flight, and none is
sent while Claude is working. While a question waits for your answer (or a permission, or a long command runs), Claude
is not working and the cache ages, so pings go on then.

**Silent 8-hour pilot.** After each real reply in a chat with a 1-hour cache under 300k tokens, auto keep warm
starts silently, with no toast and nothing in the band. Each new reply restarts its 8 hours. It stops 8 hours
after the last reply, when its switch is turned off, or on any of the "both modes" stops above. It has no 3-hour
idle stop and no "unchanged" stop. Hiding the clock does not stop it, and it never un-hides the clock. Pressing
Keep warm or typing `/keepwarm` replaces it with your choice.

## Compact-first

This runs on messages you type, between turns. It does not run on slash commands.

- **Automatic:** if the cache is cold and the chat has 200k+ tokens, it compacts first without asking, then sends
  your message.
- **Offered:** if the chat is cold at 100k+ or warm at 250k+, your message has 6+ words, and a quick check says
  it starts a new task, it asks:
  - compact first, then send;
  - send as is;
  - don't send (the text goes back into the prompt box for a new chat).

  Closing the question sends the message as is.

It never compacts:
- within 10 minutes of another compaction;
- a chat that is already compacted with no reply since;
- based on a stale size: it uses the live context size.

**Your message is not lost.** It goes in once, or it comes back to you. While it compacts, a line above the prompt shows the message it keeps and how long it
has been waiting. Messages you send meanwhile are added to it: they go in together, as one, in the order you sent them
(the app holds them until the compaction ends, so cache-clock waits 4 seconds for them). A message sent twice goes in
once. Two buttons under that line end the wait: "Put it back in the box" at any time, and "Send it now" while there is
no connection. A copy stays in `~/.claude/cache-clock-held/` until the messages are in the chat. A slash command you type
meanwhile cannot be held: it goes ahead, with a notice (none for `/compact`, `/cacheclock` or `/keepwarm`). What happens when something goes wrong:

| What went wrong | What the mod does |
| --- | --- |
| The connection drops during the compaction | Says so in the status line, checks every 5 to 30 seconds (every 5 minutes after half an hour), and compacts again when the connection is back. |
| It is cut off 3 times, or cannot compact for another reason | Sends your message to the full chat, with a notice. |
| You stop the compaction yourself | Puts your message back in the prompt box, above anything you have typed since. |
| No connection for 12 hours | Puts your message back in the prompt box. |
| Claude Code refuses the message | Tries twice more, then puts it back in the box. |
| You open another chat in the same window (`/clear`, `/resume`) while it waits | Never sends it into the other chat. Puts it in the prompt box, with a notice. |
| The prompt box cannot be filled (a chat that is not on screen) | Keeps the message on disk and puts it in the box as soon as the chat shows one, also after a restart. |
| Two Claude Code programs have the same chat open | Only one of them sends the message. What you type in the other one afterwards is still sent there. |
| Claude Code never confirms that it took the message | Keeps the copy on disk until the message stands in the chat. The same words sent again within 10 minutes are stopped once, with a notice; send them once more and they go. |
| You turn the mod off in `/plugins` while a message waits | Puts the message back in the box. With no box to fill, the notice names the file that holds it. |
| Claude Code is closed, or the mod reloads, while it compacts | When the chat is next opened, carries on: compacts if that was not done, and sends. |
| It was closed just as the message was being sent, the message is over 12 hours old, the chat has gone on since, or the mod has been switched off | Puts the message in the prompt box and leaves it to you. If it may have gone in already, the notice says so. |

After a message has gone back to the box, pressing Enter sends it without compacting again.

**Attachments:** before holding a message, every image or file attached to it is saved whole to
`~/.claude/cache-clock-held/`, and the message gets a note listing the saved paths. Each time it saves one, it
deletes saved files older than 7 days. If any attachment cannot be read or saved, nothing is compacted and the message is sent as is, with its
attachments.

**Files named with `@`:** the app attaches those only to a message you send yourself. When cache-clock sends the message
for you, it adds a line that names them, so that Claude opens them.

## Install

In Claude Code:

```
/plugin marketplace add giladfeldman/claude-code-mods
/plugin install cache-clock@claude-code-mods
```

Then `/reload-plugins` in any chat that was already open.

## Commands

| Command | What it does |
| --- | --- |
| `/cacheclock` | Hide or show the clock (toggle). `hide`, `show`, `demo` (60 s cache, this chat only) or `auto` (the real length). |
| `/keepwarm` | Start manual keep warm, or stop whichever mode is running. `auto` starts auto, `off` stops either. |

## Switches

These keys go in `~/.claude/mods/switches.json`, which is read every 3 seconds:

| Key | Effect |
| --- | --- |
| `"cache-clock": false` | Off in every chat: nothing drawn, every hook passes through, keep warm stops. |
| `"cache-clock:hidden": true` | Hide the band in every chat. This stops manual and auto keep warm, but not the pilot. |
| `"cache-clock:autowarm": false` | Turn off the silent 8-hour pilot. A running pilot stops. |

The Hide button and `/cacheclock` change only their own key. If the file is broken, the last values read stay in
force.

## Logs

- `~/.claude/mods-logs/cache-clock.log`: one line per event, only the last 200 lines kept. Events include keep
  warm on/off, pings, offers, compactions, attachment saves and failures.
- `~/.claude/mods-logs/cache-clock-warm.jsonl`: the pilot's events, one JSON object per line, always appended.
  Each line has `sid` and `ts`, plus one of:
  - `start` (`tokens`)
  - `ping` (`n read write out input tokens minIdle error`)
  - `wake` (`pings minSincePing minIdle tokens`)
  - `stop` (`pings why`)

## Live checks

- `CACHE_CLOCK_SELFTEST=compact`: every message is treated as cold at 100k and compacted first.
- A file `~/.claude/mods-logs/cache-clock-autotest-<session id>.json` holding `{"until": <ms>}`: the next message
  before that time counts as cold at 200k+. The file is then reset to `{"until":0}`.

## What data leaves your machine

Pings and compactions are ordinary requests made through your own Claude Code session, on your own account. The
compact offer's new-task check also uses your session's model: it sends the first 2,000 characters of your message. While
a message waits for a lost connection, one very small Haiku request ("Reply with OK.", a few tokens) goes out after 5, 10
and 20 seconds, then every 30 seconds, and every 5 minutes after half an hour, for at most 12 hours. Nothing else is sent
anywhere: the logs, kept messages and saved attachments stay in your home folder.

## Requirements

Claude Code with mods, and Python on the PATH as `python`. Two small helper scripts live in `bin/`: one reads
the transcript's tail (read-only), the other appends lines to the JSONL log.

## Inspiration

The idea of a cache countdown with a keep-warm button was popularised by Ben AI (https://www.benai.co); this is an independent implementation.
