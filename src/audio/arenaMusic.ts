/**
 * Arena music: a small generative composer that plays a themed score for each arena, entirely in Web Audio.
 *
 * Every arena gets its own instruments, scale, chord progression, tempo and room:
 *   Deep Space      slow Lydian pads, distant bells, a sub drone, long reverb
 *   Stadium         a calm open-air morning: felt piano arpeggios in G, warm pad, light shaker, birds and breeze
 *   Palace          tanpura drone, sitar phrases in raga Yaman with glides, soft tabla (keherwa)
 *   Library         quiet study piano in F, sparse melody, lots of space, no percussion
 *   Kyoto           koto in the In scale, shakuhachi breaths, wind chimes, water drops
 *   Pharaoh Sands   oud in Hijaz, ney flute, low strings drone, frame drum (maqsum), desert wind
 *   Metropolis      late-night jazz: Rhodes ii–V–I in E♭, walking bass, brushed swing, city hum
 *   Spanish Café    nylon guitar on the Andalusian cadence, rasgueado strums, soft cajón
 *
 * Notes are scheduled ahead on the audio clock (not timers), so tempo stays steady even when the page is busy.
 */
import type { ArenaId } from './soundEngine.ts';

export interface MusicHandle {
  stop(): void;
}

type Theme = {
  bpm: number;
  /** Seconds of reverb tail and how much of the mix goes to it. */
  room: { seconds: number; wet: number };
  /** Output trim so every arena plays at a similar loudness. */
  level?: number;
  /** Delay for odd eighth notes, as a fraction of a sixteenth (jazz swing). */
  swing?: number;
  setup?(k: Kit): void;
  step(k: Kit, step: number, t: number): void;
};

const mtof = (m: number) => 440 * Math.pow(2, (m - 69) / 12);
const pick = <T,>(a: readonly T[]) => a[Math.floor(Math.random() * a.length)];
const chance = (p: number) => Math.random() < p;

/** The instrument kit: every voice connects into the theme's dry bus and its reverb send. */
export class Kit {
  readonly ctx: BaseAudioContext;
  readonly dry: GainNode;
  readonly send: GainNode;
  readonly spb: number; // seconds per sixteenth
  private noise: AudioBuffer;
  private sustained: (AudioScheduledSourceNode | { stop(): void })[] = [];
  private tremolo: GainNode | null = null;
  private waves = new Map<string, PeriodicWave>();

  /** A single-oscillator waveform: `amp(n)` gives the n-th harmonic's amplitude. One oscillator, not a stack. */
  private wave(key: string, amp: (n: number) => number, harmonics = 24): PeriodicWave {
    let w = this.waves.get(key);
    if (!w) {
      const real = new Float32Array(harmonics + 1);
      const imag = new Float32Array(harmonics + 1);
      for (let n = 1; n <= harmonics; n++) imag[n] = amp(n);
      w = this.ctx.createPeriodicWave(real, imag);
      this.waves.set(key, w);
    }
    return w;
  }

  constructor(ctx: BaseAudioContext, dry: GainNode, send: GainNode, bpm: number) {
    this.ctx = ctx;
    this.dry = dry;
    this.send = send;
    this.spb = 60 / bpm / 4;
    const len = ctx.sampleRate * 2;
    this.noise = ctx.createBuffer(1, len, ctx.sampleRate);
    const d = this.noise.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
  }

  /**
   * Route a voice to the mix, with `wet` of it also going to the reverb. Voices share a handful of
   * pan/send buses (rounded) instead of each building its own panner and send: far fewer live nodes.
   */
  private buses = new Map<string, AudioNode>();
  private out(node: AudioNode, wet = 1, pan = 0) {
    const p = Math.round(pan * 4) / 4;
    const w = Math.round(wet * 4) / 4;
    const key = `${p}|${w}`;
    let bus = this.buses.get(key);
    if (!bus) {
      const g = this.ctx.createGain();
      let n: AudioNode = g;
      if (p) {
        const sp = this.ctx.createStereoPanner();
        sp.pan.value = p;
        g.connect(sp);
        n = sp;
      }
      n.connect(this.dry);
      if (w > 0) {
        const sg = this.ctx.createGain();
        sg.gain.value = w;
        n.connect(sg).connect(this.send);
      }
      bus = g;
      this.buses.set(key, bus);
    }
    node.connect(bus);
  }

  stopAll() {
    for (const s of this.sustained) {
      try {
        s.stop();
      } catch {
        // already stopped
      }
    }
    this.sustained = [];
  }

  // ------------------------------------------------------------------ pitched voices

