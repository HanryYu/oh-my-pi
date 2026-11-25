---
name: rex-codex-workspace
description: Configure selected project commands or the workspace sidebar for a native Codex pane launched with rex-codex.
---

# Rex Codex workspace

Run `rex-codex` in the project's Rex terminal (or `rex-codex -C /path/to/checkout`). The native Codex UI stays in its pane. **Show Codex Workspace** in Rex's command palette reopens the sidebar; `q` in the sidebar hides it without stopping scripts or closing the project terminal.

For project script configuration, follow the shared Rex workspace skill at `${XDG_CONFIG_HOME:-$HOME/.config}/rex/rex-agent-workspace/skills/rex-omp-workspace/SKILL.md`, especially **Curate before configuring**. Use this worker for `scripts discover`, `list`, and revision-checked `set`:

```sh
worker="${XDG_CONFIG_HOME:-$HOME/.config}/rex/rex-agent-workspace/worker.py"
python3 "$worker" scripts --cwd "$PWD" discover
```

Use the actual Codex checkout for `--cwd`. Scripts share the same settings across Codex, OMP and AGY and across linked worktrees of the same repository. Save repository-relative working directories and commands; do not start a service or build just to discover or save it. Do not replace unrelated commands.

Set a default width for new Codex panes with `REX_WORKSPACE_WIDTH=15..35` (default 20). To change an existing pane, use its own local Rex session and block:

```sh
session=$(rex whoami --json | jq -er '.session_id')
printf '%s\n' '{"type":"set-width","width":25}' |
  python3 "$worker" request --session "$session" --anchor "$REX_BLOCK" --provider codex --view panel
```

Do not start a second Codex session or submit a prompt to show, hide, or resize the workspace.
