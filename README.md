# claude-code-mods

Four mods for [Claude Code](https://code.claude.com) that make long working sessions cheaper and
safer: a cache countdown with keep-warm, better compaction summaries, automatic resume after a
network drop, and a helper that turns a long spoken first message into a clear brief.

| Mod | What it does |
|-----|--------------|
| [cache-clock](plugins/cache-clock/README.md) | Counts down until the chat's prompt cache goes cold, keeps it warm on request or automatically, and compacts a big cold chat before new work goes in |
| [compaction-keeper](plugins/compaction-keeper/README.md) | Tells every compaction's summariser what to keep (goal, decisions, verified work, next steps, your plan file), tells Claude afterwards that the chat was compacted, and can warn Claude before an automatic compaction |
| [auto-reconnect](plugins/auto-reconnect/README.md) | Resumes a session by itself after a network, VPN or certificate drop |
| [brain-dump](plugins/brain-dump/README.md) | Offers to shape a long, loose first prompt into a four-part brief, asking up to three gap questions first |

Each mod is independent: install only the ones you want.

## Install

Needs Claude Code with mod support (2.1.287 or newer). cache-clock also needs Python on the PATH
as `python`.

In Claude Code:

```
/plugin marketplace add giladfeldman/claude-code-mods
/plugin install cache-clock@claude-code-mods
/plugin install compaction-keeper@claude-code-mods
/plugin install auto-reconnect@claude-code-mods
/plugin install brain-dump@claude-code-mods
```

Then type `/reload-plugins` in any chat that was already open. From a terminal, the same works as
`claude plugin marketplace add giladfeldman/claude-code-mods` and
`claude plugin install <mod>@claude-code-mods`.

## Update

```
claude plugin marketplace update claude-code-mods
claude plugin update <mod>@claude-code-mods
```

## Uninstall

```
claude plugin uninstall <mod>@claude-code-mods
claude plugin marketplace remove claude-code-mods
```

**Before `marketplace remove`, back up `~/.claude/settings.json`.** Removing the marketplace also
deletes the saved settings of every mod that came from it (the `pluginConfigs` entries, for example
compaction-keeper's notice size). Installing again does not bring them back. If you only want to
switch a mod off, use `claude plugin disable <mod>@claude-code-mods` instead: it keeps your settings.

The mods write logs under `~/.claude/mods-logs/`. brain-dump keeps pasted attachments in
`~/.claude/mods-logs/brain-dump-attachments/`; cache-clock keeps a message it holds during
compaction, with its attachments, in `~/.claude/cache-clock-held/` (the message until it is sent or back
in the prompt box; saved attachments, and any message file left behind, are removed the next time it saves an
attachment, after 7 and 90 days). On/off and hide
switches live in `~/.claude/mods/switches.json`. Uninstalling
leaves these files; delete them by hand if you want them gone.

## What leaves your machine

Nothing goes to the author or to any third party. The mods call Claude only through your own
Claude Code session (for example a keep-warm ping, or a tiny "are we back online?" check), billed
like any other use of your plan. Each mod's README states exactly what it sends.

## Known issues

- cache-clock's tests simulate hours of clock time, and Claude Code runs a mod's test files in
  parallel. On a machine that is already busy they can run past their time limits; re-run them when
  the machine is idle.
- brain-dump cannot fill the prompt box in sessions driven from a phone or another remote client;
  it then sends your message as you wrote it.

## Reporting a problem

Open an issue at <https://github.com/giladfeldman/claude-code-mods/issues>. Please include your
Claude Code version (`claude --version`), the mod and its version, and the last lines of its log
from `~/.claude/mods-logs/`. Logs can contain session ids and folder names: read them before you
paste, and remove anything private. Security problems: see [SECURITY.md](SECURITY.md).

## Development

See [CONTRIBUTING.md](CONTRIBUTING.md). Every mod has tests: `claude plugin test plugins/<mod>`.

## Origins

brain-dump and cache-clock are independent clean-room implementations of ideas popularised by
Ben AI (https://www.benai.co); no code from other mods was used. compaction-keeper follows
Claude Code's documented PreCompact and PostCompact hooks.

<!-- license-citation:start -->
## License and citation

Copyright (C) 2026 Gilad Feldman.

This software is licensed under the [GNU Affero General Public License v3.0](LICENSE) (AGPL-3.0-only). You may use, study, modify and share it, including for commercial purposes, provided that the complete source code of any modified version is published under the same licence - including when the modified version is offered as a hosted online service.

**Commercial licences** without these conditions are available from the author: Gilad Feldman (https://orcid.org/0000-0003-2812-6599).

**How to cite.** If you use this software in research, please cite it. GitHub's *Cite this repository* button (from [CITATION.cff](CITATION.cff)) gives APA and BibTeX. In APA style:

> Feldman, G. (2026). *claude-code-mods* [Computer software]. https://github.com/giladfeldman/claude-code-mods

<!-- license-citation:end -->
