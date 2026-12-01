'use strict';
/* global marked, nas */

const $ = s => document.querySelector(s);
const messagesEl = $('#messages');
const scroller = $('#scroller');
const emptyEl = $('#empty');
const input = $('#input');
const btnSend = $('#btn-send');
const btnStop = $('#btn-stop');
const listEl = $('#chat-list');

const MAX_PARALLEL = 4;

let index = [];               // chat summaries, newest first: {id,title,createdAt,updatedAt,turns}
let activeId = null;          // null = a fresh, unsaved chat
const chats = new Map();      // id -> full chat {id,title,sessionId,turns,createdAt,updatedAt}
const runs = new Map();       // id -> runtime for the turn in progress
const unread = new Set();     // chats that finished while you were looking at another one
const deleted = new Set();
const drafts = new Map();     // id|'' -> unsent text in the composer
let lastStatus = null;
let cfgInfo = { config: {}, configured: false, presets: [], platform: nas.platform };
const IS_MAC = nas.platform === 'darwin';
const IS_WIN = nas.platform === 'win32';
const runResults = new Map();  // chatId|scriptHash -> { runId, chatId, script, output, code, done, el }
const runById = new Map();

// ---------------- helpers ----------------

function h(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove('show'), 2000);
}
function nearBottom() { return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 120; }
function scrollToBottom(force) { if (force || nearBottom()) scroller.scrollTop = scroller.scrollHeight; }
function basename(p) { return String(p || '').split(/[\\/]/).pop(); }
function fmtBytes(n) {
  if (!isFinite(n)) return '–';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return (n >= 100 || i === 0 ? n.toFixed(0) : n.toFixed(1)) + ' ' + u[i];
}
function fmtUptime(sec) {
  if (!isFinite(sec)) return '';
  const d = Math.floor(sec / 86400), hr = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60);
  return d ? `${d}d ${hr}h` : hr ? `${hr}h ${m}m` : `${m}m`;
}
function ago(ts) {
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 10) return 'just now';
  if (s < 60) return `${s}s ago`;
  return `${Math.round(s / 60)}m ago`;
}
function newId() { return 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }
function titleFrom(text) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  return !t ? 'New chat' : t.length > 60 ? t.slice(0, 57) + '…' : t;
}
const isActive = id => id && id === activeId;

// ---------------- markdown ----------------

marked.use({
  gfm: true,
  breaks: false,
  renderer: { html(token) { return escapeHtml(token.text || token.raw || ''); } }
});

function hashStr(t) { let x = 5381; for (let i = 0; i < t.length; i++) x = ((x << 5) + x + t.charCodeAt(i)) | 0; return (x >>> 0).toString(36); }

function codeButton(label, cls, title, onClick) {
  const b = h('button', cls || null, label);
  b.type = 'button';
  if (title) b.title = title;
  b.addEventListener('click', onClick);
  return b;
}

function renderMarkdown(text, chatId) {
  const wrap = h('div', 'md');
  wrap.innerHTML = marked.parse(text || '');
  for (const pre of wrap.querySelectorAll('pre')) {
    const code = pre.querySelector('code');
    const src = (code ? code.textContent : pre.textContent).replace(/\n$/, '');
    const lang = ((code && code.className.match(/language-([\w+-]+)/)) || [])[1] || '';
    const box = h('div', 'code');
    const bar = h('div', 'code-bar');
    bar.appendChild(h('span', null, lang || 'text'));
    const btns = h('div', 'btns');
    btns.appendChild(codeButton('Copy', null, null, () => { nas.copy(src); toast('Copied'); }));
    const isShell = /^(bash|sh|shell|zsh|console)$/i.test(lang);
    if (isShell && chatId && cfgInfo.configured) {
      btns.appendChild(codeButton('Open in terminal', null, 'Runs it in a terminal window, for sudo passwords or anything interactive',
        () => { nas.openNasTerminal(src); toast('Opened a terminal'); }));
      btns.appendChild(codeButton('Run on NAS', 'run', `Runs this on ${cfgInfo.config.nasName || 'the NAS'} over SSH as ${cfgInfo.config.user}`,
        () => startNasRun(chatId, src, box)));
    }
    if (IS_WIN && /^(powershell|ps1|pwsh|ps)$/i.test(lang)) {
      btns.appendChild(codeButton('Run in PowerShell', 'run', 'Opens a PowerShell window and runs this on this PC',
        () => { nas.runLocalTerminal(src); toast('Opened PowerShell'); }));
    }
    bar.appendChild(btns);
    pre.replaceWith(box);
    box.appendChild(bar);
    box.appendChild(pre);
    if (isShell && chatId) {
      const rec = runResults.get(`${chatId}|${hashStr(src)}`);
      if (rec) attachRunPanel(rec, box);
    }
  }
  return wrap;
}

// ---------------- Run on NAS ----------------

function attachRunPanel(rec, box) {
  if (rec.el && rec.el.isConnected) rec.el.remove();
  const panel = h('div', 'run-panel');
  panel.innerHTML = '<div class="run-head"><span class="grow"></span></div><pre></pre>';
  box.appendChild(panel);
  rec.el = panel;
  paintRun(rec);
}

