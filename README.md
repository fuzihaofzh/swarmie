<div align="center">

# swarmie

### An LLM-agent-oriented Terminal

Manage Claude Code, Codex, Gemini CLI, Oh My Pi — or any terminal program — across multiple machines from a single browser tab.
Browser · Desktop App · Mobile · Multi-server

[![npm](https://img.shields.io/npm/v/swarmie)](https://www.npmjs.com/package/swarmie)
[![GitHub](https://img.shields.io/github/stars/fuzihaofzh/swarmie?style=social)](https://github.com/fuzihaofzh/swarmie)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

![swarmie hero](https://raw.githubusercontent.com/fuzihaofzh/swarmie/main/docs/hero.png)

</div>

## Why swarmie?

Terminal-based AI agents are powerful, but managing many of them across machines and workspaces is painful. swarmie is an agent-oriented terminal purpose-built for LLM coding agents — think tmux, but designed around the workflow of running, monitoring, and steering multiple AI agents at once.

- **Access from anywhere** — Phone, tablet, another laptop. If it has a browser, you're in.
- **Aggregate multiple machines** — Connect remote servers to a single dashboard. No SSH juggling.
- **One-click auto-approve** — Toggle the switch on any tab to auto-accept agent prompts. Let your agents run hands-free.
- **Agent status at a glance** — See which agents are running, thinking, or waiting for input — right in the tab icon.
- **Works with everything** — Claude Code, Codex, Gemini CLI, Oh My Pi, Aider, or plain `bash`. If it runs in a terminal, it works.
- **Inline images** — Screenshots and diagrams drawn with iTerm2 (OSC 1337), Kitty or Sixel graphics render in the browser pane instead of leaving blank rows.
- **Cmd/Ctrl+click links** — URLs and file paths in terminal output (`src/App.tsx:42`) open in a browser tab or the OS default app, like iTerm.
- **Zero config** — `npm install -g swarmie && swarmie`. That's it.

## Install

**CLI (npm, Windows / macOS / Linux)**

```bash
npm install -g swarmie
```

**Desktop App (macOS)**

```bash
# Build the Electron app
./desktop/build-electron.sh

# Run it
open dist/electron/Swarmie-darwin-*/Swarmie.app
```

## Quick Start

```bash
# Opens a web dashboard at http://localhost:3200
swarmie
```

The same command starts Swarmie on Windows, macOS and Linux. Windows selects
PowerShell 7 when available, falling back to Windows PowerShell 5.1;
macOS/Linux use the server's `SHELL`, falling back to bash.
See [Windows / PowerShell details](docs/windows.md) for native terminal checks.

![swarmie screenshot](https://raw.githubusercontent.com/fuzihaofzh/swarmie/main/docs/screenshot-dark.png)

Multiple swarmie processes auto-discover each other and aggregate into one dashboard:

```bash
swarmie                               # Terminal 1
swarmie                               # Terminal 2 — appears in the same dashboard
```

## Multi-Server

Run swarmie on a remote machine, connect from your local dashboard. Sessions from all machines appear side by side.

```bash
# Remote server (SSH tunnel: keep the service bound to loopback)
swarmie --password 'use-a-long-unique-password'

# On your computer, forward a local port to the remote service
ssh -N -L 43200:127.0.0.1:3200 user@remote-host

# Local browser → open drawer (☰) → add http://localhost:43200 + password
```

Bare remote addresses default to HTTPS; localhost addresses default to HTTP.
For HTTPS hosting, bind Swarmie to loopback behind an HTTPS reverse proxy, set
`SWARMIE_TRUST_LOCAL_PROXY=1`, and have the proxy overwrite `X-Forwarded-Proto`,
`X-Forwarded-Host`, and `X-Forwarded-For` with the verified request values. Only
loopback proxy peers are trusted. Do not expose the backend port publicly.

If an encrypted VPN already protects the connection, you can explicitly enable
HTTP with `SWARMIE_ALLOW_INSECURE_HTTP=1 swarmie --host <VPN-IP> --password
'use-a-long-unique-password'` and enter the full `http://` URL in the dashboard.
This option does not encrypt traffic itself. Remote HTTP is otherwise rejected.

### Authentication and upgrades

- First-time setup requires the one-time key printed in the server terminal.
  New passwords (including `--password`) require at least 12 characters, up to 1024 bytes.
- Existing stored passwords still work and migrate to salted scrypt on successful
  login. Change an old weak password using **Change Password**.
- Each login gets an independent random token valid for 24 hours. Restarting the
  server invalidates all logins. Old hash-based cookies/tokens cannot be reused.
- Changing the password revokes every login and closes its WebSockets immediately;
  **Sign out** revokes the current login. Remote connections show **Sign in** when
  reauthentication is needed; entering the same server again replaces its token.
- Instances sharing a configuration check password changes before accepting requests
  or WebSocket input, and check every 500 ms to revoke idle connections. Invalid or
  missing credentials fail closed. Concurrent password updates cannot overwrite each other.
- Remote dashboards use explicit tokens. Cookies are accepted only from the same
  origin, and cross-origin responses never allow credentialed cookie access.
- Login, setup, and password changes share a budget of 10 attempts per address per
  15 minutes, with a global limit and bounded password-verification concurrency.
- On POSIX systems, the configuration directory and file are restricted to `700`
  and `600`. Unreadable or corrupt configuration fails closed instead of reopening setup.
- New recordings use unique filenames confined to the configured recording directory
  and POSIX file permissions `600`; newly created recording directories use `700`.
  Display names are preserved in recording headers. Existing recordings are not migrated.

## Supported Agents

| Agent | Status |
|:------|:-------|
| [Claude Code](https://github.com/anthropics/claude-code) | Auto-detected |
| [OpenAI Codex CLI](https://github.com/openai/codex) | Auto-detected |
| [Gemini CLI](https://github.com/google-gemini/gemini-cli) | Auto-detected |
| [Oh My Pi (OMP)](https://github.com/can1357/oh-my-pi) | Auto-detected |
| Any CLI program | Works |

Launch OMP with `swarmie omp`, or pass OMP options after `--`, for example
`swarmie omp -- --help`. You can also select
**OMP (Oh My Pi)** in Settings → New Agent Tool. The `omp` executable must be
installed on the server running the session.

## CLI Options

```
swarmie [command] [options] [-- tool-args...]
```

| Option | Default | Description |
|:-------|:--------|:------------|
| `--port <n>` | `3200` | Dashboard port |
| `--host <addr>` | `127.0.0.1` | Listen address (`0.0.0.0` for network access) |
| `--password <pw>` | — | Require password for dashboard access |
| `--no-restore` | — | Start without the sessions of the previous server |
| `--record` | — | Record session to JSONL |
| `--no-web` | — | Disable the web dashboard |

## Restart Recovery

Sessions the dashboard started come back when the server restarts on the same port, with their
name, tags, settings and directory. Processes themselves do not survive, so swarmie starts them again:

- Claude Code, Codex and OMP reopen the same conversation when it can be identified.
- Plain `ssh host` and `tmux attach` reconnect.
- Any other command is typed at the prompt but **not** run; press Enter if you want it.

The state is in `~/.swarmie/sessions-<port>.json` (readable only by you). A server older than this
feature does not write it. Run `swarmie ctl snapshot --port 3200` right before stopping such a server.

## Agents Working Together

Inside a swarmie session, an agent (or you) can work with the others:

```bash
swarmie ctl list
swarmie ctl start claude --cwd ../api --name reviewer --prompt "Review the last commit" --wait
swarmie ctl prompt reviewer "Now check the tests" --wait
swarmie ctl read reviewer --lines 200
swarmie ctl stop reviewer
```

To teach Claude Code about it: `mkdir -p ~/.claude/skills/swarmie && swarmie ctl skill > ~/.claude/skills/swarmie/SKILL.md`.

Messages say which session sent them. A session cannot answer another agent's permission dialog,
type into a shell, write over your draft, or stop a session it did not start. It can read every
session's screen, so set `SWARMIE_AGENT_API=0` when starting swarmie if you do not want this.

## Architecture

```
swarmie claude     swarmie codex     swarmie (shell)     Remote server
     │                  │                  │                  │
  PTY adapter        PTY adapter       PTY adapter      WebSocket (WS)
     │                  │                  │                  │
     └──── IPC (Unix Socket) ────┬─────────┘                 │
                                 │                           │
                          Coordinator ───────────────────────┘
                                 │
                      Fastify (HTTP + WS)
                      ┌────────┼────────┐
                  Browser   Desktop App  Mobile
              (React + xterm.js) (Electron) (Touch UI)
```

First swarmie process becomes the **coordinator** — it owns the web server and IPC socket. Subsequent processes register their sessions via IPC automatically.

## Development

From a source checkout, use the same commands on all three platforms:

```bash
npm ci
npm run build          # TypeScript + Vite
npm start              # Dashboard at http://127.0.0.1:3200
npm test               # Vitest
```

CI gate entry for multi-agent verification:

```bash
bash scripts/ci-test-gate.sh
```

See `docs/test-gate-ci.md` for reusable test-agent evidence workflow.

Agent status rules are active by default, with legacy and shadow modes available for diagnostics. See
[`docs/agent-state-detection.md`](docs/agent-state-detection.md) for detection
modes, rule authoring, and the state Explain API.

## License

MIT
