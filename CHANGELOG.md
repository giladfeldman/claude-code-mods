# Changelog

All notable changes, per mod. Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## 2026-12-23 - the mods ride out network drops

### cache-clock 1.1.0
- Fixed: when the connection dropped during a compaction, your message waited 5 minutes in silence and then went back
  in the prompt box. The mod now notices the drop at once, waits for the connection, compacts again and sends your
  message by itself. After 3 cut-off tries it sends the message to the full chat.
- Changed: when a chat cannot be compacted, your message is now sent to the full chat, with a notice. Before, it was put
  back in the prompt box, and in a chat that was not on screen that could lose it.
- Added: a held message is kept on disk. If Claude Code closes or the mod reloads during a compaction, the
  message is sent when the chat is next opened.
- Fixed: "your message is back in the prompt box" was shown even when the box had not taken it. The message is now kept
  and tried again. A draft you have typed meanwhile is no longer overwritten.
- Fixed: a second message you typed while a big chat was compacting was refused with "Prompt blocked by a hook" and could
  be lost. The app holds such a message and releases it just as the compaction ends; cache-clock then dropped it and
  still logged it as sent. The two now go in together, as one message, in the order you sent them.
- Added: while a message waits, a line above the prompt shows it, with the time and what it is waiting for.
- Fixed: the app can put a stopped message back in the prompt box, even twice, where it was easily sent again. The kept
  message is taken out of the box (a draft of yours stays), and the same message sent twice goes in once.
- Fixed: keep warm went silent while a question was waiting for your answer, so the cache went cold. This was behind
  every silence that could be traced (18 of 18). It now goes on while a tool is open.
- Fixed: a ping that answered after its 2-minute limit was counted as failed and sent again at once.
- Fixed: a turn that you had not started (a background task that ends) was taken for a keep-warm ping when one was out.
- Fixed: after `/clear` or `/resume` in the same window, a held message could be sent into the other chat. It now goes back
  in the prompt box, with a notice. The countdown and keep warm of the old chat end as well.
- Fixed: two messages sent within a second or two, before it was decided whether to compact: the first could be lost and the
  second sent twice.
- Fixed: a message kept for lack of a prompt box was written over by the next held one. Each now has its own file, and is
  offered again as soon as there is a box.
- Fixed: a message half handed over when the app closed could be sent a second time later; one that is already in the chat is
  recognised. A chat that cannot be read, or a switched-off mod, now means "offer it back", not "send it".
- Fixed: the same after "Send as is", or no answer, to the question whether to compact, when you had opened another chat
  while it was open.
- Fixed: turning the mod off while a message waited lost the message. It goes back in the prompt box; with no box to fill,
  the notice names the file that holds it.
- Fixed: a second tool in the same answer could set the keep-warm clock back to before the last ping.
- Fixed: a message sent while an earlier one was being handed over, or typed over a running turn, could pass it.
- Fixed: a compaction that ended late could leave the next one waiting without end.
- Added: buttons "Put it back in the box" and "Send it now" on a waiting message. After you take a message back or stop a
  compaction, Enter sends it without compacting again.
- Added: a held message that names files with `@` gets a line that says so, as the app does not attach them then.
- Fixed: a short draft that was also part of the held message was wiped from the prompt box.
- Fixed: keep warm still stopped after 3 pings when the connection was gone altogether. A 403 that is a real "no" is no longer
  taken for a network problem.
- Fixed: when the app never confirmed the held message (it can join two waiting messages into one turn), cache-clock
  went on treating the chat as compacting and dropped later messages. It now stops after 30 s.
- Fixed: the "does this start a new task?" check could hold your message for as long as the connection was down. It now
  waits 20 s at most.
- Changed: keep warm no longer stops after 3 failed pings when the network is the cause; it goes on while the cache is
  still warm.