function paintRun(rec) {
  const panel = rec.el;
  if (!panel || !panel.isConnected) return;
  const head = panel.querySelector('.run-head');
  const pre = panel.querySelector('pre');
  head.className = 'run-head' + (rec.done ? (rec.code === 0 ? ' ok' : ' fail') : '');
  head.textContent = '';
  const label = h('span', 'grow');
  if (!rec.done) { label.innerHTML = '<span class="spinner"></span> '; label.append('Running on NAS…'); }
  else label.textContent = rec.stopped ? 'Stopped' : rec.timedOut ? 'Timed out' : `Finished · exit ${rec.code}`;
  head.appendChild(label);
  if (!rec.done) head.appendChild(codeButton('Stop', null, null, () => nas.stopNasRun(rec.runId)));
  else {
    const busy = runs.has(rec.chatId);
    const sendBtn = codeButton(rec.sent ? 'Sent' : 'Send to agent', 'send-out', 'Send this output back to the agent in this chat', () => sendRunOutput(rec));
    sendBtn.disabled = busy || rec.sent || !isActive(rec.chatId);
    head.appendChild(sendBtn);
  }
  const stick = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 30;
  pre.textContent = rec.output || (rec.done ? '(no output)' : '');
  if (stick) pre.scrollTop = pre.scrollHeight;
}

async function startNasRun(chatId, script, box) {
  const key = `${chatId}|${hashStr(script)}`;
  const prev = runResults.get(key);
  if (prev && !prev.done) { toast('Already running'); return; }
  const rec = { runId: newId(), chatId, script, output: '', code: null, done: false };
  runResults.set(key, rec);
  runById.set(rec.runId, rec);
  attachRunPanel(rec, box);
  const r = await nas.runOnNas(rec.runId, script);
  if (!r || !r.ok) { rec.done = true; rec.code = -1; rec.output = (r && r.error) || 'Could not start ssh.'; paintRun(rec); }
}

nas.onRunOutput(({ runId, chunk }) => {
  const rec = runById.get(runId);
  if (!rec) return;
  rec.output += chunk;
  if (rec.output.length > 200000) rec.output = rec.output.slice(-200000);
  paintRun(rec);
});
nas.onRunEnd(({ runId, code, stopped, timedOut, truncated }) => {
  const rec = runById.get(runId);
  if (!rec) return;
  Object.assign(rec, { done: true, code, stopped, timedOut });
  if (truncated) rec.output += '\n… (output cut off at 200 KB)';
  paintRun(rec);
});

function sendRunOutput(rec) {
  const out = rec.output.length > 15000 ? '…' + rec.output.slice(-15000) : rec.output;
  const status = rec.stopped ? 'stopped by the user' : rec.timedOut ? 'timed out' : `exit code ${rec.code}`;
  const msg = `Here is the output of the command you suggested (${status}):\n\n\`\`\`bash\n${rec.script}\n\`\`\`\n\nOutput:\n\`\`\`\n${out || '(no output)'}\n\`\`\``;
  rec.sent = true;
  paintRun(rec);
  sendPrompt(msg, { display: `Sent the output to the agent (${status}, ${fmtBytes(rec.output.length)})` });
}

// ---------------- tool rows ----------------

const ICON_OK = '<svg viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M9 16.2 4.8 12l-1.4 1.4L9 19 21 7l-1.4-1.4z"/></svg>';
const ICON_ERR = '<svg viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm1 15h-2v-2h2zm0-4h-2V7h2z"/></svg>';
const ICON_EDIT = '<svg viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M3 17.25V21h3.75L17.8 9.94l-3.75-3.75zM20.7 7.04a1 1 0 0 0 0-1.41l-2.34-2.34a1 1 0 0 0-1.41 0l-1.83 1.83 3.75 3.75z"/></svg>';
const ICON_DEL = '<svg viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M6 19a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V7H6zM19 4h-3.5l-1-1h-5l-1 1H5v2h14z"/></svg>';

function toolLabel(seg) {
  const i = seg.input || {};
  switch (seg.name) {
    case 'Bash': return i.description || String(i.command || 'Running a command').split('\n')[0];
    case 'Read': return `Read ${basename(i.file_path)}`;
    case 'Edit': case 'MultiEdit': return `Updated ${basename(i.file_path)}`;
    case 'Write': return `Wrote ${basename(i.file_path)}`;
    case 'Grep': return `Searched notes for "${i.pattern || ''}"`;
    case 'Glob': return `Looked for ${i.pattern || 'files'}`;
    case 'WebSearch': return `Searched the web: ${i.query || ''}`;
    case 'WebFetch': return `Read ${i.url || 'a web page'}`;
    case 'TodoWrite': return 'Updated its plan';
    default: return seg.name || 'Tool';
  }
}
function toolDetail(seg) {
  const i = seg.input || {};
  if (seg.name === 'Bash') return i.command || '';
  if (!Object.keys(i).length) return '';
  try { return JSON.stringify(i, null, 2); } catch { return ''; }
}

function renderToolSeg(seg) {
  let node = seg._el;
  if (!node) {
    node = h('details', 'tool');
    node.innerHTML = '<summary><span class="t-icon"></span><span class="t-label"></span><span class="t-state"></span></summary><div class="t-body"></div>';
    seg._el = node;
  }
  node.classList.toggle('done', !!seg.done && !seg.isError);
  node.classList.toggle('err', !!seg.isError);
  node.querySelector('.t-icon').innerHTML = seg.done ? (seg.isError ? ICON_ERR : ICON_OK) : '<span class="spinner"></span>';
  node.querySelector('.t-label').textContent = toolLabel(seg);
  node.querySelector('.t-state').textContent = seg.done ? (seg.isError ? 'failed' : '') : 'running';
  const body = node.querySelector('.t-body');
  body.textContent = '';
  const detail = toolDetail(seg);
  if (detail) body.appendChild(h('pre', 't-cmd', detail));
  if (seg.output != null && seg.output !== '') body.appendChild(h('pre', 't-out', seg.output));
  else if (seg.done) body.appendChild(h('pre', 't-out', '(no output)'));
  return node;
}

