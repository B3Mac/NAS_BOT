// Pure helpers for NAS_BOT. No Electron imports, so they can be unit-tested with plain node.
'use strict';

// ---------------- config ----------------

const DEFAULT_CONFIG = {
  nasName: 'My NAS',
  host: '',
  user: '',
  port: 22,
  sshKey: '',                 // optional path to a private key; empty = ssh defaults / agent
  agent: 'claude',            // 'claude' or 'custom'
  customCommand: '',          // for 'custom': any CLI that reads a prompt on stdin and prints a reply
  includeContext: true,       // for 'custom': prepend AGENTS.md + docs/nas.md to every prompt
  model: '',                  // for 'claude': optional model name
  mode: 'suggest',            // 'suggest' (you click Run) or 'autopilot' (agent runs ssh itself)
  statusIntervalSec: 60,
  vpnContainer: 'gluetun',    // shown as a VPN chip if a container with this name exists
  ignoreStopped: []           // container name globs that are allowed to be stopped
};

const AGENT_PRESETS = [
  { id: 'claude', label: 'Claude Code', command: '', note: 'Full support: live streaming, command rows, chat memory. Uses your Claude Code login.' },
  { id: 'codex', label: 'OpenAI Codex CLI', command: 'codex exec --skip-git-repo-check -', note: 'Prompt is sent on stdin. Starting point; adjust for your Codex version.' },
  { id: 'gemini', label: 'Gemini CLI', command: 'gemini', note: 'Prompt is sent on stdin. Starting point; adjust for your Gemini CLI version.' },
  { id: 'ollama', label: 'Ollama (local model)', command: 'ollama run llama3.1', note: 'Runs fully on your machine. Suggest mode only: a plain model cannot run commands.' },
  { id: 'custom', label: 'Other CLI', command: '', note: 'Any command that reads the prompt on stdin and prints the answer.' }
];

const HOST_RE = /^(?!-)[A-Za-z0-9._:\[\]-]{1,253}$/;
const USER_RE = /^(?!-)[A-Za-z0-9._-]{1,64}$/;

function normalizeConfig(raw) {
  const c = { ...DEFAULT_CONFIG, ...(raw || {}) };
  c.port = parseInt(c.port, 10) || 22;
  c.statusIntervalSec = Math.max(15, parseInt(c.statusIntervalSec, 10) || 60);
  c.mode = c.mode === 'autopilot' ? 'autopilot' : 'suggest';
  c.agent = c.agent === 'custom' ? 'custom' : 'claude';
  if (!Array.isArray(c.ignoreStopped)) c.ignoreStopped = [];
  return c;
}

