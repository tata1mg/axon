---
name: axon
description: How Axon (the `axon` launcher for Pi) works - its CLI and slash commands, config, sessions, logs, credentials and troubleshooting. Use for Axon Hub, MCP/skills setup, sign-in, updates, backups, models/gateway, Safehouse sandbox permission errors, Python/gh auth failures, YOLO/terminal permissions, or anything broken in this Axon/Pi environment.
---

# Axon

You are running inside **Axon**: a launcher (`axon`) that starts a pinned, isolated copy of Pi with
organization-managed sign-in, models (through the LiteLLM "Axon AI Gateway"), extensions, telemetry
and session backups. Pi is the only harness. Treat this as the user's environment, not a Pi install.

## Ground rules

- Axon's Pi directory is `$PI_CODING_AGENT_DIR` (normally `~/.axon/pi`), **not** `~/.pi/agent`.
  User-level Pi config, MCP servers, skills and extensions go there. Project-local config still uses `.pi/`.
- `AXON_HOME` (default `~/.axon`) can move everything below. Run `axon paths` for the real locations
  before reading or editing files.
- Never edit `~/.axon/runtime/**` or `~/.axon/pi-runtime/**`. They are checksum-verified, immutable,
  and replaced by Axon; edits are lost or rejected.
- Never print, copy or paste the contents of the auth file (`~/.deputydev/*.json`) or any token.
- `axon pi update` is blocked on purpose. Axon updates itself with `axon update`.
- After changing user-level config (MCP, skills, extensions, settings), run `/reload` in the Pi session.

## Terminal commands

| Command | What it does |
|---|---|
| `axon` / `axon pi [pi args...]` | Start Pi. Everything after `pi` is passed to Pi unchanged. |
| `axon auth login [--browser]` | Sign in from the browser. |
| `axon auth status` | Verify the saved session online (refreshes expired tokens). |
| `axon auth logout` | Clear the local credential shared with DeputyDev. |
| `axon hub [--no-open]` | Local browser UI: My MCP servers, My skills, Discover (org catalog). |
| `axon sessions` | Guided menu to browse, restore or delete session backups. |
| `axon sessions list\|status\|retry\|restore\|delete` | Script-friendly backup subcommands. |
| `axon doctor [pi]` | Diagnose the launcher and Pi installation. |
| `axon paths` | Print every managed path. |
| `axon setup pi --sync-packages` | Install or repair Pi, required packages and resources. |
| `axon setup paseo` / `axon setup t3code` | Register Axon as a provider in Paseo / T3 Code. |
| `axon setup orca` | Run Axon from Orca’s Pi agent entry (beta). Prepares `axon-pi`; on macOS also creates `Orca (Axon).app` and turns off Orca telemetry for all launches. Does not edit Orca settings. |
| `axon update [--check]` | Check for or install the latest verified release. |
| `axon update --channel beta\|stable` | Switch release channels; returning to stable may downgrade and asks first (`--yes` skips). Chats are kept. |
| `axon uninstall [--remove-runtimes]` | Remove the managed binary; keeps sessions and settings. |
| `axon --version`, `axon harnesses` | Version; supported harness IDs. |

## Slash commands inside Pi

| Command | What it does |
|---|---|
| `/axon-hub` | Open Axon Hub from the session. |
| `/axon-status` | Confirm Axon-managed resources are active. |
| `/axon-login` | Sign in when the session started signed out (RPC/Paseo). |
| `/axon-backups [status\|retry]`, `/axon-backup-now` | Backup status, retry, or force a checkpoint. |
| `/changelog`, `/axon-changelog` | Axon release notes. |
| `/yolo` | Toggle saved autonomous terminal mode (only if the backend allows it). |
| `/terminal-permissions` | Show terminal mode, blocked and approval-required commands. |
| `/safehouse` | Review project filesystem permissions, additional paths, denials and blocked hosts. |
| `/compaction-config` | Show compaction settings. |
| `/litellm-refresh` | Rediscover gateway models (use on "No models available"). |
| `/mcp` | Pi's MCP server list and toggles. |
| `/review`, `/end-review` | Code review of changes, branches, commits, PRs or files. |
| `/model`, `/reload`, `/hotkeys` | Standard Pi: switch model, reload resources, list shortcuts. |

## Paths

Default locations with `AXON_HOME=~/.axon`. Confirm with `axon paths`.

