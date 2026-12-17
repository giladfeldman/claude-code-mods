# Security

Please report a security problem privately, through GitHub's **Report a vulnerability** button on the
[Security tab](https://github.com/giladfeldman/claude-code-mods/security) of this repository, not in a
public issue.

Supported versions: the latest version of each mod in `.claude-plugin/marketplace.json`.

What the mods can do on your machine: they run inside Claude Code with the permissions Claude Code
grants mods. cache-clock runs two small Python scripts from its own `bin/` folder (one reads the
current chat's transcript, read-only; one appends lines to its log). No mod opens a network
connection of its own; model calls go through your Claude Code session.

Updates are not signed separately: Claude Code fetches the mods from this GitHub repository when
you run `claude plugin marketplace update`.
