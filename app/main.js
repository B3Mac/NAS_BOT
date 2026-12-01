'use strict';
const { app, BrowserWindow, ipcMain, shell, clipboard, Menu } = require('electron');
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const lib = require('./lib');

const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';

// Your data lives outside the app, so updates never touch it: ~/NAS_BOT (override with NAS_BOT_HOME).
const DATA_DIR = process.env.NAS_BOT_HOME || path.join(os.homedir(), 'NAS_BOT');
const WORKSPACE = path.join(DATA_DIR, 'workspace');
const STATE_DIR = path.join(DATA_DIR, 'state');
const CHATS_DIR = path.join(STATE_DIR, 'chats');
const INDEX_PATH = path.join(STATE_DIR, 'index.json');
const CONFIG_PATH = path.join(DATA_DIR, 'config.json');
const TEMPLATE_DIR = path.join(__dirname, 'workspace-template');
const MAX_PARALLEL = 4;

let win = null;
const runs = new Map();       // chatId -> agent run
const nasRuns = new Map();    // runId -> ssh run started from a Run button
let statusTimer = null;
let statusBusy = false;

// ---------------- small utilities ----------------

function readJson(p, fallback) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '')); } catch { return fallback; }
}
function writeJson(p, data) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = p + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, p);
}
function readText(p, max = 20000) {
  try { const t = fs.readFileSync(p, 'utf8'); return t.length > max ? t.slice(-max) : t; } catch { return ''; }
}
function config() { return lib.normalizeConfig(readJson(CONFIG_PATH, {})); }
function send(channel, payload) { if (win && !win.isDestroyed()) win.webContents.send(channel, payload); }
function childEnv() {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.CLAUDECODE;
  return env;
}
function killTree(child) {
  if (!child || child.exitCode !== null) return;
  if (IS_WIN) spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
  else { try { process.kill(-child.pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch {} } }
}

// Apps opened from Finder/Dock get a bare PATH; borrow the login shell's so agent CLIs are found.
function fixPath() {
  if (IS_WIN) return;
  const extra = [path.join(os.homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'];
  try {
    const sh = process.env.SHELL || (IS_MAC ? '/bin/zsh' : '/bin/bash');
    const r = spawnSync(sh, ['-ilc', 'printf "__P__%s__P__" "$PATH"'], { encoding: 'utf8', timeout: 5000 });
    const m = (r.stdout || '').match(/__P__(.*)__P__/);
    if (m && m[1]) extra.push(...m[1].split(':'));
  } catch {}
  const seen = new Set();
  process.env.PATH = [...(process.env.PATH || '').split(':'), ...extra].filter(p => p && !seen.has(p) && seen.add(p)).join(':');
}

function sshBinary() {
  if (IS_WIN) {
    const sys = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe');
    if (fs.existsSync(sys)) return sys;
  }
  return 'ssh';
}
function claudeBinary(c) {
  if (c.claudePath && fs.existsSync(c.claudePath)) return c.claudePath;
  const exe = IS_WIN ? 'claude.exe' : 'claude';
  const candidates = [path.join(os.homedir(), '.local', 'bin', exe)];
  if (!IS_WIN) candidates.push('/opt/homebrew/bin/claude', '/usr/local/bin/claude');
  return candidates.find(p => fs.existsSync(p)) || 'claude';
}

function ensureWorkspace() {
  fs.mkdirSync(CHATS_DIR, { recursive: true });
  // copy any template files that don't exist yet; never overwrite the user's notes
  const walk = (src, dst) => {
    for (const e of fs.readdirSync(src, { withFileTypes: true })) {
      const s = path.join(src, e.name), d = path.join(dst, e.name);
      if (e.isDirectory()) { fs.mkdirSync(d, { recursive: true }); walk(s, d); }
      else if (!fs.existsSync(d)) fs.copyFileSync(s, d);
    }
  };
  fs.mkdirSync(WORKSPACE, { recursive: true });
  if (fs.existsSync(TEMPLATE_DIR)) walk(TEMPLATE_DIR, WORKSPACE);
}

// ---------------- agent runs (one per chat, several chats at once) ----------------

function startRun(chatId, payload, isRetry) {
  const c = config();
  const emit = ev => send('agent:event', { ...ev, chatId });
  if (c.agent === 'custom') return startCustomRun(chatId, payload, c, emit);

  const bin = claudeBinary(c);
  let child;
  try {
    child = spawn(bin, lib.buildClaudeArgs(c, { sessionId: payload.sessionId }), {
      cwd: WORKSPACE, env: childEnv(), windowsHide: true, detached: !IS_WIN
    });
  } catch (err) {
    emit({ type: 'run_error', message: `Couldn't start Claude Code (${bin}): ${err.message}` });
    emit({ type: 'run_end' });
    return;
  }
  const state = { child, gotResult: false, stderr: '' };
  runs.set(chatId, state);
  const parser = lib.createLineParser(ev => {
    const slim = lib.slimEvent(ev);
    if (!slim) return;
    if (slim.type === 'result') state.gotResult = true;
    emit(slim);
  });
  child.stdout.on('data', d => parser.push(d));
  child.stderr.on('data', d => { state.stderr += d.toString('utf8'); });
  child.on('error', err => {
    state.spawnError = err.code === 'ENOENT'
      ? `Claude Code wasn't found. Install it (https://claude.com/claude-code) or switch agents in Settings.`
      : err.message;
  });
  child.on('close', code => {
    parser.flush();
    if (runs.get(chatId) === state) runs.delete(chatId);
    if (state.cancelled) emit({ type: 'run_error', message: 'Stopped.', soft: true });
    else if (!state.gotResult) {
      const err = (state.stderr || '').trim();
      if (payload.sessionId && !isRetry && /no conversation found|session.*not found/i.test(err)) {
        emit({ type: 'session_reset' });
        return startRun(chatId, { ...payload, sessionId: null }, true);
      }
      let msg = state.spawnError || err || `Claude Code exited with code ${code}.`;
      if (/login|log in|authenticat/i.test(msg)) msg += '\n\nRun `claude` in a terminal and log in, then try again.';
      emit({ type: 'run_error', message: msg.slice(-4000) });
    }
    emit({ type: 'run_end' });
  });
  child.stdin.on('error', () => {});
  child.stdin.end(payload.prompt);
}

// Any CLI that reads a prompt on stdin and prints a reply. The command comes only from your own config.
function startCustomRun(chatId, payload, c, emit) {
  const context = [
    readText(path.join(WORKSPACE, 'AGENTS.md')),
    readText(path.join(WORKSPACE, 'docs', 'nas.md')),
    readText(path.join(WORKSPACE, 'notes', 'changelog.md'), 3000)
  ].filter(Boolean).join('\n\n');
  const prompt = lib.buildCustomPrompt(c, { context, history: payload.history || [], prompt: payload.prompt });
  let child;
  try {
    child = spawn(c.customCommand, { cwd: WORKSPACE, env: childEnv(), shell: true, windowsHide: true, detached: !IS_WIN });
  } catch (err) {
    emit({ type: 'run_error', message: `Couldn't start "${c.customCommand}": ${err.message}` });
    emit({ type: 'run_end' });
    return;
  }
  const state = { child, stderr: '', raw: '' };
  runs.set(chatId, state);
  const msgId = 'x' + Date.now();
  emit({ type: 'msg_start', id: msgId });
  emit({ type: 'block_start', index: 0, kind: 'text' });
  child.stdout.on('data', d => {
    const t = d.toString('utf8');
    state.raw += t;
    emit({ type: 'text_delta', index: 0, text: lib.stripAnsi(t) });
  });
  child.stderr.on('data', d => { state.stderr += d.toString('utf8'); if (state.stderr.length > 20000) state.stderr = state.stderr.slice(-20000); });
  child.on('error', err => { state.spawnError = err.message; });
  child.on('close', code => {
    if (runs.get(chatId) === state) runs.delete(chatId);
    const text = lib.stripAnsi(state.raw).trim();
    emit({ type: 'assistant', id: msgId, blocks: [{ index: 0, kind: 'text', text }] });
    if (state.cancelled) emit({ type: 'run_error', message: 'Stopped.', soft: true });
    else if (code !== 0 || state.spawnError) {
      const err = lib.stripAnsi(state.spawnError || state.stderr || '').trim().slice(-3000);
      emit({ type: 'run_error', message: `"${c.customCommand}" exited with code ${code}.${err ? '\n\n' + err : ''}` });
    } else emit({ type: 'result', ok: true, text });
    emit({ type: 'run_end' });
  });
  child.stdin.on('error', () => {});
  child.stdin.end(prompt);
}

function safeId(id) { return typeof id === 'string' && /^[a-z0-9]{4,40}$/i.test(id) ? id : null; }

ipcMain.handle('agent:send', (_e, { chatId, prompt, sessionId, history }) => {
  chatId = safeId(chatId);
  if (!chatId) return { ok: false, error: 'Missing chat id.' };
  if (!lib.isConfigured(config())) return { ok: false, error: 'Finish Settings first (NAS address, SSH user, agent).' };
  if (runs.has(chatId)) return { ok: false, error: 'This chat is already working. Stop it first.' };
  if (runs.size >= MAX_PARALLEL) return { ok: false, error: `${MAX_PARALLEL} chats are already working. Wait for one to finish.` };
  if (!prompt || !prompt.trim()) return { ok: false, error: 'Empty message.' };
  startRun(chatId, { prompt: prompt.trim(), sessionId: sessionId || null, history: Array.isArray(history) ? history : [] }, false);
  return { ok: true };
});
ipcMain.handle('agent:stop', (_e, chatId) => {
  const r = runs.get(chatId);
  if (!r) return false;
  r.cancelled = true;
  killTree(r.child);
  return true;
});

// ---------------- Run buttons: execute a script on the NAS ----------------

ipcMain.handle('nas:run', (_e, { runId, script }) => {
  const c = config();
  if (!lib.isConfigured(c)) return { ok: false, error: 'Finish Settings first.' };
  if (typeof script !== 'string' || !script.trim() || !/^[a-z0-9]{4,40}$/i.test(runId || '')) return { ok: false, error: 'Nothing to run.' };
  let child;
  try {
    child = spawn(sshBinary(), lib.runScriptArgs(c), { env: childEnv(), windowsHide: true, detached: !IS_WIN });
  } catch (err) { return { ok: false, error: err.message }; }
  const state = { child, bytes: 0 };
  nasRuns.set(runId, state);
  const out = d => {
    if (state.bytes > 200000) return;
    state.bytes += d.length;
    send('nas:runOutput', { runId, chunk: d.toString('utf8') });
  };
  child.stdout.on('data', out);
  child.stderr.on('data', out);
  const timer = setTimeout(() => { state.timedOut = true; killTree(child); }, 15 * 60 * 1000);
  child.on('error', err => send('nas:runOutput', { runId, chunk: `\n[ssh error] ${err.message}\n` }));
  child.on('close', code => {
    clearTimeout(timer);
    nasRuns.delete(runId);
    send('nas:runEnd', { runId, code, stopped: !!state.stopped, timedOut: !!state.timedOut, truncated: state.bytes > 200000 });
  });
  child.stdin.on('error', () => {});
  child.stdin.end(script.replace(/\r\n/g, '\n') + '\n');
  return { ok: true };
});
ipcMain.handle('nas:runStop', (_e, runId) => {
  const r = nasRuns.get(runId);
  if (!r) return false;
  r.stopped = true;
  killTree(r.child);
  return true;
});

// Opens a real terminal for steps that need a password (sudo) or interaction.
function openTerminal(command) {
  if (IS_WIN) {
    const script = `$Host.UI.RawUI.WindowTitle = 'NAS_BOT'\n${command}`;
    spawn('powershell.exe', ['-NoProfile', '-NoExit', '-EncodedCommand', lib.encodePowerShell(script)], { detached: true, stdio: 'ignore' }).unref();
    return true;
  }
  if (IS_MAC) {
    const f = path.join(os.tmpdir(), `nasbot-${Date.now()}.command`);
    fs.writeFileSync(f, `#!/bin/bash\nclear\n${command}\necho\nread -n 1 -s -r -p "Press any key to close"\nrm -f "$0"\n`, { mode: 0o700 });
    spawn('open', ['-a', 'Terminal', f], { detached: true, stdio: 'ignore' }).unref();
    return true;
  }
  const f = path.join(os.tmpdir(), `nasbot-${Date.now()}.sh`);
  fs.writeFileSync(f, `#!/bin/bash\n${command}\nread -n 1 -s -r -p "Press any key to close"\nrm -f "$0"\n`, { mode: 0o700 });
  for (const t of [['x-terminal-emulator', ['-e', f]], ['gnome-terminal', ['--', f]], ['konsole', ['-e', f]], ['xterm', ['-e', f]]]) {
    try { const p = spawn(t[0], t[1], { detached: true, stdio: 'ignore' }); p.on('error', () => {}); p.unref(); return true; } catch {}
  }
  return false;
}
ipcMain.handle('term:openNas', (_e, script) => {
  const c = config();
  if (!lib.isConfigured(c) || typeof script !== 'string' || !script.trim()) return false;
  return openTerminal(lib.terminalSshCommand(c, script));
});
ipcMain.handle('term:runLocal', (_e, command) => {
  if (typeof command !== 'string' || !command.trim()) return false;
  return openTerminal(command);
});

// ---------------- chat history ----------------

function chatMeta(c) { return { id: c.id, title: c.title, createdAt: c.createdAt, updatedAt: c.updatedAt, turns: (c.turns || []).length }; }
function readIndex() {
  const idx = readJson(INDEX_PATH, null);
  if (idx && Array.isArray(idx.chats)) return idx;
  const fresh = { chats: [], activeId: null };
  writeJson(INDEX_PATH, fresh);
  return fresh;
}
ipcMain.handle('chats:list', () => {
  const idx = readIndex();
  idx.chats.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  return { chats: idx.chats, activeId: idx.activeId, running: [...runs.keys()] };
});
ipcMain.handle('chats:load', (_e, id) => { id = safeId(id); return id ? readJson(path.join(CHATS_DIR, id + '.json'), null) : null; });
ipcMain.handle('chats:save', (_e, chat) => {
  const id = safeId(chat && chat.id);
  if (!id) return false;
  try {
    const now = new Date().toISOString();
    const data = {
      id,
      title: String(chat.title || 'New chat').slice(0, 120),
      sessionId: chat.sessionId || null,
      agent: chat.agent || null,
      turns: Array.isArray(chat.turns) ? chat.turns.slice(-200) : [],
      createdAt: chat.createdAt || now,
      updatedAt: chat.updatedAt || now
    };
    writeJson(path.join(CHATS_DIR, id + '.json'), data);
    const idx = readIndex();
    const i = idx.chats.findIndex(c => c.id === id);
    if (i >= 0) idx.chats[i] = chatMeta(data); else idx.chats.push(chatMeta(data));
    writeJson(INDEX_PATH, idx);
    return true;
  } catch { return false; }
});
ipcMain.handle('chats:delete', (_e, id) => {
  id = safeId(id);
  if (!id) return false;
  const r = runs.get(id);
  if (r) { r.cancelled = true; killTree(r.child); }
  try { fs.unlinkSync(path.join(CHATS_DIR, id + '.json')); } catch {}
  const idx = readIndex();
  idx.chats = idx.chats.filter(c => c.id !== id);
  if (idx.activeId === id) idx.activeId = null;
  writeJson(INDEX_PATH, idx);
  return true;
});
ipcMain.handle('chats:setActive', (_e, id) => {
  const idx = readIndex();
  idx.activeId = safeId(id);
  writeJson(INDEX_PATH, idx);
  return true;
});

// ---------------- NAS status ----------------

function pollStatus(cfgOverride) {
  return new Promise(resolve => {
    const c = cfgOverride || config();
    if (!lib.isConfigured(c)) { resolve({ ok: false, unconfigured: true, at: Date.now() }); return; }
    let out = '', err = '', child;
    try { child = spawn(sshBinary(), lib.statusSshArgs(c), { windowsHide: true, env: childEnv() }); }
    catch (e) { resolve({ ok: false, error: e.message, at: Date.now() }); return; }
    const timer = setTimeout(() => killTree(child), 20000);
    child.stdout.on('data', d => { out += d.toString('utf8'); });
    child.stderr.on('data', d => { err += d.toString('utf8'); });
    child.on('error', e => { err += e.message; });
    child.on('close', code => {
      clearTimeout(timer);
      const parsed = lib.parseStatus(out, c);
      resolve(parsed.ok ? { ...parsed, at: Date.now(), name: c.nasName }
        : { ok: false, error: (err.trim() || `ssh exited with code ${code}`).slice(-600), at: Date.now() });
    });
  });
}
async function refreshStatus() {
  if (statusBusy) return;
  statusBusy = true;
  try { send('nas:status', await pollStatus()); } finally { statusBusy = false; }
}
function scheduleStatus() {
  if (statusTimer) clearInterval(statusTimer);
  statusTimer = setInterval(refreshStatus, config().statusIntervalSec * 1000);
}
ipcMain.handle('nas:refresh', () => { refreshStatus(); return true; });

// ---------------- settings ----------------

ipcMain.handle('config:get', () => ({
  config: config(),
  configured: lib.isConfigured(config()),
  presets: lib.AGENT_PRESETS,
  platform: process.platform,
  dataDir: DATA_DIR
}));
ipcMain.handle('config:save', (_e, incoming) => {
  const c = lib.normalizeConfig({ ...config(), ...(incoming || {}) });
  const errors = lib.validateConfig(c);
  if (errors.length) return { ok: false, errors };
  writeJson(CONFIG_PATH, c);
  scheduleStatus();
  refreshStatus();
  return { ok: true, config: c };
});
ipcMain.handle('config:test', async (_e, incoming) => {
  const c = lib.normalizeConfig({ ...config(), ...(incoming || {}) });
  const errors = lib.validateConfig(c);
  if (errors.length) return { ok: false, error: errors.join(' ') };
  const s = await pollStatus(c);
  return s.ok ? { ok: true, summary: `Connected: ${s.counts.running}/${s.counts.total} containers running.` }
    : { ok: false, error: s.error || 'No answer from the NAS.' };
});

// ---------------- misc ----------------

ipcMain.handle('app:copy', (_e, text) => { clipboard.writeText(String(text || '')); return true; });
ipcMain.handle('app:openExternal', (_e, url) => { if (/^https?:\/\//i.test(url)) shell.openExternal(url); return true; });
ipcMain.handle('app:openFolder', (_e, which) => {
  const target = which === 'changelog' ? path.join(WORKSPACE, 'notes', 'changelog.md')
    : which === 'config' ? CONFIG_PATH : WORKSPACE;
  shell.openPath(target);
  return true;
});
ipcMain.handle('app:info', () => ({ version: app.getVersion(), platform: process.platform, dataDir: DATA_DIR }));

// ---------------- window ----------------

function createWindow() {
  const chrome = IS_MAC
    ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 14, y: 15 } }
    : { titleBarStyle: 'hidden', titleBarOverlay: { color: '#0e0e0d', symbolColor: '#b9b4a8', height: 44 } };
  win = new BrowserWindow({
    width: 1360, height: 840, minWidth: 900, minHeight: 560,
    backgroundColor: '#0e0e0d',
    title: 'NAS_BOT',
    icon: path.join(__dirname, IS_WIN ? 'icon.ico' : 'icon.png'),
    show: false,
    ...chrome,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: true
    }
  });
  win.once('ready-to-show', () => win.show());
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:\/\//i.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('file://')) { e.preventDefault(); if (/^https?:\/\//i.test(url)) shell.openExternal(url); }
  });
  win.webContents.on('before-input-event', (e, input) => {
    const mod = IS_MAC ? input.meta && input.alt : input.control && input.shift;
    if (input.type === 'keyDown' && (input.key === 'F12' || (mod && input.key.toLowerCase() === 'i'))) {
      win.webContents.toggleDevTools();
      e.preventDefault();
    }
  });
  win.webContents.on('did-finish-load', () => setTimeout(refreshStatus, 300));
}

function setMenu() {
  if (!IS_MAC) { Menu.setApplicationMenu(null); return; }
  // macOS needs a menu for Cmd+C/V/Q and friends to work
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { role: 'appMenu' },
    { role: 'editMenu' },
    { label: 'View', submenu: [{ role: 'reload' }, { role: 'toggleDevTools' }, { type: 'separator' }, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' }, { role: 'togglefullscreen' }] },
    { role: 'windowMenu' }
  ]));
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.setName('NAS_BOT');
  app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
  if (IS_WIN) app.setAppUserModelId('NAS_BOT');
  fixPath();
  app.whenReady().then(() => {
    setMenu();
    if (IS_MAC && app.dock) { try { app.dock.setIcon(path.join(__dirname, 'icon.png')); } catch {} }
    ensureWorkspace();
    createWindow();
    scheduleStatus();
  });
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
  app.on('before-quit', () => {
    for (const r of runs.values()) { r.cancelled = true; killTree(r.child); }
    for (const r of nasRuns.values()) killTree(r.child);
  });
  app.on('window-all-closed', () => app.quit());
}
