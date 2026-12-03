// Copyright 2025 Google LLC.
// SPDX-License-Identifier: Apache-2.0

import ResourceManager, { MAX_ORIGINS_PER_RESOURCE } from './resource-manager.js';
import { PublicHashList } from './public-hash-list.js';
import { getSchemefulSite, getSite, isSameSite } from './same-site.js';
import { initTelemetry, recordTelemetryEvent } from './telemetry.js';
import { initNativeMigration, handleMigrationMessage } from './native-migration.js';
import { createSha256, incrementalHexDigest, streamingHexDigest } from './sha256.js';
import { PrivacyMitigations } from './privacy-mitigations.js';

// Proactively checks (via the standard Storage API, supported in Chrome,
// Firefox, and Safari) whether there's plausibly enough room for a resource
// of the given size before attempting to write it, so a doomed multi-GiB
// write can fail fast with a clear error instead of after streaming most of
// the file. This is a best-effort estimate, not a guarantee (the browser's
// reported quota/usage can be approximate, and other tabs/extensions can
// consume space concurrently) -- the actual write is still wrapped
// separately (see storeFileData and storeFileDataChunk below) so a failure
// that slips past this check is still caught and reported the same way.
async function checkStorageQuota(estimatedBytes) {
  if (!navigator.storage?.estimate) return;
  const { quota, usage } = await navigator.storage.estimate();
  if (quota == null || usage == null) return;
  if (quota - usage < estimatedBytes) {
    const err = new Error(
      `Not enough storage available: this resource needs ~${estimatedBytes} bytes, but only ~${quota - usage} bytes remain (quota=${quota}, usage=${usage}).`
    );
    err.cosErrorName = 'QuotaExceededError';
    throw err;
  }
}

// Wraps a raw write failure (e.g. Safari's Cache Storage implementation has
// an undocumented ~2 GiB per-entry ceiling -- writes fail there with a
// generic "Failed writing data to the file system" TypeError, exactly at
// the 2^31-byte boundary, strongly suggesting an internal 32-bit integer
// overflow in WebKit rather than a real quota check, and newer versions crash
// the page instead: https://webkit.org/b/330101) as the standard
// "storage limit exceeded" exception, since from the caller's perspective a
// write that fails at this layer is a storage-capacity problem regardless
// of the underlying engine-specific cause.
function asQuotaError(err) {
  if (err.cosErrorName) return err; // already classified (e.g. by checkStorageQuota)
  const quotaError = new Error(`Failed to write resource to storage: ${err.message}`);
  quotaError.cosErrorName = 'QuotaExceededError';
  return quotaError;
}

// Safari serializes runtime messages as JSON, so a Blob or ArrayBuffer sent
// between this background page and a content script arrives as `{}`
// (https://webkit.org/b/330104). So, where content.js finds that Blobs don't
// survive messaging (blobsCrossRuntimeMessaging()), file bytes are pushed/pulled
// as a sequence of small base64-encoded chunks (getFileDataMeta/
// getFileDataChunk/storeFileDataChunk) rather than as one message carrying
// the whole payload -- this bounds the size of any single message
// regardless of file size. Chrome and Firefox send the Blob itself.
const SAFARI_CHUNK_SIZE = 4 * 1024 * 1024; // 4 MiB pre-encode (~5.3 MiB as base64)

// transferId -> { writer, hash, mimeType, putPromise, bytesWritten }. Chunks
// are streamed straight into cache.put() via a TransformStream as they
// arrive, rather than buffered into one in-memory array first -- for a
// multi-GiB file, buffering the whole thing in this background page's heap
// before ever calling cache.put() risked exhausting memory and losing the
// write entirely. writer.write() awaits backpressure from the cache-storage
// consumer, so peak memory stays bounded regardless of file size.
const pendingSafariWrites = new Map();

// hash.value -> Blob, cached for the duration of a chunked read so
// getFileDataChunk doesn't need to re-open/re-materialize the Cache Storage
// entry on every single chunk request. A Blob is a lightweight handle (not
// raw bytes sitting in this process's heap), so holding one here is cheap
// regardless of file size.
const pendingSafariReads = new Map();

chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  if (reason === 'install') {
    await chrome.storage.local.set({
      workerPatchEnabled: false,
      // The fetch() integration is opt-in for the same reason the Worker
      // patch is: it replaces a global that bot-detection systems inspect.
      // Off by default, enabled in options.html.
      fetchPatchEnabled: false,
      // The Public Hash List gates the global scope, as it will in browsers
      // that ship COS. It can be switched off in options.html.
      publicHashListEnabled: true,
      phlGateOnByDefault: true,
    });
  } else if (reason === 'update') {
    // Settings of the simulated permission prompt, which is gone.
    await chrome.storage.local.remove(['showPrompt', 'cosPermissions']);
    // The gate used to be opt-in. It is the mitigation every other one
    // builds on, so an update switches it on once, and leaves any later
    // choice in options.html alone.
    const { phlGateOnByDefault } = await chrome.storage.local.get('phlGateOnByDefault');
    if (!phlGateOnByDefault) {
      await chrome.storage.local.set({
        publicHashListEnabled: true,
        phlGateOnByDefault: true,
      });
    }
  }
});

const publicHashList = new PublicHashList();
// While the list is being parsed, keep the provenance comments for whatever
// is in COS, so phl-details.html can show where those resources were seen
// without downloading the list a second time.
publicHashList.provenanceHashes = async () => {
  await resourceManager.ready();
  return new Set(resourceManager.getAllHashes());
};

/**
 * How `origin`, running under the top-level site `partition`, may read a
 * stored hash, per "determine COS disclosure" in the spec
 * (https://wicg.github.io/cross-origin-storage/#reading-files):
 *   - 'storing'    through a storing grant under `partition`;
 *   - 'list'       through a list grant written under `partition`;
 *   - 'list-cross' through a first-party list grant written under another
 *                  top-level site;
 *   - 'global'     through the global grant alone;
 *   - null         not at all.
 *
 * The Public Hash List and GREASE'ing gate 'global' alone. The cross-site
 * lookup budget charges every answer but 'storing' and 'list', since those
 * reveal only what was stored under the reader's own top-level site.
 *
 * Grants count under the partition they were written under, so a frame
 * embedded on two sites can't read back on one what it wrote on the other. A
 * list written first-party also admits its origins wherever they run
 * first-party.
 */
async function grantFor(hash, origin, partition) {
  const site = await getSchemefulSite(origin);
  if (site && partition) {
    for (const grant of resourceManager.getStoringGrants(hash)) {
      if (
        grant.partition === partition &&
        (await getSchemefulSite(grant.origin)) === site
      ) {
        return 'storing';
      }
    }
    const firstParty = site === partition;
    let crossPartition = false;
    for (const grant of resourceManager.getListGrants(hash)) {
      if ((await getSchemefulSite(grant.origin)) !== site) continue;
      if (grant.partition === partition) return 'list';
      if (grant.firstParty && firstParty) crossPartition = true;
    }
    if (crossPartition) return 'list-cross';
  }
  return resourceManager.isGloballyDisclosable(hash) ? 'global' : null;
}

/**
 * Returns true if the Public Hash List gate should block this hash: the
 * setting is enabled and the hash is not on the list. Callers only ask for a
 * read that qualifies through the global grant alone.
 */
async function isBlockedByPublicHashList(hashValue) {
  const { publicHashListEnabled } = await chrome.storage.local.get(
    'publicHashListEnabled'
  );
  if (!publicHashListEnabled) return false;
  if (await publicHashList.has(hashValue)) return false;
  console.warn(`[COS] Blocked: hash ${hashValue} not in Public Hash List`);
  return true;
}

// Whether `origin` may read a stored file under `partition` through its
// grants and the Public Hash List, before the per-lookup mitigations.
async function mayRead(hashValue, origin, partition) {
  const grant = await grantFor(hashValue, origin, partition);
  if (grant === 'storing' || grant === 'list' || grant === 'list-cross') return true;
  if (grant !== 'global') return false;
  return !(await isBlockedByPublicHashList(hashValue));
}

const mitigations = new PrivacyMitigations({ siteOf: getSchemefulSite });
// For the test suites, which inspect and reset the budgets from this worker.
globalThis.cosMitigations = mitigations;

/**
 * A lookup: of the hashes in `hashValues` (the digests one resource is known
 * by), the first that `origin` under `partition` is told is there, or null.
 * This is every check a read makes before revealing that a file is there:
 * the grants, the cross-site lookup budget, the Public Hash List, and
 * GREASE'ing. The budget is charged at most once per lookup, hit or miss,
 * unless a grant written under the reader's own top-level site answers it.
 * A charged lookup with nothing left to charge reads as a miss.
 *
 * On a disclosure, the hash is remembered for the handle's getFile(), which
 * doesn't look it up again (see mayReadBytes()).
 */
