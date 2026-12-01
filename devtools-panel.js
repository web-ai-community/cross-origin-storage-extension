// Copyright 2026 Google LLC.
// SPDX-License-Identifier: Apache-2.0

// The Cross-Origin Storage panel. It shows what the inspected page did with
// the API, as devtools-recorder.js observed it, so it reads the same whether
// the browser implements the API or the extension's polyfill does.
//
// Everything shown comes from the page, so it is only ever set as text.

const $ = (selector) => document.querySelector(selector);

const OPERATIONS = {
  lookup: 'getFileHandle()',
  create: 'getFileHandle({create})',
  store: 'Write',
  read: 'getFile()',
};

const RESULTS = {
  hit: 'Hit',
  miss: 'Miss',
  ok: 'OK',
  stored: 'Stored',
  aborted: 'Aborted',
  pending: 'Pending',
};

const IMPLEMENTATIONS = {
  native: 'Browser (native)',
  polyfill: 'Extension (polyfill)',
};

let log = null;
let view = 'resources';
let selected = null;
let renderQueued = false;
// Public Hash List status by hash value: true, false, or 'unavailable'.
const publicHashList = new Map();
let publicHashListPending = false;

// Sizes the way DevTools formats them: decimal units, one decimal place below
// 100 of a unit.
function formatBytes(bytes) {
  if (bytes === null || bytes === undefined) return '—';
  if (bytes < 1000) return `${bytes} B`;
  for (const [unit, size] of [
    ['kB', 1e3],
    ['MB', 1e6],
    ['GB', 1e9],
  ]) {
    const value = bytes / size;
    if (value < 1000 || unit === 'GB') {
      return `${value < 100 ? value.toFixed(1) : Math.round(value)} ${unit}`;
    }
  }
}

function formatTime(time) {
  const date = new Date(time);
  return `${date.toLocaleTimeString(undefined, { hour12: false })}.${String(
    date.getMilliseconds()
  ).padStart(3, '0')}`;
}

const shortHash = (hash) => (hash.length > 16 ? `${hash.slice(0, 12)}…` : hash);

function describeSharing(origins) {
  if (origins === undefined) return 'Same site';
  if (origins === '*') return 'Any origin';
  if (Array.isArray(origins)) return origins.length ? origins.join(', ') : 'Same site';
  return String(origins);
}

function resultLabel(event) {
  return event.result === 'error' ? event.errorName || 'Error' : RESULTS[event.result] || event.result;
}

