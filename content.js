// Copyright 2025 Google LLC.
// SPDX-License-Identifier: Apache-2.0

// Wrapped in an IIFE so top-level const/function declarations don't collide
// if this content script is ever injected more than once into the same
// document (a classic, non-module script re-executed in an existing global
// throws "Can't create duplicate variable" on a repeated top-level const —
// confirmed happening in Safari).
// TODO: Unwrap once Safari stops running content scripts again in a world
// they already ran in (https://webkit.org/b/330105, fixed by
// https://github.com/WebKit/WebKit/pull/79008).
(() => {

// Blob structured-clone across the MAIN-world/isolated-world content script
// boundary isn't part of the DOM spec (isolated worlds are a
// WebExtensions-only construct) and isn't reliably supported by every
// engine, so anything crossing that boundary goes as a transferred
// ArrayBuffer instead. Chrome and Firefox send the background's Blob
// directly, and it's chunked here.
const TRANSFER_CHUNK_SIZE = 4 * 1024 * 1024; // 4 MiB

// Safari serializes runtime messages as JSON, so a Blob or ArrayBuffer sent
// between the background page and this content script arrives as `{}`.
// There, file bytes are pushed/pulled via background.js's
// storeFileDataChunk/getFileDataMeta/getFileDataChunk actions as a sequence
// of small base64-encoded chunks, rather than relying on a single message
// carrying the whole (potentially multi-GiB) payload. Chrome (with
// "message_serialization": "structured_clone") and Firefox send the Blob
// itself.
const IS_SAFARI = chrome.runtime.getURL('').startsWith('safari-web-extension://');
const SAFARI_CHUNK_SIZE = 4 * 1024 * 1024; // 4 MiB pre-encode -- must match background.js

function sendRuntimeMessage(message) {
  return new Promise((resolve) => chrome.runtime.sendMessage(message, resolve));
}

// Whether a Blob survives runtime messaging in both directions. The Safari
// manifest asks for "message_serialization": "structured_clone" too, so the
// chunked transfers stop as soon as a Safari version honors it.
// TODO: Remove this probe, and the chunked transfers, once every supported
// Safari version honors the key (https://webkit.org/b/330104, implemented by
// https://github.com/WebKit/WebKit/pull/79659).
let blobMessagingPromise = null;
function blobsCrossRuntimeMessaging() {
  blobMessagingPromise ??= (async () => {
    if (!IS_SAFARI) return true;
    try {
      const reply = await sendRuntimeMessage({
        action: 'probeBlobMessaging',
        data: { blob: new Blob(['ping']) },
      });
      return (
        reply?.data?.received === true &&
        reply.data.blob instanceof Blob &&
        (await reply.data.blob.text()) === 'pong'
      );
    } catch {
      return false;
    }
  })();
  return blobMessagingPromise;
}

// Pushes dataChunks (real ArrayBuffers, already chunked for the
// window.postMessage hop from the MAIN world) to background.js in bounded,
// base64-encoded pieces.
async function safariStoreFileData({ hash, blob: fileBlob, dataChunks, mimeType }) {
  const blob = fileBlob ?? new Blob(dataChunks);
  const totalChunks = Math.max(1, Math.ceil(blob.size / SAFARI_CHUNK_SIZE));
  const transferId = crypto.randomUUID();
  let result;
  for (let i = 0; i < totalChunks; i++) {
    const slice = blob.slice(i * SAFARI_CHUNK_SIZE, (i + 1) * SAFARI_CHUNK_SIZE);
    const base64 = new Uint8Array(await slice.arrayBuffer()).toBase64();
    const resp = await sendRuntimeMessage({
      action: 'storeFileDataChunk',
      data: { transferId, hash, mimeType, chunkIndex: i, totalChunks, base64, totalSize: blob.size },
    });
    if (resp?.error) return { error: resp.error, errorName: resp.errorName };
    result = resp?.data;
  }
  return result;
}

// Stages bytes the page fetched for the background (see fetchResource() in
// background.js) in bounded, base64-encoded pieces, and returns the ID they
// are staged under.
async function safariStagePageFetched(blob) {
  const id = crypto.randomUUID();
  const totalChunks = Math.max(1, Math.ceil(blob.size / SAFARI_CHUNK_SIZE));
  for (let i = 0; i < totalChunks; i++) {
    const slice = blob.slice(i * SAFARI_CHUNK_SIZE, (i + 1) * SAFARI_CHUNK_SIZE);
    await sendRuntimeMessage({
      action: 'stagePageFetchedChunk',
      data: { id, chunkIndex: i, totalChunks, base64: new Uint8Array(await slice.arrayBuffer()).toBase64() },
    });
  }
  return id;
}

// Pulls a cached resource's bytes from background.js by hash, in bounded,
// base64-encoded pieces, decoding each into a real ArrayBuffer here (in this
// realm) for the subsequent window.postMessage hop to the MAIN world.
async function safariFetchDataChunksByHash(hash) {
  const meta = await sendRuntimeMessage({ action: 'getFileDataMeta', data: { hash } });
  if (!meta?.data?.found) return null;
  const { totalChunks, mimeType } = meta.data;
  const dataChunks = [];
  for (let i = 0; i < totalChunks; i++) {
    const resp = await sendRuntimeMessage({
      action: 'getFileDataChunk',
      data: { hash, chunkIndex: i },
    });
    dataChunks.push(Uint8Array.fromBase64(resp.data.base64).buffer);
  }
  return { dataChunks, mimeType };
}

// Returns a Blob the background sent as `dataChunks` for the MAIN world.
// That's normally the Blob itself, which shares the file's data:
// ArrayBuffer chunks hold a whole copy in this script's memory, and the page
// then copies them again into a Blob of its own. main-world.js builds a
// Blob from `dataChunks` either way, so it takes both. `asChunks` asks for
// transferable ArrayBuffer chunks, sized for the window.postMessage hop,
// which main-world.js requests if a Blob ever fails to reach it intact.
async function toPageChunks(blob, asChunks) {
  if (!asChunks) return { chunks: [blob], mimeType: blob.type };
  const chunks = [];
  for (let offset = 0; offset < blob.size; offset += TRANSFER_CHUNK_SIZE) {
    chunks.push(
      await blob.slice(offset, offset + TRANSFER_CHUNK_SIZE).arrayBuffer()
    );
  }
  return { chunks, mimeType: blob.type };
}

// getFileData responses carry the Blob the background sent (Chrome and
// Firefox), or `false` when it found no cached resource for the hash.
// (Safari never reaches here — see finalizeResponseData below.)
async function normalizeFileDataForMainWorld(payload, asChunks) {
  if (!(payload?.data instanceof Blob)) return;
  const { chunks } = await toPageChunks(payload.data, asChunks);
  payload.dataChunks = chunks;
  delete payload.data;
}

function collectTransferables(payload) {
  const transferables = [];
  for (const chunk of payload?.dataChunks || []) {
    if (chunk instanceof ArrayBuffer) transferables.push(chunk);
  }
  for (const font of payload?.fonts || []) {
    for (const chunk of font.dataChunks || []) {
      if (chunk instanceof ArrayBuffer) transferables.push(chunk);
    }
  }
  return transferables;
}

// For each font in a rewriteStylesheet response, turns the Blob the
// background sent (Chrome and Firefox) into `dataChunks`. (Safari never
// reaches here — see finalizeResponseData below.)
async function resolveFontBlobs(responseData, asChunks) {
  const fonts = responseData?.fonts;
  if (!fonts?.length) return;
  await Promise.all(
    fonts.map(async (font) => {
      if (!(font.blob instanceof Blob)) return;
      const { chunks, mimeType } = await toPageChunks(font.blob, asChunks);
      font.dataChunks = chunks;
      font.mimeType = mimeType;
      delete font.blob;
    })
  );
}

// Dispatches to the single-message path or, where Blobs don't survive
// runtime messaging, the chunked-pull path, for a getFileData or
// resolveDeclarativeResource response, or a rewriteStylesheet response's
// fonts.
async function finalizeResponseData(action, payload, asChunks) {
  if (await blobsCrossRuntimeMessaging()) {
    await normalizeFileDataForMainWorld(payload, asChunks);
    await resolveFontBlobs(payload, asChunks);
    return;
  }
  if (
    (action === 'getFileData' || action === 'resolveDeclarativeResource') &&
    payload?.hash
  ) {
    const result = await safariFetchDataChunksByHash(payload.hash);
    if (result) {
      payload.dataChunks = result.dataChunks;
      payload.mimeType = payload.mimeType ?? result.mimeType;
    }
    delete payload.data;
  }
  if (payload?.fonts?.length) {
    await Promise.all(
      payload.fonts.map(async (font) => {
        if (!font.hash) return;
        const result = await safariFetchDataChunksByHash(font.hash);
        if (result) {
          font.dataChunks = result.dataChunks;
          font.mimeType = result.mimeType;
        }
        delete font.blob;
        delete font.hash;
      })
    );
  }
}

// The actions a page may send the background through the relays below: the
// ones main-world.js uses. Anything else the background handles is for the
// extension's own pages, or for this script (the Safari chunk transfers and
// the move to native storage), and the background trusts those callers, so
// no page may reach them.
const PAGE_ACTIONS = new Set([
  'requestFileHandle',
  'getFileData',
  'storeFileData',
  'deleteResource',
  'resolveDeclarativeResource',
  'rewriteStylesheet',
  'getWorkerPatchSetting',
  'getFetchPatchSetting',
  'getPublicHashListSetting',
]);
const SETTINGS_ACTIONS = new Set([
  'getWorkerPatchSetting',
  'getFetchPatchSetting',
  'getPublicHashListSetting',
]);

// Two response headers of this document matter to COS, and an extension
// can't see the response, so the document is fetched again, once, the first
// time either is needed. The request goes through the page's own service
// worker, as the navigation did, and runs in this isolated world, so page
// script can't answer it.
//   - Cross-Origin-Storage-Allow-Origin, the ceiling on what an `origins`
//     list written from this document may name
//     (https://wicg.github.io/cross-origin-storage/#allow-origin-header).
//   - Permissions-Policy, for the cross-origin-storage feature
//     (https://wicg.github.io/cross-origin-storage/#permissions-policy-integration).
let documentHeadersPromise = null;
function documentHeaders() {
  documentHeadersPromise ??= (async () => {
    const none = { ceiling: null, policy: null };
    if (!/^https?:$/.test(location.protocol)) return none;
    // Firefox's content-script fetch() runs as the extension; content.fetch
    // runs as the page, like the navigation.
    const pageFetch = globalThis.content?.fetch?.bind(globalThis.content);
    // Chrome sends this script's requests to the network, past the page's
    // service worker. On a page a service worker controls, the navigation's
    // headers may come from that worker, for example from cos-serviceworker
    // (https://github.com/tomayac/cos-serviceworker), so main-world.js reads
    // them through the worker. Page script could forge that answer, the same
    // price paid below for documents only a service worker serves.
    if (!pageFetch && navigator.serviceWorker?.controller) {
      const answer = await askMainWorldForHeaders();
      if (answer) return answer;
    }
    try {
      const response = await (pageFetch ?? fetch)(location.href, {
        cache: 'force-cache',
        credentials: 'include',
      });
      response.body?.cancel().catch(() => {});
      if (response.ok) {
        return {
          ceiling: response.headers.get('cross-origin-storage-allow-origin'),
          policy: response.headers.get('permissions-policy'),
        };
      }
    } catch {}
    // Chrome sends this script's requests to the network, past the page's
    // service worker, so a document only its service worker serves isn't
    // found that way. main-world.js reads the headers then, with the fetch()
    // it captured before any page script ran. Page script could forge that
    // answer, which is the price of supporting such documents at all.
    return (await askMainWorldForHeaders()) ?? none;
  })();
  return documentHeadersPromise;
}

function askMainWorldForHeaders() {
  return new Promise((resolve) => {
    const id = crypto.randomUUID();
    const onReply = (event) => {
      if (event.source !== window || event.data?.source !== 'cos-headers-reply') return;
      if (event.data.id !== id) return;
      window.removeEventListener('message', onReply);
      clearTimeout(timer);
      resolve({ ceiling: event.data.ceiling ?? null, policy: event.data.policy ?? null });
    };
    const timer = setTimeout(() => {
      window.removeEventListener('message', onReply);
      resolve(null);
    }, 5000);
    window.addEventListener('message', onReply);
    window.postMessage({ source: 'cos-headers-query', id }, location.origin);
  });
}

async function documentScopeCeiling() {
  return (await documentHeaders()).ceiling;
}

// ── Permissions Policy ──────────────────────────────────────────────────────
//
// Browsers ignore a policy-controlled feature they don't implement, so the
// extension evaluates cross-origin-storage itself, following Permissions
// Policy's inherited-policy algorithm with the default allowlist 'self'.

// An allowlist: { all, self, src, origins }. `self` and `src` stand for the
// origins given for them where the allowlist is matched.
function allowlistMatches(allowlist, origin, { selfOrigin, srcOrigin }) {
  return (
    allowlist.all ||
    (allowlist.self && origin === selfOrigin) ||
    (allowlist.src && origin === srcOrigin) ||
    allowlist.origins.has(origin)
  );
}

// The cross-origin-storage member of a Permissions-Policy header, a
// structured-field dictionary such as `cross-origin-storage=(self
// "https://a.example")`. Null when the header doesn't mention the feature.
function policyHeaderAllowlist(value) {
  if (!value) return null;
  const match = /(?:^|,)\s*cross-origin-storage\s*=\s*(\([^)]*\)|[^,]*)/.exec(value);
  if (!match) return null;
  const allowlist = { all: false, self: false, src: false, origins: new Set() };
  const members = match[1].trim().replace(/^\(|\)$/g, '').trim();
  for (const member of members.split(/\s+/).filter(Boolean)) {
    if (member === '*') allowlist.all = true;
    else if (member === 'self') allowlist.self = true;
    else if (/^".*"$/.test(member)) {
      try {
        allowlist.origins.add(new URL(member.slice(1, -1)).origin);
      } catch {}
    }
  }
  return allowlist;
}

// The cross-origin-storage directive of an iframe's `allow` attribute, such
// as `cross-origin-storage` or `cross-origin-storage 'self' https://a.example`.
// A bare feature name means 'src'. Null when the attribute doesn't mention it.
function allowAttributeAllowlist(value) {
  for (const directive of String(value || '').split(';')) {
    const [feature, ...members] = directive.trim().split(/\s+/);
    if (feature !== 'cross-origin-storage') continue;
    const allowlist = { all: false, self: false, src: !members.length, origins: new Set() };
    for (const member of members) {
      if (member === '*') allowlist.all = true;
      else if (member === "'self'") allowlist.self = true;
      else if (member === "'src'") allowlist.src = true;
      else if (member !== "'none'") {
        try {
          allowlist.origins.add(new URL(member).origin);
        } catch {}
      }
    }
    return allowlist;
  }
  return null;
}

// Asks the parent's content script about the <iframe> this document is in.
// Resolves to { allow, parentOrigin, parentAllowed }, or null when nothing
// answers, which is the case for a parent this extension doesn't run in.
function askParentAboutContainer() {
  return new Promise((resolve) => {
    const nonce = crypto.randomUUID();
    const onReply = (event) => {
      if (event.source !== window.parent) return;
      if (event.data?.source !== 'cos-policy-reply' || event.data.nonce !== nonce) return;
      window.removeEventListener('message', onReply);
      clearTimeout(timer);
      resolve(event.data);
    };
    const timer = setTimeout(() => {
      window.removeEventListener('message', onReply);
      resolve(null);
    }, 3000);
    window.addEventListener('message', onReply);
    window.parent.postMessage({ source: 'cos-policy-query', nonce }, '*');
  });
}

// Answers a child frame's question about its <iframe>.
window.addEventListener('message', async (event) => {
  if (event.data?.source !== 'cos-policy-query' || !event.source) return;
  const frame = [...document.querySelectorAll('iframe, frame')].find(
    (element) => element.contentWindow === event.source
  );
  if (!frame) return;
  event.source.postMessage(
    {
      source: 'cos-policy-reply',
      nonce: event.data.nonce,
      allow: frame.getAttribute('allow'),
      parentOrigin: location.origin,
      parentAllowed: await permissionsPolicyAllows(),
    },
    '*'
  );
});

let policyPromise = null;
function permissionsPolicyAllows() {
  policyPromise ??= (async () => {
    const header = policyHeaderAllowlist((await documentHeaders()).policy);
    if (
      header &&
      !allowlistMatches(header, location.origin, { selfOrigin: location.origin })
    ) {
      return false;
    }
    if (window.parent === window) return true;
    const container = await askParentAboutContainer();
    if (!container) {
      // No content script in the parent. Fall back to the default allowlist
      // where the browser says who the parent is.
      const parentOrigin = location.ancestorOrigins?.[0];
      return parentOrigin === undefined || parentOrigin === location.origin;
    }
    if (!container.parentAllowed) return false;
    const declared = allowAttributeAllowlist(container.allow);
    if (declared) {
      // 'src' is the origin the iframe's src names, taken to be this
      // document's own origin, which it is unless the frame has navigated.
      return allowlistMatches(declared, location.origin, {
        selfOrigin: container.parentOrigin,
        srcOrigin: location.origin,
      });
    }
    return location.origin === container.parentOrigin;
  })();
  return policyPromise;
}

// Expose the extension relay URL so test.html can use an always-cross-origin iframe.
document.documentElement.dataset.cosRelayUrl = chrome.runtime.getURL('relay-extension.html');

// Allow pages to query extension settings (e.g. whether PHL is enabled).
// A page posts { source: 'cos-settings-query', action: '<action>', id: '<uuid>' }
// and receives back { source: 'cos-settings-reply', id, ...responseFields }.
// Times out silently when the extension is absent (native API or no extension).
window.addEventListener('message', (event) => {
  if (
    event.source !== window ||
    event.data?.source !== 'cos-settings-query' ||
    !event.data?.id
  ) return;
  const { id, action } = event.data;
  if (!SETTINGS_ACTIONS.has(action)) return;
  chrome.runtime.sendMessage({ action }, (response) => {
    if (chrome.runtime.lastError) return;
    window.postMessage({ source: 'cos-settings-reply', id, ...response.data }, '*');
  });
});

// Forwards what devtools-recorder.js saw the page do to the DevTools panel.
// The recorder runs whether the browser or the polyfill provides the API, and
// so does this relay.
window.addEventListener('message', (event) => {
  if (event.source !== window || event.data?.source !== 'cos-devtools-event') return;
  chrome.runtime.sendMessage({ action: 'devtoolsEvent', data: event.data.event }, () => {
    void chrome.runtime.lastError;
  });
});

window.addEventListener('message', async (event) => {
  if (
    event.source !== window ||
    event.data.source !== 'cos-polyfill-main' ||
    !event.data.id
  ) {
    return;
  }
  const { id, action } = event.data;
  // Shallow-clone the page-origin data payload before mutating — Firefox wraps
  // postMessage data from the main world in Xray Vision, which disallows
  // assigning content-script objects as properties on page-owned objects.
  const data = event.data.data != null ? { ...event.data.data } : event.data.data;

  // Answered here: the Permissions Policy check runs before anything else a
  // getFileHandle() call does, validation included.
  if (action === 'checkPermissionsPolicy') {
    window.postMessage(
      {
        source: 'cos-polyfill-isolated',
        id,
        data: { allowed: await permissionsPolicyAllows() },
      },
      event.origin
    );
    return;
  }

  if (!PAGE_ACTIONS.has(action)) {
    window.postMessage(
      {
        source: 'cos-polyfill-isolated',
        id,
        data: { error: `Unknown action: ${action}`, errorName: 'NotAllowedError' },
      },
      event.origin
    );
    return;
  }
  // The policy answer and the ceiling are only ever this script's own.
  if (
    data &&
    (action === 'requestFileHandle' ||
      action === 'resolveDeclarativeResource' ||
      action === 'rewriteStylesheet')
  ) {
    data.policyAllowed = await permissionsPolicyAllows();
  }
  // Resources the page fetched itself because the background couldn't (see
  // fetchResource() in background.js): each Blob is rebuilt in this realm and
  // handed over the way a store's file is, below.
  if (data?.pageFetched && typeof data.pageFetched === 'object') {
    const converted = {};
    for (const [url, entry] of Object.entries(data.pageFetched)) {
      let blob = null;
      try {
        if (Object.prototype.toString.call(entry?.blob) === '[object Blob]') {
          blob = new Blob([entry.blob], { type: entry.blob.type });
        }
      } catch {
        blob = null;
      }
      if (!blob) continue;
      const out = {
        contentType: typeof entry.contentType === 'string' ? entry.contentType : null,
        ceiling: typeof entry.ceiling === 'string' ? entry.ceiling : null,
      };
      if (await blobsCrossRuntimeMessaging()) {
        out.data = blob;
      } else {
        // The Blob wouldn't survive sendMessage (see the comment on
        // IS_SAFARI), so the bytes are staged in the background in chunks.
        out.stagedId = await safariStagePageFetched(blob);
      }
      converted[String(url)] = out;
    }
    data.pageFetched = converted;
  }
  if (action === 'requestFileHandle' && data) {
    delete data.scopeCeiling;
    if (data.create && data.origins !== undefined && data.origins !== '*') {
      data.scopeCeiling = await documentScopeCeiling();
    }
  }
  // The file of a store reaches the background only as this script builds it
  // below. A page could otherwise name any URL for the background to fetch.
  if (action === 'storeFileData' && data) {
    delete data.blobURL;
    delete data.data;
  }

  if (action === 'storeFileData' && data && 'blob' in data) {
    // main-world.js posts the file as a Blob, which shares its data. Engines
    // that don't carry a Blob across the MAIN-world boundary intact get a
    // reply that makes main-world.js fall back to transferred chunks.
    // Wrapping it in a Blob of our own copies no bytes, and gives later code
    // an object from this realm (Firefox hands the page's own object over
    // behind an Xray wrapper).
    let blob = null;
    try {
      if (Object.prototype.toString.call(data.blob) === '[object Blob]') {
        blob = new Blob([data.blob], { type: data.blob.type });
      }
    } catch {
      blob = null;
    }
    if (!blob) {
      window.postMessage(
        {
          source: 'cos-polyfill-isolated',
          id,
          data: {
            error: 'The file did not reach the extension as a Blob.',
            // Must match BLOB_NOT_RECEIVED in main-world.js.
            errorName: 'COSBlobNotReceived',
          },
        },
        event.origin
      );
      return;
    }
    data.blob = blob;
  }

  if (
    action === 'storeFileData' &&
    (data?.blob || data?.dataChunks) &&
    !(await blobsCrossRuntimeMessaging())
  ) {
    // Bypass the generic single-message path entirely: push the file to
    // background.js via storeFileDataChunk instead (see the comment on
    // IS_SAFARI above for why).
    const result = await safariStoreFileData(data);
    window.postMessage(
      { source: 'cos-polyfill-isolated', id, data: result },
      event.origin
    );
    return;
  }

  if (data && (data.blob || data.dataChunks)) {
    // The file arrives as a Blob, or as an array of transferred ArrayBuffer
    // slices (zero-copy from the main world, sliced there to keep peak memory
    // bounded for large files) to reassemble into one.
    const mimeType = data.mimeType?.['content-type'] || 'application/octet-stream';
    const blob = data.blob
      ? new Blob([data.blob], { type: mimeType })
      : new Blob(data.dataChunks, { type: mimeType });
    delete data.blob;
    delete data.dataChunks;
    data.data = blob;
  }

  // Answers the page. A failure must reach it as `{ error, errorName }`, so
  // the page's promise rejects: resolving with no data looks like success,
  // and a failed store would then pass for a stored file.
  const reply = async (response) => {
    if (!response) {
      window.postMessage(
        {
          source: 'cos-polyfill-isolated',
          id,
          data: {
            error: 'The Cross-Origin Storage extension did not respond.',
            errorName: 'UnknownError',
          },
        },
        event.origin
      );
      return;
    }
    if (response.error) {
      if (response.errorName === 'QuotaExceededError') {
        console.warn(`Cross-Origin Storage: ${response.error}`);
      }
      window.postMessage(
        {
          source: 'cos-polyfill-isolated',
          id,
          data: { error: response.error, errorName: response.errorName },
        },
        event.origin
      );
      return;
    }
    // Developer guidance about what a write exposes, for this page's console.
    for (const warning of response.data?.warnings ?? []) {
      console.warn(`Cross-Origin Storage: ${warning}`);
    }
    await finalizeResponseData(action, response.data, !!data?.transferAsChunks);
    window.postMessage(
      { source: 'cos-polyfill-isolated', id, data: response.data },
      event.origin,
      collectTransferables(response.data)
    );
  };

  chrome.runtime.sendMessage({ action, data }, (response) => {
    if (chrome.runtime.lastError || !response) {
      // Background service worker was unloaded mid-request; retry once after it
      // restarts (sending a new message wakes it up automatically).
      chrome.runtime.sendMessage({ action, data }, (retryResponse) => {
        reply(chrome.runtime.lastError ? null : retryResponse);
      });
      return;
    }
    reply(response);
  });
});

// A file written with `origins: '*'` only becomes visible to other sites once
// the user has interacted with the page (see activatePage() in
// background.js). The events are HTML's activation-triggering input events,
// and only trusted ones count, which a page can't synthesize. Each frame
// reports them at most once a second, since the background forgets an
// interaction whenever the tab loads a new page; it treats an interaction with
// any frame as one with the page.
{
  const ACTIVATION_EVENTS = ['keydown', 'mousedown', 'pointerdown', 'pointerup', 'touchend'];
  let lastReport = -Infinity;
  const onActivation = (event) => {
    if (!event.isTrusted) return;
    if (event.type === 'keydown' && event.key === 'Escape') return;
    if (event.type === 'pointerup' && event.pointerType === 'mouse') return;
    if (event.timeStamp - lastReport < 1000) return;
    lastReport = event.timeStamp;
    chrome.runtime.sendMessage({ action: 'userActivation' }, () => {
      void chrome.runtime.lastError;
    });
  };
  for (const type of ACTIVATION_EVENTS) {
    window.addEventListener(type, onActivation, { capture: true });
  }
}

// Moving files into the browser's own Cross-Origin Storage, for a browser
// that has it (see native-migration.js). In this isolated world,
// `navigator.crossOriginStorage` can only be the browser's own, since the
// polyfill lives in the MAIN world, and a file written from here is stored
// under this page's origin, which is what keeps its readers the same. Page
// scripts can't see or affect any of it.

// The explainer renamed `requestFileHandle()` to `getFileHandle()`;
// implementations built before that still have the old name.
function nativeFileHandle(hash, options) {
  const cos = navigator.crossOriginStorage;
  const get = cos.getFileHandle ?? cos.requestFileHandle;
  return get.call(cos, hash, options);
}

// Writes a file into native COS and reads it back, so the extension's copy is
// only deleted once the browser verifiably has it. Must match
// copyIntoNativeCOS() in migration.js.
async function copyIntoNativeCOS(hash, blob, origins) {
  const options = { create: true };
  if (origins !== undefined) options.origins = origins;
  const writable = await (await nativeFileHandle(hash, options)).createWritable();
  await writable.write(blob);
  await writable.close();
  const stored = await (await nativeFileHandle(hash)).getFile();
  if (stored.size !== blob.size) {
    throw new Error(`Stored ${stored.size} of ${blob.size} bytes`);
  }
}

async function moveFilesIntoNativeCOS() {
  const work = await sendRuntimeMessage({ action: 'getMigrationWork' });
  // One at a time: files can be gigabytes, and this runs behind the page.
  // Every file is written from this page even if the page can already read
  // it (say, one migration.html copied right away): only a write records
  // this origin as a storer, and a successful read proves nothing, since the
  // browser may disclose a file it doesn't share to a random few reads
  // (GREASE'ing) to keep probing unreliable.
  for (const { hash, origins } of work?.data?.files || []) {
    try {
      const response = await sendRuntimeMessage({
        action: 'getFileData',
        data: { hash },
      });
      if (!response?.data) throw new Error(response?.error || 'No response');
      const payload = response.data;
      await finalizeResponseData('getFileData', payload, false);
      if (!payload.dataChunks) throw new Error('Not in the extension cache');
      const blob = new Blob(payload.dataChunks, { type: payload.mimeType || '' });
      await copyIntoNativeCOS(hash, blob, origins);
      await sendRuntimeMessage({ action: 'migrationDone', data: { hash: hash.value } });
    } catch (err) {
      // The file stays in the extension's cache and is tried again on a later
      // visit.
      console.warn(`[COS] Could not move ${hash.value} into the browser's storage:`, err);
    }
  }
}

if ('crossOriginStorage' in navigator) {
  // Behind the page's own loading, so it never competes with it.
  const start = () => setTimeout(() => moveFilesIntoNativeCOS().catch(() => {}), 3000);
  if (document.readyState === 'complete') start();
  else window.addEventListener('load', start, { once: true });
}

})();
