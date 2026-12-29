/**
 * Runtime behaviour suite.
 *
 * The unit tests run on a software Canvas2D with no WebGL, which is the right
 * place to pin destruction logic but cannot see the parts that only exist in a
 * browser: the `foreignObject` page capture, the WebGL2 surface shader, the
 * post-processing chain, real compositing and real teardown. This suite drives
 * the built `dist` through the actual demo page in headless Chrome and asserts
 * what a visitor would see.
 *
 *   node scripts/browser-test.mjs [--only <substring>] [--cpu <rate>]
 *
 * `RAGELAYER_CHROME_PATH` selects the browser. Exits non-zero if any check fails.
 */

import { evaluate, launchChrome, startStaticServer, waitFor } from "./lib/browser.mjs";

const filter = readFlag("--only", "");

/**
 * Rasterizing a cold page is the slowest thing this suite does, and it is the
 * one wait whose budget has to survive a loaded shared runner. Generous on
 * purpose: a timeout here should mean the capture is broken, not that the
 * machine was busy.
 */
const CAPTURE_TIMEOUT_MS = 60_000;

function readFlag(name, fallback) {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

/**
 * Poll a page-side expression until it is true. The equivalent of `waitFor`
 * from lib/browser.mjs for checks that only receive `run`. Failing here as a
 * timeout rather than as a wrong value keeps a slow machine distinguishable
 * from a broken one.
 */
function until(run, expression, label, timeoutMs) {
  return waitUntil(() => run(expression), label, timeoutMs);
}

async function waitUntil(predicate, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`timed out after ${timeoutMs}ms waiting for ${label}`);
}

/**
 * Injected into the demo page once. Tools are driven through real
 * `PointerEvent`s on the engine's own container so the whole input path —
 * pointer capture, primary-pointer gating, coordinate translation — is
 * exercised rather than bypassed.
 */
const HARNESS = `
window.__dd = {
  engine: window.engine,
  frame() {
    return new Promise((resolve) => requestAnimationFrame(() => resolve()));
  },
  async frames(count) {
    for (let i = 0; i < count; i++) await this.frame();
  },
  event(type, x, y, buttons) {
    return new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      composed: true,
      // Document coordinates -> viewport coordinates for the event.
      clientX: x - window.scrollX,
      clientY: y - window.scrollY,
      pointerId: 1,
      isPrimary: true,
      pointerType: 'mouse',
      button: 0,
      buttons,
    });
  },
  async use(toolId, path, holdFrames = 6) {
    this.engine.setTool(toolId);
    await this.frame();
    const points = Array.isArray(path[0]) ? path : [path];
    const container = this.engine.container;
    container.dispatchEvent(this.event('pointerdown', points[0][0], points[0][1], 1));
    await this.frames(holdFrames);
    for (let i = 1; i < points.length; i++) {
      container.dispatchEvent(this.event('pointermove', points[i][0], points[i][1], 1));
      await this.frames(holdFrames);
    }
    const last = points[points.length - 1];
    window.dispatchEvent(this.event('pointerup', last[0], last[1], 0));
    await this.frames(2);
  },
  damage(x, y, radius, samples = 20) {
    let gone = 0;
    let total = 0;
    for (let i = 0; i < samples; i++) {
      const angle = (i / samples) * Math.PI * 2;
      for (const scale of [0, 0.4, 0.8, 1]) {
        total++;
        if (this.engine.pageOpacityAt(x + Math.cos(angle) * radius * scale, y + Math.sin(angle) * radius * scale) < 0.3) gone++;
      }
    }
    return gone / total;
  },
  pageDamage(step = 24) {
    let gone = 0;
    let total = 0;
    for (let y = step; y < this.engine.height; y += step) {
      for (let x = step; x < this.engine.width; x += step) {
        total++;
        if (this.engine.pageOpacityAt(x, y) < 0.3) gone++;
      }
    }
    return gone / total;
  },
};
true;
`;

let avatarFetches = 0;
let releaseImage;
function sendImage(response, fill) {
  response.writeHead(200, { "Content-Type": "image/svg+xml" });
  response.end(
    `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect width="20" height="20" fill="${fill}"/></svg>`,
  );
}

// Count the rasterizer's fetches separately from <img> loads by the page and its clone.
const imageFetches = { red: 0, blue: 0, cyan: 0 };
let heldImages = 0;
let canceledImages = 0;
let pendingFont;
let pendingHost;
let fontFetches = 0;
function snapshotImage(request, response) {
  const url = new URL(request.url, "http://localhost");
  if (url.pathname === "/poster.svg") {
    const color = request.headers["x-account"] === "lime" ? "lime" : "red";
    const fill = url.searchParams.get("id") === "1" ? "blue" : color;
    response.writeHead(200, { "Cache-Control": "no-store", "Content-Type": "image/svg+xml" });
    response.end(
      `<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="${fill}"/></svg>`,
    );
    return true;
  }
  if (url.pathname === "/pending-host") {
    pendingHost = response;
    return true;
  }
  if (url.pathname === "/pending.woff2") {
    response.writeHead(200, { "Cache-Control": "no-store", "Content-Type": "font/woff2" });
    if (++fontFetches === 1) pendingFont = response;
    else response.end("probe");
    return true;
  }
  if (url.pathname === "/pending-image") {
    // Hold only the first capture's requests. The page, clone and reopen load normally.
    response.setHeader("Cache-Control", "no-store");
    if (request.headers["sec-fetch-dest"] === "empty" && heldImages < 2) {
      heldImages++;
      response.once("close", () => {
        if (!response.writableEnded) canceledImages++;
      });
      return true;
    }
    response.writeHead(200, { "Content-Type": "image/svg+xml" });
    response.end('<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"/>');
    return true;
  }
  if (url.pathname !== "/snapshot-image") return false;
  const color = url.searchParams.get("color");
  if (color === "avatar" || color === "slow") {
    const fetching = request.headers["sec-fetch-dest"] === "empty";
    if (fetching && color === "avatar") avatarFetches++;
    if (fetching && color === "slow") releaseImage = () => sendImage(response, "gray");
    else sendImage(response, avatarFetches <= 1 ? "red" : "blue");
    return true;
  }
  if (!Object.hasOwn(imageFetches, color)) return false;
  if (request.headers["sec-fetch-dest"] === "empty") {
    imageFetches[color]++;
    if (color === "red" && imageFetches.red === 1) {
      response.writeHead(404, { "Cache-Control": "no-store" });
      response.end();
      return true;
    }
  }
  // Red changes on reopen, blue has no cache policy, cyan requires validation.
  if (color === "red") response.setHeader("Cache-Control", "no-store");
  if (color === "cyan") {
    response.setHeader("Cache-Control", "max-age=0, must-revalidate");
    response.setHeader("ETag", '"cyan"');
    if (request.headers["if-none-match"] === '"cyan"') {
      response.writeHead(304);
      response.end();
      return true;
    }
  }
  let fill = color;
  if (color === "red" && imageFetches.red >= 3) fill = "lime";
  if (color === "blue" && imageFetches.blue >= 3) {
    fill = imageFetches.blue === 3 ? "yellow" : "magenta";
  }
  sendImage(response, fill);
  return true;
}

