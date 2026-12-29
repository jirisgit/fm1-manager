import test from "node:test";
import assert from "node:assert/strict";
import * as dx from "../public/js/dx7.js";
import { ALGORITHMS, renderVoice } from "../public/js/synth.js";
import { SimulatedFM1 } from "../public/js/sim.js";
import * as dev from "../public/js/device.js";
import { logicalImage, productOf, sha256hex } from "../public/js/vendor/fm1update.js";

// A stand-in package: random bytes with a valid identity in the 20 marker bytes.
function fakePackage(product, size = 6000) {
  const b = Uint8Array.from({ length: size }, (_, i) => (i * 37 + (i >> 8)) & 255);
  for (let i = 0; i < 20; i++) b[i * 48 + 47] = i < product.length ? (product.charCodeAt(i) + i + 1) & 255 : 0x7d;
  return b;
}
const meta = async (b, extra = {}) => ({ name: "Test", product: productOf(b), sha256: await sha256hex(b), chip: "new", ...extra });

test("voices survive packing, bank export and import", () => {
  const sim = new SimulatedFM1(), voices = sim.presets.slice(0, 32);
  for (const p of voices) assert.deepEqual(dx.packVoice(dx.unpackVoice(p)), p);
  const syx = dx.bankSysex(voices);
  assert.equal(syx.length, 4104);
  const back = dx.parsePresetFile(syx);
  assert.deepEqual(back.voices, voices);
  assert.deepEqual(back.warnings, []);
  assert.deepEqual(dx.parsePresetFile(dx.voiceSysex(voices[3])).voices, [voices[3]]);
  assert.equal(dx.voiceName(voices[0]), "E.PIANO 1");
});

test("odd preset files: joined dumps, raw banks, bad checksums, junk", () => {
  const v = new SimulatedFM1().presets;
  const joined = Uint8Array.from([...dx.bankSysex(v.slice(0, 32)), ...dx.bankSysex(v.slice(32, 64)), 0xf0, 0x7e, 0, 0xf7]);
  const got = dx.parsePresetFile(joined);
  assert.equal(got.voices.length, 64);
  assert.match(got.warnings.join(), /1 other SysEx/);
  assert.equal(dx.parsePresetFile(dx.bankSysex(v.slice(0, 32)).slice(6, 4102)).voices.length, 32);
  const damaged = dx.bankSysex(v.slice(0, 32)); damaged[4102] ^= 1;
  assert.match(dx.parsePresetFile(damaged).warnings.join(), /wrong checksum/);
  assert.throws(() => dx.parsePresetFile(new TextEncoder().encode("<html>not found</html>")), /No DX7 voices/);
  assert.throws(() => dx.parsePresetFile(new Uint8Array(4096).fill(127)), /does not look like/);
});

test("same sound under another name has the same key", () => {
  const a = dx.initVoice("ONE"), b = dx.initVoice("TWO");
  assert.equal(dx.soundKey(a), dx.soundKey(b));
  b[14] ^= 1;
  assert.notEqual(dx.soundKey(a), dx.soundKey(b));
});

test("presets are found inside a raw flash dump", () => {
  const flash = new Uint8Array(1 << 20).fill(255), v = new SimulatedFM1().presets;
  v.forEach((p, i) => flash.set(p, 0xee000 + i * 128));
  const got = dx.findVoicesInFlash(flash);
  assert.equal(got.offset, 0xee000);
  assert.deepEqual(got.voices, v);
  assert.equal(dx.findVoicesInFlash(new Uint8Array(1 << 20).fill(255)), null);
});

test("audio preview: right pitch, right note length, all algorithms finite", () => {
  const sr = 44100, a = renderVoice(dx.initVoice(), { note: 69, hold: 1, tail: 0.3 });
  let crossings = 0;
  for (let i = 4411; i < 4410 + 22050; i++) if (a[i - 1] < 0 && a[i] >= 0) crossings++;
  assert.ok(Math.abs(crossings / 0.5 - 440) <= 3, `got ${crossings / 0.5} Hz`);
  const rms = (from, to) => Math.sqrt(a.slice(from * sr, to * sr).reduce((s, x) => s + x * x, 0) / ((to - from) * sr));
  assert.ok(rms(0.2, 0.9) > 0.05);
  assert.ok(rms(1.15, 1.3) < 0.001);
  assert.equal(ALGORITHMS.length, 32);
  for (const p of new SimulatedFM1().presets.slice(0, 32)) {
    const b = renderVoice(p, { hold: 0.2, tail: 0.1 });
    assert.ok(b.every((x) => Number.isFinite(x) && Math.abs(x) <= 1));
    assert.ok(b.some((x) => Math.abs(x) > 0.01));
  }
});