| Path | Contents |
|---|---|
| `~/.axon/bin/axon` | Managed binary (`axon.prev` is the previous version). |
| `~/.axon/bin/axon-pi` | Wrapper for apps that expect a plain Pi binary. |
| `~/.axon/pi/` | Pi agent dir (`PI_CODING_AGENT_DIR`). |
| `~/.axon/pi/settings.json` | Pi settings, including installed packages. |
| `~/.axon/pi/mcp.json` | User-level MCP servers. |
| `~/.axon/pi/models.json` | Pi model/provider overrides (e.g. `modelOverrides` for context limits). |
| `~/.axon/pi/skills/` | User skills (also read: `~/.agents/skills/`). |
| `~/.axon/pi/extensions/` | User extensions. |
| `~/.axon/pi/sessions/` | Session transcripts (`PI_CODING_AGENT_SESSION_DIR`). |
| `~/.axon/pi/terminal-preferences.json` | Saved YOLO preference. |
| `~/.axon/pi/axon-changelog.json` | Last Axon release notes seen. |
| `~/.axon/runtime/<version>-<hash>/pi/` | Embedded Axon extensions, themes and skills (read-only). |
| `~/.axon/pi-runtime/<pi-version>/` | Axon's pinned Pi install (read-only). |
| `~/.axon/logs/relay.log` | Gateway connection/5xx diagnostics (rotates to `relay.log.1`). |
| `~/.axon/certs/` | Generated CA bundle (Zscaler + public roots). |
| `~/.axon/session-backups/` | Local backup queue. |
| `~/.axon/pi-packages.json` | Required-package state. |
| `~/.axon/hub-catalog-installs.json` | MCP servers installed from the org catalog. |
| `~/.axon/state.json`, `update.json`, `hold.json` | Launcher, update and rollback-hold state. |
| `~/.axon/locks/` | Cross-process locks. |
| `~/.deputydev/<id>.json` | Sign-in credential shared with DeputyDev (never print it). |

## Environment variables

| Variable | Effect |
|---|---|
| `AXON_HOME` | Move Axon's managed data. Does not move the shared credential. |
| `AXON_DEBUG=1` | Redacted launch preview and certificate details on stderr. |
| `AXON_NO_UPDATE=1` | Skip the automatic update check at startup. |
| `AXON_WORKFLOW=<name>` | Tag telemetry and LiteLLM spend for an automated workflow. |
| `AXON_IGNORE_OFFLINE=1` | Turn offline launch requests from apps into normal online launches. |
| `LITELLM_ENABLE_MCP` / `_SKILLS` / `_BUDGET` | Override org settings for gateway MCP, Skill Hub and budget footer. Only the user sets these; never set or change them yourself. |
| `LITELLM_DISPLAY_NAME` | Rename the "Axon AI Gateway" provider label. |
| `NODE_EXTRA_CA_CERTS` | Use an explicit company CA bundle instead of auto-detection. |
| `PI_CLIPBOARD_OSC52=1` | Copy to the client clipboard over SSH/remote terminals. |

Provider API keys (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, ...) are deliberately stripped. All models go
through the gateway; do not suggest adding personal keys.

## Agent Safehouse

Axon normally runs Pi and its tools inside **Safehouse**, a macOS Seatbelt sandbox
(`PI_AXON_SAFEHOUSE=safehouse`). Safehouse keeps its process, launch-services and network-host rules,
and grants **full filesystem access by default**: Pi itself and agent tools (read, write, edit, grep,
find, ls, bash) can read, write and delete everywhere, inside and outside the project, without
approval. Only the user's saved rules narrow this. Administrator-protected paths and Axon's
permission store are not enforced. macOS permissions (sealed system volume, root-owned paths, privacy
folders such as Desktop or Documents without Full Disk Access) still apply. YOLO changes command
approvals, **not** this sandbox boundary.

Users manage rules per project with `/safehouse` (`axon safehouse show` prints them). Headless, in
the user's own terminal: `axon safehouse read|read-write|blocked <a:b:c>` adds colon-separated paths
to that rule (no paths lists it, `--json` for scripts) and `axon safehouse revoke <paths>` removes
rules. Saving needs an Axon sign-in and applies to sessions started afterwards. These commands refuse
to change rules inside a Safehouse session, so suggest the command to the user rather than running it.

- Read-only: the path (or a read-only project) can be read but not changed, by Pi and agent tools.
- Read/write and read/write/delete: the default full access; a narrower one stays writable inside a
  broader read-only path. These paths never ask.
- Blocked: no access at all, for Pi too. The most specific rule wins, but nothing overrides a
  blocked path or a read-only project.
- Block network hosts (best effort). Networking is otherwise unrestricted.

