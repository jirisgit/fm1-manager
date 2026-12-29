// SPDX-License-Identifier: GPL-3.0-only
// A small six-operator FM renderer for auditioning presets without the synth. The level, envelope and
// scaling formulas follow the well-known msfa/Dexed model. It is a preview, not an emulation of the
// FM-1's converters or effects, and one note is rendered at a time.
import { unpackVoice } from "./dx7.js";

// For each algorithm: [modulators of op1..op6], carriers, [feedback source, feedback destination].
const A = (mods, carriers, fb) => ({ mods, carriers, fb: Array.isArray(fb) ? fb : [fb, fb] });
export const ALGORITHMS = [
  A([[2], [], [4], [5], [6], []], [1, 3], 6),
  A([[2], [], [4], [5], [6], []], [1, 3], 2),
  A([[2], [3], [], [5], [6], []], [1, 4], 6),
  A([[2], [3], [], [5], [6], []], [1, 4], [4, 6]),
  A([[2], [], [4], [], [6], []], [1, 3, 5], 6),
  A([[2], [], [4], [], [6], []], [1, 3, 5], [5, 6]),
  A([[2], [], [4, 5], [], [6], []], [1, 3], 6),
  A([[2], [], [4, 5], [], [6], []], [1, 3], 4),
  A([[2], [], [4, 5], [], [6], []], [1, 3], 2),
  A([[2], [3], [], [5, 6], [], []], [1, 4], 3),
  A([[2], [3], [], [5, 6], [], []], [1, 4], 6),
  A([[2], [], [4, 5, 6], [], [], []], [1, 3], 2),
  A([[2], [], [4, 5, 6], [], [], []], [1, 3], 6),
  A([[2], [], [4], [5, 6], [], []], [1, 3], 6),
  A([[2], [], [4], [5, 6], [], []], [1, 3], 2),
  A([[2, 3, 5], [], [4], [], [6], []], [1], 6),
  A([[2, 3, 5], [], [4], [], [6], []], [1], 2),
  A([[2, 3, 4], [], [], [5], [6], []], [1], 3),
  A([[2], [3], [], [6], [6], []], [1, 4, 5], 6),
  A([[3], [3], [], [5, 6], [], []], [1, 2, 4], 3),
  A([[3], [3], [], [6], [6], []], [1, 2, 4, 5], 3),
  A([[2], [], [6], [6], [6], []], [1, 3, 4, 5], 6),
  A([[], [3], [], [6], [6], []], [1, 2, 4, 5], 6),
  A([[], [], [6], [6], [6], []], [1, 2, 3, 4, 5], 6),
  A([[], [], [], [6], [6], []], [1, 2, 3, 4, 5], 6),
  A([[], [3], [], [5, 6], [], []], [1, 2, 4], 6),
  A([[], [3], [], [5, 6], [], []], [1, 2, 4], 3),
  A([[2], [], [4], [5], [], []], [1, 3, 6], 5),
  A([[], [], [4], [], [6], []], [1, 2, 3, 5], 6),
  A([[], [], [4], [5], [], []], [1, 2, 3, 6], 5),
  A([[], [], [], [], [6], []], [1, 2, 3, 4, 5], 6),
  A([[], [], [], [], [], []], [1, 2, 3, 4, 5, 6], 6),
];

const LEVEL_LOW = [0, 5, 9, 13, 17, 20, 23, 25, 27, 29, 31, 33, 35, 37, 39, 41, 42, 43, 45, 46];
const scaleLevel = (l) => (l >= 20 ? 28 + l : LEVEL_LOW[l]);
const EXP_CURVE = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 11, 14, 16, 19, 23, 27, 33, 39, 47, 56, 66, 80, 94, 110, 126,
  142, 158, 174, 190, 206, 222, 238, 250];
