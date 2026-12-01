# SSH Tunnel Manager

[中文文档](README.md)

A **zero-dependency**, cross-platform (**Windows / macOS / Linux**) SSH local port-forwarding daemon with auto-reconnect, port conflict attribution, application-layer health probing, and a modern web control dashboard.

## Features

- **Cross-Platform, Zero Dependencies**: Pure Node.js (≥ 18) implementation wrapping native `ssh -N -L`. Uses native socket & process inspection on each OS (`netstat`/`taskkill` on Windows, `lsof`/`netstat`/`ps` on macOS, `ss`/`lsof`/`netstat`/`ps` on Linux) plus Unix process-group cleanup.
- **Live Port Management**: Add, edit, pause/resume, and remove port forwarding rules at runtime via the Web UI or CLI, persisted atomically to `config.json` with graceful SSH reload.
- **Zero-Friction First Run**: Starts cleanly even without `config.json`; configure your target SSH host (with autocomplete from `~/.ssh/config`), bind address, and probe mode directly in the dashboard.
- **Resilient Keepalive & Conflict Isolation**:
  - Protocol keepalives (`ServerAliveInterval`, `ServerAliveCountMax`, `TCPKeepAlive`).
  - Exponential backoff reconnect (`2s → 5s → 10s → 20s → 30s → 60s`).
  - Owner-PID verification ensures local traffic hits our managed `ssh` child process.
  - `ExitOnForwardFailure=no` isolates single-port conflicts—other ports stay online and conflicted ports are automatically reclaimed once freed.
- **Modern Web Dashboard**: Light/dark themes, flicker-free 3s polling, quick-add form, per-row enable switches, HTTP/TCP probing, event filtering, and diagnostics.

## Quick Start

Requires [Node.js](https://nodejs.org/) ≥ 18 and OpenSSH (`ssh`).

```bash
git clone https://github.com/Lingrui98/ssh-tunnel-manager.git
cd ssh-tunnel-manager

# Start daemon and open http://127.0.0.1:47654/
node tunnel.js open
```

Or copy the template configuration first:

```bash
cp config.example.json config.json
# Edit host & ports in config.json
node tunnel.js start
```

### Platform Helpers

- **Windows**: `scripts\windows\tunnel.cmd`, `scripts\windows\launch.vbs`, and `scripts\windows\create-shortcut.ps1` (creates a Desktop shortcut with `assets\app-icon.ico`).
- **macOS**: `scripts/macos/open-dashboard.command` and `scripts/macos/com.ssh-tunnel.manager.plist.example` (LaunchAgent).
- **Linux**: `scripts/linux/ssh-tunnel.sh` and `scripts/linux/ssh-tunnel.service.example` (`systemd --user`).

## CLI Commands

```text
node tunnel.js open
node tunnel.js start [--host <host>] [--ports 8080,15432:5432]
node tunnel.js status [--json]
node tunnel.js check [--remote]
node tunnel.js ports
node tunnel.js add <port|local:remote> [--label <name>] [--tcp|--http] [--remote-host <ip>]
node tunnel.js remove <localPort>
node tunnel.js restart | stop | logs [-n 50]
```

## HTTP Endpoints (`127.0.0.1:47654`)

- `GET /` — Web control dashboard (`dashboard.html`)
- `GET /status` — Full runtime JSON status
- `GET /healthz` — Returns `200` when `healthy`, `503` otherwise
- `GET /api/config` · `PUT / PATCH /api/config` — Read or update `host`, `bind`, and `probeMode`
- `GET /api/ssh-hosts` — Autocomplete host aliases parsed from `~/.ssh/config`
- `GET /api/ports` · `POST /api/ports` · `PUT / PATCH / DELETE /api/ports/:local` — Runtime CRUD for port rules
- `POST /api/probe` · `POST /api/probe/:local` — Trigger immediate HTTP/TCP probe
- `POST /restart` · `POST /stop` — Restart SSH or shut down daemon

## Development & Tests

```bash
node --check tunnel.js
npm test
```

See [README.md](README.md) for full configuration reference and OS auto-start guides.

## License

[MIT](LICENSE)