function renderTextSeg(seg, chatId) {
  const node = renderMarkdown(seg.text, chatId);
  if (seg._el) seg._el.replaceWith(node);
  seg._el = node;
  return node;
}

// Streaming re-renders are batched per frame, and only for the chat on screen.
const dirty = new Map(); // seg -> chatId
let rafPending = false;
function markDirty(chatId, seg) {
  if (!isActive(chatId)) return;
  dirty.set(seg, chatId);
  if (rafPending) return;
  rafPending = true;
  requestAnimationFrame(() => {
    rafPending = false;
    const stick = nearBottom();
    for (const [s, id] of dirty) {
      if (!isActive(id)) continue;
      s.kind === 'text' ? renderTextSeg(s, id) : renderToolSeg(s);
    }
    dirty.clear();
    if (stick) scrollToBottom(true);
  });
}

// ---------------- rendering a chat ----------------

function clearDom(chat) {
  if (!chat) return;
  for (const t of chat.turns) {
    t._reply = null;
    for (const s of t.segs || []) s._el = null;
  }
}

function renderTurn(turn, chatId) {
  const wrap = h('div', 'turn');
  if (turn.display) {
    const note = h('details', 'user-note');
    note.appendChild(h('summary', null, turn.display));
    note.appendChild(h('pre', null, turn.prompt));
    wrap.appendChild(note);
  } else {
    wrap.appendChild(h('div', 'user-msg', turn.prompt));
  }
  const reply = h('div', 'reply');
  wrap.appendChild(reply);
  turn._reply = reply;
  for (const seg of turn.segs) reply.appendChild(seg.kind === 'text' ? renderTextSeg(seg, chatId) : renderToolSeg(seg));
  if (turn.error) reply.appendChild(h('div', 'error-msg' + (turn.errorSoft ? ' soft' : ''), turn.error));
  messagesEl.appendChild(wrap);
}

function renderChat(chat) {
  for (const c of chats.values()) clearDom(c);
  messagesEl.textContent = '';
  if (chat) {
    for (const t of chat.turns) renderTurn(t, chat.id);
    const run = runs.get(chat.id);
    if (run && run.turn._reply) setWorking(chat.id, run.working || 'Working…');
  }
  emptyEl.hidden = !!(chat && chat.turns.length);
  $('#chat-title').textContent = chat ? chat.title : 'New chat';
  document.title = chat ? `${chat.title} · NAS_BOT` : 'NAS_BOT';
  scrollToBottom(true);
}

function domAppend(chatId, turn, node) {
  if (!isActive(chatId) || !turn._reply) return;
  const w = turn._reply.querySelector('.working');
  if (w) turn._reply.insertBefore(node, w); else turn._reply.appendChild(node);
  scrollToBottom();
}

function addSeg(chatId, run, seg) {
  run.turn.segs.push(seg);
  if (isActive(chatId) && run.turn._reply) {
    domAppend(chatId, run.turn, seg.kind === 'text' ? renderTextSeg(seg, chatId) : renderToolSeg(seg));
  }
  return seg;
}

function setWorking(chatId, text) {
  const run = runs.get(chatId);
  if (!run) return;
  run.working = text;
  if (!isActive(chatId) || !run.turn._reply) return;
  let w = run.turn._reply.querySelector('.working');
  if (!w) {
    w = h('div', 'working');
    w.innerHTML = '<span class="spinner"></span><span class="w-text"></span>';
    run.turn._reply.appendChild(w);
  }
  w.querySelector('.w-text').textContent = text;
}

function addError(chatId, run, message, soft) {
  run.turn.error = message;
  run.turn.errorSoft = !!soft;
  domAppend(chatId, run.turn, h('div', 'error-msg' + (soft ? ' soft' : ''), message));
}

// ---------------- chat list ----------------

