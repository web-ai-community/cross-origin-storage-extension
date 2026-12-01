// Copyright 2026 Google LLC.
// SPDX-License-Identifier: Apache-2.0

// Adds the Cross-Origin Storage panel to DevTools. This page lives as long as
// DevTools is open for the tab, so it keeps the log: activity is recorded from
// the moment DevTools opens, also while the panel is hidden, the way the
// Network panel records requests.

const MAX_ENTRIES = 5000;
const tabId = chrome.devtools.inspectedWindow.tabId;

// Shared with the panel. See `panel.onShown` below.
const log = {
  entries: [],
  preserveLog: false,
  listeners: new Set(),
  add(entry) {
    // A write that finishes replaces the pending entry it reported first.
    const index = this.entries.findLastIndex((existing) => existing.id === entry.id);
    if (index !== -1) {
      this.entries[index] = entry;
      for (const listener of this.listeners) listener({ type: 'update', entry });
      return;
    }
    this.entries.push(entry);
    if (this.entries.length > MAX_ENTRIES) {
      this.entries.splice(0, this.entries.length - MAX_ENTRIES);
    }
    for (const listener of this.listeners) listener({ type: 'add', entry });
  },
  clear() {
    this.entries.length = 0;
    for (const listener of this.listeners) listener({ type: 'clear' });
  },
};

// The service worker can stop while DevTools stays open, which disconnects
// the port. Reconnecting picks recording up again from that point.
function connect() {
  const port = chrome.runtime.connect({ name: 'cos-devtools' });
  port.postMessage({ tabId });
  port.onMessage.addListener((message) => {
    if (message?.type === 'event') log.add(message.event);
  });
  port.onDisconnect.addListener(() => setTimeout(connect, 100));
}
connect();

chrome.devtools.network.onNavigated.addListener((url) => {
  if (!log.preserveLog) log.clear();
  log.add({ type: 'navigation', id: `navigation-${Date.now()}`, time: Date.now(), url });
});

chrome.devtools.panels.create(
  'Cross-Origin Storage',
  'logo-cos.png',
  'devtools-panel.html',
  (panel) => {
    // The first time, the panel's script may not have run yet, so the log is
    // also left on its window for the script to pick up.
    panel.onShown.addListener((panelWindow) => {
      panelWindow.cosDevtoolsLog = log;
      panelWindow.cosDevtoolsAttach?.(log);
    });
  }
);