const checks = [
  {
    name: "disposing a snapshot cancels images and CSS but preserves font and host requests",
    async run(run) {
      try {
        await run(`(async () => {
          const frame = window.pendingFrame = document.createElement('iframe');
          // No glyphs, so only the rasterizer downloads the font. Keep that capture
          // separate so the first engine can reach image embedding at the same time.
          frame.srcdoc = '<!doctype html><style>@font-face{font-family:Probe;src:url(/pending.woff2)}</style>' +
            '<aside style="font-family:Probe"></aside><main><img src="/pending-image?img">' +
            '<div style="background:url(/pending-image?css);height:20px"></div></main>' +
            '<script type="module">import { ContentLayer, RageLayerEngine, defaultCaptureFilter } from "/dist/index.js";' +
            'window.fontLayer = new ContentLayer();' +
            'window.openLayer = contentRoot => new RageLayerEngine({ contentRoot, captureMode: "snapshot", surface: false,' +
            'captureFilter: node => defaultCaptureFilter(node), onError: e => console.error(e.scope) });</script>';
          const loaded = new Promise(resolve => frame.onload = resolve);
          document.documentElement.append(frame);
          await loaded;
          const w = frame.contentWindow;
          w.console.warn = message => console.error(message);
          // Check the actual embedded bytes. A canceled font cached as an empty
          // placeholder would also skip the second download.
          const serialize = w.XMLSerializer.prototype.serializeToString;
          w.embedded = false;
          w.serialized = 0;
          w.XMLSerializer.prototype.serializeToString = function(node) {
            const xml = serialize.call(this, node);
            w.serialized++;
            w.embedded ||= xml.includes('base64,' + btoa('probe'));
            return xml;
          };
          w.host = w.fetch('/pending-host').then(response => response.text());
          w.fontReady = w.fontLayer.capture(w.document.querySelector('aside'), 20, 20, () => true);
          w.layer = w.openLayer(w.document.querySelector('main'));
          w.ready = w.layer.whenReady().catch(error => error.name);
        })()`);
        await waitUntil(
          () => heldImages === 2 && pendingHost && pendingFont,
          "concurrent image, CSS, font and host requests",
        );
        await run(
          "pendingFrame.contentWindow.layer.dispose(); pendingFrame.contentWindow.fontLayer.dispose()",
        );
        await waitUntil(() => canceledImages === 2, "both image requests to disconnect");
        assert(!pendingHost.destroyed && !pendingFont.destroyed, "unrelated request disconnected");
        pendingHost.end("ok");
        pendingFont.end("probe");
        const status = await run(`(async () => {
          const w = pendingFrame.contentWindow;
          await w.fontReady;
          const reopened = w.openLayer();
          try {
            const mode = await reopened.whenReady(AbortSignal.timeout(${CAPTURE_TIMEOUT_MS}));
            return { first: await w.ready, mode, host: await w.host, embedded: w.embedded, serialized: w.serialized };
          } finally {
            reopened.dispose();
          }
        })()`);
        assert(
          status.first === "AbortError" && status.mode === "snapshot" && status.serialized === 1,
          `only the reopened snapshot should serialize, got ${JSON.stringify(status)}`,
        );
        assert(status.host === "ok", "host fetch did not complete");
        assert(
          status.embedded && fontFetches === 1,
          "reopen did not reuse the original font bytes",
        );
      } finally {
        for (const response of [pendingHost, pendingFont]) {
          if (response && !response.writableEnded) response.destroy();
        }
        await run("window.pendingFrame?.remove(); delete window.pendingFrame");
      }
    },
  },
  {
    name: "snapshot images share a fetch per URL, retry failures and keep query variants distinct",
    async run(run) {
      const captures = await run(`(async () => {
        const frame = document.createElement('iframe');
        // Keep the fixture out of the demo's flow so it cannot resize the page and trigger recapture.
        frame.style.position = 'fixed';
        frame.srcdoc = '<!doctype html><style>body{margin:0;display:flex}</style>' +
          '<img src="/snapshot-image?color=red">'.repeat(2) +
          '<img src="/snapshot-image?color=blue"><img src="/snapshot-image?color=cyan">' +
          '<script type="module">import { RageLayerEngine } from "/dist/index.js";' +
          'window.Engine = RageLayerEngine;</script>';
        const loaded = new Promise(resolve => frame.onload = resolve);
        document.documentElement.append(frame);
        try {
          await loaded;
          const captures = [];
          for (let i = 0; i < 5; i++) {
            // A host can replace an avatar or reload the same element at the same URL.
            if (i >= 3) {
              const original = frame.contentDocument.images[2];
              const image = i === 3 ? new frame.contentWindow.Image() : original;
              if (image !== original) original.replaceWith(image);
              // Host handlers can hide same-URL reloads from later load listeners.
              const loaded = new Promise((resolve, reject) => {
                const intercept = event => {
                  if (event.target !== image) return;
                  frame.contentDocument.removeEventListener('load', intercept, true);
                  event.stopImmediatePropagation();
                  resolve();
                };
                frame.contentDocument.addEventListener('load', intercept, true);
                image.onerror = reject;
              });
              image.src = original.src;
              await loaded;
            }
            const engine = new frame.contentWindow.Engine({ captureMode: 'snapshot', surface: false });
            try {
              const status = await engine.whenReady(AbortSignal.timeout(${CAPTURE_TIMEOUT_MS}));
              const layer = engine.content;
              captures.push(layer ? [10, 30, 50, 70].map(x =>
                [...layer.ctx.getImageData(x * layer.dpr, 10 * layer.dpr, 1, 1).data].join()
              ) : status);
            } finally {
              engine.dispose();
            }
          }
          return captures;
        } finally {
          frame.remove();
        }
      })()`);
      const pixels = (color, avatar) => [color, color, avatar, "0,255,255,255"];
      const expected = [
        "idle",
        pixels("255,0,0,255", "0,0,255,255"),
        pixels("0,255,0,255", "0,0,255,255"),
        pixels("0,255,0,255", "255,255,0,255"),
        pixels("0,255,0,255", "255,0,255,255"),
      ];
      assert(
        JSON.stringify(captures) === JSON.stringify(expected),
        `unexpected snapshot results ${JSON.stringify(captures)}`,
      );
      assert(
        imageFetches.red === 5 && imageFetches.blue === 4 && imageFetches.cyan === 5,
        `only the unchanged blue image should be reused, got ${JSON.stringify(imageFetches)}`,
      );
    },
  },
  {
    name: "snapshot images from a late capture cannot overwrite a newer avatar",
    async run(run) {
      try {
        await run(`(async () => {
          const { ContentLayer } = await import('/dist/index.js');
          const root = document.createElement('div');
          root.style.cssText = 'width:40px;height:20px;display:flex;visibility:visible';
          root.innerHTML = '<img src="/snapshot-image?color=avatar"><img src="/snapshot-image?color=slow">';
          __dd.avatar = { root };
          document.body.append(root);
          await Promise.all([...root.children].map(img => img.decode()));
          const capture = async () => {
            const layer = new ContentLayer();
            try {
              await layer.capture(root, 40, 20, () => true);
              return [...layer.ctx.getImageData(10 * layer.dpr, 10 * layer.dpr, 1, 1).data].join();
            } finally {
              layer.dispose();
            }
          };
          __dd.avatar.capture = capture;
          __dd.avatar.first = capture();
        })()`);
        // Hold the other image while the same avatar URL starts serving a new account.
        await waitUntil(() => releaseImage && avatarFetches === 1, "the first image requests");
        const newer = await run("__dd.avatar.root.lastChild.remove(); __dd.avatar.capture()");
        releaseImage();
        releaseImage = undefined;
        const older = await run("__dd.avatar.first");
        const reopened = await run("__dd.avatar.capture()");
        assert(
          older === "255,0,0,255" && newer === "0,0,255,255",
          `unexpected avatars ${older}, ${newer}`,
        );
        assert(
          reopened === newer && avatarFetches === 2,
          `reopened ${reopened} after ${avatarFetches} fetches`,
        );
      } finally {
        releaseImage?.();
        await run("__dd.avatar?.root.remove(); delete __dd.avatar");
      }
    },
  },
  {
    name: "snapshot video posters bound requests, abort siblings and refresh on reopen",
    async run(run) {
      const result = await run(`(async () => {
        const frame = document.createElement('iframe');
        frame.style.position = 'fixed';
        frame.srcdoc = '<!doctype html><style>body{margin:0}main{display:flex}video{flex:none;width:8px;height:8px}</style>' +
          '<main></main><script type="module">import * as api from "/dist/index.js";window.api=api;</script>';
        const loaded = new Promise(resolve => frame.onload = resolve);
        document.documentElement.append(frame);
        try {
          await loaded;
          const w = frame.contentWindow;
          const root = w.document.querySelector('main');
          for (let i = 0; i < 34; i++) {
            const video = w.document.createElement('video');
            video.preload = 'none';
            video.poster = '/poster.svg?id=' + (i % 32);
            root.append(video);
          }
          const skipped = root.firstChild.cloneNode();
          skipped.poster = '/poster.svg?id=ignored';
          skipped.setAttribute('data-ragelayer-ignore', '');
          root.prepend(skipped);
          const unhandled = [];
          w.onunhandledrejection = e => unhandled.push(String(e.reason));
          const decode = w.HTMLImageElement.prototype.decode;
          const src = Object.getOwnPropertyDescriptor(w.HTMLImageElement.prototype, 'src');
          const read = w.FileReader.prototype.readAsDataURL;
          async function capture(mode, stopAt) {
            let requests = 0, canceled = 0;
            let pendingRead;
            const errors = [];
            if (mode === 'late') {
              // A body already handed to FileReader can finish after fetch was aborted.
              let reads = 0, disposed = false;
              w.FileReader.prototype.readAsDataURL = function(blob) {
                if (++reads === stopAt) {
                  pendingRead = new Promise(resolve => this.addEventListener('loadend', resolve, { once: true }));
                  disposed = true;
                  engine.dispose();
                }
                return read.call(this, blob);
              };
              Object.defineProperty(w.HTMLImageElement.prototype, 'src', {
                ...src, set(value) {
                  if (disposed) errors.push('poster assigned after disposal');
                  src.set.call(this, value);
                },
              });
            }
            w.HTMLImageElement.prototype.decode = mode === 'decode'
              ? () => Promise.reject(new Error('poster decode failed')) : decode;
            // Count starts before HTTP connection limits. After one success, hold
            // the whole batch except the failure, including earlier siblings.
            w.fetch = (url, { signal }) => {
              requests++;
              if (mode === 'empty') {
                if (url !== root.children[2].poster) errors.push('unexpected poster');
                return Promise.reject(new Error('empty poster'));
              }
              if (mode === 'fail' && requests === stopAt) return Promise.reject(new Error('offline'));
              if (mode === 'sync' && requests === stopAt) engine.dispose();
              if (mode === 'dispose' && requests === stopAt) setTimeout(() => engine.dispose());
              if ((mode === 'dispose' && requests >= stopAt) || (mode === 'fail' && requests > 1)) {
                return new Promise((_, reject) => signal.addEventListener('abort', () => {
                  canceled++;
                  reject(signal.reason);
                }, {once:true}));
              }
              return fetch(url, { signal, headers: { 'X-Account': mode } });
            };
            const engine = new w.api.RageLayerEngine({
              contentRoot: root, captureMode: 'snapshot', surface: false, onError: e => errors.push(e.scope),
            });
            try {
              const status = await engine.whenReady(AbortSignal.timeout(${CAPTURE_TIMEOUT_MS})).catch(e => e.name);
              await pendingRead;
              await new Promise(resolve => setTimeout(resolve));
              const layer = engine.content;
              const pixels = layer && [0, 1, 32, 33].map(i =>
                [...layer.ctx.getImageData((8*i+4)*layer.dpr, 4*layer.dpr, 1, 1).data].join()
              );
              return [status, requests, canceled, errors, pixels];
            } finally {
              w.FileReader.prototype.readAsDataURL = read;
              Object.defineProperty(w.HTMLImageElement.prototype, 'src', src);
              engine.dispose();
            }
          }
          const results = [
            await capture('dispose', 1), await capture('dispose', 2),
            await capture('sync', 2), await capture('late', 2),
            await capture('fail', 1), await capture('fail', 2), await capture('fail', 9),
            await capture('decode'), await capture('red'), await capture('lime'),
          ];
          // Simulate a second poster origin without making native video requests to it.
          // A batch must stop before the new origin, which must then succeed alone.
          for (const index of [6, 2]) {
            const video = root.children[index];
            Object.defineProperty(video, 'poster', { configurable: true, value: 'https://cdn.invalid/poster.svg' });
            results.push(await capture('fail', 2));
            delete video.poster;
          }
          // Selected media goes through drawImage. An empty poster still takes
          // the serial path and stops cloning before the following gallery.
          root.children[1].src = '/clip.mp4';
          root.children[2].poster = '';
          await new Promise(resolve => setTimeout(resolve));
          if (!root.children[1].currentSrc) throw new Error('media source was not selected');
          return [...results, await capture('empty'), unhandled];
        } finally {
          frame.remove();
        }
      })()`);
      const pixels = (color) => [color, "0,0,255,255", color, "0,0,255,255"];
      const expected = [
        ["AbortError", 1, 1, [], null],
        ["AbortError", 9, 8, [], null],
        ["AbortError", 2, 0, [], null],
        ["AbortError", 9, 0, [], null],
        ["idle", 1, 0, ["capture"], null],
        ["idle", 9, 7, ["capture"], null],
        ["idle", 9, 7, ["capture"], null],
        ["idle", 1, 0, ["capture"], null],
        ["snapshot", 32, 0, [], pixels("255,0,0,255")],
        ["snapshot", 32, 0, [], pixels("0,255,0,255")],
        ["idle", 5, 3, ["capture"], null],
        ["idle", 2, 0, ["capture"], null],
        ["idle", 1, 0, ["capture"], null],
        [],
      ];
      assert(
        JSON.stringify(result) === JSON.stringify(expected),
        `poster results ${JSON.stringify(result)}`,
      );
    },
  },
  {
    name: "the live DOM is captured into a destructible surface",
    async run(run) {
      const status = await run(`__dd.engine.whenReady(AbortSignal.timeout(${CAPTURE_TIMEOUT_MS}))`);
      console.log(`       capture mode: ${status}`);
      if (await run("typeof CanvasRenderingContext2D.prototype.drawElementImage === 'function'")) {
        assert(status === "live", `live capture fell back to ${status}`);
        const blockedFocus = await run(`(() => {
          const mirror = document.querySelector('canvas[content="drawable"] > [drawable]');
          if (!mirror) return false;
          const button = document.createElement('button');
          mirror.appendChild(button);
          try {
            button.focus({ preventScroll: true });
            return document.activeElement !== button;
          } finally {
            button.remove();
          }
        })()`);
        assert(blockedFocus, "the live mirror accepted keyboard focus");
        // A solid backdrop alone can pass the opacity test below. Check that
        // changing the mounted mirror actually changes its rasterized pixels.
        const drawn = await run(`(async () => {
          // Hiding the original page can invalidate the first clone. Refresh
          // before attaching the marker so it survives subsequent redraws.
          await __dd.engine.refreshContent();
          const mirror = document.querySelector('canvas[content="drawable"] > [drawable]');
          if (!mirror) return false;
          const host = mirror.parentElement;
          if (!host.requestPaint || !("onpaint" in host)) return true;
          const ctx = host.getContext('2d');
          const marker = document.createElement('div');
          marker.style.cssText = 'position:absolute;inset:0;width:80px;height:80px;z-index:2147483647';
          mirror.appendChild(marker);
          try {
            for (const color of ['#ff0000', '#00ff00']) {
              marker.style.background = color;
              const red = color === '#ff0000';
              // A cold page can take longer than a few frames to paint once.
              const deadline = performance.now() + 5000;
              for (;;) {
                await __dd.frames(3);
                await __dd.engine.refreshContent();
                const pixel = ctx.getImageData(32, 32, 1, 1).data;
                if (pixel[red ? 0 : 1] >= 250 && pixel[red ? 1 : 0] <= 5 && pixel[2] <= 5) break;
                if (performance.now() > deadline) return false;
              }
            }
            return true;
          } finally {
            marker.remove();
            await __dd.frames(3);
            await __dd.engine.refreshContent();
          }
        })()`);
        assert(drawn, "drawable mirror did not repaint the test marker");
      }
      assert(
        status === "snapshot" || status === "live",
        `capture status was "${status}", expected "snapshot" or "live"`,
      );
      assert(await run("Boolean(__dd.engine.content)"), "no content layer after capture");
      assert(
        await run("__dd.engine.pageOpacityAt(400, 400) === 1"),
        "the freshly captured page is not solid",
      );
    },
  },
  {
    name: "the real DOM is hidden behind the captured copy",
    async run(run) {
      // Snapshot mode hides the page with `visibility` so layout and scrolling
      // survive; hiding it with `display` would collapse the document.
      assert(
        await run("getComputedStyle(document.querySelector('main')).visibility === 'hidden'"),
        "the captured root is still visible under the snapshot",
      );
      assert(
        await run("document.documentElement.scrollHeight > window.innerHeight"),
        "the document collapsed when the page was hidden",
      );
    },
  },
  {
    name: "returning with Back keeps the real page behind the wreckage hidden",
    async run(run) {
      const state = await run(`(() => {
        const read = () => ({
          page: getComputedStyle(document.querySelector('main')).visibility,
          backdrop: getComputedStyle(__dd.engine.overlay.voidLayer).display,
        });
        const before = read();
        window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
        const away = read();
        window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
        return { before, away, back: read() };
      })()`);
      assert(state.away.page === "visible", "leaving did not put the real page back");
      assert(
        JSON.stringify(state.back) === JSON.stringify(state.before),
        `the session came back as ${JSON.stringify(state.back)}`,
      );
    },
  },
  {
    name: "the WebGL2 surface shader is driving the page",
    async run(run) {
      // This is the whole reason the content canvas is demoted to a texture;
      // if it silently fell back, tears would be flat alpha cutouts.
      assert(await run("__dd.engine.content.shaded"), "surface shading is not active");
      assert(
        await run("__dd.engine.content.canvas instanceof HTMLCanvasElement"),
        "no presented canvas",
      );
    },
  },
  {
    name: "the demo starts with every tool on the bar",
    async run(run) {
      const result = await run(`(() => ({
        toolButtons: document.querySelectorAll('#rl-bar button[aria-pressed]').length,
        registered: __dd.engine.getTools().length,
        pickers: document.querySelectorAll('#rl-bar select').length,
        guide: document.querySelector('#rl-guide')?.textContent ?? '',
      }))()`);

      assert(result.toolButtons === 15, `the first run exposed ${result.toolButtons} tools`);
      assert(
        result.registered === result.toolButtons,
        `${result.registered} tools are registered but ${result.toolButtons} have buttons`,
      );
      assert(result.pickers === 0, "the toolbar still hides tools behind a picker");
      assert(result.guide.includes("Pick a tool"), "the initial guide did not invite a choice");
      assert(result.guide.includes("all 15"), "the initial guide did not explain its scope");
    },
  },
  {
    name: "a settled selected tool lets the engine frame loop sleep",
    async run(run) {
      const result = await run(`(async () => {
        __dd.engine.clear();
        __dd.engine.setTool('hammer');
        __dd.engine.container.dispatchEvent(new PointerEvent('pointermove', {
          clientX: 320,
          clientY: 320,
          pointerId: 1,
          isPrimary: true,
        }));
        let engineFrames = 0;
        const original = __dd.engine.frame;
        __dd.engine.frame = (now) => {
          engineFrames++;
          return original(now);
        };
        // Wait for the loop to genuinely sleep rather than draining for a
        // fixed 250ms. The frame that clear/setTool/the first move requested
        // captured the pre-patch engine.frame when it was scheduled; on a slow
        // machine it can still be pending after any fixed budget, and the
        // second move then coalesces into that callback — the engine presents
        // the move correctly, but the counter never sees it and this check
        // reports a wedge that does not exist. No scheduled frame and a parked
        // frame clock mean the next wake must schedule the patched frame.
        const settleDeadline = performance.now() + 10000;
        while (
          (__dd.engine.raf !== 0 || !__dd.engine.frameClockSleeping) &&
          performance.now() < settleDeadline
        ) {
          await new Promise((resolve) => setTimeout(resolve, 16));
        }
        if (__dd.engine.raf !== 0 || !__dd.engine.frameClockSleeping) {
          return { settled: false };
        }
        const beforeMove = engineFrames;
        __dd.engine.container.dispatchEvent(new PointerEvent('pointermove', {
          clientX: 420,
          clientY: 320,
          pointerId: 1,
          isPrimary: true,
        }));
        // Wait for the redraw the move should request instead of assuming it
        // lands inside a fixed budget: the claim is that a move schedules a
        // frame, not that a loaded machine services it within 80ms.
        const moveDeadline = performance.now() + 2000;
        while (engineFrames === beforeMove && performance.now() < moveDeadline) {
          await new Promise((resolve) => setTimeout(resolve, 16));
        }
        const moveFrames = engineFrames - beforeMove;
        const settledAt = engineFrames;
        await new Promise((resolve) => setTimeout(resolve, 300));
        return {
          settled: true,
          moveFrames,
          idleFrames: engineFrames - settledAt,
          pointerX: __dd.engine.pointer.x,
          visibility: document.visibilityState,
          paused: __dd.engine.paused,
        };
      })()`);

      assert(result.settled, "the frame loop never slept after clear and tool selection");
      assert(result.pointerX === 420, "the on-demand pointer update was lost");
      assert(
        result.moveFrames >= 1,
        `pointer movement did not request a tool-art frame (visibility ${result.visibility}, paused ${result.paused})`,
      );
      assert(
        result.idleFrames <= 1,
        `the visible idle tool still rendered ${result.idleFrames} frames in 300ms`,
      );
    },
  },
  {
    name: "a settled held Hammer sleeps and wakes on movement and release",
    async run(run) {
      const result = await run(`(async () => {
        const { RageLayerEngine } = await import('/dist/engine/index.js');
        const { hammer } = await import('/dist/tools/index.js');
        const engine = new RageLayerEngine({
          captureContent: false, physics: false, history: true, quality: 'high'
        });
        const send = (type, x) => engine.container.dispatchEvent(
          __dd.event(type, x, 320, type === 'pointerup' ? 0 : 1)
        );
        const settle = async () => {
          const deadline = performance.now() + 10000;
          while (engine.raf || !engine.frameClockSleeping) {
            if (performance.now() > deadline) throw Error('Hammer never slept');
            await __dd.frame();
          }
        };
        try {
          engine.registerTool(hammer);
          engine.setTool(hammer.id);
          send('pointerdown', 320);
          await settle();
          const heldAt = engine.lastTime;
          await __dd.frames(6);
          const slept = engine.pointerDown && engine.lastTime === heldAt;
          send('pointermove', 460);
          await settle();
          const moved = engine.lastTime > heldAt && engine.pointer.x === 460;
          await __dd.frames(6);
          const beforeUp = engine.lastTime;
          send('pointerup', 460);
          const released = !engine.pointerDown && engine.pointerInput.artUpAt * 1000 > beforeUp;
          await settle();
          return { slept, moved, released, history: engine.undo() && engine.redo() };
        } finally {
          engine.dispose();
        }
      })()`);
      assert(result.slept, "a held Hammer kept rendering after it settled");
      assert(result.moved, "the sleeping Hammer did not follow a held move");
      assert(result.released, "release used the old sleeping clock");
      assert(result.history, "the settled strike did not survive undo and redo");
    },
  },
  {
    name: "the post-processing chain compiles and runs",
    async run(run) {
      await run("__dd.use('flamethrower', [500, 500], 12)");
      await run("__dd.frames(20)");

      assert(
        await run("__dd.engine.performanceSnapshot.frames > 0"),
        "no frames were rendered under load",
      );
      assert(
        await run("__dd.engine.performanceSnapshot.breakdown.postFXMs >= 0"),
        "post-FX was never measured, so the chain never ran",
      );
      assert(
        await run("['high','balanced','low'].includes(__dd.engine.performanceSnapshot.quality)"),
        "no quality tier reported",
      );
    },
  },
  {
    name: "a lost surface context presents the 2D page, then recovers the shader",
    async run(run) {
      await run("__dd.engine.clear(); __dd.frames(2)");
      assert(await run("__dd.engine.content.shaded"), "surface shading was not active");
      await run(`(() => {
        const gl = __dd.engine.content.canvas.getContext('webgl2');
        const mask = __dd.engine.content.renderer.textMask ?? document.createElement('canvas');
        __dd.engine.content.setTextMask(mask);
        window.__ddGL = { gl, mask, canvas: gl.canvas, ext: gl.getExtension('WEBGL_lose_context'),
          hasText() {
            const program = gl.getParameter(gl.CURRENT_PROGRAM);
            return gl.getUniform(program, gl.getUniformLocation(program, 'uHasText'));
          }
        };
        __ddGL.ext.loseContext();
      })()`);
      await run("__dd.frames(3)");
      await run("__dd.use('gun', [400, 400], 8)");
      const lost = await run(`(() => {
        const content = __dd.engine.content;
        const shown = content.canvas;
        const ctx = shown.getContext('2d');
        const s = shown.width / content.width;
        const alpha = (x, y) => ctx?.getImageData(x * s, y * s, 1, 1).data[3];
        return { shaded: content.shaded, shown: shown.isConnected, dead: __ddGL.canvas.isConnected,
          hole: alpha(400, 400), page: alpha(250, 250) };
      })()`);
      assert(!lost.shaded, "the renderer still claims to shade a lost context");
      assert(lost.shown && !lost.dead, "the lost WebGL canvas is still the mounted page");
      assert(lost.hole === 0 && lost.page === 255, `2D fallback pixels ${JSON.stringify(lost)}`);

      await run("__dd.engine.content.setTextMask(null); __ddGL.ext.restoreContext()");
      await until(run, "__dd.engine.content.shaded", "the surface shader to come back", 5000);
      const back = await run(`(() => {
        const { gl, canvas } = __ddGL;
        const content = __dd.engine.content;
        const s = canvas.width / content.width;
        const alpha = (x, y) => {
          const px = new Uint8Array(4);
          gl.readPixels(x * s, canvas.height - 1 - y * s, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
          return px[3];
        };
        return { shown: canvas.isConnected, fallback: content.surface.isConnected,
          hole: alpha(400, 400), page: alpha(250, 250) };
      })()`);
      assert((await run("__ddGL.hasText()")) === 0, "restored a mask cleared during fallback");

      // Install a replacement during a second loss and check the restored shader.
      await run(
        "__ddGL.ext = __ddGL.gl.getExtension('WEBGL_lose_context'); __ddGL.ext.loseContext()",
      );
      await until(run, "!__ddGL.canvas.isConnected", "the second surface loss", 5000);
      await run("__dd.engine.content.setTextMask(__ddGL.mask); __ddGL.ext.restoreContext()");
      await until(run, "__dd.engine.content.shaded", "the second surface restore", 5000);
      assert((await run("__ddGL.hasText()")) === 1, "lost a mask installed during fallback");
      await run("delete window.__ddGL");
      assert(back.shown && !back.fallback, "the restored shader canvas was not remounted");
      // A hole may show the slab's cut side (alpha 0.94), never intact page.
      assert(back.hole < 250 && back.page === 255, `restored shader ${JSON.stringify(back)}`);
    },
  },
  {
    name: "a stationary laser keeps the moving heat pass pixel-identical to a full draw",
    async run(run) {
      const result = await run(`(async () => {
        const { RageLayerEngine, laserCutter } = await import('/dist/index.js');
        const engine = new RageLayerEngine({
          target: document.documentElement, quality: 'high', captureContent: false,
          soundEnabled: false, toolScale: 1.375, effectsPixelRatio: 1.25,
        });
        try {
          engine.registerTool(laserCutter);
          engine.setTool(laserCutter.id);
          engine.container.dispatchEvent(__dd.event('pointerdown', 6.25, 40.5, 1));
          await __dd.frames(5);
          const post = engine.postfx;
          const gl = post.gl;
          function pixels() {
            const bytes = new Uint8Array(post.w * post.h * 4);
            gl.readPixels(0, 0, post.w, post.h, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
            return new Uint32Array(bytes.buffer);
          }
          let source = 0, heat = 0, clips = 0;
          const upload = gl.texSubImage2D;
          gl.texSubImage2D = function(...args) {
            if (args.at(-1) === engine.overlay.fxCanvas) source++;
            if (args.at(-1) === engine.heatCanvas) heat++;
            return upload.apply(this, args);
          };
          const clip = gl.scissor;
          gl.scissor = function(...args) {
            clips++;
            return clip.apply(this, args);
          };
          engine.render();
          const fast = pixels();
          const counts = { source, heat, clips };
          const leaked = gl.isEnabled(gl.SCISSOR_TEST);
          // Present the same canvas and timestamp with no bounds, as a snapshot does.
          engine.present(engine.lastTime / 1000);
          const full = pixels();
          // A retained public context can cast shadows beyond the tool.
          const ctx = engine.fxCtx;
          ctx.shadowOffsetX = 350;
          ctx.shadowColor = 'red';
          engine.render();
          const shadow = pixels();
          return { counts, source, clips, leaked, painted: full.some(Boolean),
            match: fast.every((pixel, i) => pixel === full[i]),
            changed: shadow.some((pixel, i) => pixel !== full[i]) };
        } finally {
          engine.dispose();
        }
      })()`);
      const { counts, source, clips, leaked, painted, match, changed } = result;
      assert(painted && match && changed && !leaked, JSON.stringify(result));
      assert(
        counts.source === 1 && counts.heat === 1 && counts.clips === 1,
        JSON.stringify(result),
      );
      assert(source === 3 && clips === 1, JSON.stringify(result));
    },
  },
  {
    name: "a lost post-FX context presents the plain effects canvas",
    async run(run) {
      // Auto quality can start on low on a two-core runner or drop under
      // software GL load. Only high uses post-FX. Keep the demo adaptive.
      await run(`(async () => {
        const { RageLayerEngine, flamethrower } = await import('/dist/index.js');
        // The main capture hides the body. Mount beside it to keep these effects visible.
        const engine = new RageLayerEngine({
          target: document.documentElement, quality: 'high', captureContent: false,
        });
        engine.registerTool(flamethrower);
        window.__ddFX = { ...__dd, engine };
      })()`);
      try {
        const fire = () => run("__ddFX.use('flamethrower', [300, 200], 12)");
        await fire();
        assert(
          await run("__ddFX.engine.postfx?.canvas.isConnected"),
          "the high-quality engine never presented post-FX",
        );
        await run(`(() => {
          const dead = __ddFX.engine.postfx;
          __ddFX.dead = dead;
          __ddFX.ext = dead.canvas.getContext('webgl').getExtension('WEBGL_lose_context');
          __ddFX.ext.loseContext();
        })()`);
        await until(run, "!__ddFX.dead.available", "the context loss event", 5000);
        await fire();
        const state = await run(`({
          dead: __ddFX.dead.canvas.isConnected,
          plain: __ddFX.engine.overlay.fxCanvas.isConnected &&
            getComputedStyle(__ddFX.engine.overlay.fxCanvas).visibility === 'visible',
          enabled: __ddFX.engine.postfxEnabled,
          heat: __ddFX.engine.heatLevel,
        })`);
        assert(!state.dead && state.plain, `effects layer after loss ${JSON.stringify(state)}`);
        assert(!state.enabled && state.heat === 0, "a lost chain still processes heat stamps");

        await run("__ddFX.ext.restoreContext()");
        await until(
          run,
          "__ddFX.engine.postfx !== __ddFX.dead",
          "the lost chain to be retired",
          5000,
        );
        await fire();
        const back = await run(`({
          rebuilt: Boolean(__ddFX.engine.postfx?.available && __ddFX.engine.postfxEnabled),
          shown: __ddFX.engine.postfx?.canvas.isConnected,
          oldGone: !__ddFX.dead.canvas.isConnected,
        })`);
        assert(
          back.rebuilt && back.shown && back.oldGone,
          `post-FX after restore ${JSON.stringify(back)}`,
        );
      } finally {
        await run("__ddFX.engine.dispose(); delete window.__ddFX");
      }
    },
  },
  {
    name: "live reduced motion stops a paused camera and only resumes on a new hit",
    async run(run) {
      const motion = (value) =>
        browser.cdp.send(
          "Emulation.setEmulatedMedia",
          { features: value ? [{ name: "prefers-reduced-motion", value }] : [] },
          browser.sessionId,
        );
      try {
        await motion("no-preference");
        await run(`(async () => {
          const { RageLayerEngine } = await import('/dist/index.js');
          const engine = new RageLayerEngine({ captureContent: false });
          engine.pause();
          window.__motion = engine;
          engine.shake(12, 1, 0);
          engine.overlay.stepShake(0, 0);
        })()`);
        const moving = "__motion.overlay.isShaking";
        const transform = "__motion.container.firstElementChild.style.transform";
        assert(await run(`${moving} && !!${transform}`), "expected an initial camera kick");
        await motion("reduce");
        await run("__dd.frames(3)");
        assert(
          await run(`!${moving} && !${transform}`),
          "camera stayed displaced after Reduce Motion",
        );
        await run("__motion.shake(12)");
        assert(!(await run(moving)), "hit moved the reduced-motion camera");
        await motion("no-preference");
        await run("__dd.frames(3)");
        assert(!(await run(moving)), "old kick replayed after leaving reduced motion");
        await run("__motion.shake(12)");
        assert(await run(moving), "new hit did not move the camera");
      } finally {
        await run("window.__motion?.dispose(); delete window.__motion");
        await motion(null);
      }
    },
  },
  {
    name: "camera shake keeps the document size stable during a strike",
    async run(run) {
      const result = await run(`(async () => {
        const engine = __dd.engine;
        engine.clear();
        await __dd.frames(2);
        const root = document.documentElement;
        const size = () => [root.clientWidth, root.clientHeight, root.scrollWidth, root.scrollHeight];
        const before = size();
        // Stack directional impulses so the kick exceeds the random jitter.
        for (let i = 0; i < 3; i++) engine.shake(12, 1, 0);
        await __dd.frames(1);
        return { before, during: size() };
      })()`);
      assert(
        result.before.every((n, i) => n === result.during[i]),
        `camera shake changed the layout: ${JSON.stringify(result)}`,
      );
    },
  },
  {
    name: "a gunshot punches a hole clean through the page",
    async run(run) {
      await run("__dd.engine.clear(); __dd.frames(2)");
      await run("__dd.use('gun', [400, 400], 8)");

      assert(await run("__dd.damage(400, 400, 14)"), "the page was not perforated");
    },
  },
  {
    name: "the chainsaw cuts a piece out and it falls",
    async run(run) {
      await run("__dd.engine.clear(); __dd.frames(2)");
      const before = await run("__dd.engine.physics.count");

      const loop = await run(`(() => {
        const panel = document.querySelector('.card[style]');
        const rect = panel.getBoundingClientRect();
        const x0 = rect.left + window.scrollX + 36;
        const y0 = rect.top + window.scrollY + 36;
        const x1 = Math.min(rect.right + window.scrollX - 36, x0 + 240);
        const y1 = Math.min(rect.bottom + window.scrollY - 36, y0 + 100);
        return [[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0 + 5]];
      })()`);

      await run(`__dd.use('chainsaw', ${JSON.stringify(loop)}, 4)`);
      await run("__dd.frames(40)");

      assert(
        (await run("__dd.engine.physics.count")) > before,
        "cutting a closed loop dropped no piece out of the page",
      );
    },
  },
  {
    name: "the laser leaves one continuous constant-width kerf",
    async run(run) {
      await run("__dd.engine.clear(); __dd.frames(2)");
      await run("__dd.use('laser-cutter', [[240, 340], [680, 340]], 2)");

      const result = await run(`(() => {
          const gaps = [];
          const tooWide = [];
          for (let x = 242; x <= 678; x += 4) {
            const center = __dd.engine.pageOpacityAt(x, 340);
            const outside = __dd.engine.pageOpacityAt(x, 348);
            if (center >= 0.3) gaps.push([x, center]);
            if (outside < 0.9) tooWide.push([x, outside]);
          }
          return { gaps, tooWide };
        })()`);
      assert(
        result.gaps.length === 0 && result.tooWide.length === 0,
        `the laser path was not a clean kerf: ${result.gaps.length} gaps (${JSON.stringify(result.gaps.slice(0, 4))}), ${result.tooWide.length} wide samples (${JSON.stringify(result.tooWide.slice(0, 4))})`,
      );
    },
  },
  {
    name: "the toolbar explains tools without unnecessary desktop wrapping",
    async run(run, { resize }) {
      const original = await run("({ width: innerWidth, height: innerHeight })");
      try {
        await resize(1440, 900);
        const result = await run(`(() => {
          const bar = document.querySelector('#rl-bar');
          const guide = document.querySelector('#rl-guide');
          const name = document.querySelector('#rl-name');
          const laser = document.querySelector('button[aria-label="Laser Cutter"]');
          laser.dispatchEvent(new PointerEvent('pointerenter', { bubbles: false }));
          return {
            barHeight: bar.getBoundingClientRect().height,
            guide: guide.textContent,
            brandVisible: name.textContent.includes('RageLayer') && name.getBoundingClientRect().width > 0,
            overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
          };
        })()`);
        assert(result.guide.includes("Laser Cutter"), "hovering a tool did not explain it");
        assert(result.guide.includes("clean cut"), "the laser hint does not describe its gesture");
        assert(result.brandVisible, "the toolbar has no visible RageLayer identity");
        assert(result.barHeight <= 70, `the desktop toolbar grew to ${result.barHeight}px tall`);
        assert(!result.overflow, "the toolbar introduced horizontal page overflow");
      } finally {
        await resize(original.width, original.height);
      }
    },
  },
  {
    name: "the toolbar stays understandable and touchable on a phone viewport",
    async run(run, { resize }) {
      const original = await run("({ width: innerWidth, height: innerHeight })");
      try {
        await resize(375, 667);
        await run(
          "new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))",
        );

        const result = await run(`(async () => {
          const bar = document.querySelector('#rl-bar');
          const guide = document.querySelector('#rl-guide');
          const meta = document.querySelector('#rl-meta');
          const name = document.querySelector('#rl-name');
          const laser = document.querySelector('button[aria-label="Laser Cutter"]');
          laser.dispatchEvent(new PointerEvent('pointerdown', {
            bubbles: true,
            pointerType: 'touch',
          }));
          const touchGuide = guide.textContent;
          const controls = [...bar.querySelectorAll('button, select')];
          const last = controls.at(-1);
          last.focus();
          await new Promise((resolve) => requestAnimationFrame(resolve));
          const barRect = bar.getBoundingClientRect();
          const lastRect = last.getBoundingClientRect();
          return {
            overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
            barInsideViewport: barRect.left >= 0 && barRect.right <= innerWidth,
            scrollable: bar.scrollWidth > bar.clientWidth,
            lastControlVisible: lastRect.left >= barRect.left && lastRect.right <= barRect.right,
            minControlWidth: Math.min(...controls.map((control) => control.getBoundingClientRect().width)),
            minControlHeight: Math.min(...controls.map((control) => control.getBoundingClientRect().height)),
            guideFontSize: Number.parseFloat(getComputedStyle(guide).fontSize),
            brandVisible: name.textContent.includes('RageLayer') && name.getBoundingClientRect().width > 0,
            metaInsideViewport: meta.getBoundingClientRect().left >= 0 && meta.getBoundingClientRect().right <= innerWidth,
            touchGuide,
          };
        })()`);

        assert(!result.overflow, "the mobile toolbar widened the document");
        assert(result.barInsideViewport, "the mobile toolbar escaped the viewport");
        assert(result.scrollable, "the full toolset did not become a horizontally scrollable row");
        assert(result.lastControlVisible, "keyboard focus did not reveal an off-screen control");
        assert(result.minControlWidth >= 44, `a control was only ${result.minControlWidth}px wide`);
        assert(
          result.minControlHeight >= 44,
          `a control was only ${result.minControlHeight}px tall`,
        );
        assert(result.guideFontSize >= 14, `the mobile tool guide was ${result.guideFontSize}px`);
        assert(result.brandVisible, "the mobile toolbar has no visible RageLayer identity");
        assert(result.metaInsideViewport, "the RageLayer controls escaped the phone viewport");
        assert(
          result.touchGuide.includes("Laser Cutter"),
          "touch did not reveal the selected tool name",
        );
        assert(result.touchGuide.includes("clean cut"), "touch did not reveal the laser gesture");
      } finally {
        await resize(original.width, original.height);
        // Restoring the viewport can invalidate snapshot geometry and schedule
        // an asynchronous recapture. Do not let the next destructive scenario
        // fire into that transition.
        await run("new Promise((resolve) => setTimeout(resolve, 600))");
        await run("__dd.frames(3)");
      }
    },
  },
  {
    name: "the demo links to the package from outside the destructible page",
    async run(run) {
      const result = await run(`(() => {
        const link = document.querySelector('#rl-get a');
        const box = link.getBoundingClientRect();
        return {
          href: link.href,
          target: link.target,
          rel: link.rel,
          text: link.textContent,
          ignored: Boolean(link.closest('#rl-host[data-ragelayer-ignore]')),
          insideBar: Boolean(link.closest('#rl-bar')),
          reachable: document.elementFromPoint(
            box.left + box.width / 2,
            box.top + box.height / 2,
          ) === link,
          fontSizes: ['#rl-name', '#rl-get a', '#rl-command'].map(
            (selector) => getComputedStyle(document.querySelector(selector)).fontSize,
          ),
        };
      })()`);

      assert(
        result.href === "https://github.com/ParthJadhav/RageLayer",
        `the package link goes to ${result.href}`,
      );
      assert(result.text === "Get RageLayer", `the package link says "${result.text}"`);
      // Leaving in the same tab would throw the visitor's wreckage away.
      assert(result.target === "_blank", "the package link replaces the demo");
      assert(result.rel.includes("noopener"), "the package link hands over the demo window");
      assert(result.ignored, "the package link is part of the destructible page");
      assert(!result.insideBar, "the package link is mixed in with the tools");
      assert(result.reachable, "something covers the package link");
      assert(
        new Set(result.fontSizes).size === 1,
        `the pills beside each other use ${result.fontSizes.join(", ")} text`,
      );
    },
  },
  {
    name: "the install command copies, and says so only when it did",
    async run(run) {
      const copyWith = (clipboard) =>
        run(`(async () => {
          const copied = [];
          const uncaught = [];
          const onUncaught = (event) => uncaught.push(String(event.reason ?? event.message));
          addEventListener('unhandledrejection', onUncaught);
          addEventListener('error', onUncaught);
          getSelection().removeAllRanges();
          Object.defineProperty(navigator, 'clipboard', { configurable: true, value: ${clipboard} });
          try {
            document.querySelector('#rl-get button').click();
            await new Promise((resolve) => setTimeout(resolve, 100));
            return {
              copied,
              uncaught,
              guide: document.querySelector('#rl-guide').textContent,
              announced: document.querySelector('#rl-get [role="status"]').textContent,
              selected: getSelection().toString(),
            };
          } finally {
            delete navigator.clipboard;
            getSelection().removeAllRanges();
            removeEventListener('unhandledrejection', onUncaught);
            removeEventListener('error', onUncaught);
          }
        })()`);

      const success = await copyWith("{ writeText: async (text) => { copied.push(text); } }");
      assert(
        success.copied.join() === "npm install ragelayer",
        `the button copied "${success.copied.join()}"`,
      );
      assert(success.guide.startsWith("Copied"), `a copy showed "${success.guide}"`);
      assert(success.announced.startsWith("Copied"), `a copy announced "${success.announced}"`);

      const blocked = {
        refused: "{ writeText: () => Promise.reject(new Error('denied')) }",
        missing: "undefined",
      };
      for (const [state, clipboard] of Object.entries(blocked)) {
        const failure = await copyWith(clipboard);
        for (const message of [failure.guide, failure.announced]) {
          assert(!message.includes("Copied"), `a ${state} clipboard still claimed "${message}"`);
          assert(message.includes("selected"), `a ${state} clipboard only said "${message}"`);
        }
        assert(
          failure.selected === "npm install ragelayer",
          `a ${state} clipboard left "${failure.selected}" selected`,
        );
        assert(
          failure.uncaught.length === 0,
          `a ${state} clipboard threw ${failure.uncaught.join()}`,
        );
      }
    },
  },
  {
    name: "the package link and install command fit on phones",
    async run(run, { resize }) {
      const original = await run("({ width: innerWidth, height: innerHeight })");
      try {
        for (const [width, height] of [
          [375, 667],
          [320, 568],
        ]) {
          await resize(width, height);
          const result = await run(`(async () => {
            const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
            // The invitation shown before a tool is picked is the tallest guide.
            __dd.engine.setTool(null);
            document.querySelector('#rl-bar button').dispatchEvent(new PointerEvent('pointerleave'));
            await frame();
            await frame();
            scrollTo(0, document.documentElement.scrollHeight);
            await frame();
            const box = (selector) => document.querySelector(selector).getBoundingClientRect();
            const pill = box('#rl-get');
            const targets = [...document.querySelectorAll('#rl-get a, #rl-get button')];
            return {
              overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
              left: pill.left,
              right: pill.right,
              clipped: targets.some((target) => target.scrollWidth > target.clientWidth + 1),
              minHeight: Math.min(...targets.map((target) => target.getBoundingClientRect().height)),
              overlaps: pill.top < box('#rl-meta').bottom || pill.bottom > box('#rl-bar').top,
              footnoteGap: box('#rl-host').top - box('.footnote').bottom,
            };
          })()`);

          assert(!result.overflow, `the page scrolls sideways at ${width}px`);
          assert(
            result.left >= 0 && result.right <= width,
            `the pill spans ${result.left} to ${result.right} at ${width}px`,
          );
          assert(!result.clipped, `the pill cuts its text off at ${width}px`);
          assert(result.minHeight >= 44, `a target is ${result.minHeight}px tall at ${width}px`);
          assert(!result.overlaps, `the pill overlaps the toolbar at ${width}px`);
          assert(
            result.footnoteGap >= 0,
            `the toolbar covers ${-result.footnoteGap}px of the footnote at ${width}px`,
          );
        }
      } finally {
        await run("scrollTo(0, 0)");
        await resize(original.width, original.height);
        // As above: let the recapture settle before the next destructive check.
        await run("new Promise((resolve) => setTimeout(resolve, 600))");
        await run("__dd.frames(3)");
      }
    },
  },
  {
    name: "the runtime exposes one fixed wood surface and no removed tools",
    async run(run) {
      const result = await run(`(() => {
        const labels = [...document.querySelectorAll('#rl-bar button')]
          .map((button) => button.getAttribute('aria-label'));
        return {
          materialAttributes: document.querySelectorAll('[data-ragelayer-material]').length,
          hasMaterialsRegistry: 'materials' in __dd.engine,
          hasMaterialLookup: typeof __dd.engine.materialAt === 'function',
          removedTools: ['Freeze ray', 'Wrecking ball', 'Glitch gun'].filter((name) => labels.includes(name)),
        };
      })()`);

      assert(result.materialAttributes === 0, "the demo still declares material regions");
      assert(!result.hasMaterialsRegistry, "the public material registry still exists");
      assert(!result.hasMaterialLookup, "the public material lookup still exists");
      assert(result.removedTools.length === 0, `removed tools remain: ${result.removedTools}`);
    },
  },
  {
    name: "undo restores destroyed pixels",
    async run(run) {
      await run("__dd.engine.clear(); __dd.engine.clearHistory(); __dd.frames(2)");
      await run("__dd.use('gun', [400, 400], 8)");
      assert(
        (await run("__dd.damage(400, 400, 14)")) > 0,
        "nothing was destroyed, so undo cannot be tested",
      );

      assert(await run("__dd.engine.undo()"), "undo reported failure");
      await run("__dd.frames(3)");

      assert((await run("__dd.damage(400, 400, 14)")) === 0, "undo left destroyed pixels behind");
    },
  },
  {
    name: "repair returns the whole page to pristine",
    async run(run) {
      await run("__dd.engine.clear(); __dd.frames(2)");
      const pristineDamage = await run("__dd.pageDamage()");
      const spots = [
        [300, 300],
        [400, 420],
        [500, 500],
      ];
      await run("__dd.use('gun', [[300, 300], [400, 420], [500, 500]], 10)");
      const damaged = await Promise.all(spots.map(([x, y]) => run(`__dd.damage(${x}, ${y}, 16)`)));
      assert(
        damaged.some((value) => value > 0),
        "the page was not damaged",
      );

      await run("__dd.engine.clear()");
      await run("__dd.frames(3)");

      const repaired = await Promise.all(spots.map(([x, y]) => run(`__dd.damage(${x}, ${y}, 16)`)));
      assert(
        repaired.every((value) => value === 0),
        "repair left holes where the page was shot",
      );
      assert(
        Math.abs((await run("__dd.pageDamage()")) - pristineDamage) < 0.0001,
        "repair did not return the page to its pristine coverage",
      );
    },
  },
  {
    name: "snapshot skips hidden JSON text only with the default filter",
    async run(run) {
      const result = await run(`(async () => {
        const { RageLayerEngine, defaultCaptureFilter } = await import('/dist/index.js');
        const root = document.createElement('div');
        root.style.cssText = 'position:absolute;inset:0 auto auto 0;width:400px;background:white';
        root.id = 'json-fixture';
        root.textContent = 'Customer report';
        const script = document.createElement('script');
        script.type = 'application/json';
        const payload = JSON.stringify({ customers: '<東京> & ✈'.repeat(5000) });
        script.textContent = payload;
        const text = script.firstChild;
        let clones = 0, scripts = 0;
        text.cloneNode = () => { clones++; return Node.prototype.cloneNode.call(text); };
        script.cloneNode = () => { scripts++; return Node.prototype.cloneNode.call(script); };
        root.append(script);
        const style = document.createElement('style');
        document.documentElement.append(root);
        async function capture(captureFilter) {
          const engine = new RageLayerEngine({
            contentRoot: root, captureMode: 'snapshot', captureFilter, surface: false
          });
          try {
            if (await engine.whenReady() !== 'snapshot') throw Error('capture failed');
            return engine.content.ctx.canvas.toDataURL();
          } finally {
            engine.dispose();
          }
        }
        try {
          const image = await capture();
          const hidden = clones;
          const full = await capture(node => defaultCaptureFilter(node));
          const custom = clones - hidden;
          style.textContent = '#json-fixture script {display:block!important;height:40px;overflow:hidden}';
          document.head.append(style);
          await capture();
          return {
            hidden, custom, shown: clones - hidden - custom, scripts, equal: image === full,
            intact: script.firstChild === text && text.data === payload
          };
        } finally {
          style.remove();
          root.remove();
        }
      })()`);
      assert(result.intact && result.equal, `JSON snapshot changed: ${JSON.stringify(result)}`);
      assert(
        result.hidden === 0 && result.custom === 1 && result.shown === 1 && result.scripts === 3,
        `unexpected JSON clones: ${JSON.stringify(result)}`,
      );
    },
  },
  {
    name: "a snapshot of the wreckage can be exported",
    async run(run) {
      const size = await run("__dd.engine.snapshot().then((blob) => (blob ? blob.size : 0))");
      assert(size > 1000, `snapshot blob was ${size} bytes`);

      const type = await run("__dd.engine.snapshot('image/jpeg').then((blob) => blob.type)");
      assert(type === "image/jpeg", `snapshot ignored the requested type, produced "${type}"`);
    },
  },
  {
    name: "a snapshot taken after the frame still contains the fire",
    async run(run) {
      const hot = await run(`(async () => {
        const { RageLayerEngine, flamethrower } = await import('/dist/index.js');
        const engine = new RageLayerEngine({
          target: document.documentElement, quality: 'high', captureContent: false,
        });
        try {
          engine.registerTool(flamethrower);
          await { ...__dd, engine }.use('flamethrower', [300, 200], 12);
          engine.pause();
          // A click or key press arrives in a later task than the last frame.
          await new Promise((resolve) => setTimeout(resolve, 100));
          const image = await createImageBitmap(await engine.snapshot());
          const ctx = new OffscreenCanvas(image.width, image.height).getContext('2d');
          ctx.drawImage(image, 0, 0);
          const { data } = ctx.getImageData(0, 0, image.width, image.height);
          let pixels = 0;
          for (let i = 0; i < data.length; i += 4) if (data[i] > 180 && data[i + 3] > 0) pixels++;
          return { active: engine.postfxActive, pixels };
        } finally {
          engine.dispose();
        }
      })()`);
      assert(hot.active, "post-FX was not presenting, so this checked nothing");
      assert(hot.pixels > 200, `only ${hot.pixels} flame pixels were saved`);
    },
  },
  {
    name: "engine snapshot keeps inherited variables through an internal filter wrapper",
    async run(run) {
      const results = await run(`(async () => {
        const frame = document.createElement('iframe');
        frame.style.position = 'fixed';
        frame.srcdoc = '<!doctype html><style>:root{--ink:red}span{display:block;width:20px;height:20px;background:var(--ink)}</style>' +
          '<main><span></span><b>Omit</b></main>' +
          '<script type="module">import * as api from "/dist/index.js";window.api=api;</script>';
        const loaded = new Promise(resolve => frame.onload = resolve);
        document.documentElement.append(frame);
        try {
          await loaded;
          const { api, document: doc, XMLSerializer } = frame.contentWindow;
          const root = doc.querySelector('main');
          // Simulate the controller pruning nodes around the host's filter.
          // The wrapper must still run, even when the original filter is built in.
          const capture = api.ContentLayer.prototype.capture;
          api.ContentLayer.prototype.capture = function(el, w, h, filter, options) {
            return capture.call(this, el, w, h, node => node !== root.lastChild && filter(node), options);
          };
          const serialize = XMLSerializer.prototype.serializeToString;
          let declarations;
          XMLSerializer.prototype.serializeToString = function(svg) {
            declarations = ['main', 'main span', 'main b'].map(selector =>
              svg.querySelector(selector)?.style.getPropertyValue('--ink') ?? null
            );
            return serialize.call(this, svg);
          };
          async function open(captureFilter) {
            const engine = new api.RageLayerEngine({
              contentRoot: root, captureMode: 'snapshot', captureFilter, surface: false,
            });
            try {
              declarations = null;
              return [await engine.whenReady(), declarations];
            } finally {
              engine.dispose();
            }
          }
          return [await open(), await open(node => api.defaultCaptureFilter(node))];
        } finally {
          frame.remove();
        }
      })()`);
      const expected = [
        ["snapshot", ["red", "", null]],
        ["snapshot", ["red", "red", null]],
      ];
      assert(
        JSON.stringify(results) === JSON.stringify(expected),
        `unexpected wrapped filter declarations ${JSON.stringify(results)}`,
      );
    },
  },
  {
    name: "snapshot inherits matching custom properties only from the captured parent",
    async run(run) {
      const results = await run(`(async () => {
        // Use a fresh module because html-to-image enumerates :root's properties once.
        const frame = document.createElement('iframe');
        frame.srcdoc = '<!doctype html><style>:root{--a:0;--b:0;--c:0;--d:0}main{display:flex}.local{--ink:blue!important}' +
          ':root:not(.changed){--ink:red}.changed{--other:lime}.changed main{--ink:lime}</style>' +
          '<main style="position:relative"><div style="color:var(--ink)!important"></div>' +
          '<div class="local"></div><div style="--ink:var(--absent,red)!important"></div></main>' +
          '<script type="module">import * as api from "/dist/index.js";window.api=api;</script>';
        const loaded = new Promise(resolve => frame.onload = resolve);
        document.documentElement.append(frame);
        try {
          await loaded;
          const { api, document: doc, XMLSerializer } = frame.contentWindow;
          const root = doc.querySelector('main');
          for (const box of root.children) {
            box.innerHTML = '<svg width="20" height="20"><rect width="20" height="20" fill="var(--ink,magenta)"/></svg>';
          }
          const layer = new api.ContentLayer();
          const serialize = XMLSerializer.prototype.serializeToString;
          let copied, lengths, priority;
          const names = ['--a', '--b', '--c', '--d'];
          XMLSerializer.prototype.serializeToString = function(svg) {
            const nodes = [...svg.querySelectorAll('main,main>div')];
            copied = nodes.map(n => n.style.getPropertyValue('--ink'));
            priority = nodes.at(-1).style.getPropertyPriority('--extra');
            lengths = nodes.flatMap(n => names.map(name => n.style.getPropertyValue(name).length));
            return serialize.call(this, svg);
          };
          async function capture(filter = api.defaultCaptureFilter) {
            await layer.capture(root, 60, 20, filter);
            return [copied, ...[10, 30, 50].map(x =>
              layer.ctx.getImageData(x * layer.dpr, 10 * layer.dpr, 1, 1).data.join()
            )];
          }
          try {
            const first = await capture();
            const custom = await capture(node => api.defaultCaptureFilter(node));
            // Even an empty inline variable outside the enumerated root set
            // keeps explicit values. The raw attribute contains no literal "--".
            const last = root.lastElementChild;
            const original = last.getAttribute('style');
            last.setAttribute('style', 'position:relative;\\\\-\\\\-extra:!important');
            const escaped = [await capture(), priority];
            last.setAttribute('style', 'position:relative;--:blue');
            // Some browsers discard the reserved name "--" at parse time.
            const bareDeclared = [...last.style].includes('--');
            const bare = !!(await capture())[0][3] === bareDeclared;
            last.setAttribute('style', original);
            // The cloner indexes values by html-to-image's property list. Swap a
            // name on :root after reading the first child but before its parent.
            // Re-enumerating at this point would write red to the wrong property.
            const sibling = root.children[1];
            sibling.cloneNode = function(deep) {
              doc.documentElement.classList.add('changed');
              return Node.prototype.cloneNode.call(this, deep);
            };
            const changed = await capture();
            doc.documentElement.classList.remove('changed');
            // This stylesheet only appears after the initial scan. The copied
            // selector should still see the first child's explicit declaration.
            root.insertAdjacentHTML('beforeend', '<form hidden><input name="localName"><input name="parentElement"></form>');
            sibling.cloneNode = function(deep) {
              root.lastElementChild.insertAdjacentHTML('beforeend', '<style>div[style*="--ink"] rect{fill:blue!important}</style>');
              return Node.prototype.cloneNode.call(this, deep);
            };
            const inserted = await capture();
            delete sibling.cloneNode;
            const styled = await capture();
            // Two siblings share their values. Clearing a property on the
            // third must leave both earlier siblings and the fallback intact.
            root.lastElementChild.remove();
            doc.head.querySelector('style').textContent += '.reset{--ink:initial}.small{--a:1;--b:1;--c:1;--d:1}';
            root.className = 'reset';
            root.firstElementChild.className = 'local';
            root.lastElementChild.removeAttribute('style');
            const reset = await capture();
            // Exceed the limit partway through replacing the previous sibling's
            // values. Only the prefix read so far belongs to the large node.
            root.innerHTML = '<div class="small"></div><div>Large values</div>';
            for (const name of names) doc.documentElement.style.setProperty(name, 'x'.repeat(510000));
            await capture();
            return [first, custom, escaped, bare, changed, inserted, styled, reset, lengths];
          } finally {
            layer.dispose();
          }
        } finally {
          frame.remove();
        }
      })()`);
      const red = "255,0,0,255";
      const blue = "0,0,255,255";
      const all = ["red", "red", "blue", "red"];
      const inherited = [["red", "", "blue", "red"], red, blue, red];
      const expected = [
        inherited,
        [all, red, blue, red],
        [inherited, "important"],
        true,
        [["lime", "red", "blue", "red"], red, blue, red],
        [all, blue, blue, blue],
        [all, blue, blue, blue],
        [["", "blue", "blue", ""], blue, blue, "255,0,255,255"],
        [...Array(4).fill(510000), 1, 1, 1, 1, ...Array(4).fill(510000)],
      ];
      assert(
        JSON.stringify(results) === JSON.stringify(expected),
        `unexpected custom properties or colors ${JSON.stringify(results)}`,
      );
    },
  },
  {
    name: "snapshot only trusts unchanged generated pseudo-element styles",
    async run(run) {
      const results = await run(String.raw`(async () => {
        async function scenario(name) {
          // A new document gives each unusual property name its own computed property list.
          const frame = document.createElement('iframe');
          frame.srcdoc = '<!doctype html><style>:root{--ink:red;--label:x}div{display:flex}' +
            'div::before,div::after{content:"";width:20px;height:20px;background:var(--ink)}' +
            'div::after{background:blue}</style>' +
            '<main><div><svg width="20" height="20"><rect width="20" height="20" fill="var(--ink)"/></svg></div></main>' +
            '<script type="module">import * as api from "/dist/index.js";window.api=api;</script>';
          const loaded = new Promise(resolve => frame.onload = resolve);
          document.documentElement.append(frame);
          try {
            await loaded;
            const { api, document: doc, XMLSerializer } = frame.contentWindow;
            const root = doc.querySelector('main');
            const sheet = doc.head.querySelector('style');
            if (name) sheet.textContent += ':root{' + CSS.escape(name) + ':0}';
            const layer = new api.ContentLayer();
            const serialize = XMLSerializer.prototype.serializeToString;
            let copied;
            XMLSerializer.prototype.serializeToString = function(svg) {
              copied = svg.querySelector('main>div').style.getPropertyValue('--ink');
              return serialize.call(this, svg);
            };
            async function capture(filter = api.defaultCaptureFilter) {
              await layer.capture(root, 60, 20, filter);
              return [copied, ...[10, 30, 50].map(x =>
                layer.ctx.getImageData(x * layer.dpr, 10 * layer.dpr, 1, 1).data.join()
              )];
            }
            try {
              if (name) return await capture();
              const generated = await capture();
              const custom = await capture(node => api.defaultCaptureFilter(node));
              doc.documentElement.style.setProperty('--label', '"}"');
              const value = (await capture())[0];
              doc.documentElement.style.removeProperty('--label');
              sheet.textContent += 'div::after{content:"}"}';
              const braces = (await capture())[0];
              sheet.textContent += 'div::after{content:""}';
              const lookalike = '<style>.u12345::before{content:"+"}</style>';
              root.insertAdjacentHTML('beforeend', lookalike);
              const author = await capture();
              root.lastChild.remove();
              // These sheets bypass the initial light DOM scan.
              const host = doc.createElement('section');
              root.append(host);
              const shadow = host.attachShadow({ mode: 'open' });
              shadow.innerHTML = lookalike;
              const flattened = await capture();
              shadow.innerHTML = '<slot></slot>';
              const first = root.firstChild;
              first.cloneNode = function(deep) {
                host.insertAdjacentHTML('beforeend', lookalike);
                return Node.prototype.cloneNode.call(this, deep);
              };
              const slotted = await capture();
              delete first.cloneNode;
              host.replaceChildren();
              shadow.innerHTML = '<link>';
              const link = await capture();
              shadow.innerHTML = '<style>@property --ink{syntax:"<color>";inherits:false;initial-value:lime}</style>';
              const registered = (await capture())[0];
              shadow.replaceChildren();
              host.remove();
              const child = doc.createElement('iframe');
              const ready = new Promise(resolve => child.onload = resolve);
              child.srcdoc = '<!doctype html><body>' + lookalike;
              root.append(child);
              await ready;
              const nested = await capture();
              child.remove();
              // A later sibling can change an already generated sheet during cloning.
              let clone;
              first.cloneNode = function(deep) {
                clone = Node.prototype.cloneNode.call(this, deep);
                return clone;
              };
              root.append(host);
              const selector = 'div[style*="--ink"] rect{fill:lime!important}';
              let alter;
              host.cloneNode = function(deep) {
                alter(clone.querySelector('style'));
                return Node.prototype.cloneNode.call(this, deep);
              };
              alter = style => style.textContent += selector;
              const changed = await capture();
              // The serializer reads the child nodes even if an own property
              // masks the sheet's textContent accessor.
              alter = style => {
                const text = style.firstChild;
                Object.defineProperty(style, 'textContent', { value: text.data });
                Object.defineProperty(text, 'data', { value: text.data });
                text.appendData(selector);
              };
              const masked = await capture();
              alter = style => style.append(doc.createComment('edited'));
              const extra = await capture();
              return { generated, custom, value, braces, author, flattened, slotted, link, registered,
                nested, changed, masked, extra };
            } finally {
              layer.dispose();
            }
          } finally {
            frame.remove();
          }
        }
        return [
          await scenario(),
          await scenario('--x:0;}div[style*="--ink"] rect{fill:lime!important}.other{--x'),
          await scenario('--x:0;content:attr(style);--x'),
          await scenario('--x:0;content:\\61 ttr(style);--x'),
        ];
      })()`);
      const red = "255,0,0,255";
      const blue = "0,0,255,255";
      const explicit = ["red", red, red, blue];
      const selected = ["red", red, "0,255,0,255", blue];
      const [cases, injected, attribute, escaped] = results;
      const expected = {
        generated: ["", red, red, blue],
        custom: explicit,
        value: "red",
        braces: "red",
        author: explicit,
        flattened: explicit,
        slotted: explicit,
        link: explicit,
        registered: "red",
        nested: explicit,
        changed: selected,
        masked: selected,
        extra: explicit,
      };
      assert(
        JSON.stringify(cases) === JSON.stringify(expected) &&
          JSON.stringify(injected) === JSON.stringify(selected) &&
          attribute[0] === "red" &&
          escaped[0] === "red",
        `unexpected pseudo-element declarations or colors ${JSON.stringify(results)}`,
      );
    },
  },
  {
    name: "snapshot shares a simple SVG symbol only within one default-filter capture",
    async run(run) {
      const results = await run(`(async () => {
        const { ContentLayer, defaultCaptureFilter } = await import('/dist/index.js');
        const root = document.createElement('div');
        root.style.cssText = 'position:absolute;left:0;top:0;width:60px;height:20px;display:flex';
        const icons = '<span><svg width="20" height="20"><use xlink:href="#rl-icon"/></svg></span>'.repeat(3);
        const sprite = '<svg width="0" height="0"><symbol id="rl-icon">' +
          '<rect width="20" height="20" fill="red"/></symbol></svg>';
        root.innerHTML = icons + sprite;
        document.documentElement.append(root);
        const layer = new ContentLayer();
        const clone = SVGSymbolElement.prototype.cloneNode;
        let copies = 0;
        root.querySelector('symbol').cloneNode = function(deep) {
          copies++;
          return clone.call(this, deep);
        };
        async function capture(filter = defaultCaptureFilter) {
          copies = 0;
          await layer.capture(root, 60, 20, filter);
          return [copies, ...[10, 30, 50].map(x =>
            layer.ctx.getImageData(x * layer.dpr, 10 * layer.dpr, 1, 1).data.join()
          )];
        }
        try {
          const first = await capture();
          root.querySelector('rect').setAttribute('fill', 'blue');
          const reopened = await capture();
          const custom = await capture(node => defaultCaptureFilter(node));
          root.insertAdjacentHTML('beforeend', '<style>use:last-child{display:none}</style>');
          const styled = await capture();
          const outside = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
          outside.innerHTML = '<symbol id="rl-external"><style>use:last-child{display:none}</style></symbol>';
          root.lastElementChild.remove();
          root.insertAdjacentHTML('beforeend', '<svg width="0"><use xlink:href="#rl-external"/></svg>');
          root.after(outside);
          const external = await capture().finally(() => outside.remove());
          root.lastElementChild.remove();
          root.insertAdjacentHTML('beforeend', sprite);
          const conflict = await capture();
          return [first, reopened, custom, styled, external, conflict];
        } finally {
          layer.dispose();
          root.remove();
        }
      })()`);
      const red = Array(3).fill("255,0,0,255");
      const blue = Array(3).fill("0,0,255,255");
      const expected = [
        [1, ...red],
        [1, ...blue],
        [3, ...blue],
        [3, ...blue],
        [3, ...blue],
        [3, ...blue],
      ];
      assert(
        JSON.stringify(results) === JSON.stringify(expected),
        `unexpected SVG copies or pixels ${JSON.stringify(results)}`,
      );
    },
  },
  {
    name: "snapshot canvas clones decode in order and only the poster and final SVG wait for frames",
    async run(run) {
      const result = await run(`(async () => {
        const frame = document.createElement('iframe');
        frame.style.position = 'fixed';
        frame.srcdoc = '<!doctype html><style>body{margin:0;display:flex}body>*{width:20px;height:20px}</style>' +
          '<canvas width="20" height="20"></canvas><img><canvas width="0" style="background:yellow"></canvas>' +
          '<video></video><video preload="none" src="/unloaded.webm" style="background:aqua"></video>' +
          '<canvas width="20" height="20"></canvas>' +
          '<script type="module">import { ContentLayer } from "/dist/index.js";window.layer=new ContentLayer()</script>';
        const loaded = new Promise(resolve => frame.onload = resolve);
        document.documentElement.append(frame);
        try {
          await loaded;
          const win = frame.contentWindow;
          const { layer, document: doc } = win;
          const [left, , right] = doc.querySelectorAll('canvas');
          function fill(canvas, color) {
            const ctx = canvas.getContext('2d');
            ctx.fillStyle = color;
            ctx.fillRect(0, 0, 20, 20);
          }
          fill(left, 'lime');
          const [poster, video] = doc.querySelectorAll('video');
          poster.poster = left.toDataURL();
          // A selected source takes the video canvas path even before its first frame loads.
          if (!video.currentSrc || video.readyState !== 0) throw new Error('expected an unloaded source');
          fill(left, 'red');
          fill(right, 'blue');
          doc.images[0].src = right.toDataURL();
          await doc.images[0].decode();
          const events = [];
          const decode = win.HTMLImageElement.prototype.decode;
          win.HTMLImageElement.prototype.decode = async function() {
            await decode.call(this);
            events.push(this.src.startsWith('data:image/svg') ? 'svg' : 'png');
          };
          // Count actual waits, independent of refresh rate and test machine load.
          const raf = win.requestAnimationFrame.bind(win);
          win.requestAnimationFrame = callback => raf(time => {
            events.push('frame');
            callback(time);
          });
          const capture = () => layer.capture(doc.body, 120, 20, () => true);
          await capture();
          const pixels = layer.ctx.getImageData(0, 0, layer.surface.width, layer.surface.height);
          const expected = doc.createElement('canvas');
          expected.width = pixels.width;
          expected.height = pixels.height;
          const ctx = expected.getContext('2d');
          ['red', 'blue', 'yellow', 'lime', 'aqua', 'blue'].forEach((color, index) => {
            ctx.fillStyle = color;
            ctx.fillRect(index * 20 * layer.dpr, 0, 20 * layer.dpr, pixels.height);
          });
          const reference = ctx.getImageData(0, 0, pixels.width, pixels.height);
          const same = pixels.data.every((byte, i) => byte === reference.data[i]);
          // A tainted canvas must still fail capture before any image is created.
          const taint = new DOMException('tainted', 'SecurityError');
          left.toDataURL = () => { throw taint };
          const rejected = await capture().then(() => false, error => error === taint);
          left.toDataURL = () => 'data:image/png;base64,AAAA';
          const broken = await capture().then(() => false, error => error.type === 'error');
          return { same, events, rejected, broken };
        } finally {
          frame.contentWindow.layer?.dispose();
          frame.remove();
        }
      })()`);
      assert(result.same, "mixed canvas, image, empty canvas and video pixels changed");
      assert(result.rejected && result.broken, "canvas export or image load errors were swallowed");
      assert(
        result.events.join() === "png,png,frame,png,png,svg,frame",
        `unexpected decode and frame order: ${result.events}`,
      );
    },
  },
  {
    name: "snapshot capture keeps inline frame sizes with bounded iframe checks",
    async run(run) {
      const result = await run(`(async () => {
        const layer = new window.engine.contentLayer.constructor();
        const root = document.createElement('div');
        root.style.cssText = 'position:absolute;left:0;top:0;width:120px;height:80px;background:white';
        const frame = document.createElement('iframe');
        frame.style.cssText = 'display:inline;width:80px;height:40px;border:none;background:red';
        frame.srcdoc = '<!doctype html><body style="margin:0">';
        const loaded = new Promise((resolve) => (frame.onload = resolve));
        const span = document.createElement('span');
        span.textContent = 'A';
        root.append(frame, span);
        document.documentElement.append(root);
        let checks = 0;
        try {
          await loaded;
          Object.defineProperty(HTMLIFrameElement, Symbol.hasInstance, {
            configurable: true,
            value(node) {
              if (node === span) checks++;
              return Function.prototype[Symbol.hasInstance].call(this, node);
            },
          });
          await layer.capture(root, 120, 80, () => true);
          const pixel = layer.ctx.getImageData(40 * layer.dpr, 20 * layer.dpr, 1, 1);
          return { checks, color: pixel.data.join() };
        } finally {
          delete HTMLIFrameElement[Symbol.hasInstance];
          root.remove();
          layer.dispose();
        }
      })()`);
      // An inline iframe becomes a body in the copy. It needs display:block to keep its size.
      assert(result.color === "255,0,0,255", `inline frame pixel was rgba(${result.color})`);
      assert(result.checks < 10, `checked one span for iframe identity ${result.checks} times`);
    },
  },
  {
    name: "content below the capture cap stays visible and clickable while open",
    async run(run) {
      const page = await run(`(async () => {
        const frame = document.createElement('iframe');
        frame.style.cssText = 'position:fixed;inset:0;width:400px;height:300px';
        frame.srcdoc = '<!doctype html><html style="background:#fff"><style>.done{visibility:hidden}' +
          '#inherited{visibility:inherit!important}#unset{visibility:unset!important}' +
          'input:checked + button,#entry:valid + button{visibility:hidden}' +
          '.lift{transform:translateY(-100px)}' +
          '@keyframes rise{to{transform:translateY(-100px)}}.rise{animation:rise 1s linear forwards}' +
          '@keyframes vanish{from{visibility:visible}to{visibility:hidden}}' +
          '.vanish{animation:vanish 5s forwards}' +
          '#delayed,#wrapper{visibility:visible;transition:visibility 0s 5s}' +
          '#delayed.done,#wrapper.done{visibility:hidden}' +
          '.invisible{visibility:hidden!important}.bar{top:0;height:20px;margin:0}</style>' +
          '<body style="margin:0"><nav id="nav" class="bar" style="position:fixed">Nav</nav><article>' +
          '<div id="header" class="bar" style="position:sticky">Header</div>' +
          // Ends above the cap, so its last rows are cut off, though they measure below it.
          '<div style="position:absolute;left:200px;top:11000px;width:80px;height:400px;overflow:auto">' +
          '<div style="height:1500px"></div><a id="row" href="#">Row</a>' +
          '<a id="virtual" href="#" style="position:absolute;top:1550px">Virtual</a></div>' +
          // Cuts nothing off here: the menu is placed against the page.
          '<div style="height:20px;overflow:hidden">' +
          '<a id="menu" href="#" style="position:absolute;left:200px;top:12700px">Menu</a></div>' +
          // The field named "children" shadows the form's own property.
          '<form style="margin:0"><input name="children">' +
          '<p id="above" style="margin:0;height:12500px">Above</p>' +
          '<button id="below" style="display:block;height:40px;visibility:inherit">Below</button></form>' +
          '<button id="inherited">Inherited</button><button id="unset">Unset</button>' +
          '<input id="check" type="checkbox"><button id="choice">Choice</button>' +
          '<input id="entry" required><button id="hint">Hint</button>' +
          '<div id="panel" style="position:absolute;top:11800px;left:220px;height:600px;overflow:auto">' +
          '<div style="height:300px"></div><button id="inside">Inside</button><div style="height:600px"></div></div>' +
          '<div style="position:absolute;top:12050px;left:100px;width:40px;height:40px;transform:rotate(90deg)">' +
          '<button id="turned" style="display:block;width:40px;height:40px;transform:translateX(0px)">T</button></div>' +
          // Starts below the cap, but what sticks out of it still shows.
          '<div style="position:absolute;top:12050px;left:150px;height:40px;overflow:clip;overflow-clip-margin:150px">' +
          '<button id="margin" style="position:relative;top:-100px">Margin</button></div>' +
          '<div id="fading" style="position:absolute;top:11950px;left:260px;padding-top:550px">' +
          '<button id="faded">Fade</button></div>' +
          '<div id="wrapper" style="position:absolute;top:11950px;left:300px;padding-top:100px">' +
          '<button id="dismiss">Dismiss</button></div>' +
          '<svg style="position:absolute;top:11900px;left:350px" width="30" height="700">' +
          '<rect id="tile" y="600" width="30" height="30"/></svg>' +
          '<footer style="position:absolute;top:12050px">' +
          '<button id="scripted">Slide</button>' +
          '<button id="offset" style="position:absolute;top:0;left:160px">Offset</button>' +
          '<button id="moving" style="transition:transform 1s linear">Move</button>' +
          '<button id="animated">Rise</button><span id="delayed">Notice</span></footer>' +
          '<p id="hidden" style="visibility:hidden">Hidden by the page</p>' +
          '<button id="more" style="transition:all .15s">Load more</button>' +
          '<h2 id="heading" class="bar" style="position:sticky">Heading</h2>' +
          '<p id="important" class="invisible" style="visibility:inherit!important">Important</p>' +
          '<site-nav><template shadowrootmode="open"><nav style="position:fixed;left:200px;top:0"><slot></slot></nav>' +
          '</template><a id="home" href="#">Home</a></site-nav>' +
          '<div>Footer<p id="chat" style="position:fixed;right:0;bottom:0">Chat</p>' +
          '<p id="toast" style="position:fixed;left:0;bottom:0">Saved</p>' +
          // Measures nothing itself, as all it holds is placed against it.
          '<div style="position:fixed;right:20px;bottom:60px">' +
          '<button id="help" style="position:absolute;right:0;bottom:0">Help</button></div>' +
          '<a id="corner" href="#" style="position:absolute;right:0;top:0">Corner</a>' +
          '<button id="raised" style="position:relative;top:-1500px">Raised</button></div>' +
          // Moved up as far, but its box cuts that off.
          '<div style="height:20px;overflow:hidden">' +
          '<p id="slides" style="margin:0;height:1520px;transform:translateY(-1500px)">Slides</p></div>' +
          '<div style="height:1000px"></div></article>' +
          // All it has below the cap is this button.
          '<web-app style="position:absolute;top:0;right:0;width:100px;height:13500px">' +
          '<template shadowrootmode="open"><style>.done{visibility:hidden}</style>' +
          '<button style="position:absolute;top:13400px">Send</button></template></web-app></body></html>';
        document.documentElement.append(frame);
        try {
          await new Promise((resolve) => (frame.onload = resolve));
          const win = frame.contentWindow;
          const doc = frame.contentDocument;
          // A plain XML node has no inline style to keep it visible with.
          const note = doc.createElementNS('urn:x', 'note');
          note.textContent = 'Note';
          doc.querySelector('article').append(note);
          const notice = doc.createElement('div');
          notice.style.cssText = 'position:absolute;top:200px;transition:visibility 0s 1000s';
          notice.textContent = 'Saved';
          doc.body.append(notice);
          notice.getBoundingClientRect();
          notice.style.visibility = 'hidden';
          const [dismissal] = notice.getAnimations();
          const script = doc.createElement('script');
          script.type = 'module';
          script.textContent = "import { mountRageLayer } from '/dist/index.js';" +
            "window.engine = mountRageLayer({ initialTool: null }); await engine.whenReady(); window.done = true;";
          doc.head.append(script);
          const settle = async (ready) => {
            const deadline = performance.now() + 30000;
            while (!ready() && performance.now() < deadline) {
              await new Promise((resolve) => setTimeout(resolve, 50));
            }
          };
          await settle(() => win.done);

          const see = (id) => win.getComputedStyle(doc.getElementById(id)).visibility;
          const hit = (id) => {
            const el = doc.getElementById(id);
            el.scrollIntoView({ block: 'center', behavior: 'instant' });
            const box = el.getBoundingClientRect();
            return doc.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2) === el;
          };
          const open = {
            dismissal: dismissal?.playState,
            above: see('above'),
            below: see('below'),
            hidden: see('hidden'),
            more: see('more'),
            important: see('important'),
            inherited: hit('inherited') && hit('unset'),
            moving: hit('moving'),
            margin: see('margin'),
            boxed: ['row', 'virtual', 'menu'].map(see),
            hit: hit('below'),
          };

          const offset = doc.getElementById('offset');
          const shifted = [see('offset')];
          offset.style.marginTop = '-100px';
          await new Promise((resolve) => setTimeout(resolve, 350));
          shifted.push(see('offset'));

          const turned = doc.getElementById('turned');
          const turning = [see('turned')];
          for (const x of [-100, 0]) {
            turned.style.transform = 'translateX(' + x + 'px)';
            await new Promise((resolve) => setTimeout(resolve, 350));
            turning.push(see('turned'));
          }

          const fading = doc.getElementById('fading');
          fading.classList.add('vanish');
          const [vanish] = fading.getAnimations();
          await new Promise((resolve) => setTimeout(resolve, 350));
          const faded = [see('faded')];
          vanish.finish();
          await new Promise((resolve) => setTimeout(resolve, 350));
          faded.push(see('faded'));

          const clip = doc.getElementById('slides').parentElement;
          const clipping = [see('slides')];
          for (const overflow of ['visible', 'hidden']) {
            clip.style.overflow = overflow;
            await new Promise((resolve) => setTimeout(resolve, 350));
            clipping.push(see('slides'));
          }
          const choice = [see('choice')];
          for (let i = 0; i < 2; i++) {
            doc.getElementById('check').click();
            await new Promise((resolve) => setTimeout(resolve, 350));
            choice.push(see('choice'));
          }

          const wrapper = doc.getElementById('wrapper');
          wrapper.classList.add('done');
          const [hide] = wrapper.getAnimations();
          await new Promise((resolve) => setTimeout(resolve, 350));
          const dismissed = [see('dismiss')];
          hide.finish();
          await new Promise((resolve) => setTimeout(resolve, 350));
          dismissed.push(see('dismiss'));

          const tile = doc.getElementById('tile');
          const svg = [see('tile')];
          tile.setAttribute('visibility', 'hidden');
          await new Promise((resolve) => setTimeout(resolve, 350));
          svg.push(see('tile'));

          const scripted = doc.getElementById('scripted');
          const slide = scripted.animate([{transform:'translateY(0)'},{transform:'translateY(-100px)'}],
            {duration:1000,fill:'forwards'});
          await settle(() => scripted.getBoundingClientRect().top + win.scrollY < 11990);
          const sliding = see('scripted');
          await slide.finished;
          slide.cancel();
          await new Promise((resolve) => setTimeout(resolve, 350));
          const returned = see('scripted');

          const moving = doc.getElementById('moving');
          moving.classList.add('lift');
          const animations = moving.getAnimations();
          await settle(() => moving.getBoundingClientRect().top + win.scrollY < 11990);
          const crossing = see('moving');
          await Promise.all(animations.map((animation) => animation.finished));
          await new Promise((resolve) => setTimeout(resolve, 350));
          const lifted = see('moving');

          const animated = doc.getElementById('animated');
          const delayed = doc.getElementById('delayed');
          delayed.classList.add('done');
          const [pending] = delayed.getAnimations();
          animated.classList.add('rise');
          const [rise] = animated.getAnimations();
          await settle(() => animated.getBoundingClientRect().top + win.scrollY < 11990);
          const rising = see('animated');
          await rise.finished;
          const risen = see('animated');
          const pendingState = pending?.playState;
          const panel = doc.getElementById('panel');
          const scrolled = [see('inside')];
          for (const top of [200, 0]) {
            panel.scrollTop = top;
            await new Promise((resolve) => win.requestAnimationFrame(() => win.requestAnimationFrame(resolve)));
            scrolled.push(see('inside'));
          }

          const entry = doc.getElementById('entry');
          entry.focus({ preventScroll: true });
          await new Promise((resolve) => setTimeout(resolve, 350));
          const hint = [see('hint')];
          for (const value of ['valid', '']) {
            entry.value = value;
            entry.dispatchEvent(new win.InputEvent('input', { bubbles: true }));
            await new Promise((resolve) => setTimeout(resolve, 350));
            hint.push(see('hint'));
          }

          // Infinite scroll: the capped size does not change, so nothing is
          // captured again. The last batch hides its button. Neither element's
          // own transition may pass for the page hiding or showing it.
          const layer = win.engine.contentLayer;
          const card = doc.createElement('div');
          card.id = 'card';
          card.textContent = 'Added later';
          card.style.cssText = 'height:40px;transition:all 1s';
          doc.querySelector('article').append(card);
          doc.getElementById('more').classList.add('done');
          // Far enough down for both sticky elements to be stuck.
          win.scrollTo({ top: 13000, behavior: 'instant' });
          await settle(() => see('card') === 'visible');
          const added = {
            card: see('card'),
            more: see('more'),
            heading: see('heading'),
            bars: ['nav', 'header', 'chat', 'help', 'home', 'corner', 'raised'].map(see),
            slides: see('slides'),
            hit: hit('card'),
            kept: win.engine.contentLayer === layer,
          };

          // Hidden by a class alone, and shown again. No size changes, and what
          // is typed below the cap keeps its focus.
          doc.getElementById('below').focus({ preventScroll: true });
          doc.getElementById('card').classList.add('done');
          await settle(() => see('card') === 'hidden');
          const restyled = [see('card')];
          doc.getElementById('card').classList.remove('done');
          await settle(() => see('card') === 'visible');
          restyled.push(see('card'), doc.activeElement.id);

          // The same for an inline style around what is below the cap, and then
          // for a button that is alone in its shadow root.
          const send = doc.querySelector('web-app').shadowRoot.querySelector('button');
          const article = doc.querySelector('article');
          const both = () => win.getComputedStyle(send).visibility + ' ' + see('below');
          const toggled = [];
          for (const [toggle, expected] of [
            [() => (article.style.visibility = 'hidden'), 'visible hidden'],
            [() => (article.style.visibility = ''), 'visible visible'],
            [() => send.classList.add('done'), 'hidden visible'],
            [() => send.classList.remove('done'), 'visible visible'],
          ]) {
            toggle();
            await settle(() => both() === expected);
            toggled.push(both());
          }

          const form = doc.querySelector('form');
          const field = doc.createElement('input');
          field.name = 'getAttribute';
          field.type = 'hidden';
          form.append(field);
          await new Promise((resolve) => setTimeout(resolve, 350));
          form.classList.add('done');
          await new Promise((resolve) => setTimeout(resolve, 350));
          const formHidden = see('below');

          // The page dismisses its toast before the layer closes.
          doc.getElementById('toast').style.visibility = 'hidden';
          win.engine.dispose();
          const inline = (id) => doc.getElementById(id).style.visibility;
          return {
            open,
            added,
            restyled,
            toggled,
            svg,
            sliding,
            returned,
            lifted,
            rising,
            risen,
            pendingState,
            shifted,
            turning,
            faded,
            clipping,
            choice,
            hint,
            dismissed,
            crossing,
            scrolled,
            formHidden,
            restored: ['inherited', 'unset', 'moving'].map(inline),
            untouched: ['turned', 'margin', 'faded'].map(inline),
            closed: [doc.body.style.visibility, inline('below'), inline('hidden'), inline('more'), inline('card')],
            around: [article.style.visibility, send.style.visibility],
            over: ['chat', 'help', 'home', 'corner', 'raised', 'toast'].map(inline),
            boxed: ['row', 'virtual', 'menu'].map(inline),
            important: doc.getElementById('important').style.cssText,
            heading: doc.getElementById('heading').style.cssText,
          };
        } finally {
          frame.remove();
        }
      })()`);
      assert(page.open.above === "hidden", "the captured part of the page was not hidden");
      assert(
        page.open.dismissal === "running",
        "capture finished the page's visibility transition",
      );
      assert(page.open.below === "visible", "content below the cap was hidden");
      assert(page.open.hit, "content below the cap could not be clicked");
      assert(page.open.hidden === "hidden", "content the page hides was revealed");
      assert(page.open.more === "visible", "the button below the cap was hidden");
      assert(page.open.inherited, "important stylesheet inheritance hid a button below the cap");
      assert(page.shifted.join() === "visible,hidden", "a negative margin exposed a button");
      assert(page.open.margin === "hidden", "a clip margin exposed a button over the copy");
      assert(
        page.turning.join() === "visible,hidden,visible",
        "a horizontal move in a rotated parent exposed a button",
      );
      assert(page.faded.join() === "visible,hidden", "keyframes that hide a wrapper were ignored");
      assert(page.clipping.join() === "visible,hidden,visible", "overflow changes exposed slides");
      assert(page.hint.join() === "visible,hidden,visible", "input validity was ignored");
      assert(page.choice.join() === "visible,hidden,visible", "checkbox visibility was ignored");
      assert(
        page.dismissed.join() === "visible,hidden",
        "a dismissed wrapper left a button visible",
      );
      assert(page.svg.join() === "visible,hidden", "SVG visibility changes were ignored");
      assert(
        page.sliding === "hidden" && page.returned === "visible",
        "scripted motion lost track of a button",
      );
      assert(page.crossing === "hidden", "a moving button showed over the copy mid-transition");
      assert(page.rising === "hidden" && page.risen === "hidden", "keyframes exposed a button");
      assert(page.pendingState === "running", "a recheck finished the page's delayed dismissal");
      assert(page.scrolled.join() === "visible,hidden,visible", "inner scrolling exposed a button");
      assert(page.formHidden === "hidden", "a named field prevented hiding the form");
      assert(page.open.moving && page.lifted === "hidden", "a button crossed onto the copy");
      assert(page.restored.join() === ",,", "the buttons kept inline visibility after close");
      assert(page.untouched.join() === ",,", "buttons moved over the copy kept inline visibility");
      assert(page.open.important === "visible", "a stylesheet rule hid an important inline value");
      assert(
        page.open.boxed.join() === "hidden,hidden,visible",
        `two rows cut off above the cap and a menu that is not were "${page.open.boxed}"`,
      );
      assert(page.added.card === "visible", "content added below the cap stayed hidden");
      assert(page.added.more === "hidden", "a button the page hid while open stayed visible");
      assert(page.added.heading === "visible", "a sticky heading below the cap was hidden");
      assert(
        page.added.bars.join() === "hidden,hidden,hidden,hidden,hidden,hidden,hidden",
        `elements that lie over the captured page were "${page.added.bars}"`,
      );
      assert(page.added.slides === "visible", "content clipped to below the cap was hidden");
      assert(page.added.hit, "content added below the cap could not be clicked");
      assert(page.added.kept, "adding content below the cap threw the capture away");
      assert(
        page.restyled.join() === "hidden,visible,below",
        `hiding by class and showing again, with focus kept, gave "${page.restyled}"`,
      );
      assert(
        page.toggled.join() === "visible hidden,visible visible,hidden visible,visible visible",
        `hiding and showing the article, then a lone button, gave "${page.toggled}"`,
      );
      assert(page.around.join() === ",", `they came back as "${page.around}"`);
      assert(
        page.closed.join() === ",inherit,hidden,,",
        `inline visibility came back as "${page.closed}"`,
      );
      assert(
        page.over.join() === ",,,,,hidden",
        `elements that lie over the captured page came back as "${page.over}"`,
      );
      assert(page.boxed.join() === ",,", `the rows and the menu came back as "${page.boxed}"`);
      assert(
        page.important === "visibility: inherit !important;",
        `the important inline value came back as "${page.important}"`,
      );
      assert(
        page.heading === "position: sticky;",
        `the sticky heading came back as "${page.heading}"`,
      );
    },
  },
  {
    name: "the custom element stays usable in a footer below the capture cap",
    async run(run) {
      await browser.cdp.send(
        "Input.dispatchMouseEvent",
        { type: "mouseMoved", x: 150, y: 150 },
        browser.sessionId,
      );
      const page = await run(`(async () => {
        const frame = document.createElement('iframe');
        frame.style.cssText = 'position:fixed;inset:0;z-index:2147483647;width:800px;height:600px';
        // A body no taller than the screen, whose overflow is the viewport's.
        frame.srcdoc = '<!doctype html><html style="height:100%">' +
          '<body style="margin:0;background:#fff;height:100%;overflow-x:hidden">' +
          '<style>#help{position:fixed;top:0;display:none}footer:hover #help{display:block}</style>' +
          '<nav style="position:fixed"><dialog id="outside">Log in</dialog></nav>' +
          '<div id="tip" popover="manual">Tip</div>' +
          '<style>article:hover > button { visibility:hidden }</style>' +
          '<p style="margin:0;height:11900px">Article</p>' +
          '<article style="padding-top:600px">' +
          '<button id="share">Share</button>' +
          // Its transition must not pass for the chat showing itself.
          '<footer style="height:1000px;transition:all .15s"><button>Destroy this page</button>' +
          '<style>#float{position:fixed;top:0;left:0;width:0;height:0}#float::before{content:"Help"}</style>' +
          '<a id="float" href="#help"></a><button id="help">Help</button>' +
          '<select><option id="option">English</option><option>Deutsch</option></select>' +
          '<div id="menu" hidden><button id="item">Item</button></div>' +
          '<rage-layer></rage-layer><dialog id="inside">Sign up</dialog>' +
          '<p id="chat" style="position:fixed;right:0;top:0">Chat</p></footer></article></body></html>';
        document.documentElement.append(frame);
        try {
          await new Promise((resolve) => (frame.onload = resolve));
          const win = frame.contentWindow;
          const doc = frame.contentDocument;
          const script = doc.createElement('script');
          script.type = 'module';
          script.textContent = "import '/dist/element/index.js';" +
            "await document.querySelector('rage-layer').rageLayerEngine.whenReady(); window.done = true;";
          doc.head.append(script);
          const deadline = performance.now() + 30000;
          while (!win.done && performance.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
          // Past the footer's transition.
          await new Promise((resolve) => setTimeout(resolve, 300));

          const see = (el) => win.getComputedStyle(el).visibility;
          const help = doc.getElementById('help');
          const share = doc.getElementById('share');
          const sharing = [see(share)];
          // A closed menu has to take focus as soon as the page opens it.
          const item = doc.getElementById('item');
          const controls = [see(doc.getElementById('option')), see(item)];
          item.parentElement.hidden = false;
          item.focus({ preventScroll: true });
          controls.push(doc.activeElement.id);
          item.parentElement.hidden = true;
          win.scrollTo(0, 12500);
          await new Promise((resolve) => setTimeout(resolve, 100));
          const hover = [win.getComputedStyle(help).display, see(help)];
          await new Promise((resolve) => setTimeout(resolve, 400));
          sharing.push(see(share));
          win.scrollTo(0, 0);
          await new Promise((resolve) => setTimeout(resolve, 500));
          sharing.push(see(share));
          // What a click in the footer can put on top of everything. A hidden
          // modal would leave the toolbar inert, with nothing to close.
          const onTop = [];
          for (const id of ['inside', 'outside', 'tip']) {
            const box = doc.getElementById(id);
            if (box.popover) box.showPopover();
            else box.showModal();
            // Past the look at the page that opening it brings about.
            await new Promise((resolve) => setTimeout(resolve, 600));
            const { left, top, width, height } = box.getBoundingClientRect();
            const hit = doc.elementFromPoint(left + width / 2, top + height / 2) === box;
            onTop.push(see(box) + ' ' + hit);
            if (box.popover) box.hidePopover();
            else box.close();
          }

          const element = doc.querySelector('rage-layer');
          const button = element.shadowRoot.querySelector('button');
          const box = button.getBoundingClientRect();
          const x = box.left + box.width / 2;
          const y = box.top + box.height / 2;
          const open = {
            article: see(doc.querySelector('p')),
            footer: see(doc.querySelector('footer')),
            chat: see(doc.getElementById('chat')),
            floating: win.getComputedStyle(doc.getElementById('float'), '::before').visibility,
            toolbar: see(element),
            button: see(button),
            hit: button.contains(element.shadowRoot.elementFromPoint(x, y)),
          };
          element.remove();
          const inline = (el) => el.style.visibility;
          return {
            open,
            onTop,
            hover,
            sharing,
            controls,
            closed: [doc.body, doc.querySelector('footer'), doc.getElementById('chat'), element, help].map(inline),
            around: ['inside', 'outside', 'tip'].map((id) => inline(doc.getElementById(id))),
          };
        } finally {
          frame.remove();
        }
      })()`);
      assert(page.open.article === "hidden", "the captured part of the page was not hidden");
      assert(page.open.footer === "visible", "the footer below the cap was hidden");
      assert(page.open.toolbar === "visible", "the toolbar in the footer was hidden");
      assert(page.open.button === "visible", "the toolbar's buttons were hidden");
      assert(page.open.hit, "the toolbar's buttons could not be clicked");
      assert(page.open.floating === "hidden", "a generated link appeared over the copy");
      assert(page.open.chat === "hidden", "a fixed element in the footer lay under the copy");
      assert(
        page.onTop.join() === "visible true,visible true,visible true",
        `two dialogs and a popover opened from below the cap were "${page.onTop}"`,
      );
      assert(
        page.controls.join() === "visible,visible,item",
        `a closed select, a closed menu and focus in it gave "${page.controls}"`,
      );
      assert(page.hover.join() === "block,hidden", `hovering the footer gave "${page.hover}"`);
      assert(
        page.sharing.join() === "visible,hidden,visible",
        `hovering and leaving the article gave "${page.sharing}"`,
      );
      assert(page.closed.join() === ",,,,", `inline visibility came back as "${page.closed}"`);
      assert(page.around.join() === ",,", `the dialogs and popover came back as "${page.around}"`);
    },
  },
  {
    name: "links with a transition stay hidden under the copy while a tall page keeps changing",
    async run(run) {
      const page = await run(`(async () => {
        const frame = document.createElement('iframe');
        frame.style.cssText = 'position:fixed;inset:0;width:400px;height:600px';
        frame.srcdoc = '<!doctype html><html style="background:#fff"><style>' +
          'a,button,section{transition:all .3s}</style><body style="margin:0;height:14000px">' +
          '<a id="buy" href="#buy" style="position:absolute;top:200px">Buy</a>' +
          // Each of these passes its own late change on to what is inside it.
          '<section style="position:absolute;top:300px"><section><a id="nested" href="#">Nested</a>' +
          '</section></section>' +
          '<site-nav style="position:absolute;top:400px"><template shadowrootmode="open">' +
          '<style>a{transition:all .3s}</style><a href="#">Home</a></template></site-nav>' +
          '<div id="own" style="position:absolute;top:500px;transition:visibility 0s 1000s">Own</div>' +
          '<div id="ticker" style="position:absolute;top:100px">Ticker</div>' +
          '<button id="below" style="position:absolute;top:12500px">Below</button></body></html>';
        document.documentElement.append(frame);
        let timer = 0;
        try {
          await new Promise((resolve) => (frame.onload = resolve));
          const win = frame.contentWindow;
          const doc = frame.contentDocument;
          const own = doc.getElementById('own');
          own.getBoundingClientRect();
          own.style.visibility = 'hidden';
          const [dismissal] = own.getAnimations();
          const script = doc.createElement('script');
          script.type = 'module';
          script.textContent = "import { mountRageLayer } from '/dist/index.js';" +
            "window.engine = mountRageLayer({ initialTool: null }); await engine.whenReady(); window.done = true;";
          doc.head.append(script);
          const deadline = performance.now() + 30000;
          while (!win.done && performance.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
          const below = doc.getElementById('below');
          below.focus({ preventScroll: true });
          // Past the transitions of hiding the page for the first time.
          await new Promise((resolve) => setTimeout(resolve, 1200));

          let looks = 0;
          const enter = win.engine.capture.enterContentMode;
          win.engine.capture.enterContentMode = function (...args) {
            looks++;
            return enter.apply(this, args);
          };
          let y = 0;
          timer = setInterval(() => {
            doc.getElementById('ticker').style.transform = 'translateY(' + (++y % 50) + 'px)';
          }, 16);
          const links = [
            doc.getElementById('buy'),
            doc.getElementById('nested'),
            doc.querySelector('site-nav').shadowRoot.querySelector('a'),
          ];
          const exposed = new Set();
          let steady = true;
          const end = performance.now() + 1500;
          while (performance.now() < end) {
            await new Promise((resolve) => win.requestAnimationFrame(resolve));
            for (const link of links) {
              const box = link.getBoundingClientRect();
              const target = link.getRootNode().elementFromPoint(box.left + 2, box.top + 2);
              if (win.getComputedStyle(link).visibility !== 'hidden' || target === link) {
                exposed.add(link.textContent);
              }
            }
            steady &&= win.getComputedStyle(below).visibility === 'visible';
          }
          const result = {
            looks,
            exposed: [...exposed].join(),
            steady,
            focus: doc.activeElement.id,
            dismissal: dismissal?.playState,
          };
          win.engine.dispose();
          return { ...result, closed: doc.body.style.visibility + below.style.visibility };
        } finally {
          clearInterval(timer);
          frame.remove();
        }
      })()`);
      assert(page.looks > 2, `the changing page was only looked at ${page.looks} times`);
      assert(page.exposed === "", `links showed under the copy: ${page.exposed}`);
      assert(page.steady, "a button below the cap flickered");
      assert(page.focus === "below", "a button below the cap lost its focus");
      assert(page.dismissal === "running", "a recheck finished the page's own transition");
      assert(page.closed === "", `inline visibility came back as "${page.closed}"`);
    },
  },
  {
    name: "opening does not move a page whose first margin collapses through the body",
    async run(run) {
      const top = await run(`(async () => {
        const frame = document.createElement('iframe');
        frame.style.cssText = 'position:fixed;inset:0;width:800px;height:600px';
        frame.srcdoc = '<!doctype html><html style="background:#fff"><h1>Title</h1>' +
          '<div id="mark" style="height:40px;background:#f00"></div></html>';
        document.documentElement.append(frame);
        try {
          await new Promise((resolve) => (frame.onload = resolve));
          const doc = frame.contentDocument;
          const script = doc.createElement('script');
          script.type = 'module';
          script.textContent = "import { mountRageLayer } from '/dist/index.js';" +
            "window.engine = mountRageLayer({ initialTool: null }); await engine.whenReady(); window.done = true;";
          const real = doc.querySelector('#mark').getBoundingClientRect().top;
          doc.head.append(script);
          const deadline = performance.now() + 30000;
          while (!frame.contentWindow.done && performance.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
          const { contentLayer } = frame.contentWindow.engine;
          const { data } = contentLayer.ctx.getImageData(100 * contentLayer.dpr, 0, 1, 400);
          let copy = 0;
          while (copy < 400 && !(data[copy * 4] > 240 && data[copy * 4 + 1] < 20)) copy++;
          frame.contentWindow.engine.dispose();
          return { real, copy: copy / contentLayer.dpr };
        } finally {
          frame.remove();
        }
      })()`);
      assert(
        Math.abs(top.real - top.copy) <= 1,
        `the page moved from ${top.real} to ${top.copy}px`,
      );
    },
  },
  {
    name: "form capture roots support controls named after selector methods",
    async run(run) {
      const status = await run(`(async () => {
        const frame = document.createElement("iframe");
        frame.srcdoc = '<!doctype html><form><input name="querySelector"><input name="querySelectorAll">' +
          '<div style="display:none"><span>Hidden</span></div></form>' +
          '<script type="module">import {RageLayerEngine} from "/dist/index.js";' +
          'window.engine = new RageLayerEngine({contentRoot:document.forms[0],captureMode:"snapshot",surface:false});</script>';
        const loaded = new Promise(resolve => frame.onload = resolve);
        document.documentElement.append(frame);
        try {
          await loaded;
          return await frame.contentWindow.engine.whenReady(AbortSignal.timeout(${CAPTURE_TIMEOUT_MS}));
        } finally {
          frame.contentWindow.engine?.dispose();
          frame.remove();
        }
      })()`);
      assert(status === "snapshot", `form capture fell back to ${status}`);
    },
  },
  {
    name: "a closed dropdown keeps its label and automatic width in snapshots",
    async run(run) {
      const result = await run(`(async () => {
        const { RageLayerEngine, defaultCaptureFilter } = await import('/dist/index.js');
        const root = document.createElement('div');
        root.style.cssText = 'position:absolute;top:0;left:0;width:700px;background:white';
        root.innerHTML = '<select></select><b>After</b><section hidden><div>Row</div></section>';
        const select = root.firstChild;
        const row = root.querySelector('section > div');
        let rows = 0;
        row.cloneNode = function(deep) {
          rows++;
          return Node.prototype.cloneNode.call(this, deep);
        };
        for (let i = 0; i < 120; i++) select.add(new Option('Item ' + i, String(i)));
        select.lastChild.textContent = 'A much wider unselected label';
        select.options[3].value = '42';
        select.selectedIndex = 42;
        const grouped = select.cloneNode(true);
        grouped.dir = 'rtl';
        const choices = [...grouped.options];
        for (const options of [choices.slice(0, 60), choices.slice(60)]) {
          const group = document.createElement('optgroup');
          group.label = options[0].text;
          group.append(...options);
          grouped.append(group);
        }
        grouped.options[70].defaultSelected = true;
        grouped.selectedIndex = 42;
        root.append(grouped, 'After groups');
        document.documentElement.append(root);
        let cloned = 0;
        let groupedClones = 0;
        for (const option of root.querySelectorAll('option')) {
          option.cloneNode = function(deep) {
            if (this.parentElement === select) cloned++;
            else groupedClones++;
            return Node.prototype.cloneNode.call(this, deep);
          };
        }
        async function capture(captureFilter) {
          groupedClones = 0;
          const engine = new RageLayerEngine({
            contentRoot: root, captureMode: 'snapshot', captureFilter, surface: false
          });
          try {
            if (await engine.whenReady() !== 'snapshot') throw Error('capture failed');
            // First, duplicate, current and default choices survive pruning.
            if (groupedClones !== (captureFilter ? 120 : 4) || grouped.selectedIndex !== 42) {
              throw Error('unexpected grouped dropdown state: ' + groupedClones + ' clones');
            }
            return engine.content.ctx.canvas.toDataURL();
          } finally {
            engine.dispose();
          }
        }
        try {
          const image = await capture();
          const kept = cloned;
          const keptRows = rows;
          const full = await capture(node => defaultCaptureFilter(node));
          return {
            kept, full: cloned - kept, keptRows, fullRows: rows - keptRows,
            equal: image === full, index: select.selectedIndex
          };
        } finally {
          root.remove();
        }
      })()`);
      assert(result.equal && result.index === 42, `dropdown changed: ${JSON.stringify(result)}`);
      assert(result.kept === 3 && result.full === 120, `cloned: ${JSON.stringify(result)}`);
      assert(result.keptRows === 0 && result.fullRows === 1, `hidden: ${JSON.stringify(result)}`);
    },
  },
  {
    name: "snapshots skip plain hidden rows, cards and code but keep visible content and controls",
    async run(run) {
      const result = await run(`(async () => {
        const { RageLayerEngine, defaultCaptureFilter } = await import('/dist/index.js');
        const root = document.createElement('div');
        root.style.cssText = 'position:absolute;top:0;left:0;width:700px;background:white';
        root.innerHTML =
          '<dialog><span>Closed</span></dialog>' +
          '<table hidden><tr><td><span>Cell</span></td></tr></table>' +
          '<form hidden><span>Hidden</span></form>' +
          '<section hidden><article><h2>Balance</h2><time>2026</time></article></section>' +
          '<pre hidden><code><span>const</span> x = 1;</code></pre>' +
          '<section hidden style="display:block"><article><h2>News</h2></article></section>' +
          '<pre style="content-visibility:hidden"><code><span>Reserved</span></code></pre>' +
          '<dialog style="display:block;position:static"><span>Shown</span></dialog>' +
          '<dialog open><span>Open</span></dialog>' +
          '<form hidden><input type="hidden" name="closest"><span>Error</span></form>' +
          '<input type="range" list="ticks"><datalist id="ticks"><option value="20"></option></datalist>';
        document.documentElement.append(root);
        const cloned = [];
        for (const node of root.querySelectorAll('span, option, h2')) {
          node.cloneNode = function(deep) {
            cloned.push(this.textContent || this.value);
            return Node.prototype.cloneNode.call(this, deep);
          };
        }
        async function capture(captureFilter) {
          const engine = new RageLayerEngine({
            contentRoot: root, captureMode: 'snapshot', captureFilter, surface: false
          });
          try {
            if (await engine.whenReady() !== 'snapshot') throw Error('capture failed');
            return engine.content.ctx.canvas.toDataURL();
          } finally {
            engine.dispose();
          }
        }
        try {
          const image = await capture();
          const kept = cloned.splice(0);
          const full = await capture(node => defaultCaptureFilter(node));
          return { kept, cloned, equal: image === full };
        } finally {
          root.remove();
        }
      })()`);
      assert(result.equal, `hidden rows changed pixels: ${JSON.stringify(result)}`);
      assert(result.kept.join() === "News,Reserved,Shown,Open,Error,20", `kept: ${result.kept}`);
      assert(result.cloned.length === 11, `full: ${result.cloned}`);
    },
  },
  {
    name: "snapshots skip plain tables in hidden details content and keep the summary",
    async run(run) {
      const result = await run(`(async () => {
        const { RageLayerEngine, defaultCaptureFilter } = await import('/dist/index.js');
        const root = document.createElement('div');
        root.style.cssText = 'position:absolute;top:0;left:0;width:700px;background:white';
        root.innerHTML =
          '<details style="overflow:auto"><summary>More</summary><div>Row</div>' +
          '<table dir="rtl" style="border-collapse:collapse;width:900px">' +
          '<caption style="caption-side:bottom">Sales</caption><colgroup><col></colgroup>' +
          '<thead><tr><th>Price</th></tr></thead><tbody><tr><td>10</td></tr></tbody>' +
          '<tfoot><tr><td>Total</td></tr></tfoot></table></details><b>After</b>';
        const details = root.firstChild;
        const row = details.querySelector('tbody tr');
        const style = document.createElement('style');
        style.textContent =
          'details.show-row::details-content { content-visibility:visible }' +
          'details.sized::details-content { height:40px }';
        document.head.append(style);
        document.documentElement.append(root);
        let clones = 0;
        row.cloneNode = function(deep) {
          clones++;
          return Node.prototype.cloneNode.call(this, deep);
        };
        async function capture(captureFilter) {
          const engine = new RageLayerEngine({
            contentRoot: root, captureMode: 'snapshot', captureFilter, surface: false
          });
          try {
            if (await engine.whenReady() !== 'snapshot') throw Error('capture failed');
            return engine.content.ctx.canvas.toDataURL();
          } finally {
            engine.dispose();
          }
        }
        try {
          const image = await capture();
          const closed = clones;
          const full = await capture(node => defaultCaptureFilter(node));
          details.className = 'show-row';
          await capture();
          details.className = 'sized';
          await capture();
          details.className = '';
          row.style.display = 'list-item';
          await capture();
          row.style.display = '';
          details.open = true;
          const opened = await capture();
          return { closed, clones, equal: image === full, changed: image !== opened };
        } finally {
          root.remove();
          style.remove();
        }
      })()`);
      assert(result.equal && result.changed, `disclosure pixels: ${JSON.stringify(result)}`);
      assert(result.closed === 0 && result.clones === 5, `clones: ${JSON.stringify(result)}`);
    },
  },
  {
    name: "a stuck header is captured where it is on screen",
    async run(run) {
      const header = await run(`(async () => {
        const frame = document.createElement('iframe');
        frame.style.cssText = 'position:fixed;inset:0;width:800px;height:600px';
        frame.srcdoc = '<!doctype html><html><head><style>' +
          ':root{--inset:0 auto auto;--slide:all 1s}body{margin:0;background:#fff}' +
          'header{position:sticky;height:40px}' +
          // Behind the header's content, but in front of the page.
          'header::before{content:"";position:absolute;inset:0;z-index:-1;background:#f00}' +
          '</style></head><body><div style="height:120px"></div>' +
          '<header style="inset:var(--inset);transition:var(--slide)"></header>' +
          '<aside style="width:40px;height:40px"></aside>' +
          '<output style="position:fixed;bottom:0;left:380px;width:40px;height:40px;' +
          'background:#00f;z-index:1;transition:opacity 1000s linear,z-index 0s 1000s"></output>' +
          '<div style="height:1000px"></div>' +
          // Sticks to a scroller in the shadow root, which the copy starts at 0.
          '<my-panel style="display:block"><template shadowrootmode="open">' +
          '<div style="height:200px;overflow:auto"><slot></slot></div></template>' +
          '<nav style="position:sticky;top:0;height:40px;background:#00f"></nav>' +
          '<div style="height:1000px"></div></my-panel>' +
          '<div style="height:2000px"></div></body></html>';
        document.documentElement.append(frame);
        try {
          await new Promise((resolve) => (frame.onload = resolve));
          const view = frame.contentWindow;
          const doc = frame.contentDocument;
          const header = doc.querySelector('header');
          doc.querySelector('my-panel').shadowRoot.querySelector('div').scrollTop = 100;
          view.scrollTo(0, 900);
          const slotted = doc.querySelector('nav').getBoundingClientRect().top + view.scrollY;
          const real = header.getBoundingClientRect().top + view.scrollY;
          // By value: putting a declaration back can move it within the text.
          const readInline = () => ['position', 'inset', 'z-index', 'transition'].map((name) =>
            [name, header.style.getPropertyValue(name), header.style.getPropertyPriority(name)].join(' ')).join(';');
          const inline = readInline();
          // Overriding one longhand leaves the others set but unreadable.
          const aside = doc.querySelector('aside');
          Object.assign(aside.style, { position: 'sticky', inset: 'var(--inset)', left: '0px' });
          // A toast that has only just begun to fade out, and then goes behind the page.
          const toast = doc.querySelector('output');
          const opacity = () => Number(view.getComputedStyle(toast).opacity);
          opacity();
          Object.assign(toast.style, { opacity: '0', zIndex: '-1' });
          const script = doc.createElement('script');
          script.type = 'module';
          script.textContent = "import { mountRageLayer } from '/dist/index.js';" +
            "window.engine = mountRageLayer({ initialTool: null, captureMode: 'snapshot' });" +
            "await engine.whenReady(); window.done = true;";
          doc.head.append(script);
          const deadline = performance.now() + 30000;
          while (!view.done && performance.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
          const { contentLayer } = view.engine;
          const pixel = (y) => [...contentLayer.ctx.getImageData(
            Math.round(400 * contentLayer.dpr), Math.round(y * contentLayer.dpr), 1, 1).data].join();
          const result = {
            toast: opacity(),
            toastLayer: view.getComputedStyle(toast).zIndex,
            toastCopy: pixel(real + 580),
            real,
            stuck: pixel(real + 20),
            below: pixel(real + 60),
            natural: pixel(140),
            slotted: pixel(slotted + 20),
            after: header.getBoundingClientRect().top + view.scrollY,
            inline,
            inlineAfter: readInline(),
          };
          doc.documentElement.style.setProperty('--inset', '30px auto auto');
          result.aside = aside.getBoundingClientRect().top;
          view.engine.dispose();
          return result;
        } finally {
          frame.remove();
        }
      })()`);
      assert(header.real === 900, `the header was at ${header.real}px, not stuck at 900px`);
      assert(
        header.stuck === "255,0,0,255",
        `the copy has rgba(${header.stuck}) where the header is on screen`,
      );
      assert(
        header.below === "255,255,255,255" && header.natural === "255,255,255,255",
        `the header was also drawn elsewhere: rgba(${header.below}), rgba(${header.natural})`,
      );
      assert(
        header.slotted === "0,0,255,255",
        `the copy has rgba(${header.slotted}) where the panel's own header is on screen`,
      );
      assert(
        header.after === 900 && header.inlineAfter === header.inline,
        `the real header was left at ${header.after}px with style "${header.inlineAfter}", not "${header.inline}"`,
      );
      assert(
        header.toast > 0.9 && parseInt(header.toastCopy, 10) < 30,
        `the toast's fade was cut short: opacity ${header.toast}, copied as rgba(${header.toastCopy})`,
      );
      assert(
        header.toastLayer === "1",
        `the toast moved to z-index ${header.toastLayer} before it had faded out`,
      );
      assert(
        header.aside === 30,
        `the box is stuck at ${header.aside}px, not at the 30px its variable changed to`,
      );
    },
  },
  {
    name: "snapshot fonts recheck the stylesheet when cloning replaces a face",
    async run(run) {
      const result = await run(`(async () => {
        const frame = document.createElement("iframe");
        // No text, so the browser won't start a new font load. Only the
        // rasterizer requests bytes, and the face keeps the same family.
        // srcdoc inherits its parent's origin even though location.origin is
        // "null". Both same-origin faces must start independent requests.
        frame.srcdoc = '<!doctype html><style>@font-face{font-family:Probe;src:url(/old.woff2)}' +
          '@font-face{font-family:Probe;font-weight:bold;src:url(/old.woff2)}</style>' +
          '<body style="font-family:Probe;height:200px">' +
          '<script type="module">import {RageLayerEngine} from "/dist/index.js";' +
          'window.paths = [];' +
          'window.fetch = async url => { paths.push(String(url)); return new Response("font"); };' +
          'document.body.cloneNode = function(deep) {' +
          '  const sheet = document.querySelector("style");' +
          '  sheet.textContent = sheet.textContent.replace("old.woff2","new.woff2");' +
          '  return Node.prototype.cloneNode.call(this,deep);' +
          '};' +
          'window.engine = new RageLayerEngine({captureMode:"snapshot",surface:false});</script>';
        document.documentElement.append(frame);
        try {
          await new Promise(resolve => frame.onload = resolve);
          const {engine, paths} = frame.contentWindow;
          const mode = await engine.whenReady();
          engine.dispose();
          return {mode, paths};
        } finally {
          frame.remove();
        }
      })()`);
      assert(
        result.mode === "snapshot" &&
          result.paths.slice(0, 2).filter((url) => url.endsWith("/old.woff2")).length === 2 &&
          result.paths.some((url) => url.endsWith("/new.woff2")),
        JSON.stringify(result),
      );
    },
  },
  {
    name: "snapshot fonts follow cross-origin imports and skip excluded subtrees",
    async run(run) {
      // Only a browser can parse @import in a detached document. A second
      // origin makes the sheet unreadable via cssRules but fetchable via CORS.
      const requests = [];
      const files = {
        "/main.css": '@import "sub/fonts.css"; div::before { content: ""; font-family: Icon }',
        "/sub/fonts.css":
          '@import "../main.css"; @font-face { font-family: Probe; src: url(../used.woff2) } @font-face { font-family: Widget; src: url(../ignored.woff2) } @font-face { font-family: Icon; src: url(../icon.woff2) }',
      };
      const cdn = await startStaticServer("/", {
        onRequest(request, response) {
          if (request.headers["sec-fetch-dest"] === "empty") requests.push(request.url);
          response.writeHead(200, {
            "Access-Control-Allow-Origin": "*",
            "Cache-Control": "no-store",
            "Content-Type": files[request.url] ? "text/css" : "font/woff2",
          });
          response.end(files[request.url]);
          return true;
        },
      });
      try {
        // No glyphs, so only the snapshot fetches font bytes. The browser
        // hasn't selected a subset, which must keep Probe eligible.
        const result = await run(`(async () => {
          const frame = document.createElement('iframe');
          frame.srcdoc = '<!doctype html><style>body{margin:0;height:240px}</style>' +
            '<link rel="stylesheet" href="${cdn.origin}/main.css">' +
            '<div style="font-family:Probe"></div>' +
            '<aside data-ragelayer-ignore style="font-family:Widget"></aside>' +
            '<script type="module">import {RageLayerEngine} from "/dist/index.js";' +
            'window.engine = new RageLayerEngine({captureMode:"snapshot",surface:false});</script>';
          document.documentElement.append(frame);
          try {
            await new Promise(resolve => frame.onload = resolve);
            const engine = frame.contentWindow.engine;
            const mode = await engine.whenReady();
            engine.dispose();
            return {mode, rules: frame.contentDocument.styleSheets[0].cssRules.length};
          } finally {
            frame.remove();
          }
        })()`);
        assert(result.mode === "snapshot" && result.rules === 1, JSON.stringify(result));
        assert(
          requests.sort().join() === "/icon.woff2,/main.css,/sub/fonts.css,/used.woff2",
          JSON.stringify(requests),
        );
      } finally {
        await cdn.close();
      }
    },
  },
  {
    name: "a page without a background keeps the browser's own page colour",
    async run(run) {
      const pages = await run(`(async () => {
        const read = async (head) => {
          const frame = document.createElement('iframe');
          frame.style.cssText = 'position:fixed;inset:0;width:400px;height:300px';
          frame.srcdoc = '<!doctype html><html><head>' + head + '</head><body>Hello</body></html>';
          document.documentElement.append(frame);
          try {
            await new Promise((resolve) => (frame.onload = resolve));
            const doc = frame.contentDocument;
            const script = doc.createElement('script');
            script.type = 'module';
            script.textContent = "import { mountRageLayer } from '/dist/index.js';" +
              "window.engine = mountRageLayer({ initialTool: null }); await engine.whenReady(); window.done = true;";
            doc.head.append(script);
            const deadline = performance.now() + 10000;
            while (!frame.contentWindow.done && performance.now() < deadline) {
              await new Promise((resolve) => setTimeout(resolve, 50));
            }
            const { contentLayer } = frame.contentWindow.engine;
            const { data } = contentLayer.ctx.getImageData(200 * contentLayer.dpr, 150 * contentLayer.dpr, 1, 1);
            frame.contentWindow.engine.dispose();
            return [...data];
          } finally {
            frame.remove();
          }
        };
        return { plain: await read(''), dark: await read('<meta name="color-scheme" content="dark">') };
      })()`);
      assert(
        pages.plain.join() === "255,255,255,255",
        `a plain page came out as rgba(${pages.plain}) instead of white`,
      );
      assert(
        pages.dark[3] === 255 && pages.dark[0] < 40,
        `a dark page came out as rgba(${pages.dark})`,
      );
    },
  },
  {
    name: "a page that reflows shorter leaves no blank space below it",
    async run(run) {
      const page = await run(`(async () => {
        const frame = document.createElement('iframe');
        frame.style.cssText = 'position:fixed;top:0;left:0;width:320px;height:400px';
        frame.srcdoc = '<!doctype html><html><head><style>*{transition:all 1s}' +
          'body{margin:0;background:#fff;font:16px/20px sans-serif}p{margin:0}</style></head>' +
          '<body><p>' + 'Words that wrap onto more lines in a narrow window. '.repeat(80) +
          '</p></body></html>';
        document.documentElement.append(frame);
        try {
          await new Promise((resolve) => (frame.onload = resolve));
          const view = frame.contentWindow;
          const root = frame.contentDocument.documentElement;
          const until = async (done) => {
            const deadline = performance.now() + 30000;
            while (!done() && performance.now() < deadline) {
              await new Promise((resolve) => setTimeout(resolve, 50));
            }
          };
          const script = frame.contentDocument.createElement('script');
          script.type = 'module';
          script.textContent = "import { mountRageLayer } from '/dist/index.js';" +
            "window.engine = mountRageLayer({ initialTool: null }); await engine.whenReady(); window.done = true;";
          frame.contentDocument.head.append(script);
          await until(() => view.done);
          const { engine } = view;
          const narrow = root.scrollHeight;
          let captures = 0;
          engine.on('statuschange', () => {
            if (engine.captureStatus === 'snapshot' || engine.captureStatus === 'live') captures++;
          });
          frame.style.width = '800px';
          await until(() => captures > 0);
          const open = root.scrollHeight;
          const copy = engine.contentLayer?.height;
          engine.dispose();
          return { narrow, captures, open, copy, real: root.scrollHeight };
        } finally {
          frame.remove();
        }
      })()`);
      assert(page.captures > 0, "the wider page was never captured again");
      assert(page.real < page.narrow, `the text did not reflow shorter: ${JSON.stringify(page)}`);
      assert(
        page.open === page.real && page.copy === page.real,
        `the page is ${page.real}px tall, but the document was ${page.open}px and the copy ${page.copy}px`,
      );
    },
  },
  {
    name: "a positioned body does not shift or clip the copy",
    async run(run) {
      const pages = await run(`(async () => {
        const open = async (body, options = '', move = false, contents = '', tag = 'div') => {
          const frame = document.createElement('iframe');
          frame.style.cssText = 'position:fixed;top:0;left:0;border:0;width:800px;height:400px';
          frame.srcdoc = '<!doctype html><html style="background:#fff"><head><style>' +
            'body{position:relative;' + body + '}</style></head><body>' +
            '<div id="mark" style="height:40px;background:#f00"></div>' +
            '<div style="height:1000px"></div>' +
            (move === 'transparent' ? '<' + tag + ' style="position:fixed;left:200px;top:0;width:100px;height:40px">' + contents + '</' + tag + '>' : '') +
            '</body></html>';
          document.documentElement.append(frame);
          try {
            await new Promise((resolve) => (frame.onload = resolve));
            const view = frame.contentWindow;
            const doc = frame.contentDocument;
            const root = doc.documentElement;
            view.scrollTo(0, 10);
            // Left, right, top and bottom in the document.
            const edges = (el) => {
              const { left, right, top, bottom } = el.getBoundingClientRect();
              return [left + view.scrollX, right + view.scrollX, top + view.scrollY, bottom + view.scrollY];
            };
            let real = edges(doc.querySelector('#mark'));
            const size = [root.scrollWidth, root.scrollHeight];
            const script = doc.createElement('script');
            script.type = 'module';
            script.textContent = "import { mountRageLayer } from '/dist/index.js';" +
              "window.engine = mountRageLayer({ initialTool: null," + options + " }); await engine.whenReady(); window.done = true;";
            doc.head.append(script);
            const deadline = performance.now() + 30000;
            while (!view.done && performance.now() < deadline) {
              await new Promise((resolve) => setTimeout(resolve, 50));
            }
            if (move === 'class') {
              // Nothing is resized: only the class says that the body moved.
              doc.body.className = 'menu';
              await new Promise((resolve) => setTimeout(resolve, 1000));
              await view.engine.whenReady();
              real = edges(doc.querySelector('#mark'));
            } else if (move) {
              if (move === 'checkpoint' || move === 'fixed' || move === 'transparent') view.engine.checkpoint();
              doc.body.style.position = 'relative';
              doc.body.style.marginLeft = move === 'fixed' ? '0' : '100px';
              real = edges(doc.querySelector('#mark'));
              view.dispatchEvent(new Event('resize'));
              await new Promise((resolve) => setTimeout(resolve, 500));
              await view.engine.whenReady();
            }
            const { container, contentLayer } = view.engine;
            const overlay = edges(container);
            const canvas = edges(contentLayer.canvas);
            const { dpr } = contentLayer;
            const { data, width } = contentLayer.ctx.getImageData(0, 0, 800 * dpr, 100 * dpr);
            const xs = [];
            const ys = [];
            for (let i = 0; i < data.length; i += 4) {
              if (data[i] < 240 || data[i + 1] > 20) continue;
              xs.push((i / 4) % width);
              ys.push(Math.floor(i / 4 / width));
            }
            const least = (list) => list.reduce((a, b) => Math.min(a, b), Infinity) / dpr;
            const most = (list) => (list.reduce((a, b) => Math.max(a, b), -Infinity) + 1) / dpr;
            // As shown: moved along with the overlay, and cut off where it ends.
            const copy = [
              canvas[0] + least(xs),
              Math.min(overlay[1], canvas[0] + most(xs)),
              canvas[2] + least(ys),
              canvas[2] + most(ys),
            ];
            const mode = view.engine.captureStatus;
            const result = { mode, real, copy, overlay, size, open: [root.scrollWidth, root.scrollHeight] };
            if (move === 'transparent') {
              contentLayer.punch(330, 20, 10);
              const undo = view.engine.undo();
              const green = (x) => contentLayer.ctx.getImageData(x * dpr, 20 * dpr, 1, 1).data[1];
              result.restored = [undo, green(230), green(330)];
            } else if (move && move !== 'class') {
              const { engine } = view;
              engine.checkpoint();
              contentLayer.punch(250, 20, 12);
              doc.body.style.marginLeft = '0';
              view.dispatchEvent(new Event('resize'));
              await new Promise((resolve) => setTimeout(resolve, 500));
              await engine.whenReady();
              const alpha = () => engine.contentLayer.ctx.getImageData(250 * dpr, 20 * dpr, 1, 1).data[3];
              result.history = [alpha(), engine.undo(), alpha(), engine.redo(), alpha()];
            }
            view.engine.dispose();
            return result;
          } finally {
            frame.remove();
          }
        };
        // The first thing in the body has a margin, which collapses through it.
        const headed = '#mark{margin-top:21px}';
        const snapshot = "captureMode: 'snapshot'";
        const pages = {
          centred: 'max-width:500px;margin:0 auto',
          'wider than the window': 'min-width:1200px;margin:0}#mark{width:400px}x{',
          'default margin': 'margin:8px',
          'percentage margins': 'max-width:400px;margin:5% 10%;padding:0 5%',
          'heading below a margin': 'max-width:500px;margin:40px auto}' + headed + 'x{',
          'heading, hiding its overflow': 'margin:0;overflow-x:hidden}' + headed + 'x{',
          fixed: 'position:fixed;inset:0;margin:0',
          'bar across the window': 'max-width:500px;margin:0 auto}#mark{position:fixed;left:0;right:0}x{',
          'heading, in a flex container': 'flex:1;margin:8px}html{display:flex}' + headed + 'x{',
          'moved right and down': 'width:500px;margin:0;left:150px;top:30px',
          'moved by its right edge': 'width:500px;margin:0 20px;right:-150px',
          'moved left': 'width:500px;margin:0;padding-left:100px;left:-50px',
          'heading, moved down': 'width:500px;margin:0;top:30px}' + headed + 'x{',
          'heading, moved up': 'width:500px;margin:0;top:-20px}' + headed + 'x{',
          'moved right and down, in a flex container': 'width:500px;margin:8px;left:100px;top:30px}html{display:flex}x{',
          'absolute, moved right and down': 'position:absolute;width:500px;margin:8px;left:100px;top:30px',
          'picture behind the page': 'margin:0}html{background:linear-gradient(#fff,#fff)!important}' +
            '#mark{position:absolute;left:0;right:0;z-index:-1}x{',
        };
        const results = {};
        for (const [name, body] of Object.entries(pages)) {
          results[name] = await open(body);
          results[name + ', snapshot'] = await open(body, snapshot);
        }
        for (const [name, css] of Object.entries({
          'at once': '',
          'with a transition': 'body{left:0;transition:left .3s}',
          // Outside the window until the body makes room for it.
          'with a menu beside it': '#mark{position:absolute;left:-250px;width:250px}',
        })) {
          results['slid after opening, ' + name] = await open(
            'width:500px;margin:0;overflow-x:hidden}' + css + 'body.menu{left:250px}x{', snapshot, 'class'
          );
        }
        results['moved after snapshot'] = await open('width:500px;margin:0', snapshot + ',history:true', true);
        results['moved after static checkpoint'] = await open('position:static;width:500px;margin:0', snapshot + ',history:true', 'checkpoint');
        results['moved after checkpoint with fixed marker'] = await open(
          'width:500px;margin:0 0 0 100px}#mark{position:fixed;left:150px;top:10px;width:60px}x{',
          snapshot + ',history:true', 'fixed'
        );
        results['moved after checkpoint'] = await open('width:500px;margin:0', snapshot + ',history:true', 'checkpoint');
        for (const contents of ['', '<span></span>']) {
          results['behind a transparent fixed overlay' + contents] = await open(
            'width:500px;margin:0}#mark{margin-left:220px;width:20px}x{',
            snapshot + ',history:true', 'transparent', contents
          );
        }
        for (const tag of ['header', 'nav', 'section']) {
          results['behind a transparent fixed overlay, ' + tag] = await open(
            'width:500px;margin:0}#mark{margin-left:220px;width:20px}x{',
            snapshot + ',history:true', 'transparent', '', tag
          );
        }
        return results;
      })()`);
      for (const [name, page] of Object.entries(pages)) {
        const detail = `${name}: ${JSON.stringify(page)}`;
        assert(
          page.overlay.join() === [0, page.size[0], 0, page.size[1]].join(),
          `the overlay does not cover the document, ${detail}`,
        );
        if (name.startsWith("moved after")) {
          assert(page.history.join() === "0,true,255,true,0", `damage or history lost, ${detail}`);
        }
        if (name.startsWith("behind a transparent fixed overlay")) {
          assert(page.restored.join() === "true,255,0", `undo misplaced the marker, ${detail}`);
        }
        // A snapshot ends at the body's edges and paints its background over what
        // is behind the page. Live mode has fixed content where it is in a page
        // that is not scrolled.
        const bar = name.startsWith("bar across the window");
        const behind = name.startsWith("picture behind the page");
        const compared = page.mode !== "live" && (bar || behind) ? 0 : bar ? 2 : 4;
        assert(
          page.copy.slice(0, compared).every((edge, i) => Math.abs(edge - page.real[i]) <= 1),
          `the copy is not where the page is, ${detail}`,
        );
        assert(page.open.join() === page.size.join(), `opening resized the document, ${detail}`);
      }
    },
  },
  {
    name: "a page that styles every div shows its copy, and keeps it whole when the body moves",
    async run(run) {
      // On screen, as the page's own styles could paint something over the copy.
      const reds = async () => {
        const { data } = await browser.cdp.send(
          "Page.captureScreenshot",
          { clip: { x: 0, y: 0, width: 800, height: 400, scale: 1 } },
          browser.sessionId,
        );
        return run(`(async () => {
          const image = new Image();
          image.src = 'data:image/png;base64,${data}';
          await image.decode();
          const canvas = Object.assign(document.createElement('canvas'), { width: 800, height: 400 });
          const ctx = canvas.getContext('2d');
          ctx.drawImage(image, 0, 0, 800, 400);
          return [50, 550].map((x) => {
            const [r, g, b] = ctx.getImageData(x, 200, 1, 1).data;
            return r > 180 && g < 90 && b < 90;
          });
        })()`);
      };
      try {
        await run(`(async () => {
          const frame = document.createElement('iframe');
          frame.id = 'styled';
          frame.style.cssText =
            'position:fixed;top:0;left:0;border:0;width:800px;height:400px;z-index:2147483647';
          frame.srcdoc = '<!doctype html><style>body{position:relative;width:500px;margin:0}' +
            'div{background:#fff}#mark{height:1000px;background:#f00}' +
            '#closed{position:fixed;inset:0;background:rgba(0,0,0,.5);visibility:hidden}</style>' +
            '<div id="mark"></div><div id="closed">Closed</div><script type="module">' +
            "import { mountRageLayer } from '/dist/index.js';" +
            "window.engine = mountRageLayer({ initialTool: null, captureMode: 'snapshot', history: true });" +
            '</scr' + 'ipt>';
          document.documentElement.append(frame);
          await new Promise((resolve) => (frame.onload = resolve));
        })()`);
        const view = "document.querySelector('#styled').contentWindow";
        await until(run, `${view}.engine?.captureStatus === 'snapshot'`, "the snapshot");
        await run("__dd.frames(3)");
        const opened = await reds();
        assert(opened.join() === "true,false", `the copy is not on screen: ${opened}`);

        await run(`(async () => {
          const view = ${view};
          view.engine.checkpoint();
          view.document.body.style.marginLeft = '100px';
          view.dispatchEvent(new Event('resize'));
          await new Promise((resolve) => setTimeout(resolve, 500));
          await __dd.frames(3);
        })()`);
        const moved = await reds();
        assert(moved.join() === "false,true", `the copy did not move with the body: ${moved}`);
      } finally {
        await run(`(() => {
          const frame = document.querySelector('#styled');
          frame?.contentWindow.engine?.dispose();
          frame?.remove();
        })()`);
      }
    },
  },
  {
    name: "a saved copy follows the body through position changes, and fixed menus stay",
    async run(run) {
      const states = await run(`(async () => {
        const frame = document.createElement('iframe');
        frame.style.cssText = 'position:fixed;top:0;left:0;border:0;width:800px;height:400px';
        frame.srcdoc = '<!doctype html><html style="background:#fff"><style>' +
          'body{width:500px;margin:0 0 0 100px;font:20px/40px sans-serif}' +
          'body.placed{position:relative}body.shifted{position:relative;left:100px}body.static{margin-left:20px}' +
          '#mark{height:40px;width:60px;margin-top:300px;background:#f00}' +
          'nav{position:fixed;left:300px;top:0;width:200px;height:40px;background:#00f}' +
          '#menu{position:absolute;left:20px;top:30px;width:100px;height:90px;background:#f0f}' +
          '#wrapper{transform:translateZ(0);height:20px}' +
          '#local{position:fixed;left:0;top:200px;width:60px;height:40px;background:#0ff}' +
          '</style><body><nav><div id="menu"></div></nav><div id="wrapper"><div id="local"></div></div>' +
          '<div id="mark"></div><p id="text">Text</p><div style="height:1000px"></div></body></html>';
        document.documentElement.append(frame);
        try {
          await new Promise((resolve) => (frame.onload = resolve));
          const view = frame.contentWindow;
          const doc = frame.contentDocument;
          const script = doc.createElement('script');
          script.type = 'module';
          script.textContent = "import { mountRageLayer } from '/dist/index.js';" +
            "window.engine = mountRageLayer({ initialTool: null, captureMode: 'snapshot', history: true });" +
            "await engine.whenReady(); window.done = true;";
          doc.head.append(script);
          const deadline = performance.now() + 30000;
          while (!view.done && performance.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
          const { engine } = view;
          engine.checkpoint();
          const states = {};
          // No resize event: only the class says that anything changed.
          for (const name of ['', 'placed', 'shifted', 'static']) {
            doc.body.className = name;
            await new Promise((resolve) => setTimeout(resolve, 600));
            const { contentLayer, container } = engine;
            const { dpr, ctx, renderer } = contentLayer;
            const mask = renderer.textMask;
            const at = (selector, dx, dy) => {
              const { left, top } = doc.querySelector(selector).getBoundingClientRect();
              const { data } = ctx.getImageData((left + dx) * dpr, (top + dy) * dpr, 1, 1);
              const [r, g, b] = Array.from(data, (value) => (value > 200 ? 1 : value < 60 ? 0 : 'x'));
              const name = [r, g, b].join('');
              return { 100: 'red', '001': 'blue', 101: 'magenta', '011': 'cyan', 111: 'white' }[name] ?? name;
            };
            const { left, top } = doc.querySelector('#text').getBoundingClientRect();
            const box = container.getBoundingClientRect();
            const points = {
              mark: at('#mark', 30, 20), beforeMark: at('#mark', -20, 20), afterMark: at('#mark', 80, 20),
              nav: at('nav', 10, 20), menu: at('#menu', 50, 5), overflow: at('#menu', 50, 60),
              ghost: at('nav', 220, 20), local: at('#local', 30, 20), afterLocal: at('#local', 80, 20),
            };
            states[name || 'opened'] = {
              points,
              overlay: [box.left, box.top, box.width],
              window: doc.documentElement.clientWidth,
              // Only where the page is shaded, which not every browser is.
              text: mask && [10, -20].map((dx) =>
                mask.getContext('2d').getImageData((left + dx) / 4, (top + 20) / 4, 1, 1).data[3]),
            };
          }
          engine.dispose();
          return states;
        } finally {
          frame.remove();
        }
      })()`);
      for (const [name, { points, overlay, window, text }] of Object.entries(states)) {
        const detail = `${name}: ${JSON.stringify({ points, overlay, window, text })}`;
        const expected = {
          mark: "red",
          beforeMark: "white",
          afterMark: "white",
          nav: "blue",
          menu: "magenta",
          overflow: "magenta",
          ghost: "white",
          local: "cyan",
          afterLocal: "white",
        };
        for (const [point, color] of Object.entries(expected)) {
          assert(points[point] === color, `${point} is ${points[point]}, ${detail}`);
        }
        assert(overlay.join() === [0, 0, window].join(), `the overlay moved, ${detail}`);
        assert(!text || text.join() === "255,0", `the text mask is elsewhere, ${detail}`);
      }
    },
  },
  {
    name: "a body that scrolls itself gets no scrollbar from the overlay",
    async run(run) {
      const pages = await run(`(async () => {
        const frame = document.createElement('iframe');
        frame.style.cssText = 'position:fixed;top:0;left:0;border:0;width:800px;height:400px';
        const pages = {};
        try {
          // <html> sets an overflow too, or the body has containment, so the
          // body keeps its own.
          for (const [name, body] of Object.entries({
            'full width': 'margin:0;height:100%;overflow:auto',
            centred: 'max-width:500px;margin:0 auto;height:100%;overflow:auto',
            'scrolls after opening': 'width:500px;margin:0 auto;height:100%;overflow:auto',
            'without resize': 'width:500px;margin:0 auto;height:100%;overflow:auto',
            'sideways only': 'max-width:500px;margin:0 auto;overflow-x:auto',
            contained: 'max-width:500px;margin:0 auto;height:100vh;overflow:auto;contain:content}' +
              'html{overflow:visible}x{',
          })) {
            const loaded = new Promise((resolve) => (frame.onload = resolve));
            // A scrollbar that takes up space on every platform.
            frame.srcdoc = '<!doctype html><style>html{height:100%;overflow:hidden}' +
              'body::-webkit-scrollbar{width:15px;height:15px}' +
              'body{position:relative;' + body + '}</style><div style="height:1000px"></div>';
            if (!frame.isConnected) document.documentElement.append(frame);
            await loaded;
            const view = frame.contentWindow;
            const doc = frame.contentDocument;
            const size = () => [doc.documentElement, doc.body].flatMap((el) =>
              [el.clientWidth, el.clientHeight, el.scrollWidth, el.scrollHeight]);
            const withoutResize = name === 'without resize';
            const switchScroll = withoutResize || name === 'scrolls after opening';
            if (switchScroll) doc.body.firstElementChild.style.height = '40px';
            const page = size();
            if (switchScroll) {
              if (!withoutResize) doc.documentElement.style.overflow = 'visible';
              doc.body.style.overflow = 'visible';
            }
            const script = doc.createElement('script');
            script.type = 'module';
            script.textContent = "import { RageLayerEngine } from '/dist/index.js';" +
              "window.engine = new RageLayerEngine({ captureContent: false });";
            doc.head.append(script);
            const deadline = performance.now() + 30000;
            while (!view.engine && performance.now() < deadline) {
              await new Promise((resolve) => setTimeout(resolve, 50));
            }
            if (switchScroll) {
              // Let the initial ResizeObserver delivery settle before switching.
              if (withoutResize) await new Promise((resolve) => setTimeout(resolve, 450));
              else doc.documentElement.style.overflow = '';
              doc.body.style.overflow = '';
              if (withoutResize) await new Promise((resolve) => view.requestAnimationFrame(resolve));
              else view.dispatchEvent(new Event('resize'));
            }
            const open = size();
            view.dispatchEvent(new Event('resize'));
            await new Promise((resolve) => setTimeout(resolve, 200));
            const resized = size();
            doc.body.scrollTo(100, 0);
            pages[name] = { page, open, resized, scrolled: doc.body.scrollLeft };
            view.engine.dispose();
          }
          return pages;
        } finally {
          frame.remove();
        }
      })()`);
      for (const [name, { page, open, resized, scrolled }] of Object.entries(pages)) {
        const detail = `${name}: ${JSON.stringify({ page, open, resized, scrolled })}`;
        assert(open.join() === page.join(), `opening resized the page, ${detail}`);
        assert(resized.join() === page.join(), `a resize added a scrollbar, ${detail}`);
        assert(scrolled === 0, `the body now scrolls sideways, ${detail}`);
      }
    },
  },
  {
    name: "body attributes change placement without a resize or horizontal scrolling",
    async run(run) {
      const states = await run(`(async () => {
        const frame = document.createElement('iframe');
        frame.style.cssText = 'position:fixed;top:0;left:0;border:0;width:1000px;height:400px';
        frame.srcdoc = '<!doctype html><style>html{height:100%;overflow:hidden}' +
          'body{position:relative;width:500px;height:100%;margin:0}body:focus-within,body[data-scroll],body:has(input:checked,details[open],.scroll){overflow:auto}' +
          '</style><body><div id="child"></div><details><summary>More</summary>Short</details><form><input type="checkbox" checked></form>' +
          '<script type="module">document.querySelector("input").checked = false;import { RageLayerEngine } from "/dist/index.js";' +
          'window.engine = new RageLayerEngine({captureContent:false});</script>';
        try {
          const loaded = new Promise((resolve) => (frame.onload = resolve));
          document.documentElement.append(frame);
          await loaded;
          const view = frame.contentWindow;
          const { body, documentElement: root } = frame.contentDocument;
          const read = async () => {
            // Silent changes are only noticed once the browser has laid them out.
            await new Promise((resolve) => setTimeout(resolve, 100));
            await new Promise((resolve) => view.requestAnimationFrame(resolve));
            const { left, width } = view.engine.container.getBoundingClientRect();
            return [left, width, root.scrollWidth, body.scrollWidth];
          };
          await new Promise((resolve) => setTimeout(resolve, 450));
          body.style.marginLeft = '100px';
          const moved = await read();
          body.style.marginLeft = '0';
          await read();
          body.style.transformOrigin = '0 0';
          body.style.transform = 'scaleX(2)';
          const scaled = await read();
          body.style.transform = 'none';
          const unscaled = await read();
          body.setAttribute('data-scroll', '');
          const scrolling = await read();
          body.removeAttribute('data-scroll');
          const restored = await read();
          const checkbox = body.querySelector('input');
          checkbox.checked = true;
          const silent = await read();
          checkbox.checked = false;
          const cleared = await read();
          const own = Object.keys(checkbox);
          body.querySelector('form').reset();
          const formReset = await read();
          checkbox.checked = false;
          const formCleared = await read();
          checkbox.focus();
          const focused = await read();
          checkbox.blur();
          const blurred = await read();
          checkbox.click();
          const checked = await read();
          checkbox.click();
          const unchecked = await read();
          const details = body.querySelector('details');
          const toggle = async () => {
            const toggled = new Promise(resolve => details.addEventListener('toggle', resolve, { once: true }));
            details.open = !details.open;
            await toggled;
            return read();
          };
          const opened = await toggle();
          const closed = await toggle();
          const child = body.querySelector('#child');
          child.className = 'scroll';
          const nested = await read();
          child.className = '';
          const reset = await read();
          frame.contentDocument.querySelector('style').textContent =
            'html{height:100%}html:has(input:checked){overflow:hidden}' +
            'body{position:relative;width:500px;height:100%;margin:0;overflow:auto}';
          await new Promise((resolve) => setTimeout(resolve, 450));
          checkbox.checked = true;
          const rootHidden = await read();
          checkbox.checked = false;
          const rootVisible = await read();
          // The inline transform above would win over the one in the style sheet.
          body.removeAttribute('style');
          frame.contentDocument.querySelector('style').textContent =
            'body{position:relative;width:500px;margin:0}body:has(input:checked){transform:translateX(100px)}';
          await new Promise((resolve) => setTimeout(resolve, 450));
          checkbox.checked = true;
          const translated = await read();
          checkbox.checked = false;
          const untranslated = await read();
          frame.contentDocument.querySelector('style').textContent =
            'body{position:relative;width:500px;margin:0}body:has(input:checked){margin-left:100px}';
          await new Promise((resolve) => setTimeout(resolve, 450));
          checkbox.checked = true;
          const shifted = await read();
          view.engine.dispose();
          return { shifted, own, formReset, formCleared, translated, untranslated, rootHidden, rootVisible, silent, cleared, focused, blurred, nested, reset, opened, closed, moved, scrolling, restored, checked, unchecked, scaled, unscaled };
        } finally {
          frame.remove();
        }
      })()`);
      const detail = JSON.stringify(states);
      assert(
        states.translated.join() === "100,500,1000,500",
        `a silent transform added a scrollbar, ${detail}`,
      );
      assert(
        states.untranslated.join() === "0,1000,1000,1000",
        `placement did not recover, ${detail}`,
      );
      assert(
        states.rootHidden.join() === "0,500,1000,500",
        `root overflow added a scrollbar, ${detail}`,
      );
      assert(states.rootVisible.join() === "0,1000,1000,1000", `root kept it narrow, ${detail}`);
      assert(states.focused.join() === "0,500,1000,500", `focus added a scrollbar, ${detail}`);
      assert(states.blurred.join() === "0,1000,1000,1000", `blur kept it narrow, ${detail}`);
      assert(states.nested.join() === "0,500,1000,500", `child added a scrollbar, ${detail}`);
      assert(states.reset.join() === "0,1000,1000,1000", `overlay stayed narrow, ${detail}`);
      assert(states.moved.join() === "0,1000,1000,900", `margin shifted the overlay, ${detail}`);
      assert(states.scrolling.join() === "0,500,1000,500", `body gained a scrollbar, ${detail}`);
      assert(
        states.scaled[1] === 1000 && states.scaled[2] === 1000,
        `scale widened page, ${detail}`,
      );
      assert(states.unscaled[1] === 1000, `overlay stayed narrow after scaling, ${detail}`);
      assert(
        states.opened.join() === "0,500,1000,500",
        `opening details added a scrollbar, ${detail}`,
      );
      assert(
        states.closed.join() === "0,1000,1000,1000",
        `closing details kept it narrow, ${detail}`,
      );
      assert(
        states.silent.join() === "0,500,1000,500",
        `setting checked added a scrollbar, ${detail}`,
      );
      assert(
        states.cleared.join() === "0,1000,1000,1000",
        `clearing checked left clipping, ${detail}`,
      );
      assert(
        states.formReset.join() === "0,500,1000,500",
        `resetting the form added a scrollbar, ${detail}`,
      );
      assert(
        states.formCleared.join() === "0,1000,1000,1000",
        `clearing it again left clipping, ${detail}`,
      );
      assert(
        states.shifted.slice(0, 3).join() === "0,1000,1000",
        `a silent margin shifted the overlay, ${detail}`,
      );
      assert(states.own.length === 0, `the page's checkbox was changed, ${detail}`);
      assert(states.checked.join() === "0,500,1000,500", `checking added a scrollbar, ${detail}`);
      assert(
        states.unchecked.join() === "0,1000,1000,1000",
        `unchecking kept it narrow, ${detail}`,
      );
      assert(states.restored.join() === "0,1000,1000,1000", `overlay stayed narrow, ${detail}`);
    },
  },
  {
    name: "a body that animates in ends up under the overlay",
    async run(run) {
      const pages = await run(`(async () => {
        const frame = document.createElement('iframe');
        frame.style.cssText = 'position:fixed;top:0;left:0;border:0;width:800px;height:400px';
        const pages = {};
        try {
          for (const [name, body] of Object.entries({
            'sliding up': 'margin:0;animation:in 60s}@keyframes in{from{bottom:-300px;opacity:0}to{bottom:0;opacity:1}',
            'with a transition': 'margin:0;top:0;transition:top 60s}@starting-style{body{top:300px}',
            'with <html>': 'margin:0}html{animation:in 60s}@keyframes in{from{transform:translateY(300px)}',
            'centred, sliding up': 'max-width:500px;margin:0 auto;animation:in 60s}@keyframes in{from{bottom:-300px}',
            'fading in': 'max-width:500px;margin:0 auto;animation:in 60s}@keyframes in{from{opacity:0}',
          })) {
            const loaded = new Promise((resolve) => (frame.onload = resolve));
            // A scrollbar that takes up space on every platform.
            frame.srcdoc = '<!doctype html><style>html::-webkit-scrollbar{width:15px;height:15px}' +
              'body{position:relative;' + body + '}</style><div style="height:1000px"></div>';
            if (!frame.isConnected) document.documentElement.append(frame);
            await loaded;
            const view = frame.contentWindow;
            const doc = frame.contentDocument;
            const running = doc.getAnimations().length;
            const script = doc.createElement('script');
            script.type = 'module';
            script.textContent = "import { RageLayerEngine } from '/dist/index.js';" +
              "window.engine = new RageLayerEngine({ captureContent: false });";
            doc.head.append(script);
            const deadline = performance.now() + 30000;
            while (!view.engine && performance.now() < deadline) {
              await new Promise((resolve) => setTimeout(resolve, 50));
            }
            // The first resize observation places it again while the body moves.
            await new Promise((resolve) => setTimeout(resolve, 200));
            for (const animation of doc.getAnimations()) animation.finish();
            await new Promise((resolve) => setTimeout(resolve, 200));
            const { left, top, width } = view.engine.container.getBoundingClientRect();
            const full = doc.documentElement.clientWidth;
            pages[name] = { running, left, top, width, full };
            // And once more for a body that slides while the overlay is open.
            await doc.body.animate({ left: ['0px', '50px'] }, { duration: 300, fill: 'forwards' }).finished;
            await new Promise((resolve) => setTimeout(resolve, 200));
            const slid = view.engine.container.getBoundingClientRect();
            pages[name + ', then sideways'] = {
              running, left: slid.left, top: slid.top, width: slid.width, full,
            };
            view.engine.dispose();
          }
          return pages;
        } finally {
          frame.remove();
        }
      })()`);
      for (const [name, { running, left, top, width, full }] of Object.entries(pages)) {
        const detail = `${name}: ${JSON.stringify({ running, left, top, width, full })}`;
        assert(running === 1, `the page has no animation to test with, ${detail}`);
        assert(
          left === 0 && top === 0 && width === full,
          `the overlay does not cover the page once it is in place, ${detail}`,
        );
      }
    },
  },
  {
    name: "a zoomed window gets no scrollbar from the overlay",
    async run(run) {
      const pages = await run(`(async () => {
        const frame = document.createElement('iframe');
        // 1000 screen pixels at 150%: 666.67px, which clientWidth calls 667.
        frame.style.cssText = 'position:fixed;top:0;left:0;border:0;height:400px';
        const pages = {};
        try {
          for (const [name, body] of Object.entries({
            static: 'margin:8px',
            positioned: 'position:relative;margin:8px',
            negative: 'position:relative;margin:0 0 0 -20px',
            centred: 'position:relative;max-width:500px;margin:0 auto',
            bodyZoom: 'position:relative;margin:0;width:400px;zoom:2',
            verticalAfterOpen: 'position:relative;margin:0;top:-100px;height:400px',
            scaledAfterOpen: 'position:relative;margin:0;width:500px;transform-origin:0 0',
            negativeAfterOpen: 'position:relative;margin:0 0 0 -100px;width:1000px',
            delayedAfterOpen: 'position:relative;margin:0;width:500px',
            marginAfterOpen: 'position:relative;margin:0;width:500px',
            translatedAfterOpen: 'position:relative;margin:0;width:500px',
            scaledRoot: 'position:relative;margin:0}html{width:50%;transform:scaleX(2);transform-origin:0 0',
          })) {
            const loaded = new Promise((resolve) => (frame.onload = resolve));
            const fullSize = name === 'bodyZoom' || name === 'scaledRoot' || name.endsWith('AfterOpen');
            frame.style.width = fullSize ? '1000px' : '666.6667px';
            frame.style.zoom = fullSize ? '1' : '1.5';
            frame.srcdoc = '<!doctype html><style>body{' + body + '}</style><div style="height:300px"></div>';
            if (!frame.isConnected) document.documentElement.append(frame);
            await loaded;
            const root = frame.contentDocument.documentElement;
            const size = () => [root.clientWidth, root.clientHeight, root.scrollWidth, root.scrollHeight];
            const page = size();
            const script = frame.contentDocument.createElement('script');
            script.type = 'module';
            script.textContent = "import { RageLayerEngine } from '/dist/index.js';" +
              "window.engine = new RageLayerEngine({ captureContent: false });";
            frame.contentDocument.head.append(script);
            const deadline = performance.now() + 30000;
            while (!frame.contentWindow.engine && performance.now() < deadline) {
              await new Promise((resolve) => setTimeout(resolve, 50));
            }
            const { engine } = frame.contentWindow;
            if (name === 'verticalAfterOpen') {
              frame.contentDocument.body.style.transform = 'translateY(100px)';
              frame.contentWindow.dispatchEvent(new Event('resize'));
            } else if (name === 'delayedAfterOpen') {
              const motion = frame.contentDocument.body.animate(
                { marginLeft: ['0px', '100px'] }, { delay: 1000, duration: 1000 },
              );
              motion.pause();
              motion.currentTime = 500;
              frame.contentWindow.dispatchEvent(new Event('resize'));
              motion.currentTime = 1500;
            } else if (name === 'marginAfterOpen') {
              const motion = frame.contentDocument.body.animate(
                { marginLeft: ['0px', '100px'] }, 1000,
              );
              motion.pause();
              motion.currentTime = 500;
              frame.contentWindow.dispatchEvent(new Event('resize'));
            } else if (name.endsWith('AfterOpen')) {
              frame.contentDocument.body.style.transform =
                name === 'scaledAfterOpen' ? 'scaleX(2)' : 'translateX(100px)';
              frame.contentWindow.dispatchEvent(new Event('resize'));
            }
            const { left, width } = engine.container.getBoundingClientRect();
            const open = size();
            frame.contentWindow.scrollTo(100, 0);
            pages[name] = { page, open, left, width, scrolled: frame.contentWindow.scrollX };
            engine.dispose();
          }
          return pages;
        } finally {
          frame.remove();
        }
      })()`);
      for (const [name, { page, open, left, width, scrolled }] of Object.entries(pages)) {
        const detail = `${name}: ${JSON.stringify({ page, open, left, width, scrolled })}`;
        if (name === "bodyZoom") {
          assert(
            width === 800 && scrolled === 0,
            `the zoomed body now scrolls sideways, ${detail}`,
          );
          continue;
        }
        assert(open.join() === page.join(), `opening resized the document, ${detail}`);
        assert(scrolled === 0, `the page now scrolls sideways, ${detail}`);
        if (name === "marginAfterOpen" || name === "delayedAfterOpen") {
          assert(left === 50 && width === 500, `expected the moving body's bounds, ${detail}`);
          continue;
        }
        if (name === "translatedAfterOpen") {
          assert(left === 100 && width === 500, `expected the body's own bounds, ${detail}`);
          continue;
        }
        const fullWidth =
          name.startsWith("scaled") || name === "negativeAfterOpen" || name === "verticalAfterOpen";
        assert(
          Math.abs(left) < 0.05 && Math.abs(width - (fullWidth ? 1000 : 666.6667)) < 0.05,
          `the overlay does not cover the window, ${detail}`,
        );
      }
    },
  },
  {
    name: "disposing puts the real page back and leaves nothing behind",
    async run(run) {
      await run("__dd.engine.dispose()");
      await run("__dd.frames(2)");

      assert(
        await run("getComputedStyle(document.querySelector('main')).visibility !== 'hidden'"),
        "the real page was left hidden after dispose",
      );
      assert(
        await run("!document.body.contains(__dd.engine.container)"),
        "the overlay was left in the document",
      );
      assert(
        await run("document.querySelectorAll('canvas').length === 0"),
        "canvases were left behind after dispose",
      );
    },
  },
];