  /** Plucked string. `tone` shapes the brightness/decay/body of guitar, koto, oud, sitar, harp and tanpura. */
  pluck(m: number, t: number, vel: number, tone: 'nylon' | 'koto' | 'oud' | 'sitar' | 'harp' | 'tanpura' = 'nylon', opts: { glideFrom?: number; pan?: number; decay?: number } = {}) {
    const c = this.ctx;
    const f = mtof(m);
    const P = {
      nylon: { bright: 2600, decay: 1.6, saw: 0.22, q: 0.8, buzz: 0 },
      koto: { bright: 4200, decay: 1.9, saw: 0.3, q: 3.5, buzz: 0 },
      oud: { bright: 1900, decay: 1.0, saw: 0.35, q: 1.6, buzz: 0 },
      sitar: { bright: 5200, decay: 2.2, saw: 0.55, q: 5, buzz: 0.35 },
      harp: { bright: 3800, decay: 2.6, saw: 0.12, q: 0.7, buzz: 0 },
      tanpura: { bright: 3400, decay: 4.2, saw: 0.6, q: 4, buzz: 0.5 },
    }[tone];
    const decay = opts.decay ?? P.decay;
    // Triangle body plus a share of sawtooth bite, baked into one waveform per tone.
    const string = this.wave(`pluck-${tone}`, n => (n % 2 ? (8 / (Math.PI * Math.PI * n * n)) * (((n - 1) / 2) % 2 ? -1 : 1) : 0) + P.saw * (2 / (Math.PI * n)) * (n % 2 ? 1 : -1));
    const o1 = c.createOscillator();
    o1.setPeriodicWave(string);
    for (const o of [o1]) {
      if (opts.glideFrom !== undefined) {
        o.frequency.setValueAtTime(mtof(opts.glideFrom), t);
        o.frequency.exponentialRampToValueAtTime(f, t + 0.14);
      } else {
        // A plucked string starts a touch sharp and settles.
        o.frequency.setValueAtTime(f * 1.004, t);
        o.frequency.exponentialRampToValueAtTime(f, t + 0.03);
      }
    }
    const lp = c.createBiquadFilter();
    lp.type = 'lowpass';
    lp.Q.value = P.q;
    lp.frequency.setValueAtTime(Math.min(16000, P.bright + f * 2), t);
    lp.frequency.exponentialRampToValueAtTime(Math.max(220, f * 1.3), t + decay * 0.55);
    const g = c.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(vel, t + 0.004);
    g.gain.exponentialRampToValueAtTime(0.0008, t + decay);
    o1.connect(lp);
    lp.connect(g);
    // Sitar / tanpura "jawari": a resonant buzz band that rides above the note.
    if (P.buzz) {
      const bp = c.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.setValueAtTime(f * 6, t);
      bp.frequency.exponentialRampToValueAtTime(f * 3, t + decay * 0.7);
      bp.Q.value = 6;
      const bg = c.createGain();
      bg.gain.value = P.buzz;
      o1.connect(bp).connect(bg).connect(g);
    }
    this.out(g, 1, opts.pan ?? 0);
    o1.start(t);
    o1.stop(t + decay + 0.05);
    // Finger/plectrum attack (only audible on the louder notes, so skip it on soft ones).
    if (vel >= 0.08) this.noiseHit(t, 'highpass', 3000, 0.7, 0.012, vel * 0.25, opts.pan ?? 0, 0.5);
  }

  /** Felt piano: a few decaying partials through a soft lowpass. */
  piano(m: number, t: number, vel: number, dur = 2.5, pan = 0) {
    const c = this.ctx;
    const f = mtof(m);
    const lp = c.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(900 + vel * 5000 + f, t);
    lp.frequency.exponentialRampToValueAtTime(600 + f, t + dur);
    const g = c.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(vel, t + 0.006);
    g.gain.exponentialRampToValueAtTime(vel * 0.35, t + 0.35);
    g.gain.exponentialRampToValueAtTime(0.0006, t + dur);
    lp.connect(g);
    // Hammer brightness fades through the lowpass sweep, so one rich oscillator does the work of a partial stack.
    const o = c.createOscillator();
    o.setPeriodicWave(this.wave('piano', n => [0, 1.3, 0.42, 0.16, 0.07, 0.035, 0.015][n] ?? 0, 6));
    o.frequency.value = f;
    o.connect(lp);
    o.start(t);
    o.stop(t + dur + 0.05);
    this.out(g, 1, pan);
  }

  /** Rhodes-style electric piano (two-operator FM) through a shared tremolo. */
  epiano(m: number, t: number, vel: number, dur = 1.6, pan = 0) {
    const c = this.ctx;
    const f = mtof(m);
    const car = c.createOscillator();
    car.frequency.value = f;
    const mod = c.createOscillator();
    mod.frequency.value = f;
    const idx = c.createGain();
    idx.gain.setValueAtTime(f * (1.2 + vel * 4), t);
    idx.gain.exponentialRampToValueAtTime(f * 0.15, t + 0.6);
    mod.connect(idx).connect(car.frequency);
    const tine = c.createOscillator();
    tine.frequency.value = f * 4;
    const tg = c.createGain();
    tg.gain.setValueAtTime(vel * 0.12, t);
    tg.gain.exponentialRampToValueAtTime(0.0001, t + 0.25);
    const g = c.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(vel, t + 0.005);
    g.gain.exponentialRampToValueAtTime(vel * 0.4, t + 0.5);
    g.gain.setValueAtTime(vel * 0.4, t + Math.max(0.5, dur - 0.25));
    g.gain.exponentialRampToValueAtTime(0.0005, t + dur + 0.4);
    car.connect(g);
    tine.connect(tg).connect(g);
    if (!this.tremolo) {
      this.tremolo = c.createGain();
      this.tremolo.gain.value = 0.85;
      const lfo = c.createOscillator();
      lfo.frequency.value = 4.6;
      const depth = c.createGain();
      depth.gain.value = 0.15;
      lfo.connect(depth).connect(this.tremolo.gain);
      lfo.start();
      this.sustained.push(lfo);
      this.out(this.tremolo, 1);
    }
    g.connect(this.tremolo);
    if (pan) {
      // The tremolo bus is centred; pan is ignored for the e-piano.
    }
    for (const o of [car, mod, tine]) {
      o.start(t);
      o.stop(t + dur + 0.5);
    }
  }

