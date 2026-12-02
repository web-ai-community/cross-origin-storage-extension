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
// The column each view is sorted by, as { column, ascending }, or null for the
// default order: the most recently used resource first, activity by time.
const sorting = { resources: null, activity: null };
// Public Hash List status by hash value: true, false, or 'unavailable'.
const publicHashList = new Map();
let publicHashListPending = false;
// What the extension has on record about which origins used each hash, by
// hash value, from all tabs and past sessions. Only the polyfill keeps such
// records: the browser's own implementation keeps its own and does not share
// them. Asked for again whenever the log changes, since the page's own
// operations add to it.
const usage = new Map();
let usagePending = false;
let usageStale = true;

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

// One line of a V8 stack trace, `at function (url:line:column)`, as a short
// label and, where it has one, the place in the source it points to.
function parseFrame(line) {
  const match = /^at (?:(.*?) \()?(.*?)\)?$/.exec(line);
  if (!match) return { label: line };
  let [, name, location] = match;
  // An async frame without a function name, `at async url:line:column`.
  if (!name && location.startsWith('async ')) location = location.slice('async '.length);
  // The file name, or for an inline script, the page it is in.
  let file = location.replace(/^.*\//, '');
  if (file.startsWith(':')) file = location.replace(/^[a-z-]+:\/\//, '');
  const label = name ? `${name} (${file})` : file;
  const position = /^(.*):(\d+):(\d+)$/.exec(location);
  if (!position) return { label };
  const [, url, lineNumber, columnNumber] = position;
  return { label, url, lineNumber: Number(lineNumber), columnNumber: Number(columnNumber) };
}

// The first frame of the page's own stack, as `function (file:line:column)`.
function initiatorLabel(event) {
  const line = event.initiator?.[0];
  return line ? parseFrame(line).label : '';
}

// A frame as a link that opens its source in the Sources panel.
// `openResource()` counts lines and columns from 0, stack traces from 1.
// Browsers without it get the frame as plain text.
function frameLink(frame, text = frame.label) {
  if (!frame.url || typeof chrome.devtools?.panels?.openResource !== 'function') {
    return document.createTextNode(text);
  }
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'link';
  button.textContent = text;
  button.title = `${frame.url}:${frame.lineNumber}:${frame.columnNumber}`;
  button.addEventListener('click', (event) => {
    // Opens the source without also selecting the row.
    event.stopPropagation();
    chrome.devtools.panels.openResource(frame.url, frame.lineNumber - 1, frame.columnNumber - 1);
  });
  return button;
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
        writes: 0,
        writtenBy: new Set(),
        served: 0,
        servedTo: new Map(),
        misses: 0,
        errors: 0,
        sharing: undefined,
        requested: false,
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
      resource.requested = true;
    }
    if (event.type === 'store' && event.result === 'stored') {
      resource.writes++;
      resource.writtenBy.add(event.origin);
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

// What each sortable column sorts by. See `sorting`.
const SORT_KEYS = {
  resources: {
    hash: (r) => `${r.algorithm} ${r.hash}`,
    size: (r) => r.size,
    type: (r) => r.mimeType,
    writes: (r) => r.writes,
    served: (r) => r.served,
    misses: (r) => r.misses,
    sharing: (r) => sharingLabel(r),
    phl: (r) => phlLabel(r),
    usedBy: (r) => usage.get(r.hash)?.origins.length,
    origins: (r) => [...r.origins].join(', '),
  },
  activity: {
    time: (e) => e.time,
    operation: (e) => OPERATIONS[e.type] || e.type,
    hash: (e) => `${e.algorithm} ${e.hash}`,
    result: (e) => resultLabel(e),
    size: (e) => e.size,
    origin: (e) => e.origin,
    initiator: (e) => initiatorLabel(e),
  },
};

// Missing values sort before all others, as in DevTools' data grids.
function compareValues(a, b) {
  const aMissing = a === null || a === undefined || a === '';
  const bMissing = b === null || b === undefined || b === '';
  if (aMissing || bMissing) return bMissing - aMissing;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a).localeCompare(String(b), undefined, { numeric: true });
}

// Sorts by the column the user picked, if any. The sort is stable, so equal
// values keep their default order.
function sorted(items, name) {
  const sort = sorting[name];
  if (!sort) return items;
  const key = SORT_KEYS[name][sort.column];
  const direction = sort.ascending ? 1 : -1;
  return [...items].sort((a, b) => direction * compareValues(key(a), key(b)));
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
    // Picks up what changed outside the log, such as a '*' write the user
    // released by interacting with the page.
    usageStale = true;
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

function isNative() {
  return log?.entries.findLast((e) => e.implementation)?.implementation === 'native';
}

function usedByLabel(resource) {
  return usage.get(resource.hash)?.origins.length.toString() ?? '';
}

// Who may read the resource, from the extension's records. Only the polyfill
// keeps them, and a page's own `origins` request can only widen what is
// stored, so without them this stays empty. A '*' write that waits for a
// user interaction names the sites it waits on in `detailed` form.
function sharingLabel(resource, detailed = false) {
  if (isNative()) return '';
  const record = usage.get(resource.hash);
  if (!record?.stored) return '';
  const current = describeSharing(record.sharing ?? undefined);
  if (!record.pendingGlobal.length || record.sharing === '*') return current;
  return detailed
    ? `Any origin, once the user interacts with a page on ${record.pendingGlobal.join(', ')}. ` +
        `Until then: ${current}`
    : `Any origin after user interaction (${current} until then)`;
}

// What the page asked for, shown when it differs from what is stored.
function requestedSharing(resource) {
  if (!resource.requested) return undefined;
  const requested = describeSharing(resource.sharing);
  const record = usage.get(resource.hash);
  if (!isNative() && record?.stored && requested === describeSharing(record.sharing ?? undefined)) {
    return undefined;
  }
  return requested;
}

// Each origin the extension has on record for the resource, the most recent
// first, as `origin`, then whether it stored the file and when it last used
// it.
function usedByDetails(resource) {
  if (isNative()) return undefined;
  const origins = usage.get(resource.hash)?.origins;
  if (!origins) return 'Checking…';
  if (!origins.length) return 'None on record';
  // The origin the inspected tab is on now. With the log preserved, the
  // resource may also have been used by pages the tab was on before.
  const navigation = log.entries.findLast((e) => e.type === 'navigation');
  let current = [...resource.origins].at(-1);
  try {
    if (navigation) current = new URL(navigation.url).origin;
  } catch {
    // Keeps the last origin that used the resource.
  }
  const items = [...origins]
    .sort((a, b) => String(b.lastAccess ?? '').localeCompare(String(a.lastAccess ?? '')))
    .map((entry) => {
      const notes = [];
      if (entry.origin === current) notes.push('this page');
      if (entry.stored) notes.push('stored it');
      if (entry.lastAccess) {
        const times = `${entry.accesses}${entry.capped ? '+' : ''}×`;
        notes.push(`last used ${new Date(entry.lastAccess).toLocaleString()}, ${times}`);
      }
      return notes.length ? `${entry.origin} (${notes.join(', ')})` : entry.origin;
    });
  return bulletList(items);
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
  // The browser's own implementation keeps who may read a file, and who used
  // it, to itself, so those columns only show with the polyfill.
  const native = isNative();
  for (const column of ['sharing', 'usedBy']) {
    $(`#resources-view th[data-sort="${column}"]`).hidden = native;
  }
  if (native && ['sharing', 'usedBy'].includes(sorting.resources?.column)) sorting.resources = null;
  const rows = sorted(list, 'resources')
    .filter((r) =>
      matchesFilter([r.algorithm, r.hash, r.mimeType, ...r.origins, sharingLabel(r)].join(' '))
    )
    .map((r) =>
      row(
        r.key,
        [
          cell(`${r.algorithm} ${shortHash(r.hash)}`, 'hash'),
          cell(formatBytes(r.size), 'number'),
          cell(r.mimeType || '—', r.mimeType ? '' : 'dim'),
          cell(String(r.writes), 'number'),
          cell(String(r.served), 'number'),
          cell(String(r.misses), 'number'),
          native ? null : cell(sharingLabel(r)),
          cell(phlLabel(r)),
          cell([...r.origins].join(', ')),
          native ? null : cell(usedByLabel(r), 'number'),
        ].filter(Boolean)
      )
    );
  $('#resources').replaceChildren(...rows);
  return rows.length;
}

function initiatorCell(event) {
  const td = cell('');
  const line = event.initiator?.[0];
  if (!line) return td;
  td.title = line.replace(/^at /, '');
  td.append(frameLink(parseFrame(line)));
  return td;
}

function renderActivity(events) {
  const rows = [];
  // Navigations only mean something in time order, so sorting by any other
  // column leaves them out.
  const byTime = !sorting.activity || sorting.activity.column === 'time';
  for (const event of sorted(events, 'activity')) {
    if (event.type === 'navigation') {
      if (!byTime) continue;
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
        initiatorCell(event),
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

// The initiator's whole stack, each frame linking to its source.
function stackList(lines) {
  const ul = document.createElement('ul');
  ul.className = 'stack';
  for (const line of lines) {
    const li = document.createElement('li');
    li.append(frameLink(parseFrame(line), line.replace(/^at /, '')));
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
        ['Writes', String(r.writes)],
        ['Written by', r.writtenBy.size ? bulletList([...r.writtenBy]) : undefined],
        ['Shared with', sharingLabel(r, true)],
        ['Asked to share with', requestedSharing(r)],
        ['Public Hash List', phlDetails(r)],
        ['Used by', usedByDetails(r)],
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
        'Asked to share with',
        event.type === 'create' || event.type === 'store' ? describeSharing(event.origins) : undefined,
      ],
      ['Origin', event.origin],
      ['Frame', event.url],
      ['API', IMPLEMENTATIONS[event.implementation]],
      [
        'Initiator',
        event.initiator?.length ? stackList(event.initiator) : undefined,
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

// Asks the extension which origins it has on record for the hashes in the log.
async function requestUsage() {
  if (usagePending || !usageStale || !log || isNative()) return;
  const hashes = [...new Set(log.entries.filter((e) => e.hash).map((e) => e.hash))];
  usageStale = false;
  if (!hashes.length) return;
  usagePending = true;
  try {
    const response = await chrome.runtime.sendMessage({ action: 'getHashUsage', data: { hashes } });
    for (const [hash, record] of Object.entries(response?.data || {})) usage.set(hash, record);
  } catch {
    // Left as is; the next change to the log asks again.
  } finally {
    usagePending = false;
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

function renderHeaders() {
  for (const [name, sort] of Object.entries(sorting)) {
    for (const th of document.querySelectorAll(`#${name}-view th[data-sort]`)) {
      if (sort?.column === th.dataset.sort) {
        th.setAttribute('aria-sort', sort.ascending ? 'ascending' : 'descending');
      } else {
        th.removeAttribute('aria-sort');
      }
    }
  }
}

function renderNow() {
  if (!log) return;
  renderHeaders();
  const events = log.entries;
  const list = resources(events);
  const latest = events.findLast((e) => e.implementation);
  $('#implementation').textContent = latest ? `API: ${IMPLEMENTATIONS[latest.implementation]}` : '';
  renderReport(events, list);
  const shown = view === 'resources' ? renderResources(list) : renderActivity(events);
  $('#empty').hidden = shown > 0;
  renderDetails(events, list);
  requestPublicHashListStatus();
  requestUsage();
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
// The first click on a column sorts it ascending, the next ones flip it.
for (const name of Object.keys(sorting)) {
  for (const th of document.querySelectorAll(`#${name}-view th[data-sort]`)) {
    th.addEventListener('click', () => {
      const current = sorting[name];
      sorting[name] = {
        column: th.dataset.sort,
        ascending: current?.column === th.dataset.sort ? !current.ascending : true,
      };
      renderNow();
    });
  }
}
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
  usageStale = true;
  $('#preserve-log').checked = log.preserveLog;
  log.listeners.add((change) => {
    if (change.type === 'clear') selected = null;
    usageStale = true;
    render();
  });
  render();
};

if (window.cosDevtoolsLog) window.cosDevtoolsAttach(window.cosDevtoolsLog);
