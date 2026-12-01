// Copyright 2026 Google LLC.
// SPDX-License-Identifier: Apache-2.0

// Records what the page does with the Cross-Origin Storage API, for the
// DevTools panel. Runs in the MAIN world right after main-world.js, so it
// wraps whichever implementation is in place: the browser's own, or the
// extension's polyfill. It only wraps the API surface pages call, so the
// panel shows the same activity for both.
//
// Each operation is posted to content.js as
// { source: 'cos-devtools-event', event }, which forwards it to the panel.
(() => {
  const marker = Symbol.for('cos-devtools-recorder');
  if (self[marker]) return;
  Object.defineProperty(self, marker, { value: true });

  const Manager = self.CrossOriginStorageManager;
  const nativeGetFileHandle = Manager?.prototype?.getFileHandle;
  if (typeof nativeGetFileHandle !== 'function') return;

  // Captured up front, so a page that replaces these does not break recording.
  const post = window.postMessage.bind(window);
  const now = () => Date.now();
  const frameToken = Math.random().toString(36).slice(2);
  let counter = 0;

  // main-world.js steps aside when the browser implements the API, so an
  // interface whose getter is native code is the browser's own.
  const implementation = (() => {
    const getter = Object.getOwnPropertyDescriptor(
      Object.getPrototypeOf(navigator),
      'crossOriginStorage'
    )?.get;
    return getter && /\[native code\]/.test(Function.prototype.toString.call(getter))
      ? 'native'
      : 'polyfill';
  })();

  // The page's own frames, most recent first, so the panel can show where a
  // call came from the way the Network panel's Initiator column does.
  const extensionFrame = /(chrome|moz|safari-web)-extension:\/\//;
  const initiator = () =>
    String(new Error().stack || '')
      .split('\n')
      .slice(1)
      .map((line) => line.trim())
      .filter((line) => line && !extensionFrame.test(line))
      .slice(0, 10);

  // An event that later replaces an earlier one, such as a write that has
  // finished, passes the earlier event's `id`.
  const emit = (event) => {
    try {
      post(
        {
          source: 'cos-devtools-event',
          event: {
            id: `${frameToken}-${++counter}`,
            time: now(),
            origin: location.origin,
            url: location.href,
            implementation,
            ...event,
          },
        },
        location.origin
      );
    } catch {
      // Recording must never change what the page sees.
    }
  };

  const describeHash = (hash) => ({
    algorithm: String(hash?.algorithm ?? ''),
    hash: String(hash?.value ?? '').slice(0, 128),
  });

  const describeOrigins = (origins) => {
    if (origins === undefined) return undefined;
    if (typeof origins === 'string') return origins;
    try {
      return Array.from(origins, String).slice(0, 16);
    } catch {
      return String(origins);
    }
  };

  const describeError = (error) => ({
    errorName: String(error?.name ?? 'Error'),
    errorMessage: String(error?.message ?? error),
  });

  const chunkSize = (chunk) => {
    if (
      chunk &&
      typeof chunk === 'object' &&
      !(chunk instanceof Blob) &&
      !(chunk instanceof ArrayBuffer) &&
      !ArrayBuffer.isView(chunk) &&
      'type' in chunk
    ) {
      if (chunk.type !== 'write') return 0;
      chunk = chunk.data;
    }
    if (chunk instanceof Blob) return chunk.size;
    if (chunk instanceof ArrayBuffer || ArrayBuffer.isView(chunk)) return chunk.byteLength;
    if (typeof chunk === 'string') return new TextEncoder().encode(chunk).byteLength;
    return 0;
  };

  // A guess at the type from the leading bytes, for files read back without
  // one. Signatures from the MIME Sniffing standard, plus the binary formats
  // pages commonly keep in Cross-Origin Storage.
  const sniff = (bytes) => {
    const ascii = (offset, text) =>
      [...text].every((char, i) => bytes[offset + i] === char.charCodeAt(0));
    const startsWith = (...values) => values.every((value, i) => bytes[i] === value);
    if (startsWith(0x00, 0x61, 0x73, 0x6d)) return 'application/wasm';
    if (startsWith(0x89, 0x50, 0x4e, 0x47)) return 'image/png';
    if (startsWith(0xff, 0xd8, 0xff)) return 'image/jpeg';
    if (ascii(0, 'GIF8')) return 'image/gif';
    if (ascii(0, 'RIFF') && ascii(8, 'WEBP')) return 'image/webp';
    if (ascii(0, '%PDF-')) return 'application/pdf';
    if (startsWith(0x1f, 0x8b)) return 'application/gzip';
    if (startsWith(0x50, 0x4b, 0x03, 0x04)) return 'application/zip';
    if (ascii(0, 'wOF2')) return 'font/woff2';
    if (ascii(0, 'wOFF')) return 'font/woff';
    if (ascii(0, 'OTTO')) return 'font/otf';
    if (startsWith(0x00, 0x01, 0x00, 0x00)) return 'font/ttf';
    if (ascii(0, 'ttcf')) return 'font/collection';
    if (ascii(0, 'GGUF')) return 'application/octet-stream; format=gguf';
    if (bytes.length > 9 && ascii(8, '{"')) return 'application/octet-stream; format=safetensors';
    if (bytes.some((byte) => byte < 0x09 || (byte > 0x0d && byte < 0x20 && byte !== 0x1b))) {
      return 'application/octet-stream';
    }
    const text = new TextDecoder().decode(bytes).trimStart();
    if (text.startsWith('{') || text.startsWith('[')) return 'application/json';
    if (/^<(!doctype html|html|head|body|script)/i.test(text)) return 'text/html';
    if (/^<svg|^<\?xml/i.test(text)) return 'image/svg+xml';
    return 'text/plain';
  };

  // Streams that came from a COS handle, with what is known about each write.
  const tracked = new WeakMap();

  // A write shows as pending from the moment the page closes the stream, or
  // pipes into it, until it is stored or fails. The polyfill holds a write
  // with origins '*' until the user interacts with the page, for example.
  const startWrite = (stream) => {
    const write = tracked.get(stream);
    if (!write || write.done || write.pending) return;
    write.pending = true;
    emit({
      type: 'store',
      id: write.id,
      ...write.hash,
      origins: write.origins,
      result: 'pending',
      size: write.piped ? null : write.bytes,
      initiator: write.initiator,
    });
  };

  const finishWrite = (stream, result, error) => {
    const write = tracked.get(stream);
    if (!write || write.done) return;
    write.done = true;
    emit({
      type: 'store',
      id: write.id,
      ...write.hash,
      origins: write.origins,
      result,
      size: write.piped ? null : write.bytes,
      duration: now() - write.start,
      initiator: write.initiator,
      ...(error ? describeError(error) : {}),
    });
  };

  const watch = (stream, promise, onSuccess) =>
    promise.then(
      (value) => {
        onSuccess();
        return value;
      },
      (error) => {
        finishWrite(stream, 'error', error);
        throw error;
      }
    );

  const wrapMethod = (target, name, makeWrapper) => {
    const descriptor = Object.getOwnPropertyDescriptor(target, name);
    if (!descriptor || typeof descriptor.value !== 'function' || !descriptor.configurable) {
      return;
    }
    Object.defineProperty(target, name, {
      ...descriptor,
      value: { [name]: makeWrapper(descriptor.value) }[name],
    });
  };

  // Bytes written through write(): the native stream's own method, or a
  // writer from getWriter(), which the polyfill's write() uses.
  const countWrite = (stream, chunk) => {
    const write = tracked.get(stream);
    if (write) write.bytes += chunkSize(chunk);
  };

  if (typeof FileSystemWritableFileStream === 'function') {
    wrapMethod(FileSystemWritableFileStream.prototype, 'write', (original) =>
      function (chunk) {
        countWrite(this, chunk);
        return original.apply(this, arguments);
      }
    );
  }

  wrapMethod(WritableStream.prototype, 'getWriter', (original) =>
    function () {
      const writer = original.apply(this, arguments);
      if (!tracked.has(this)) return writer;
      const stream = this;
      const writerWrite = writer.write;
      const writerClose = writer.close;
      const writerAbort = writer.abort;
      Object.defineProperties(writer, {
        write: {
          value: function write(chunk) {
            countWrite(stream, chunk);
            return writerWrite.apply(this, arguments);
          },
          configurable: true,
          writable: true,
        },
        close: {
          value: function close() {
            startWrite(stream);
            return watch(stream, writerClose.apply(this, arguments), () =>
              finishWrite(stream, 'stored')
            );
          },
          configurable: true,
          writable: true,
        },
        abort: {
          value: function abort(reason) {
            finishWrite(stream, 'aborted', reason);
            return writerAbort.apply(this, arguments);
          },
          configurable: true,
          writable: true,
        },
      });
      return writer;
    }
  );

  wrapMethod(WritableStream.prototype, 'close', (original) =>
    function () {
      startWrite(this);
      const result = original.apply(this, arguments);
      return tracked.has(this)
        ? watch(this, result, () => finishWrite(this, 'stored'))
        : result;
    }
  );

  wrapMethod(WritableStream.prototype, 'abort', (original) =>
    function (reason) {
      if (tracked.has(this)) finishWrite(this, 'aborted', reason);
      return original.apply(this, arguments);
    }
  );

  // Piping a download straight into Cross-Origin Storage closes the stream
  // without a close() call, so the pipe's own promise says how it ended.
  wrapMethod(ReadableStream.prototype, 'pipeTo', (original) =>
    function (destination, options) {
      const result = original.apply(this, arguments);
      const write = tracked.get(destination);
      if (!write) return result;
      write.piped = true;
      startWrite(destination);
      return watch(destination, result, () => {
        if (!options?.preventClose) finishWrite(destination, 'stored');
      });
    }
  );

  const wrapHandle = (handle, hash, origins, create) => {
    const originalGetFile = handle.getFile;
    const originalCreateWritable = handle.createWritable;
    try {
      Object.defineProperty(handle, 'getFile', {
        value: function getFile() {
          const start = now();
          const calledFrom = initiator();
          return originalGetFile.apply(this, arguments).then(
            (file) => {
              const event = {
                type: 'read',
                ...hash,
                result: 'ok',
                size: file?.size ?? null,
                mimeType: file?.type || '',
                duration: now() - start,
                initiator: calledFrom,
              };
              // The polyfill reports files stored without a type as
              // application/octet-stream, and a browser may report none, so
              // both get a guess from the bytes.
              const untyped = !event.mimeType || event.mimeType === 'application/octet-stream';
              if (!untyped || !(file instanceof Blob)) {
                emit(event);
              } else {
                file
                  .slice(0, 64)
                  .arrayBuffer()
                  .then(
                    (buffer) => emit({ ...event, mimeType: sniff(new Uint8Array(buffer)), sniffed: true }),
                    () => emit(event)
                  );
              }
              return file;
            },
            (error) => {
              emit({
                type: 'read',
                ...hash,
                result: 'error',
                duration: now() - start,
                initiator: calledFrom,
                ...describeError(error),
              });
              throw error;
            }
          );
        },
        configurable: true,
        writable: true,
      });
      if (create && typeof originalCreateWritable === 'function') {
        Object.defineProperty(handle, 'createWritable', {
          value: function createWritable() {
            const calledFrom = initiator();
            return originalCreateWritable.apply(this, arguments).then(
              (stream) => {
                tracked.set(stream, {
                  id: `${frameToken}-write-${++counter}`,
                  hash,
                  origins,
                  bytes: 0,
                  piped: false,
                  done: false,
                  start: now(),
                  initiator: calledFrom,
                });
                return stream;
              },
              (error) => {
                emit({
                  type: 'store',
                  ...hash,
                  origins,
                  result: 'error',
                  initiator: calledFrom,
                  ...describeError(error),
                });
                throw error;
              }
            );
          },
          configurable: true,
          writable: true,
        });
      }
    } catch {
      // A handle that cannot take the wrappers still works; it just goes
      // unrecorded past this point.
    }
    return handle;
  };

  wrapMethod(Manager.prototype, 'getFileHandle', (original) =>
    function (hash, options) {
      const start = now();
      const described = describeHash(hash);
      const create = Boolean(options?.create);
      const origins = describeOrigins(options?.origins);
      const calledFrom = initiator();
      return original.apply(this, arguments).then(
        (handle) => {
          emit({
            type: create ? 'create' : 'lookup',
            ...described,
            origins,
            result: create ? 'ok' : 'hit',
            duration: now() - start,
            initiator: calledFrom,
          });
          return handle && typeof handle === 'object'
            ? wrapHandle(handle, described, origins, create)
            : handle;
        },
        (error) => {
          emit({
            type: create ? 'create' : 'lookup',
            ...described,
            origins,
            result: !create && error?.name === 'NotFoundError' ? 'miss' : 'error',
            duration: now() - start,
            initiator: calledFrom,
            ...describeError(error),
          });
          throw error;
        }
      );
    }
  );
})();