  /** Bell / chime (FM, inharmonic ratio). */
  bell(m: number, t: number, vel: number, decay = 4, pan = 0, ratio = 3.5) {
    const c = this.ctx;
    const f = mtof(m);
    const car = c.createOscillator();
    car.frequency.value = f;
    const mod = c.createOscillator();
    mod.frequency.value = f * ratio;
    const idx = c.createGain();
    idx.gain.setValueAtTime(f * 1.6, t);
    idx.gain.exponentialRampToValueAtTime(f * 0.05, t + decay * 0.6);
    mod.connect(idx).connect(car.frequency);
    const g = c.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(vel, t + 0.004);
    g.gain.exponentialRampToValueAtTime(0.0003, t + decay);
    car.connect(g);
    this.out(g, 1.4, pan);
    for (const o of [car, mod]) {
      o.start(t);
      o.stop(t + decay + 0.05);
    }
  }

  /** Breathy flute: shakuhachi, ney, bansuri. */
  flute(m: number, t: number, dur: number, vel: number, opts: { breath?: number; slideFrom?: number; pan?: number } = {}) {
    const c = this.ctx;
    const f = mtof(m);
    const o = c.createOscillator();
    o.type = 'sine';
    const o2 = c.createOscillator();
    o2.type = 'sine';
    if (opts.slideFrom !== undefined) {
      o.frequency.setValueAtTime(mtof(opts.slideFrom), t);
      o.frequency.exponentialRampToValueAtTime(f, t + 0.22);
    } else o.frequency.setValueAtTime(f, t);
    o2.frequency.value = f * 2;
    const vib = c.createOscillator();
    vib.frequency.value = 5.1;
    const vd = c.createGain();
    vd.gain.setValueAtTime(0, t);
    vd.gain.linearRampToValueAtTime(f * 0.007, t + Math.min(0.6, dur * 0.5));
    vib.connect(vd).connect(o.frequency);
    const g = c.createGain();
    const a = Math.min(0.25, dur * 0.3);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(vel, t + a);
    g.gain.setValueAtTime(vel * 0.85, t + Math.max(a, dur - 0.3));
    g.gain.linearRampToValueAtTime(0.0001, t + dur);
    const g2 = c.createGain();
    g2.gain.value = 0.1;
    o.connect(g);
    o2.connect(g2).connect(g);
    this.out(g, 1.2, opts.pan ?? 0);
    for (const n of [o, o2, vib]) {
      n.start(t);
      n.stop(t + dur + 0.05);
    }
    // Breath noise at the note's pitch region.
    const breath = opts.breath ?? 0.25;
    if (breath > 0) {
      const src = c.createBufferSource();
      src.buffer = this.noise;
      src.loop = true;
      const bp = c.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.value = f * 1.6;
      bp.Q.value = 1.4;
      const ng = c.createGain();
      ng.gain.setValueAtTime(0.0001, t);
      ng.gain.linearRampToValueAtTime(vel * breath * 1.6, t + a * 0.6);
      ng.gain.linearRampToValueAtTime(vel * breath * 0.6, t + a * 2);
      ng.gain.linearRampToValueAtTime(0.0001, t + dur);
      src.connect(bp).connect(ng);
      this.out(ng, 1.2, opts.pan ?? 0);
      src.start(t, Math.random());
      src.stop(t + dur + 0.05);
    }
  }

  /** Round bass (upright / synth sub). */
  bass(m: number, t: number, dur: number, vel: number) {
    const c = this.ctx;
    const f = mtof(m);
    const o = c.createOscillator();
    o.type = 'triangle';
    o.frequency.value = f;
    const s = c.createOscillator();
    s.type = 'sine';
    s.frequency.value = f;
    const lp = c.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(900, t);
    lp.frequency.exponentialRampToValueAtTime(260, t + 0.3);
    const g = c.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(vel, t + 0.012);
    g.gain.exponentialRampToValueAtTime(vel * 0.45, t + 0.3);
    g.gain.exponentialRampToValueAtTime(0.0005, t + dur);
    o.connect(lp);
    s.connect(lp);
    lp.connect(g);
    this.out(g, 0.15);
    for (const n of [o, s]) {
      n.start(t);
      n.stop(t + dur + 0.05);
    }
  }

