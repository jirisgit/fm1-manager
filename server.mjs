// SPDX-License-Identifier: GPL-3.0-only
// The local half of the FM-1 suite: serves the app on this computer only, keeps the library as plain
// files, and fetches firmware from its makers. It never talks to the synth; the browser does that.
import { createServer } from "node:http";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Package, productOf } from "./public/js/vendor/fm1pkg.js";
import { findVoicesInFlash, parsePresetFile, bankSysex } from "./public/js/dx7.js";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(ROOT, "public");
const LIB = process.env.FM1_LIBRARY || path.join(ROOT, "library");
const PORT = Number(process.env.PORT) || 4316;
const DAY = 86400000, MAX_BODY = 8 << 20;
const AGENT = { "User-Agent": "fm1-suite/0.1 (local firmware manager)" };

const CATALOG = "https://thefirmwarehub.com/catalog.json";
const EMULATOR = "https://raw.githubusercontent.com/joakimeriksson/fm1-emu/HEAD/web/firmwares.json";
const FACTORY = "https://raw.githubusercontent.com/KingParamount/fm1-factory-presets/HEAD/banks/FM-1_factory_bank";
// M-VAVE's own packages. Digests as pinned by Felucca's and the Firmware Hub's installers.
const OFFICIAL = [
  { id: "official-v15", name: "M-VAVE official", version: "V15", product: "FM-1_015", size: 699956,
    sha256: "db1642b2b6fa5c2cccb11ffd13878068bb28601678d3644049f99dc40e7edb8a",
    url: "https://github.com/m-vave/fm1_open/raw/b178ac43c25f010c60a878056fb5331fe693fd62/sdk/firmware/FM-1_015.fwsc",
    site: "https://github.com/m-vave/fm1_open", emulator: "mvave-v15",
    what: "The factory firmware most community installers expect, and the usual way back from any of them. Keep a copy." },
  { id: "official-v16", name: "M-VAVE official", version: "V16", product: "FM-1_016", size: 718196,
    sha256: "d017fb65e70aca97ee29d944470c3515a74581df5c0576bf70de917c7b2b61d5",
    url: "https://yms-file-store.oss-cn-hongkong.aliyuncs.com/software/firmware/FM-1.fwsc",
    site: "https://www.m-vave.com/download", emulator: null,
    what: "Eight voices at once, 64-step patterns, and preset banks that can be exported over USB." },
].map((f) => ({ ...f, author: "M-VAVE", kind: "official", chip: "any", loader: "mvave", official: true, beta: false }));

