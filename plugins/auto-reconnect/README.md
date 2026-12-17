# auto-reconnect

Resumes a Claude Code session by itself after the connection to the API drops, for example
while a VPN reconnects or a laptop joins a new Wi-Fi network.

## What it does

When a turn of the main chat ends on a network, connection or certificate error, the mod:

1. shows "Connection lost" in the status line;
2. checks whether the API is reachable again with a tiny request (one short Haiku call asking
   for "OK") after 5, 10 and 20 seconds, then every 30 seconds;
3. once the API answers, sends the session one prompt: *"The connection to the API dropped
   (network or VPN change) and is back now. Continue exactly where you left off."*

Every open session does this on its own.

It **never** acts on:
- authentication, billing, rate-limit, bad-request or output-length errors (a network change
  cannot fix those);
- a failure inside a subagent (its parent turn handles it).

It stops:
- as soon as you type your own message;
- after 30 minutes without the API answering (with a notice);
- after 3 resumes that each fail again within 3 minutes (with a notice), so it can never loop.

If a turn ends in error and Claude Code does not report why within 3 seconds, the mod treats it
as a possible network drop and starts checking anyway. Claude Code's own built-in retries are
logged but left alone.

## Install

In Claude Code:

```
/plugin marketplace add giladfeldman/claude-code-mods
/plugin install auto-reconnect@claude-code-mods
```

Then `/reload-plugins` in any chat that was already open.

Needs a Claude Code version with mod support (2.1.287 or newer).

## Cost and privacy

Each check is one very small Haiku request sent through your own Claude Code session (a few
tokens). A 30-minute outage costs about 60 such checks. Nothing is sent anywhere else.

## Logs

One file per session: `~/.claude/mods-logs/auto-reconnect-<session id>.log`, keeping the last
300 lines. It records when the mod loaded, each of Claude Code's own retries, failed turns,
checks and resumes. Useful when reporting an issue.

## Tests

```
claude plugin test <this folder>
```

16 tests: where the log goes, which errors count as network drops, the back-off timing, resume once the API answers,
no action on auth or subagent failures, your own message stops it, the 30-minute cap, the
give-up after 3 quick refails, and a refused resume being reported.

## Licence

AGPL-3.0-only. Copyright (c) 2026 Gilad Feldman.