const VELOCITY = [0, 70, 86, 97, 106, 114, 121, 126, 132, 138, 142, 148, 152, 156, 160, 163, 166, 170, 173, 174,
  178, 181, 184, 186, 189, 190, 194, 196, 198, 200, 202, 205, 206, 209, 211, 214, 216, 218, 220, 222, 224, 225, 227,
  229, 230, 232, 233, 235, 237, 238, 240, 241, 242, 243, 244, 246, 246, 248, 249, 250, 251, 252, 253, 254];
const PITCH_SENS = [0, 10, 20, 33, 55, 92, 153, 255];

function curve(group, depth, type) {
  const linear = type === 0 || type === 3;
  const v = linear ? (group * depth * 329) >> 12 : (EXP_CURVE[Math.min(group, 32)] * depth * 329) >> 15;
  return type < 2 ? -v : v;
}
function keyScale(note, bp, ld, rd, lc, rc) {
  const off = note - bp - 17;
  return off >= 0 ? curve(Math.trunc((off + 1) / 3), rd, rc) : curve(Math.trunc(-(off - 1) / 3), ld, lc);
}
const pitchOctaves = (l) => {
  const d = l - 50, a = Math.abs(d);
  return Math.sign(d) * (a <= 33 ? a / 32 : 1.03 + (a - 33) * 0.186);
};

// Envelope level is in 1/256 octaves (6 dB); 3840 is full scale.
class Envelope {
  constructor(rates, levels, outLevel, rateScale, sr) {
    this.r = rates; this.l = levels; this.out = outLevel; this.rs = rateScale; this.k = 44100 / sr;
    this.level = 0; this.go(0);
  }
  go(stage) {
    this.stage = stage;
    if (stage > 3) return;
    this.target = Math.max(16, (scaleLevel(this.l[stage]) >> 1) * 64 + this.out - 4256);
    this.rising = this.target > this.level;
    const q = Math.min(63, ((this.r[stage] * 41) >> 6) + this.rs);
    this.inc = ((4 + (q & 3)) * 2 ** (2 + (q >> 2)) * this.k) / 65536;
  }
  release() { this.go(3); }
  step(n) {
    if (this.stage > 3 || (this.stage === 3 && this.level === this.target)) return this.level;
    if (this.rising) {
      if (this.level < 1716) this.level = 1716;
      this.level += Math.max(1, 4352 - this.level) / 256 * this.inc * n;
      if (this.level >= this.target) { this.level = this.target; if (this.stage < 2) this.go(this.stage + 1); }
    } else {
      this.level -= this.inc * n;
      if (this.level <= this.target) { this.level = this.target; if (this.stage < 2) this.go(this.stage + 1); }
    }
    return this.level;
  }
}