function dayBucket(iso) {
  const d = new Date(iso || 0);
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const diff = (today - new Date(d.getFullYear(), d.getMonth(), d.getDate())) / 86400000;
  if (diff <= 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  if (diff < 7) return 'Previous 7 days';
  if (diff < 30) return 'Previous 30 days';
  return 'Older';
}

function renderList() {
  listEl.textContent = '';
  if (!index.length) {
    listEl.appendChild(h('div', 'chat-list-empty', 'Your chats will show up here.'));
  }
  let group = null;
  for (const meta of index) {
    const g = dayBucket(meta.updatedAt);
    if (g !== group) { group = g; listEl.appendChild(h('div', 'chat-group', g)); }
    const item = h('div', 'chat-item' + (meta.id === activeId ? ' active' : ''));
    item.dataset.id = meta.id;
    item.title = meta.title;
    const state = h('span', 'ci-state');
    if (runs.has(meta.id)) state.innerHTML = '<span class="spinner"></span>';
    else if (unread.has(meta.id)) state.appendChild(h('span', 'unread'));
    item.appendChild(state);
    item.appendChild(h('span', 'ci-title', meta.title));
    const actions = h('span', 'ci-actions');
    const ren = h('button', 'ci-ren'); ren.type = 'button'; ren.title = 'Rename'; ren.innerHTML = ICON_EDIT;
    const del = h('button', 'ci-del'); del.type = 'button'; del.title = 'Delete'; del.innerHTML = ICON_DEL;
    actions.append(ren, del);
    item.appendChild(actions);
    listEl.appendChild(item);
  }
  const n = runs.size;
  const note = $('#running-note');
  note.textContent = '';
  if (n) {
    note.innerHTML = '<span class="spinner"></span>';
    note.append(`${n} chat${n === 1 ? '' : 's'} working${n >= MAX_PARALLEL ? ' (max)' : ''}`);
  }
}

listEl.addEventListener('click', e => {
  const item = e.target.closest('.chat-item');
  if (!item) return;
  const id = item.dataset.id;
  if (e.target.closest('.ci-ren')) { e.stopPropagation(); startRename(item, id); return; }
  if (e.target.closest('.ci-del')) {
    e.stopPropagation();
    if (item.classList.contains('confirming')) { deleteChat(id); return; }
    item.classList.add('confirming');
    item.querySelector('.ci-del').textContent = 'Delete?';
    setTimeout(() => { if (item.isConnected) renderList(); }, 3000);
    return;
  }
  if (item.querySelector('.ci-rename')) return;
  switchTo(id);
});
listEl.addEventListener('dblclick', e => {
  const item = e.target.closest('.chat-item');
  if (item && !e.target.closest('.ci-actions')) startRename(item, item.dataset.id);
});

function startRename(item, id) {
  const meta = index.find(m => m.id === id);
  if (!meta) return;
  const titleEl = item.querySelector('.ci-title');
  const field = h('input', 'ci-rename');
  field.value = meta.title;
  titleEl.replaceWith(field);
  field.focus();
  field.select();
  let done = false;
  const finish = async save => {
    if (done) return;
    done = true;
    const t = field.value.trim();
    if (save && t && t !== meta.title) await renameChat(id, t.slice(0, 120));
    else renderList();
  };
  field.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(false); }
  });
  field.addEventListener('blur', () => finish(true));
}

async function getChat(id) {
  if (chats.has(id)) return chats.get(id);
  const c = await nas.loadChat(id);
  if (!c) return null;
  c.turns = Array.isArray(c.turns) ? c.turns : [];
  for (const t of c.turns) {
    t.done = true;
    for (const s of t.segs || []) if (s.kind === 'tool') s.done = true;
  }
  chats.set(id, c);
  return c;
}

function upsertMeta(chat) {
  const meta = { id: chat.id, title: chat.title, createdAt: chat.createdAt, updatedAt: chat.updatedAt, turns: chat.turns.length };
  index = index.filter(m => m.id !== chat.id);
  index.unshift(meta);
  index.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
}

function saveChat(chat) {
  if (!chat || deleted.has(chat.id)) return;
  const clean = JSON.parse(JSON.stringify(chat, (k, v) => (k.startsWith('_') ? undefined : v)));
  nas.saveChat(clean);
}

async function renameChat(id, title) {
  const chat = await getChat(id);
  if (!chat) return;
  chat.title = title;
  const meta = index.find(m => m.id === id);
  if (meta) meta.title = title;
  saveChat(chat);
  renderList();
  if (isActive(id)) { $('#chat-title').textContent = title; document.title = `${title} · NAS_BOT`; }
}

async function deleteChat(id) {
  deleted.add(id);
  if (runs.has(id)) { nas.stop(id); runs.delete(id); updateComposer(); }
  await nas.deleteChat(id);
  chats.delete(id);
  unread.delete(id);
  drafts.delete(id);
  index = index.filter(m => m.id !== id);
  if (isActive(id)) newChat(); else renderList();
  toast('Chat deleted');
}

async function switchTo(id) {
  if (id === activeId) return;
  const chat = await getChat(id);
  if (!chat) { toast("Couldn't open that chat"); return; }
  drafts.set(activeId || '', input.value);
  activeId = id;
  unread.delete(id);
  nas.setActive(id);
  renderChat(chat);
  renderList();
  input.value = drafts.get(id) || '';
  autosize();
  updateComposer();
  input.focus();
}

function newChat() {
  drafts.set(activeId || '', input.value);
  activeId = null;
  nas.setActive(null);
  renderChat(null);
  renderList();
  input.value = drafts.get('') || '';
  autosize();
  updateComposer();
  input.focus();
}

function createChat(title) {
  const now = new Date().toISOString();
  const chat = { id: newId(), title: title || 'New chat', sessionId: null, turns: [], createdAt: now, updatedAt: now };
  chats.set(chat.id, chat);
  drafts.set(activeId || '', '');
  activeId = chat.id;
  nas.setActive(chat.id);
  upsertMeta(chat);
  renderChat(chat);
  return chat;
}

// ---------------- running a prompt ----------------

function updateComposer() {
  const busy = !!(activeId && runs.has(activeId));
  const ready = cfgInfo.configured;
  btnSend.hidden = busy;
  btnStop.hidden = !busy;
  const full = runs.size >= MAX_PARALLEL;
  btnSend.disabled = (full && !busy) || !ready;
  document.querySelectorAll('[data-quick], .problem button').forEach(b => { b.disabled = full || !ready; });
  document.querySelectorAll('[data-suggest]').forEach(b => { b.disabled = busy || full || !ready; });
  input.placeholder = !ready ? 'Open Settings to connect your NAS and pick an agent…'
    : busy ? 'Your agent is working in this chat. Start another chat to ask something else…'
    : 'Ask your agent to do something on the NAS…';
  for (const rec of runResults.values()) if (rec.done) paintRun(rec);
}

