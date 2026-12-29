// SPDX-License-Identifier: GPL-3.0-only
// What the suite does with a connected FM-1. Flashing goes through the vendored updater; the only other
// messages ever sent are the ones listed here, each documented and tested by others on real units:
//   identity query            every firmware
//   0x23 object 5             read the current voice (czietz/fm1-read-voice, V14/V15; same object on V16)
//   Yamaha voice/bank dump    M-VAVE firmware only
//   Felucca backup requests   Felucca only (vendored)
import { Updater, IS_OTA, extraParts, frame, logicalImage, productOf, sha256hex, unpack7 } from "./vendor/fm1update.js";
import { BackupConnection, captureBackup } from "./vendor/fm1backup.js";
import { clampVoice, outOfRange, packVoice, parseMessage, soundKey, bankSysex, voiceSysex } from "./dx7.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const err = (code, message) => Object.assign(new Error(message), { code });

/** What can be done with the firmware that gave this identity. */
export function capabilities(identity) {
  const text = identity || "";
  const stock = /^(FM-1|POCKET FM)_0(1[3-6])$/.exec(text);
  const version = stock ? Number(stock[2]) : null;
  return {
    updateMode: /^ota-/i.test(text),
    stock: version,
    readVoices: version >= 14,                    // the read was only ever tested on V14 and later
    bankExport: version === 16,                   // GLOBE > Export, on the synth
    sendVoices: !!stock,
    feluccaBackup: /^FM-1_91\d$/.test(text),
  };
}

export async function connect(access, log) {
  const up = new Updater(access, log);
  const dev = await up.find(() => true);
  if (!dev) return { found: null, others: up.others() };
  const mboot = IS_OTA(dev.id) ? await up.mboot(dev.link) : null;
  await dev.link.close();
  return { found: { identity: dev.id.text, port: dev.name, mboot }, others: [] };
}

/** Run fn with an open link to the running firmware, and always close the ports afterwards. */
async function withDevice(access, need, fn) {
  const up = new Updater(access);
  const dev = await up.find((id) => !IS_OTA(id));
  if (!dev) throw err("notfound", "FM-1 not found. Check the USB cable and close other MIDI apps.");
  try {
    if (need && !capabilities(dev.id.text)[need]) throw err("unsupported", `${dev.id.text} does not support this.`);
    return await fn(dev);
  } finally { await dev.link.close(); }
}

/** The voice in the edit buffer, read without changing anything. */
export async function readVoice(link) {
  link.drain();
  if (!link.send(frame(0x23, [5, 0, 0, 0, 0, 155, 0, 0]))) throw err("lost", "The FM-1 was disconnected.");
  const end = Date.now() + 1500;
  while (Date.now() < end) {
    const p = await link.read(end - Date.now());
    if (!p) break;
    const d = unpack7(p.slice(1, -1));
    // 00 59 23, a 24-bit length, the request's 8 bytes echoed, the data, a checksum
    if (d[1] !== 0x59 || d[2] !== 0x23 || d.length < 170) continue;
    let sum = 0;
    for (let i = 6; i < 169; i++) sum += d[i];
    if ((~sum & 255) !== d[169]) throw err("checksum", "The voice arrived damaged.");
    const edit = Uint8Array.from(d.slice(14, 169));
    if (outOfRange(edit)) throw err("notvoice", "The FM-1 answered with something that is not a voice.");
    return packVoice(clampVoice(edit));
  }
  throw err("noanswer", "The FM-1 did not answer the voice read.");
}

export const readCurrentVoice = (access) => withDevice(access, "readVoices", (dev) => readVoice(dev.link));

/**
 * All 128 presets of M-VAVE's firmware: select each by Program Change, read it back. Selecting a preset
 * drops unsaved edits; nothing is written to flash.
 */
export function readAllPresets(access, { channel = 0, settle = 90, onProgress = () => {}, signal } = {}) {
  return withDevice(access, "readVoices", async ({ link, id }) => {
    const voices = [];
    for (let n = 0; n < 128; n++) {
      if (signal?.aborted) throw err("cancelled", "Backup cancelled. Nothing was changed on the FM-1.");
      if (!link.send([0xc0 | channel, n])) throw err("lost", "The FM-1 was disconnected.");
      await sleep(settle);
      // Two equal reads in a row: the preset has finished loading.
      let a = await readVoice(link);
      for (let t = 0; ; t++) {
        const b = await readVoice(link);
        if (a.every((x, i) => x === b[i])) break;
        if (t > 4) throw err("unstable", `Preset ${n + 1} kept changing while it was read.`);
        a = b;
        await sleep(settle);
      }
      voices.push(a);
      onProgress(n + 1, 128);
      if (n === 7 && new Set(voices.map(soundKey)).size === 1) {
        throw err("nochange", "The FM-1 is not following Program Change, so its presets cannot be told apart. " +
          "Set the voice's MIDI channel to All (or the channel chosen here) and try again.");
      }
    }
    return { identity: id.text, voices };
  });
}