/**
 * Checks against `examples/vanilla`, which builds its toolbar out of
 * `ToolbarModel` and the host's own markup. Nothing else exercises the
 * published headless path in a real browser.
 */
const exampleChecks = [
  {
    name: "a host-built toolbar renders from the shared model",
    async run(run) {
      await run("document.getElementById('launch').click()");
      // Opening rasterizes the page before the engine — and therefore the
      // toolbar — exists. That takes as long as the machine takes, so wait for
      // the bar rather than for a duration; a fixed sleep is a coin flip on a
      // shared CI runner and reports "0 buttons" when it loses.
      await until(
        run,
        "document.querySelectorAll('#bar button').length > 0",
        "the host toolbar to render",
        CAPTURE_TIMEOUT_MS,
      );

      const count = await run("document.querySelectorAll('#bar button').length");
      assert(count > 10, `the host toolbar rendered ${count} buttons`);
      assert(
        await run(
          "[...document.querySelectorAll('#bar button')].every((b) => b.getAttribute('aria-label'))",
        ),
        "a toolbar button has no accessible name",
      );
      assert(
        (await run(
          "[...document.querySelectorAll('#bar button')].filter((b) => b.tabIndex === 0).length",
        )) === 1,
        "the roving tabindex does not leave exactly one tab stop",
      );
    },
  },
  {
    name: "a tool selected by keyboard can be fired through engine.strike()",
    async run(run) {
      const press = (key) =>
        run(
          `window.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, bubbles: true }))`,
        );

      // Independent of whether the check above already opened the engine —
      // it is filtered out under `--only`, and clicking twice would close it.
      if (!(await run("Boolean(window.__ddExampleEngine)"))) {
        await run("document.getElementById('launch').click()");
      }
      await until(
        run,
        "Boolean(window.__ddExampleEngine)",
        "the example engine to mount",
        CAPTURE_TIMEOUT_MS,
      );
      const mode = await run(
        `window.__ddExampleEngine.whenReady(AbortSignal.timeout(${CAPTURE_TIMEOUT_MS}))`,
      );
      assert(mode === "snapshot" || mode === "live", `example capture settled in ${mode}`);

      // Digit shortcuts still reach the model without a pointer. The canvas
      // itself no longer has a keyboard route, so `strike` is what a host
      // would build one on, and this is the only place it runs for real.
      await press("2");
      assert(
        (await run("window.__ddExampleEngine.tool?.id ?? null")) === "gun",
        "the digit shortcut did not select the second tool",
      );

      // Aim at the heading rather than the viewport centre: the example page
      // is short, so the middle of the viewport can sit over the void below
      // the content, where there is nothing to destroy.
      const target = await run(`(() => {
        const box = (document.querySelector("h1") ?? document.body).getBoundingClientRect();
        return {
          x: Math.round(box.left + box.width / 2),
          y: Math.round(scrollY + box.top + box.height / 2),
        };
      })()`);
      const opacity = `window.__ddExampleEngine.pageOpacityAt(${target.x}, ${target.y})`;

      assert((await run(opacity)) === 1, "the heading was already damaged before the strike");
      assert(
        await run(`window.__ddExampleEngine.strike(${target.x}, ${target.y}, { holdMs: 260 })`),
        "strike() refused to run the selected tool",
      );
      await run("new Promise((resolve) => setTimeout(resolve, 500))");

      assert((await run(opacity)) === 0, "strike() left the page undamaged");
    },
  },
];

