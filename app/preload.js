'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('nas', {
  platform: process.platform,
  // agent
  send: (chatId, prompt, sessionId, history) => ipcRenderer.invoke('agent:send', { chatId, prompt, sessionId, history }),
  stop: chatId => ipcRenderer.invoke('agent:stop', chatId),
  onEvent: cb => ipcRenderer.on('agent:event', (_e, ev) => cb(ev)),
  // chats
  listChats: () => ipcRenderer.invoke('chats:list'),
  loadChat: id => ipcRenderer.invoke('chats:load', id),
  saveChat: chat => ipcRenderer.invoke('chats:save', chat),
  deleteChat: id => ipcRenderer.invoke('chats:delete', id),
  setActive: id => ipcRenderer.invoke('chats:setActive', id),
  // NAS
  refreshStatus: () => ipcRenderer.invoke('nas:refresh'),
  onStatus: cb => ipcRenderer.on('nas:status', (_e, s) => cb(s)),
  runOnNas: (runId, script) => ipcRenderer.invoke('nas:run', { runId, script }),
  stopNasRun: runId => ipcRenderer.invoke('nas:runStop', runId),
  onRunOutput: cb => ipcRenderer.on('nas:runOutput', (_e, d) => cb(d)),
  onRunEnd: cb => ipcRenderer.on('nas:runEnd', (_e, d) => cb(d)),
  openNasTerminal: script => ipcRenderer.invoke('term:openNas', script),
  runLocalTerminal: command => ipcRenderer.invoke('term:runLocal', command),
  // settings + misc
  getConfig: () => ipcRenderer.invoke('config:get'),
  saveConfig: c => ipcRenderer.invoke('config:save', c),
  testConfig: c => ipcRenderer.invoke('config:test', c),
  copy: text => ipcRenderer.invoke('app:copy', text),
  openExternal: url => ipcRenderer.invoke('app:openExternal', url),
  openFolder: which => ipcRenderer.invoke('app:openFolder', which),
  info: () => ipcRenderer.invoke('app:info')
});
