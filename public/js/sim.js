// SPDX-License-Identifier: GPL-3.0-only
// A pretend FM-1 behind the Web MIDI interface, for rehearsing in the app and for the automated tests.
// It speaks the documented protocol: identity, the two-step update that pulls the image, voice reads,
// Program Change and DX7 dumps. It does not model the synth itself.
import { frame, unpack7 } from "./vendor/fm1update.js";
import { bankSysex, initVoice, packVoice, parseMessage, unpackVoice } from "./dx7.js";

const NAMES = ["E.PIANO", "GLASS", "SLAP", "BRASS", "PAD", "BELL", "ORGAN", "PLUCK"];
function demoVoice(i) {
  const v = unpackVoice(initVoice(`${NAMES[i % 8]} ${i + 1}`));
  v[134] = (i * 5) % 32;
  v[4 * 21 + 16] = 60 + (i % 30);                 // operator 2's level
  v[4 * 21 + 18] = 1 + (i % 9);
  v.set([99, 45 + (i % 40), 30, 60, 99, 80, 0, 0], 5 * 21);
  return packVoice(v);
}

export class SimulatedFM1 {
  /** opts.dieAfter: stop answering after that many reads in the write step, once (a pulled cable). */
  constructor({ identity = "FM-1_015", followsProgram = true, dieAfter = 0, latency = 1 } = {}) {
    Object.assign(this, { identity, followsProgram, dieAfter, latency });
    this.running = identity; this.nextProduct = null; this.received = null;
    this.presets = Array.from({ length: 128 }, (_, i) => demoVoice(i));
    this.edit = this.presets[0]; this.bankOffer = null; this.sent = [];
    this.inputs = new Map(); this.outputs = new Map();
    this.plug("FM-1");
  }

  plug(name) {
    const input = { name, state: "connected", onmidimessage: null, open: async () => {}, close: async () => {} };
    const output = { name, state: "connected", open: async () => {}, close: async () => {},
      send: (b) => { if (output.state !== "connected") throw new Error("disconnected"); this.receive(Array.from(b)); } };
    this.input = input; this.output = output;
    this.inputs = new Map([["in", input]]); this.outputs = new Map([["out", output]]);
  }
  unplug() {
    this.input.state = this.output.state = "disconnected";
    this.inputs = new Map(); this.outputs = new Map();
  }
  restart(identity, ms = 60) {
    this.unplug();
    setTimeout(() => { this.identity = identity; this.plug("FM-1"); }, ms);
  }
  emit(bytes) {
    const to = this.input;
    setTimeout(() => to.state === "connected" && to.onmidimessage?.({ data: Uint8Array.from(bytes) }), this.latency);
  }

  /** What the synth does on GLOBE > Export (V16). */
  exportBank(n) { this.emit(bankSysex(this.presets.slice(n * 32, n * 32 + 32))); }

  request(addr, len) {
    this.emit(frame(0x30, [0, addr & 255, (addr >>> 8) & 255, (addr >>> 16) & 255, addr >>> 24, len & 255, len >> 8, 0]));
  }

  receive(m) {
    this.sent.push(m);
    if ((m[0] & 0xf0) === 0xc0) { if (this.followsProgram) this.edit = this.presets[m[1]]; return; }
    if (m[0] !== 0xf0) return;
    if (m[1] === 0x22 && m[2] === 0x24 && m[3] === 0x35) { this.startUpdate(); return; }
    const dump = parseMessage(m);
    if (dump) { if (dump.voices.length === 1) this.edit = dump.voices[0]; else this.bankOffer = dump.voices; return; }
    const d = unpack7(m.slice(1, -1));
    if (d[1] !== 0x59) return;
    if (d[2] === 0x11 && d[3] === 0) {
      const id = Array(27).fill(0);
      [...this.identity].forEach((c, i) => { id[i] = c.charCodeAt(0); });
      this.emit(frame(0x11, id));
    } else if (d[2] === 0x23 && d[6] === 5) {
      const at = d[7] | (d[8] << 8), n = d[11] | (d[12] << 8);
      this.emit(frame(0x23, [...d.slice(6, 14), ...unpackVoice(this.edit).slice(at, at + n)]));
    } else if (d[2] === 0x30) this.takeData(d);
  }

  startUpdate() {
    const loader = this.identity.startsWith("ota-");
    this.phase = loader ? "write" : "verify";
    this.at = 0; this.reads = 0; this.size = loader ? this.imageSize : 1024;
    if (loader) this.received = new Uint8Array(this.imageSize);
    this.pull();
  }
  pull() {
    const finish = this.phase === "write" ? 0xf0000000 : 0xe0000000;
    if (this.at >= this.size) { this.want = [finish, 8]; this.request(finish, 8); return; }
    this.want = [this.at, Math.min(512, this.size - this.at)];
    this.request(...this.want);
  }
  takeData(d) {
    const addr = (d[7] | (d[8] << 8) | (d[9] << 16) | (d[10] << 24)) >>> 0, data = d.slice(14, -1);
    if (addr !== this.want[0] || data.length !== this.want[1]) throw new Error("simulator: unexpected answer");
    if (addr === 0xe0000000) { this.restart("ota-FM-1_900"); return; }
    if (addr === 0xf0000000) { this.running = this.nextProduct; this.restart(this.nextProduct); return; }
    if (this.phase === "write") {
      this.received.set(data, addr);
      if (this.dieAfter && ++this.reads >= this.dieAfter) { this.dieAfter = 0; this.restart(this.identity); return; }
    }
    this.at += data.length;
    this.pull();
  }

  /** Tell the simulator what is about to be sent (a real loader reads this from the image itself). */
  expect(product, imageSize) { this.nextProduct = product; this.imageSize = imageSize; }
}