- Fixed: after `/cacheclock demo`, a warm big chat counted as cold after 60 seconds and was compacted.
- Changed: the "compacting this big chat first" notice says how long it usually takes and that you do not need to send
  the message again.

### All mods
- Fixed: a mod loaded from a folder inside another `.claude` folder wrote its logs there instead of in your home folder.
- Fixed (brain-dump, cache-clock, compaction-keeper): when several chats wrote to the shared log at the same moment, a
  line could be lost.

### auto-reconnect 1.1.0
- Fixed: chats stopped by "Request blocked before it reached Anthropic's API" (some VPN exits) were left alone, because
  Claude Code reports this as a bad request. They are now waited out and resumed.
- Changed: checks go on for 12 hours (every 5 minutes after the first half hour) instead of 30 minutes, and resumes that
  keep failing lead to a 10-minute pause before the mod gives up.
- Added: a drop that was being waited out when Claude Code closed is picked up again within 2 hours.
- Fixed: a check that never answered ended the checking; a refused resume was not tried again; a message you sent in the
  first 3 seconds did not stop it, nor did one sent while the resume was being handed over; a late answer could still say
  "Resuming" after you had typed.
- Fixed: after `/clear` during a drop, or within 3 seconds of a failed turn, "continue" was sent into the new chat.
- Fixed: a command that starts no turn, such as `/keepwarm`, ended the waiting, and the chat stayed stopped.
- Fixed: a `/compact` cut off by the connection was followed by a stray "continue".

### brain-dump 1.0.2
- Fixed: when the app put your original message back over the finished brief, the brief was gone from the prompt box. It
  is now restored, unless you have started editing. What you type while the brief is being written stays, below it.
- Fixed: a model call that never answered held your message for good; it is now sent as you typed it.
- Fixed: an attachment that came back empty or in pieces without data could be saved broken; your message is now sent
  as is, with its attachments.

### compaction-keeper 1.0.2
- Fixed: instructions given with `/compact` were not counted, so the whole could pass the 10,000 characters Claude Code
  reads; the state file is now cut to make room for them.
- Added: a compaction that fails is written to the log.
- Changed: a fault in the hook that watches `/autocompact` now lets the command through by an explicit rule.

### Docs
- Added: install steps in the README of cache-clock, compaction-keeper and brain-dump.

## 2026-12-19 - cache-clock 1.0.2 and docs

### cache-clock 1.0.2
- Fixed: when compacting a big cold chat took longer than the 5-minute wait (seen at 5 min 16 s to
  5 min 25 s on a busy machine), cache-clock reported a failure and put your message back in the box
  even though the chat had compacted. A compaction that finishes after the wait now counts, and the
  held message is sent.
- Fixed: the "chat compacted (new size ...)" log line and the countdown now take the size the
  compaction reports; the app's own reading can still show the size from before the compaction.

### Docs

- README: warns that `claude plugin marketplace remove` also deletes the mods' saved settings, and
  points to `claude plugin disable` for switching a mod off.

## 2026-12-17 - first public release

### cache-clock 1.0.1
- Fixed: after a failed keep-warm ping whose retry came after the cache expired, the stop message
  said the cache "was already cold"; it now says a ping failed and the cache ran out before the retry.
- Fixed: a new chat no longer logs "transcript read failed" before its transcript file exists
  (only the helper's own "file not found" answer is quiet; a missing helper or Python is still logged).
- Fixed: a keep-warm log line that fails to write is retried once before it is reported lost.
- Changed: the tip under a big cold chat no longer names a command that only exists on the author's machine.

### compaction-keeper 1.0.1
- First public version: compaction instructions, after-compaction hand-back, optional early notice.

### auto-reconnect 1.0.1
- Fixed: logs go to the home folder also when the mod is loaded from a folder outside `~/.claude`.

### brain-dump 1.0.1
- Changed: the shaping instructions give built-in commands (/compact, /review) as examples of slash
  commands to copy exactly.
