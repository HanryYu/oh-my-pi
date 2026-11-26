---
name: rex-omp-workspace
description: Use for the rex-omp right-hand workspace sidebar, project scripts, or setting up project dev, start, build, and editor commands in Rex.
---

# Rex OMP workspace

Read `skill://rex` first and follow its installed-CLI guidance. Use that skill for Rex session, tab, pane, host, and client operations. This skill covers the native rex-omp workspace and its project-command interface.

## Keep the native workspace

Rust/Ratatui renders the resident project sidebar, Git diff and task-log panes using the Rex terminal theme. The installed `tui-entry` sends `panel`, `diff` and `task` to the same `rex-workspace-panel` binary, preserving the existing arguments and workspace request protocol for OMP, Codex and AGY. Cargo is needed only during installation or updates, when one build produces all three views. Retained runtimes preserve their original dispatch on rollback: sources with legacy `tui/main.ts` keep either the Rust sidebar with Bun previews or their older Bun-only entry. OMP itself still uses its private Bun. Lua still owns Rex placement and focus. The left pane stays the native OMP conversation. The right sidebar defaults to 20% of the tab and shows project information and agents belonging to the current user task. The lower-right agent detail still uses the native read-only OMP renderer.

Workspace tab selection changes the owning Rex client's selected tab only. Do not activate the macOS application, broadcast selection to other clients, or change Remote Control permissions. Show client errors instead of bypassing them.

Show and hide the sidebar with the workspace request interface below. Neither action should stop development services. Do not close service panes, kill processes, or restart Rex to hide or refresh the sidebar. Installation updates must also leave existing services alone.

In Rex's command palette, choose **Show OMP Workspace** from the OMP conversation. This opens the sidebar without sending a prompt to OMP.

The workspace observer does not need model calls. Do not add a model loop or repeatedly capture screens to keep agents, project status, or service information current. Inspect only what the user's task needs.

**Add script** explicitly asks this OMP session's AI to inspect and curate commands. It consumes tokens only for that user-requested work; it does not create another conversation or enable background AI polling. Busy sessions queue the request after their current task. Older running OMP sessions need a new `rex-omp` conversation for this native action.

## Curate before configuring

Project-script discovery reads existing `package.json` scripts and lockfiles, `.claude/launch.json`, `Makefile`, `justfile`, and script files at the project/package root and under `scripts/`, `script/`, `bin/`, and `tools/` (up to three directory levels). It skips symlinks, hidden/generated/dependency directories and reports scan limits. Root shell scripts, workflow-named scripts, executable scripts, and conventional script-directory entries are discovered without running them. TypeScript files need a declared shebang; do not choose a runner merely because it is installed. Discovery must not execute repository commands, install dependencies, start services, or evaluate build files as a way to list commands.

Start from the current task and the project's own docs and configuration. Trace the main local workflow across its services, clients, generated assets, dependencies, ports, callbacks, and data environment. Distinguish local fixtures from shared or remote services. Check package managers, entry points, arguments, and prerequisites on the project host. A meaningful workflow may be a single service, or require several cooperating processes with an ordered build step.

Pin the complete local workflow ahead of its individual steps. Prefer the existing package, Make, Just, launch, or orchestration entry point. If a verified multi-component workflow has no adequate launcher, Add script may create one small repo-owned script composing the existing commands. Use their real working directories, keep the process lifecycle attached to the launcher, and propagate failures and shutdown. Do not duplicate build logic, invent missing configuration, or edit unrelated code. If a dependency or safe mode cannot be established, report the gap rather than wiring an unsafe fallback.

Keep useful existing workflows and append newly requested commands without replacing unrelated entries. Use short names that describe the outcome. Reading files or syntax-checking a new launcher is allowed; never run service, build, install, or test commands just to curate the sidebar.

Candidate discovery follows file additions/removals and content/interpreter changes invalidate old execution IDs. It does not automatically pin new files. Legacy private commands remain available as review candidates, not automatic sidebar selections. A file entry does not establish that its arguments, credentials or interactive input are optional.

When the user asks to configure a workflow, inspect and reconcile the complete selected list. Keep important existing choices unless the project evidence requires changing them. Discovery, selection and saving remain separate from execution.

Commands run on the host containing the project. A remote terminal editor runs remotely. A remote GUI launcher does not open an editor on the user's local Mac. Use the Rex host guidance when the project is elsewhere, and describe the actual host rather than silently falling back to this machine.

Do not write credentials, tokens, or secret environment values into saved commands. Report missing configuration instead. Discovery or saving alone never authorizes execution. Execute only for the requested task, its necessary verification, or an explicit Run confirmation; never start a server, publish, or commit merely to populate the sidebar.

## Inspect and replace the shared selection

Find the absolute filesystem path of this loaded `SKILL.md` from the skill read result. Set `skill_dir` to its containing directory, not to a user-wide skill directory or a mutable deployment symlink. Resolve the worker relative to this skill's immutable runtime source:

```sh
module_dir=$(cd -- "$skill_dir/../.." && pwd -P) || exit
worker="$module_dir/worker.py"
project_dir="$PWD" # Use the actual absolute project directory on this host.
python3 "$worker" scripts --cwd "$project_dir" list
```