/** The framework-neutral ready-made toolbar, exercised through its shadow DOM. */
const customElementChecks = [
  {
    name: "the custom element keeps shared toolbar behavior in a real browser",
    async run(run) {
      await run(`import('/dist/element/index.js').then(() => {
        window.__ddExampleEngine?.dispose();
        const element = document.createElement('rage-layer');
        element.configure({ captureContent: false, history: true });
        document.body.append(element);
        window.__ddElement = element;
      })`);

      const result = await run(`(() => {
        const root = window.__ddElement.shadowRoot;
        const toolbar = root.querySelector('[role="toolbar"]');
        const hammer = root.querySelector('button[aria-label="Hammer"]');
        hammer.focus();
        hammer.click();
        return {
          label: toolbar.getAttribute('aria-label'),
          buttonCount: toolbar.querySelectorAll('button').length,
          focus: root.activeElement?.getAttribute('aria-label'),
          selected: window.__ddElement.rageLayerEngine.tool?.id ?? null,
        };
      })()`);

      assert(result.label === "RageLayer tools", `toolbar label was "${result.label}"`);
      assert(
        result.buttonCount > 20,
        `the ready-made toolbar rendered ${result.buttonCount} buttons`,
      );
      assert(result.focus === "Hammer", `selection lost focus to "${result.focus}"`);
      assert(result.selected === "hammer", `the shared toolbar selected "${result.selected}"`);
    },
  },
  {
    name: "the custom element exposes touch guidance and 44px mobile controls",
    async run(run, { resize }) {
      const original = await run("({ width: innerWidth, height: innerHeight })");
      try {
        await resize(375, 667);
        const result = await run(`(() => {
          const root = window.__ddElement.shadowRoot;
          const toolbar = root.querySelector('[role="toolbar"]');
          const laser = root.querySelector('button[aria-label="Laser Cutter"]');
          laser.dispatchEvent(new PointerEvent('pointerdown', {
            bubbles: true,
            pointerType: 'touch',
          }));
          const controls = [...toolbar.querySelectorAll('button')];
          return {
            guide: root.querySelector('.guide').textContent,
            minWidth: Math.min(...controls.map((button) => button.getBoundingClientRect().width)),
            minHeight: Math.min(...controls.map((button) => button.getBoundingClientRect().height)),
            fontSize: Number.parseFloat(getComputedStyle(root.querySelector('.guide')).fontSize),
            barWidth: toolbar.getBoundingClientRect().width,
            viewportWidth: innerWidth,
          };
        })()`);

        assert(result.guide.includes("Laser Cutter"), "touch did not preview the laser");
        assert(result.guide.includes("clean cut"), "the touch guide omitted the laser gesture");
        assert(result.minWidth >= 44, `a custom-element control was ${result.minWidth}px wide`);
        assert(result.minHeight >= 44, `a custom-element control was ${result.minHeight}px tall`);
        assert(result.fontSize >= 14, `the custom-element guide was ${result.fontSize}px`);
        assert(
          result.barWidth <= result.viewportWidth,
          "the custom-element bar escaped the viewport",
        );
      } finally {
        await resize(original.width, original.height);
        await run("window.__ddElement?.remove(); delete window.__ddElement");
      }
    },
  },
  {
    name: "the custom element keeps its session across moveBefore and disposes on removal",
    async run(run) {
      if (!(await run("typeof Element.prototype.moveBefore === 'function'"))) return;
      const result = await run(`import('/dist/element/index.js').then(async () => {
        const element = document.createElement('rage-layer');
        element.configure({ captureMode: 'snapshot', surface: false, postFX: false });
        const slot = document.createElement('div');
        document.body.append(slot, element);
        try {
          const engine = element.rageLayerEngine;
          const ready = engine.whenReady(AbortSignal.timeout(${CAPTURE_TIMEOUT_MS}));
          slot.moveBefore(element, null);
          const status = await ready;
          engine.setTool('gun');
          engine.strike(100, 100);
          const toolbar = element.shadowRoot.querySelector('[role="toolbar"]');
          document.body.moveBefore(slot, document.body.firstChild);
          const current = element.rageLayerEngine;
          const kept = current === engine && toolbar.isConnected && current.tool?.id === 'gun';
          const damaged = current.pageOpacityAt(100, 100) === 0;
          const restored = current.undo() && current.pageOpacityAt(100, 100) === 1;

          document.body.appendChild(element);
          const fresh = element.rageLayerEngine;
          const restarted = fresh !== engine && !fresh.disposed && engine.disposed;
          element.remove();
          const disposed = fresh.disposed && !fresh.container.isConnected && !element.rageLayerEngine;
          return { status, kept, damaged, restored, restarted, disposed };
        } finally {
          element.remove();
          slot.remove();
        }
      })`);

      assert(result.status === "snapshot", "moving the toolbar interrupted startup");
      assert(result.kept, "moving the parent replaced the toolbar or its session");
      assert(result.damaged && result.restored, "the move lost the shot or its undo checkpoint");
      assert(result.restarted, "appendChild did not replace the session");
      assert(result.disposed, "removal left a session running");
    },
  },
];