function historyFor(chat) {
  return chat.turns.filter(t => t.done).slice(-12).map(t => ({
    prompt: t.prompt.length > 4000 ? t.prompt.slice(0, 4000) + '…' : t.prompt,
    reply: t.segs.filter(x => x.kind === 'text').map(x => x.text).join('\n\n').slice(0, 4000)
  }));
}

async function sendPrompt(text, opts = {}) {
  text = String(text || '').trim();
  if (!text) return;
  if (!cfgInfo.configured) { openSettings(); return; }
  if (runs.size >= MAX_PARALLEL) { toast(`${MAX_PARALLEL} chats are already working. Wait for one to finish.`); return; }
  let chat;
  if (opts.newChat || !activeId) chat = createChat(opts.title || titleFrom(text));
  else chat = await getChat(activeId);
  if (!chat || runs.has(chat.id)) return;

  emptyEl.hidden = true;
  const history = historyFor(chat);
  const turn = { id: Date.now(), prompt: text, at: new Date().toISOString(), segs: [], done: false };
  if (opts.display) turn.display = opts.display;
  chat.turns.push(turn);
  chat.agent = cfgInfo.config.agent === 'custom' ? 'custom' : 'claude';
  chat.updatedAt = turn.at;
  if (chat.turns.length === 1 && !opts.title) chat.title = titleFrom(text);
  if (isActive(chat.id)) {
    renderTurn(turn, chat.id);
    $('#chat-title').textContent = chat.title;
  }
  const run = { turn, msgId: 'm0', stream: new Map(), pending: {}, tools: new Map(), working: 'Working…' };
  runs.set(chat.id, run);
  setWorking(chat.id, 'Working…');
  upsertMeta(chat);
  renderList();
  updateComposer();
  scrollToBottom(true);
  saveChat(chat);

  const r = await nas.send(chat.id, text, chat.agent === 'claude' ? chat.sessionId : null, history);
  if (!r || !r.ok) {
    addError(chat.id, run, (r && r.error) || 'Could not start the agent.');
    finishRun(chat, run);
  }
}

function ensureTool(chatId, run, id, name) {
  let seg = run.tools.get(id);
  if (!seg) {
    seg = addSeg(chatId, run, { kind: 'tool', id, name, input: {}, output: null, isError: false, done: false });
    run.tools.set(id, seg);
    setWorking(chatId, 'Working…');
  }
  if (name && !seg.name) seg.name = name;
  return seg;
}

function newStreamText(chatId, run, msgId, index) {
  const seg = addSeg(chatId, run, { kind: 'text', text: '', final: false });
  run.stream.set(`${msgId}:${index}`, seg);
  (run.pending[msgId] = run.pending[msgId] || []).push(seg);
  return seg;
}

function onEvent(ev) {
  const id = ev.chatId;
  const run = runs.get(id);
  const chat = chats.get(id);
  if (!run || !chat) return;
  switch (ev.type) {
    case 'init':
      if (ev.sessionId) chat.sessionId = ev.sessionId;
      break;
    case 'session_reset':
      chat.sessionId = null;
      addSeg(id, run, { kind: 'text', text: '_The previous conversation had expired, so this started a fresh one._', final: true });
      break;
    case 'msg_start':
      run.msgId = ev.id || `m${Date.now()}`;
      break;
    case 'block_start':
      if (ev.kind === 'text') newStreamText(id, run, run.msgId, ev.index);
      else if (ev.kind === 'tool') { const t = ensureTool(id, run, ev.id, ev.name); markDirty(id, t); }
      break;
    case 'text_delta': {
      const seg = run.stream.get(`${run.msgId}:${ev.index}`) || newStreamText(id, run, run.msgId, ev.index);
      seg.text += ev.text;
      markDirty(id, seg);
      break;
    }
    case 'thinking':
      setWorking(id, 'Thinking…');
      break;
    case 'assistant':
      for (const b of ev.blocks || []) {
        if (b.kind === 'text') {
          const q = run.pending[ev.id];
          const seg = q && q.shift();
          if (seg) { seg.text = b.text; seg.final = true; markDirty(id, seg); }
          else if (b.text && b.text.trim()) addSeg(id, run, { kind: 'text', text: b.text, final: true });
        } else if (b.kind === 'tool') {
          const t = ensureTool(id, run, b.id, b.name);
          t.input = b.input || {};
          markDirty(id, t);
        }
      }
      break;
    case 'tool_results':
      for (const r of ev.results || []) {
        const t = run.tools.get(r.id);
        if (!t) continue;
        t.output = r.output;
        t.isError = r.isError;
        t.done = true;
        markDirty(id, t);
      }
      break;
    case 'result': {
      if (ev.sessionId) chat.sessionId = ev.sessionId;
      const hasText = run.turn.segs.some(s => s.kind === 'text' && s.text.trim());
      if (!ev.ok) addError(id, run, ev.text || `The agent stopped early (${ev.subtype}).`);
      else if (!hasText && ev.text) addSeg(id, run, { kind: 'text', text: ev.text, final: true });
      break;
    }
    case 'run_error':
      addError(id, run, ev.message, ev.soft);
      break;
    case 'run_end':
      finishRun(chat, run);
      break;
  }
}

