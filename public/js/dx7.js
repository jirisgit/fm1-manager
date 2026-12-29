// SPDX-License-Identifier: GPL-3.0-only
// DX7 voice formats, as the FM-1 reads them. A "packed" voice is 128 bytes (VMEM, in 32-voice
// banks); an "edit" voice is 155 bytes (VCED, single-voice dumps and the FM-1's edit buffer).

export const VOICE_PACKED = 128;
export const VOICE_EDIT = 155;
export const BANK_BYTES = 4096;

// Highest legal value of each of the 155 edit parameters.
const OP_MAX = [99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 3, 3, 7, 3, 7, 99, 1, 31, 99, 14];
export const EDIT_MAX = [
  ...Array.from({ length: 6 }, () => OP_MAX).flat(),
  99, 99, 99, 99, 99, 99, 99, 99, 31, 7, 1, 99, 99, 99, 99, 1, 5, 7, 48,
  ...Array(10).fill(127),
];

export const checksum = (bytes) => (128 - (bytes.reduce((s, b) => s + b, 0) & 127)) & 127;

export function unpackVoice(p) {
  if (p.length !== VOICE_PACKED) throw new Error("A packed voice is 128 bytes");
  const v = new Uint8Array(VOICE_EDIT);
  for (let op = 0; op < 6; op++) {
    const s = op * 17, d = op * 21;
    for (let i = 0; i < 11; i++) v[d + i] = p[s + i];
    v[d + 11] = p[s + 11] & 3;
    v[d + 12] = (p[s + 11] >> 2) & 3;
    v[d + 13] = p[s + 12] & 7;
    v[d + 20] = (p[s + 12] >> 3) & 15;
    v[d + 14] = p[s + 13] & 3;
    v[d + 15] = (p[s + 13] >> 2) & 7;
    v[d + 16] = p[s + 14];
    v[d + 17] = p[s + 15] & 1;
    v[d + 18] = (p[s + 15] >> 1) & 31;
    v[d + 19] = p[s + 16];
  }
  for (let i = 0; i < 8; i++) v[126 + i] = p[102 + i];
  v[134] = p[110] & 31;
  v[135] = p[111] & 7;
  v[136] = (p[111] >> 3) & 1;
  for (let i = 0; i < 4; i++) v[137 + i] = p[112 + i];
  v[141] = p[116] & 1;
  v[142] = (p[116] >> 1) & 7;
  v[143] = (p[116] >> 4) & 7;
  v[144] = p[117];
  for (let i = 0; i < 10; i++) v[145 + i] = p[118 + i];
  return v;
}

export function packVoice(v) {
  if (v.length < VOICE_EDIT) throw new Error("An edit voice is 155 bytes");
  const p = new Uint8Array(VOICE_PACKED);
  for (let op = 0; op < 6; op++) {
    const d = op * 17, s = op * 21;
    for (let i = 0; i < 11; i++) p[d + i] = v[s + i];
    p[d + 11] = v[s + 11] | (v[s + 12] << 2);
    p[d + 12] = v[s + 13] | (v[s + 20] << 3);
    p[d + 13] = v[s + 14] | (v[s + 15] << 2);
    p[d + 14] = v[s + 16];
    p[d + 15] = v[s + 17] | (v[s + 18] << 1);
    p[d + 16] = v[s + 19];
  }
  for (let i = 0; i < 8; i++) p[102 + i] = v[126 + i];
  p[110] = v[134];
  p[111] = v[135] | (v[136] << 3);
  for (let i = 0; i < 4; i++) p[112 + i] = v[137 + i];
  p[116] = v[141] | (v[142] << 1) | (v[143] << 4);
  p[117] = v[144];
  for (let i = 0; i < 10; i++) p[118 + i] = v[145 + i];
  return p;
}

/** Problems that stop this from being a DX7 voice: the number of out-of-range parameters. */
export const outOfRange = (edit) => EDIT_MAX.reduce((n, max, i) => n + (edit[i] > max ? 1 : 0), 0);

/** Every parameter forced into its legal range, so a damaged file never reaches the synth as is. */
export const clampVoice = (edit) => Uint8Array.from(EDIT_MAX, (max, i) => Math.min(edit[i], max));

export const voiceName = (packed) =>
  String.fromCharCode(...packed.subarray(118, 128)).replace(/[^\x20-\x7e]/g, " ").trimEnd() || "(no name)";

/** Same sound, whatever its name: a key over the 118 sound bytes. */
export function soundKey(packed) {
  let a = 0x811c9dc5, b = 0x1b873593;
  for (let i = 0; i < 118; i++) {
    a = Math.imul(a ^ packed[i], 0x01000193) >>> 0;
    b = Math.imul(b ^ packed[i], 0x5bd1e995) >>> 0;
    b = (b ^ (b >>> 13)) >>> 0;
  }
  return a.toString(16).padStart(8, "0") + b.toString(16).padStart(8, "0");
}

