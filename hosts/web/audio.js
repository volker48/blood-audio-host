// Thin Web Audio adapter executing Blood `audio_host.AudioCmd` (20-byte structs).

export const AUDIO_CMD_BYTES = 20;

/** @param {{ files: Record<number, string> | string[], defaultMusic?: number }} config */
export function createAudioPlayer({ files, defaultMusic }) {
  /** @type {AudioContext | null} */
  let ctx = null;
  /** @type {GainNode | null} */
  let master = null;
  let effects, music;
  let soundEnabled = true;
  let musicEnabled = true;
  const cache = new Map();
  let muted = false;
  let masterGain = 1.0;
  let currentMusic = null;
  let desiredMusic = defaultMusic === undefined
    ? null
    : { trackId: defaultMusic, gain: 0.3, fade: 1.5 };

  function ensureContext() {
    if (ctx) {
      if (ctx.state === "suspended") ctx.resume().catch((error) => console.error("Cannot resume audio", error));
      return ctx;
    }
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    ctx = new AC();
    master = ctx.createGain();
    master.gain.value = muted ? 0 : masterGain;
    master.connect(ctx.destination);
    effects = ctx.createGain();
    music = ctx.createGain();
    effects.gain.value = Number(soundEnabled);
    music.gain.value = Number(musicEnabled);
    effects.connect(master);
    music.connect(master);
    return ctx;
  }

  async function loadBuffer(soundId) {
    if (cache.has(soundId)) return cache.get(soundId);
    const url = files[soundId];
    if (!url) {
      console.warn("Unknown audio clip", soundId);
      return null;
    }
    const promise = fetch(url)
      .then((response) => {
        if (!response.ok) throw new Error("HTTP " + response.status);
        return response.arrayBuffer();
      })
      .then((bytes) => ctx.decodeAudioData(bytes))
      .catch((error) => {
        cache.delete(soundId);
        console.error("Cannot load audio clip", soundId, error);
        return null;
      });
    cache.set(soundId, promise);
    return promise;
  }

  async function playOneShot(soundId, gain, pitch, pan) {
    if (muted || !soundEnabled) return;
    const ac = ensureContext();
    if (!ac || !master) return;
    const buf = await loadBuffer(soundId);
    if (!buf || muted || !soundEnabled) return;
    const src = ac.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = pitch;
    const g = ac.createGain();
    g.gain.value = gain;
    if (ac.createStereoPanner) {
      const p = ac.createStereoPanner();
      p.pan.value = pan;
      src.connect(g).connect(p).connect(effects);
    } else {
      src.connect(g).connect(effects);
    }
    src.start();
  }

  function ramp(param, target, fade) {
    const now = ctx.currentTime;
    const value = param.value;
    param.cancelScheduledValues(now);
    param.setValueAtTime(value, now);
    param.linearRampToValueAtTime(target, now + fade);
  }

  function stopCurrent(fade) {
    if (!currentMusic) return;
    ramp(currentMusic.volume, 0, fade);
    currentMusic.src.stop(ctx.currentTime + fade);
    currentMusic = null;
  }

  async function startMusic(request) {
    if (!request || muted) return;
    const ac = ensureContext();
    if (!ac) return;
    const { trackId, gain, fade } = request;
    if (currentMusic?.trackId === trackId) {
      ramp(currentMusic.volume, gain, fade);
      return;
    }
    const buf = await loadBuffer(trackId);
    // A later selection or stop supersedes an in-flight decode.
    if (!buf || muted || desiredMusic !== request || currentMusic?.trackId === trackId) return;
    stopCurrent(fade);
    const src = ac.createBufferSource();
    src.buffer = buf;
    src.loop = true;
    const g = ac.createGain();
    g.gain.value = 0;
    ramp(g.gain, gain, fade);
    src.connect(g).connect(music);
    src.start();
    currentMusic = { trackId, src, volume: g.gain };
  }

  function unlock() {
    ensureContext();
    if (!currentMusic) startMusic(desiredMusic);
  }

  function setMuted(next) {
    muted = Boolean(next);
    if (master && ctx) master.gain.setTargetAtTime(muted ? 0 : masterGain, ctx.currentTime, 0.05);
    if (!muted && ctx) startMusic(desiredMusic);
  }

  function setSoundEnabled(next) {
    soundEnabled = Boolean(next);
    if (effects) effects.gain.setTargetAtTime(Number(soundEnabled), ctx.currentTime, 0.02);
  }

  function setMusicEnabled(next) {
    musicEnabled = Boolean(next);
    if (music) music.gain.setTargetAtTime(Number(musicEnabled), ctx.currentTime, 0.05);
  }

  function drain(buffer, ptr, count) {
    if (!count) return;
    const view = new DataView(buffer, ptr, count * AUDIO_CMD_BYTES);
    for (let i = 0; i < count; i++) {
      const off = i * AUDIO_CMD_BYTES;
      const tag = view.getUint32(off, true);
      if (tag === 0) {
        playOneShot(
          view.getUint32(off + 4, true),
          view.getFloat32(off + 8, true),
          view.getFloat32(off + 12, true),
          view.getFloat32(off + 16, true),
        );
      } else if (tag === 1) {
        desiredMusic = {
          trackId: view.getUint32(off + 4, true),
          gain: view.getFloat32(off + 8, true),
          fade: view.getFloat32(off + 12, true),
        };
        startMusic(desiredMusic);
      } else if (tag === 2) {
        desiredMusic = null;
        stopCurrent(view.getFloat32(off + 4, true));
      } else if (tag === 3) {
        masterGain = view.getFloat32(off + 4, true);
        if (master && !muted) master.gain.setValueAtTime(masterGain, ctx.currentTime);
      } else {
        throw new RangeError("Unknown audio command " + tag);
      }
    }
  }

  return { unlock, setSoundEnabled, setMusicEnabled, setMuted, isMuted: () => muted, drain };
}