const selected = (list) => list.filter((check) => !filter || check.name.includes(filter));

const server = await startStaticServer("/demo/index.html", { onRequest: snapshotImage });
const browser = await launchChrome({
  url: `${server.origin}/demo/index.html`,
  // Software GL: CI runners have no GPU, and the surface shader must still
  // come up there or the fallback would silently become the only tested path.
  flags: ["--use-angle=swiftshader", "--use-gl=angle", "--enable-unsafe-swiftshader"],
  // `--cpu 6` reproduces a CI runner locally; the load-dependent failures in
  // this suite only surface once frames are slow enough to overlap real work.
  cpuRate: Number(readFlag("--cpu", "1")),
});

// A runtime error the page swallowed is still a defect; surface it as one.
const consoleErrors = [];
browser.cdp.on("Runtime.consoleAPICalled", (params) => {
  if (params.type !== "error") return;
  consoleErrors.push(params.args.map((arg) => arg.value ?? arg.description).join(" "));
});

const run = (expression) => evaluate(browser.cdp, browser.sessionId, expression);
const resize = (width, height) =>
  browser.cdp.send(
    "Emulation.setDeviceMetricsOverride",
    { width, height, deviceScaleFactor: 1, mobile: false },
    browser.sessionId,
  );

async function runAll(list, context) {
  let failed = 0;
  for (const check of selected(list)) {
    try {
      await check.run(run, context);
      console.log(`  ok   ${check.name}`);
    } catch (error) {
      failed++;
      console.error(`  FAIL ${check.name}\n       ${error.message}`);
    }
  }
  return failed;
}