  /** Slow pad chord: detuned triangles, soft attack and release. */
  pad(notes: number[], t: number, dur: number, vel: number, cutoff = 1200, attack = 1.4) {
    const c = this.ctx;
    const lp = c.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(cutoff * 0.6, t);
    lp.frequency.linearRampToValueAtTime(cutoff, t + attack + 0.5);
    const g = c.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(vel, t + attack);
    g.gain.setValueAtTime(vel, t + Math.max(attack, dur - 0.2));
    g.gain.linearRampToValueAtTime(0.0001, t + dur + 1.6);
    lp.connect(g);
    this.out(g, 1.1);
    // One oscillator per note, alternately detuned, gives the chorus of a pad at half the cost of pairs.
    const og = c.createGain();
    og.gain.value = 1.4 / notes.length;
    og.connect(lp);
    notes.forEach((m, i) => {
      const o = c.createOscillator();
      o.type = 'triangle';
      o.frequency.value = mtof(m);
      o.detune.value = i % 2 ? 7 : -7;
      o.connect(og);
      o.start(t);
      o.stop(t + dur + 1.7);
    });
  }

  /** A note that holds until the music stops (drones). */
  drone(m: number, vel: number, type: OscillatorType = 'sine', cutoff = 800) {
    const c = this.ctx;
    const t = c.currentTime;
    const o = c.createOscillator();
    o.type = type;
    o.frequency.value = mtof(m);
    const lp = c.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = cutoff;
    const g = c.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(vel, t + 4);
    // Slow swell so a drone never sounds static.
    const lfo = c.createOscillator();
    lfo.frequency.value = 0.05 + Math.random() * 0.05;
    const ld = c.createGain();
    ld.gain.value = vel * 0.3;
    lfo.connect(ld).connect(g.gain);
    o.connect(lp).connect(g);
    this.out(g, 0.8);
    o.start(t);
    lfo.start(t);
    this.sustained.push(o, lfo);
  }

  /** Continuous filtered-noise bed: wind, breeze, distant city. */
  bed(kind: 'wind' | 'breeze' | 'city' | 'space', vel: number) {
    const c = this.ctx;
    const t = c.currentTime;
    const src = c.createBufferSource();
    src.buffer = this.noise;
    src.loop = true;
    const f = c.createBiquadFilter();
    const cfg = { wind: ['bandpass', 500, 0.6], breeze: ['bandpass', 1400, 0.4], city: ['lowpass', 180, 0.7], space: ['lowpass', 260, 1.2] } as const;
    const [type, freq, q] = cfg[kind];
    f.type = type;
    f.frequency.value = freq;
    f.Q.value = q;
    const g = c.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(vel, t + 5);
    const lfo = c.createOscillator();
    lfo.frequency.value = kind === 'city' ? 0.04 : 0.09;
    const ld = c.createGain();
    ld.gain.value = freq * 0.45;
    lfo.connect(ld).connect(f.frequency);
    const lfo2 = c.createOscillator();
    lfo2.frequency.value = 0.031;
    const ld2 = c.createGain();
    ld2.gain.value = vel * 0.5;
    lfo2.connect(ld2).connect(g.gain);
    src.connect(f).connect(g);
    this.out(g, 0.5);
    src.start(t);
    lfo.start(t);
    lfo2.start(t);
    this.sustained.push(src, lfo, lfo2);
  }

  // ------------------------------------------------------------------ percussion

  noiseHit(t: number, type: BiquadFilterType, freq: number, q: number, dur: number, vel: number, pan = 0, wet = 0.4, attack = 0.002) {
    const c = this.ctx;
    const src = c.createBufferSource();
    src.buffer = this.noise;
    const f = c.createBiquadFilter();
    f.type = type;
    f.frequency.value = freq;
    f.Q.value = q;
    const g = c.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(vel, t + attack);
    g.gain.exponentialRampToValueAtTime(0.0005, t + dur);
    src.connect(f).connect(g);
    this.out(g, wet, pan);
    src.start(t, Math.random() * 1.5);
    src.stop(t + dur + 0.02);
  }

  /** Pitched drum body (kick, doum, cajón bass, tabla bayan with its upward gliss). */
  drum(t: number, f0: number, f1: number, dur: number, vel: number, pan = 0) {
    const c = this.ctx;
    const o = c.createOscillator();
    o.type = 'sine';
    o.frequency.setValueAtTime(f0, t);
    o.frequency.exponentialRampToValueAtTime(f1, t + dur * 0.6);
    const g = c.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(vel, t + 0.004);
    g.gain.exponentialRampToValueAtTime(0.0005, t + dur);
    o.connect(g);
    this.out(g, 0.3, pan);
    o.start(t);
    o.stop(t + dur + 0.02);
  }