function finishRun(chat, run) {
  if (runs.get(chat.id) !== run) return;
  const turn = run.turn;
  for (const s of turn.segs) {
    if (s.kind === 'tool' && !s.done) { s.done = true; markDirty(chat.id, s); }
    if (s.kind === 'text') s.final = true;
  }
  turn.segs = turn.segs.filter(s => {
    if (s.kind === 'text' && !s.text.trim()) { if (s._el) s._el.remove(); return false; }
    return true;
  });
  turn.done = true;
  if (turn._reply) { const w = turn._reply.querySelector('.working'); if (w) w.remove(); }
  runs.delete(chat.id);
  chat.updatedAt = new Date().toISOString();
  if (!isActive(chat.id) && !deleted.has(chat.id)) {
    unread.add(chat.id);
    toast(`Done: ${chat.title}`);
  }
  saveChat(chat);
  if (!deleted.has(chat.id)) upsertMeta(chat);
  renderList();
  updateComposer();
  if (isActive(chat.id)) input.focus();
  setTimeout(() => nas.refreshStatus(), 1500);   // a run may have changed things on the NAS
}

// ---------------- NAS status panel ----------------

function meter(label, pct, value, warnAt, badAt) {
  const m = h('div', 'meter');
  const top = h('div', 'm-top');
  top.append(h('span', null, label), h('span', 'm-val', value));
  const bar = h('div', 'bar');
  const fill = h('i');
  const p = Math.max(0, Math.min(100, pct || 0));
  fill.style.width = p + '%';
  if (p >= badAt) fill.className = 'bad'; else if (p >= warnAt) fill.className = 'warn';
  bar.appendChild(fill);
  m.append(top, bar);
  return m;
}

function chip(label, value, tone) {
  const c = h('span', 'chip' + (tone ? ' ' + tone : ''));
  c.append(label + ' ');
  c.appendChild(h('b', null, value));
  return c;
}

function updateStatusButton() {
  const b = $('#btn-status');
  const n = lastStatus && lastStatus.ok ? lastStatus.containers.filter(c => c.problem).length : (lastStatus && !lastStatus.unconfigured ? 1 : 0);
  const hidden = document.body.classList.contains('hide-status');
  b.textContent = hidden && n ? `Status · ${lastStatus && !lastStatus.ok ? 'offline' : n}` : 'Status';
  b.classList.toggle('badge', hidden && n > 0);
}

function renderStatus(s) {
  lastStatus = s;
  $('#btn-refresh').classList.remove('spin');
  $('#nas-name').textContent = cfgInfo.config.nasName || 'NAS';
  const dot = $('#nas-dot');
  const problems = $('#problems');
  const meters = $('#meters');
  const chips = $('#chips');
  problems.textContent = ''; meters.textContent = ''; chips.textContent = '';
  updateStatusButton();

  if (s.unconfigured) {
    dot.className = 'dot';
    $('#nas-sub').textContent = 'Not set up yet';
    const p = h('div', 'problem warn');
    const left = h('div');
    left.appendChild(h('div', 'problem-name', 'Connect your NAS'));
    left.appendChild(h('div', 'problem-state', 'Add its address, SSH user and your agent.'));
    p.appendChild(left);
    p.appendChild(codeButton('Settings', null, null, openSettings));
    problems.appendChild(p);
    $('#containers').hidden = true;
    return;
  }
  $('#containers').hidden = false;
  if (!s.ok) {
    dot.className = 'dot bad';
    $('#nas-sub').textContent = 'Unreachable · ' + ago(s.at);
    const p = h('div', 'problem');
    const left = h('div');
    left.appendChild(h('div', 'problem-name', "Can't reach the NAS"));
    left.appendChild(h('div', 'problem-state', (s.error || '').split('\n').filter(Boolean).pop() || ''));
    p.appendChild(left);
    problems.appendChild(p);
    return;
  }

  const bad = s.containers.filter(c => c.problem);
  const vpnBad = s.vpn && !['healthy', 'up'].includes(s.vpn);
  dot.className = 'dot ' + (bad.length || vpnBad ? 'warn' : 'good');
  $('#nas-sub').dataset.base = `${s.counts.running}/${s.counts.total} running · up ${fmtUptime(s.uptimeSec)}`;
  $('#nas-sub').textContent = `${$('#nas-sub').dataset.base} · ${ago(s.at)}`;

  if (!s.containers.length) problems.appendChild(h('div', 'all-good', 'No Docker containers found (or Docker needs sudo for this user)'));
  else if (!bad.length) problems.appendChild(h('div', 'all-good', 'All containers look good'));
  for (const c of bad) {
    const p = h('div', 'problem' + (c.state === 'stopped' || c.state === 'created' ? ' warn' : ''));
    const left = h('div');
    left.appendChild(h('div', 'problem-name', c.name));
    left.appendChild(h('div', 'problem-state', c.status));
    p.appendChild(left);
    const b = codeButton('Ask agent', null, 'Opens a new chat about this', () => sendPrompt(
      `${c.name} is ${c.state} ("${c.status}"). Find out why and tell me the fix. Read-only until I say yes.`,
      { newChat: true, title: `${c.name} is ${c.state}` }));
    b.disabled = runs.size >= MAX_PARALLEL;
    p.appendChild(b);
    problems.appendChild(p);
  }

  const m = s.mem || {};
  if (m.total) {
    const used = m.total - m.available;
    meters.appendChild(meter('RAM', used / m.total * 100, `${fmtBytes(used)} / ${fmtBytes(m.total)}`, 80, 92));
  }
  if (m.swapTotal) meters.appendChild(meter('Swap', m.swapUsed / m.swapTotal * 100, `${fmtBytes(m.swapUsed)} / ${fmtBytes(m.swapTotal)}`, 60, 85));
  for (const d of s.disks || []) {
    meters.appendChild(meter(d.target, d.used / d.size * 100, `${fmtBytes(d.avail)} free · ${Math.round(d.used / d.size * 100)}%`, 85, 93));
  }
  if (s.load && s.cores) meters.appendChild(meter('CPU load', s.load[0] / s.cores * 100, `${s.load[0].toFixed(1)} on ${s.cores} cores`, 75, 100));

  if (s.vpn) chips.appendChild(chip('VPN', s.vpn, s.vpn === 'healthy' ? 'good' : s.vpn === 'up' || s.vpn === 'starting' ? 'warn' : 'bad'));
  if (s.tailscale === 'up' || s.tailscale === 'down') chips.appendChild(chip('Tailscale', s.tailscale, s.tailscale === 'up' ? 'good' : 'bad'));
  if (s.load) chips.appendChild(chip('Load', s.load.map(x => x.toFixed(1)).join(' '), ''));

  $('#containers-sum').textContent = `All containers (${s.counts.running} running, ${s.counts.total - s.counts.running} not)`;
  const list = $('#container-list');
  list.textContent = '';
  for (const c of s.containers) {
    const li = h('li');
    li.title = c.status;
    li.appendChild(h('span', null, c.name));
    li.appendChild(h('span', `st ${c.state}${c.problem ? ' flagged' : ''}`,
      c.ignored && c.state === 'stopped' ? (c.restartPolicy === 'no' ? 'stopped (restart off)' : 'stopped (expected)') : c.state));
    list.appendChild(li);
  }
}

