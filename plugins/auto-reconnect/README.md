# auto-reconnect

Resumes a Claude Code session by itself after the connection to the API drops, for example
while a VPN reconnects or a laptop joins a new Wi-Fi network.

## What it does

When a turn of the main chat ends on a network, connection or certificate error, on a server error or overload,
or because the network it goes
through is not allowed ("Request blocked before it reached Anthropic's API", typical for some VPN exits), the mod:

1. shows "Connection lost" in the status line;
2. checks whether the API is reachable again with a tiny request (one short Haiku call asking
   for "OK") after 5, 10 and 20 seconds, then every 30 seconds, and every 5 minutes after half an hour;
3. once the API answers, sends the session one prompt: *"The connection to the API dropped
   (network or VPN change) and is back now. Continue exactly where you left off."*

Every open session does this on its own.

It **never** acts on:
- authentication, billing, rate-limit, bad-request or output-length errors (a network change
  cannot fix those). The exception is a refusal of the network itself ("Request blocked before it reached Anthropic's
  API", or a plain "403 Forbidden"), which Claude Code may report as a bad request or a sign-in failure;
- a failure inside a subagent (its parent turn handles it);
- a `/compact` that fails: nothing was being worked on, so there is nothing to continue.

It stops:
- as soon as you send your own message or run a command that starts a turn;
- when another chat is opened in the same window (`/clear`, `/resume`);
- after 12 hours without the API answering (with a notice);
- when resumes keep failing: after 3 that each fail again within 3 minutes it waits 10 minutes between tries, and
  after 3 of those it gives up (with a notice), so it can never loop.

If Claude Code refuses the resume, it is tried twice more. If Claude Code is closed during a drop and the chat is
opened again within 2 hours, the mod picks up where it was.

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
tokens). A 30-minute outage takes about 60 such checks, each further hour 12. Checks that get no
answer use no tokens. Nothing is sent anywhere else.

## Logs

One file per session: `~/.claude/mods-logs/auto-reconnect-<session id>.log`, keeping the last
300 lines. It records when the mod loaded, each of Claude Code's own retries, failed turns,
checks and resumes. Useful when reporting an issue.
While a drop is being waited out, a small `auto-reconnect-pending-<session id>.json` in the same folder notes when it
began.

## Tests

```
claude plugin test <this folder>
```

They cover where the log goes, which errors count as network drops, the timing of the checks, and one test for each
way a drop, a slow or refused answer, a restart, your own message or another mod can meet the retry loop.

## Licence

AGPL-3.0-only. Copyright (c) 2026 Gilad Feldman.