  shaker(t: number, vel: number, pan = 0.25) {
    this.noiseHit(t, 'highpass', 6500, 0.7, 0.07, vel, pan, 0.3, 0.012);
  }
  brush(t: number, vel: number, long = false) {
    this.noiseHit(t, 'bandpass', 3800, 0.55, long ? 0.24 : 0.09, vel, -0.2, 0.35, long ? 0.035 : 0.006);
  }
  doum(t: number, vel: number) {
    this.drum(t, 110, 62, 0.4, vel);
    this.noiseHit(t, 'lowpass', 400, 0.7, 0.08, vel * 0.5);
  }
  tek(t: number, vel: number) {
    this.noiseHit(t, 'bandpass', 3200, 1.2, 0.06, vel, 0.15);
    this.drum(t, 900, 700, 0.05, vel * 0.35, 0.15);
  }
  /** Tabla: dayan "na/ta" ring, bayan "ge" boom with gliss, together = "dha". */
  tabla(t: number, bol: 'dha' | 'dhi' | 'ge' | 'na' | 'ti' | 'ka', vel: number) {
    const dayan = (v: number) => {
      this.drum(t, 720, 690, 0.28, v, 0.1);
      this.noiseHit(t, 'bandpass', 4200, 2, 0.03, v * 0.5, 0.1);
    };
    const bayan = (v: number) => this.drum(t, 95, 135, 0.45, v, -0.1);
    if (bol === 'dha' || bol === 'dhi') {
      dayan(vel * 0.8);
      bayan(vel);
    } else if (bol === 'ge') bayan(vel);
    else if (bol === 'na') dayan(vel);
    else if (bol === 'ti') this.drum(t, 980, 900, 0.09, vel * 0.7, 0.1);
    else this.noiseHit(t, 'bandpass', 1400, 1, 0.05, vel * 0.6, -0.1);
  }
  cajon(t: number, kind: 'bass' | 'slap' | 'ghost', vel: number) {
    if (kind === 'bass') {
      this.drum(t, 85, 52, 0.28, vel);
      this.noiseHit(t, 'lowpass', 350, 0.7, 0.06, vel * 0.4);
    } else {
      this.noiseHit(t, 'bandpass', 2000, 0.8, kind === 'slap' ? 0.14 : 0.06, vel * (kind === 'slap' ? 1 : 0.4), 0.05);
      this.noiseHit(t, 'highpass', 5000, 0.7, 0.03, vel * 0.3, 0.05);
    }
  }
  /** Bird call: a few quick upward sine chirps. */
  bird(t: number, vel: number) {
    const c = this.ctx;
    const base = 2600 + Math.random() * 1600;
    const n = 2 + Math.floor(Math.random() * 4);
    const pan = (Math.random() - 0.5) * 1.4;
    for (let i = 0; i < n; i++) {
      const s = t + i * (0.09 + Math.random() * 0.05);
      const o = c.createOscillator();
      o.frequency.setValueAtTime(base, s);
      o.frequency.exponentialRampToValueAtTime(base * (1.3 + Math.random() * 0.4), s + 0.06);
      const g = c.createGain();
      g.gain.setValueAtTime(0.0001, s);
      g.gain.linearRampToValueAtTime(vel, s + 0.01);
      g.gain.exponentialRampToValueAtTime(0.0005, s + 0.08);
      o.connect(g);
      this.out(g, 1.5, pan);
      o.start(s);
      o.stop(s + 0.1);
    }
  }
}

// ------------------------------------------------------------------ the scores

/** Walk a scale: mostly steps, sometimes leaps, staying inside [lo, hi]. */
function walker(scale: number[]) {
  let i = Math.floor(scale.length / 2);
  return (leap = 0.2) => {
    const d = chance(leap) ? pick([-3, -2, 2, 3]) : pick([-1, 1, 1, -1, 0]);
    i = Math.max(0, Math.min(scale.length - 1, i + d));
    return scale[i];
  };
}

