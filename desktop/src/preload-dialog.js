'use strict';
// For the app's own small windows (settings, printer picker, Printers). Never loaded into
// a website.
const { contextBridge, ipcRenderer } = require('electron');

const CHANNELS = new Set(['settings:get', 'settings:save', 'settings:reload', 'settings:find', 'settings:quit', 'settings:logs', 'settings:zoom', 'settings:printers', 'settings:update', 'picker:get', 'picker:done', 'printers:call', 'printers:pick', 'printers:export', 'printers:logs']);

contextBridge.exposeInMainWorld('ultrapos', {
  invoke(channel, ...args) {
    if (!CHANNELS.has(channel)) return Promise.reject(new Error(`Unknown channel ${channel}`));
    return ipcRenderer.invoke(channel, ...args);
  },
});
