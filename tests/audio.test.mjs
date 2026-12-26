import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { SoundEngine } from "../src/audio.ts";
import "./support/dom.mjs";

function audioParam(value = 0) {
  return {
    value,
    setValueAtTime() {},
    exponentialRampToValueAtTime() {},
    setTargetAtTime(next) {
      this.value = next;
    },
  };
}

function audioNode(extra = {}) {
  return {
    disconnects: 0,
    connect(next) {
      return next;
    },
    disconnect() {
      this.disconnects++;
    },
    ...extra,
  };
}

function fakeAudioContext() {
  const sources = [];
  class FakeAudioContext {
    static sources = sources;
    sampleRate = 8;
    state = "running";
    currentTime = 0;
    destination = audioNode();
    createGain() {
      return audioNode({ gain: audioParam() });
    }
    createBuffer() {
      return { getChannelData: () => new Float32Array(16) };
    }
    createOscillator() {
      return audioNode({ frequency: audioParam(), start() {}, stop() {} });
    }
    createBufferSource() {
      const source = audioNode({
        loop: false,
        playbackRate: { value: 1 },
        starts: 0,
        stops: 0,
        start() {
          this.starts++;
        },
        stop(time) {
          this.stopTime = time;
          this.stops++;
        },
      });
      sources.push(source);
      return source;
    }
    createBiquadFilter() {
      return audioNode({ frequency: audioParam(), Q: audioParam() });
    }
    async suspend() {
      this.state = "suspended";
    }
    async resume() {
      this.state = "running";
    }
    close() {}
  }
  return FakeAudioContext;
}

describe("audio lifecycle", () => {
  let original;

  beforeEach(() => {
    original = window.AudioContext;
    window.AudioContext = fakeAudioContext();
  });

  afterEach(() => {
    window.AudioContext = original;
  });

  test("a faded loop is stopped, disconnected and removed", async () => {
    const sound = new SoundEngine();
    sound.enabled = true;
    sound.loop("water", 0.3);
    const source = window.AudioContext.sources[0];

    sound.loop("water", 0);
    await Bun.sleep(360);

    expect(source.stops).toBe(1);
    expect(source.disconnects).toBe(1);
    expect(sound.loops.size).toBe(0);
    sound.dispose();
  });

  test("resuming during the fade keeps and reuses the existing source", async () => {
    const sound = new SoundEngine();
    sound.enabled = true;
    sound.loop("saw", 0.25);
    const source = window.AudioContext.sources[0];

    sound.loop("saw", 0);
    await Bun.sleep(80);
    sound.loop("saw", 0.2);
    await Bun.sleep(300);

    expect(source.stops).toBe(0);
    expect(window.AudioContext.sources).toHaveLength(1);
    expect(sound.loops.size).toBe(1);
    sound.dispose();
  });

  test("a loop name outside the built-in set plays the generic voice", () => {
    const sound = new SoundEngine();
    sound.enabled = true;
    // Untyped custom tools can pass any name; it must not throw mid-frame.
    expect(() => sound.loop("drill", 0.2)).not.toThrow();
    expect(window.AudioContext.sources).toHaveLength(1);
    expect(sound.loops.size).toBe(1);
    sound.dispose();
  });

  test("disposing during a fade cancels delayed teardown", async () => {
    const sound = new SoundEngine();
    sound.enabled = true;
    sound.loop("void", 0.2);
    const source = window.AudioContext.sources[0];

    sound.loop("void", 0);
    sound.dispose();
    await Bun.sleep(360);

    expect(source.stops).toBe(1);
    expect(source.disconnects).toBe(1);
    expect(sound.loops.size).toBe(0);
  });

  describe("mute", () => {
    const timers = new Map();
    const { setTimeout, clearTimeout } = window;
    let id = 0;
    let sound;

    beforeEach(() => {
      window.setTimeout = (fn) => {
        timers.set(++id, fn);
        return id;
      };
      window.clearTimeout = (key) => timers.delete(key);
      sound = new SoundEngine();
      sound.enabled = true;
    });

    afterEach(() => {
      sound.dispose();
      timers.clear();
      window.setTimeout = setTimeout;
      window.clearTimeout = clearTimeout;
    });

    function tick() {
      const [key, fn] = timers.entries().next().value;
      timers.delete(key);
      return fn();
    }

    test("drains loops and the longest effect on the audio clock, then wakes", async () => {
      sound.loop("fire", 0.3);
      sound.boom();
      const ctx = sound.ctx;
      const [loop, , tail] = window.AudioContext.sources;
      sound.enabled = false;
      sound.enabled = false;
      tick();
      expect(loop.disconnects).toBe(1);
      ctx.currentTime = tail.stopTime - 0.01;
      await tick();
      expect(ctx.state).toBe("running");
      ctx.currentTime += 0.2;
      await tick();
      expect(ctx.state).toBe("suspended");
      expect(timers.size).toBe(0);
      sound.enabled = true;
      sound.loop("fire", 0);
      expect(ctx.state).toBe("suspended");
      sound.shot();
      expect(ctx.state).toBe("running");
    });

    test("re-enabling or disposing cancels pending suspension", () => {
      sound.enabled = false;
      expect(sound.ctx).toBeNull();
      sound.enabled = true;
      sound.shot();
      sound.enabled = false;
      expect(timers.size).toBe(1);
      sound.enabled = true;
      expect(timers.size).toBe(0);
      sound.enabled = false;
      sound.dispose();
      expect(timers.size).toBe(0);
    });

    test("an immediate re-mute drains shots started during suspension", async () => {
      sound.shot();
      const ctx = sound.ctx;
      const suspend = ctx.suspend.bind(ctx);
      ctx.suspend = async () => {
        await Promise.resolve();
        await suspend();
      };
      sound.enabled = false;
      ctx.currentTime = 2;
      const pending = tick();
      sound.enabled = true;
      sound.shot();
      sound.enabled = false;
      await pending;
      expect(ctx.state).toBe("running");
      ctx.currentTime = 4;
      await tick();
      expect(ctx.state).toBe("suspended");
    });

    test("missing or rejected suspension leaves playback available", async () => {
      sound.shot();
      const ctx = sound.ctx;
      ctx.suspend = undefined;
      sound.enabled = false;
      expect(timers.size).toBe(0);
      sound.enabled = true;
      ctx.suspend = () => Promise.reject(new Error("unavailable"));
      sound.enabled = false;
      ctx.currentTime = 2;
      await tick();
      expect(ctx.state).toBe("running");
      expect(timers.size).toBe(0);
    });

    test("mute leaves a blocked context alone and a later gesture can retry", async () => {
      sound.shot();
      const ctx = sound.ctx;
      ctx.state = "suspended";
      const resume = ctx.resume;
      let attempts = 0;
      ctx.resume = async () => {
        attempts++;
        throw new Error("blocked");
      };
      sound.enabled = false;
      await tick();
      sound.enabled = true;
      expect(attempts).toBe(0);
      sound.thunk();
      expect(attempts).toBe(1);
      ctx.resume = resume;
      sound.thunk();
      expect(ctx.state).toBe("running");
    });
  });
});