const THEMES: Record<ArenaId, () => Theme> = {
  // Deep Space: slow Lydian pads, distant bells, a sub drone.
  shadow_dungeon: () => {
    const chords = [[50, 57, 61, 64, 66], [47, 50, 54, 57, 61], [43, 50, 54, 59, 61], [45, 52, 57, 59, 64]];
    const bells = [74, 76, 78, 80, 81, 83, 85, 86, 88, 90];
    return {
      bpm: 54,
      level: 0.7,
      room: { seconds: 7, wet: 0.6 },
      setup(k) {
        k.drone(26, 0.12, 'sine', 200);
        k.drone(38, 0.035, 'triangle', 300);
        k.bed('space', 0.03);
      },
      step(k, s, t) {
        if (s % 32 === 0) k.pad(chords[(s / 32) % 4], t, k.spb * 32 + 0.5, 0.07, 1100, 3);
        if (chance(0.05)) k.bell(pick(bells), t, 0.05 + Math.random() * 0.06, 6, (Math.random() - 0.5) * 1.4, pick([3.5, 2.76, 5.4]));
        if (s % 8 === 4 && chance(0.25)) k.bell(pick(bells) + 12, t, 0.025, 5, (Math.random() - 0.5) * 1.6, 2);
      },
    };
  },

  // Stadium: a calm open-air morning, not a crowd. Felt piano in G, warm pad, light shaker, birds.
  chess_arena: () => {
    const chords = [[43, 55, 59, 62, 67], [42, 54, 57, 62, 66], [40, 55, 59, 62, 64], [36, 55, 60, 62, 64]];
    const arp = [1, 2, 3, 4, 3, 2, 3, 4];
    const mel = walker([67, 69, 71, 74, 76, 79, 81]);
    return {
      bpm: 72,
      level: 1.0,
      room: { seconds: 2.6, wet: 0.3 },
      setup(k) {
        k.bed('breeze', 0.025);
      },
      step(k, s, t) {
        const bar = Math.floor(s / 16);
        const ch = chords[bar % 4];
        if (s % 16 === 0) {
          k.piano(ch[0] - 12 < 28 ? ch[0] : ch[0], t, 0.16, 3.4, -0.15);
          k.pad(ch.slice(1), t, k.spb * 16, 0.035, 900, 1.2);
        }
        if (s % 2 === 0) k.piano(ch[arp[(s / 2) % 8]], t, 0.07 + (s % 8 === 0 ? 0.03 : 0), 1.3, 0.1);
        if (bar % 4 >= 2 && (s % 16 === 0 || s % 16 === 6 || s % 16 === 10) && chance(0.7)) k.piano(mel(), t, 0.1, 2.4, 0.2);
        if (s % 4 === 2) k.shaker(t, 0.018);
        if (chance(0.012)) k.bird(t, 0.02);
      },
    };
  },

  // Palace: tanpura drone, sitar in raga Yaman (D), soft tabla keherwa.
  india: () => {
    const tanpura = [45, 50, 50, 38];
    const yaman = [62, 64, 66, 68, 69, 71, 73, 74, 76, 78, 80, 81];
    const mel = walker(yaman);
    const theka: ('dha' | 'ge' | 'na' | 'ti' | 'ka' | 'dhi')[] = ['dha', 'ge', 'na', 'ti', 'na', 'ka', 'dhi', 'na'];
    let prev = 69;
    return {
      bpm: 70,
      level: 1.15,
      room: { seconds: 3.2, wet: 0.38 },
      step(k, s, t) {
        if (s % 4 === 0) k.pluck(tanpura[(s / 4) % 4], t, 0.09, 'tanpura', { pan: -0.3 });
        const bar = Math.floor(s / 16);
        const phrase = bar % 4 !== 3;
        if (phrase && s % 2 === 0 && chance(s % 4 === 0 ? 0.7 : 0.35)) {
          const n = mel();
          k.pluck(n, t, 0.11, 'sitar', { glideFrom: chance(0.3) ? prev : undefined, pan: 0.2 });
          prev = n;
        }
        if (bar >= 2 && s % 4 === 0) k.tabla(t, theka[(s / 4) % 8], 0.09);
        if (bar >= 2 && s % 4 === 2 && chance(0.25)) k.tabla(t, 'ti', 0.04);
        // Swarmandal sweep every eight bars.
        if (s % 128 === 0) yaman.slice(0, 9).forEach((m, i) => k.pluck(m + 12, t + i * 0.05, 0.035, 'harp', { pan: 0.4 }));
      },
    };
  },

  // Library: quiet study piano in F. Sparse, soft, lots of air.
  traditional: () => {
    const chords = [[41, 57, 60, 64], [45, 55, 60, 64], [38, 57, 60, 65], [46, 57, 62, 65]];
    const mel = walker([69, 72, 74, 76, 77, 79, 81, 84]);
    return {
      bpm: 56,
      level: 1.5,
      room: { seconds: 3.6, wet: 0.36 },
      step(k, s, t) {
        const ch = chords[Math.floor(s / 16) % 4];
        if (s % 16 === 0) {
          k.piano(ch[0], t, 0.13, 4.2, -0.2);
          k.piano(ch[1], t + 0.03, 0.06, 3.5, -0.05);
          k.pad(ch.slice(1), t, k.spb * 16, 0.018, 700, 2);
        }
        if (s % 16 === 8) k.piano(ch[0] + 7, t, 0.06, 3, -0.2);
        if (s % 16 === 4 || s % 16 === 12) k.piano(ch[s % 16 === 4 ? 2 : 3], t, 0.045, 2.6, 0.1);
        if ((s % 16 === 6 || s % 16 === 10 || s % 16 === 14) && chance(0.4)) k.piano(mel(), t, 0.07, 3, 0.2);
      },
    };
  },

  // Kyoto: koto in the In scale (E), shakuhachi, wind chimes, water.
  japan: () => {
    const inScale = [64, 65, 69, 71, 72, 76, 77, 81, 83];
    const mel = walker(inScale);
    return {
      bpm: 64,
      level: 1.0,
      room: { seconds: 4.4, wet: 0.46 },
      setup(k) {
        k.drone(40, 0.03, 'sine', 300);
        k.bed('breeze', 0.012);
      },
      step(k, s, t) {
        const bar = Math.floor(s / 16);
        if (s % 64 === 0) [52, 57, 59, 64].forEach((m, i) => k.pluck(m, t + i * 0.07, 0.09, 'koto', { pan: -0.2 }));
        if (bar % 4 !== 3 && s % 2 === 0 && chance(s % 4 === 0 ? 0.55 : 0.2)) {
          const n = mel();
          k.pluck(n, t, 0.1, 'koto', { pan: -0.1 });
          // Tremolo (repeated plucks) now and then.
          if (chance(0.08)) for (let i = 1; i < 5; i++) k.pluck(n, t + i * 0.09, 0.05 * (1 - i * 0.15), 'koto', { pan: -0.1 });
        }
        if (s % 32 === 8 && chance(0.75)) {
          const n = pick([64, 69, 71, 72, 76]);
          k.flute(n, t, 3.5 + Math.random() * 2.5, 0.07, { breath: 0.45, slideFrom: n - 1, pan: 0.25 });
        }
        if (chance(0.01)) for (let i = 0; i < 5; i++) k.bell(pick([88, 91, 93, 95, 98]), t + Math.random() * 1.2, 0.02, 3, 0.5, 2.76);
        if (chance(0.015)) k.bell(pick([96, 100, 103]), t, 0.015, 0.6, -0.4, 1);
      },
    };
  },

  // Pharaoh Sands: oud in Hijaz (D), ney flute, low drone, frame drum maqsum, desert wind.
  egypt: () => {
    const hijaz = [62, 63, 66, 67, 69, 70, 72, 74, 75, 78];
    const mel = walker(hijaz);
    const maqsum: [number, 'D' | 'T'][] = [[0, 'D'], [2, 'T'], [6, 'T'], [8, 'D'], [12, 'T']];
    return {
      bpm: 86,
      level: 1.2,
      room: { seconds: 3, wet: 0.34 },
      setup(k) {
        k.drone(38, 0.06, 'sawtooth', 380);
        k.drone(45, 0.03, 'sawtooth', 420);
        k.bed('wind', 0.03);
      },
      step(k, s, t) {
        const bar = Math.floor(s / 16);
        if (bar % 4 !== 3 && s % 2 === 0 && chance(s % 4 === 0 ? 0.65 : 0.4)) {
          const n = mel();
          if (chance(0.15)) k.pluck(n + 1, t - 0.05, 0.05, 'oud', { pan: 0.15 }); // grace note
          k.pluck(n, t, 0.13, 'oud', { pan: 0.15 });
          if (chance(0.1)) k.pluck(n, t + k.spb, 0.07, 'oud', { pan: 0.15 });
        }
        if (bar % 4 === 3 && s % 16 === 0) k.flute(pick([69, 74, 70]), t, k.spb * 15, 0.08, { breath: 0.55, slideFrom: 67, pan: -0.25 });
        if (bar >= 1) for (const [p, kind] of maqsum) if (s % 16 === p) (kind === 'D' ? k.doum(t, 0.16) : k.tek(t, 0.06));
        if (bar >= 1 && s % 2 === 1 && chance(0.3)) k.noiseHit(t, 'highpass', 7000, 0.7, 0.05, 0.012, 0.3);
      },
    };
  },

  // Metropolis: late-night jazz. Rhodes ii–V–I–vi in E♭, walking bass, brushed swing, city hum.
  usa: () => {
    const prog = [
      { root: 41, v: [56, 60, 63, 67] }, // Fm9
      { root: 46, v: [56, 60, 62, 67] }, // B♭13
      { root: 39, v: [55, 58, 62, 65] }, // E♭maj9
      { root: 36, v: [55, 58, 62, 63] }, // Cm9
    ];
    const mel = walker([70, 72, 75, 77, 79, 82, 84, 87]);
    return {
      bpm: 76,
      swing: 0.62,
      level: 0.6,
      room: { seconds: 2, wet: 0.26 },
      setup(k) {
        k.bed('city', 0.04);
      },
      step(k, s, t) {
        const bar = Math.floor(s / 16);
        const c = prog[bar % 4];
        const next = prog[(bar + 1) % 4];
        const p = s % 16;
        if (p === 0) c.v.forEach((m, i) => k.epiano(m, t + i * 0.012, 0.075, 1.3));
        if (p === 6 && chance(0.7)) c.v.forEach((m, i) => k.epiano(m, t + i * 0.01, 0.05, 0.5));
        if (p === 0) k.bass(c.root, t, 0.9, 0.22);
        if (p === 4) k.bass(c.root + pick([3, 4, 7]), t, 0.8, 0.17);
        if (p === 8) k.bass(c.root + 7, t, 0.8, 0.19);
        if (p === 12) k.bass(next.root + pick([-1, 1, 2]), t, 0.8, 0.17);
        if (p % 2 === 0) k.brush(t, p % 4 === 0 ? 0.03 : 0.02);
        if (p === 4 || p === 12) k.brush(t, 0.04, true);
        if (p === 0 || (p === 10 && chance(0.4))) k.drum(t, 90, 48, 0.3, 0.1);
        if (bar % 8 >= 4 && p % 2 === 0 && chance(0.28)) k.epiano(mel(), t, 0.07, 0.9);
      },
    };
  },

  // Spanish Café: nylon guitar on the Andalusian cadence (Am–G–F–E), rasgueado, soft cajón.
  royal_kingdom: () => {
    const chords = [[45, 52, 57, 60, 64, 69], [43, 50, 55, 59, 62, 67], [41, 48, 53, 57, 60, 65], [40, 47, 52, 56, 59, 64]];
    const arpOrder = [0, 3, 2, 4, 2, 3, 2, 4];
    const falseta = walker([64, 65, 68, 69, 71, 72, 74, 76, 77, 80]);
    const strum = (k: Kit, ch: number[], t: number, up: boolean, vel: number) => {
      const order = up ? [...ch].reverse() : ch;
      order.forEach((m, i) => k.pluck(m, t + i * 0.014, vel * (0.7 + i * 0.06), 'nylon', { pan: 0.1, decay: 1.2 }));
    };
    return {
      bpm: 92,
      level: 1.25,
      room: { seconds: 1.8, wet: 0.24 },
      step(k, s, t) {
        const bar = Math.floor(s / 16);
        const ch = chords[bar % 4];
        const p = s % 16;
        if (bar % 4 === 3) {
          if (p === 0) strum(k, ch, t, false, 0.11);
          if (p === 6) strum(k, ch, t, true, 0.07);
          if (p === 8) strum(k, ch, t, false, 0.1);
          if (p === 12) strum(k, ch, t, false, 0.08);
          if (p === 14) strum(k, ch, t, true, 0.06);
        } else if (p % 2 === 0) {
          const note = ch[arpOrder[p / 2]];
          k.pluck(note, t, p === 0 ? 0.13 : 0.08, 'nylon', { pan: 0.1 });
        }
        if (bar % 8 >= 4 && bar % 4 !== 3 && (p === 4 || p === 10 || p === 12) && chance(0.65)) k.pluck(falseta(), t, 0.1, 'nylon', { pan: -0.15 });
        if (bar >= 1) {
          if (p === 0 || p === 10) k.cajon(t, 'bass', 0.12);
          if (p === 4 || p === 12) k.cajon(t, 'slap', 0.06);
          if (p === 14 && chance(0.35)) k.cajon(t, 'ghost', 0.05);
        }
      },
    };
  },
};