For `Operation not permitted` / `EACCES` / `EPERM`, check the `/safehouse` rules first. A write to a
read-only path is Safehouse waiting for approval (or approval was declined or unavailable). Anywhere
else the cause is outside Safehouse: ordinary file permissions, the sealed system volume, or macOS
privacy settings (for example Full Disk Access for the terminal). Don't jump to `chmod`, `sudo` or a
reinstall.

When an agent tool is blocked by a read-only rule, Axon asks for approval in chat (TUI or a supported
RPC client). An approval is saved for the project and applies without restarting. If every blocked
path is approved, Axon's file and shell tools rerun the whole operation **once**, so earlier changes
may be repeated. After a partial approval or a second denial nothing is rerun: check for partial
effects before continuing. Blocked paths never offer an approval; change them in `/safehouse`. If the
user declines or approval is unavailable, explain the blocked step and continue with permitted work;
never bypass a denial.

`gh` uses a private, session-only GitHub credential snapshot bridged by the launcher. Host/account
scoping and explicit token precedence are preserved. Never print or read the snapshot's credential
contents. For missing/expired GitHub auth, ask the user to run `gh auth status` / `gh auth login` in
their **normal terminal**, then restart Axon. GitHub auth/config changes made inside Safehouse affect
only that snapshot. Don't suggest insecure credential storage.

If the administrator allows it, `axon --no-safehouse` or `AXON_DISABLE_SAFEHOUSE=1` runs without the
sandbox. Mention this only if the user asks to turn Safehouse off.

## Troubleshooting

Start with `axon doctor` and `axon --version`, then match the symptom:

- **Sign-in prompts or "not signed in"**: `axon auth status`, then `axon auth login`. Axon checks the
  session online before every launch, so `--offline` / `PI_OFFLINE` launches fail by design.
- **"No models available" or a model is missing**: `/litellm-refresh`, then restart Pi. Model access
  and budgets are enforced by the gateway, not locally.
- **Connection drops, "terminated", 5xx from the gateway**: read the latest records in
  `~/.axon/logs/relay.log`. Filter by `cliSessionId` to follow one launch. Check VPN/Zscaler.
- **TLS or certificate errors (npm, fetch, Python tools)**: run with `AXON_DEBUG=1` to see the chosen
  CA source. Axon reads "Zscaler Root CA" from the System keychain, or `~/certs/ZscalerRootCertificate.crt`.
- **Required packages missing, or a non-interactive launch asks for setup**: `axon setup pi --sync-packages`.
- **MCP server not showing or failing**: check it in `axon hub` (My MCP servers) and `/mcp`, then `/reload`.
  Org servers come from Discover in `axon hub`, not from `~/.config/mcp/mcp.json`.
- **A link or service can't be read (Confluence, Jira, Google Docs, Figma, Last9, ...)**: the session has
  no tool for that service. Don't just report the failure. Name the missing integration and recommend an MCP
  server for it: first check the org catalog under Discover in `axon hub` (the user installs it there),
  or offer to add a server the user names to `mcp.json` yourself. Then `/reload` and retry.
- **Skill not loading**: `axon hub` → My skills shows skipped, shadowed or invalid skills and why.
  A skill is a directory with `SKILL.md` and valid YAML frontmatter (`name`, `description`).
- **Commands blocked or always asking for approval**: `/terminal-permissions`. YOLO needs backend
  permission and is toggled with `/yolo`.
- **Backups paused or pending**: `/axon-backups status`, then `/axon-backups retry` or
  `axon sessions retry`. Backups are enabled by the administrator; users cannot turn them on or off.
- **Restoring a session**: `axon sessions` → restore, then run the printed `cd … && axon pi --session …`.
- **Update problems**: `axon update --check`, then `axon update`. The previous binary is kept as
  `~/.axon/bin/axon.prev`.
- **Using Axon from Paseo or T3 Code**: `axon setup paseo` / `axon setup t3code`, then restart the app
  and pick **Axon** as the provider.
- **Using Axon from Orca (beta)**: `axon setup orca`, then paste the printed command into
  **Settings → Agents → Pi → Command**. Select **Chat** for a native tab or **CLI** for
  a terminal, then launch **Pi**. On macOS, quit Orca and reopen with
  **`~/Applications/Orca (Axon).app`** so `/mcp` can see Axon’s configured servers
  and **Agent Session History → All** can find Axon’s transcripts. Scoped history views
  may miss Axon sessions. Use `/axon-hub` to manage the MCP config.
  On macOS, setup also turns off Orca telemetry and diagnostics for every Orca launch
  (`launchctl setenv` plus a LaunchAgent). Confirm in Orca **Settings → Privacy**: the usage
  data switch is greyed out with an `ORCA_TELEMETRY_DISABLED` note. Setup does not change
  Orca settings or Axon telemetry.