setInterval(() => {
  if (!lastStatus || lastStatus.unconfigured) return;
  const sub = $('#nas-sub');
  if (lastStatus.ok && sub.dataset.base) sub.textContent = `${sub.dataset.base} · ${ago(lastStatus.at)}`;
  else if (!lastStatus.ok) sub.textContent = 'Unreachable · ' + ago(lastStatus.at);
}, 10000);
setInterval(renderList, 5 * 60 * 1000);   // keeps the Today/Yesterday groups honest

function setStatusVisible(show) {
  document.body.classList.toggle('hide-status', !show);
  try { localStorage.setItem('statusVisible', show ? '1' : '0'); } catch {}
  updateStatusButton();
}

// ---------------- settings ----------------

const form = $('#settings-form');
function presetFor(c) {
  if (c.agent !== 'custom') return 'claude';
  const p = cfgInfo.presets.find(x => x.command && x.command === c.customCommand);
  return p ? p.id : 'custom';
}
function syncSettingsVisibility() {
  const preset = form.preset.value;
  const p = cfgInfo.presets.find(x => x.id === preset) || {};
  $('#preset-note').textContent = p.note || '';
  $('#row-command').hidden = preset === 'claude';
  $('#row-model').hidden = preset !== 'claude';
  const auto = form.querySelector('input[name=mode][value=autopilot]');
  auto.disabled = preset !== 'claude';
  if (auto.disabled && auto.checked) form.querySelector('input[name=mode][value=suggest]').checked = true;
  $('#row-accept').hidden = !auto.checked;
}
function openSettings() {
  const c = cfgInfo.config;
  const sel = form.preset;
  sel.textContent = '';
  for (const p of cfgInfo.presets) { const o = h('option', null, p.label); o.value = p.id; sel.appendChild(o); }
  form.nasName.value = c.nasName || '';
  form.host.value = c.host || '';
  form.port.value = c.port || 22;
  form.user.value = c.user || '';
  form.sshKey.value = c.sshKey || '';
  sel.value = presetFor(c);
  form.customCommand.value = c.customCommand || '';
  form.model.value = c.model || '';
  form.querySelector(`input[name=mode][value=${c.mode === 'autopilot' ? 'autopilot' : 'suggest'}]`).checked = true;
  form.accept.checked = c.mode === 'autopilot';
  form.statusIntervalSec.value = c.statusIntervalSec || 60;
  form.vpnContainer.value = c.vpnContainer || '';
  form.ignoreStopped.value = (c.ignoreStopped || []).join(', ');
  form.includeContext.checked = c.includeContext !== false;
  $('#settings-title').textContent = cfgInfo.configured ? 'Settings' : 'Set up NAS_BOT';
  $('#settings-close').hidden = !cfgInfo.configured;
  $('#settings-msg').textContent = '';
  $('#settings-msg').className = 'sheet-msg';
  syncSettingsVisibility();
  $('#settings').hidden = false;
  form.host.focus();
}
function closeSettings() { if (cfgInfo.configured) $('#settings').hidden = true; }
function readSettings() {
  const preset = form.preset.value;
  return {
    nasName: form.nasName.value.trim() || 'My NAS',
    host: form.host.value.trim(),
    port: parseInt(form.port.value, 10) || 22,
    user: form.user.value.trim(),
    sshKey: form.sshKey.value.trim(),
    agent: preset === 'claude' ? 'claude' : 'custom',
    customCommand: preset === 'claude' ? '' : form.customCommand.value.trim(),
    model: form.model.value.trim(),
    mode: form.querySelector('input[name=mode]:checked').value,
    statusIntervalSec: parseInt(form.statusIntervalSec.value, 10) || 60,
    vpnContainer: form.vpnContainer.value.trim(),
    ignoreStopped: form.ignoreStopped.value.split(',').map(x => x.trim()).filter(Boolean),
    includeContext: form.includeContext.checked
  };
}
function settingsMsg(text, kind) { const m = $('#settings-msg'); m.textContent = text; m.className = 'sheet-msg' + (kind ? ' ' + kind : ''); }