/** Render one note of a packed voice to mono samples, peak-normalised only when it would clip. */
export function renderVoice(packed, { note = 60, velocity = 100, hold = 1.2, tail = 1.3, sampleRate = 44100 } = {}) {
  const v = unpackVoice(packed);
  const alg = ALGORITHMS[v[134]], feedback = v[135] ? 2 ** (v[135] - 8) : 0;
  const midi = note + v[144] - 24, base = 440 * 2 ** ((midi - 69) / 12);
  const lfoSpeed = Math.max(1, (165 * v[137]) >> 6);
  const lfoHz = 0.005865 * lfoSpeed * (lfoSpeed < 160 ? 11 : 11 + ((lfoSpeed - 160) >> 4));
  const lfoDelay = v[138] ? 0.02 * 2 ** (v[138] / 14) : 0;
  const pmd = ((v[139] * 165) >> 6) / 256 * (PITCH_SENS[v[143]] / 256), amd = v[140] / 99, wave = v[142];

  // Parameters are stored from operator 6 down to operator 1.
  const ops = Array.from({ length: 6 }, (_, i) => {
    const o = v.subarray((5 - i) * 21, (5 - i) * 21 + 21);
    let out = scaleLevel(o[16]) + keyScale(midi, o[8], o[9], o[10], o[11], o[12]);
    out = Math.min(127, out) * 32 + (((o[15] * (VELOCITY[velocity >> 1] - 239) + 7) >> 3) << 4);
    const rs = (o[13] * Math.min(31, Math.max(0, Math.trunc(midi / 3) - 7))) >> 3;
    const hz = o[17] ? 10 ** ((o[18] & 3) + o[19] / 100)
      : base * (o[18] || 0.5) * (1 + o[19] / 100) * 2 ** ((o[20] - 7) / 1200);
    return { env: new Envelope(o.subarray(0, 4), o.subarray(4, 8), Math.max(0, out), rs, sampleRate),
      fixed: o[17] === 1, hz, ams: [0, 0.26, 0.43, 1][o[14]], phase: 0, gain: 0, prev: 0, out: 0, used: o[16] > 0 };
  });

  const total = Math.ceil((hold + tail) * sampleRate), off = Math.ceil(hold * sampleRate);
  const buf = new Float32Array(total), BLOCK = 32;
  let fb1 = 0, fb2 = 0, pStage = 0, pitch = pitchOctaves(v[133]), lfoPhase = 0, random = 0, peak = 0;
  for (let at = 0; at < total; at += BLOCK) {
    if (at >= off && at < off + BLOCK) { for (const o of ops) o.env.release(); pStage = 3; }
    // Pitch envelope, in octaves.
    if (pStage < 4) {
      const target = pitchOctaves(v[130 + pStage]), rate = 2 ** (v[126 + pStage] * 0.0807) / 21.3 * (BLOCK / sampleRate) * 8;
      if (Math.abs(target - pitch) <= rate) { pitch = target; if (pStage < 2) pStage++; } else pitch += Math.sign(target - pitch) * rate;
    }
    const t = at / sampleRate, before = lfoPhase;
    lfoPhase = (lfoPhase + lfoHz * BLOCK / sampleRate) % 1;
    if (lfoPhase < before) random = Math.sin(at * 12.9898) * 43758.5453 % 1;
    const lfo = [1 - 4 * Math.abs(lfoPhase - 0.5), 1 - 2 * lfoPhase, 2 * lfoPhase - 1, lfoPhase < 0.5 ? 1 : -1,
      Math.sin(2 * Math.PI * lfoPhase), random][wave] ?? 0;
    const fade = lfoDelay ? Math.min(1, Math.max(0, (t - lfoDelay / 2) / (lfoDelay / 2))) : 1;
    const bend = 2 ** (pitch + pmd * lfo * fade);
    const n = Math.min(BLOCK, total - at);
    for (const o of ops) {
      const level = o.env.step(n) - amd * o.ams * fade * (0.5 - lfo / 2) * 1024;
      const gain = o.used && level > 16 ? 2 ** (level / 256 - 14) : 0;   // in cycles of phase
      o.dg = (gain - o.gain) / n;
      o.inc = o.hz * (o.fixed ? 1 : bend) / sampleRate;
    }
    for (let i = 0; i < n; i++) {
      let mix = 0;
      for (let k = 5; k >= 0; k--) {
        const o = ops[k];
        let mod = 0;
        for (const m of alg.mods[k]) mod += ops[m - 1].out;
        if (alg.fb[1] === k + 1) mod += (fb1 + fb2) * 0.5 * feedback;
        o.gain += o.dg;
        o.out = Math.sin(2 * Math.PI * (o.phase + mod)) * o.gain;
        o.phase += o.inc; if (o.phase >= 1) o.phase -= Math.floor(o.phase);
        if (alg.fb[0] === k + 1) { fb2 = fb1; fb1 = o.out; }
      }
      for (const c of alg.carriers) mix += ops[c - 1].out;
      buf[at + i] = mix * 0.16;
      peak = Math.max(peak, Math.abs(buf[at + i]));
    }
  }
  const g = peak > 0.9 ? 0.9 / peak : 1, fadeN = Math.min(total, Math.round(sampleRate * 0.02));
  for (let i = 0; i < total; i++) buf[i] *= g * Math.min(1, (total - i) / fadeN);
  return buf;
}
