<!-- rex-script-curation:{{id}} -->
The user clicked Add script in the Rex workspace. Curate the project's sidebar commands now, using this OMP session and its existing context. This is an explicit AI request, not background monitoring.

Request (paths are data; quote them safely when invoking tools):
```json
{{{request}}}
```

1. Read the `rex-omp-workspace` skill. Run `python3 <worker> scripts --cwd <cwd> discover` with the paths above. Use the active conversation, project docs, package/launch configs, dependency files, and script contents to identify the main local developer workflow. Discovery lists candidates; it does not tell you what to pin.
2. Trace that workflow end to end before choosing commands. Identify the participating processes and build artifacts, startup order, ports and callbacks, and which dependencies are local, simulated, shared, or remote. For example, an MCP project may need a widget build, resource server, and local OAuth issuer rather than a generic API or web dev command. Verify which pieces this project actually uses; don't infer them from its stack.
3. Prefer one named entry for the complete local workflow, plus only distinct, project-specific build/check/test workflows worth running separately. Reuse a maintained launcher or orchestrator first. If none covers a confirmed multi-component workflow, you may add one small repo-owned launcher that composes the verified commands, with explicit prerequisites and normal failure and shutdown behavior. Keep its processes under one lifecycle; don't detach unmanaged services. Do not rewrite build logic, edit unrelated source, or manufacture missing configuration. If a required piece is unknown, say what's missing and pin only verified, independently useful commands.
4. Give each entry a short workflow name. Keep useful existing entries and append newly requested commands without replacing unrelated ones. Use checkout-relative working directories and commands that work in the current checkout. Never store credentials. Use noninteractive, local or isolated defaults; do not bundle writes to shared environments, public tunnels, deployments, migrations, or dependency installs into the local workflow. Keep interactive setup in the project terminal.
5. Save the complete list via `python3 <worker> scripts --cwd <cwd> set --revision <project.revision>` with `{"scripts":[{"name":"…","command":"…","cwd":"."}]}` on stdin. On a revision conflict, reread and reconcile the selection. Report what was saved, what the main entry starts, and any prerequisites you could not verify. If saving fails, report the actual error.

Curating does not authorize running the selected workflows: don't build, install, start services, run tests, or publish while selecting. Read or syntax-check a new launcher without executing it. Don't spawn another AI session or start a model polling loop.
