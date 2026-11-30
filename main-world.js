// Copyright 2025 Google LLC.
// SPDX-License-Identifier: Apache-2.0

// Wrapped in an IIFE so a second run in the same world returns early here
// without its top-level declarations colliding with the first run's: Safari
// runs MAIN world content scripts again when an extension is turned off and
// on. TODO: Unwrap once that's fixed (https://webkit.org/b/330105, fixed by
// https://github.com/WebKit/WebKit/pull/79008).
(() => {
  if (navigator.crossOriginStorage) {
    return;
  }

  const pendingRequests = new Map();

  // content.js asks for this document's own response headers when its own
  // request for them can't reach the document (see documentHeaders() there).
  // fetch() and Headers#get are captured now, before any page script runs.
  const pristineFetch = fetch.bind(window);
  const pristineGet = Function.prototype.call.bind(Headers.prototype.get);
  {
    window.addEventListener('message', async (event) => {
      if (event.source !== window || event.data?.source !== 'cos-headers-query') return;
      let ceiling = null;
      let policy = null;
      try {
        const response = await pristineFetch(location.href, {
          cache: 'force-cache',
          credentials: 'include',
        });
        ceiling = pristineGet(response.headers, 'cross-origin-storage-allow-origin');
        policy = pristineGet(response.headers, 'permissions-policy');
      } catch {}
      window.postMessage(
        { source: 'cos-headers-reply', id: event.data.id, ceiling, policy },
        location.origin
      );
    });
  }

  // ── Shared with the worker polyfill ─────────────────────────────────────
  //
  // The functions below are serialized into every worker wrapper via
  // .toString(), so they must stay self-contained: no outer-closure
  // references, no imports.

  // Validates a getFileHandle() call the way "validate a COS request" does
  // (https://wicg.github.io/cross-origin-storage/#getfilehandle), and returns
  // the hash with its algorithm name in canonical case and the origins as a
  // list. Throws a TypeError for anything the spec rejects.
  function cosValidateRequest(hash, options, methodName) {
    const fail = (message) =>
      new TypeError(`Failed to execute '${methodName}': ${message}`);
    if (!hash || typeof hash !== 'object') {
      throw fail("the first argument 'hash' is required.");
    }
    if (hash.algorithm === undefined || hash.algorithm === null) {
      throw fail("missing required 'hash.algorithm'.");
    }
    if (hash.value === undefined || hash.value === null) {
      throw fail("missing required 'hash.value'.");
    }
    const LENGTHS = { 'SHA-256': 64, 'SHA-384': 96, 'SHA-512': 128 };
    const algorithm = String(hash.algorithm).toUpperCase();
    if (!(algorithm in LENGTHS)) {
      throw fail(`'${hash.algorithm}' is not a supported hash algorithm.`);
    }
    const value = String(hash.value);
    if (!new RegExp(`^[0-9a-f]{${LENGTHS[algorithm]}}$`).test(value)) {
      throw fail(
        `'hash.value' must be ${LENGTHS[algorithm]} lowercase hexadecimal digits for ${algorithm}.`
      );
    }
    options = options ?? {};
    let origins = options.origins;
    if (origins !== undefined && origins !== '*') {
      const list =
        typeof origins === 'string' ? [origins] : Array.from(origins, String);
      // Matches MAX_ORIGINS_PER_RESOURCE in resource-manager.js.
      if (list.length > 6) {
        throw fail("the 'origins' list is longer than the maximum of 6.");
      }
      for (const candidate of list) {
        let url;
        try {
          url = new URL(candidate);
        } catch {
          throw fail(`'${candidate}' in 'origins' is not a URL.`);
        }
        const host = url.hostname;
        const trustworthy =
          url.protocol === 'https:' ||
          (url.protocol === 'http:' &&
            (host === 'localhost' ||
              host.endsWith('.localhost') ||
              // The extension's own e2e pages run on http://*.test, on a
              // port (see isPotentiallyTrustworthy() in background.js).
              (host.endsWith('.test') && url.port !== '') ||
              host === '[::1]' ||
              /^127(\.\d{1,3}){3}$/.test(host)));
        if (!trustworthy) {
          throw fail(
            `'${candidate}' in 'origins' must be an https: origin or a loopback http: one.`
          );
        }
      }
      origins = list;
    }
    return {
      hash: { algorithm, value },
      create: !!options.create,
      origins,
    };
  }

  // A FileSystemWritableFileStream for a COS create handle: write(), seek(),
  // and truncate() assemble the final bytes, and closing hands them to
  // `onClose(blob, type)`, which verifies and stores them. Appends are kept
  // as a list of parts, so a large file written front to back is never
  // copied before it closes.
  function cosMakeWritable(onClose) {
    let parts = [];
    let size = 0;
    let position = 0;
    let type = 'application/octet-stream';
    const toBlob = (data) => {
      if (data instanceof Blob) {
        if (data.type) type = data.type;
        return data;
      }
      if (typeof data === 'string') return new Blob([data]);
      if (ArrayBuffer.isView(data) || data instanceof ArrayBuffer) {
        return new Blob([data]);
      }
      throw new TypeError('The data to write must be a string, a BufferSource, or a Blob.');
    };
    const whole = () => {
      if (parts.length !== 1) parts = [new Blob(parts)];
      return parts[0];
    };
    const writeAt = (blob) => {
      if (position > size) {
        parts.push(new Blob([new Uint8Array(position - size)]));
        size = position;
      }
      if (position === size) {
        parts.push(blob);
      } else {
        const current = whole();
        parts = [
          new Blob([
            current.slice(0, position),
            blob,
            current.slice(position + blob.size),
          ]),
        ];
      }
      position += blob.size;
      size = Math.max(size, position);
    };
    const apply = (chunk) => {
      if (chunk && typeof chunk === 'object' && 'type' in chunk && !(chunk instanceof Blob)) {
        if (chunk.type === 'seek') {
          position = Number(chunk.position);
          return;
        }
        if (chunk.type === 'truncate') {
          const target = Number(chunk.size);
          const current = whole();
          parts = [
            target <= size
              ? current.slice(0, target)
              : new Blob([current, new Uint8Array(target - size)]),
          ];
          size = target;
          position = Math.min(position, target);
          return;
        }
        if (chunk.type === 'write') {
          if (chunk.position !== undefined && chunk.position !== null) {
            position = Number(chunk.position);
          }
          writeAt(toBlob(chunk.data));
          return;
        }
      }
      writeAt(toBlob(chunk));
    };
    const ws = new WritableStream({
      write: apply,
      close: () => onClose(new Blob(parts, { type }), type),
    });
    const viaWriter = async (chunk) => {
      const writer = ws.getWriter();
      try {
        await writer.write(chunk);
      } finally {
        writer.releaseLock();
      }
    };
    Object.defineProperties(ws, {
      write: { value: viaWriter },
      seek: { value: (position) => viaWriter({ type: 'seek', position }) },
      truncate: { value: (size) => viaWriter({ type: 'truncate', size }) },
    });
    return ws;
  }

  // Installs the API the way Web IDL would expose it: a
  // CrossOriginStorageManager interface object whose constructor throws, the
  // operations on its prototype with a brand check, and a crossOriginStorage
  // getter on Navigator.prototype (or WorkerNavigator.prototype). `members`
  // maps each operation name to its implementation.
  function cosInstallInterface(members) {
    const navigatorProto = Object.getPrototypeOf(navigator);
    const NavigatorInterface = navigatorProto.constructor;
    function CrossOriginStorageManager() {
      throw new TypeError('Illegal constructor');
    }
    const proto = CrossOriginStorageManager.prototype;
    Object.defineProperty(CrossOriginStorageManager, 'prototype', {
      writable: false,
      enumerable: false,
      configurable: false,
    });
    const instance = Object.create(proto);
    for (const [name, implementation] of Object.entries(members)) {
      // A method definition, so the function's name is the operation's, and
      // its length counts only the required argument.
      const operation = {
        [name](hash, ...rest) {
          if (this !== instance) {
            return Promise.reject(new TypeError('Illegal invocation'));
          }
          try {
            return Promise.resolve(implementation(hash, ...rest));
          } catch (err) {
            return Promise.reject(err);
          }
        },
      }[name];
      Object.defineProperty(proto, name, {
        value: operation,
        writable: true,
        enumerable: name === 'getFileHandle',
        configurable: true,
      });
    }
    Object.defineProperty(proto, Symbol.toStringTag, {
      value: 'CrossOriginStorageManager',
      configurable: true,
    });
    Object.defineProperty(self, 'CrossOriginStorageManager', {
      value: CrossOriginStorageManager,
      writable: true,
      enumerable: false,
      configurable: true,
    });
    const getter = {
      get crossOriginStorage() {
        if (!(this instanceof NavigatorInterface)) {
          throw new TypeError('Illegal invocation');
        }
        return instance;
      },
    };
    Object.defineProperty(navigatorProto, 'crossOriginStorage', {
      get: Object.getOwnPropertyDescriptor(getter, 'crossOriginStorage').get,
      enumerable: true,
      configurable: true,
    });
  }

  // The crossOriginStorage member of RequestInit: a string, a list, or the
  // dictionary { origins, contentType }, of which "*" and the list are
  // shorthands for { origins } and "" for {}. Returns the origins in the form
  // the bridge takes ('*', a list, or undefined for same-site) and the
  // declared content type, if any.
  function cosParseFetchOption(value) {
    const originsOf = (origins) => {
      if (typeof origins === 'string') {
        if (origins === '') return undefined;
        return origins === '*' ? '*' : [origins];
      }
      if (Array.isArray(origins)) {
        for (const origin of origins) {
          if (typeof origin !== 'string') {
            throw new TypeError(
              "Failed to execute 'fetch': 'crossOriginStorage' origins must be strings."
            );
          }
        }
        return origins;
      }
      throw new TypeError(
        "Failed to execute 'fetch': 'crossOriginStorage' must be a string, a list of origins, or { origins, contentType }."
      );
    };
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      return {
        origins: value.origins === undefined ? undefined : originsOf(value.origins),
        contentType:
          value.contentType === undefined ? undefined : String(value.contentType),
      };
    }
    return { origins: originsOf(value), contentType: undefined };
  }

  // Lets crossOriginStorage travel with a Request, as integrity does: the
  // constructor reads it from RequestInit, or copies it from a Request it is
  // given, and clone() keeps it. The browser's own prototype stays in place,
  // so `instanceof Request` holds for every Request. Returns the WeakMap
  // from each Request to its member.
  function cosPatchRequest() {
    if (cosPatchRequest.options) return cosPatchRequest.options;
    const options = (cosPatchRequest.options = new WeakMap());
    const NativeRequest = self.Request;
    if (typeof NativeRequest !== 'function') return options;
    const Request = function Request(input, init) {
      if (!new.target) {
        throw new TypeError(
          "Failed to construct 'Request': Please use the 'new' operator."
        );
      }
      const request = Reflect.construct(
        NativeRequest,
        [input, init],
        new.target === Request ? NativeRequest : new.target
      );
      const value = init == null ? undefined : init.crossOriginStorage;
      if (value !== undefined) {
        options.set(request, value);
      } else if (input instanceof NativeRequest && options.has(input)) {
        options.set(request, options.get(input));
      }
      return request;
    };
    Object.defineProperty(Request, 'length', { value: 1 });
    Request.prototype = NativeRequest.prototype;
    Object.defineProperty(NativeRequest.prototype, 'constructor', {
      value: Request,
      writable: true,
      configurable: true,
    });
    const nativeClone = NativeRequest.prototype.clone;
    Object.defineProperty(NativeRequest.prototype, 'clone', {
      value: {
        clone() {
          const copy = nativeClone.call(this);
          if (options.has(this)) options.set(copy, options.get(this));
          return copy;
        },
      }.clone,
      writable: true,
      enumerable: true,
      configurable: true,
    });
    Object.defineProperty(self, 'Request', {
      value: Request,
      writable: true,
      configurable: true,
    });
    return options;
  }

  // A FileSystemFileHandle for a COS entry. It inherits from the browser's own
  // FileSystemFileHandle.prototype, so `instanceof` holds, and shadows every
  // method with the COS file system's behavior
  // (https://wicg.github.io/cross-origin-storage/#cos-file-system).
  // `readFile()` resolves to the entry's File, and `store(blob, type)`
  // verifies and stores the bytes a create handle's writable closes with.
  function cosMakeHandle({ hash, create, readFile, store }) {
    const states = (cosMakeHandle.states ??= new WeakMap());
    // The browser's own handles compare with a COS handle by [FS]'s rules: it
    // is in another root, so a different entry. Their native isSameEntry()
    // would reject one of ours as not being a FileSystemHandle at all.
    if (!cosMakeHandle.patchedIsSameEntry && typeof FileSystemHandle === 'function') {
      cosMakeHandle.patchedIsSameEntry = true;
      const nativeIsSameEntry = FileSystemHandle.prototype.isSameEntry;
      Object.defineProperty(FileSystemHandle.prototype, 'isSameEntry', {
        value: {
          isSameEntry(other) {
            if (states.has(other)) return Promise.resolve(false);
            return nativeIsSameEntry.call(this, other);
          },
        }.isSameEntry,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    const proto =
      typeof FileSystemFileHandle === 'function'
        ? FileSystemFileHandle.prototype
        : Object.prototype;
    const notAllowed = (message) => new DOMException(message, 'NotAllowedError');
    // The spec's "may read": a create handle can't read until it has been
    // written through, whatever is stored under its hash.
    const state = { hash, mayRead: !create };
    const handle = Object.create(proto);
    const methods = {
      get kind() {
        return 'file';
      },
      get name() {
        return hash.value;
      },
      async getFile() {
        if (!state.mayRead) {
          throw notAllowed('File contents must be written before getFile() can be called.');
        }
        return readFile();
      },
      async createWritable() {
        if (!create) {
          throw notAllowed('Only a handle from a create request can be written.');
        }
        return cosMakeWritable(async (blob, type) => {
          if (!blob.size) {
            throw new DOMException(
              'Cross-Origin Storage does not store empty files.',
              'DataError'
            );
          }
          await store(blob, type);
          state.mayRead = true;
        });
      },
      async isSameEntry(other) {
        const otherState = other && states.get(other);
        if (!otherState) {
          throw notAllowed('The other handle is not in the Cross-Origin Storage file system.');
        }
        return (
          otherState.hash.algorithm === hash.algorithm &&
          otherState.hash.value === hash.value
        );
      },
      async move() {
        throw notAllowed('Cross-Origin Storage entries cannot be moved.');
      },
      async remove() {
        throw notAllowed('Cross-Origin Storage entries cannot be removed.');
      },
      async queryPermission(descriptor = {}) {
        return descriptor.mode === 'readwrite' && !create ? 'denied' : 'granted';
      },
      async requestPermission(descriptor = {}) {
        return descriptor.mode === 'readwrite' && !create ? 'denied' : 'granted';
      },
    };
    if ('createSyncAccessHandle' in proto) {
      methods.createSyncAccessHandle = async () => {
        throw new DOMException(
          'Cross-Origin Storage entries are not in a bucket file system.',
          'InvalidStateError'
        );
      };
    }
    for (const name of Object.keys(methods)) {
      const descriptor = Object.getOwnPropertyDescriptor(methods, name);
      Object.defineProperty(
        handle,
        name,
        descriptor.get
          ? { get: descriptor.get, configurable: true }
          : { value: descriptor.value, writable: true, configurable: true }
      );
    }
    states.set(handle, state);
    return handle;
  }

  // QuotaExceededError is a newer, dedicated interface (not a DOMException)
  // but is Chrome-only so far (unsupported in Firefox and Safari as of this
  // writing); fall back to the long-established DOMException-with-that-name
  // convention elsewhere, which every caller checking err.name will see
  // identically either way.
  function makeQuotaExceededError(message) {
    if (typeof QuotaExceededError !== 'undefined') {
      return new QuotaExceededError(message);
    }
    return new DOMException(message, 'QuotaExceededError');
  }

  // background.js's catch-all handler reports unexpected exceptions as
  // { error: message, errorName } rather than throwing a real exception
  // object across the message boundary (which isn't guaranteed to survive
  // that crossing intact in every engine).
  function errorFromResponse(data) {
    if (data.errorName === 'QuotaExceededError') {
      return makeQuotaExceededError(data.error);
    }
    return new DOMException(data.error, data.errorName || 'UnknownError');
  }

  // This MAIN-world script has no chrome.runtime access (that's the whole
  // reason the ISOLATED-world bridge in content.js exists), so it can't use
  // content.js's reliable safari-web-extension:// scheme check. This is a
  // best-effort heuristic used only to skip pointless work early (see
  // SAFARI_MAX_RESOURCE_SIZE below) -- the write path's own quota check
  // (background.js) is the authoritative correctness backstop regardless of
  // whether this misdetects a browser.
  const IS_LIKELY_SAFARI =
    /^((?!chrome|crios|fxios|android).)*safari/i.test(navigator.userAgent);

  // Safari's Cache Storage implementation has an undocumented per-entry
  // size ceiling: writes fail exactly at the 2^31-byte boundary (confirmed:
  // 1 GiB succeeds, 2 GiB fails with a generic "Failed writing data to the
  // file system" error), strongly suggesting an internal 32-bit signed
  // integer overflow in WebKit. Checking this before hashing lets a
  // known-too-large write fail fast instead of spending potentially minutes
  // computing a hash for a file that can't be stored regardless. Newer
  // versions crash the page at that size instead.
  // TODO: Remove, along with IS_LIKELY_SAFARI, once every supported Safari
  // version stores larger files (https://webkit.org/b/330101).
  const SAFARI_MAX_RESOURCE_SIZE = 2 ** 31 - 1;

  // Listen for responses from the bridge content script.
  window.addEventListener('message', (event) => {
    if (
      event.source !== window ||
      event.data.source !== 'cos-polyfill-isolated' ||
      !event.data.id
    ) {
      return;
    }
    const { id, data } = event.data;
    if (pendingRequests.has(id)) {
      const { resolve, reject } = pendingRequests.get(id);
      pendingRequests.delete(id);
      if (data?.error) {
        reject(errorFromResponse(data));
      } else {
        resolve(data);
      }
    }
  });

  // content.js hands files to this world as Blobs inside `dataChunks`, which
  // share the file's data. If one ever arrives as anything but a Blob or an
  // ArrayBuffer, the request is repeated asking for transferred ArrayBuffer
  // chunks, and so is every later one.
  let blobsCrossFromBridge = true;
  function hasUnusableChunks(data) {
    return [data?.dataChunks, ...(data?.fonts || []).map((font) => font.dataChunks)]
      .flat()
      .some((chunk) => chunk != null && !(chunk instanceof Blob) && !(chunk instanceof ArrayBuffer));
  }

  // A host integration's resource that the background can't fetch, because
  // only this page's service worker serves it, is fetched here and sent along
  // as `pageFetched` (see fetchResource() in background.js), with the fetch()
  // captured before any page script ran.
  async function talkToBridge(action, payload, transfer) {
    const data = await talkToBridgeOnce(action, payload, transfer);
    if (!data?.needsPageFetch || payload?.pageFetched) return data;
    const urls = data.needsPageFetch === true ? [payload.url] : data.needsPageFetch;
    const pageFetched = {};
    for (const url of urls) {
      try {
        const response = await pristineFetch(url, {
          cache: 'no-cache',
          credentials: 'same-origin',
        });
        if (!response.ok) continue;
        pageFetched[url] = {
          blob: await response.blob(),
          contentType: pristineGet(response.headers, 'content-type'),
          ceiling: pristineGet(response.headers, 'cross-origin-storage-allow-origin'),
        };
      } catch {}
    }
    return talkToBridgeOnce(action, { ...payload, pageFetched }, transfer);
  }

  async function talkToBridgeOnce(action, payload, transfer) {
    if (blobsCrossFromBridge) {
      const data = await postToBridge(action, payload, transfer);
      if (!hasUnusableChunks(data)) return data;
      blobsCrossFromBridge = false;
    }
    return postToBridge(action, { ...payload, transferAsChunks: true }, transfer);
  }

  function postToBridge(action, payload, transfer) {
    return new Promise((resolve, reject) => {
      const id = crypto.randomUUID();
      pendingRequests.set(id, { resolve, reject });
      window.postMessage(
        {
          source: 'cos-polyfill-main',
          id,
          action,
          data: payload,
        },
        window.location.origin,
        transfer || []
      );
    });
  }

  // Blob structured-clone across the MAIN-world/isolated-world content
  // script boundary isn't part of the DOM spec (isolated worlds are a
  // WebExtensions-only construct), so file bytes can also cross it as
  // transferred ArrayBuffers. Slicing into fixed-size chunks (rather than
  // one arrayBuffer() call on the whole Blob) keeps peak memory bounded and
  // avoids the whole-file materialization that can fail for very large
  // (multi-GiB) files.
  const TRANSFER_CHUNK_SIZE = 4 * 1024 * 1024; // 4 MiB
  async function blobToTransferChunks(blob) {
    const chunks = [];
    for (let offset = 0; offset < blob.size; offset += TRANSFER_CHUNK_SIZE) {
      chunks.push(
        await blob.slice(offset, offset + TRANSFER_CHUNK_SIZE).arrayBuffer()
      );
    }
    return chunks;
  }

  // The error name content.js answers with when a Blob posted to it didn't
  // arrive as a Blob. Must match content.js.
  const BLOB_NOT_RECEIVED = 'COSBlobNotReceived';
  let blobsCrossToBridge = true;

  // Sends a file to the bridge to store. Posting the Blob itself shares the
  // file's data with the content script, where reading it into ArrayBuffers
  // holds a whole extra copy in this page's memory, and a third in the Blob
  // the content script rebuilds from them. A multi-GiB file then needs a
  // fraction of the memory and blob storage. If the Blob can't be posted
  // (DataCloneError) or the content script reports that it didn't arrive as
  // one, the file goes as transferred chunks, for this store and every
  // later one.
  async function storeViaBridge(hash, blob, mimeType) {
    if (blobsCrossToBridge) {
      try {
        return await talkToBridge('storeFileData', { hash, blob, mimeType });
      } catch (err) {
        if (err.name !== BLOB_NOT_RECEIVED && err.name !== 'DataCloneError') {
          throw err;
        }
        blobsCrossToBridge = false;
      }
    }
    const dataChunks = await blobToTransferChunks(blob);
    return talkToBridge('storeFileData', { hash, dataChunks, mimeType }, dataChunks);
  }

  // Inline copy of sha256.js — main-world.js is a classic MAIN-world content
  // script that must execute synchronously at document_start and therefore
  // cannot use ES module imports.  Keep in sync with sha256.js manually.
  //
  // Below NATIVE_DIGEST_MAX_SIZE, native crypto.subtle.digest on the whole
  // buffer at once is used instead of the hand-rolled streaming loop below --
  // it's hardware-accelerated and consistently much faster (the hand-rolled
  // loop is a poor fit for at least one JS engine's GC behavior at scale:
  // observed 500 MiB taking over a minute in Safari).
  const NATIVE_DIGEST_MAX_SIZE = 1.5 * 1024 * 1024 * 1024; // 1.5 GiB
  // Reads a whole Blob into one buffer. Safari (27.0, in Technology Preview)
  // fails `blob.arrayBuffer()` with NotReadableError for a Blob of more than
  // 100 MiB, while reading the same Blob 4 MiB at a time works, so that's the
  // fallback, and once needed it's used from then on.
  // TODO: Remove the fallback once https://webkit.org/b/330103 is fixed.
  let wholeBlobReadsFail = false;
  async function readWholeBlob(blob) {
    if (!wholeBlobReadsFail) {
      try {
        return await blob.arrayBuffer();
      } catch (err) {
        if (err.name !== 'NotReadableError') throw err;
        wholeBlobReadsFail = true;
      }
    }
    const SLICE = 4 * 1024 * 1024;
    const bytes = new Uint8Array(blob.size);
    for (let offset = 0; offset < blob.size; offset += SLICE) {
      bytes.set(
        new Uint8Array(await blob.slice(offset, offset + SLICE).arrayBuffer()),
        offset
      );
    }
    return bytes.buffer;
  }

  async function streamingHexDigest(algorithm, blob) {
    if (algorithm !== 'SHA-256' || blob.size <= NATIVE_DIGEST_MAX_SIZE) {
      const buf = await readWholeBlob(blob);
      return Array.from(
        new Uint8Array(await crypto.subtle.digest(algorithm, buf))
      )
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
    }
    const CHUNK = 4 * 1024 * 1024; // 4 MiB
    // SHA-256 round constants.
    const K = new Int32Array([
      0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
      0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
      0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
      0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
      0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
      0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
      0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
      0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
      0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
      0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
      0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
    ]);
    let H = new Int32Array([
      0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c,
      0x1f83d9ab, 0x5be0cd19,
    ]);
    let byteCount = 0;
    let pending = new Uint8Array(0);
    const W = new Int32Array(64);
    const rotr = (x, n) => (x >>> n) | (x << (32 - n));
    function processBlock(blk) {
      for (let i = 0; i < 16; i++) {
        W[i] =
          (blk[i * 4] << 24) |
          (blk[i * 4 + 1] << 16) |
          (blk[i * 4 + 2] << 8) |
          blk[i * 4 + 3];
      }
      for (let i = 16; i < 64; i++) {
        const s0 = rotr(W[i - 15], 7) ^ rotr(W[i - 15], 18) ^ (W[i - 15] >>> 3);
        const s1 = rotr(W[i - 2], 17) ^ rotr(W[i - 2], 19) ^ (W[i - 2] >>> 10);
        W[i] = (W[i - 16] + s0 + W[i - 7] + s1) | 0;
      }
      let a = H[0],
        b = H[1],
        c = H[2],
        d = H[3],
        e = H[4],
        f = H[5],
        g = H[6],
        h = H[7];
      for (let i = 0; i < 64; i++) {
        const t1 =
          (h +
            (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) +
            ((e & f) ^ (~e & g)) +
            K[i] +
            W[i]) |
          0;
        const t2 =
          ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) +
            ((a & b) ^ (a & c) ^ (b & c))) |
          0;
        h = g;
        g = f;
        f = e;
        e = (d + t1) | 0;
        d = c;
        c = b;
        b = a;
        a = (t1 + t2) | 0;
      }
      H[0] = (H[0] + a) | 0;
      H[1] = (H[1] + b) | 0;
      H[2] = (H[2] + c) | 0;
      H[3] = (H[3] + d) | 0;
      H[4] = (H[4] + e) | 0;
      H[5] = (H[5] + f) | 0;
      H[6] = (H[6] + g) | 0;
      H[7] = (H[7] + h) | 0;
    }
    for (let offset = 0; offset < blob.size; offset += CHUNK) {
      const chunk = new Uint8Array(
        await blob.slice(offset, offset + CHUNK).arrayBuffer()
      );
      byteCount += chunk.length;
      // pending is empty whenever CHUNK is a multiple of 64 (always true
      // here) and every prior chunk was full-sized (true for all but the
      // last) -- i.e. in practice on every iteration except possibly the
      // final one. Concatenating into a fresh buffer in that (common) case
      // was a wholly unnecessary multi-MiB allocation + copy on every
      // single chunk.
      let buf;
      if (pending.length === 0) {
        buf = chunk;
      } else {
        buf = new Uint8Array(pending.length + chunk.length);
        buf.set(pending);
        buf.set(chunk, pending.length);
      }
      let i = 0;
      for (; i + 64 <= buf.length; i += 64)
        processBlock(buf.subarray(i, i + 64));
      pending = buf.subarray(i);
    }
    // Padding: append 0x80, zeros, then 64-bit big-endian bit count.
    const k = Math.ceil((pending.length + 9) / 64);
    const pad = new Uint8Array(k * 64);
    pad.set(pending);
    pad[pending.length] = 0x80;
    const dv = new DataView(pad.buffer);
    // Split bit count into hi/lo 32-bit halves to avoid float64 precision
    // loss for files larger than 512 MiB (> 2^32 bits).
    dv.setUint32(k * 64 - 8, Math.floor(byteCount / 0x20000000), false);
    dv.setUint32(k * 64 - 4, (byteCount % 0x20000000) * 8, false);
    for (let i = 0; i < pad.length; i += 64)
      processBlock(pad.subarray(i, i + 64));
    return Array.from(H)
      .map((w) => (w >>> 0).toString(16).padStart(8, '0'))
      .join('');
  }

  async function handleRequestFileHandlesResponse(data, create = false) {
    if (data.droppedOrigins?.length) {
      console.warn(
        `Cross-Origin Storage: the document's Cross-Origin-Storage-Allow-Origin ` +
          `header does not authorize ${data.droppedOrigins.join(', ')}, so ` +
          `${data.droppedOrigins.length > 1 ? 'they were' : 'it was'} dropped from the origins list.`
      );
    }
    if (data.success.length !== data.hashes.length) {
      throw new DOMException(
        `File${data.hashes.length > 1 ? 's' : ''} "${data.hashes.map((hash) => hash.value).join(', ')}" not found in cross-origin storage.`,
        'NotFoundError'
      );
    }

    const { hashes } = data;
    const handles = [];
    for (const hash of hashes) {
      handles.push(
        cosMakeHandle({
          hash,
          create,
          readFile: async () => {
            const { dataChunks, mimeType } = await talkToBridge('getFileData', {
              hash,
            });
            // Where Blobs don't survive runtime messaging, `dataChunks` is many
            // 4 MiB ArrayBuffers, and Safari crashes building a File of more
            // than ~1.4 GiB from parts (https://webkit.org/b/330102).
            return new File(dataChunks, hash.value, {
              type: mimeType,
              lastModified: Date.now(),
            });
          },
          store: async (blob, type) => {
            if (IS_LIKELY_SAFARI && blob.size > SAFARI_MAX_RESOURCE_SIZE) {
              throw makeQuotaExceededError(
                `This resource (${blob.size} bytes) exceeds the maximum size Safari's storage backend supports for a single resource (~2 GiB).`
              );
            }
            // Hashed in 4 MiB slices, so peak memory stays O(chunk) rather
            // than O(file).
            const actualHashHex = await streamingHexDigest(hash.algorithm, blob);
            if (actualHashHex !== hash.value) {
              throw new DOMException(
                `The hash of the provided data does not match the declared hash.`,
                'DataError'
              );
            }
            await storeViaBridge(hash, blob, { 'content-type': type });
          },
        })
      );
    }
    return handles;
  }

  async function requestFileHandlesWithOptionalPrompt(
    hashes,
    create = false,
    origins = undefined
  ) {
    const responseData = await talkToBridge('requestFileHandle', {
      hashes,
      create,
      origins,
      origin: location.origin,
    });
    return handleRequestFileHandlesResponse(responseData, create);
  }

  // Deprecation warning for the plural requestFileHandles() method, logged
  // on every call. See: https://github.com/WICG/cross-origin-storage/issues/61
  const _requestFileHandlesDeprecationWarning =
    `[Cross-Origin Storage] navigator.crossOriginStorage.requestFileHandles() ` +
    `is deprecated and will be removed in a future version. ` +
    `Use getFileHandle() (singular) instead. ` +
    `See https://github.com/WICG/cross-origin-storage/issues/61`;

  // Deprecation warning for requestFileHandle(), the method's previous name,
  // logged on every call. It is an alias that forwards to getFileHandle().
  const _requestFileHandleDeprecationWarning =
    `[Cross-Origin Storage] navigator.crossOriginStorage.requestFileHandle() ` +
    `is deprecated and will be removed in a future version. ` +
    `Use getFileHandle() instead.`;

  function _validateHash(hash, methodName) {
    return cosValidateRequest(hash, {}, methodName).hash;
  }

  function _validateOrigins(origins, methodName) {
    return cosValidateRequest(
      { algorithm: 'SHA-256', value: '0'.repeat(64) },
      { origins },
      methodName
    ).origins;
  }

  async function _getFileHandle(hash, options = {}, methodName) {
    if (!hash) {
      throw new TypeError(
        `Failed to execute '${methodName}': first argument 'hash' is required.`
      );
    }
    // The Permissions Policy check comes before validation.
    const { allowed } = await talkToBridge('checkPermissionsPolicy', {});
    if (!allowed) {
      throw new DOMException(
        'The cross-origin-storage feature is not allowed in this document.',
        'NotAllowedError'
      );
    }
    const request = cosValidateRequest(hash, options, methodName);
    const [handle] = await requestFileHandlesWithOptionalPrompt(
      [request.hash],
      request.create,
      request.origins
    );
    return handle;
  }

  const crossOriginStorage = {
    getFileHandle: (hash, options = {}) =>
      _getFileHandle(hash, options, 'getFileHandle'),

    requestFileHandle: (hash, options = {}) => {
      console.warn(_requestFileHandleDeprecationWarning);
      return _getFileHandle(hash, options, 'requestFileHandle');
    },

    requestFileHandles: async (hashes, options = {}) => {
      console.warn(_requestFileHandlesDeprecationWarning);
      if (!hashes) {
        throw new TypeError(
          `Failed to execute 'requestFileHandles': first argument 'hashes' is required.`
        );
      }
      if (!Array.isArray(hashes)) {
        throw new TypeError(
          `Failed to execute 'requestFileHandles': first argument 'hashes' must be an array.`
        );
      }
      for (const hash of hashes) {
        _validateHash(hash, 'requestFileHandles');
      }
      const { create = false } = options;
      return requestFileHandlesWithOptionalPrompt(hashes, create);
    },

    // Not part of the COS explainer's public surface — a private, debug-only
    // escape hatch used by this extension's own tests to clean up resources.
    // Not spec'd, not stable, and not for production use by page scripts.
    __non_standard__deleteResource: async (hash) => {
      if (!hash || !hash.algorithm || !hash.value) {
        throw new TypeError(
          `Failed to execute '__non_standard__deleteResource': argument must be a hash object with 'algorithm' and 'value'.`
        );
      }
      const result = await talkToBridge('deleteResource', { hash });
      if (!result?.success) {
        throw new DOMException(
          `Failed to delete resource with hash "${hash.value}".`,
          'NotFoundError'
        );
      }
    },
  };

  cosInstallInterface(crossOriginStorage);

  // Single polyfill for both DedicatedWorker and SharedWorker contexts.
  // Injected verbatim into wrapper blobs via .toString() — must be completely
  // self-contained (no outer-closure references, no imports).
  function universalWorkerPolyfill(fetchIntegrationEnabled) {
    if (typeof navigator === 'undefined' || navigator.crossOriginStorage)
      return;

    const isSharedWorker =
      typeof SharedWorkerGlobalScope !== 'undefined' &&
      self instanceof SharedWorkerGlobalScope;

    const pendingRequests = new Map();
    let cosPort = null;
    let portReadyResolve;
    const portReady = new Promise((resolve) => {
      portReadyResolve = resolve;
    });

    function handleCOSReply(event) {
      const { id, data, error } = event.data;
      const pending = pendingRequests.get(id);
      if (!pending) return;
      pendingRequests.delete(id);
      if (error) {
        pending.reject(new DOMException(error.message, error.name));
      } else {
        pending.resolve(data);
      }
    }

    if (isSharedWorker) {
      // SharedWorker: relay port arrives on the first connect event.
      // cos-worker-ready is sent inside the handler — there is no direct
      // channel to the creating page until a client connects.
      self.addEventListener(
        'connect',
        function cosSetupConnect(connectEvent) {
          const port = connectEvent.ports[0];
          port.start();
          port.addEventListener('message', function setupCOS(event) {
            if (
              !event.data ||
              event.data.source !== 'cos-setup' ||
              !event.ports ||
              !event.ports.length
            )
              return;
            event.stopImmediatePropagation();
            cosPort = event.ports[0];
            cosPort.onmessage = handleCOSReply;
            port.removeEventListener('message', setupCOS);
            portReadyResolve();
          });
          port.postMessage({ source: 'cos-worker-ready' });
        },
        { once: true }
      );
    } else {
      // DedicatedWorker: cos-setup arrives as a regular message on self.
      self.addEventListener('message', function setupCOS(event) {
        if (
          !event.data ||
          event.data.source !== 'cos-setup' ||
          !event.ports ||
          !event.ports.length
        ) {
          return;
        }
        event.stopImmediatePropagation();
        cosPort = event.ports[0];
        cosPort.onmessage = handleCOSReply; // setting onmessage implicitly calls start()
        self.removeEventListener('message', setupCOS);
        portReadyResolve();
      });
    }

    async function cosRelay(action, payload, transferables) {
      await portReady;
      return new Promise((resolve, reject) => {
        const id = crypto.randomUUID();
        pendingRequests.set(id, { resolve, reject });
        cosPort.postMessage({ id, action, data: payload }, transferables || []);
      });
    }

    // Deprecation warning for the plural requestFileHandles() method, logged
    // on every call. See: https://github.com/WICG/cross-origin-storage/issues/61
    const _requestFileHandlesDeprecationWarning =
      `[Cross-Origin Storage] navigator.crossOriginStorage.requestFileHandles() ` +
      `is deprecated and will be removed in a future version. ` +
      `Use getFileHandle() (singular) instead. ` +
      `See https://github.com/WICG/cross-origin-storage/issues/61`;

    // Deprecation warning for requestFileHandle(), the method's previous name,
    // logged on every call. It is an alias that forwards to getFileHandle().
    const _requestFileHandleDeprecationWarning =
      `[Cross-Origin Storage] navigator.crossOriginStorage.requestFileHandle() ` +
      `is deprecated and will be removed in a future version. ` +
      `Use getFileHandle() instead.`;

    function _validateHash(hash, methodName) {
      return cosValidateRequest(hash, {}, methodName).hash;
    }

    function _validateOrigins(origins, methodName) {
      return cosValidateRequest(
        { algorithm: 'SHA-256', value: '0'.repeat(64) },
        { origins },
        methodName
      ).origins;
    }

    async function _cosRequestFileHandles(hashes, create, origins) {
      // A worker whose own origin is opaque -- one created from a data: URL --
      // gets no access at all, matching the native implementation. COS keys
      // entries by origin, and an opaque origin has no stable identity to key
      // storing origins or same-site comparisons on, so there is nothing
      // meaningful to grant it. Without this the relay would fall back to the
      // creating page's origin and hand such a worker that page's whole COS
      // view, which is strictly more than the native API allows.
      //
      // A blob: worker is deliberately unaffected: its self.location.origin is
      // already its creator's real origin, not the blob: URL.
      // Two ways to be opaque. A worker running directly from a data: URL
      // reports an opaque origin itself. One the wrapper inlined reports this
      // page's origin instead, because it is running from a blob: URL, so the
      // wrapper records what the original was via __cosOpaqueOrigin.
      let wrappedFromOpaque = false;
      try {
        wrappedFromOpaque =
          typeof __cosOpaqueOrigin !== 'undefined' && __cosOpaqueOrigin === true;
      } catch (_) {
        wrappedFromOpaque = false;
      }
      const workerOrigin = self.location.origin;
      if (!workerOrigin || workerOrigin === 'null' || wrappedFromOpaque) {
        throw new DOMException(
          'The requested file is not available in Cross-Origin Storage.',
          'NotFoundError'
        );
      }
      // Internal wire action — matches the 'requestFileHandle' case in background.js.
      const { handleIds } = await cosRelay('requestFileHandle', {
        hashes,
        create,
        origins,
        origin: self.location.origin,
      });
      return handleIds.map((handleId, i) =>
        cosMakeHandle({
          hash: hashes[i],
          create,
          readFile: async () => {
            const result = await cosRelay('getFileData', { handleId });
            return new File([result.data], hashes[i].value, {
              type: result.mimeType,
              lastModified: result.lastModified,
            });
          },
          store: async (blob, type) => {
            const _hash = hashes[i];
            // Falls back to 4 MiB slices: Safari fails `arrayBuffer()` on a
            // whole Blob of more than 100 MiB (see readWholeBlob() in the
            // page code, which this serialized function can't reach).
            // TODO: Remove the fallback once https://webkit.org/b/330103 is
            // fixed.
            let arrayBuffer;
            try {
              arrayBuffer = await blob.arrayBuffer();
            } catch (err) {
              if (err.name !== 'NotReadableError') throw err;
              const bytes = new Uint8Array(blob.size);
              for (let offset = 0; offset < blob.size; offset += 4194304) {
                bytes.set(
                  new Uint8Array(
                    await blob.slice(offset, offset + 4194304).arrayBuffer()
                  ),
                  offset
                );
              }
              arrayBuffer = bytes.buffer;
            }
            const hashBuffer = await crypto.subtle.digest(
              _hash.algorithm,
              arrayBuffer
            );
            const actualHashHex = Array.from(new Uint8Array(hashBuffer))
              .map((byte) => byte.toString(16).padStart(2, '0'))
              .join('');
            if (actualHashHex !== _hash.value) {
              throw new DOMException(
                `The hash of the provided data does not match the declared hash.`,
                'DataError'
              );
            }
            await cosRelay(
              'storeFileData',
              {
                handleId,
                arrayBuffer,
                mimeType: { 'content-type': type },
              },
              [arrayBuffer]
            );
          },
        })
      );
    }

    async function _getFileHandle(hash, options = {}, methodName) {
      if (!hash) {
        throw new TypeError(
          `Failed to execute '${methodName}': first argument 'hash' is required.`
        );
      }
      // The Permissions Policy check comes before validation. A worker has
      // its owning document's policy.
      const { allowed } = await cosRelay('checkPermissionsPolicy', {});
      if (!allowed) {
        throw new DOMException(
          'The cross-origin-storage feature is not allowed in this document.',
          'NotAllowedError'
        );
      }
      const request = cosValidateRequest(hash, options, methodName);
      const [handle] = await _cosRequestFileHandles(
        [request.hash],
        request.create,
        request.origins
      );
      return handle;
    }

    const workerCrossOriginStorage = {
      getFileHandle: (hash, options = {}) =>
        _getFileHandle(hash, options, 'getFileHandle'),

      requestFileHandle: (hash, options = {}) => {
        console.warn(_requestFileHandleDeprecationWarning);
        return _getFileHandle(hash, options, 'requestFileHandle');
      },

      requestFileHandles: async (hashes, options = {}) => {
        console.warn(_requestFileHandlesDeprecationWarning);
        if (!hashes) {
          throw new TypeError(
            `Failed to execute 'requestFileHandles': first argument 'hashes' is required.`
          );
        }
        if (!Array.isArray(hashes)) {
          throw new TypeError(
            `Failed to execute 'requestFileHandles': first argument 'hashes' must be an array.`
          );
        }
        for (const hash of hashes) {
          _validateHash(hash, 'requestFileHandles');
        }
        const { create = false, origins } = options;
        _validateOrigins(origins, 'requestFileHandles');
        return _cosRequestFileHandles(hashes, create, origins);
      },
    };

    cosInstallInterface(workerCrossOriginStorage);

    // Blob: workers have self.location pointing to the blob: URL, so relative
    // fetch/XHR/importScripts calls fail to parse (new URL('/path', 'blob:…')
    // is invalid per the WHATWG URL spec).  Patch these APIs to resolve
    // relative URLs against __cosWorkerBaseURL — the original HTTP(S) script
    // URL injected by the wrapper loader.  The inner try/catch handles the
    // temporal dead zone when this polyfill executes before the loader's const
    // is initialized, and the undeclared-variable case when running outside a
    // COS blob wrapper.
    //
    // The same patch also carries the fetch integration (a
    // `crossOriginStorage` member on RequestInit) into worker scopes, which is
    // where the integration's motivating case -- streaming a Wasm module --
    // most often runs. It mirrors the document-side implementation at the
    // bottom of this file; the helpers are duplicated rather than shared
    // because this function is serialized via .toString() and must stay
    // self-contained, the same reason _validateOrigins appears twice.
    if (typeof fetch !== 'undefined') {
      const _nativeFetch = fetch;

      function _cosWorkerBase() {
        let base;
        try {
          base = __cosWorkerBaseURL;
        } catch (_) {}
        return base || self.location.href;
      }

      function _firstSupportedIntegrityToken(integrity) {
        for (const token of String(integrity).trim().split(/\s+/)) {
          if (/^sha(256|384|512)-/.test(token)) return token;
        }
        return null;
      }

      if (fetchIntegrationEnabled) cosPatchRequest();
      self.fetch = function (input, init) {
        if (typeof input === 'string') {
          let base;
          try {
            base = __cosWorkerBaseURL;
          } catch (_) {}
          if (base) {
            try {
              input = new URL(input, base).href;
            } catch (_) {}
          }
        }

        if (!fetchIntegrationEnabled) return _nativeFetch.call(self, input, init);
        const isRequest =
          typeof Request !== 'undefined' && input instanceof Request;
        const declared =
          init != null && init.crossOriginStorage !== undefined
            ? init.crossOriginStorage
            : isRequest
              ? cosPatchRequest().get(input)
              : undefined;
        if (declared === undefined) return _nativeFetch.call(self, input, init);
        init = init ?? {};
        const integrity = init.integrity ?? (isRequest ? input.integrity : '');
        const sriToken = integrity
          ? _firstSupportedIntegrityToken(integrity)
          : null;
        if (!sriToken) return _nativeFetch.call(self, input, init);

        const method = (
          init.method ?? (isRequest ? input.method : 'GET')
        ).toUpperCase();
        const credentials =
          init.credentials ?? (isRequest ? input.credentials : undefined);
        const hasBody =
          init.body != null ||
          (isRequest && input.bodyUsed === false && input.body != null);
        if (method !== 'GET' || hasBody || credentials === 'include') {
          return _nativeFetch.call(self, input, init);
        }

        let origins;
        let contentType;
        try {
          ({ origins, contentType } = cosParseFetchOption(declared));
        } catch (err) {
          return Promise.reject(err);
        }

        let url;
        try {
          url = isRequest ? input.url : new URL(input, _cosWorkerBase()).href;
        } catch (_) {
          return _nativeFetch.call(self, input, init);
        }

        const signal = init.signal ?? (isRequest ? input.signal : undefined);
        if (signal?.aborted) {
          return Promise.reject(
            signal.reason ??
              new DOMException('The operation was aborted.', 'AbortError')
          );
        }

        // No `origin` is sent: inside a COS wrapper blob self.location.origin
        // is the blob: URL's, which would resolve visibility against the wrong
        // origin. The main-thread relay fills in the document's origin.
        const resolved = cosRelay('resolveDeclarativeResource', {
          url,
          // Every digest, so the entry is keyed by the one the bytes match.
          integrity: String(integrity),
          origins,
          via: 'fetch',
        }).then(
          ({ dataChunks, mimeType }) => {
            if (!dataChunks) return _nativeFetch.call(self, input, init);
            const type = contentType || mimeType || 'application/octet-stream';
            const blob = new Blob(dataChunks, { type });
            return new Response(blob, {
              status: 200,
              statusText: '',
              headers: {
                'Content-Type': type,
                'Content-Length': String(blob.size),
              },
            });
          },
          () => _nativeFetch.call(self, input, init)
        );

        if (!signal) return resolved;
        return Promise.race([
          resolved,
          new Promise((_, reject) => {
            signal.addEventListener(
              'abort',
              () =>
                reject(
                  signal.reason ??
                    new DOMException('The operation was aborted.', 'AbortError')
                ),
              { once: true }
            );
          }),
        ]);
      };
    }
    if (typeof XMLHttpRequest !== 'undefined') {
      const _open = XMLHttpRequest.prototype.open;
      XMLHttpRequest.prototype.open = function (method, url, ...rest) {
        if (typeof url === 'string') {
          let base;
          try {
            base = __cosWorkerBaseURL;
          } catch (_) {}
          if (base) {
            try {
              url = new URL(url, base).href;
            } catch (_) {}
          }
        }
        return _open.call(this, method, url, ...rest);
      };
    }
    // A wrapped worker runs from a blob: URL, so its own location would be
    // that URL. Report the original script's, as the worker would see it
    // unwrapped, so code that resolves URLs against `self.location` works.
    // __cosWorkerBaseURL is declared by the loader after this polyfill, so it
    // is read when location is, falling back to the native value before.
    {
      const nativeLocation =
        typeof WorkerGlobalScope === 'function'
          ? Object.getOwnPropertyDescriptor(WorkerGlobalScope.prototype, 'location')?.get
          : undefined;
      const locations = new Map();
      const locationFor = (href) => {
        if (!locations.has(href)) {
          const url = new URL(href);
          const location = {};
          for (const name of ['href', 'origin', 'protocol', 'host', 'hostname', 'port', 'pathname', 'search', 'hash']) {
            Object.defineProperty(location, name, { get: () => url[name], enumerable: true });
          }
          location.toString = () => url.href;
          locations.set(href, location);
        }
        return locations.get(href);
      };
      if (nativeLocation) {
        try {
          Object.defineProperty(self, 'location', {
            configurable: true,
            enumerable: true,
            get() {
              let base;
              try {
                base = __cosWorkerBaseURL;
              } catch (_) {}
              return base && !/^blob:/.test(base)
                ? locationFor(base)
                : nativeLocation.call(self);
            },
          });
        } catch (_) {
          // Not definable here; the native location stays.
        }
      }
    }

    if (typeof importScripts !== 'undefined') {
      const _importScripts = importScripts;
      self.importScripts = function (...urls) {
        let base;
        try {
          base = __cosWorkerBaseURL;
        } catch (_) {}
        if (base) {
          urls = urls.map((url) => {
            if (typeof url === 'string') {
              try {
                return new URL(url, base).href;
              } catch (_) {
                return url;
              }
            }
            return url;
          });
        }
        return _importScripts.apply(self, urls);
      };
    }

    // Sub-worker patching: dedicated workers only — SharedWorkers don't spawn
    // child workers through this relay in the current implementation.
    // Wrapped in try/catch so a browser-specific failure (e.g. inability to
    // subclass a native Worker constructor) doesn't prevent cos-worker-ready
    // from being sent and the polyfill from being usable for the primary worker.
    try { if (!isSharedWorker && typeof Worker !== 'undefined') {
      const OriginalSubWorker = Worker;
      // Self-referential: serialise this very function so each sub-worker blob
      // contains a fresh copy of the polyfill.
      const INNER_POLYFILL =
        cosValidateRequest.toString() +
        '\n' +
        cosParseFetchOption.toString() +
        '\n' +
        cosPatchRequest.toString() +
        '\n' +
        cosInstallInterface.toString() +
        '\n' +
        cosMakeWritable.toString() +
        '\n' +
        cosMakeHandle.toString() +
        '\n' +
        '(' +
        universalWorkerPolyfill.toString() +
        ')(' +
        JSON.stringify(!!fetchIntegrationEnabled) +
        ');';

      self.Worker = class SubWorker extends OriginalSubWorker {
        constructor(scriptURL, opts) {
          // Resolve relative URLs against the original HTTP URL, not the blob URL
          // that self.location.href points to inside a COS wrapper blob.
          // __cosWorkerBaseURL is injected by the wrapper at inlining time.
          const baseURL =
            typeof __cosWorkerBaseURL !== 'undefined'
              ? __cosWorkerBaseURL
              : self.location.href;
          const absURL = new URL(scriptURL, baseURL).href;
          const isModule = opts?.type === 'module';

          let loader;
          if (!isModule) {
            try {
              const xhr = new XMLHttpRequest();
              xhr.open('GET', absURL, false);
              xhr.send();
              // A synchronous request never reaches a service worker, so a
              // script only the page's service worker serves comes back as an
              // error page. Only a successful response is inlined; anything else
              // falls back to loading from inside the worker, where it does.
              if (xhr.status && (xhr.status < 200 || xhr.status >= 300)) {
                throw new Error(`HTTP ${xhr.status}`);
              }
              loader =
                'const __cosWorkerBaseURL = ' +
                JSON.stringify(absURL) +
                ';\n' +
                xhr.responseText;
            } catch (_) {}
          }
          if (!loader) {
            // Like the top-level module loader, buffer messages until the
            // async import() resolves and replay them once the script has set
            // its onmessage. Spawners such as Emscripten's pthread pool post
            // to a new worker right away, and a dropped message hangs it.
            loader = isModule
              ? `const __cosBuffer = [];
let __cosBuffering = true;
self.addEventListener('message', function __cosBufferFn(e) {
  if (!__cosBuffering) { self.removeEventListener('message', __cosBufferFn); return; }
  if (e.data && e.data.source === 'cos-setup') return;
  e.stopImmediatePropagation();
  __cosBuffer.push({ data: e.data, ports: [...(e.ports || [])] });
});
(async () => {
  try {
    await import(${JSON.stringify(absURL)});
    __cosBuffering = false;
    for (const m of __cosBuffer.splice(0)) {
      self.dispatchEvent(new MessageEvent('message', { data: m.data, ports: m.ports }));
    }
  } catch(e) { console.error(e); }
})();`
              : 'try { importScripts(' +
                JSON.stringify(absURL) +
                '); } catch(e) { console.error(e); }';
            // The worker's relative URLs resolve against its script.
            loader =
              'const __cosWorkerBaseURL = ' + JSON.stringify(absURL) + ';\n' + loader;
          }

          const blob = new Blob([INNER_POLYFILL + '\n' + loader], {
            type: 'text/javascript',
          });
          const blobURL = URL.createObjectURL(blob);
          super(blobURL, opts);
          URL.revokeObjectURL(blobURL);

          // When the sub-worker signals readiness, wire up a relay that forwards
          // its COS actions through this worker's own cosRelay (and therefore
          // through the existing MessageChannel to the main-thread relay).
          OriginalSubWorker.prototype.addEventListener.call(
            this,
            'message',
            (event) => {
              if (event.data?.source !== 'cos-worker-ready') return;
              event.stopImmediatePropagation();

              const ch = new MessageChannel();
              ch.port1.onmessage = async (e) => {
                const { id: innerReqId, action, data: reqData } = e.data;
                try {
                  const transfers =
                    action === 'storeFileData' && reqData.arrayBuffer
                      ? [reqData.arrayBuffer]
                      : [];
                  const respData = await cosRelay(action, reqData, transfers);
                  const respTransfers =
                    respData?.data instanceof ArrayBuffer
                      ? [respData.data]
                      : [];
                  ch.port1.postMessage(
                    { id: innerReqId, data: respData },
                    respTransfers
                  );
                } catch (err) {
                  ch.port1.postMessage({
                    id: innerReqId,
                    error: { message: err.message, name: err.name },
                  });
                }
              };
              OriginalSubWorker.prototype.postMessage.call(
                this,
                { source: 'cos-setup' },
                [ch.port2]
              );
            }
          );
        }
      };
    } } catch {} // end sub-worker patching try-catch

    // Dedicated workers signal readiness after wiring up the setupCOS listener;
    // SharedWorkers signal inside the connect handler instead (see above).
    if (!isSharedWorker) {
      self.postMessage({ source: 'cos-worker-ready' });
    }
  }

  // The fetch() integration is gated behind its own user opt-in setting, for
  // the same reason the Worker patch below is: it replaces a global that
  // bot-detection systems inspect. Resolved once and shared, since the worker
  // polyfill needs the same answer baked into its injected source.
  const fetchIntegrationSetting = talkToBridge('getFetchPatchSetting')
    .then((result) => !!result?.fetchPatchEnabled)
    .catch(() => false);

  // Worker/SharedWorker patching is gated behind a user opt-in setting because
  // replacing these globals can confuse bot-detection systems (e.g. Cloudflare
  // Turnstile).  We fetch the setting asynchronously; by the time real page
  // scripts create workers the setting will already be known.
  Promise.all([talkToBridge('getWorkerPatchSetting'), fetchIntegrationSetting])
    .then(([result, fetchIntegrationEnabled]) => {
      if (!result?.workerPatchEnabled) return;

      if (typeof SharedWorker !== 'undefined') {
        const OriginalSharedWorker = SharedWorker;
        const SHARED_WORKER_POLYFILL =
          cosValidateRequest.toString() +
          '\n' +
          cosParseFetchOption.toString() +
          '\n' +
          cosPatchRequest.toString() +
          '\n' +
          cosInstallInterface.toString() +
          '\n' +
          cosMakeWritable.toString() +
          '\n' +
          cosMakeHandle.toString() +
          '\n' +
          '(' +
          universalWorkerPolyfill.toString() +
          ')(' +
          JSON.stringify(fetchIntegrationEnabled) +
          ');';

        const makeCOSSharedWorker = (scriptURL, options) => {
          const absURL = new URL(scriptURL, location.href).href;

          // SharedWorker connect-timing constraint:
          // Chrome dispatches the 'connect' event as soon as the worker global
          // scope is created — BEFORE a top-level 'await import()' resolves in
          // module workers.  That means the user's onconnect handler is not yet
          // registered when the only connect event fires, so it never runs.
          //
          // Fix: always use a classic wrapper blob (type: 'text/javascript').
          // importScripts() executes synchronously, so self.onconnect is set
          // before the connect event can fire.  We strip 'type' from the options
          // passed to super() so the browser treats the wrapper as classic;
          // the user's script still loads and behaves correctly for any script
          // that doesn't rely on static import/export declarations (which covers
          // all SharedWorker scripts in practice, since classic importScripts is
          // the dominant pattern).
          let loader;
          try {
            const xhr = new XMLHttpRequest();
            xhr.open('GET', absURL, /* async= */ false);
            xhr.send();
            // A synchronous request never reaches a service worker, so a
            // script only the page's service worker serves comes back as an
            // error page. Only a successful response is inlined; anything else
            // falls back to loading from inside the worker, where it does.
            if (xhr.status && (xhr.status < 200 || xhr.status >= 300)) {
              throw new Error(`HTTP ${xhr.status}`);
            }
            loader = `const __cosWorkerBaseURL = ${JSON.stringify(absURL)};
${xhr.responseText}`;
          } catch (_) {
            // Cross-origin or revoked-blob URL — fall back to importScripts().
          }
          if (!loader) {
            // The worker's relative URLs resolve against its script.
            loader = `const __cosWorkerBaseURL = ${JSON.stringify(absURL)};
try { importScripts(${JSON.stringify(absURL)}); } catch (e) { console.error(e); }`;
          }

          const blobURL = URL.createObjectURL(
            new Blob([SHARED_WORKER_POLYFILL + '\n' + loader], {
              type: 'text/javascript',
            })
          );
          // Pass options without 'type' — the wrapper blob is always classic.
          const { type: _t, ...superOptions } = options ?? {};
          const blobOptions = Object.keys(superOptions).length
            ? superOptions
            : undefined;

          // Detect worker-src CSP violations that block blob: URLs (e.g. sites with
          // "worker-src 'self'" which does not cover the blob: scheme).  The
          // securitypolicyviolation event fires synchronously during worker creation
          // in Chrome, so we can detect and fall back in the same call stack.
          //
          // NOTE: same as makeCOSWorker — these violations appear as harmless noise
          // in chrome://extensions/?errors= and cannot be suppressed from JS.
          let cspBlocked = false;
          const cspListener = (e) => {
            if (e.blockedURI === 'blob' || e.blockedURI.startsWith('blob:')) {
              cspBlocked = true;
            }
          };
          document.addEventListener(
            'securitypolicyviolation',
            cspListener,
            true
          );
          let worker;
          try {
            worker = new OriginalSharedWorker(blobURL, blobOptions);
          } catch (_) {
            cspBlocked = true;
          }
          document.removeEventListener(
            'securitypolicyviolation',
            cspListener,
            true
          );
          URL.revokeObjectURL(blobURL);

          if (cspBlocked) {
            // Fall back: let the site's original worker run without the COS polyfill.
            return new OriginalSharedWorker(scriptURL, options);
          }

          const workerHandles = new Map();

          // Start the port so the cos-worker-ready message (queued by the worker's
          // onconnect handler) is actually delivered to our listener below.
          worker.port.start();

          worker.port.addEventListener('message', (event) => {
            if (event.data?.source !== 'cos-worker-ready') return;
            event.stopImmediatePropagation();

            const { port1: mainPort, port2: workerPort } = new MessageChannel();
            mainPort.onmessage = async (e) => {
              const { id, action, data } = e.data;
              try {
                let result;
                if (action === 'requestFileHandle') {
                  const handles = await requestFileHandlesWithOptionalPrompt(
                    data.hashes,
                    data.create,
                    data.origins
                  );
                  const handleIds = handles.map(() => crypto.randomUUID());
                  handleIds.forEach((hid, i) =>
                    workerHandles.set(hid, {
                      handle: handles[i],
                      hash: data.hashes[i],
                    })
                  );
                  result = { handleIds };
                } else if (action === 'checkPermissionsPolicy') {
                  result = await talkToBridge('checkPermissionsPolicy', {});
                } else if (action === 'getFileData') {
                  const { handle } = workerHandles.get(data.handleId);
                  const file = await handle.getFile();
                  // Send the File (a Blob) directly; structured-clone in Chrome
                  // is ref-counted for Blob storage, avoiding a full byte copy.
                  mainPort.postMessage({
                    id,
                    data: {
                      data: file,
                      mimeType: file.type,
                      lastModified: file.lastModified,
                    },
                  });
                  return;
                } else if (action === 'storeFileData') {
                  const { hash } = workerHandles.get(data.handleId);
                  await storeViaBridge(
                    hash,
                    new Blob([data.arrayBuffer]),
                    data.mimeType
                  );
                  // The page's handle is now written through as well.
                  const state = cosMakeHandle.states?.get(
                    workerHandles.get(data.handleId).handle
                  );
                  if (state) state.mayRead = true;
                  result = {};
                } else if (action === 'resolveDeclarativeResource') {
                  // Fetch integration, called from the worker's patched
                  // self.fetch. `origin` is filled in here rather than taken
                  // from the worker: inside a COS wrapper blob the worker's
                  // own location.origin is the blob: URL's.
                  const resolvedData = await talkToBridge(
                    'resolveDeclarativeResource',
                    { ...data, origin: location.origin }
                  );
                  mainPort.postMessage(
                    { id, data: resolvedData },
                    (resolvedData?.dataChunks || []).filter(
                      (c) => c instanceof ArrayBuffer
                    )
                  );
                  return;
                }
                mainPort.postMessage({ id, data: result });
              } catch (err) {
                mainPort.postMessage({
                  id,
                  error: { message: err.message, name: err.name },
                });
              }
            };
            worker.port.postMessage({ source: 'cos-setup' }, [workerPort]);
          });

          return worker;
        };

        window.SharedWorker = function SharedWorker(scriptURL, options) {
          return makeCOSSharedWorker(scriptURL, options);
        };
        window.SharedWorker.prototype = OriginalSharedWorker.prototype;
      }

      if (typeof Worker !== 'undefined') {
        const OriginalWorker = Worker;
        const WORKER_POLYFILL =
          cosValidateRequest.toString() +
          '\n' +
          cosParseFetchOption.toString() +
          '\n' +
          cosPatchRequest.toString() +
          '\n' +
          cosInstallInterface.toString() +
          '\n' +
          cosMakeWritable.toString() +
          '\n' +
          cosMakeHandle.toString() +
          '\n' +
          '(' +
          universalWorkerPolyfill.toString() +
          ')(' +
          JSON.stringify(fetchIntegrationEnabled) +
          ');';

        const makeCOSWorker = (scriptURL, options) => {
          const absURL = new URL(scriptURL, location.href).href;
          const isModule = options?.type === 'module';
          // Wrapping runs the script from a blob: URL, which carries this
          // page's origin. A data: URL worker would otherwise have an opaque
          // origin, so wrapping silently promotes it to a real one and would
          // hand it this page's whole COS view -- strictly more than the
          // native API grants. Record the original so the polyfill can refuse.
          const isOpaqueOrigin = /^data:/i.test(absURL);

          // Strategy for loading the user's worker script without races:
          //
          // For blob: URLs and classic (non-module) workers we synchronously
          // fetch the source and inline it so user code runs before the event
          // loop dispatches any queued messages — fixing both:
          //   1. Revocation race: blob: URLs revoked right after new Worker().
          //   2. Message-before-onmessage race: async import() lets queued
          //      tasks fire before onmessage is set, silently dropping them.
          //
          // For module workers loading from http(s): URLs we must NOT inline:
          // the module's own import specifiers (e.g. '/node_modules/…') would
          // be resolved against the wrapper blob URL instead of the original
          // script URL, breaking absolute-path and relative imports.  Instead
          // we use import() and buffer any messages that arrive before the
          // async import resolves, then replay them once onmessage is set.
          let loader;
          if (absURL.startsWith('blob:') || !isModule) {
            try {
              const xhr = new XMLHttpRequest();
              xhr.open('GET', absURL, /* async= */ false);
              xhr.send();
              // A synchronous request never reaches a service worker, so a
              // script only the page's service worker serves comes back as an
              // error page. Only a successful response is inlined; anything else
              // falls back to loading from inside the worker, where it does.
              if (xhr.status && (xhr.status < 200 || xhr.status >= 300)) {
                throw new Error(`HTTP ${xhr.status}`);
              }
              loader = `const __cosWorkerBaseURL = ${JSON.stringify(absURL)};
const __cosOpaqueOrigin = ${JSON.stringify(isOpaqueOrigin)};
${xhr.responseText}`;
            } catch (_) {
              // fall through to importScripts / import()
            }
          }
          if (!loader) {
            loader = isModule
              ? `const __cosBuffer = [];
let __cosBuffering = true;
self.addEventListener('message', function __cosBufferFn(e) {
  if (!__cosBuffering) { self.removeEventListener('message', __cosBufferFn); return; }
  if (e.data && e.data.source === 'cos-setup') return;
  e.stopImmediatePropagation();
  __cosBuffer.push({ data: e.data, ports: [...(e.ports || [])] });
});
(async () => {
  try {
    await import(${JSON.stringify(absURL)});
    __cosBuffering = false;
    for (const m of __cosBuffer.splice(0)) {
      self.dispatchEvent(new MessageEvent('message', { data: m.data, ports: m.ports }));
    }
  } catch(e) { console.error(e); }
})();`
              : `try { importScripts(${JSON.stringify(absURL)}); } catch(e) { console.error(e); }`;
            // The worker's relative URLs resolve against its script.
            loader = `const __cosWorkerBaseURL = ${JSON.stringify(absURL)};
const __cosOpaqueOrigin = ${JSON.stringify(isOpaqueOrigin)};
${loader}`;
          }
          const blobURL = URL.createObjectURL(
            new Blob([WORKER_POLYFILL + '\n' + loader], {
              type: 'text/javascript',
            })
          );

          // Detect worker-src CSP violations that block blob: URLs (e.g. sites with
          // "worker-src 'self'" which does not cover the blob: scheme).  The
          // securitypolicyviolation event fires synchronously during worker creation
          // in Chrome, so we can detect and fall back in the same call stack.
          //
          // NOTE: Chrome logs CSP violations at the engine level before dispatching
          // the securitypolicyviolation event, so these violations will appear in
          // chrome://extensions/?errors= as harmless noise even though the fallback
          // below handles them correctly.  There is no way to suppress that log
          // entry from JavaScript: the blob: URL is scoped to the page origin (MAIN
          // world), and HTTP-header-based CSP cannot be read from a content script
          // to pre-check allowance.
          let cspBlocked = false;
          const cspListener = (e) => {
            if (e.blockedURI === 'blob' || e.blockedURI.startsWith('blob:')) {
              cspBlocked = true;
            }
          };
          document.addEventListener(
            'securitypolicyviolation',
            cspListener,
            true
          );
          let worker;
          try {
            worker = new OriginalWorker(blobURL, options);
          } catch (_) {
            cspBlocked = true;
          }
          document.removeEventListener(
            'securitypolicyviolation',
            cspListener,
            true
          );
          URL.revokeObjectURL(blobURL);

          if (cspBlocked) {
            // Fall back: let the site's original worker run without the COS polyfill.
            if (worker)
              try {
                worker.terminate();
              } catch (_) {}
            return new OriginalWorker(scriptURL, options);
          }

          const workerHandles = new Map();

          // Wait for the worker to signal it's ready before sending the port.
          // Registered here so it fires before any user handler, letting
          // stopImmediatePropagation() keep the message invisible.
          OriginalWorker.prototype.addEventListener.call(
            worker,
            'message',
            (event) => {
              if (event.data?.source !== 'cos-worker-ready') return;
              event.stopImmediatePropagation();

              const { port1: mainPort, port2: workerPort } =
                new MessageChannel();
              mainPort.onmessage = async (e) => {
                // setting onmessage implicitly calls start()
                const { id, action, data } = e.data;
                try {
                  let result;
                  if (action === 'requestFileHandle') {
                    // Run the full permission flow (including any dialog) on the
                    // main thread, then give the worker opaque handle IDs to use.
                    const handles = await requestFileHandlesWithOptionalPrompt(
                      data.hashes,
                      data.create,
                      data.origins
                    );
                    const handleIds = handles.map(() => crypto.randomUUID());
                    handleIds.forEach((hid, i) =>
                      workerHandles.set(hid, {
                        handle: handles[i],
                        hash: data.hashes[i],
                      })
                    );
                    result = { handleIds };
                  } else if (action === 'checkPermissionsPolicy') {
                    result = await talkToBridge('checkPermissionsPolicy', {});
                  } else if (action === 'getFileData') {
                    const { handle } = workerHandles.get(data.handleId);
                    const file = await handle.getFile();
                    // Send the File (a Blob) directly; structured-clone in Chrome
                    // is ref-counted for Blob storage, avoiding a full byte copy.
                    mainPort.postMessage({
                      id,
                      data: {
                        data: file,
                        mimeType: file.type,
                        lastModified: file.lastModified,
                      },
                    });
                    return;
                  } else if (action === 'storeFileData') {
                    // The worker already verified the hash; forward raw bytes to
                    // the bridge, skipping the redundant check in the handle wrapper.
                    const { hash } = workerHandles.get(data.handleId);
                    await storeViaBridge(
                      hash,
                      new Blob([data.arrayBuffer]),
                      data.mimeType
                    );
                    // The page's handle is now written through as well.
                    const state = cosMakeHandle.states?.get(
                      workerHandles.get(data.handleId).handle
                    );
                    if (state) state.mayRead = true;
                    result = {};
                  } else if (action === 'resolveDeclarativeResource') {
                    // Fetch integration, called from the worker's patched
                    // self.fetch. `origin` is filled in here rather than taken
                    // from the worker: inside a COS wrapper blob the worker's
                    // own location.origin is the blob: URL's.
                    const resolvedData = await talkToBridge(
                      'resolveDeclarativeResource',
                      { ...data, origin: location.origin }
                    );
                    mainPort.postMessage(
                      { id, data: resolvedData },
                      (resolvedData?.dataChunks || []).filter(
                        (c) => c instanceof ArrayBuffer
                      )
                    );
                    return;
                  }
                  mainPort.postMessage({ id, data: result });
                } catch (e) {
                  mainPort.postMessage({
                    id,
                    error: { message: e.message, name: e.name },
                  });
                }
              };
              // Send the port only after onmessage is set, so no reply can arrive
              // on a null handler and be silently dropped.
              OriginalWorker.prototype.postMessage.call(
                worker,
                { source: 'cos-setup' },
                [workerPort]
              );
            }
          );
          return worker;
        };

        window.Worker = function Worker(scriptURL, options) {
          return makeCOSWorker(scriptURL, options);
        };
        window.Worker.prototype = OriginalWorker.prototype;
      }
    }) // end getWorkerPatchSetting/getFetchPatchSetting .then()
    .catch(() => {});

  // CSS cross-origin-storage() polyfill.
  // Intercepts <style> and <link rel="stylesheet" data-cos> elements that use
  // the proposed url("…" integrity("sha256-…") cross-origin-storage(…)) syntax,
  // rewrites them via the COS cache, and re-injects the resolved CSS.

  // Replaces __COS_FONT_N__ placeholders in rewritten CSS with page-origin
  // blob URLs.  URL.createObjectURL() must run in the MAIN world so the
  // resulting blob: URL carries the page's origin and is accessible to the
  // browser's font-loading pipeline.
  function applyFontBlobs(cssText, fonts) {
    let resolved = cssText;
    for (const { placeholder, dataChunks, mimeType } of fonts || []) {
      // Rebuild the Blob here in the MAIN world from the transferred bytes
      // rather than using a cross-world-cloned Blob directly — see the note
      // in storeFileData's close() handler for why.
      const blob = new Blob(dataChunks, { type: mimeType });
      const blobUrl = URL.createObjectURL(blob);
      resolved = resolved.replace(`"${placeholder}"`, `"${blobUrl}"`);
    }
    return resolved;
  }

  function processStyleForCOS(styleEl) {
    if (styleEl._cosProcessed) return;
    const text = styleEl.textContent;
    if (!text.includes('cross-origin-storage')) return;
    styleEl._cosProcessed = true;
    talkToBridge('rewriteStylesheet', {
      cssText: text,
      origin: location.origin,
    }).then(({ cssText, fonts }) => {
      if (cssText) styleEl.textContent = applyFontBlobs(cssText, fonts);
    });
  }

  // Fonts inside a data-cos stylesheet may be fetched twice: once by the browser
  // before the href is removed, and once by the background script to populate the
  // COS cache on first encounter.  Blocking those browser requests via
  // declarativeNetRequest to avoid the double-fetch would also block the background
  // script's own cache-seeding fetches, so no request blocking is applied.
  function processLinkForCOS(linkEl) {
    if (linkEl._cosProcessed) return;
    if (linkEl.rel !== 'stylesheet' || !linkEl.hasAttribute('data-cos')) return;
    linkEl._cosProcessed = true;
    const href = linkEl.href;
    linkEl.removeAttribute('href');
    talkToBridge('rewriteStylesheet', { url: href, origin: location.origin })
      .then(({ cssText, fonts }) => {
        if (!cssText) {
          linkEl.href = href;
          return;
        }
        const style = document.createElement('style');
        style.textContent = applyFontBlobs(cssText, fonts);
        linkEl.parentNode?.insertBefore(style, linkEl.nextSibling);
      })
      .catch(() => {
        linkEl.href = href;
      });
  }

  const cosStyleObserver = new MutationObserver((mutations) => {
    for (const mut of mutations) {
      for (const node of mut.addedNodes) {
        if (node.nodeType !== Node.ELEMENT_NODE) continue;
        if (node.tagName === 'STYLE') processStyleForCOS(node);
        else if (node.tagName === 'LINK') processLinkForCOS(node);
        if (node.querySelectorAll) {
          node.querySelectorAll('style').forEach(processStyleForCOS);
          node
            .querySelectorAll('link[rel="stylesheet"][data-cos]')
            .forEach(processLinkForCOS);
        }
      }
    }
  });
  cosStyleObserver.observe(document.documentElement, {
    childList: true,
    subtree: true,
  });

  // Declarative HTML integration: <link integrity crossoriginstorage> and
  // <script integrity crossoriginstorage>. Intercepts elements carrying both
  // an `integrity` and a `crossoriginstorage` attribute and resolves them via
  // the COS cache.
  // See https://github.com/WICG/cross-origin-storage/blob/main/README.md#declarative-html-integration
  //
  // A <link rel="stylesheet"> is served from COS: its `href` is swapped for a
  // blob: URL holding the cached bytes. The browser has usually started
  // fetching the original `href` by the time this MutationObserver callback
  // runs, so that fetch still happens, but reassigning `href` reliably
  // changes which stylesheet applies.
  //
  // A <script> is never modified, only resolved in the background, which
  // seeds COS on a miss and counts the hit or miss. Rewriting its `src`
  // can't serve it from COS and breaks pages in two ways, both verified
  // empirically in Chrome:
  //   - A dynamically inserted script has already started loading by the
  //     time this callback runs, so the network copy is what executes, and
  //     it then sees the rewritten `src` as `document.currentScript.src`.
  //     Loaders that read their own URL break: Prebid.js finds its manifest
  //     callback in a `?callback=` query parameter and never loads.
  //   - A parser-inserted script is reached before the parser prepares it,
  //     so removing `src` makes the parser skip it as empty, and the blob:
  //     URL assigned later runs it as a dynamic script whenever COS
  //     answers. Document order is lost: dependent scripts run before
  //     their dependencies, inline scripts run first, and `defer` scripts
  //     run after the load event.
  // Serving a script from COS would need the parser to wait for COS, which
  // a content script can't make it do.

  // Picks the first `integrity` token using an algorithm COS/SRI both
  // support. `integrity` may list several space-separated hashes; the
  // conversion to a COS hex-hash object happens bridge-side (see
  // background.js's sriToHashObj) so only one realm needs that logic.
  function firstSupportedIntegrityToken(integrity) {
    for (const token of integrity.trim().split(/\s+/)) {
      if (/^sha(256|384|512)-/.test(token)) return token;
    }
    return null;
  }

  // Mirrors the JS API's origins shape: '*' stays '*', a space-separated
  // list becomes an array, and a valueless/empty attribute (same-site-only)
  // becomes undefined -- matching omitting `origins` in getFileHandle().
  function parseCrossOriginStorageAttr(value) {
    const trimmed = (value || '').trim();
    if (trimmed === '') return undefined;
    if (trimmed === '*') return '*';
    return trimmed.split(/\s+/);
  }

  function processDeclarativeResource(el, urlAttr) {
    if (el._cosDeclarativeProcessed) return;
    if (!el.hasAttribute('crossoriginstorage') || !el.hasAttribute('integrity'))
      return;
    const sriToken = firstSupportedIntegrityToken(el.getAttribute('integrity'));
    if (!sriToken) return; // No COS-supported hash algorithm -- let the browser handle it natively.
    el._cosDeclarativeProcessed = true;
    const origins = parseCrossOriginStorageAttr(
      el.getAttribute('crossoriginstorage')
    );
    const url = el[urlAttr]; // Resolved absolute URL, read before removing the attribute.
    if (!url) return;

    if (el.tagName === 'SCRIPT') {
      // See the comment above: scripts are resolved for COS bookkeeping
      // only, and the browser loads and runs them unchanged.
      talkToBridge('resolveDeclarativeResource', {
        url,
        integrity: sriToken,
        origins,
        origin: location.origin,
        seedOnly: true,
      }).catch(() => {});
      return;
    }

    el.removeAttribute(urlAttr);

    const restoreNative = () => {
      el[urlAttr] = url;
    };

    talkToBridge('resolveDeclarativeResource', {
      url,
      integrity: sriToken,
      origins,
      origin: location.origin,
    })
      .then(({ dataChunks, mimeType }) => {
        if (!dataChunks) {
          restoreNative();
          return;
        }
        const blob = new Blob(dataChunks, { type: mimeType });
        const blobUrl = URL.createObjectURL(blob);

        // Detect worker-src-style CSP violations blocking the blob: URL
        // (e.g. a strict script-src/style-src without the blob: scheme) --
        // same synchronous-detection approach as the Worker/SharedWorker
        // blob CSP guards above.
        let cspBlocked = false;
        const cspListener = (e) => {
          if (e.blockedURI === 'blob' || e.blockedURI.startsWith('blob:'))
            cspBlocked = true;
        };
        document.addEventListener('securitypolicyviolation', cspListener, true);
        el[urlAttr] = blobUrl;
        document.removeEventListener('securitypolicyviolation', cspListener, true);

        if (cspBlocked) {
          URL.revokeObjectURL(blobUrl);
          restoreNative();
          return;
        }
        const cleanup = () => URL.revokeObjectURL(blobUrl);
        el.addEventListener('load', cleanup, { once: true });
        el.addEventListener('error', cleanup, { once: true });
      })
      .catch(restoreNative);
  }

  function scanForDeclarativeResources(root) {
    if (root.tagName === 'LINK' && root.rel === 'stylesheet') {
      processDeclarativeResource(root, 'href');
    } else if (root.tagName === 'SCRIPT') {
      processDeclarativeResource(root, 'src');
    }
    if (root.querySelectorAll) {
      root
        .querySelectorAll('link[rel="stylesheet"][integrity][crossoriginstorage]')
        .forEach((el) => processDeclarativeResource(el, 'href'));
      root
        .querySelectorAll('script[integrity][crossoriginstorage]')
        .forEach((el) => processDeclarativeResource(el, 'src'));
    }
  }

  const cosDeclarativeObserver = new MutationObserver((mutations) => {
    for (const mut of mutations) {
      for (const node of mut.addedNodes) {
        if (node.nodeType !== Node.ELEMENT_NODE) continue;
        scanForDeclarativeResources(node);
      }
    }
  });
  cosDeclarativeObserver.observe(document.documentElement, {
    childList: true,
    subtree: true,
  });

  // JavaScript import attribute integration: import attributes
  // (`import … from "url" with { crossOriginStorage }` and
  // `import(url, { with: { crossOriginStorage } })`).
  // See https://github.com/WICG/cross-origin-storage#javascript-import-attribute-integration
  //
  // Unlike the CSS/HTML integrations above, this one cannot be implemented
  // as request-time interception at all: there's no DOM node to react to,
  // and `import` isn't a monkey-patchable property the way fetch/Worker/
  // XMLHttpRequest are (`const f = import;` is a SyntaxError -- dynamic
  // import is a syntactic form, not a callable reference). Worse, even a
  // syntactically valid `with { crossOriginStorage }` clause can't be
  // rescued once the browser starts on it -- verified empirically against
  // Chrome, and consistent with MDN's documented exceptions for import
  // attributes. A *static* `import … with { crossOriginStorage }` throws a
  // SyntaxError for an unrecognized key (or a non-string value, e.g. an
  // array) -- an early error, thrown while parsing the module and before
  // any of its code runs, indistinguishable in effect from any other syntax
  // error in the file. A *dynamic*
  // `import(url, { with: { crossOriginStorage } })` instead throws a
  // runtime TypeError for the same problems, since its `with` option is an
  // ordinary object value rather than special grammar -- catchable, but
  // with no standardized way to tell "host doesn't support this key" apart
  // from any other TypeError (the message text, e.g. "Invalid attribute
  // key", is not a stable API). Either way, nothing reaches the network
  // first (a bad key never reaches the network, so not even a Service
  // Worker fetch handler gets a chance to intervene). (An earlier draft of
  // the explainer also specified an array-valued
  // `crossOriginStorage: []`/`[...]`, which hit exactly this split: a
  // SyntaxError for the static form, a TypeError for the dynamic one; the
  // explainer now uses a space-separated string instead, matching the HTML
  // integration's `crossoriginstorage` attribute.) So a
  // `with { crossOriginStorage }` import can never appear inside a real
  // `type="module"` script without taking down that script's entire parse.
  //
  // This instead follows the approach pioneered by es-module-shims
  // (https://github.com/guybedford/es-module-shims): authors opt in with a
  // non-standard `type="module-cos"` script type, which real browsers never
  // try to parse or execute (so there's no race to lose, unlike the
  // `<script>`/`<link>` case above). This polyfill fetches that script's
  // source as plain text, rewrites every import specifier it can find to an
  // absolute URL, resolves any `crossOriginStorage`-bearing import through
  // the same 'resolveDeclarativeResource' bridge action the HTML integration
  // uses (swapping in a blob: URL and stripping the now-meaningless
  // `integrity`/`crossOriginStorage` keys -- COS has already verified the
  // bytes, and the browser doesn't recognize those keys regardless), and
  // finally executes the fully-rewritten, 100%-standard source as a real
  // `type="module"` script. Dynamic `import(literal, { with: {...} })`
  // calls inside that source are rewritten the same way -- this only works
  // for a literal string specifier, not a computed one, which is a known,
  // documented limitation (import specifiers are scanned as text, not
  // evaluated).
  //
  // For code that can't adopt `type="module-cos"` (or needs a
  // runtime-computed specifier),
  // `navigator.crossOriginStorage.__non_standard__import()` below exposes
  // the same resolution logic as a callable, non-standard
  // stand-in for dynamic `import()`.

  function findMatchingBrace(text, openIndex) {
    let depth = 0;
    for (let i = openIndex; i < text.length; i++) {
      if (text[i] === '{') depth++;
      else if (text[i] === '}') {
        depth--;
        if (depth === 0) return i;
      }
    }
    return -1;
  }

  // Import attribute values are always string literals (a space-separated
  // origin list, '*', or '') per the proposal, so evaluating the extracted
  // object literal text is simpler and more robust than hand-rolling a
  // parser for it -- this only ever runs on text the page's own <script
  // type="module-cos"> already contained.
  function evalLiteral(text) {
    try {
      return Function('"use strict"; return (' + text + ');')();
    } catch (_) {
      return null;
    }
  }

  // Matches static `import <clause>? from "specifier" with {...}?` (and the
  // side-effect-only `import "specifier" with {...}?` form). Import
  // attribute values are always flat string literals, so the with-clause's
  // own object literal never nests braces -- a non-greedy,
  // non-nested match is sufficient there, unlike the specifier scanner
  // above this comment wouldn't need to worry about. Requires the `d` flag
  // (capture-group indices) to locate each piece precisely enough to splice
  // without reconstructing the whole statement.
  const STATIC_IMPORT_RE =
    /import\s+(?:([\s\S]*?)\s+from\s+)?(["'])((?:(?!\2)[^\\\r\n]|\\.)*)\2(\s+with\s*\{[^{}]*\})?/dg;
  // Matches dynamic `import("specifier", { with: {...} })?`.
  const DYNAMIC_IMPORT_RE =
    /import\s*\(\s*(["'])((?:(?!\1)[^\\\r\n]|\\.)*)\1(\s*,\s*\{\s*with\s*:\s*\{[^{}]*\}\s*\})?\s*\)/dg;

  function attrsObjectTextFromWrapper(kind, wrapperText) {
    if (!wrapperText) return null;
    const m =
      kind === 'static'
        ? /\{[^{}]*\}/.exec(wrapperText)
        : /with\s*:\s*(\{[^{}]*\})/.exec(wrapperText);
    return m ? m[kind === 'static' ? 0 : 1] : null;
  }

  // Scans `source` for every import reference (static declarations and
  // dynamic calls), returning enough position info to splice each one
  // in-place without disturbing the rest of the source. Doesn't handle
  // `export … from "specifier"` re-exports -- a documented scope limit,
  // same as the CSS integration above only handling one specific pattern
  // rather than parsing full CSS.
  function scanModuleReferences(source) {
    const refs = [];
    let m;
    STATIC_IMPORT_RE.lastIndex = 0;
    while ((m = STATIC_IMPORT_RE.exec(source))) {
      const wrapperRange = m.indices[4];
      refs.push({
        kind: 'static',
        specifier: m[3],
        specStart: m.indices[3][0],
        specEnd: m.indices[3][1],
        wrapperStart: wrapperRange ? wrapperRange[0] : -1,
        wrapperEnd: wrapperRange ? wrapperRange[1] : -1,
        attrsText: attrsObjectTextFromWrapper('static', m[4]),
      });
    }
    DYNAMIC_IMPORT_RE.lastIndex = 0;
    while ((m = DYNAMIC_IMPORT_RE.exec(source))) {
      const wrapperRange = m.indices[3];
      refs.push({
        kind: 'dynamic',
        specifier: m[2],
        specStart: m.indices[2][0],
        specEnd: m.indices[2][1],
        wrapperStart: wrapperRange ? wrapperRange[0] : -1,
        wrapperEnd: wrapperRange ? wrapperRange[1] : -1,
        attrsText: attrsObjectTextFromWrapper('dynamic', m[3]),
      });
    }
    refs.sort((a, b) => a.specStart - b.specStart);
    return refs;
  }

  // Sentinel distinguishing "not a valid origins value" from every legal
  // parsed result (including `undefined`, which is itself a legal result).
  const INVALID_JS_ORIGINS = Symbol('invalid-js-origins');

  // Same space-separated-string grammar as the HTML integration's
  // `crossoriginstorage` attribute (per the proposal, an empty string --
  // not an omitted key -- means same-site-only for the JS integration,
  // since import attribute values can't themselves be omitted once the key
  // is present). Unlike `getAttribute()`, which always returns a string or
  // null, `value` here comes from evaluating page-authored JS, so it could
  // be any type; anything but a string is rejected.
  function parseJSImportOrigins(value) {
    if (typeof value !== 'string') return INVALID_JS_ORIGINS;
    return parseCrossOriginStorageAttr(value);
  }

  // Resolves one scanned reference against `baseURL`, returning either
  // `null` (nothing to rewrite -- leave the original text as-is, which for
  // a crossOriginStorage-bearing import means the browser's own native
  // "Invalid attribute key" rejection still applies, same as if this
  // polyfill didn't exist) or a splice instruction for rewriteModuleSource.
  async function resolveModuleRef(ref, baseURL) {
    const attrs = ref.attrsText ? evalLiteral(ref.attrsText) : null;
    const hasCOS = !!(
      attrs &&
      Object.prototype.hasOwnProperty.call(attrs, 'crossOriginStorage') &&
      attrs.integrity
    );

    let absoluteSpecifier;
    const isRelative =
      /^\.{1,2}\//.test(ref.specifier) || ref.specifier.startsWith('/');
    const isAbsolute = /^[a-z][a-z0-9+.-]*:/i.test(ref.specifier);
    if (isAbsolute) {
      absoluteSpecifier = ref.specifier;
    } else if (isRelative || hasCOS) {
      try {
        absoluteSpecifier = new URL(ref.specifier, baseURL).href;
      } catch (_) {
        return null;
      }
    } else {
      // Bare specifier (e.g. "lodash") with no crossOriginStorage attribute:
      // needs an import map to resolve, which is outside this polyfill's
      // scope -- leave it untouched for the browser to handle as it
      // normally would.
      return null;
    }

    if (!hasCOS) {
      if (absoluteSpecifier === ref.specifier) return null; // nothing changed
      return {
        ref,
        // ref.specStart/specEnd span only the text BETWEEN the original
        // quote characters (which are left untouched in the source), so
        // this must be the raw URL text, not a re-quoted JSON string --
        // otherwise splicing it in doubles the quotes.
        newSpecifierText: absoluteSpecifier,
        wrapperReplacement: null, // leave any existing with-clause untouched
      };
    }

    const sriToken = firstSupportedIntegrityToken(attrs.integrity);
    if (!sriToken) return null;
    const origins = parseJSImportOrigins(attrs.crossOriginStorage);
    if (origins === INVALID_JS_ORIGINS) return null;

    let result;
    try {
      result = await talkToBridge('resolveDeclarativeResource', {
        url: absoluteSpecifier,
        integrity: sriToken,
        origins,
        origin: location.origin,
      });
    } catch (_) {
      return null;
    }
    if (!result || !result.dataChunks) return null;

    const blobMimeType =
      attrs.type === 'json'
        ? 'application/json'
        : attrs.type === 'css'
          ? 'text/css'
          : result.mimeType || 'text/javascript';
    const blob = new Blob(result.dataChunks, { type: blobMimeType });
    const blobUrl = URL.createObjectURL(blob);

    const wrapperReplacement = attrs.type
      ? ref.kind === 'static'
        ? ` with { type: ${JSON.stringify(attrs.type)} }`
        : `, { with: { type: ${JSON.stringify(attrs.type)} } }`
      : '';

    return { ref, newSpecifierText: blobUrl, wrapperReplacement };
  }

  // Resolves and splices every import reference in `source`, in
  // right-to-left order so earlier splices don't invalidate the recorded
  // offsets of ones still to be applied.
  async function rewriteModuleSource(source, baseURL) {
    const refs = scanModuleReferences(source);
    const settled = await Promise.all(
      refs.map((ref) => resolveModuleRef(ref, baseURL))
    );
    const rewrites = settled
      .filter(Boolean)
      .sort((a, b) => b.ref.specStart - a.ref.specStart);
    let out = source;
    for (const { ref, newSpecifierText, wrapperReplacement } of rewrites) {
      if (ref.wrapperStart !== -1 && wrapperReplacement !== null) {
        out =
          out.slice(0, ref.wrapperStart) +
          wrapperReplacement +
          out.slice(ref.wrapperEnd);
      }
      out = out.slice(0, ref.specStart) + newSpecifierText + out.slice(ref.specEnd);
    }
    return out;
  }

  async function processModuleCosScript(el) {
    if (el._cosModuleProcessed) return;
    el._cosModuleProcessed = true;
    const src = el.getAttribute('src');
    const baseURL = src ? new URL(src, location.href).href : location.href;
    let source;
    if (src) {
      try {
        source = await fetch(src).then((r) => r.text());
      } catch (_) {
        return; // Leave inert -- same no-op outcome an unrecognized type would already have.
      }
    } else {
      source = el.textContent;
    }
    let rewritten;
    try {
      rewritten = await rewriteModuleSource(source, baseURL);
    } catch (_) {
      return;
    }
    const blobUrl = URL.createObjectURL(
      new Blob([rewritten], { type: 'text/javascript' })
    );
    const script = document.createElement('script');
    script.type = 'module';
    if (el.id) script.id = el.id;
    script.addEventListener('load', () => URL.revokeObjectURL(blobUrl), {
      once: true,
    });
    script.addEventListener('error', () => URL.revokeObjectURL(blobUrl), {
      once: true,
    });
    script.src = blobUrl;
    el.replaceWith(script);
  }

  function scanForModuleCosScripts(root) {
    if (root.tagName === 'SCRIPT' && root.getAttribute('type') === 'module-cos') {
      processModuleCosScript(root);
    }
    if (root.querySelectorAll) {
      root
        .querySelectorAll('script[type="module-cos"]')
        .forEach(processModuleCosScript);
    }
  }

  const cosModuleObserver = new MutationObserver((mutations) => {
    for (const mut of mutations) {
      for (const node of mut.addedNodes) {
        if (node.nodeType !== Node.ELEMENT_NODE) continue;
        scanForModuleCosScripts(node);
      }
    }
  });
  cosModuleObserver.observe(document.documentElement, {
    childList: true,
    subtree: true,
  });

  // Fetch integration: a `crossOriginStorage` member on RequestInit, used
  // alongside the existing `integrity` member.
  // See https://github.com/WICG/cross-origin-storage#fetch-integration
  //
  // This is the one integration that patches cleanly: `fetch` is an ordinary
  // property of the global, so unlike `import` (not a callable reference at
  // all) or `<script src>` (whose "already started" flag fires before any
  // MutationObserver callback can run), the polyfill gets to decide the
  // outcome of every call rather than racing the browser's own loader.
  //
  // Presence of the member -- not its truthiness -- is the opt-in, and its
  // value is the scope. Omitting it entirely preserves today's behavior:
  // the response is fetched and SRI-verified, and COS is never consulted or
  // written.
  //
  // Gated behind a user opt-in setting (off by default), like the
  // Worker/SharedWorker patch above: `fetch` is a global that bot-detection
  // systems inspect, so when the option is off this leaves it completely
  // untouched rather than installing a pass-through wrapper. The cost of
  // resolving the setting first is the same race the Worker patch already
  // accepts -- a page that calls fetch() with a `crossOriginStorage` option
  // before the setting arrives gets a plain, SRI-verified network fetch,
  // which is exactly the no-COS fallback the integration is designed around.
  fetchIntegrationSetting.then((fetchIntegrationEnabled) => {
    if (!fetchIntegrationEnabled) return;

    const _nativeFetch = window.fetch;

    // A COS entry stores bytes only, so a Response synthesized from a hit has
    // no status, headers, or MIME type of its own -- an open question in the
    // explainer, which lists three candidate answers. This takes the third:
    // the extension already records a user-agent-computed MIME type per hash
    // (resourceManager.recordMimeType in background.js) and
    // resolveDeclarativeResource returns it, so serving that as Content-Type
    // costs nothing and makes WebAssembly.instantiateStreaming() -- which
    // rejects anything that isn't application/wasm, and is the motivating
    // example for this integration -- work on a COS hit.
    //
    // Two fidelity gaps remain that the Response constructor simply doesn't
    // expose: `url` is always '' (there's no way to set it), and `type` is
    // 'default' rather than the 'basic'/'cors' a real network fetch would
    // report. Both are inherent to synthesizing a Response from script.
    function responseFromCOS(dataChunks, mimeType) {
      const type = mimeType || 'application/octet-stream';
      const blob = new Blob(dataChunks, { type });
      return new Response(blob, {
        status: 200,
        statusText: '',
        headers: {
          'Content-Type': type,
          'Content-Length': String(blob.size),
        },
      });
    }

    const requestOptions = cosPatchRequest();
    window.fetch = function fetch(input, init) {
      // Read like any RequestInit member: present unless undefined, whether
      // it's an own property, inherited, or a getter. '' is a legal,
      // meaningful value (same-site-only), so this is no truthiness check.
      const isRequest = typeof Request !== 'undefined' && input instanceof Request;
      const declared =
        init != null && init.crossOriginStorage !== undefined
          ? init.crossOriginStorage
          : isRequest
            ? requestOptions.get(input)
            : undefined;
      if (declared === undefined) {
        return _nativeFetch.call(this, input, init);
      }
      init = init ?? {};

      const integrity = init.integrity ?? (isRequest ? input.integrity : '');
      const sriToken = integrity ? firstSupportedIntegrityToken(integrity) : null;

      // The COS lookup is keyed by the integrity hash, so without a
      // COS-supported one there is nothing to look up. Fall through and let
      // the browser fetch and verify as it normally would.
      if (!sriToken) return _nativeFetch.call(this, input, init);

      // The store-on-miss step runs bridge-side (background.js does the
      // network fetch), which means it can't carry this call's request
      // options -- method, headers, credentials, mode, body. Restrict the COS
      // path to plain retrievals and leave everything else entirely native,
      // rather than silently dropping options the caller set.
      const method = (init.method ?? (isRequest ? input.method : 'GET')).toUpperCase();
      const credentials = init.credentials ?? (isRequest ? input.credentials : undefined);
      const hasBody =
        init.body != null || (isRequest && input.bodyUsed === false && input.body != null);
      if (method !== 'GET' || hasBody || credentials === 'include') {
        return _nativeFetch.call(this, input, init);
      }

      // Throws synchronously in the spec (an IDL conversion failure), but
      // fetch() returns a promise, so surface it as a rejection instead.
      let origins;
      let contentType;
      try {
        ({ origins, contentType } = cosParseFetchOption(declared));
      } catch (err) {
        return Promise.reject(err);
      }

      let url;
      try {
        url = isRequest ? input.url : new URL(input, location.href).href;
      } catch (_) {
        return _nativeFetch.call(this, input, init);
      }

      const signal = init.signal ?? (isRequest ? input.signal : undefined);
      if (signal?.aborted) {
        return Promise.reject(
          signal.reason ?? new DOMException('The operation was aborted.', 'AbortError')
        );
      }

      const resolved = talkToBridge('resolveDeclarativeResource', {
        url,
        // Every digest, so the entry is keyed by the one the bytes match.
        integrity: String(integrity),
        origins,
        origin: location.origin,
        via: 'fetch',
      }).then(
        ({ dataChunks, mimeType }) =>
          dataChunks
            ? responseFromCOS(dataChunks, contentType || mimeType)
            : // A miss the bridge couldn't repair (network failure, or a hash
              // mismatch it refused to store) falls back to a real fetch, so
              // the browser's own integrity check produces the failure --
              // same as the HTML integration's restoreNative().
              _nativeFetch.call(this, input, init),
        () => _nativeFetch.call(this, input, init)
      );

      if (!signal) return resolved;
      // The bridge round-trip isn't itself abortable, so racing is the best
      // available approximation: an abort rejects this call promptly, even
      // though the background script's own fetch runs to completion.
      return Promise.race([
        resolved,
        new Promise((_, reject) => {
          signal.addEventListener(
            'abort',
            () =>
              reject(
                signal.reason ??
                  new DOMException('The operation was aborted.', 'AbortError')
              ),
            { once: true }
          );
        }),
      ]);
    };
  });

  // Not part of the COS explainer's public surface — a non-standard,
  // callable stand-in for dynamic `import(specifier, { with: {
  // crossOriginStorage } })`, since native import() can't be intercepted or
  // monkey-patched (see the comment on processModuleCosScript above). For
  // callers that can't use a <script type="module-cos"> (e.g. a
  // runtime-computed specifier, or code that isn't itself inside one).
  // Mirrors native dynamic import()'s shape as closely as possible: same
  // two positional arguments, same resolved module namespace object. Not
  // spec'd, not stable, and not for production use by page scripts.
  crossOriginStorage.__non_standard__import = async (specifier, options = {}) => {
    let absoluteSpecifier;
    try {
      absoluteSpecifier = new URL(specifier, location.href).href;
    } catch (_) {
      throw new TypeError(
        `Failed to execute '__non_standard__import': '${specifier}' is not a valid URL.`
      );
    }
    const attrs = (options && options.with) || {};
    // Checked with hasOwnProperty, not truthiness: an empty string is a
    // legal, meaningful `crossOriginStorage` value (same-site-only), and
    // `!''` is true, so a truthiness check would wrongly treat it as "no
    // COS attributes" and skip COS entirely.
    if (
      !Object.prototype.hasOwnProperty.call(attrs, 'crossOriginStorage') ||
      !attrs.integrity
    ) {
      return import(absoluteSpecifier); // No COS attributes -- behave like a plain dynamic import.
    }
    const sriToken = firstSupportedIntegrityToken(attrs.integrity);
    if (!sriToken) {
      throw new TypeError(
        `Failed to execute '__non_standard__import': 'integrity' must be a supported SRI hash string.`
      );
    }
    const origins = parseJSImportOrigins(attrs.crossOriginStorage);
    if (origins === INVALID_JS_ORIGINS) {
      throw new TypeError(
        `Failed to execute '__non_standard__import': 'crossOriginStorage' must be '*' or a space-separated string of origins.`
      );
    }
    const result = await talkToBridge('resolveDeclarativeResource', {
      url: absoluteSpecifier,
      integrity: sriToken,
      origins,
      origin: location.origin,
    });
    if (!result || !result.dataChunks) {
      // Fall back to a real network import -- lets native fetch/integrity
      // semantics apply if it also fails, same as the HTML integration's
      // restoreNative() fallback.
      return import(absoluteSpecifier);
    }
    const blobMimeType =
      attrs.type === 'json'
        ? 'application/json'
        : attrs.type === 'css'
          ? 'text/css'
          : result.mimeType || 'text/javascript';
    const blob = new Blob(result.dataChunks, { type: blobMimeType });
    const blobUrl = URL.createObjectURL(blob);
    try {
      return await import(blobUrl);
    } finally {
      URL.revokeObjectURL(blobUrl);
    }
  };
  // Added after the interface was installed, so it goes on the instance.
  navigator.crossOriginStorage.__non_standard__import =
    crossOriginStorage.__non_standard__import;
})();