const fail = (status, message) => Object.assign(new Error(message), { status });
const sha256 = (b) => createHash("sha256").update(b).digest("hex");
const dir = (...p) => path.join(LIB, ...p);
const readJson = async (f, fallback) => { try { return JSON.parse(await readFile(f, "utf8")); } catch { return fallback; } };
// Written beside the target and renamed, so a crash never leaves half a file.
async function save(file, data) {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${randomUUID()}.tmp`;
  await writeFile(tmp, typeof data === "string" || data instanceof Uint8Array ? data : JSON.stringify(data, null, 1));
  await rename(tmp, file);
}
async function trash(...files) {
  const to = dir(".trash", new Date().toISOString().replace(/[:.]/g, "-"));
  await mkdir(to, { recursive: true });
  for (const f of files) await rename(f, path.join(to, path.basename(f))).catch((e) => { if (e.code !== "ENOENT") throw e; });
}
async function records(kind) {
  const names = await readdir(dir(kind)).catch(() => []);
  const all = await Promise.all(names.filter((n) => n.endsWith(".json")).map((n) => readJson(dir(kind, n), null)));
  return all.filter(Boolean).sort((a, b) => (b.added || "").localeCompare(a.added || ""));
}
const EXT = { firmware: ".fwsc", presets: ".syx", backups: ".dat" };
const checkId = (id) => { if (!/^[0-9a-f]{64}$/.test(id)) throw fail(400, "Bad id"); return id; };
async function record(kind, id) {
  const r = await readJson(dir(kind, `${checkId(id)}.json`), null);
  if (!r) throw fail(404, "Not in the library");
  return r;
}

// ---- catalog: the Hub asks for at most one read a day, so the copy on disk is used until then ----
async function daily(name, url, valid) {
  const file = dir("cache", name), age = await stat(file).then((s) => Date.now() - s.mtimeMs, () => Infinity);
  const old = await readJson(file, null);
  if (old && age < DAY) return { data: old, age };
  try {
    const r = await fetch(url, { headers: AGENT, signal: AbortSignal.timeout(30000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const data = await r.json();
    if (!valid(data)) throw new Error("unexpected format");
    await save(file, data);
    return { data, age: 0 };
  } catch (e) {
    if (old) return { data: old, age, stale: e.message };
    throw fail(502, `Could not load the firmware list: ${e.message}`);
  }
}
let loading = null;
async function catalog() {
  loading ??= (async () => {
    const hub = await daily("hub-catalog.json", CATALOG, (d) => Array.isArray(d.firmwares));
    const emu = await daily("emulator.json", EMULATOR, (d) => Array.isArray(d.firmwares)).catch(() => ({ data: { firmwares: [] } }));
    const plays = new Map(emu.data.firmwares.filter((f) => f.hub).map((f) => [f.hub, f.id]));
    const https = (u) => (/^https:\/\//.test(u || "") ? u : null);
    const list = hub.data.firmwares.filter((f) => f.pkg && f.devices?.includes("m-vave-fm-1")).map((f) => ({
      id: f.id, name: f.name, author: f.author, kind: [f.kind].flat(), what: f.what, version: f.version, date: f.date,
      product: f.product, sha256: f.sha256, size: f.size, chip: f.chip ?? null, beta: !!f.beta, license: f.lic,
      stars: f.stars || 0, installs: f.installs || 0, loader: f.loader, repo: f.repo, asset: f.asset, tag: f.tag, notice: f.notice || null,
      source: https(f.source), site: https(f.site), release: https(f.release), editor: https(f.editor), play: https(f.play),
      emulator: plays.get(f.id) || null,
      // Parts of these packages only their maker's installer writes, or the maker allows no other route.
      ownInstaller: https(f.install) || (f.externalInstall || f.linkOnly ? https(f.site) : null),
    }));
    return { firmwares: [...OFFICIAL, ...list], updated: hub.data.updated, ageHours: Math.round(hub.age / 3600000), stale: hub.stale || null };
  })().finally(() => { loading = null; });
  return loading;
}

// ---- firmware ----
async function get(url, headers = {}) {
  const r = await fetch(url, { headers: { ...AGENT, ...headers }, signal: AbortSignal.timeout(120000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return new Uint8Array(await r.arrayBuffer());
}
const github = async (p) => JSON.parse(new TextDecoder().decode(await get(`https://api.github.com/repos/${p}`, { Accept: "application/vnd.github+json" })));

/** The package from its maker's own release, accepted only when it is the exact file the Hub checked. */
async function download(fw) {
  const tries = [];
  if (fw.url) tries.push(() => get(fw.url));
  else if (/^[\w.-]+\/[\w.-]+$/.test(fw.repo || "")) {
    const asset = (id) => get(`https://api.github.com/repos/${fw.repo}/releases/assets/${id}`, { Accept: "application/octet-stream" });
    const id = /^\d+/.exec(fw.asset || "")?.[0];
    if (id) tries.push(() => asset(id));
    if (fw.tag) tries.push(async () => {
      const rel = await github(`${fw.repo}/releases/tags/${encodeURIComponent(fw.tag)}`);
      const a = rel.assets.find((x) => x.digest === `sha256:${fw.sha256}`) || rel.assets.find((x) => x.size === fw.size);
      if (!a) throw new Error("the release has no matching file");
      return asset(a.id);
    });
  }
  let why = "its maker does not publish it as a GitHub release file";
  for (const t of tries) {
    try {
      const b = await t();
      if (sha256(b) === fw.sha256) return b;
      why = "the maker's file differs from the one the Firmware Hub checked";
    } catch (e) { why = e.message; }
  }
  throw Object.assign(fail(409, `Could not fetch ${fw.name} automatically (${why}). Download it from the maker's page, then import the file here: it is recognised by its SHA-256.`), { page: fw.release || fw.site || fw.source });
}

async function addFirmware(bytes, filename, known) {
  const id = sha256(bytes), listed = known || (await catalog().catch(() => ({ firmwares: OFFICIAL }))).firmwares.find((f) => f.sha256 === id);
  let product, warning = null;
  try { product = productOf(bytes); } catch { throw fail(400, "Not an FM-1 .fwsc package"); }
  if (!/^[\w .-]+_\d+$/.test(product)) throw fail(400, "Not an FM-1 .fwsc package");
  try { new Package(bytes); } catch (e) {
    // A listed file was checked by the Hub; an unknown one that fails its own checksums is refused.
    if (!listed) throw fail(400, `This package is damaged or not for the FM-1 (${e.message})`);
    warning = e.message;
  }
  if (listed && listed.product !== product) throw fail(400, `The package says ${product}, the list says ${listed.product}`);
  const old = await readJson(dir("firmware", `${id}.json`), null);
  const rec = { sha256: id, product, size: bytes.length, filename, added: old?.added || new Date().toISOString(),
    notes: old?.notes || "", favorite: old?.favorite || false, installs: old?.installs || [], warning,
    catalogId: listed?.id || null, name: listed?.name || filename.replace(/\.fwsc$/i, ""), version: listed?.version || "",
    author: listed?.author || "unknown", chip: listed?.chip ?? null, loader: listed?.loader || null,
    emulator: listed?.emulator || null, ownInstaller: listed?.ownInstaller || null, verified: !!listed };
  await save(dir("firmware", `${id}.fwsc`), bytes);
  await save(dir("firmware", `${id}.json`), rec);
  return rec;
}

// ---- presets and backups ----
async function addPresets(bytes, filename, origin = "") {
  let got;
  try { got = parsePresetFile(bytes); } catch (e) { throw fail(400, e.message); }
  const id = sha256(bytes), old = await readJson(dir("presets", `${id}.json`), null);
  if (old) return { ...old, duplicate: true };
  const rec = { id, name: filename.replace(/\.(syx|bin)$/i, ""), filename, origin, added: new Date().toISOString(),
    count: got.voices.length, warnings: got.warnings, tags: [], favorites: [], notes: "" };
  await save(dir("presets", `${id}.syx`), bytes);
  await save(dir("presets", `${id}.json`), rec);
  return rec;
}
async function addBackup(bytes, meta) {
  const id = sha256(bytes);
  const kind = ["presets", "felucca", "flash"].includes(meta.kind) ? meta.kind : null;
  if (!kind) throw fail(400, "Unknown backup kind");
  if (kind === "flash" && ![1 << 20, 1 << 21].includes(bytes.length)) throw fail(400, "A full FM-1 flash backup is 1 MB");
  const rec = { id, kind, identity: String(meta.identity || "unknown").slice(0, 40), notes: String(meta.notes || "").slice(0, 2000),
    size: bytes.length, added: new Date().toISOString(), hasPresets: kind === "presets" || (kind === "flash" && !!findVoicesInFlash(bytes)) };
  await save(dir("backups", `${id}.dat`), bytes);
  await save(dir("backups", `${id}.json`), rec);
  return rec;
}
async function presetsFromBackup(id) {
  const rec = await record("backups", id), bytes = new Uint8Array(await readFile(dir("backups", `${id}.dat`)));
  if (rec.kind === "presets") return addPresets(bytes, `Backup ${rec.added.slice(0, 10)}.syx`, "Backup");
  const found = rec.kind === "flash" && findVoicesInFlash(bytes);
  if (!found) throw fail(400, "No preset bank was found in this backup");
  const syx = [0, 1, 2, 3].flatMap((b) => [...bankSysex(found.voices.slice(b * 32, b * 32 + 32))]);
  return addPresets(Uint8Array.from(syx), `Flash backup ${rec.added.slice(0, 10)}.syx`, "Flash backup");
}

const EDITABLE = {
  firmware: { notes: "string", favorite: "boolean" },
  presets: { name: "string", notes: "string", tags: "array", favorites: "array" },
  backups: { notes: "string" },
};
async function patch(kind, id, body) {
  const rec = await record(kind, id);
  for (const [k, type] of Object.entries(EDITABLE[kind])) {
    if (!(k in body)) continue;
    const v = body[k];
    if (type === "array" ? !Array.isArray(v) || v.length > 500 : typeof v !== type) throw fail(400, `Bad ${k}`);
    rec[k] = type === "string" ? v.slice(0, 4000) : type === "array" ? v.map((x) => (typeof x === "number" ? x : String(x).slice(0, 60))) : v;
  }
  if (kind === "firmware" && body.installed) rec.installs = [...rec.installs, { at: new Date().toISOString(), from: String(body.installed).slice(0, 40) }];
  await save(dir(kind, `${id}.json`), rec);
  return rec;
}

// ---- http ----
async function body(req) {
  const parts = []; let n = 0;
  for await (const c of req) { n += c.length; if (n > MAX_BODY) throw fail(413, "File too large"); parts.push(c); }
  return new Uint8Array(Buffer.concat(parts));
}
const json = async (req) => { try { return JSON.parse(new TextDecoder().decode(await body(req))); } catch (e) { throw e.status ? e : fail(400, "Bad JSON"); } };
const cleanName = (s) => path.basename(String(s || "file").replace(/\\/g, "/")).replace(/[^\w .()+&'-]/g, "_").slice(0, 120) || "file";

async function api(req, url) {
  const [, , kind, id, sub] = url.pathname.split("/"), m = req.method, q = url.searchParams;
  if (kind === "catalog" && m === "GET") return catalog();
  if (kind === "download" && m === "POST") {
    const fw = (await catalog()).firmwares.find((f) => f.id === id);
    if (!fw) throw fail(404, "No longer in the firmware list");
    const have = await readJson(dir("firmware", `${fw.sha256}.json`), null);
    return have || addFirmware(await download(fw), `${fw.id}-${fw.version}.fwsc`, fw);
  }
  if (kind === "factory" && m === "POST") {
    const banks = [];
    for (let i = 1; i <= 4; i++) banks.push(...await get(`${FACTORY}${i}.syx`).catch((e) => { throw fail(502, `Could not fetch the factory bank: ${e.message}`); }));
    return addPresets(Uint8Array.from(banks), "FM-1 factory presets.syx", "KingParamount/fm1-factory-presets");
  }
  if (!(kind in EXT)) throw fail(404, "Not found");
  if (!id) {
    if (m === "GET") return records(kind);
    if (m === "POST") {
      const bytes = await body(req), name = cleanName(q.get("name"));
      if (!bytes.length) throw fail(400, "Empty file");
      if (kind === "firmware") return addFirmware(bytes, name);
      if (kind === "presets") return addPresets(bytes, name, (q.get("origin") || "").slice(0, 200));
      return addBackup(bytes, { kind: q.get("kind"), identity: q.get("identity"), notes: q.get("notes") });
    }
  } else {
    checkId(id);
    if (kind === "backups" && sub === "presets" && m === "POST") return presetsFromBackup(id);
    if (sub === "file" && m === "GET") { await record(kind, id); return { file: dir(kind, id + EXT[kind]) }; }
    if (!sub && m === "PATCH") return patch(kind, id, await json(req));
    if (!sub && m === "DELETE") { await record(kind, id); await trash(dir(kind, `${id}.json`), dir(kind, id + EXT[kind])); return { ok: true }; }
  }
  throw fail(405, "Not allowed");
}

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml" };
const HOSTS = new Set([`localhost:${PORT}`, `127.0.0.1:${PORT}`]);
const CSP = "default-src 'self'; frame-src https:; img-src 'self' data:; style-src 'self' 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

export const server = createServer(async (req, res) => {
  const send = (status, type, data) => {
    res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": CSP, "Referrer-Policy": "no-referrer" });
    res.end(data);
  };
  try {
    // Only pages of this app may use the API: another website can neither reach it by a rebound
    // name (Host) nor write to it (the custom header forces a CORS preflight, never answered).
    if (!HOSTS.has(req.headers.host)) throw fail(403, "Forbidden");
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (url.pathname.startsWith("/api/")) {
      if (req.method !== "GET" && req.headers["x-fm1-suite"] !== "1") throw fail(403, "Forbidden");
      const out = await api(req, url);
      if (out?.file) send(200, "application/octet-stream", await readFile(out.file));
      else send(200, "application/json", JSON.stringify(out));
      return;
    }
    if (req.method !== "GET") throw fail(405, "Not allowed");
    const file = path.normalize(path.join(PUBLIC, decodeURIComponent(url.pathname === "/" ? "/index.html" : url.pathname)));
    if (!file.startsWith(PUBLIC + path.sep) || !TYPES[path.extname(file)]) throw fail(404, "Not found");
    send(200, TYPES[path.extname(file)], await readFile(file).catch(() => { throw fail(404, "Not found"); }));
  } catch (e) {
    if (!e.status) console.error(e);
    send(e.status || 500, "application/json", JSON.stringify({ error: e.status ? e.message : "Something went wrong in the local server; see its window.", page: e.page }));
  }
});

function openBrowser(url) {
  if (process.platform !== "win32") { console.log(`Open ${url} in Chrome or Edge.`); return; }
  // Web MIDI needs Chrome or Edge, whatever the default browser is.
  spawn("cmd", ["/c", "start", "", "chrome", url], { stdio: "ignore" }).on("exit", (c) => { if (c) spawn("cmd", ["/c", "start", "", "msedge", url], { stdio: "ignore" }); });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  server.on("error", (e) => {
    console.error(e.code === "EADDRINUSE" ? `Port ${PORT} is in use. The suite may already be running: http://localhost:${PORT}` : e);
    process.exit(1);
  });
  server.listen(PORT, "127.0.0.1", () => {
    console.log(`FM-1 suite: http://localhost:${PORT}\nLibrary: ${LIB}`);
    if (process.argv.includes("--open")) openBrowser(`http://localhost:${PORT}`);
  });
}