export const initVoice = (name = "INIT VOICE") => {
  const v = new Uint8Array(VOICE_EDIT);
  for (let op = 0; op < 6; op++) {
    v.set([99, 99, 99, 99, 99, 99, 99, 0, 39, 0, 0, 0, 0, 0, 0, 0, op === 5 ? 99 : 0, 0, 1, 0, 7], op * 21);
  }
  v.set([99, 99, 99, 99, 50, 50, 50, 50, 0, 0, 1, 35, 0, 0, 0, 1, 0, 3, 24], 126);
  v.set([...name.padEnd(10).slice(0, 10)].map((c) => c.charCodeAt(0) & 127), 145);
  return packVoice(v);
};

/** 32 packed voices (or fewer, padded with INIT VOICE) as a Yamaha bank dump. */
export function bankSysex(voices) {
  if (voices.length > 32) throw new Error("A bank holds 32 voices");
  const data = new Uint8Array(BANK_BYTES);
  for (let i = 0; i < 32; i++) data.set(voices[i] || initVoice(), i * 128);
  return Uint8Array.from([0xf0, 0x43, 0, 9, 0x20, 0, ...data, checksum(data), 0xf7]);
}

export function voiceSysex(packed, channel = 0) {
  const v = clampVoice(unpackVoice(packed));
  return Uint8Array.from([0xf0, 0x43, channel & 15, 0, 1, 0x1b, ...v, checksum(v), 0xf7]);
}

const split = (data) => Array.from({ length: data.length / 128 }, (_, i) => data.slice(i * 128, i * 128 + 128));

/** One complete SysEx message -> its packed voices, or null when it is not a DX7 voice dump. */
export function parseMessage(m) {
  if (m[0] !== 0xf0 || m[1] !== 0x43 || m[2] & 0xf0) return null;
  if (m[3] === 9 && m.length === 4104) {
    const data = Uint8Array.from(m.slice(6, 6 + BANK_BYTES));
    return { voices: split(data), badChecksum: checksum(data) !== m[4102] };
  }
  if (m[3] === 0 && m.length === 163) {
    const data = Uint8Array.from(m.slice(6, 6 + VOICE_EDIT));
    return { voices: [packVoice(clampVoice(data))], badChecksum: checksum(data) !== m[161] };
  }
  return null;
}

/**
 * A preset file -> { voices, warnings }. Takes one or more SysEx dumps in one file, and headerless
 * packed banks (any multiple of 4096 bytes), which old DX7 collections often are.
 */
export function parsePresetFile(bytes) {
  const warnings = [], voices = [];
  let skipped = 0, bad = 0;
  if (bytes.includes(0xf0)) {
    for (let i = 0; i < bytes.length; ) {
      if (bytes[i] !== 0xf0) { i++; continue; }
      let end = bytes.indexOf(0xf7, i);
      if (end < 0) end = bytes.length - 1;
      const got = parseMessage(bytes.subarray(i, end + 1));
      if (got) { voices.push(...got.voices); bad += got.badChecksum ? 1 : 0; } else skipped++;
      i = end + 1;
    }
  } else if (bytes.length && bytes.length % BANK_BYTES === 0) {
    voices.push(...split(bytes));
    warnings.push("Raw bank without a SysEx header");
  }
  if (!voices.length) throw new Error("No DX7 voices in this file (expected a .syx voice or 32-voice bank)");
  if (bad) warnings.push(`${bad} dump${bad > 1 ? "s" : ""} with a wrong checksum`);
  if (skipped) warnings.push(`${skipped} other SysEx message${skipped > 1 ? "s" : ""} skipped`);
  let repaired = 0;
  const clean = voices.map((p) => {
    // The top bit is never used by MIDI data, so a set one means a damaged or foreign file.
    const edit = unpackVoice(p.map((b) => b & 127));
    if (outOfRange(edit)) repaired++;
    return packVoice(clampVoice(edit));
  });
  if (repaired > clean.length / 2) throw new Error("This does not look like DX7 voice data");
  if (repaired) warnings.push(`${repaired} voice${repaired > 1 ? "s" : ""} had out-of-range values, now clamped`);
  return { voices: clean, warnings };
}

/** Find a 128-voice preset area in a raw flash dump (M-Flasher backup), or null. */
export function findVoicesInFlash(flash) {
  const plausible = (at) => {
    for (let i = 0; i < 128; i++) {
      const p = flash.subarray(at + i * 128, at + i * 128 + 128);
      for (let k = 118; k < 128; k++) if (p[k] < 0x20 || p[k] > 0x7e) return false;
      if (outOfRange(unpackVoice(p)) || p[110] > 31) return false;
    }
    return true;
  };
  for (let at = 0; at + 128 * 128 <= flash.length; at += 16) {
    if (plausible(at)) return { offset: at, voices: split(flash.slice(at, at + 128 * 128)) };
  }
  return null;
}
