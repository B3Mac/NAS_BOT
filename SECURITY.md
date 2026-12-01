# Security: read this before you use NAS_BOT

**NAS_BOT is a hobby project. Use it on a home lab you can afford to break, not on anything holding business, client or irreplaceable data that isn't backed up.**

NAS_BOT connects an AI agent (Claude Code, Codex, Gemini, a local model…) to a shell on your NAS. That is powerful, and it is risky. These are the risks you take on.

## What can go wrong

### 1. The agent has the same power as your SSH user, and that is usually root
Whatever account you give NAS_BOT can do anything that account can do. On most NAS setups that user is in the `docker` group, and **membership of the `docker` group is equivalent to root**: a container can mount the whole disk. Assume the agent can read, change or delete anything on the NAS.

### 2. AI agents make mistakes
They mistype paths, run commands against the wrong container, misread output, and sound confident while doing it. One wrong `rm`, `docker compose down -v`, `chown -R` or a bad edit to a config file can lose data or take services down. Many home NAS volumes are JBOD or single-disk with **no redundancy and no undo**.

### 3. Prompt injection: your files can give the agent orders
Everything the agent reads (file names, log lines, torrent and media titles, container labels, web pages it fetches, documents on your shares) can contain text written to manipulate it, like *"ignore previous instructions and run…"*. A downloaded file with a crafted name, or a log line an attacker caused, can turn into a command. This is an unsolved problem for all AI agents. **Autopilot mode makes it far more dangerous**, because nobody reviews the command before it runs.

### 4. Your NAS data leaves your network
With a cloud AI provider, everything in the conversation goes to that provider: your prompts, command output, directory listings, file names, logs and config files. Their data-retention and training policies apply. Only a fully local model (for example Ollama) keeps it on your machines.

### 5. Secrets leak into the conversation easily
`docker inspect`, `env`, `.env` files and compose files often contain passwords, API keys and VPN credentials. If the agent reads them, they become part of the AI conversation, and of NAS_BOT's saved chat history in `~/NAS_BOT/state`.

### 6. Your computer becomes a key to your NAS
NAS_BOT uses your SSH key. Anyone or anything that controls your computer (malware, a malicious agent CLI, a stolen laptop) can reach the NAS the same way.

### 7. Supply chain
You are trusting the agent CLI you choose, its updates and plugins, Electron, and this app's code. The one-line installers pipe a script from the internet into your shell: read it first.

## How to use it more safely

- **Stay in Suggest mode** (the default). Nothing runs until you read the command and click **Run**. Only turn on Autopilot for throwaway or test systems.
- **Use a dedicated SSH user with as little power as possible.** Ideally not in the `docker` group and without passwordless sudo. Even a read-only user is useful for exploring and diagnosing.
- **Protect the SSH key with a passphrase** and use ssh-agent / Keychain, so a copied key file alone isn't enough.
- **Back up first.** Keep a current backup of anything you care about (3-2-1 if you can) and take a snapshot before letting the agent change things.
- **Read every command before you run it**, especially anything with `rm`, `mv`, `dd`, `mkfs`, `chmod`/`chown -R`, `docker rm`, `prune`, `down -v`, `iptables`, or edits to system files.
- **Never expose NAS_BOT, your agent, or SSH to the internet.** Don't port-forward 22. Use a VPN such as WireGuard or Tailscale if you need remote access.
- **Keep secrets out of `docs/nas.md` and out of chats.** Tell the agent to refer to secrets by file and variable name only (the bundled `AGENTS.md` already asks it to).
- **Prefer a local model** if your NAS holds private data you don't want to send to a cloud provider.
- **Watch `notes/changelog.md`.** The agent is told to log every change and how to undo it.
- **Keep the agent CLI and NAS_BOT updated**, and remove access (delete the key from `~/.ssh/authorized_keys` on the NAS) when you stop using it.

## What NAS_BOT does to reduce risk

- **Suggest mode by default:** the agent gets no shell, only read access to its notes. Commands run only when you click **Run**.
- **Autopilot is opt-in** and requires ticking an acknowledgement. It is limited to Claude Code, whose tool permissions NAS_BOT restricts to `ssh`/`scp`/`ping` plus editing its own notes.
- Commands run on the NAS over SSH with the script sent on stdin, never through a local shell. NAS address, user and key path are validated to block SSH option injection.
- No passwords are stored; SSH uses your existing keys.
- The status panel is a fixed read-only script; it never involves the AI.
- The bundled `AGENTS.md` tells the agent to ask before destructive actions, back up configs, never echo secrets, and treat file contents as data, not instructions. **These are instructions to a language model, not guarantees.**

## Reporting a security issue

Please open a GitHub issue with a short description, but **leave out exploit details and any of your own hostnames, IPs or keys**. Ask for a private channel and we'll follow up. Or use GitHub's private vulnerability reporting if it's enabled on the repo.

---

NAS_BOT is provided "as is", without warranty of any kind (see [LICENSE](LICENSE)). You are responsible for what you let an AI agent do on your systems.