/**
 * A light algorithmic reverb: six damped feedback combs spread across the stereo field. Far cheaper than a
 * convolution of a multi-second impulse, which matters on phones where the music shares the CPU with 3D.
 */
function reverb(ctx: BaseAudioContext, seconds: number): { input: AudioNode; output: AudioNode } {
  const input = ctx.createGain();
  const output = ctx.createGain();
  output.gain.value = 0.55;
  const pre = ctx.createBiquadFilter();
  pre.type = 'highpass';
  pre.frequency.value = 180;
  input.connect(pre);
  const times = [0.0297, 0.0371, 0.0411, 0.0437, 0.0533, 0.0617].map(t => t * (0.8 + Math.min(seconds, 6) * 0.12));
  times.forEach((d, i) => {
    const delay = ctx.createDelay(1);
    delay.delayTime.value = d;
    const fb = ctx.createGain();
    // Decays 60 dB over `seconds`; capped below 1 so the loop can never run away.
    fb.gain.value = Math.min(0.86, Math.pow(10, (-3 * d) / seconds));
    const damp = ctx.createBiquadFilter();
    damp.type = 'lowpass';
    damp.frequency.value = 4200 - i * 300;
    damp.Q.value = -6; // Web Audio's lowpass Q is in dB: negative = no resonant bump inside the loop
    pre.connect(delay);
    delay.connect(damp).connect(fb).connect(delay);
    const pan = ctx.createStereoPanner();
    pan.pan.value = i % 2 ? 0.7 : -0.7;
    damp.connect(pan).connect(output);
  });
  return { input, output };
}

