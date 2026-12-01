<p align="center"><img src="assets/icon-1024.png" width="120" alt="NAS_BOT icon"></p>

<h1 align="center">NAS_BOT</h1>

<p align="center">Chat with your own AI agent to manage your home NAS over SSH.<br>
Windows and macOS. Works with Claude Code, OpenAI Codex CLI, Gemini CLI, Ollama, or any CLI agent.</p>

> [!WARNING]
> **Hobby use only.** NAS_BOT lets an AI agent run commands on your NAS, usually with root-level power. Agents make mistakes, can be tricked by text in your own files (prompt injection), and send what they see to their provider. **Read [SECURITY.md](SECURITY.md) before you connect it to anything you care about.**

![NAS_BOT screenshot](assets/screenshot.png)

## What it does

- **Chat in plain language**: "is anything down?", "why is swap so high?", "set up a container for X". Dictate with Win+H (Windows) or by pressing Fn twice (macOS).
- **Suggest mode (default):** the agent writes the commands. You click **Run on NAS**, see the output, and send it back with one click. Nothing runs without you. **Open in terminal** handles anything that needs a `sudo` password.
- **Autopilot mode (opt-in, Claude Code only):** the agent runs `ssh` itself. Faster, and much riskier.
- **Live status panel** from one read-only SSH call every 60 s, with no AI involved: containers (crashed or unhealthy ones flagged, each with an *Ask agent* button), RAM, swap, volumes, CPU load, VPN container, Tailscale.
- **Chat history** grouped by day like a chat app; rename and delete chats. **Up to 4 chats work in parallel.**
- **Memory that you own:** the agent reads and updates plain files in `~/NAS_BOT/workspace`. `docs/nas.md` holds what it knows about your NAS, and `notes/changelog.md` gets a line for every change it makes, with how to undo it.

## Requirements

- A Linux-based NAS you can SSH into: Ugreen UGOS, Synology DSM, TrueNAS SCALE, Unraid, OpenMediaVault, plain Debian/Ubuntu… Docker is optional but powers most of the status panel.
- **Key-based SSH** from your computer to the NAS (see below). NAS_BOT never stores passwords.
- An agent CLI installed and logged in on your computer. [Claude Code](https://claude.com/claude-code) gets the best experience: live streaming, command rows and conversation memory.
- Windows 10/11 (OpenSSH client is built in) or macOS 12+.

## Install

**Windows** (PowerShell):
```powershell
irm https://raw.githubusercontent.com/B3Mac/NAS_BOT/main/install/Install-Windows.ps1 | iex
```

**macOS** (Terminal):
```bash
curl -fsSL https://raw.githubusercontent.com/B3Mac/NAS_BOT/main/install/install-macos.sh | bash
```

Both download the source and a one-time ~110 MB Electron runtime, then add NAS_BOT to your Desktop + Start menu (Windows) or `~/Applications` (macOS, signed locally so it opens without warnings). Re-run the same command to update; your data is never touched.

Prefer to read the script first? Clone the repo and run `install\Install-Windows.ps1` (with `powershell -ExecutionPolicy Bypass -File`) or `bash install/install-macos.sh`.

**Linux / development:** `npm install && npm start` (needs Node 20+).

## Set up SSH keys (once)

If you can already run `ssh you@your-nas` without typing a password, skip this.

**macOS:**
```bash
ssh-keygen -t ed25519 -C nas_bot && ssh-copy-id you@192.168.1.20
```

**Windows (PowerShell):**
```powershell
ssh-keygen -t ed25519 -C nas_bot; type $env:USERPROFILE\.ssh\id_ed25519.pub | ssh you@192.168.1.20 "mkdir -p ~/.ssh && chmod 700 ~/.ssh && cat >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys"
```

Give the key a passphrase, and consider a dedicated NAS user with limited rights (see [SECURITY.md](SECURITY.md)). Some NAS systems need "SSH" switched on and home folders enabled in their web UI first.

## First run

NAS_BOT opens **Settings**: enter your NAS address, SSH user (and port or key file if needed), pick your agent, click **Test connection**, then **Save**. Click **Discover my NAS** to have the agent map your system (read-only) into `docs/nas.md`.

## Agents

| Agent | Setting | Notes |
|---|---|---|
| Claude Code | *Claude Code* | Full support: streaming, command rows, resumes each chat's session. Required for Autopilot. |
| OpenAI Codex CLI | `codex exec --skip-git-repo-check -` | Prompt on stdin. Starting point; adjust for your version. |
| Gemini CLI | `gemini` | Prompt on stdin. Starting point; adjust for your version. |
| Ollama | `ollama run llama3.1` | Fully local; nothing leaves your network. Suggest mode only. |
| Anything else | *Other CLI* | Any command that reads the prompt on **stdin** and prints the reply on **stdout**. |

For non-Claude agents NAS_BOT includes `AGENTS.md`, `docs/nas.md` and the recent conversation in every prompt (toggle under Settings, Advanced). Codex reads `AGENTS.md` and Gemini reads `GEMINI.md` on their own too.

## Where your data lives

Everything is in **`~/NAS_BOT`** (`%USERPROFILE%\NAS_BOT` on Windows). Set `NAS_BOT_HOME` to move it.

| Path | What |
|---|---|
| `config.json` | NAS address, user, agent, mode |
| `workspace/AGENTS.md` | Rules every agent follows (edit to taste) |
| `workspace/docs/nas.md` | What the agent knows about your NAS |
| `workspace/notes/changelog.md` | Every change the agent made, with how to undo it |
| `state/chats/` | Your chat history |

None of it is ever written into the app or this repo.

## Development

```bash
npm install
npm test          # unit tests for the SSH/status/agent plumbing
npm start         # run from source (set NAS_BOT_HOME=/tmp/nasbot-dev to keep test data separate)
```

Code map: `app/main.js` (agents, SSH, chats, settings), `app/lib.js` (pure helpers, tested), `app/renderer/` (UI), `app/workspace-template/` (starter notes), `install/` (installers).

## Disclaimer

Independent hobby project. Not affiliated with or endorsed by any NAS maker or AI provider; product names belong to their owners. Provided as-is under the [MIT License](LICENSE). **You are responsible for what you let an AI agent do on your systems.**