/** Listen for banks the synth sends (V16: GLOBE > Export). Sends nothing after the identity query. */
export function receiveBanks(access, { onBank, signal }) {
  return withDevice(access, null, async ({ link, id }) => {
    while (!signal.aborted) {
      const m = await link.read(400);
      if (link.lost) throw err("lost", "The FM-1 was disconnected.");
      const got = m && parseMessage(m);
      if (got && !got.badChecksum) onBank(got.voices, id.text);
      else if (got) onBank(null, id.text);
    }
  });
}

/** Play a voice from the synth's edit buffer. Stock firmware only; not saved unless you press SAVE. */
export const auditionOnSynth = (access, packed, { channel = 0, note = 60, ms = 900 } = {}) =>
  withDevice(access, "sendVoices", async ({ link }) => {
    link.send(Array.from(voiceSysex(packed, channel)));
    await sleep(120);
    link.send([0x90 | channel, note, 100]);
    await sleep(ms);
    link.send([0x80 | channel, note, 64]);
    await sleep(30);
  });

/** Send a 32-voice bank. The synth then asks which bank (A to D) to overwrite: nothing is saved until then. */
export const sendBank = (access, voices) =>
  withDevice(access, "sendVoices", async ({ link }) => {
    if (!link.send(Array.from(bankSysex(voices)))) throw err("lost", "The FM-1 was disconnected.");
    await sleep(1500);
  });

export const backupFelucca = (access, { onProgress } = {}) =>
  withDevice(access, "feluccaBackup", async ({ link, id }) => {
    const conn = new BackupConnection(link.input, link.output);
    try { return await captureBackup((r, o) => conn.request(r, o), id.text, onProgress); } finally { conn.close(); }
  });

/** The whole 1 MB flash. Only possible through m-bootloader's MIDI MODE. */
export async function backupFlash(access, { onProgress } = {}) {
  const up = new Updater(access);
  const ota = await up.find(IS_OTA);
  if (!ota) throw err("notfound", "The FM-1 is not in m-bootloader's MIDI MODE.");
  try {
    const mb = await up.mboot(ota.link);
    if (!mb) throw err("nomboot", "This update mode cannot read the flash. It needs m-bootloader's MIDI MODE.");
    return { image: await up.backup(ota.link, mb.capacity, onProgress), mboot: mb };
  } finally { await ota.link.close(); }
}

/**
 * The last checks before a write, on the exact bytes that will be sent. Throws unless all pass.
 * fw: { sha256, product, chip, name }; unitChip: "old" | "new" | "unknown"
 */
export async function checkPackage(bytes, fw, unitChip, ackChip) {
  if ((await sha256hex(bytes)) !== fw.sha256) throw err("badpkg", "The file does not match its recorded SHA-256. Nothing was written.");
  const product = productOf(bytes);
  if (product !== fw.product) throw err("badpkg", `The file says ${product}, expected ${fw.product}. Nothing was written.`);
  if (!/^FM-1_\d+$/.test(product)) throw err("model", `${product} is not a package for the FM-1. Nothing was written.`);
  if (fw.chip !== "new" && fw.chip !== "any") {
    if (unitChip === "new" && fw.chip === "old") throw err("chip", `${fw.name} does not support your FM-1's newer flash chip. Nothing was written.`);
    if (unitChip !== "old" && !ackChip) throw err("chip", "Confirm the flash chip warning first. Nothing was written.");
  }
  return product;
}

/** Write a package. Follows the Firmware Hub's own flow, including the finish of an interrupted update. */
export async function installFirmware(access, bytes, fw, { onStep = () => {}, log } = {}) {
  const image = logicalImage(bytes), up = new Updater(access, log);
  const official = fw.loader === "mvave" || /_01[3-6]$/.test(fw.product);
  const ota = await up.find(IS_OTA);
  if (!ota) return up.install(image, fw.product, onStep);

  const mb = await up.mboot(ota.link);
  await ota.link.close();
  if (!(await up.resume(image, onStep, official ? { product: fw.product } : {}))) {
    throw err("unfinished", "The FM-1 stopped answering before the end. It stays in update mode: replug USB and install again.");
  }
  if (official) return fw.product;
  onStep("reboot");
  const back = await up.backAs(fw.product, 40000);
  if (!back) throw err("noreturn", "Written, but the FM-1 has not answered since. Switch it off and on.");
  await back.link.close();
  if (back.id.text !== fw.product) throw err("mismatch", `Written, but the FM-1 reports ${back.id.text}.`);
  // m-bootloader writes the app alone; the firmware's own loader has to write any other part.
  if (mb && extraParts(image).length) return up.install(image, fw.product, onStep);
  return back.id.text;
}