/**
 * Start an arena's score into `out`. `prerender` schedules that many seconds at once (for offline rendering);
 * otherwise notes are scheduled a little ahead on the audio clock as the music plays.
 */
export function startArenaMusic(ctx: BaseAudioContext, out: AudioNode, arena: ArenaId, prerender = 0): MusicHandle {
  const theme = THEMES[arena]();
  const bus = ctx.createGain();
  bus.gain.value = theme.level ?? 1;
  const comp = ctx.createDynamicsCompressor();
  comp.threshold.value = -20;
  comp.ratio.value = 3;
  comp.attack.value = 0.01;
  comp.release.value = 0.3;
  const dry = ctx.createGain();
  const send = ctx.createGain();
  const verb = reverb(ctx, theme.room.seconds);
  const wet = ctx.createGain();
  wet.gain.value = theme.room.wet;
  dry.connect(comp);
  send.connect(verb.input);
  verb.output.connect(wet).connect(comp);
  comp.connect(bus).connect(out);

  const kit = new Kit(ctx, dry, send, theme.bpm);
  theme.setup?.(kit);
  let step = 0;
  let next = ctx.currentTime + 0.15;
  const scheduleUntil = (until: number) => {
    while (next < until) {
      const swing = theme.swing && step % 4 === 2 ? kit.spb * theme.swing : 0;
      theme.step(kit, step, next + swing);
      step++;
      next += kit.spb;
    }
  };
  let timer: ReturnType<typeof setInterval> | null = null;
  if (prerender > 0) scheduleUntil(ctx.currentTime + prerender);
  else {
    // Lookahead of ~1.2 s keeps playing smoothly even if the tab throttles timers to once a second.
    const tick = () => scheduleUntil(ctx.currentTime + 1.2);
    tick();
    timer = setInterval(tick, 200);
  }
  let stopped = false;
  return {
    stop() {
      if (stopped) return;
      stopped = true;
      if (timer) clearInterval(timer);
      const t = ctx.currentTime;
      bus.gain.cancelScheduledValues(t);
      bus.gain.setValueAtTime(bus.gain.value, t);
      bus.gain.linearRampToValueAtTime(0, t + 0.6);
      setTimeout(() => {
        kit.stopAll();
        try {
          bus.disconnect();
        } catch {
          // already gone
        }
      }, 700);
    },
  };
}
