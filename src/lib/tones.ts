/** Tiny WebAudio synth for call tones and subtle UI sounds — no audio assets needed. */

type Ctx = AudioContext;

let sharedCtx: Ctx | null = null;

function getCtx(): Ctx | null {
  try {
    if (!sharedCtx) {
      const AC = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AC) return null;
      sharedCtx = new AC();
    }
    if (sharedCtx.state === 'suspended') void sharedCtx.resume().catch(() => undefined);
    return sharedCtx;
  } catch {
    return null;
  }
}

interface NoteOpts {
  freq: number;
  start?: number;
  duration: number;
  gain?: number;
  type?: OscillatorType;
  sweepTo?: number;
}

function note(ctx: Ctx, dest: AudioNode, opts: NoteOpts): void {
  const { freq, start = 0, duration, gain = 0.05, type = 'sine', sweepTo } = opts;
  try {
    const t0 = ctx.currentTime + start;
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, t0);
    if (sweepTo) osc.frequency.exponentialRampToValueAtTime(sweepTo, t0 + duration);
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(gain, t0 + Math.min(0.04, duration * 0.25));
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + duration);
    osc.connect(g);
    g.connect(dest);
    osc.start(t0);
    osc.stop(t0 + duration + 0.03);
  } catch {
    /* audio is best-effort */
  }
}

export function playMessagePop(): void {
  const ctx = getCtx();
  if (!ctx) return;
  const dest = ctx.destination;
  note(ctx, dest, { freq: 720, duration: 0.09, gain: 0.028, type: 'sine', sweepTo: 980 });
  note(ctx, dest, { freq: 1180, start: 0.055, duration: 0.11, gain: 0.018, type: 'sine' });
}

export function playSendTick(): void {
  const ctx = getCtx();
  if (!ctx) return;
  note(ctx, ctx.destination, { freq: 880, duration: 0.055, gain: 0.016, type: 'triangle' });
}

export function playVanish(): void {
  const ctx = getCtx();
  if (!ctx) return;
  const dest = ctx.destination;
  note(ctx, dest, { freq: 760, duration: 0.42, gain: 0.03, type: 'sine', sweepTo: 170 });
  note(ctx, dest, { freq: 1320, start: 0.02, duration: 0.25, gain: 0.012, type: 'triangle', sweepTo: 420 });
}

export function playConnect(): void {
  const ctx = getCtx();
  if (!ctx) return;
  const dest = ctx.destination;
  note(ctx, dest, { freq: 523.25, duration: 0.15, gain: 0.026, type: 'sine' });
  note(ctx, dest, { freq: 659.25, start: 0.11, duration: 0.18, gain: 0.024, type: 'sine' });
  note(ctx, dest, { freq: 783.99, start: 0.22, duration: 0.28, gain: 0.022, type: 'sine' });
}

/** Soft repeating ringback for the caller. Returns a stop function. */
export function startRingback(): () => void {
  const ctx = getCtx();
  if (!ctx) return () => undefined;
  const dest = ctx.destination;
  const play = () => {
    note(ctx, dest, { freq: 440, duration: 0.55, gain: 0.024, type: 'sine' });
    note(ctx, dest, { freq: 440, start: 0.75, duration: 0.55, gain: 0.024, type: 'sine' });
  };
  play();
  const timer = window.setInterval(play, 3200);
  return () => window.clearInterval(timer);
}

/** Brighter repeating ringtone for an incoming call. Returns a stop function. */
export function startRingtone(): () => void {
  const ctx = getCtx();
  if (!ctx) return () => undefined;
  const dest = ctx.destination;
  const play = () => {
    for (let i = 0; i < 2; i++) {
      const base = i * 0.62;
      note(ctx, dest, { freq: 659.25, start: base, duration: 0.2, gain: 0.04, type: 'sine' });
      note(ctx, dest, { freq: 783.99, start: base + 0.14, duration: 0.3, gain: 0.042, type: 'sine' });
    }
  };
  play();
  const timer = window.setInterval(play, 2600);
  return () => window.clearInterval(timer);
}
