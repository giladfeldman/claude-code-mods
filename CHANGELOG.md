# Changelog

All notable changes, per mod. Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## 2026-12-19 - docs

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