form.preset.addEventListener('change', () => {
  const p = cfgInfo.presets.find(x => x.id === form.preset.value);
  if (p && p.id !== 'claude' && p.id !== 'custom') form.customCommand.value = p.command;
  if (p && p.id === 'custom') form.customCommand.value = '';
  syncSettingsVisibility();
});
form.querySelectorAll('input[name=mode]').forEach(r => r.addEventListener('change', syncSettingsVisibility));
$('#settings-close').addEventListener('click', closeSettings);
$('#settings-data').addEventListener('click', () => nas.openFolder('workspace'));
$('#settings-test').addEventListener('click', async () => {
  settingsMsg('Connecting…');
  const r = await nas.testConfig(readSettings());
  settingsMsg(r.ok ? r.summary : `Couldn't connect: ${r.error}`, r.ok ? 'ok' : 'err');
});
form.addEventListener('submit', async e => {
  e.preventDefault();
  const c = readSettings();
  if (c.mode === 'autopilot' && !form.accept.checked) { settingsMsg('Tick the box to confirm you understand Autopilot, or choose Suggest.', 'err'); return; }
  const r = await nas.saveConfig(c);
  if (!r.ok) { settingsMsg(r.errors.join('\n'), 'err'); return; }
  await loadConfig();
  $('#settings').hidden = true;
  toast('Saved');
  if (activeId) renderChat(chats.get(activeId));
});

async function loadConfig() {
  cfgInfo = await nas.getConfig();
  const c = cfgInfo.config;
  const badge = $('#mode-badge');
  badge.textContent = c.mode === 'autopilot' ? 'AUTOPILOT' : 'Suggest mode';
  badge.classList.toggle('autopilot', c.mode === 'autopilot');
  badge.title = c.mode === 'autopilot' ? 'The agent runs SSH commands by itself. Click to change.' : 'Nothing runs until you click Run. Click to change.';
  $('#nas-name').textContent = c.nasName || 'NAS';
  $('#empty-text').innerHTML = c.mode === 'autopilot'
    ? 'Ask in plain language. <b>Autopilot is on</b>: your agent runs commands on the NAS by itself.'
    : 'Ask in plain language. In Suggest mode your agent writes the commands and you click <b>Run</b> to execute them on the NAS.';
  updateComposer();
}

// ---------------- wiring ----------------

$('#composer').addEventListener('submit', e => {
  e.preventDefault();
  if (activeId && runs.has(activeId)) return;
  const text = input.value;
  if (!text.trim()) return;
  input.value = '';
  drafts.set(activeId || '', '');
  autosize();
  sendPrompt(text);
});
input.addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    $('#composer').requestSubmit();
  }
});
function autosize() {
  input.style.height = 'auto';
  input.style.height = Math.min(input.scrollHeight, 200) + 'px';
}
input.addEventListener('input', autosize);

btnStop.addEventListener('click', () => { if (activeId) nas.stop(activeId); });
$('#btn-new').addEventListener('click', newChat);
$('#btn-notes').addEventListener('click', () => nas.openFolder('workspace'));
$('#btn-settings').addEventListener('click', openSettings);
$('#mode-badge').addEventListener('click', openSettings);
$('#btn-status').addEventListener('click', () => setStatusVisible(document.body.classList.contains('hide-status')));
$('#btn-refresh').addEventListener('click', () => { $('#btn-refresh').classList.add('spin'); nas.refreshStatus(); });
document.addEventListener('click', e => {
  const q = e.target.closest('[data-quick]');
  if (q && !q.disabled) { sendPrompt(q.dataset.quick, { newChat: true, title: q.textContent.trim() }); return; }
  const s = e.target.closest('[data-suggest]');
  if (s && !s.disabled) { sendPrompt(s.dataset.suggest); return; }
  const a = e.target.closest('.md a[href]');
  if (a) { e.preventDefault(); nas.openExternal(a.getAttribute('href')); }
});
document.addEventListener('keydown', e => {
  const mod = IS_MAC ? e.metaKey : e.ctrlKey;
  if (e.key === 'Escape') {
    if (!$('#settings').hidden) { closeSettings(); return; }
    if (activeId && runs.has(activeId) && !(e.target.closest && e.target.closest('.ci-rename'))) nas.stop(activeId);
  }
  if (mod && e.key.toLowerCase() === 'n') { e.preventDefault(); newChat(); }
  if (mod && e.key === ',') { e.preventDefault(); openSettings(); }
});

nas.onEvent(onEvent);
nas.onStatus(renderStatus);

(async function init() {
  document.body.classList.add('platform-' + nas.platform);
  const key = IS_MAC ? 'Cmd' : 'Ctrl';
  const dictate = IS_WIN ? ' · Win+H to dictate' : IS_MAC ? ' · press Fn twice to dictate' : '';
  $('#composer-hint').textContent = `Enter to send · Shift+Enter for a new line${dictate} · ${key}+N new chat`;
  $('#btn-new').title = `New chat (${key}+N)`;

  let pref = null;
  try { pref = localStorage.getItem('statusVisible'); } catch {}
  setStatusVisible(pref === null ? window.innerWidth >= 1150 : pref === '1');

  await loadConfig();
  const res = await nas.listChats();
  index = (res && res.chats) || [];
  renderList();
  if (res && res.activeId && index.some(m => m.id === res.activeId)) {
    const chat = await getChat(res.activeId);
    if (chat) { activeId = chat.id; renderChat(chat); renderList(); }
  } else {
    renderChat(null);
  }
  updateComposer();
  if (!cfgInfo.configured) openSettings(); else input.focus();
})();