async function lookUp(hashValues, origin, partition) {
  const grants = [];
  for (const value of hashValues) {
    const grant = await grantFor(value, origin, partition);
    if (grant === 'storing' || grant === 'list') return value;
    grants.push(grant);
  }
  if (!(await mitigations.chargeLookup(partition))) return null;
  for (const [i, value] of hashValues.entries()) {
    const grant = grants[i];
    if (grant === 'list-cross') {
      await mitigations.rememberDisclosure(origin, partition, value);
      return value;
    }
    if (grant !== 'global' || (await isBlockedByPublicHashList(value))) continue;
    if (mitigations.shouldGrease(resourceManager.getSizeByHash(value))) continue;
    await mitigations.rememberDisclosure(origin, partition, value);
    return value;
  }
  return null;
}

// Whether a read of a file's bytes, for a handle the page already holds, may
// go ahead. A handle only exists after a lookup disclosed the file, so one
// this origin was recently told about reads without being charged or
// GREASE'd again. Anything else is a lookup of its own: a page can post a
// read to the relay directly, past main-world.js.
async function mayReadBytes(hashValue, origin, partition) {
  const grant = await grantFor(hashValue, origin, partition);
  if (grant === 'storing' || grant === 'list') return true;
  if (
    (await mitigations.wasDisclosed(origin, partition, hashValue)) &&
    (await mayRead(hashValue, origin, partition))
  ) {
    return true;
  }
  return (await lookUp([hashValue], origin, partition)) !== null;
}

// A refused lookup still queries the cache, for a key that's never there, so
// that it takes as long as a genuine miss.
const ABSENT_KEY = 'https://cos.example.com/absent';
async function lookUpNothing() {
  await cache.match(ABSENT_KEY);
}

// The bytes `origin` holds in COS through entries a same-site origin stored,
// for the per-site cap.
async function bytesHeldBySite(origin) {
  const site = await getSchemefulSite(origin);
  let total = 0;
  for (const hash of resourceManager.getAllHashes()) {
    for (const storer of resourceManager.getStoringOrigins(hash)) {
      if ((await getSchemefulSite(storer)) === site) {
        total += resourceManager.getSizeByHash(hash) || 0;
        break;
      }
    }
  }
  return total;
}

// The write-budget check for a store of `size` bytes under `hashValue`, to
// run before the bytes are stored. Returns what to pass to
// `mitigations.commitWrite()` once they are.
async function checkWriteBudget(hashValue, origin, partition, size) {
  const write = {
    size,
    isNew: !resourceManager.isStoringOrigin(hashValue, origin, partition),
    partition,
  };
  if (write.isNew) {
    await mitigations.checkWrite(origin, { ...write, heldBytes: await bytesHeldBySite(origin) });
  }
  return write;
}

// Developer guidance for a "*" write, logged to the page's console: a file
// off the Public Hash List stays readable only to its storing site and its
// origins list. recordWrite() adds the one for a write that waits for a user
// interaction.
async function globalWriteWarnings(hashValue) {
  const warnings = [];
  const { publicHashListEnabled } = await chrome.storage.local.get('publicHashListEnabled');
  if (publicHashListEnabled && !(await publicHashList.has(hashValue))) {
    warnings.push(
      `${hashValue} was stored with origins: '*', but it is not on the Public ` +
        `Hash List, so origins outside its storing site and its origins list ` +
        `can't read it until it is listed. See https://wicg.github.io/cross-origin-storage/#public-hash-list.`
    );
  }
  return warnings;
}

const resourceManager = new ResourceManager();
// Lets the records from before grants were keyed migrate when they load.
resourceManager.siteOf = getSchemefulSite;

initTelemetry({ publicHashList, resourceManager, getSite });

// How a hit's requesting origin relates to the origins that stored the
// resource: 'same' when any of them is same-site with it.
async function siteRelation(hashValue, origin) {
  const storers = resourceManager.getStoringOrigins(hashValue);
  if (!storers.length) return 'unknown';
  const checks = await Promise.all(
    storers.map((storer) => isSameSite(storer, origin))
  );
  return checks.some(Boolean) ? 'same' : 'cross';
}

function countForTelemetry(event, hashValue, origin, api) {
  recordTelemetryEvent({
    hash: hashValue,
    event,
    api,
    origin,
    relation:
      event === 'hit' ? () => siteRelation(hashValue, origin) : undefined,
    describe: () => ({
      size: resourceManager.getSizeByHash(hashValue),
      mimeType: resourceManager.getMimeTypeByHash(hashValue),
    }),
  });
}

// Whether a message comes from one of the extension's own pages (popup,
// options, viewer, ...). Content scripts send with the URL of the page they
// run in.
function fromExtensionPage(sender) {
  return !!sender.url?.startsWith(chrome.runtime.getURL(''));
}

function cosError(name, message) {
  const err = new Error(message);
  err.cosErrorName = name;
  return err;
}

// Empty files are never stored: there's nothing to share, and an empty
// entry only clutters the resource list and the statistics.
function assertNotEmpty(size) {
  if (!size) {
    throw cosError('DataError', 'Cross-Origin Storage does not store empty files.');
  }
}

// Messages reach this background from any web page, through content.js's
// relay, so nothing a message says about who sent it can be trusted: the
// requesting origin is always the origin of the frame the content script
// runs in (`senderOrigin()`), never the message's own `origin` field.

// The actions only the extension's own pages may use. They expose or change
// what every site stored, or what other tabs did.
const EXTENSION_PAGE_ACTIONS = new Set([
  'getResourceForViewer',
  'getTabStats',
  'deleteResourceRecords',
  'resetStats',
  'recordResourceMetadata',
  'getPublicHashListStatus',
  'getPublicHashListProgress',
  'getHashUsage',
  'resetMitigationBudgets',
]);

const HASH_ALGORITHMS = new Set(['SHA-256', 'SHA-384', 'SHA-512']);
const HEX_LENGTHS = { 'SHA-256': 64, 'SHA-384': 96, 'SHA-512': 128 };

// Hash values end up in Cache Storage keys, so only well-formed ones pass.
function assertValidHash(hash) {
  if (
    !HASH_ALGORITHMS.has(hash?.algorithm) ||
    typeof hash.value !== 'string' ||
    !new RegExp(`^[0-9a-f]{${HEX_LENGTHS[hash.algorithm]}}$`).test(hash.value)
  ) {
    throw new TypeError('Invalid hash.');
  }
}

// Above this size, stored files are hashed 4 MiB at a time, so a multi-GiB
// file never sits in this worker's memory whole. Below it, the native digest
// on one buffer is used: the hand-rolled one runs at about 270 MiB/s in V8,
// but only about 33 MiB/s in Firefox. That's about 90 s for a 3 GiB file,
// and Firefox suspends the background page 30 s after its last event even
// while a reply is pending, so such a store fails there
// (https://bugzil.la/2088964).
const NATIVE_VERIFY_MAX_SIZE = 1024 * 1024 * 1024; // 1 GiB

// Stored bytes must match the hash they're stored under. A page can post a
// store to the relay directly, past main-world.js's own check, and a wrong
// file under a widely used hash would reach every site that reads it.
async function assertMatchesHash(hash, blob) {
  const actual =
    hash.algorithm === 'SHA-256' && blob.size > NATIVE_VERIFY_MAX_SIZE
      ? await incrementalHexDigest(blob)
      : await streamingHexDigest(hash.algorithm, blob);
  if (actual !== hash.value) {
    throw cosError('DataError', 'The data does not match the declared hash.');
  }
}

function senderOrigin(sender) {
  try {
    return sender.origin ?? new URL(sender.url).origin;
  } catch {
    return '';
  }
}

// The schemeful site of the top-level page the sender runs under, the key
// the spec puts on storing and list grants. A top-level frame is its own top
// level; for a subframe it's the tab's URL, which comes from the browser, so
// the page can't fake it. Null when the browser doesn't say.
async function senderPartition(sender) {
  try {
    const topLevel =
      sender.frameId === 0 ? senderOrigin(sender) : new URL(sender.tab.url).origin;
    return await getSchemefulSite(topLevel);
  } catch {
    return null;
  }
}

// Whether an origin could itself call getFileHandle(): an https: origin, or a
// loopback http: one. http://*.test origins with an explicit port count too,
// since the extension's own e2e pages run on them (e2e-test.chrome.mjs serves
// them on a port, and Chrome is told to treat them as secure).
function isPotentiallyTrustworthy(url) {
  if (url.protocol === 'https:') return true;
  if (url.protocol !== 'http:') return false;
  const host = url.hostname;
  return (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    (host.endsWith('.test') && url.port !== '') ||
    host === '[::1]' ||
    /^127(\.\d{1,3}){3}$/.test(host)
  );
}

