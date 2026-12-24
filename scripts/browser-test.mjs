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
async function until(run, expression, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await run(expression)) return;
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

const checks = [
  {
    name: "the live DOM is captured into a destructible surface",
    async run(run) {
      const status = await run("__dd.engine.captureStatus");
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
                host.requestPaint?.();
                await __dd.frames(3);
                const pixel = ctx.getImageData(32, 32, 1, 1).data;
                if (pixel[red ? 0 : 1] >= 250 && pixel[red ? 1 : 0] <= 5 && pixel[2] <= 5) break;
                if (performance.now() > deadline) return false;
              }
            }
            return true;
          } finally {
            marker.remove();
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
    name: "content below the capture cap stays visible and clickable while open",
    async run(run) {
      const page = await run(`(async () => {
        const frame = document.createElement('iframe');
        frame.style.cssText = 'position:fixed;inset:0;width:400px;height:300px';
        frame.srcdoc = '<!doctype html><html style="background:#fff"><style>.done{visibility:hidden}' +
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
            above: see('above'),
            below: see('below'),
            hidden: see('hidden'),
            more: see('more'),
            important: see('important'),
            boxed: ['row', 'virtual', 'menu'].map(see),
            hit: hit('below'),
          };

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

          // The page dismisses its toast before the layer closes.
          doc.getElementById('toast').style.visibility = 'hidden';
          win.engine.dispose();
          const inline = (id) => doc.getElementById(id).style.visibility;
          return {
            open,
            added,
            restyled,
            toggled,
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
      assert(page.open.below === "visible", "content below the cap was hidden");
      assert(page.open.hit, "content below the cap could not be clicked");
      assert(page.open.hidden === "hidden", "content the page hides was revealed");
      assert(page.open.more === "visible", "the button below the cap was hidden");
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
      const page = await run(`(async () => {
        const frame = document.createElement('iframe');
        frame.style.cssText = 'position:fixed;inset:0;width:800px;height:600px';
        // A body no taller than the screen, whose overflow is the viewport's.
        frame.srcdoc = '<!doctype html><html style="height:100%">' +
          '<body style="margin:0;background:#fff;height:100%;overflow-x:hidden">' +
          '<nav style="position:fixed"><dialog id="outside">Log in</dialog></nav>' +
          '<div id="tip" popover="manual">Tip</div>' +
          '<p style="margin:0;height:12500px">Article</p>' +
          // Its transition must not pass for the chat showing itself.
          '<footer style="height:1000px;transition:all .15s"><button>Destroy this page</button>' +
          '<rage-layer></rage-layer><dialog id="inside">Sign up</dialog>' +
          '<p id="chat" style="position:fixed;right:0;top:0">Chat</p></footer></body></html>';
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
            toolbar: see(element),
            button: see(button),
            hit: button.contains(element.shadowRoot.elementFromPoint(x, y)),
          };
          element.remove();
          const inline = (el) => el.style.visibility;
          return {
            open,
            onTop,
            closed: [doc.body, doc.querySelector('footer'), doc.getElementById('chat'), element].map(inline),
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
      assert(page.open.chat === "hidden", "a fixed element in the footer lay under the copy");
      assert(
        page.onTop.join() === "visible true,visible true,visible true",
        `two dialogs and a popover opened from below the cap were "${page.onTop}"`,
      );
      assert(page.closed.join() === ",,,", `inline visibility came back as "${page.closed}"`);
      assert(page.around.join() === ",,", `the dialogs and popover came back as "${page.around}"`);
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
];

const selected = (list) => list.filter((check) => !filter || check.name.includes(filter));

const server = await startStaticServer("/demo/index.html");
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