// The first frame of the page's own stack, as `function (file:line:column)`.
function initiatorLabel(event) {
  const line = event.initiator?.[0];
  if (!line) return '';
  const match = /^at (?:(.*?) \()?(.*?)\)?$/.exec(line);
  if (!match) return line;
  const [, name, location] = match;
  // The file name, or for an inline script, the page it is in.
  let file = location.replace(/^.*\//, '');
  if (file.startsWith(':')) file = location.replace(/^[a-z-]+:\/\//, '');
  return name ? `${name} (${file})` : file;
}

// One row per hash, folding together everything the page did with it.
function resources(events) {
  const byHash = new Map();
  for (const event of events) {
    if (event.type === 'navigation' || !event.hash) continue;
    const key = `${event.algorithm}:${event.hash}`;
    let resource = byHash.get(key);
    if (!resource) {
      resource = {
        key,
        algorithm: event.algorithm,
        hash: event.hash,
        size: null,
        mimeType: '',
        sniffed: false,
        stored: 0,
        storedBy: new Set(),
        served: 0,
        servedTo: new Map(),
        misses: 0,
        errors: 0,
        sharing: undefined,
        origins: new Set(),
        first: event.time,
        last: event.time,
      };
      byHash.set(key, resource);
    }
    resource.last = Math.max(resource.last, event.time);
    resource.origins.add(event.origin);
    if (event.result === 'error') resource.errors++;
    if (event.type === 'lookup' && event.result === 'hit') {
      resource.served++;
      resource.servedTo.set(event.origin, (resource.servedTo.get(event.origin) || 0) + 1);
    }
    if (event.type === 'lookup' && event.result === 'miss') resource.misses++;
    if (event.type === 'create' || event.type === 'store') {
      resource.sharing = event.origins;
    }
    if (event.type === 'store' && event.result === 'stored') {
      resource.stored++;
      resource.storedBy.add(event.origin);
      if (event.size !== null && event.size !== undefined) resource.size = event.size;
    }
    if (event.type === 'read' && event.result === 'ok') {
      if (event.size !== null && event.size !== undefined) resource.size = event.size;
      if (event.mimeType) {
        resource.mimeType = event.mimeType;
        resource.sniffed = Boolean(event.sniffed);
      }
    }
  }
  return [...byHash.values()].sort((a, b) => b.last - a.last);
}

function matchesFilter(text) {
  const filter = $('#filter').value.trim().toLowerCase();
  return !filter || text.toLowerCase().includes(filter);
}

function cell(text, className) {
  const td = document.createElement('td');
  td.textContent = text;
  td.title = text;
  if (className) td.className = className;
  return td;
}

function row(key, cells) {
  const tr = document.createElement('tr');
  tr.dataset.key = key;
  tr.setAttribute('aria-selected', String(selected?.key === key));
  tr.append(...cells);
  tr.addEventListener('click', () => {
    selected = { key, view };
    renderNow();
  });
  return tr;
}

function phlLabel(resource) {
  if (resource.algorithm.toUpperCase() !== 'SHA-256') return 'Not applicable';
  const status = publicHashList.get(resource.hash);
  if (status === true) return 'Yes';
  if (status === false) return 'No';
  if (status === 'unavailable') return 'List not downloaded';
  return 'Checking…';
}

function renderReport(events, list) {
  const stores = events.filter((e) => e.type === 'store' && e.result === 'stored');
  const hits = events.filter((e) => e.type === 'lookup' && e.result === 'hit');
  const sizeOf = (event) => list.find((r) => r.hash === event.hash && r.algorithm === event.algorithm)?.size;
  const sum = (items) => items.reduce((total, item) => total + (sizeOf(item) ?? 0), 0);
  const figures = [
    ['Files stored', String(stores.length)],
    ['Data stored', formatBytes(sum(stores))],
    ['Times served', String(hits.length)],
    ['Data served', formatBytes(sum(hits))],
    ['Misses', String(events.filter((e) => e.type === 'lookup' && e.result === 'miss').length)],
    ['Errors', String(events.filter((e) => e.result === 'error').length)],
  ];
  $('#report').replaceChildren(
    ...figures.map(([label, value]) => {
      const div = document.createElement('div');
      const dt = document.createElement('dt');
      const dd = document.createElement('dd');
      dt.textContent = label;
      dd.textContent = value;
      div.append(dt, dd);
      return div;
    })
  );
}

function renderResources(list) {
  const rows = list
    .filter((r) =>
      matchesFilter([r.algorithm, r.hash, r.mimeType, ...r.origins, describeSharing(r.sharing)].join(' '))
    )
    .map((r) =>
      row(
        r.key,
        [
          cell(`${r.algorithm} ${shortHash(r.hash)}`, 'hash'),
          cell(formatBytes(r.size), 'number'),
          cell(r.mimeType || '—', r.mimeType ? '' : 'dim'),
          cell(r.stored ? '✓' : ''),
          cell(String(r.served), 'number'),
          cell(String(r.misses), 'number'),
          cell(describeSharing(r.sharing), r.sharing === undefined && !r.stored ? 'dim' : ''),
          cell(phlLabel(r)),
          cell([...r.origins].join(', ')),
        ]
      )
    );
  $('#resources').replaceChildren(...rows);
  return rows.length;
}

function renderActivity(events) {
  const rows = [];
  for (const event of events) {
    if (event.type === 'navigation') {
      if (!matchesFilter(event.url)) continue;
      const tr = row(event.id, [cell(formatTime(event.time)), cell(`Navigated to ${event.url}`)]);
      tr.className = 'navigation';
      tr.lastChild.colSpan = 6;
      rows.push(tr);
      continue;
    }
    const result = resultLabel(event);
    if (
      !matchesFilter(
        [event.algorithm, event.hash, event.origin, event.url, result, OPERATIONS[event.type]].join(' ')
      )
    ) {
      continue;
    }
    rows.push(
      row(event.id, [
        cell(formatTime(event.time)),
        cell(OPERATIONS[event.type] || event.type),
        cell(`${event.algorithm} ${shortHash(event.hash)}`, 'hash'),
        cell(result, `result-${event.result}`),
        cell(formatBytes(event.size), 'number'),
        cell(event.origin),
        cell(initiatorLabel(event)),
      ])
    );
  }
  $('#activity').replaceChildren(...rows);
  return rows.length;
}

function definitionList(pairs) {
  const dl = document.createElement('dl');
  for (const [label, value] of pairs) {
    if (value === undefined || value === null || value === '') continue;
    const dt = document.createElement('dt');
    const dd = document.createElement('dd');
    dt.textContent = label;
    if (value instanceof Node) {
      dd.append(value);
    } else {
      dd.textContent = value;
    }
    dl.append(dt, dd);
  }
  return dl;
}

function bulletList(items) {
  const ul = document.createElement('ul');
  for (const item of items) {
    const li = document.createElement('li');
    li.textContent = item;
    ul.append(li);
  }
  return ul;
}

function copyable(text) {
  const span = document.createElement('span');
  const value = document.createElement('span');
  value.className = 'hash';
  value.textContent = text;
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = 'Copy';
  button.addEventListener('click', () => copy(text));
  span.append(value, button);
  return span;
}

// The Clipboard API is not available in DevTools panels, so this goes through
// a selection.
function copy(text) {
  const textarea = document.createElement('textarea');
  textarea.value = text;
  document.body.append(textarea);
  textarea.select();
  document.execCommand('copy');
  textarea.remove();
}

function phlDetails(resource) {
  const label = phlLabel(resource);
  if (publicHashList.get(resource.hash) !== 'unavailable') return label;
  const span = document.createElement('span');
  span.textContent = label;
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = 'Download and check';
  button.addEventListener('click', () => {
    publicHashList.clear();
    requestPublicHashListStatus(true);
  });
  span.append(button);
  return span;
}

function renderDetails(events, list) {
  const details = $('#details');
  const placeholder = () => {
    const p = document.createElement('p');
    p.className = 'placeholder';
    p.textContent = 'Select a row to see its details.';
    return p;
  };
  if (!selected || selected.view !== view) {
    details.replaceChildren(placeholder());
    return;
  }
  if (view === 'resources') {
    const r = list.find((item) => item.key === selected.key);
    if (!r) return details.replaceChildren(placeholder());
    details.replaceChildren(
      definitionList([
        ['Algorithm', r.algorithm],
        ['Hash', copyable(r.hash)],
        ['Size', formatBytes(r.size)],
        ['Content type', r.mimeType ? `${r.mimeType}${r.sniffed ? ' (sniffed)' : ''}` : '—'],
        ['Stored', r.stored ? `Yes, ${r.stored} time${r.stored === 1 ? '' : 's'}` : 'No'],
        ['Stored by', r.storedBy.size ? bulletList([...r.storedBy]) : undefined],
        ['Shared with', describeSharing(r.sharing)],
        ['Public Hash List', phlDetails(r)],
        ['Served', `${r.served} time${r.served === 1 ? '' : 's'}`],
        [
          'Served to',
          r.servedTo.size ? bulletList([...r.servedTo].map(([origin, count]) => `${origin} (${count}×)`)) : undefined,
        ],
        ['Saved', r.served && r.size !== null ? `${formatBytes(r.served * r.size)} not downloaded` : undefined],
        ['Misses', String(r.misses)],
        ['Errors', r.errors ? String(r.errors) : undefined],
        ['First seen', formatTime(r.first)],
        ['Last seen', formatTime(r.last)],
      ])
    );
    return;
  }
  const event = events.find((item) => item.id === selected.key);
  if (!event) return details.replaceChildren(placeholder());
  if (event.type === 'navigation') {
    details.replaceChildren(
      definitionList([
        ['Navigated to', event.url],
        ['Time', formatTime(event.time)],
      ])
    );
    return;
  }
  details.replaceChildren(
    definitionList([
      ['Operation', OPERATIONS[event.type] || event.type],
      ['Result', resultLabel(event)],
      ['Error', event.errorMessage],
      ['Time', formatTime(event.time)],
      ['Duration', event.duration !== undefined ? `${event.duration} ms` : undefined],
      ['Algorithm', event.algorithm],
      ['Hash', copyable(event.hash)],
      ['Size', event.size !== undefined ? formatBytes(event.size) : undefined],
      ['Content type', event.mimeType ? `${event.mimeType}${event.sniffed ? ' (sniffed)' : ''}` : undefined],
      [
        'Shared with',
        event.type === 'create' || event.type === 'store' ? describeSharing(event.origins) : undefined,
      ],
      ['Origin', event.origin],
      ['Frame', event.url],
      ['API', IMPLEMENTATIONS[event.implementation]],
      [
        'Initiator',
        event.initiator?.length
          ? Object.assign(document.createElement('pre'), { textContent: event.initiator.join('\n') })
          : undefined,
      ],
    ])
  );
}

// Asks the extension which SHA-256 hashes are on the Public Hash List. The
// list is only downloaded on request, so until then this reports it missing.
async function requestPublicHashListStatus(download = false) {
  if (publicHashListPending || !log) return;
  const hashes = [
    ...new Set(
      log.entries
        .filter((e) => e.hash && e.algorithm?.toUpperCase() === 'SHA-256' && !publicHashList.has(e.hash))
        .map((e) => e.hash)
    ),
  ];
  if (!hashes.length) return;
  publicHashListPending = true;
  try {
    const response = await chrome.runtime.sendMessage({
      action: 'getPublicHashListStatus',
      data: { hashes, download },
    });
    const status = response?.data;
    for (const hash of hashes) {
      publicHashList.set(hash, status?.available ? status.listed.includes(hash) : 'unavailable');
    }
  } catch {
    // Left unknown; the next render asks again.
  } finally {
    publicHashListPending = false;
  }
  render();
}

// Batches the renders a burst of recorded operations asks for. A timer, and
// not requestAnimationFrame(), which does not fire while DevTools is in the
// background.
function render() {
  if (renderQueued) return;
  renderQueued = true;
  setTimeout(() => {
    renderQueued = false;
    renderNow();
  }, 50);
}

function renderNow() {
  if (!log) return;
  const events = log.entries;
  const list = resources(events);
  const latest = events.findLast((e) => e.implementation);
  $('#implementation').textContent = latest ? `API: ${IMPLEMENTATIONS[latest.implementation]}` : '';
  renderReport(events, list);
  const shown = view === 'resources' ? renderResources(list) : renderActivity(events);
  $('#empty').hidden = shown > 0;
  renderDetails(events, list);
  requestPublicHashListStatus();
}

function showView(name) {
  view = name;
  for (const tab of document.querySelectorAll('[role="tab"]')) {
    const active = tab.id === `tab-${name}`;
    tab.setAttribute('aria-selected', String(active));
    $(`#${tab.getAttribute('aria-controls')}`).hidden = !active;
  }
  renderNow();
}

$('#tab-resources').addEventListener('click', () => showView('resources'));
$('#tab-activity').addEventListener('click', () => showView('activity'));
$('#filter').addEventListener('input', renderNow);
$('#clear').addEventListener('click', () => {
  selected = null;
  log?.clear();
});
$('#preserve-log').addEventListener('change', (event) => {
  if (log) log.preserveLog = event.target.checked;
});

document.documentElement.style.colorScheme =
  chrome.devtools?.panels?.themeName === 'dark' ? 'dark' : 'light';

// Called by devtools.js each time the panel is shown, with the log it keeps.
// It also leaves the log on this window, for when it shows the panel before
// this script has run.
window.cosDevtoolsAttach = (sharedLog) => {
  if (log === sharedLog) return;
  log = sharedLog;
  $('#preserve-log').checked = log.preserveLog;
  log.listeners.add((change) => {
    if (change.type === 'clear') selected = null;
    render();
  });
  render();
};

if (window.cosDevtoolsLog) window.cosDevtoolsAttach(window.cosDevtoolsLog);