// "parse a COS scope ceiling": the origins a Cross-Origin-Storage-Allow-Origin
// header value names. A malformed value, or one naming '*', authorizes
// nothing, exactly as an absent header does.
function parseScopeCeiling(value) {
  if (value == null) return new Set();
  const ceiling = new Set();
  for (let token of String(value).split(',')) {
    token = token.trim();
    if (!token) continue;
    let url;
    try {
      url = new URL(token);
    } catch {
      return new Set();
    }
    if (!isPotentiallyTrustworthy(url)) return new Set();
    ceiling.add(url.origin);
  }
  return ceiling;
}

// "apply a COS scope ceiling": drops each requested origin the ceiling
// doesn't name. Returns the origins that remain, or undefined (the same-site
// default) when none do, and the ones that were dropped.
function applyScopeCeiling(requestedOrigins, ceiling) {
  const kept = [];
  const dropped = [];
  for (const candidate of requestedOrigins) {
    let origin;
    try {
      origin = new URL(candidate).origin;
    } catch {
      dropped.push(candidate);
      continue;
    }
    if (ceiling.has(origin)) {
      if (!kept.includes(origin)) kept.push(origin);
    } else {
      dropped.push(candidate);
    }
  }
  return { origins: kept.length ? kept : undefined, dropped };
}

// Fetches a resource a host integration names. This worker's request goes to
// the network, so a resource only the page's service worker serves isn't
// found that way. The page then fetches it itself and sends the result along
// as `pageFetched`, keyed by URL (see talkToBridge() in main-world.js), which
// is answered as a Response here. Its bytes are verified against the hash
// like any others. Its Cross-Origin-Storage-Allow-Origin value is the page's
// word only, the price of supporting such resources at all.
async function fetchResource(url, pageFetched) {
  try {
    const response = await fetch(url, { cache: 'no-cache' });
    if (response.ok) return response;
  } catch {}
  const fetched = pageFetched?.[url];
  if (!fetched) return null;
  let blob = fetched.data;
  if (fetched.stagedId) blob = takeStagedPageFetched(fetched.stagedId);
  if (!(blob instanceof Blob)) return null;
  const headers = new Headers();
  if (fetched.contentType) headers.set('content-type', fetched.contentType);
  if (fetched.ceiling != null) {
    headers.set('cross-origin-storage-allow-origin', fetched.ceiling);
  }
  return new Response(blob, { headers });
}

// Bytes content.js staged for fetchResource() in Safari, which doesn't carry
// a Blob through sendMessage, keyed by a random ID. Only content.js stages
// them (pages can't reach the action), and anything not taken goes after a
// minute.
const stagedPageFetched = new Map();
const STAGED_MAX_MS = 60_000;

function stagePageFetchedChunk({ id, chunkIndex, totalChunks, base64 }) {
  let staged = stagedPageFetched.get(id);
  if (!staged) {
    staged = { chunks: new Array(totalChunks), received: 0 };
    stagedPageFetched.set(id, staged);
    setTimeout(() => stagedPageFetched.delete(id), STAGED_MAX_MS);
  }
  if (!staged.chunks[chunkIndex]) staged.received++;
  staged.chunks[chunkIndex] = Uint8Array.fromBase64(base64);
}

function takeStagedPageFetched(id) {
  const staged = stagedPageFetched.get(id);
  stagedPageFetched.delete(id);
  if (!staged || staged.received !== staged.chunks.length) return null;
  return new Blob(staged.chunks);
}

// For a host integration, the ceiling comes from the fetched resource's own
// response: its server supplies the bytes, so it decides who may read them.
// Any origins it drops are reported in `warnings`, for the page's console.
function withResponseCeiling(requestedOrigins, response, warnings = []) {
  if (!requestedOrigins.length) return undefined;
  const { origins, dropped } = applyScopeCeiling(
    requestedOrigins,
    parseScopeCeiling(response.headers.get('cross-origin-storage-allow-origin'))
  );
  if (dropped.length) {
    const warning =
      `${response.url || 'The resource'} has no Cross-Origin-Storage-Allow-Origin header ` +
      `authorizing ${dropped.join(', ')}, so ${dropped.length > 1 ? 'they were' : 'it was'} ` +
      `dropped from its origins list.`;
    console.warn(`[COS] ${warning}`);
    warnings.push(warning);
  }
  return origins;
}

// Stores a host integration has started and not finished, keyed by origin,
// partition, and hash. A read from that same origin and partition waits for
// them, the way a browser loading a resource twice would find the first load
// finished. Nobody else waits, so the store's timing reveals nothing to any
// other reader (https://wicg.github.io/cross-origin-storage/#in-progress-writes).
const inFlightStores = new Map();
const IN_FLIGHT_MAX_MS = 30_000;

function beginStore(origin, partition, hashValues) {
  let finish;
  const store = { done: new Promise((resolve) => (finish = resolve)) };
  const keys = hashValues.map((value) => `${origin}|${partition}|${value}`);
  store.end = () => {
    for (const key of keys) {
      if (inFlightStores.get(key) === store) inFlightStores.delete(key);
    }
    finish();
  };
  for (const key of keys) inFlightStores.set(key, store);
  // A page that never comes back with the bytes doesn't hold reads forever.
  setTimeout(store.end, IN_FLIGHT_MAX_MS);
  return store.end;
}

// Ends the store a first request began, when its retry with the page's bytes
// settles.
function endStore(origin, partition, hashValues) {
  for (const value of hashValues) {
    inFlightStores.get(`${origin}|${partition}|${value}`)?.end();
  }
}

function storesInFlight(origin, partition, hashValues) {
  return Promise.all(
    hashValues.map((value) => inFlightStores.get(`${origin}|${partition}|${value}`)?.done)
  );
}

// The `origins` values of create requests whose bytes haven't arrived yet,
// keyed by origin, partition, and hash. A create request discloses nothing
// and grants nothing (see "complete a create request" in the spec); the
// grants only apply once the bytes are verified, in recordWrite().
const pendingCreates = new Map();
const PENDING_CREATES_MAX = 1000;

function rememberCreate(origin, partition, hashValue, requestedOrigins) {
  const key = `${origin}|${partition}|${hashValue}`;
  const requests = pendingCreates.get(key) ?? [];
  pendingCreates.delete(key);
  pendingCreates.set(key, [...requests, requestedOrigins]);
  if (pendingCreates.size > PENDING_CREATES_MAX) {
    pendingCreates.delete(pendingCreates.keys().next().value);
  }
}

// Records the grants of a write whose bytes were just verified and stored:
// a storing grant for the writer under its partition, and the `origins`
// values it asked for. `requests` defaults to the pending create requests;
// a write that skipped them gets the same-site default. A write that went
// through getFileHandle() also records the writer's access, which that
// request left until now (the CSS and script paths record their own).
//
// A "*" request only makes the entry globally disclosable once the user has
// interacted with the page in `tabId`. Until then it waits for an interaction
// with any page of the top-level site `partition` (see activatePage()), while
// the writer and its site read the entry through the storing grant as usual. Returns developer warnings for the page's console.
async function recordWrite(hashValue, origin, partition, requests, tabId) {
  if (!partition) return [];
  const key = `${origin}|${partition}|${hashValue}`;
  if (!requests) resourceManager.recordAccess(origin, hashValue);
  requests ??= pendingCreates.get(key) ?? [];
  pendingCreates.delete(key);
  const firstParty = (await getSchemefulSite(origin)) === partition;
  resourceManager.addStoringGrant(hashValue, origin, partition);
  const warnings = [];
  for (const requestedOrigins of requests) {
    if (requestedOrigins === '*') {
      warnings.push(...(await globalWriteWarnings(hashValue)));
      if (
        !resourceManager.isGloballyDisclosable(hashValue) &&
        !(await mitigations.admitGlobalWrite(tabId, partition, hashValue))
      ) {
        warnings.push(
          `${hashValue} was stored with origins: '*'. Other sites can read it ` +
            `once the user has interacted with this page.`
        );
        continue;
      }
    }
    const dropped = resourceManager.upgradeVisibility(
      hashValue,
      requestedOrigins,
      partition,
      firstParty
    );
    if (dropped?.length) {
      warnings.push(
        `The origins list of ${hashValue} already holds the maximum of ` +
          `${MAX_ORIGINS_PER_RESOURCE} origins, so ${dropped.join(', ')} ` +
          `${dropped.length > 1 ? 'were' : 'was'} not added. The write itself succeeded. ` +
          `See https://wicg.github.io/cross-origin-storage/#resource-visibility-upgrades.`
      );
    }
  }
  await resourceManager.saveManagerToStorage();
  return [...new Set(warnings)];
}