let failures = 0;
try {
  await waitFor(
    browser.cdp,
    browser.sessionId,
    "document.documentElement.dataset.ready === 'true'",
    { label: "the demo page to finish booting" },
  );
  await waitFor(browser.cdp, browser.sessionId, "window.engine && window.engine.content", {
    label: "the page capture to complete",
  });
  await run(HARNESS);

  failures += await runAll(checks, { resize });

  // The headless toolbar lives on its own page.
  await run(`location.href = ${JSON.stringify(`${server.origin}/examples/vanilla/index.html`)}`);
  await waitFor(
    browser.cdp,
    browser.sessionId,
    "location.pathname === '/examples/vanilla/index.html' && document.documentElement.dataset.ready === 'true'",
    { label: "the vanilla example to wire up" },
  );

  failures += await runAll(exampleChecks, { resize });
  failures += await runAll(customElementChecks, { resize });

  if (consoleErrors.length > 0) {
    failures++;
    console.error("  FAIL the pages logged no console errors");
    for (const error of consoleErrors) console.error(`       ${error}`);
  }
} finally {
  await browser.close();
  await server.close();
}

const total = selected([...checks, ...exampleChecks, ...customElementChecks]).length;
if (failures > 0) {
  console.error(`\n${failures} of ${total} runtime checks failed.`);
  process.exit(1);
}
console.log(`\nAll ${total} runtime checks passed.`);