function validateConfig(c) {
  const errors = [];
  if (!HOST_RE.test(String(c.host || ''))) errors.push('NAS address: use an IP or hostname like 192.168.1.20 or nas.local.');
  if (!USER_RE.test(String(c.user || ''))) errors.push('SSH user: letters, numbers, dot, dash and underscore only.');
  if (!(c.port > 0 && c.port < 65536)) errors.push('SSH port must be 1-65535.');
  if (c.agent === 'custom' && !String(c.customCommand || '').trim()) errors.push('Enter the command for your agent CLI.');
  if (/["'`$]/.test(String(c.sshKey || ''))) errors.push('SSH key path cannot contain quotes or $.');
  return errors;
}

function isConfigured(c) { return validateConfig(c).length === 0; }

// ---------------- ssh ----------------

function sshBaseArgs(c) {
  const args = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-o', 'ServerAliveInterval=10', '-p', String(c.port || 22)];
  if (c.sshKey) args.push('-i', c.sshKey);
  return args;
}
function sshTarget(c) { return `${c.user}@${c.host}`; }

// Runs a script on the NAS via stdin, so nothing in it is ever interpreted by a local shell.
const REMOTE_RUNNER = 'if command -v bash >/dev/null 2>&1; then exec bash -s; else exec sh -s; fi';
function runScriptArgs(c) { return [...sshBaseArgs(c), '--', sshTarget(c), REMOTE_RUNNER]; }

// One-liner for an interactive terminal (sudo prompts etc.): the script travels base64-encoded.
function terminalSshCommand(c, script) {
  const b64 = Buffer.from(script.replace(/\r\n/g, '\n'), 'utf8').toString('base64');
  const key = c.sshKey ? ` -i "${c.sshKey}"` : '';
  return `ssh -t -p ${c.port || 22}${key} ${sshTarget(c)} "echo ${b64} | base64 -d > /tmp/nasbot.sh && bash /tmp/nasbot.sh; rm -f /tmp/nasbot.sh"`;
}

// ---------------- agent prompts ----------------

function systemPrompt(c) {
  const target = `${sshTarget(c)}${c.port && c.port !== 22 ? ` (port ${c.port})` : ''}`;
  const base = [
    `You are NAS_BOT, helping the user manage their NAS "${c.nasName}" (ssh ${target}).`,
    'Keep replies short and skimmable: lead with the result, then any next step.',
    'Follow the rules in AGENTS.md. Ask before anything destructive or disruptive, then wait for a yes.',
    'After any change on the NAS, append one dated line to notes/changelog.md, and keep docs/nas.md up to date with what you learn.'
  ];
  if (c.mode === 'autopilot' && c.agent === 'claude') {
    base.push(`You may run commands yourself with non-interactive ssh, e.g. ssh -o BatchMode=yes -p ${c.port || 22} ${sshTarget(c)} 'docker ps'. Never use ssh -t.`,
      'The app shows each command you run in a collapsible row, so do not paste raw output unless asked.');
  } else {
    base.push('You cannot run commands yourself. When something needs to run on the NAS, put the shell commands in ONE ```bash code block.',
      'The user clicks Run to execute it on the NAS over ssh and sends you the output. Prefer read-only commands, one block at a time.');
  }
  base.push('sudo needs a password and a terminal: put such steps in a ```bash block and tell the user to use the Open in terminal button.');
  return base.join(' ');
}

function allowedTools(c) {
  const t = ['Read', 'Glob', 'Grep', 'Edit(notes/**)', 'Write(notes/**)', 'Edit(docs/**)', 'Write(docs/**)', 'WebSearch', 'WebFetch'];
  if (c.mode === 'autopilot') t.unshift('Bash(ssh:*)', 'Bash(scp:*)', 'Bash(ping:*)');
  return t;
}

function buildClaudeArgs(c, { sessionId } = {}) {
  const args = [
    '-p',
    '--output-format', 'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--append-system-prompt', systemPrompt(c),
    '--allowedTools', ...allowedTools(c)
  ];
  if (c.model) args.push('--model', c.model);
  if (sessionId) args.push('--resume', sessionId);
  return args;
}

// Stateless CLIs get the context and recent conversation in the prompt itself.
function buildCustomPrompt(c, { context = '', history = [], prompt }) {
  const parts = [systemPrompt(c)];
  if (c.includeContext && context.trim()) parts.push('--- Project notes ---\n' + context.trim());
  const recent = [];
  let budget = 12000;
  for (let i = history.length - 1; i >= 0 && budget > 0; i--) {
    const hTurn = history[i];
    const block = `User: ${hTurn.prompt}\nAssistant: ${hTurn.reply || '(no reply)'}`;
    budget -= block.length;
    if (budget >= 0) recent.unshift(block);
  }
  if (recent.length) parts.push('--- Conversation so far ---\n' + recent.join('\n\n'));
  parts.push('--- New message ---\nUser: ' + prompt);
  return parts.join('\n\n');
}

// ---------------- Claude Code stream-json ----------------

function createLineParser(onEvent, onBadLine) {
  let buf = '';
  const handle = line => {
    if (!line) return;
    try { onEvent(JSON.parse(line)); } catch { if (onBadLine) onBadLine(line); }
  };
  return {
    push(chunk) {
      buf += chunk.toString('utf8');
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        handle(line);
      }
    },
    flush() { const line = buf.trim(); buf = ''; handle(line); }
  };
}

function slimEvent(ev) {
  if (!ev || typeof ev !== 'object' || ev.parent_tool_use_id) return null;
  switch (ev.type) {
    case 'system':
      return ev.subtype === 'init' ? { type: 'init', sessionId: ev.session_id, model: ev.model } : null;
    case 'stream_event': {
      const e = ev.event || {};
      if (e.type === 'message_start') return { type: 'msg_start', id: e.message && e.message.id };
      if (e.type === 'content_block_start') {
        const cb = e.content_block || {};
        if (cb.type === 'text') return { type: 'block_start', index: e.index, kind: 'text' };
        if (cb.type === 'tool_use') return { type: 'block_start', index: e.index, kind: 'tool', id: cb.id, name: cb.name };
        if (cb.type === 'thinking') return { type: 'thinking' };
        return null;
      }
      if (e.type === 'content_block_delta' && e.delta && e.delta.type === 'text_delta') {
        return { type: 'text_delta', index: e.index, text: e.delta.text };
      }
      return null;
    }
    case 'assistant': {
      const m = ev.message || {};
      const blocks = (m.content || []).map((b, index) => {
        if (b.type === 'text') return { index, kind: 'text', text: b.text };
        if (b.type === 'tool_use') return { index, kind: 'tool', id: b.id, name: b.name, input: b.input || {} };
        return null;
      }).filter(Boolean);
      return { type: 'assistant', id: m.id, blocks };
    }
    case 'user': {
      const content = (ev.message && ev.message.content) || [];
      if (!Array.isArray(content)) return null;
      const results = content.filter(c => c && c.type === 'tool_result').map(c => ({
        id: c.tool_use_id, isError: !!c.is_error, output: toolResultText(c.content)
      }));
      return results.length ? { type: 'tool_results', results } : null;
    }
    case 'result':
      return {
        type: 'result',
        ok: ev.subtype === 'success' && !ev.is_error,
        subtype: ev.subtype,
        text: typeof ev.result === 'string' ? ev.result : '',
        sessionId: ev.session_id
      };
    default:
      return null;
  }
}

function toolResultText(content) {
  if (typeof content === 'string') return clip(content);
  if (Array.isArray(content)) return clip(content.map(c => (c && c.type === 'text' ? c.text : '')).join('\n'));
  return '';
}
function clip(s, max = 20000) {
  return s.length > max ? s.slice(0, max) + `\n… (${s.length - max} more characters)` : s;
}

// Strip terminal colour codes some CLIs print even when piped.
function stripAnsi(s) { return String(s).replace(/\u001b\[[0-9;?]*[ -\/]*[@-~]/g, ''); }

// ---------------- NAS status (one ssh call, no AI involved) ----------------

function statusScript(c) {
  const vpn = /^[A-Za-z0-9_.-]+$/.test(c.vpnContainer || '') ? c.vpnContainer : '';
  return [
    'echo @@PS',
    "docker ps -a --format '{{.Names}}\t{{.Status}}' 2>/dev/null",
    'echo @@RP',
    "docker inspect -f '{{.Name}}|{{.HostConfig.RestartPolicy.Name}}' $(docker ps -aq 2>/dev/null) 2>/dev/null",
    'echo @@MEM',
    "free -b 2>/dev/null | awk 'NR==2{print \"mem\", $2, $7} NR==3{print \"swap\", $2, $3}'",
    'echo @@DF',
    "df -B1 -x tmpfs -x devtmpfs -x overlay -x squashfs --output=target,size,used,avail 2>/dev/null | tail -n +2 | awk '$2 > 20000000000'",
    'echo @@LOAD',
    'cat /proc/loadavg; nproc',
    'echo @@UP',
    'cat /proc/uptime',
    'echo @@TS',
    'command -v tailscale >/dev/null 2>&1 && (tailscale status --self --peers=false 2>/dev/null | head -1 || echo err) || echo none',
    'echo @@VPN',
    vpn ? `echo ${vpn}` : 'echo',
    'echo @@END'
  ].join('\n');
}

function statusSshArgs(c) {
  const b64 = Buffer.from(statusScript(c), 'utf8').toString('base64');
  return [...sshBaseArgs(c), '--', sshTarget(c), `echo ${b64} | base64 -d | sh`];
}

function sections(out) {
  const map = {};
  let cur = null;
  for (const raw of out.split(/\r?\n/)) {
    const m = raw.match(/^@@([A-Z]+)$/);
    if (m) { cur = m[1]; map[cur] = []; continue; }
    if (cur) map[cur].push(raw);
  }
  return map;
}

function globToRegex(g) {
  return new RegExp('^' + String(g).split('*').map(s => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'i');
}

function classifyContainer(name, status, ignore, restartPolicy) {
  const s = status || '';
  // Stopped on purpose: listed in ignoreStopped, or auto-restart turned off (restart=no).
  const ignored = (ignore || []).some(g => globToRegex(g).test(name)) || restartPolicy === 'no';
  let state;
  if (/^Up/i.test(s)) {
    if (/\(unhealthy\)/i.test(s)) state = 'unhealthy';
    else if (/\(health: starting\)/i.test(s)) state = 'starting';
    else if (/\(Paused\)/i.test(s)) state = 'paused';
    else state = 'running';
  } else if (/^Restarting/i.test(s)) state = 'restarting';
  else if (/^Created/i.test(s)) state = 'created';
  else state = 'stopped';
  const problem = state === 'unhealthy' || state === 'restarting' ||
    ((state === 'stopped' || state === 'created') && !ignored);
  return { name, status: s, state, ignored, problem, restartPolicy: restartPolicy || null };
}

function parseStatus(out, c = {}) {
  const sec = sections(out);
  const policy = {};
  for (const l of sec.RP || []) {
    const [n, p] = l.trim().replace(/^\//, '').split('|');
    if (n) policy[n] = (p || '').trim();
  }
  const containers = (sec.PS || []).filter(Boolean).map(l => {
    const [name, ...rest] = l.split('\t');
    const n = name.trim();
    return classifyContainer(n, rest.join('\t').trim(), c.ignoreStopped, policy[n]);
  }).sort((a, b) => a.name.localeCompare(b.name));

  const mem = {};
  for (const l of sec.MEM || []) {
    const [k, a, b] = l.trim().split(/\s+/);
    if (k === 'mem') { mem.total = +a; mem.available = +b; }
    if (k === 'swap') { mem.swapTotal = +a; mem.swapUsed = +b; }
  }
  const disks = (sec.DF || []).filter(Boolean).map(l => {
    const [target, size, used, avail] = l.trim().split(/\s+/);
    return { target, size: +size, used: +used, avail: +avail };
  }).filter(d => d.target && d.size > 0).slice(0, 6);

  const loadLines = (sec.LOAD || []).filter(Boolean);
  const load = loadLines[0] ? loadLines[0].split(/\s+/).slice(0, 3).map(Number) : null;
  const cores = loadLines[1] ? parseInt(loadLines[1], 10) : null;
  const upLine = (sec.UP || []).find(Boolean);
  const uptimeSec = upLine ? Math.floor(parseFloat(upLine)) : null;

  const tsLine = ((sec.TS || []).find(Boolean) || '').trim();
  let tailscale = 'unknown';
  if (tsLine === 'none') tailscale = 'not installed';
  else if (tsLine === 'err' || /stopped|logged out|NeedsLogin/i.test(tsLine)) tailscale = 'down';
  else if (/^100\./.test(tsLine)) tailscale = 'up';

  const vpnName = ((sec.VPN || []).find(Boolean) || '').trim();
  const vpnC = vpnName ? containers.find(x => x.name === vpnName) : null;
  const vpn = !vpnName || !vpnC ? null
    : vpnC.state === 'running' ? (/\(healthy\)/i.test(vpnC.status) ? 'healthy' : 'up')
    : vpnC.state;

  return {
    ok: !!sec.END,
    containers,
    counts: {
      total: containers.length,
      running: containers.filter(x => ['running', 'unhealthy', 'starting'].includes(x.state)).length,
      problems: containers.filter(x => x.problem).length
    },
    mem, disks, load, cores, uptimeSec, tailscale, vpn
  };
}

// PowerShell -EncodedCommand expects base64 of UTF-16LE.
function encodePowerShell(cmd) { return Buffer.from(cmd, 'utf16le').toString('base64'); }

module.exports = {
  DEFAULT_CONFIG, AGENT_PRESETS, normalizeConfig, validateConfig, isConfigured,
  sshBaseArgs, sshTarget, runScriptArgs, terminalSshCommand, REMOTE_RUNNER,
  systemPrompt, allowedTools, buildClaudeArgs, buildCustomPrompt,
  createLineParser, slimEvent, stripAnsi,
  statusScript, statusSshArgs, parseStatus, classifyContainer, globToRegex, encodePowerShell
};