// A user interaction with the page in `tab`, reported by content.js from any
// of its frames: the "*" writes that were waiting for one on the page's
// top-level site become globally disclosable.
async function activatePage(tab) {
  let partition = null;
  try {
    partition = tab?.url ? await getSchemefulSite(new URL(tab.url).origin) : null;
  } catch {
    // An opaque or unparsable URL has no site to release writes for.
  }
  const released = await mitigations.activate(tab?.id, partition);
  let changed = false;
  for (const hash of released) {
    // Unless it was deleted in the meantime.
    if (!resourceManager.getStoringGrants(hash).length) continue;
    resourceManager.upgradeVisibility(hash, '*');
    changed = true;
  }
  if (changed) await resourceManager.saveManagerToStorage();
}

// A navigation or a reload replaces the page, so its interaction goes. Writes
// waiting for one stay, for the next interaction with a page of their site.
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'loading') mitigations.resetTab(tabId);
});
chrome.tabs.onRemoved.addListener((tabId) => mitigations.resetTab(tabId));

// Removes what earlier versions could leave behind: records of a hash whose
// create request was never written (they recorded the access before any
// bytes arrived), and empty entries. Only hashes without a recorded size can
// lack bytes, since the size is recorded after the bytes are stored.
async function dropRecordsWithoutBytes() {
  const cosCache = await caches.open('cos-storage');
  const unsized = resourceManager
    .getAllHashes()
    .filter((hash) => !resourceManager.getSizeByHash(hash));
  if (!unsized.length) return;
  const keysByHash = async () => {
    const map = new Map();
    for (const request of await cosCache.keys()) {
      const hash = new URL(request.url).pathname.split('_').pop();
      map.set(hash, [...(map.get(hash) ?? []), request]);
    }
    return map;
  };
  const before = await keysByHash();
  let dropped = [];
  for (const hash of unsized) {
    const keys = before.get(hash) ?? [];
    if (resourceManager.getSizeByHash(hash) === 0) {
      for (const key of keys) await cosCache.delete(key);
    } else if (keys.length) {
      continue;
    }
    dropped.push(hash);
  }
  // A page may have stored one of them while this ran.
  const after = await keysByHash();
  dropped = dropped.filter(
    (hash) => !after.has(hash) && !resourceManager.getSizeByHash(hash)
  );
  if (dropped.length) {
    console.info(`[COS] Removed ${dropped.length} records without stored bytes.`);
    await resourceManager.deleteResourcesByHash(dropped);
  }
}

// Load the initial state when the extension starts.
(async () => {
  await resourceManager.ready();
  await dropRecordsWithoutBytes().catch((err) =>
    console.warn('[COS] Could not check records against storage:', err)
  );
})();

// Open the cache once when the service worker starts.
const cachePromise = caches.open('cos-storage');

initNativeMigration({ cachePromise });
let cache;

// Per-tab COS hit/miss tracking for the extension badge and popup annotations.
// Each entry is a Set of hex hash strings so the popup knows which specific
// resources were hit or missed, not just counts.
// Reset is driven by sender.documentId — a unique ID per document context
// that changes on every page load (including same-URL refreshes), avoiding
// the race between navigation events and content-script messages.
const tabHitHashes = {};
const tabMissHashes = {};
// Per-tab origin tracking — which origins (including iframe origins) triggered
// COS hits or misses. Used by the popup to detect and pre-select iframe origins.
const tabHitOrigins = {};
const tabMissOrigins = {};
const tabDocumentIds = {};

function maybeResetForNewPage(tabId, documentId) {
  if (!tabId || !documentId) return;
  if (tabDocumentIds[tabId] !== documentId) {
    tabDocumentIds[tabId] = documentId;
    delete tabHitHashes[tabId];
    delete tabMissHashes[tabId];
    delete tabHitOrigins[tabId];
    delete tabMissOrigins[tabId];
    chrome.action.setBadgeText({ text: '', tabId });
  }
}

function formatBadgeCount(n) {
  return n < 1000 ? String(n) : `${Math.floor(n / 1000)}K`;
}

function updateBadge(tabId) {
  if (!tabId) return;
  const hits = tabHitHashes[tabId]?.size || 0;
  const misses = tabMissHashes[tabId]?.size || 0;
  if (hits > 0) {
    chrome.action.setBadgeText({ text: formatBadgeCount(hits), tabId });
    chrome.action.setBadgeBackgroundColor({ color: '#2e7d32', tabId });
    chrome.action.setBadgeTextColor?.({ color: '#ffffff', tabId });
  } else if (misses > 0) {
    chrome.action.setBadgeText({ text: formatBadgeCount(misses), tabId });
    chrome.action.setBadgeBackgroundColor({ color: '#e65100', tabId });
    chrome.action.setBadgeTextColor?.({ color: '#ffffff', tabId });
  } else {
    chrome.action.setBadgeText({ text: '', tabId });
  }
}

chrome.tabs.onRemoved.addListener((tabId) => {
  delete tabHitHashes[tabId];
  delete tabMissHashes[tabId];
  delete tabHitOrigins[tabId];
  delete tabMissOrigins[tabId];
  delete tabDocumentIds[tabId];
});