`list` returns only selected `scripts`, `errors`, and `project` metadata. Use `discover` to inspect all static and legacy `candidates` together with the current selection:

```sh
python3 "$worker" scripts --cwd "$project_dir" discover
```

Read `errors`, inspect the actual files, and take `project.revision` from this result. Save the complete AI-selected list, not an append-only inventory:

```sh
python3 "$worker" scripts --cwd "$project_dir" set --revision "$revision" <<'JSON'
{"scripts":[{"name":"Build","command":"./scripts/build.sh","cwd":"."}]}
JSON
```

The example is a schema illustration, not a command to assume exists. Use only verified project commands. `cwd` is relative to the current checkout root; do not embed checkout-specific absolute paths or secrets. Saving never executes a command or changes project manifests.

Configuration is private, versioned and keyed by the canonical Git common directory. All worktrees of the same repository read the same selection; commands execute in the current checkout, never another worktree. Non-Git projects use their directory identity. A revision conflict means another worktree changed the selection: discover again and reconcile before saving. Do not blindly overwrite it. Legacy configuration files are preserved for review.

Detected GUI editors already have an **Open in …** action; do not save a duplicate launcher. Terminal editors such as `nvim` need an interactive project terminal. Never save them as background scripts: project scripts have no interactive standard input.

## Explicit workspace actions

These requests need an active workspace matching the Rex session and main OMP anchor. Use the actual inherited IDs for "here", or resolve the user's named target using `skill://rex` guidance. Send one JSON object on standard input:

```sh
printf '%s\n' '{"type":"show"}' |
  python3 "$worker" request --session "$REX_SESSION" \
    --anchor "$REX_BLOCK" --view panel

printf '%s\n' '{"type":"hide"}' |
  python3 "$worker" request --session "$REX_SESSION" \
    --anchor "$REX_BLOCK" --view panel
```

After an explicit request to run a particular command, take its exact `id` from `scripts ... list`, put it in `script_id`, and send:

```sh
jq -nc --arg id "$script_id" '{type:"run-script",id:$id}' |
  python3 "$worker" request --session "$REX_SESSION" \
    --anchor "$REX_BLOCK" --view panel
```

Running selected scripts appear in the sidebar's bottom task list. Click one or select it with the keyboard and press Enter to open its real task details in a floating view bound to the same workspace tab. The equivalent panel request is `{"type":"open-task","id":"<running-script-id>"}` through the same request interface. IDs are checked against the current selection and its live `ProjectState` child process; an exited, changed, or foreign script cannot be opened as a running task.

The task view shows the script name, command, working directory, PID and recent combined stdout/stderr. It follows the log by default; use arrows, Page Up/Down or the mouse wheel to scroll, Home for command/path details, and End to resume following. Escape or `q` closes only the view, never the script. An already-open view keeps the exit status and output after completion. Logs remain at the displayed private log path after closing the view; the viewer reads only a bounded recent tail and never polls terminal captures. Re-running a script does not replace an already-open invocation's details. Observer restart does not adopt old processes or recover a running-task list.

To open a project terminal when requested:

```sh
printf '%s\n' '{"type":"open-terminal"}' |
  python3 "$worker" request --session "$REX_SESSION" \
    --anchor "$REX_BLOCK" --view panel
```

The terminal opens below the conversation, occupies one sixth of its column, and starts in the conversation's working directory. Selecting Terminal again focuses the existing pane; hiding the sidebar does not close it. For a detected GUI editor, use `{"type":"open-editor"}` through the same request interface.

To set the sidebar width on an existing conversation, send `{"type":"set-width","width":20}` through the same request interface. Width is an integer percentage from 15 to 35. This saves a workspace override, applies the actual Rex split, and survives observer restart without restarting the conversation or its agents. On a native layout event, the controller corrects a managed border that Rex reset to about 50/50. Other manually dragged widths are left alone; an explicit show restores the configured width.

Read the response and report failures. After a timeout, inspect existing state before retrying so a successful first request does not create duplicate terminals or services. A launch acknowledgement alone does not prove that a server is ready or a build passed. Verify only when the task calls for it, using the returned target and the installed Rex CLI guidance.

## Open paths on their source host

New managed Rex sessions emit `rex-omp-file:` path links bound to their Rex session and pane. The macOS receiver locates that exact source among registered Rex hosts. A remote file opens in a new tab with restricted read-only Vim; a remote directory opens its host account's interactive login shell there. Local paths retain normal system opening. No local file copy is created, and opening a path does not call a model.

Keep this host binding. Never check a remote path on this Mac and use a local namesake as a fallback, connect to an arbitrary URL-supplied host, execute the target as a program, or change Rex's Remote Control/custom-link safety settings. Tab selection goes only to the source pane's owning app and must report a refusal.

The installer registers only the dedicated protocol, not `file:`. Existing `file://` output and older immutable sessions remain unchanged; new `rex-omp` sessions generate the new links. Preserve explicit `PI_LINK_SCHEME`/`PI_LINK_HOST` overrides. The background receiver stays tied to a retained runtime so rollback does not turn a path URL into a model prompt.

Project-script discovery is not Claude Desktop's embedded Browser, automatic verification, or full `autoPort` implementation. Do not claim those capabilities or silently add browser automation, port rewriting, or verification loops.
