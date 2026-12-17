# Contributing

Thank you for helping. Bug reports, fixes and new tests are all welcome.

## Run the tests

Each mod has its own tests, run by Claude Code itself (no Node or npm install needed):

```
claude plugin test plugins/cache-clock
claude plugin test plugins/compaction-keeper
claude plugin test plugins/auto-reconnect
claude plugin test plugins/brain-dump
claude plugin validate plugins/<mod>
```

The tests never touch your real home folder, settings or network: every file, clock and model call
is mocked. cache-clock's tests simulate hours of clock time and take a few minutes; run them on an
idle machine.

## Try a change in your own Claude Code

```
claude plugin marketplace add <path-to-your-clone>
claude plugin install <mod>@claude-code-mods
```

Then `/reload-plugins` in an open chat. Each mod logs to `~/.claude/mods-logs/`.

## Pull requests

- One change per pull request, with a test that fails before the change and passes after it.
- Bump the mod's version in its `.claude-plugin/plugin.json` and in `.claude-plugin/marketplace.json`,
  and add a line to [CHANGELOG.md](CHANGELOG.md).
- Keep personal paths, user names and logs out of code, tests and fixtures; use neutral examples
  such as `C:/Users/tester`.
- There is no hosted CI: please run the tests above locally and say in the pull request that they pass.

By contributing you agree that your contribution is licensed under the GNU Affero General Public
License v3.0 only (AGPL-3.0-only), the licence of this repository.