// DevTools panels, by inspected tab. devtools.js connects when DevTools opens
// for a tab and receives every operation devtools-recorder.js reports from
// that tab's frames, also while the panel itself is hidden.
const devtoolsPorts = new Map();

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'cos-devtools' || !fromExtensionPage(port.sender)) return;
  let tabId;
  port.onMessage.addListener((message) => {
    if (typeof message?.tabId !== 'number' || tabId !== undefined) return;
    tabId = message.tabId;
    if (!devtoolsPorts.has(tabId)) devtoolsPorts.set(tabId, new Set());
    devtoolsPorts.get(tabId).add(port);
  });
  port.onDisconnect.addListener(() => {
    const ports = devtoolsPorts.get(tabId);
    ports?.delete(port);
    if (ports?.size === 0) devtoolsPorts.delete(tabId);
  });
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    cache = await cachePromise;
    let responseData;
    const { action, data, target } = message;
    // Cache operations for the popup. The target is the name of the
    // offscreen document Chrome once handled them in.
    if (target && target === 'offscreen-doc') {
      const cosCache = await caches.open('cos-storage');
      switch (action) {
        case 'getResourceMetadata': {
          const metaResp = await cosCache.match(
            `https://cos.example.com/SHA-256_${data.hash}`
          );
          if (metaResp) {
            const blob = await metaResp.blob();
            sendResponse({ data: { size: blob.size, mimeType: metaResp.headers.get('content-type') } });
          } else {
            sendResponse({ data: { size: null, mimeType: null } });
          }
          break;
        }
        case 'deleteResource':
          await cosCache.delete(`https://cos.example.com/SHA-256_${data.hash}`);
          sendResponse({ data: { success: true } });
          break;
        case 'deleteAllResources': {
          for (const key of await cosCache.keys()) await cosCache.delete(key);
          sendResponse({ data: { success: true } });
          break;
        }
      }
      return;
    }
    try {
      // Every handler below reads or changes the resource records, so none
      // may run before they're loaded: a change made first would be
      // overwritten by the load.
      await resourceManager.ready();
      if (EXTENSION_PAGE_ACTIONS.has(action) && !fromExtensionPage(sender)) {
        throw cosError('NotAllowedError', `${action} is only available to the extension.`);
      }
      switch (action) {
        // Internal wire action. The payload carries a 'hashes' array; callers
        // using the singular API pass exactly one element. See WICG/cross-origin-storage#61.
        case 'requestFileHandle': {
          // content.js evaluated the document's Permissions Policy.
          if (data.policyAllowed === false) {
            throw cosError(
              'NotAllowedError',
              'The cross-origin-storage feature is not allowed in this document.'
            );
          }
          const { hashes, create, scopeCeiling } = data;
          let requestedOrigins = data.origins;
          // A list may only name origins the document's
          // Cross-Origin-Storage-Allow-Origin header authorizes. content.js
          // read the header; the page can't supply it.
          let droppedOrigins = [];
          if (create && requestedOrigins !== undefined && requestedOrigins !== '*') {
            const list = Array.isArray(requestedOrigins)
              ? requestedOrigins
              : [requestedOrigins];
            ({ origins: requestedOrigins, dropped: droppedOrigins } =
              applyScopeCeiling(list, parseScopeCeiling(scopeCeiling)));
          }
          const origin = senderOrigin(sender);
          const partition = await senderPartition(sender);
          hashes.forEach(assertValidHash);
          const tabId = sender.tab?.id;
          maybeResetForNewPage(tabId, sender.documentId);
          const success = [];
          const warnings = [];
          for (const hash of hashes) {
            // A read must clear the grants, the lookup budget, and, for the
            // global grant alone, the Public Hash List and GREASE'ing, before
            // the cache is even queried. A refusal then queries the cache for
            // a key that's never there, so it looks exactly like a file that
            // isn't there, in its answer and in its timing.
            // See inFlightStores: a host integration's store from this same
            // document may still be settling.
            if (!create) await storesInFlight(origin, partition, [hash.value]);
            if (!create && !(await lookUp([hash.value], origin, partition))) {
              await lookUpNothing();
              resourceManager.recordMiss();
              countForTelemetry('miss', hash.value, origin, 'getFileHandle');
              if (tabId) {
                if (!tabMissHashes[tabId]) tabMissHashes[tabId] = new Set();
                tabMissHashes[tabId].add(hash.value);
                if (!tabMissOrigins[tabId]) tabMissOrigins[tabId] = new Set();
                tabMissOrigins[tabId].add(origin);
                updateBadge(tabId);
              }
              await resourceManager.saveManagerToStorage();
              responseData = { hashes, success };
              sendResponse({ data: responseData });
              return;
            }
            const handle = await getFileHandle(hash, create);
            if (!handle) {
              if (!create) {
                resourceManager.recordMiss();
                countForTelemetry('miss', hash.value, origin, 'getFileHandle');
                if (tabId) {
                  if (!tabMissHashes[tabId]) tabMissHashes[tabId] = new Set();
                  tabMissHashes[tabId].add(hash.value);
                  if (!tabMissOrigins[tabId]) tabMissOrigins[tabId] = new Set();
                  tabMissOrigins[tabId].add(origin);
                  updateBadge(tabId);
                }
              }
              await resourceManager.saveManagerToStorage();
              responseData = { hashes, success };
              sendResponse({ data: responseData });
              return;
            }
            success.push(handle);
            if (create) {
              // Nothing is granted until the bytes arrive and match the
              // hash. Recording the writer now would let a create request
              // with no bytes read back an entry another site stored.
              // requestedOrigins is undefined when the page omitted
              // `origins` entirely (same-site).
              // The access is recorded by recordWrite() once the bytes are
              // stored, so a create that's never written leaves no record.
              rememberCreate(origin, partition, hash.value, requestedOrigins);
            } else {
              resourceManager.recordAccess(origin, hash.value);
              resourceManager.recordHit(hash.value);
              countForTelemetry('hit', hash.value, origin, 'getFileHandle');
              if (tabId) {
                if (!tabHitHashes[tabId]) tabHitHashes[tabId] = new Set();
                tabHitHashes[tabId].add(hash.value);
                if (!tabHitOrigins[tabId]) tabHitOrigins[tabId] = new Set();
                tabHitOrigins[tabId].add(origin);
                updateBadge(tabId);
              }
            }
          }
          await resourceManager.saveManagerToStorage();
          responseData = { hashes, success, droppedOrigins, warnings };
          break;
        }
        case 'getFileData': {
          const { hash } = data;
          assertValidHash(hash);
          // A file the requesting origin may not read is reported as absent,
          // like a miss, so the answer reveals nothing about it.
          if (
            !fromExtensionPage(sender) &&
            !(await mayReadBytes(
              hash.value,
              senderOrigin(sender),
              await senderPartition(sender)
            ))
          ) {
            await lookUpNothing();
            throw cosError('NotFoundError', 'File not found in cross-origin storage.');
          }
          const fileResult = await getFileData(hash);
          const size = resourceManager.getSizeByHash(hash.value);
          const mimeType = resourceManager.getMimeTypeByHash(hash.value);
          // Safari's content.js ignores this data field and instead pulls
          // the bytes via the getFileDataMeta/getFileDataChunk actions
          // below -- see the comment on those for why.
          responseData = { hash, data: fileResult, size, mimeType };
          break;
        }
        case 'getFileDataMeta': {
          const { hash } = data;
          assertValidHash(hash);
          if (
            !fromExtensionPage(sender) &&
            !(await mayReadBytes(
              hash.value,
              senderOrigin(sender),
              await senderPartition(sender)
            ))
          ) {
            await lookUpNothing();
            responseData = { found: false };
            break;
          }
          const match = await cache.match(generateCacheKey(hash));
          if (!match) {
            responseData = { found: false };
            break;
          }
          const blob = await match.blob();
          pendingSafariReads.set(hash.value, blob);
          responseData = {
            found: true,
            size: blob.size,
            mimeType: resourceManager.getMimeTypeByHash(hash.value),
            totalChunks: Math.max(1, Math.ceil(blob.size / SAFARI_CHUNK_SIZE)),
          };
          break;
        }
        case 'getFileDataChunk': {
          const { hash, chunkIndex } = data;
          const blob = pendingSafariReads.get(hash.value);
          const slice = blob.slice(
            chunkIndex * SAFARI_CHUNK_SIZE,
            (chunkIndex + 1) * SAFARI_CHUNK_SIZE
          );
          if ((chunkIndex + 1) * SAFARI_CHUNK_SIZE >= blob.size) {
            pendingSafariReads.delete(hash.value);
          }
          responseData = {
            base64: new Uint8Array(await slice.arrayBuffer()).toBase64(),
          };
          break;
        }
        case 'storeFileData': {
          let { hash, blobURL, mimeType } = data;
          assertValidHash(hash);
          // Only the blob: URL the popup made for a file it adds, never an
          // arbitrary URL for this worker to fetch.
          if (
            blobURL &&
            (!fromExtensionPage(sender) || !String(blobURL).startsWith('blob:'))
          ) {
            throw cosError('NotAllowedError', 'Invalid file URL.');
          }
          const blob = blobURL
            ? await fetch(blobURL).then((response) => response.blob())
            : data.data instanceof Blob
              ? data.data
              : new Blob([data.data], {
                  type: mimeType?.['content-type'] || 'application/octet-stream',
                });
          await assertMatchesHash(hash, blob);
          const pageWrite = !fromExtensionPage(sender);
          const partition = pageWrite ? await senderPartition(sender) : null;
          const budgeted =
            pageWrite &&
            (await checkWriteBudget(hash.value, senderOrigin(sender), partition, blob.size));
          await storeFileData(hash, blob, mimeType);
          let warnings = [];
          if (pageWrite) {
            await mitigations.commitWrite(senderOrigin(sender), budgeted);
            warnings = await recordWrite(
              hash.value,
              senderOrigin(sender),
              partition,
              undefined,
              sender.tab?.id
            );
          }
          countForTelemetry('store', hash.value, senderOrigin(sender), 'getFileHandle');
          resourceManager.recordSize(hash.value, blob.size);
          resourceManager.recordMimeType(
            hash.value,
            mimeType['content-type'] || 'application/octet-stream'
          );
          responseData = { hash, warnings };
          break;
        }
        // Safari-only push path for storing a resource's bytes in bounded
        // chunks (see the comments on SAFARI_CHUNK_SIZE and
        // pendingSafariWrites above). Chunks arrive in order (the sender
        // awaits each round trip before sending the next), so writing them
        // to the stream in arrival order is safe.
        case 'storeFileDataChunk': {
          const { transferId, hash, mimeType, chunkIndex, totalChunks, base64, totalSize } = data;
          let entry = pendingSafariWrites.get(transferId);
          if (!entry) {
            assertValidHash(hash);
            assertNotEmpty(totalSize);
            await checkStorageQuota(totalSize);
            // Checked against the announced size before any byte is stored,
            // and counted once the stored bytes are verified.
            const budgeted = await checkWriteBudget(
              hash.value,
              senderOrigin(sender),
              await senderPartition(sender),
              totalSize
            );
            const { readable, writable } = new TransformStream();
            const putPromise = cache
              .put(
                generateCacheKey(hash),
                new Response(readable, {
                  headers: {
                    'content-type': mimeType['content-type'] || 'application/octet-stream',
                  },
                })
              )
              .catch((err) => {
                throw asQuotaError(err);
              });
            entry = {
              writer: writable.getWriter(),
              hash,
              mimeType,
              putPromise,
              bytesWritten: 0,
              budgeted,
              // Verified as the chunks arrive (see assertMatchesHash()).
              sha: hash.algorithm === 'SHA-256' ? createSha256() : null,
            };
            pendingSafariWrites.set(transferId, entry);
          }
          const bytes = Uint8Array.fromBase64(base64);
          entry.sha?.update(bytes);
          await entry.writer.write(bytes); // awaits cache-storage backpressure
          entry.bytesWritten += bytes.length;
          if (chunkIndex === totalChunks - 1) {
            pendingSafariWrites.delete(transferId);
            if (!entry.bytesWritten) {
              const err = cosError(
                'DataError',
                'Cross-Origin Storage does not store empty files.'
              );
              await entry.writer.abort(err).catch(() => {});
              await entry.putPromise.catch(() => {});
              throw err;
            }
            if (entry.sha && entry.sha.hexDigest() !== entry.hash.value) {
              // Aborting the stream makes the put fail, so nothing is stored.
              const err = cosError('DataError', 'The data does not match the declared hash.');
              await entry.writer.abort(err).catch(() => {});
              await entry.putPromise.catch(() => {});
              throw err;
            }
            await entry.writer.close();
            await entry.putPromise;
            if (!entry.sha) {
              // SHA-384 and SHA-512 can only be checked once stored.
              const stored = await cache.match(generateCacheKey(entry.hash));
              try {
                await assertMatchesHash(entry.hash, await stored.blob());
              } catch (err) {
                await cache.delete(generateCacheKey(entry.hash));
                throw err;
              }
            }
            await mitigations.commitWrite(senderOrigin(sender), {
              ...entry.budgeted,
              size: entry.bytesWritten,
            });
            const warnings = await recordWrite(
              entry.hash.value,
              senderOrigin(sender),
              await senderPartition(sender),
              undefined,
              sender.tab?.id
            );
            countForTelemetry(
              'store',
              entry.hash.value,
              senderOrigin(sender),
              'getFileHandle'
            );
            resourceManager.recordSize(entry.hash.value, entry.bytesWritten);
            resourceManager.recordMimeType(
              entry.hash.value,
              entry.mimeType['content-type'] || 'application/octet-stream'
            );
            responseData = { hash: entry.hash, warnings };
          } else {
            responseData = { received: true };
          }
          break;
        }
        // content.js reporting a user interaction with a frame of the page
        // (pages can't send it through the relay).
        case 'userActivation': {
          await activatePage(sender.tab);
          responseData = { activated: true };
          break;
        }
        // content.js asking whether a Blob survives runtime messaging in
        // both directions (see blobsCrossRuntimeMessaging() there).
        case 'probeBlobMessaging': {
          responseData = {
            received: data?.blob instanceof Blob && (await data.blob.text()) === 'ping',
            blob: new Blob(['pong']),
          };
          break;
        }
        // Safari: content.js staging bytes the page fetched (see
        // takeStagedPageFetched()). Pages can't send it through the relay.
        case 'stagePageFetchedChunk': {
          stagePageFetchedChunk(data);
          responseData = { staged: true };
          break;
        }
        case 'deleteResource': {
          const { hash } = data;
          assertValidHash(hash);
          // A site may only delete what it stored; the extension's pages may
          // delete anything.
          if (
            !fromExtensionPage(sender) &&
            !resourceManager.isStoringOrigin(
              hash.value,
              senderOrigin(sender),
              await senderPartition(sender)
            )
          ) {
            throw cosError('NotAllowedError', 'Only an origin that stored this file may delete it.');
          }
          await cache.delete(`https://cos.example.com/SHA-256_${hash.value}`);
          await resourceManager.deleteResourcesByHash(hash.value);
          responseData = { success: true };
          break;
        }
        // Changes from extension pages. The popup keeps its own read-only
        // copy of the state and sends every change here, so that this
        // instance stays the only writer (see ResourceManager.ready()).
        case 'deleteResourceRecords': {
          await resourceManager.deleteResourcesByHash(data.hashes);
          responseData = { success: true };
          break;
        }
        case 'resetMitigationBudgets': {
          await mitigations.resetBudgets();
          responseData = { success: true };
          break;
        }
        case 'resetStats': {
          await resourceManager.resetStats();
          responseData = { success: true };
          break;
        }
        case 'recordResourceMetadata': {
          const { hash, size, mimeType } = data;
          resourceManager.recordSize(hash, size);
          resourceManager.recordMimeType(hash, mimeType);
          responseData = { success: true };
          break;
        }
        case 'getWorkerPatchSetting': {
          const result = await chrome.storage.local.get('workerPatchEnabled');
          responseData = { workerPatchEnabled: !!result.workerPatchEnabled };
          break;
        }
        case 'getFetchPatchSetting': {
          const result = await chrome.storage.local.get('fetchPatchEnabled');
          responseData = { fetchPatchEnabled: !!result.fetchPatchEnabled };
          break;
        }
        case 'getPublicHashListSetting': {
          const result = await chrome.storage.local.get(
            'publicHashListEnabled'
          );
          responseData = {
            publicHashListEnabled: !!result.publicHashListEnabled,
          };
          break;
        }
        case 'devtoolsEvent': {
          // An operation devtools-recorder.js saw a page perform, relayed by
          // content.js. Only an open DevTools panel for the tab keeps it.
          const ports = devtoolsPorts.get(sender.tab?.id);
          if (ports && data) {
            const event = {
              ...data,
              frameId: sender.frameId,
              documentId: sender.documentId,
            };
            for (const port of ports) port.postMessage({ type: 'event', event });
          }
          responseData = { recorded: Boolean(ports) };
          break;
        }
        case 'getHashUsage': {
          // What the extension has on record about each of the DevTools
          // panel's `hashes`, keyed by hash value like the records
          // themselves. `origins` lists every origin that used it, across all
          // tabs and past sessions: when each last used it, how often (up to
          // the access history's limit), and whether it stored the bytes.
          // `stored` says whether the extension holds the bytes, and if so,
          // `sharing` is who may read them, as an `origins` value ('*', a
          // list, or null for same site), and `pendingGlobal` the top-level
          // sites where a '*' write waits for a user interaction.
          const { hashes = [] } = data || {};
          const usage = {};
          for (const hash of hashes.slice(0, 1000)) {
            if (typeof hash !== 'string') continue;
            const storers = new Set(resourceManager.getStoringOrigins(hash));
            const origins = new Set([...resourceManager.getOriginsByHash(hash), ...storers]);
            usage[hash] = {
              stored: storers.size > 0,
              sharing: resourceManager.getVisibility(hash) ?? null,
              pendingGlobal: await mitigations.pendingGlobalSites(hash),
              origins: [...origins].map((origin) => {
                const history = resourceManager.getAccessHistory(origin, hash);
                return {
                  origin,
                  lastAccess: history[0] ?? null,
                  accesses: history.length,
                  capped: history.length >= resourceManager.historyLimit,
                  stored: storers.has(origin),
                };
              }),
            };
          }
          responseData = usage;
          break;
        }
        case 'getPublicHashListProgress': {
          // How far along a download started by getPublicHashListStatus is,
          // polled by the popup while its progress bar is showing.
          responseData = publicHashList.progress;
          break;
        }
        case 'getPublicHashListStatus': {
          // Reports which of the popup's `hashes` are on the PHL. The list
          // is tens of megabytes, so it's only downloaded when the gate is
          // enabled (which downloads it anyway) or the popup explicitly
          // asks with `download: true`; otherwise only a cached copy is used.
          const { hashes = [], download = false } = data || {};
          const { publicHashListEnabled } = await chrome.storage.local.get(
            'publicHashListEnabled'
          );
          if (download || publicHashListEnabled) {
            await publicHashList.init();
          } else if (!(await publicHashList.loadCached())) {
            responseData = { available: false };
            break;
          }
          const listed = [];
          for (const hash of hashes) {
            if (await publicHashList.has(hash)) listed.push(hash);
          }
          responseData = {
            available: true,
            listed,
            version: publicHashList.version,
            fetchedAt: publicHashList.fetchedAt,
          };
          break;
        }
        case 'rewriteStylesheet': {
          const tabId = sender.tab?.id;
          maybeResetForNewPage(tabId, sender.documentId);
          let { cssText, url } = data;
          const origin = senderOrigin(sender);
          const partition = await senderPartition(sender);
          if (!cssText && url) {
            const resp = await fetchResource(url, data.pageFetched);
            if (!resp) {
              responseData =
                data.pageFetched === undefined
                  ? { needsPageFetch: [url] }
                  : { cssText: null, error: `${url} could not be fetched.` };
              break;
            }
            cssText = await resp.text();
          }
          if (!cssText || !cssText.includes('cross-origin-storage')) {
            responseData = { cssText: cssText || null, changed: false };
            break;
          }
          const matches = findCOSMatches(cssText);
          let rewritten = cssText;
          // A document the Permissions Policy keeps from COS loads every
          // font from its own URL.
          if (data.policyAllowed === false) {
            for (const fm of matches) {
              rewritten = rewritten.replace(fm.full, `url("${fm.fontUrl}")`);
            }
            responseData = { cssText: rewritten, fonts: [], changed: rewritten !== cssText };
            break;
          }
          const fonts = [];
          const warnings = [];
          let fontIdx = 0;
          // Fonts this worker couldn't fetch, for the page to fetch instead.
          const needsPageFetch = [];
          for (const fm of matches) {
            const trimmed = fm.originsStr.trim();
            let allowed = trimmed === '*' ? '*' : [];
            if (allowed !== '*') {
              const oRe = /["']([^"']+)["']/g;
              let om;
              while ((om = oRe.exec(trimmed)) !== null) allowed.push(om[1]);
            }
            const hash = sriToHashObj(fm.sriHash);
            // The same grants as getFileHandle(): a file this origin may
            // not read counts as a miss, even if it's actually cached, and
            // falls through to the network-fetch path below. What the
            // declaration's own origins list says decides only what a store
            // grants, never what this page may read.
            // See inFlightStores. A retry with the page's bytes is the store.
            if (data.pageFetched === undefined) {
              await storesInFlight(origin, partition, [hash.value]);
            }
            // A retry with the page's bytes for this font is the store of a
            // first request's miss, already charged, and discloses nothing.
            const retried = !!data.pageFetched?.[fm.fontUrl];
            const readable =
              !retried && !!(await lookUp([hash.value], origin, partition));
            if (!readable && !retried) await lookUpNothing();
            let fileResult = readable ? await getFileData(hash) : false;
            const alreadyCached = !!fileResult;
            if (!fileResult) {
              resourceManager.recordMiss();
              countForTelemetry('miss', hash.value, origin, 'css');
              if (tabId) {
                if (!tabMissHashes[tabId]) tabMissHashes[tabId] = new Set();
                tabMissHashes[tabId].add(hash.value);
                if (!tabMissOrigins[tabId]) tabMissOrigins[tabId] = new Set();
                tabMissOrigins[tabId].add(origin);
                updateBadge(tabId);
              }
              const settle =
                data.pageFetched === undefined
                  ? beginStore(origin, partition, [hash.value])
                  : () => endStore(origin, partition, [hash.value]);
              let handedToPage = false;
              try {
                const fontResp = await fetchResource(fm.fontUrl, data.pageFetched);
                if (!fontResp) {
                  if (data.pageFetched === undefined) {
                    needsPageFetch.push(fm.fontUrl);
                    handedToPage = true;
                  }
                  throw new Error(`${fm.fontUrl} could not be fetched.`);
                }
                const fontBlob = await fontResp.blob();
                // The stylesheet came from the page, so its integrity() hash
                // is only a claim until the bytes are checked against it. A
                // mismatch falls back to the font's own URL, below.
                await assertMatchesHash(hash, fontBlob);
                const mimeType =
                  fontResp.headers.get('content-type') || 'font/woff2';
                // Over its write budget, the font loads from its own URL.
                const budgeted = await checkWriteBudget(
                  hash.value,
                  origin,
                  partition,
                  fontBlob.size
                );
                await storeFileData(hash, fontBlob, {
                  'content-type': mimeType,
                });
                await mitigations.commitWrite(origin, budgeted);
                countForTelemetry('store', hash.value, origin, 'css');
                resourceManager.recordSize(hash.value, fontBlob.size);
                resourceManager.recordMimeType(hash.value, mimeType);
                // The grants come from the cross-origin-storage()
                // modifier's own origins list, recorded the same way as for
                // the JS getFileHandle() path, so a hash stored via CSS is
                // governed by the same rules either way.
                warnings.push(
                  ...(await recordWrite(
                    hash.value,
                    origin,
                    partition,
                    [
                      allowed === '*'
                        ? '*'
                        : withResponseCeiling(allowed, fontResp, warnings),
                    ],
                    tabId
                  ))
                );
                fileResult = await getFileData(hash);
              } catch (e) {
                if (e.cosErrorName === 'QuotaExceededError') warnings.push(e.message);
                rewritten = rewritten.replace(fm.full, `url("${fm.fontUrl}")`);
                continue;
              } finally {
                if (!handedToPage) settle();
              }
            }
            if (fileResult) {
              if (alreadyCached) {
                resourceManager.recordHit(hash.value);
                countForTelemetry('hit', hash.value, origin, 'css');
                if (tabId) {
                  if (!tabHitHashes[tabId]) tabHitHashes[tabId] = new Set();
                  tabHitHashes[tabId].add(hash.value);
                  if (!tabHitOrigins[tabId]) tabHitOrigins[tabId] = new Set();
                  tabHitOrigins[tabId].add(origin);
                  updateBadge(tabId);
                }
              }
              const placeholder = `__COS_FONT_${fontIdx++}__`;
              rewritten = rewritten.replace(fm.full, `url("${placeholder}")`);
              fonts.push(
                // hash is included alongside blob so Safari's content.js
                // can pull the bytes via getFileDataMeta/getFileDataChunk
                // instead (see the comment on those).
                { placeholder, blob: fileResult, hash }
              );
              resourceManager.recordAccess(origin, hash.value);
            } else {
              rewritten = rewritten.replace(fm.full, `url("${fm.fontUrl}")`);
            }
          }
          await resourceManager.saveManagerToStorage();
          if (needsPageFetch.length) {
            responseData = { needsPageFetch };
            break;
          }
          responseData = {
            cssText: rewritten,
            fonts,
            changed: rewritten !== cssText,
            warnings,
          };
          break;
        }
        // Declarative HTML integration: <link integrity crossoriginstorage>
        // and <script integrity crossoriginstorage>. See
        // https://github.com/WICG/cross-origin-storage/blob/main/README.md#declarative-html-integration
        //
        // Reads are lookups (lookUp()), exactly like getFileHandle() and the
        // CSS integration above, and charged to the same budget.
        case 'resolveDeclarativeResource': {
          const tabId = sender.tab?.id;
          maybeResetForNewPage(tabId, sender.documentId);
          const { url, integrity, origins, via, seedOnly } = data;
          const origin = senderOrigin(sender);
          // A document the Permissions Policy keeps from COS loads the
          // resource from the network, as without the extension.
          // The entry is keyed by whichever digest the bytes match, so a read
          // tries each one, and a store picks the one that matches below.
          const candidates = sriTokens(integrity);
          let hash = candidates[0];
          if (data.policyAllowed === false || !hash) {
            responseData = { hash: hash ?? null, data: null };
            break;
          }
          // The fetch() integration shares this action, and says so.
          const api = via === 'fetch' ? 'fetch' : 'declarative';
          // A <script> only seeds COS and counts the hit or miss, since the
          // page loads it natively (see main-world.js), so it needs to know
          // whether the resource is cached, never its bytes.
          const lookup = seedOnly
            ? async () => !!(await cache.match(generateCacheKey(hash)))
            : () => getFileData(hash);

          const partition = await senderPartition(sender);
          // On a retry with the page's bytes, this request is the store
          // itself, so only a first request waits.
          if (data.pageFetched === undefined) {
            await storesInFlight(origin, partition, candidates.map((c) => c.value));
          }
          // One lookup for the resource, however many digests name it. A
          // retry with the page's bytes is the store of the first request's
          // miss, already charged, and discloses nothing.
          let fileResult = false;
          if (data.pageFetched === undefined) {
            const disclosed = await lookUp(
              candidates.map((c) => c.value),
              origin,
              partition
            );
            if (disclosed) {
              hash = candidates.find((c) => c.value === disclosed);
              fileResult = await lookup();
            } else {
              await lookUpNothing();
            }
          }
          hash = fileResult ? hash : candidates[0];
          const warnings = [];
          const alreadyCached = !!fileResult;

          if (!fileResult) {
            resourceManager.recordMiss();
            countForTelemetry('miss', hash.value, origin, api);
            if (tabId) {
              if (!tabMissHashes[tabId]) tabMissHashes[tabId] = new Set();
              tabMissHashes[tabId].add(hash.value);
              if (!tabMissOrigins[tabId]) tabMissOrigins[tabId] = new Set();
              tabMissOrigins[tabId].add(origin);
              updateBadge(tabId);
            }
            // Ended once this store settles, or, when the page has to fetch
            // the bytes, once its retry does.
            const candidateValues = candidates.map((c) => c.value);
            const settle =
              data.pageFetched === undefined
                ? beginStore(origin, partition, candidateValues)
                : () => endStore(origin, partition, candidateValues);
            let handedToPage = false;
            try {
              const resp = await fetchResource(url, data.pageFetched);
              if (!resp) {
                if (data.pageFetched === undefined) {
                  handedToPage = true;
                  responseData = { hash, needsPageFetch: true };
                  break;
                }
                throw new Error(`${url} could not be fetched.`);
              }
              const blob = await resp.blob();
              // A list that fails validation stores nothing ("store a fetched
              // resource in Cross-Origin Storage"); the page loads the
              // resource from the network as usual.
              if (Array.isArray(origins) && !isValidOriginsList(origins)) {
                responseData = { hash, data: null };
                break;
              }
              let matched = null;
              for (const candidate of candidates) {
                if ((await computeHashHex(candidate.algorithm, blob)) === candidate.value) {
                  matched = candidate;
                  break;
                }
              }
              if (matched) hash = matched;
              if (!matched) {
                // Hash mismatch: reject like SRI would and don't store
                // poisoned bytes -- the caller falls back to letting the
                // browser's native integrity check block the resource.
                responseData = { hash, data: null };
                break;
              }
              const mimeType =
                resp.headers.get('content-type') || 'application/octet-stream';
              // Over its write budget, the page loads the resource from the
              // network, as on any other failure.
              const budgeted = await checkWriteBudget(hash.value, origin, partition, blob.size);
              await storeFileData(hash, blob, { 'content-type': mimeType });
              await mitigations.commitWrite(origin, budgeted);
              countForTelemetry('store', hash.value, origin, api);
              resourceManager.recordSize(hash.value, blob.size);
              resourceManager.recordMimeType(hash.value, mimeType);
              // The grants come from the crossoriginstorage attribute's own
              // origins value, recorded the same way as for the JS
              // getFileHandle() path.
              warnings.push(
                ...(await recordWrite(
                  hash.value,
                  origin,
                  partition,
                  [Array.isArray(origins) ? withResponseCeiling(origins, resp, warnings) : origins],
                  tabId
                ))
              );
              fileResult = await lookup();
            } catch (e) {
              responseData = {
                hash,
                data: null,
                warnings: e.cosErrorName === 'QuotaExceededError' ? [e.message] : [],
              };
              break;
            } finally {
              if (!handedToPage) settle();
            }
          }

          if (fileResult) {
            if (alreadyCached) {
              resourceManager.recordHit(hash.value);
              countForTelemetry('hit', hash.value, origin, api);
              if (tabId) {
                if (!tabHitHashes[tabId]) tabHitHashes[tabId] = new Set();
                tabHitHashes[tabId].add(hash.value);
                if (!tabHitOrigins[tabId]) tabHitOrigins[tabId] = new Set();
                tabHitOrigins[tabId].add(origin);
                updateBadge(tabId);
              }
            }
            resourceManager.recordAccess(origin, hash.value);
            const mimeType = resourceManager.getMimeTypeByHash(hash.value);
            // No `hash` in a seed-only response, so Safari's content.js
            // doesn't pull the bytes it has no use for.
            responseData = seedOnly
              ? { seeded: true, warnings }
              : { hash, data: fileResult, mimeType, warnings };
          } else {
            responseData = { hash, data: null, warnings };
          }
          await resourceManager.saveManagerToStorage();
          break;
        }
        case 'getResourceForViewer': {
          const { hash } = data;
          const hashObj = { algorithm: 'SHA-256', value: hash };
          const key = generateCacheKey(hashObj);
          const match = await cache.match(key);
          if (!match) {
            responseData = { error: 'Resource not found in cache' };
            break;
          }
          const mimeType = (
            match.headers.get('content-type') || 'application/octet-stream'
          )
            .split(';')[0]
            .trim();
          const size = resourceManager.getSizeByHash(hash);
          const isText =
            mimeType.startsWith('text/') ||
            [
              'application/javascript',
              'application/json',
              'application/xml',
              'application/xhtml+xml',
            ].includes(mimeType);
          const origins = resourceManager.getOriginsByHash(hash);
          const accessHistory = {};
          for (const origin of origins) {
            accessHistory[origin] =
              resourceManager.accessHistory[`${origin}|${hash}`] || [];
          }
          if (isText) {
            const text = await match.text();
            responseData = {
              mimeType,
              text,
              size: size ?? null,
              origins,
              accessHistory,
            };
          } else {
            const ab = await match.arrayBuffer();
            responseData = {
              mimeType,
              dataURL: `data:${mimeType};base64,${new Uint8Array(ab).toBase64()}`,
              size: size ?? ab.byteLength,
              origins,
              accessHistory,
            };
          }
          break;
        }
        case 'getTabStats': {
          const { tabId } = data;
          responseData = {
            hitHashes: [...(tabHitHashes[tabId] || [])],
            missHashes: [...(tabMissHashes[tabId] || [])],
            hitOrigins: [...(tabHitOrigins[tabId] || [])],
            missOrigins: [...(tabMissOrigins[tabId] || [])],
          };
          break;
        }
        default: {
          const migrationResponse = await handleMigrationMessage(
            action,
            data,
            sender,
            { resourceManager, publicHashList, cache, senderOrigin }
          );
          if (migrationResponse) {
            responseData = migrationResponse;
            break;
          }
          console.warn('Unknown action:', action);
          responseData = { error: `Unknown action: ${action}` };
          break;
        }
      }

      if (responseData) {
        sendResponse({ data: responseData });
      }
    } catch (error) {
      console.error(`Error processing action "${action}":`, error);
      sendResponse({
        error: error.message,
        errorName: error.cosErrorName || 'UnknownError',
      });
    }
  })();

  return true;
});