test("every operator is used once per algorithm graph", () => {
  ALGORITHMS.forEach((a, i) => {
    const reached = new Set(a.carriers), walk = (o) => a.mods[o - 1].forEach((m) => { assert.ok(m > o); reached.add(m); walk(m); });
    a.carriers.forEach(walk);
    assert.equal(reached.size, 6, `algorithm ${i + 1}`);
  });
});

test("identity decides what is offered", () => {
  assert.equal(dev.capabilities("FM-1_016").bankExport, true);
  assert.equal(dev.capabilities("FM-1_015").readVoices, true);
  assert.equal(dev.capabilities("FM-1_013").readVoices, false);
  assert.equal(dev.capabilities("FM-1_918").feluccaBackup, true);
  for (const id of ["FM-1_900", "FM-1_7010303", "ota-FM-1_900", ""]) {
    const c = dev.capabilities(id);
    assert.ok(!c.readVoices && !c.sendVoices && !c.feluccaBackup && !c.bankExport, id);
  }
  assert.equal(dev.capabilities("ota-FM-1_900").updateMode, true);
});

test("preset backup reads all 128 and sends no writes", async () => {
  const sim = new SimulatedFM1();
  const got = await dev.readAllPresets(sim, { settle: 1 });
  assert.equal(got.identity, "FM-1_015");
  assert.deepEqual(got.voices, sim.presets);
  assert.ok(sim.sent.every((m) => m[0] === 0xc0 || m[1] === 0x00), "only identity, program change and reads");
});

test("preset backup refuses to save 128 copies of one preset", async () => {
  await assert.rejects(dev.readAllPresets(new SimulatedFM1({ followsProgram: false }), { settle: 1 }), { code: "nochange" });
});

test("community firmware never gets voice reads or DX7 dumps", async () => {
  const sim = new SimulatedFM1({ identity: "FM-1_900" });
  await assert.rejects(dev.readAllPresets(sim), { code: "unsupported" });
  await assert.rejects(dev.sendBank(sim, sim.presets.slice(0, 32)), { code: "unsupported" });
  assert.ok(sim.sent.every((m) => m[1] === 0 && m[2] === 0x32 && m[3] === 0x45), "identity queries only");
});

test("V16 bank export is received", async () => {
  const sim = new SimulatedFM1({ identity: "FM-1_016" }), stop = new AbortController(), banks = [];
  const done = dev.receiveBanks(sim, { signal: stop.signal, onBank: (v) => { banks.push(v); stop.abort(); } });
  setTimeout(() => sim.exportBank(1), 100);
  await done;
  assert.deepEqual(banks, [sim.presets.slice(32, 64)]);
});

test("bank send arrives intact", async () => {
  const sim = new SimulatedFM1();
  await dev.sendBank(sim, sim.presets.slice(64, 96));
  assert.deepEqual(sim.bankOffer, sim.presets.slice(64, 96));
});

test("package checks block damaged, foreign and chip-incompatible files", async () => {
  const b = fakePackage("FM-1_900"), fw = await meta(b), bad = b.slice(); bad[2000] ^= 1;
  assert.equal(await dev.checkPackage(b, fw, "unknown"), "FM-1_900");
  await assert.rejects(dev.checkPackage(bad, fw, "old"), { code: "badpkg" });
  const smk = fakePackage("SMK-37 Pro_100");
  await assert.rejects(dev.checkPackage(smk, await meta(smk), "old"), { code: "model" });
  await assert.rejects(dev.checkPackage(b, { ...fw, chip: "old" }, "new", true), { code: "chip" });
  await assert.rejects(dev.checkPackage(b, { ...fw, chip: "old" }, "unknown", false), { code: "chip" });
  await assert.rejects(dev.checkPackage(b, { ...fw, chip: null }, "new", false), { code: "chip" });
  assert.ok(await dev.checkPackage(b, { ...fw, chip: "old" }, "old", false));
});

test("install writes the exact image and confirms the new identity", async () => {
  const sim = new SimulatedFM1(), b = fakePackage("FM-1_7010303"), steps = [];
  sim.expect("FM-1_7010303", b.length - 20);
  const id = await dev.installFirmware(sim, b, await meta(b), { onStep: (k) => steps.push(k) });
  assert.equal(id, "FM-1_7010303");
  assert.deepEqual(sim.received, logicalImage(b));
  assert.deepEqual([...new Set(steps)], ["start", "verify", "loader", "write", "reboot", "done"]);
});

test("a write cut off half way is finished by installing again", async () => {
  const sim = new SimulatedFM1({ dieAfter: 4 }), b = fakePackage("FM-1_900"), fw = await meta(b);
  sim.expect("FM-1_900", b.length - 20);
  await assert.rejects(dev.installFirmware(sim, b, fw), { code: "lost" });
  assert.match(sim.identity, /^ota-/);
  assert.equal(await dev.installFirmware(sim, b, fw), "FM-1_900");
  assert.deepEqual(sim.received, logicalImage(b));
});
