# Cross-Origin Storage extension

<img src="https://raw.githubusercontent.com/web-ai-community/cross-origin-storage-extension/refs/heads/main/logo-cos.svg" alt="Cross-Origin Storage API logo" width="60" height="60">

## Available on

| Browser | Link |
| --- | --- |
| <img src="https://raw.githubusercontent.com/alrra/browser-logos/main/src/chrome/chrome_48x48.png" width="24" height="24" alt=""> Chrome (and Chromium-based browsers) | [Chrome Web Store](https://chromewebstore.google.com/detail/cross-origin-storage/denpnpcgjgikjpoglpjefakmdcbmlgih) |
| <img src="https://raw.githubusercontent.com/alrra/browser-logos/main/src/firefox/firefox_48x48.png" width="24" height="24" alt=""> Firefox (desktop & Android) | [Firefox Add-ons](https://addons.mozilla.org/en-US/firefox/addon/cross-origin-storage/) |
| <img src="https://raw.githubusercontent.com/alrra/browser-logos/main/src/safari/safari_48x48.png" width="24" height="24" alt=""> Safari (macOS, iOS & iPadOS) | [App Store](https://apps.apple.com/us/app/cross-origin-storage/id6788319695) |

## Usage

1. Choose between the developer or the end user flow:
   - Developer:
     - Clone the repo or download the files manually.
     - Install the extension as per the
       [Load an unpacked extension](https://developer.chrome.com/docs/extensions/get-started/tutorial/hello-world#load-unpacked)
       instructions.
   - End user:
     - Install the extension from one of the stores listed
       [above](#available-on).
1. Navigate to the demo app on
   [https://web-ai-community.github.io](https://web-ai-community.github.io/cross-origin-storage-extension/)
   (or try the more realistic
   [Hugging Face Whisper example](https://web-ai-community.github.io/cross-origin-storage-extension/huggingface.html)
   on that origin).
1. Press the **Analyze sentiment** button.
1. Navigate to the same demo app but hosted on the different origin
   [https://googlechrome.github.io](https://googlechrome.github.io/samples/cos-demo/)
   (or try the more realistic
   [Hugging Face Whisper example](https://googlechrome.github.io/samples/cos-demo/huggingface.html)
   on that different origin).
1. Press the **Analyze sentiment** button. Now the resource with the SHA-256
   hash `0fb85c8c503d43711cf821d5629ac17fecaf1a3e98517c73038e72105aaf56d9` is
   already in Cross-Origin Storage 🎉.
1. Click the extension icon to see stats about the different resources and
   origins.

   <img width="631" height="757" alt="Image" src="https://github.com/user-attachments/assets/5554f89e-dd7d-478e-8cf9-edccc5a5a0c4" />

## Supported integrations

Cross-Origin Storage has one imperative API and four additional integrations
(see the [explainer](https://github.com/WICG/cross-origin-storage)). A content
script can't intercept everything a real browser implementation could, so a
couple of them need a small, documented deviation from the
literal spec syntax to work at all. The table below summarizes it; details
and the reasoning are in code comments in `main-world.js`.

| Integration | Matches the spec syntax exactly? | Caveat |
| --- | --- | --- |
| [Imperative JS API](#imperative-js-api) (`navigator.crossOriginStorage`) | ✅ Yes | None — this is the extension's core, fully-supported surface. [See details](#imperative-js-api). |
| [CSS `cross-origin-storage()`](#css-integration) | ✅ Yes | An external `<link rel="stylesheet">` needs an extra `data-cos` marker attribute — recommended for performance, not required by the syntax itself. [See details](#css-integration). |
| [Declarative HTML](#declarative-html-integration) (`crossoriginstorage` attribute) | ✅ Yes | For `<script>` (not `<link>`) elements, the browser's native fetch always wins execution. [See details](#declarative-html-integration). |
| [JavaScript import attribute](#javascript-import-attribute-integration) (import attributes) | ⚠️ No | Works via shims — a `<script type="module-cos">` opt-in, or the `navigator.crossOriginStorage.__non_standard__import()` helper — instead of literal `with { crossOriginStorage }` syntax. [See details](#javascript-import-attribute-integration). |
| [Fetch](#fetch-integration) (`crossOriginStorage` request option) | ✅ Yes | Off by default — enable it in the extension's options. Only plain `GET`s take the COS path, and a response served from COS has an empty `url` and `type: "default"`. [See details](#fetch-integration). |

### Imperative JS API

> **Matches the spec syntax exactly?** ✅ Yes

Works exactly as specified:

```js
const handle = await navigator.crossOriginStorage.getFileHandle(
  { algorithm: 'SHA-256', value: '8f434346...' },
  { create: true, origins: '*' }
);
```

A previous version of the explainer called this method `requestFileHandle()`.
The extension keeps that name as an alias of `getFileHandle()` and logs a
deprecation warning to the console every time it is called.

### CSS integration

> **Matches the spec syntax exactly?** ✅ Yes

Spec syntax, inside a `<style>` block:

```html
<style>
  @font-face {
    font-family: "Example";
    src: url("font.woff2" integrity("sha256-...") cross-origin-storage(*));
  }
</style>
```

The same syntax also works when the CSS lives in an external file loaded
via `<link rel="stylesheet">` — but there, the polyfill needs an extra
`data-cos` marker attribute on the `<link>` before it will look at it:

```html
<link rel="stylesheet" href="fonts.css" data-cos />
```

That marker is purely a performance shortcut, not a technical requirement.
A `<style>` block's text is already sitting in the DOM, so checking it for
`cross-origin-storage(...)` costs nothing. An external stylesheet's content
isn't available until it's fetched, though, and the polyfill *could* just
fetch and scan every `<link rel="stylesheet">` on every page to find out —
but that would mean an extra fetch of every stylesheet on every page (and,
for a non-idempotent URL, potentially double-triggering whatever side
effects that fetch has), for the overwhelming majority of stylesheets that
never use this feature at all. The `data-cos` marker lets a page opt in
explicitly, so that extra fetch only happens where it's actually needed. A
real, native browser implementation wouldn't need a marker like this at
all, since it already fetches and parses every stylesheet regardless.

**How the polyfill works:** a `MutationObserver`, installed at
`document_start` (the extension's script runs the moment the page starts
loading, before the page's own scripts run), watches for new `<style>`
elements and `data-cos` `<link>` elements. For a `<style>`, it just checks
whether its text contains the string `cross-origin-storage`; for a
`data-cos` `<link>`, it removes the `href` attribute and fetches the
file's text itself. Either way, it then scans that text with a regex for
`url("…" integrity("…") cross-origin-storage(…))` occurrences. For each
match, it converts the SRI hash to COS's hex format and hands it, along
with the parsed origins, to the background service worker, which looks it
up in the extension's `CacheStorage`-backed COS store — or, on a miss,
fetches it over the network, verifies the fetched bytes against the hash,
and stores it (subject to the declared origins). The resolved bytes come
back as a page-origin `blob:` URL, which gets substituted into the CSS text
in place of the original `url(...)`; the rewritten CSS is then applied
(`textContent` for `<style>`, or a new `<style>` inserted right after the
original `<link>`). Conceptually, the `<style>` example above ends up
looking like this:

```html
<!-- After the polyfill resolves it: -->
<style>
  @font-face {
    font-family: "Example";
    src: url("blob:https://example.com/1a2b3c4d-...");
  }
</style>
```

The `integrity(...)`/`cross-origin-storage(...)` modifiers are gone — COS
has already verified the bytes, and the browser wouldn't understand those
modifiers regardless — leaving a `url(...)` the browser can load exactly
like any other same-origin resource.

### Declarative HTML integration

> **Matches the spec syntax exactly?** ✅ Yes

Works with the literal spec syntax:

```html
<link
  rel="stylesheet"
  href="https://cdn.example.com/lib.css"
  integrity="sha256-..."
  crossorigin="anonymous"
  crossoriginstorage="*"
/>
<script
  src="https://cdn.example.com/lib.js"
  integrity="sha256-..."
  crossorigin="anonymous"
  crossoriginstorage="*"
></script>
```

The `crossorigin` attribute here is unrelated to `crossoriginstorage`
despite the similar name — [the spec itself notes this](https://github.com/WICG/cross-origin-storage/blob/main/README.md#declarative-html-integration).
It's required whenever the resource is genuinely cross-origin, same as with
plain SRI today: without it, the fetch defaults to `no-cors` mode, which
produces an opaque response that `integrity` can never validate, so the
browser refuses to load the resource at all — independent of COS.

**How the polyfill works:** the same `MutationObserver` approach as the CSS
integration, but simpler, since the `integrity`/`crossoriginstorage`
attributes are already sitting right there on the element — no fetch is
needed just to check whether they're present. On a match, the polyfill hands
the resolved URL, SRI hash, and parsed `origins` to the exact same background
resolution logic the CSS integration uses (cache lookup, or
fetch-verify-store on a miss).

For a `<link>`, the polyfill removes the `href` attribute while it resolves,
and on success swaps in a `blob:` URL, after checking for a CSP violation on
that `blob:` scheme and falling back to the original URL if the page's CSP
disallows it. On any other failure (an unreachable or hash-mismatched
resource) it restores the original attribute, so the browser's normal
fetch-and-verify path takes over exactly as if this attribute weren't
present at all. Only `href` changes; `integrity` and `crossoriginstorage`
stay in place:

```html
<!-- After the polyfill resolves it: -->
<link
  rel="stylesheet"
  href="blob:https://example.com/1a2b3c4d-..."
  integrity="sha256-..."
  crossorigin="anonymous"
  crossoriginstorage="*"
/>
```

**A `<script>` is left untouched.** The polyfill resolves it in the
background, which seeds COS on a miss and counts the hit or miss, and the
browser loads and runs the element natively, from the network. A content
script can't serve a script from COS without breaking pages:

- A dynamically inserted script has already started loading by the time the
  `MutationObserver` callback runs (the HTML spec sets its "already started"
  flag on insertion), so rewriting `src` never changes what executes. It
  only changes what the script sees as `document.currentScript.src`, which
  breaks loaders that read their own URL. Prebid.js, for one, reads its
  manifest callback from a `?callback=` parameter and never finishes
  loading.
- A parser-inserted script is reached before the parser runs it, so
  removing `src` makes the parser skip it, and a `blob:` URL set later runs
  it whenever COS answers. Document order is lost: scripts run before the
  scripts they depend on, inline scripts run first, and `defer` scripts run
  after the `load` event.

Serving scripts from COS needs the parser to wait for the COS lookup, which
only a native implementation can do. The `<link>` form works as a genuine
cache hit end to end.

**Don't combine this with `data-cos` on the same `<link>`.** Both this and
the CSS integration above target `<link rel="stylesheet">`, which makes it
tempting to add `data-cos`, `integrity`, and `crossoriginstorage` all to
one tag and get both at once. Verified empirically that this doesn't work:
the two polyfill mechanisms are independent `MutationObserver` callbacks
that each see the *same* element and each think they own it. Both remove
`href` and start their own fetch; whichever runs first wins that part, but
neither knows about the other, so the `<link>` is left with `href=""`
afterward (a real, reproducible bug — not just a theoretical race), plus a
spurious extra request. The styles can still end up applying regardless,
only because the CSS integration injects its own `<style>` element rather
than depending on the original `<link>`'s `href` — that's incidental, not
something to rely on. Use two separate `<link>` tags, one per integration,
each pointing at its own file — [the demo](progressive-enhancement-demo.html)
does exactly this.

### JavaScript import attribute integration

> **Matches the spec syntax exactly?** ⚠️ No

The literal spec syntax can't be supported at all, and the failure mode
differs by form. For a **static** `import … with { crossOriginStorage }`,
an unrecognized attribute key — or a non-string value, such as an array —
is a `SyntaxError`: an early error thrown while parsing the module, before
any of its code runs. For a **dynamic**
`import(url, { with: { crossOriginStorage } })`, the identical problems
instead surface as a runtime `TypeError`, since the `with` option there is
an ordinary object value, not special grammar. (An earlier draft of the
explainer specified an array-valued `crossOriginStorage: []`/`[...]`, which
hit exactly this split: a `SyntaxError` for the static form, a `TypeError`
for the dynamic one; the explainer now uses a space-separated string
instead, matching the HTML integration's `crossoriginstorage` attribute.)
Dynamic `import()` also isn't something a content script can monkey-patch
(`const f = import;` is itself a `SyntaxError`).

```js
// Spec syntax -- throws in every current browser, can't be polyfilled:
import data from "resource.json" with {
  type: "json",
  integrity: "sha256-...",
  crossOriginStorage: "*",
};
```

Instead, following the approach [es-module-shims](https://github.com/guybedford/es-module-shims)
pioneered for other not-yet-shipped module features, opt in with a
non-standard `type="module-cos"` script type (which real browsers never try
to parse, so there's nothing to race):

```html
<script type="module-cos">
  import data from "resource.json" with {
    type: "json",
    integrity: "sha256-...",
    crossOriginStorage: "*",
  };
</script>
```

**How the polyfill works:** the same `MutationObserver` watches for
`<script type="module-cos">` elements. When it finds one, it fetches the
script's source (or reads it inline) as plain *text* — never as a module,
so none of the syntax/attribute problems above ever apply — and scans that
text with a lightweight, regex-based scanner for both static
`import … from "…" with {…}` declarations and dynamic
`import("…", { with: {…} })` calls. Every specifier found (the
`"resource.json"` part of the examples above) is resolved to an absolute
URL; any that carry a `crossOriginStorage` attribute go through
the exact same background resolution logic (cache lookup, or
fetch-verify-store on a miss) as the CSS and HTML integrations, and have
their specifier spliced in-place with a `blob:` URL, with `integrity`/
`crossOriginStorage` trimmed out of the attribute clause (COS has already
verified the bytes, and the browser wouldn't recognize those keys anyway —
only `type`, if present, is kept). The fully-rewritten source — now
entirely standard syntax, nothing left for the browser to reject — is then
injected as a real `<script type="module">` and executes normally.

This only recognizes a specifier written as a literal string right there in
the source, like `"resource.json"` above — the rewriter finds import calls
by scanning the source *text* for a quoted string, not by evaluating the
code. A computed specifier, like a variable or a template literal
(`import(url, {...})`, `` import(`${base}/file.js`, {...}) ``), isn't
recognized at all: nothing gets rewritten, so the native `import()` call
underneath still hits the same `TypeError` as if this polyfill didn't
exist — see the helper below for that case.

Conceptually, the `module-cos` example above ends up looking like this,
injected in its place:

```html
<!-- After the polyfill resolves it: -->
<script type="module">
  import data from "blob:https://example.com/9c8d7e6f-..." with {
    type: "json",
  };
</script>
```

For a dynamic, runtime-computed specifier (or code that can't use
`type="module-cos"`), call the non-standard
`navigator.crossOriginStorage.__non_standard__import()` helper instead of
native `import()`. It runs the identical resolve-then-`blob:`-URL logic for
that one specifier, then calls real dynamic `import()` on the result — this
works identically whether the specifier is a literal string:

```js
const mod = await navigator.crossOriginStorage.__non_standard__import(
  "resource.json",
  { with: { type: "json", integrity: "sha256-...", crossOriginStorage: "*" } }
);
// Internally, this ends up calling something like the module-cos rewrite
// produces above, just without an actual <script> to inject into:
//   import("blob:https://example.com/9c8d7e6f-...", { with: { type: "json" } })
```

...or a runtime-computed one, which is the case `type="module-cos"` can't
handle at all, since the helper takes the specifier as a real function
argument rather than text it scans for a literal string:

```js
const filename = await pickResourceForUser(); // e.g. resolves to "resource.json"
const mod = await navigator.crossOriginStorage.__non_standard__import(
  filename,
  { with: { type: "json", integrity: "sha256-...", crossOriginStorage: "*" } }
);
// Resolves exactly the same way, regardless of where `filename` came from:
//   import("blob:https://example.com/9c8d7e6f-...", { with: { type: "json" } })
```

### Fetch integration

> **Matches the spec syntax exactly?** ✅ Yes

> [!IMPORTANT]
> This integration is **off by default**. Turn it on with "Enable the
> `crossOriginStorage` option on `fetch()`" in the extension's options page.
> It replaces the global `fetch` function, and bot-detection systems that
> inspect built-in globals can treat that as a false positive — the same
> reason the `Worker`/`SharedWorker` option is opt-in. While the option is
> off, `fetch` is left completely untouched.

This is the one integration that patches cleanly. `fetch` is an ordinary
property of the global object, so unlike `import` (not a callable reference
at all) or `<script src>` (whose "already started" flag is set before any
`MutationObserver` callback can run), the polyfill decides the outcome of
every call rather than racing the browser's own loader.

Works exactly as specified:

```js
const { instance } = await WebAssembly.instantiateStreaming(
  fetch('module.wasm', {
    integrity: 'sha256-abc123...',
    crossOriginStorage: '*',
  }),
  imports
);
```

The **presence** of the `crossOriginStorage` member — not its truthiness — is
the opt-in, and its value is the scope: `''` is same-site-only, `'*'` is
global, and an array restricts retrieval to those origins. Omitting the
member while keeping `integrity` preserves today's behavior exactly: the
response is fetched and SRI-verified, and COS is never consulted or written.

Note that the list form is an **array**, not the space-separated string the
HTML and import attribute forms use. That's per the explainer, not an
inconsistency: a `RequestInit` member is an ordinary JavaScript value, so it
matches the imperative `origins` option exactly, down to the IDL type.

```js
// Same-site only, mirroring an omitted `origins` in the imperative API.
await fetch('same-site-resource.ext', {
  integrity: 'sha256-abc123...',
  crossOriginStorage: '',
});

// Restricted to specific origins.
await fetch('acme-inc-corporate.ext', {
  integrity: 'sha256-def456...',
  crossOriginStorage: ['https://acme-inc.example.com', 'https://acme-cdn.example.com'],
});
```

#### `Content-Type` on a cache hit

The explainer flags this as an open question: a COS entry stores bytes only,
so a `Response` synthesized from a hit has no MIME type of its own, and
`WebAssembly.instantiateStreaming()` refuses anything that isn't
`application/wasm`. Of the three candidate answers it lists, this extension
takes the third — it already records a user-agent-computed MIME type per hash
when the bytes are first stored, and serves that as the `Content-Type`. So
the `instantiateStreaming()` example above works on a COS hit, with no header
plumbing on the caller's side.

#### Limitations

- **Only plain `GET`s take the COS path.** The store-on-miss step runs in the
  extension's background script, which can't carry the call's request options
  (headers, credentials, mode, body). Rather than silently dropping options
  the caller set, anything that isn't a plain `GET` — a non-`GET` method, a
  request body, or `credentials: 'include'` — is passed straight through to
  the native `fetch` and bypasses COS entirely.
- **A response served from COS has an empty `url` and `type: 'default'`.**
  The `Response` constructor exposes neither, so a synthesized response can't
  report the `'basic'`/`'cors'` type or the resolved URL a real network fetch
  would. The body, `status`, `Content-Type`, and `Content-Length` are all
  correct.
- **`AbortSignal` is approximate.** The bridge round-trip isn't itself
  abortable, so aborting rejects the call promptly but the background
  script's own fetch still runs to completion.
- **Very early calls may miss the patch.** The opt-in setting is read
  asynchronously, so a `fetch()` issued before it arrives gets a plain,
  SRI-verified network fetch. That's the same no-COS fallback the integration
  is designed around, and the same trade-off the `Worker` option already
  makes.

Workers are covered too: when *both* this option and the
`Worker`/`SharedWorker` option are enabled, `fetch()` inside a dedicated,
shared, or nested worker takes the same COS path, which is where the
motivating Wasm case usually runs.

## Using COS today as a progressive enhancement

All four integrations can be written today, in any browser, so
that a page works identically whether or not the visitor has this extension
(or, eventually, a native COS implementation) — verified empirically for
each form below, not just asserted. A working
[demo](progressive-enhancement-demo.html) covering the first three is
included; try loading it with the extension enabled, then disabled, and
compare.

### HTML integration — already progressive, no extra code

This one needs nothing special: an unrecognized `crossoriginstorage`
attribute is just inert HTML attribute data to a browser that doesn't
understand it, per ordinary attribute-parsing rules — the element loads via
its plain `src`/`href` either way. Write it exactly as shown
[above](#declarative-html-integration) and it already behaves as a
progressive enhancement.

### CSS integration — needs a fallback in the `src` list

Unlike the HTML form, this one is *not* safe as written: a browser that
doesn't recognize `cross-origin-storage()`/`integrity()` drops the
**entire** `src` declaration, not just those modifiers —

```css
/* In a browser with no COS implementation, the whole `src` becomes empty --
   verified empirically, not merely a modifier being ignored: */
@font-face {
  font-family: 'Example';
  src: url('font.woff2' integrity('sha256-...') cross-origin-storage(*));
}
```

The fix is a plain fallback `url()` in the same comma-separated list.
CSS's forgiving handling of comma-separated values drops only the
*list item* an unrecognized component appears in, not the whole
declaration:

```css
@font-face {
  font-family: 'Example';
  src:
    url('font.woff2' integrity('sha256-...') cross-origin-storage(*)) format('woff2'),
    url('font.woff2') format('woff2');
}
```

**Order matters here, and matters a lot — the COS-enhanced `url()` must
come first.** For graceful degradation alone, order is irrelevant: a
browser with no COS implementation drops whichever list item it can't
parse and falls through to the other one either way, verified in both
directions. But `src` is a *prioritized* list — a browser uses the first
alternative that successfully loads and never even attempts the rest, also
verified directly by watching network requests: with the plain fallback
listed first, only it was ever fetched, and the COS-enhanced alternative
was never loaded by the page at all, even with this extension installed
and the resource already available in COS. List the COS-enhanced source
first (as above) so it's the one actually tried; the plain fallback is
reached only when the first can't be parsed at all. (This extension's own
CSS integration doesn't care which position it's in — it scans the whole
declaration regardless of order — but the *browser's* own font-loading
behavior does.)

### JavaScript integration — needs explicit feature detection

The literal spec syntax (`with { crossOriginStorage }`) can't degrade at
all — as covered [above](#javascript-import-attribute-integration), it's a hard
`TypeError` in every current browser, not a gracefully ignored attribute.
Progressive enhancement here means writing code that explicitly checks for
COS support before ever using COS-specific syntax.

For a static import inside a whole `<script type="module-cos">` (see
[above](#javascript-import-attribute-integration)), the risk is different from
the other two integrations: to a browser with no COS implementation,
`module-cos` is just as inert as any other unrecognized type, so **the
entire script would silently never run at all** — not a graceful
degradation. An early detector script placed right after it can strip the
unsupported `with { crossOriginStorage }` clause and run the rest as a
plain import instead, so the script's own logic — and the value it
imports — ends up running the same way either way:

```html
<script type="module-cos">
  // Rewritten and executed in place by the polyfill when COS is available.
  // Without it, the detector below strips the unsupported "with { … }"
  // clause and runs the rest as a plain import over the network instead.
  import staticData from 'resource.json' with {
    type: 'json',
    integrity: 'sha256-...',
    crossOriginStorage: '*',
  };
  // ... use staticData ...
</script>
<script>
  // Only take over if nothing else (this extension, or a future native
  // implementation) already claimed COS support.
  if (!navigator.crossOriginStorage?.getFileHandle) {
    document.querySelectorAll('script[type="module-cos"]').forEach((script) => {
      // A static "with { … }" clause is only ever valid once COS has
      // rewritten it, so strip it and run the rest as a plain import
      // instead. This simple regex assumes one "with { … }" clause with no
      // nested braces -- a script with a more complex shape would need a
      // real parser, like the one this polyfill itself uses.
      const rewritten = script.textContent.replace(
        /\swith\s*\{[\s\S]*?\}\s*;/,
        ';'
      );
      const replacement = document.createElement('script');
      replacement.type = 'module';
      replacement.textContent = rewritten;
      script.replaceWith(replacement);
    });
  }
</script>
```

`type="module-cos"` plus this detector is therefore a genuine progressive
enhancement for static-import ergonomics too: `staticData` ends up the
same either way, fetched via COS when it's available and over the network
when it isn't — just without COS's caching benefits in the latter case. A
page that doesn't specifically need static-import syntax (and most don't)
can skip both and use a plain `<script type="module">` with a
feature-detected dynamic `import()` instead, which degrades safely on its
own with no special type or detector needed:

```js
const supportsCOS = !!navigator.crossOriginStorage?.getFileHandle;

const mod = supportsCOS
  ? await navigator.crossOriginStorage.__non_standard__import('resource.json', {
      with: { type: 'json', integrity: 'sha256-...', crossOriginStorage: '*' },
    })
  : await import('resource.json');
```

### Fetch integration — already progressive, no extra code

Like the HTML integration, this one needs nothing special. `RequestInit` is
an ordinary dictionary, and both the Fetch Standard and every engine ignore
members they don't recognize, so a browser without COS treats
`crossOriginStorage` as absent and performs a plain, `integrity`-verified
network fetch. Write it exactly as shown [above](#fetch-integration) and it
degrades on its own. The same is true of the extension with the option
switched off, which is its default state.

## Debugging in DevTools

The extension adds a **Cross-Origin Storage** panel to DevTools. It records
what the inspected page does with `navigator.crossOriginStorage` from the
moment DevTools opens, the way the Network panel records requests, so reload
the page to see what it does while it loads. **Preserve log** keeps the
recording across navigations.

- **Report:** files stored, data stored, times served, data served, misses,
  and errors.
- **Resources:** one row per hash, with its size, content type, whether the
  page stored it, how often it was served and missed, who it was shared with,
  whether it is on the Public Hash List, and the origins that used it.
- **Activity:** every `getFileHandle()`, write, and `getFile()` in order, with
  its result (hit, miss, stored, aborted, or the error), size, frame origin,
  and the page's own call stack. A write shows as pending from the moment the
  page closes the stream until it is stored, for example while the polyfill
  waits for the user to interact with the page before it stores a file with
  `origins: '*'`.
- **Details:** selecting a row shows everything known about it, including how
  many bytes a hit saved, and the full hash to copy.

The panel works the same whether the browser implements Cross-Origin Storage
or the extension's polyfill does. `devtools-recorder.js` wraps the API the
page calls, in every frame, after `main-world.js` has either installed the
polyfill or stepped aside for the browser's own implementation. So the panel
shows only what pages do, and the extension's own copies when
[moving to native Cross-Origin Storage](#moving-to-native-cross-origin-storage)
don't appear. The top of the panel says which implementation is in use.

The recorder sees the imperative API. Two cases go unrecorded: the
declarative integrations (HTML, CSS, `import`, and `fetch()`), which don't go
through it, and workers, which content scripts don't reach. Writes piped into
a writable stream with `pipeTo()` are recorded, but without their size, since
the bytes never pass through `write()`.

## Privacy mitigations

A cache shared across sites lets one site learn about the files other sites
left in it. The extension applies the mitigations Chrome plans to ship with
the API (see the spec's
[availability gating](https://wicg.github.io/cross-origin-storage/#availability-gating)),
in `privacy-mitigations.js` and `background.js`. Each one turns some cache hits
into misses, and a miss costs the page one regular download, the same request
it would have made without COS. Every mitigation is on by default, and
`options.html` can switch each one off.

- **Same-site by default.** A file is readable by the origins same-site with
  the one that stored it, unless the write asks for more. An `origins` list
  holds at most six origins, and only those the writer's
  `Cross-Origin-Storage-Allow-Origin` header names.
- **The Public Hash List gates every origin.** A file stored with
  `origins: '*'` is only revealed to other sites if its hash is on the
  [Public Hash List](https://github.com/WICG/cross-origin-storage/tree/main/public-hash-list/implementation)
  (PHL), a vendor-neutral list of resource hashes so widely deployed that
  confirming their presence reveals little about a user. See the
  [PHL design explainer](https://github.com/WICG/cross-origin-storage/blob/main/public-hash-list/phl-explainer.md).
  This gate used to be opt-in. New installs have it on, and the update that
  introduced these mitigations switches it on once.
- **Sharing keyed to the top-level site.** An origin reads back what it
  stored, and an `origins` list admits the origins it names, only under the
  top-level site the write ran under. A list written first-party also admits
  its origins wherever they run first-party (as a top-level page, or in a
  frame same-site with it). So a frame embedded on two sites can't read back on
  one what it wrote on the other. The extension takes the top-level site from
  the tab's URL, which the browser reports, and records the grants only once
  the written bytes match the hash.
- **A budget for cross-site lookups.** Every lookup that could reveal what
  another site stored counts against a budget of 16 lookups per week for the
  top-level site in the address bar, hit or miss. Lookups of a site's own
  files, and lookups an `origins` list written under the same top-level site
  answers, are free. Every frame on the page shares the budget, it survives
  reloads and new tabs, and it counts lookups from all of the integrations:
  `getFileHandle()`, CSS, HTML, `fetch()`, and the import attribute. A lookup
  over budget reads as a miss.
- **GREASE'ing.** One in ten lookups of a file that only the global scope
  discloses reports it as missing, so a miss never proves that a file is
  absent. Files over 10 MiB are always answered exactly, since a spurious
  re-download of a large model would cost the user far more. Every repeated
  lookup is charged to the budget again.
- **User interaction before global visibility.** A file stored with
  `origins: '*'` only becomes visible to other sites once the user clicks,
  taps, or types on a page of the top-level site it was stored under (in any
  of its frames). The page can use the file right away. A page loaded in a
  hidden popup or a reload chain therefore shares nothing. A navigation or
  reload forgets the page's interaction, and the writes still waiting stay
  waiting until the user interacts with a page of that site, in the same
  visit or a later one. `content.js` reports trusted input events only, which
  a page can't synthesize.
- **Limits on writes and storage.** Pages on each top-level site may store 64
  new files and 16 GiB a day, whichever origin or frame writes them, and each
  site may hold 32 GiB in total. A write over a limit fails with a
  `QuotaExceededError`. Writing a file the same origin already stored under
  the same top-level site costs nothing.
- **Refusals look like misses.** Every refusal is a `NotFoundError`, and a
  refused lookup still queries the cache, for a key that's never there, so it
  takes as long as a genuine miss.
- **Developer guidance.** The page's console says when a write of
  `origins: '*'` names a file off the Public Hash List, when the file waits for
  a user interaction, when a `Cross-Origin-Storage-Allow-Origin` header trims
  an `origins` list (for every integration), when an `origins` list is already
  full and a write's origins are left out of it, and when a write budget
  refuses a write.

`options.html` also resets both budgets. The limits themselves can be
overridden with a `mitigationLimits` object in `chrome.storage.local` (the
test suites use this for more room); the defaults are in `DEFAULT_LIMITS` in
`privacy-mitigations.js`.

The popup marks every stored resource as "On PHL" or "Not on PHL", whether or
not the setting is enabled, so you can see which globally-shared resources the
gate would hide from origins other than the one that stored them. The list is
tens of megabytes, so the popup only uses a copy that is already downloaded
(which the setting does for you) and otherwise offers a button to download it.
A filter narrows the list to resources that are or aren't on the PHL.

Each hash on the PHL is preceded by a comment naming where it was seen, with
an example URL. Click a badge to open `phl-details.html`, which shows those in
a sortable table for the resources that are on the list.

The comments are read twice over: once while the list is parsed, which stores
them for whatever is in COS at the time, and otherwise from the downloaded
file itself, which is kept in the `phl-raw` cache. Keeping it costs the size
of the list on disk (GitHub allows the browser only five minutes of caching,
so its own cache is no help), and means a resource stored later needs no
second download. A list downloaded before that cache existed has no copy kept,
so the page offers a one-off read that stores it.

## Anonymous usage statistics

To see which resources populate COS caches and how often they are reused, the
extension sends anonymous usage statistics (`telemetry.js`). They are on by
default. On install, and on the first update that includes them,
`telemetry-notice.html` opens to explain them, with a switch to turn them off;
the same switch is in `options.html`. In Firefox, the switch is Firefox's
`technicalAndInteraction` data consent.

- Once a day, counts of hits, misses, and stores per hash, with MIME type,
  bytes, the API path, and, for hits, whether the requester is same-site with
  the storer.
- Once a week, a snapshot of the hashes in the cache, each with its size, MIME
  type, visibility tier, and the number of origins and sites that used it,
  plus the cache totals the popup shows (resources, bytes, origins, sites, and
  deduplication savings).
- Only hashes on the Public Hash List are reported by value; every other hash
  is folded into `other` counts with only its top-level MIME type (`font/*`)
  and rounded sizes. This needs the list, so an install with something to
  report downloads it (about 88 MB) at most once a month.
- No URLs, origins, or sites, only their counts; a random install ID that
  changes every week; nothing from `localhost` or `.test` origins; nothing
  sent until a day after the notice opened.

Development (unpacked) installs log their reports to the background console
and never send them. Reports go to a Google Apps Script web app that writes
them to a Google Sheet; [`telemetry-backend/`](telemetry-backend/) has the
script, setup instructions, and the report format. See
[PRIVACY.md](PRIVACY.md) for the user-facing description.

## Moving to native Cross-Origin Storage

Once the browser supports Cross-Origin Storage itself, the polyfill steps
aside, and the files in the extension's cache can move into the browser's own
storage (`native-migration.js`). The first time the extension finds the native
API while its cache holds files (on install, on update, or at browser startup),
it opens `migration.html`, which offers to move them; `options.html` opens the
same page on request. Moving is opt-in.

Who writes a file into native storage decides who may read it there, so files
move in two steps:

- Files stored with `origins: '*'` that are on the Public Hash List are copied
  right away, from `migration.html`, so every site can use them at once.
- Every file moves fully the next time the user visits a site that stored it:
  the content script writes it into native storage from that site's page, with
  the file's recorded `origins`, so the same sites keep access to it. Only then
  does the extension delete its copy. This includes the files copied right
  away: a browser's own copy of the Public Hash List can be older than the
  extension's, and a file it doesn't share would otherwise be readable by no
  site.

Each file is read back from native storage before the extension deletes its
copy. The extension supports both `getFileHandle()` and the earlier
`requestFileHandle()`, which implementations built before the rename still
have.

## Web platform tests

`npm run test:wpt` runs the official Cross-Origin Storage web platform tests
([web-platform-tests/wpt#61811](https://github.com/web-platform-tests/wpt/pull/61811))
against the extension in Chrome, through the
[cos-wpt](https://tomayac.github.io/cos-wpt/) runner, which serves the tests
straight from the pull request. `-- --filter <text>` runs only the tests whose
name contains `<text>`, `WPT_DEBUG=1` prints the console of every frame and
worker, and a run takes the better part of an hour.

The run raises the lookup and write budgets, since the suite makes hundreds of
lookups and writes from one top-level site, and clicks the runner page once, so
that `origins: '*'` writes reach other sites. GREASE'ing stays on, since the
tests allow for it. Tests that need user activation call `test_driver.bless()`.

`npm run test:wpt:local -- --wpt <checkout>` runs the same tests from a local
web-platform-tests checkout served by `./wpt serve`, for when the cos-wpt
mirrors can't be reached, or to try changes to the tests before they're pushed.
Each test file runs as its own top-level page there, and the runner answers
`test_driver.bless()` with a real click. It collects results through a binding,
since evaluating script in the page with Playwright would give the page user
activation. The header of `wpt-local-test.chrome.mjs` has the setup.

Every subtest result is compared with
[`wpt-expectations.json`](wpt-expectations.json). Its `failures` are subtests
the extension can't pass, each with the reason, such as syntax only the
browser itself could accept, or a limit of the cos-wpt environment. Its
`flaky` subtests depend on timing, so either result is accepted. Anything
else that fails, or a listed failure that starts passing, fails the run.
`-- --update` rewrites the file from a run, keeping the reasons it already
has.

## Publishing

`publish-extension.mjs` builds the archive with `zip-extension.sh` and submits
it for review through the store's API. Credentials go in the gitignored
`.env`; `.env.example` lists them.

```sh
npm run release:chrome -- --status    # check credentials and what the store has
npm run release:chrome -- --dry-run   # build and check the version, upload nothing
npm run release:chrome
npm run release:firefox -- --release-notes "Show Public Hash List status in the popup."
npm run release:safari -- --release-notes "Show Public Hash List status in the popup."
```

It refuses to publish from a working tree with uncommitted changes (the archive
is built from it) or a version that isn't newer than the store's. Pass
`--help` for all options.

A Safari release builds and uploads the macOS and iOS apps with
`upload-safari-build.sh`, waits for App Store Connect to process them, attaches
each build to its App Store version with the release notes as What's New, and
submits both for review. It picks the versions from what App Store Connect
already has: the build number is one higher than any build uploaded so far, and
the marketing version reuses a draft or rejected version, or else bumps the
minor version of the released one (2.0 to 2.1). `--marketing-version` and
`--build-number` override either, and `--skip-build` submits builds that are
already uploaded. It uses the same App Store Connect API key as
`upload-safari-build.sh`.

A Safari release that builds runs on a GitHub-hosted Mac by default, since
building the iOS app needs an iOS Simulator runtime (an 8 GB download). The
script starts the `Release Safari app` workflow
(`.github/workflows/release-safari.yml`) on the current branch with the
[GitHub CLI](https://cli.github.com/) and follows the run until it finishes.
The runner builds what is pushed, so the branch has to match its remote. Pass
`--local` to build on your own Mac instead. `--status`, `--dry-run`, and
`--skip-build` need no Mac and always run locally. The workflow reads the API
key from the `ASC_API_KEY` repository secret, which holds the contents of the
`.p8` file:

```sh
node --env-file=.env -e 'process.stdout.write(process.env.ASC_API_KEY)' | gh secret set ASC_API_KEY
```

### One-time setup: Chrome Web Store

The script uses the
[Chrome Web Store API v2](https://developer.chrome.com/docs/webstore/using-api)
with a [service account](https://developer.chrome.com/docs/webstore/service-accounts).

1. In the [Google Cloud console](https://console.cloud.google.com/), pick or
   create a project and enable the **Chrome Web Store API**.
2. Create a service account in that project. It needs no IAM roles.
3. In the
   [Developer Dashboard](https://chrome.google.com/webstore/devconsole), open
   **Account** and add the service account's email. A publisher can only have
   one service account. (The script already knows this project's publisher
   and item IDs.)
4. Choose how to authenticate as it:
   - **Impersonation (recommended, no key file):** grant your own Google
     account the **Service Account Token Creator** role on the service
     account, run `gcloud auth login`, and set `CWS_SERVICE_ACCOUNT` to the
     service account's email.
   - **JSON key:** create a key for the service account, store it outside the
     repository, and set `CWS_SERVICE_ACCOUNT_KEY_PATH` to it.
5. Run `npm run release:chrome -- --status` to confirm it works.

### One-time setup: Firefox Add-ons

The script uses the
[addons.mozilla.org API v5](https://mozilla.github.io/addons-server/topics/api/addons.html).

1. Sign in to addons.mozilla.org with the account that owns the add-on and
   generate credentials on the
   [API key page](https://addons.mozilla.org/developers/addon/api/key/).
2. Set `AMO_API_KEY` to the JWT issuer and `AMO_API_SECRET` to the JWT secret.
3. Run `npm run release:firefox -- --status` to confirm it works.

## License

Apache 2.0.