function generateCacheKey(hash) {
  return `https://cos.example.com/${hash.algorithm}_${hash.value}`;
}

// Returns all url() blocks in cssText that carry both integrity() and
// cross-origin-storage() modifiers, normalized to { full, fontUrl, sriHash,
// originsStr } regardless of which modifier appears first.
function findCOSMatches(cssText) {
  const matches = [];
  const RE_INT_FIRST =
    /url\s*\(\s*["']([^"']+)["']\s*integrity\s*\(\s*["'](sha(?:256|384|512)-[A-Za-z0-9+/=]+)["']\s*\)\s*cross-origin-storage\s*\(\s*([^)]*?)\s*\)\s*\)/g;
  const RE_COS_FIRST =
    /url\s*\(\s*["']([^"']+)["']\s*cross-origin-storage\s*\(\s*([^)]*?)\s*\)\s*integrity\s*\(\s*["'](sha(?:256|384|512)-[A-Za-z0-9+/=]+)["']\s*\)\s*\)/g;
  let m;
  while ((m = RE_INT_FIRST.exec(cssText)) !== null)
    matches.push({
      full: m[0],
      fontUrl: m[1],
      sriHash: m[2],
      originsStr: m[3],
    });
  while ((m = RE_COS_FIRST.exec(cssText)) !== null)
    matches.push({
      full: m[0],
      fontUrl: m[1],
      sriHash: m[3],
      originsStr: m[2],
    });
  return matches;
}

// Every COS-supported digest in an integrity value, as hashes. Integrity
// metadata can list several, and a match against any one satisfies it.
function sriTokens(integrity) {
  return String(integrity || '')
    .trim()
    .split(/\s+/)
    .filter((token) => /^sha(256|384|512)-/.test(token))
    .map((token) => sriToHashObj(token.split('?')[0]));
}

// Whether every origin in a list passes "validate a COS request": an http(s)
// URL whose origin is potentially trustworthy.
function isValidOriginsList(origins) {
  return origins.every((candidate) => {
    try {
      const url = new URL(candidate);
      return /^https?:$/.test(url.protocol) && isPotentiallyTrustworthy(url);
    } catch {
      return false;
    }
  });
}

function sriToHashObj(sriHash) {
  const dashIdx = sriHash.indexOf('-');
  const algo = sriHash.slice(0, dashIdx);
  const b64 = sriHash.slice(dashIdx + 1);
  const algorithm =
    { sha256: 'SHA-256', sha384: 'SHA-384', sha512: 'SHA-512' }[algo] ||
    'SHA-256';
  return { algorithm, value: Uint8Array.fromBase64(b64).toHex() };
}

async function computeHashHex(algorithm, blob) {
  const digest = await crypto.subtle.digest(algorithm, await blob.arrayBuffer());
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function storeFileData(hash, blob, mimeType) {
  assertNotEmpty(blob.size);
  const key = generateCacheKey(hash);
  await checkStorageQuota(blob.size);
  try {
    await cache.put(
      key,
      new Response(blob, {
        headers: {
          'content-type': mimeType['content-type'] || 'application/octet-stream',
        },
      })
    );
  } catch (err) {
    throw asQuotaError(err);
  }
}

async function getFileData(hash) {
  const key = generateCacheKey(hash);
  const match = await cache.match(key);
  if (!match) {
    return false;
  }
  // A Blob goes through runtime messaging as itself: Chrome and Firefox
  // clone it, and Safari's content.js pulls the bytes in chunks.
  return match.blob();
}

async function getFileHandle(hash, create) {
  const key = generateCacheKey(hash);
  if (!create) {
    return !!(await cache.match(key));
  }
  return true;
}
