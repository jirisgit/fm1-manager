// SPDX-License-Identifier: GPL-3.0-only
import * as dx from "./dx7.js";
import * as dev from "./device.js";
import { renderVoice } from "./synth.js";
import { SimulatedFM1 } from "./sim.js";
import { CHOSEN } from "./vendor/fm1update.js";
import { captureInfo, HELP } from "./text.js";

// ---------- small helpers ----------
const $ = (id) => document.getElementById(id);
/** Build an element. Text always goes in as text, never as markup: names come from other people. */
function h(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else if (k in e && k !== "list") e[k] = v;
    else e.setAttribute(k, v === true ? "" : v);
  }
  e.append(...kids.flat(9).filter((k) => k != null && k !== false));
  return e;
}
const link = (text, href) => href && h("a", { href, target: "_blank", rel: "noopener noreferrer" }, text);
const btn = (text, onclick, props) => h("button", { type: "button", onclick, ...props }, text);
const day = (iso) => new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
const when = (iso) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
const plural = (n, w) => `${n.toLocaleString()} ${w}${n === 1 ? "" : "s"}`;

function toast(text, bad = false) {
  const p = h("p", { className: bad ? "bad" : "" }, text);
  const box = $("toasts");
  box.append(p);
  if (box.matches(":popover-open")) box.hidePopover();
  box.showPopover();                                     // raised above a dialog that opened meanwhile
  setTimeout(() => { p.remove(); if (!box.children.length) box.hidePopover(); }, bad ? 12000 : 5000);
}
async function api(path, { method = "GET", body, raw } = {}) {
  const isBytes = body instanceof Uint8Array;
  const r = await fetch(`/api/${path}`, { method, headers: { "X-FM1-Suite": "1" }, body: body && !isBytes ? JSON.stringify(body) : body })
    .catch(() => { throw new Error("The suite's local server is not running. Start it again, then reload."); });
  if (!r.ok) { const e = await r.json().catch(() => ({})); throw Object.assign(new Error(e.error || `Error ${r.status}`), { page: e.page }); }
  return raw ? new Uint8Array(await r.arrayBuffer()) : r.json();
}
function download(bytes, name) {
  const a = h("a", { href: URL.createObjectURL(new Blob([bytes])), download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
const store = {
  get: (k, d) => { try { return JSON.parse(localStorage.getItem(`fm1.${k}`)) ?? d; } catch { return d; } },
  set: (k, v) => localStorage.setItem(`fm1.${k}`, JSON.stringify(v)),
};

// ---------- state ----------
const S = {
  catalog: null, catalogError: null, firmware: [], presets: [], backups: [], voices: new Map(),
  device: null, sim: null, busy: false, log: [],
  chip: store.get("chip", "unknown"), channel: store.get("channel", 0),
  fw: { q: "", kind: "", sort: "installs", safe: false, stable: false, mine: false, shown: 48 },
  pre: { file: "", q: "", fav: false, unique: true, shown: 120 },
  tray: store.get("tray", []).map((a) => Uint8Array.from(a)),
};
const log = (t) => { S.log.push(`${new Date().toISOString().slice(11, 23)} ${t}`); if (S.log.length > 4000) S.log.shift(); };
const libraryOf = (f) => S.firmware.find((x) => x.sha256 === f.sha256);
const V15 = () => S.firmware.find((x) => x.catalogId === "official-v15");
async function reload(...kinds) { await Promise.all(kinds.map(async (k) => { S[k] = await api(k); })); }

// ---------- MIDI ----------
for (const n of store.get("ports", [])) CHOSEN.add(n);
async function midi() {
  if (S.sim) return S.sim;
  if (!navigator.requestMIDIAccess) throw new Error("This browser has no Web MIDI. Open the suite in Chrome or Edge.");
  try { return await navigator.requestMIDIAccess({ sysex: true }); }
  catch { throw new Error("MIDI access was not allowed. Click the icon left of the address, set MIDI devices to Allow, and reload."); }
}
function setDevice(d) {
  S.device = d;
  $("device").textContent = d ? `${describe(d.identity)}` : "Not connected";
  $("connect").textContent = d ? "Check again" : "Connect";
}
function describe(identity) {
  if (/^ota-/i.test(identity)) return S.device?.mboot ? "m-bootloader MIDI MODE" : "In update mode";
  const c = dev.capabilities(identity);
  if (c.stock) return `M-VAVE V${c.stock}`;
  const exact = (S.catalog?.firmwares || []).filter((f) => f.product === identity);
  return exact.length === 1 ? `${exact[0].name} (${identity})` : identity;
}

/** One device job at a time, in this tab and any other. Leaving the page is guarded while it runs. */
async function job(text, fn, { cancel } = {}) {
  if (S.busy) { toast("Wait for the current job to finish.", true); return undefined; }
  S.busy = true;
  if ($("dialog").open) $("dialog").append($("job"));   // a modal dialog covers everything outside it
  $("jobtext").textContent = text; $("jobbar").removeAttribute("value"); $("job").hidden = false;
  const stop = new AbortController();
  $("jobstop").hidden = !cancel; $("jobstop").onclick = () => stop.abort();
  document.querySelectorAll("[data-device]").forEach((b) => { b.disabled = true; });
  const wake = await navigator.wakeLock?.request("screen").catch(() => null);
  const progress = (t, part) => { if (t) $("jobtext").textContent = t; if (part != null) $("jobbar").value = part; };
  try {
    return await navigator.locks.request("fm1-midi", { ifAvailable: true }, async (l) => {
      if (!l) throw new Error("The FM-1 is in use by the suite in another tab.");
      return fn(progress, stop.signal);
    });
  } finally {
    S.busy = false; $("job").hidden = true; document.body.append($("job")); wake?.release();
    document.querySelectorAll("[data-device]").forEach((b) => { b.disabled = false; });
  }
}
const attempt = (fn) => async (...a) => { try { return await fn(...a); } catch (e) { log(`error ${e.code || ""} ${e.message}`); if (e.code !== "cancelled") toast(e.message, true); else toast(e.message); return undefined; } };
addEventListener("beforeunload", (e) => { if (S.busy) e.preventDefault(); });

const connect = attempt(async () => {
  const got = await job("Looking for the FM-1…", async () => dev.connect(await midi(), log));
  if (!got) return;
  setDevice(got.found);
  if (got.found) log(`connected ${got.found.identity} on ${got.found.port}`);
  else notFound(got.others);
  if (!$("dialog").open) render();
});
function notFound(others) {
  openDialog("No FM-1 found", [
    h("ul", {}, h("li", {}, "Use a USB data cable, connected directly to the computer."),
      h("li", {}, "Close other apps that use MIDI, such as a DAW or another FM-1 editor."),
      h("li", {}, "Switch the FM-1 on, wait for its screen, then try again.")),
    others.length > 0 && h("p", {}, "Some firmware names its port after itself. If one of these is your FM-1, choose it:"),
    h("div", { className: "row" }, others.map((n) => btn(n, () => {
      CHOSEN.add(n); store.set("ports", [...CHOSEN]); closeDialog(); connect();
    }))),
    h("div", { className: "row" }, btn("Try again", () => { closeDialog(); connect(); }, { className: "main" }),
      btn("Use the simulator", () => { closeDialog(); simulator(true); })),
  ]);
}
function simulator(on, identity = "FM-1_015") {
  if (S.busy) return;
  S.sim = on ? new SimulatedFM1({ identity, latency: 0 }) : null;
  $("simbar").hidden = !on;
  setDevice(null);
  if (on) connect(); else render();
}

// ---------- dialog ----------
let onClose = null;
function openDialog(title, content, { wide = false, closed = null } = {}) {
  const d = $("dialog");
  if (d.open) d.close();
  d.className = wide ? "wide" : "";
  d.replaceChildren(h("div", { className: "dlg" },
    h("header", {}, h("h2", { id: "dialogtitle" }, title), btn("Close", closeDialog, { className: "quiet" })), ...content.filter(Boolean)));
  onClose = closed;
  d.showModal();
}
function closeDialog() { if (!S.busy) $("dialog").close(); }
$("dialog").addEventListener("cancel", (e) => { if (S.busy) e.preventDefault(); });
$("dialog").addEventListener("close", () => { if ($("dialog").open) return; $("dialog").replaceChildren(); const f = onClose; onClose = null; f?.(); });

// ---------- firmware ----------
const KINDS = { official: "Official", synth: "Synth", groove: "Groovebox", drums: "Drums", chords: "Chords", tracker: "Tracker", other: "Other", dev: "For developers" };
const chipFact = (f) => (f.chip === "new" || f.chip === "any" ? h("span", { className: "good" }, "Works on both flash chips")
  : f.chip === "old" ? h("span", { className: "warn" }, "Older flash chip only") : h("span", { className: "warn" }, "Flash chip support unknown"));

/** The list's entries, plus library files the list does not (or no longer) know. */
function allFirmware() {
  const list = S.catalog?.firmwares || [], known = new Set(list.map((f) => f.sha256));
  const mine = S.firmware.filter((f) => !known.has(f.sha256)).map((f) => ({ ...f, id: f.sha256, kind: ["other"], local: true,
    what: f.verified ? "An earlier version from your library, no longer in the list." : "Your own file. It is not in the Firmware Hub's checked list.", stars: 0, installs: 0, date: f.added.slice(0, 10) }));
  return [...mine, ...list];
}
function filteredFirmware() {
  const o = S.fw, words = o.q.toLowerCase().split(/\s+/).filter(Boolean);
  const out = allFirmware().filter((f) => {
    const kinds = [f.kind].flat();
    return (!o.kind || kinds.includes(o.kind)) && (!o.safe || f.chip === "new" || f.chip === "any") && (!o.stable || !f.beta) &&
      (!o.mine || libraryOf(f)) && words.every((w) => `${f.name} ${f.author} ${f.what}`.toLowerCase().includes(w));
  });
  const by = { installs: (a, b) => b.installs - a.installs, stars: (a, b) => b.stars - a.stars, date: (a, b) => (b.date || "").localeCompare(a.date || ""), name: (a, b) => a.name.localeCompare(b.name) }[o.sort];
  const top = (f) => (libraryOf(f)?.favorite ? 2 : f.official ? 1 : 0);
  return out.sort((a, b) => top(b) - top(a) || by(a, b));
}
function firmwareCard(f) {
  const have = libraryOf(f);
  const newer = f.local && f.catalogId && S.catalog?.firmwares.find((x) => x.id === f.catalogId);
  return h("li", {},
    h("div", {}, h("h3", {}, `${have?.favorite ? "★ " : ""}${f.name} `, h("span", { className: "dim" }, f.version)), h("small", {}, `by ${f.author}`)),
    h("p", { className: "what" }, f.what),
    h("div", { className: "facts" }, chipFact(f), f.beta && h("span", {}, "Beta"), f.installs > 0 && h("span", {}, plural(f.installs, "install")),
      f.date && h("span", {}, day(f.date)), have && h("span", { className: "good" }, "In your library"), newer && h("span", {}, `${newer.version} is available`)),
    h("div", { className: "row" }, btn("Preview", () => preview(f)), btn("Install…", () => installDialog(f)), btn("Details", () => firmwareDetails(f), { className: "quiet" })));
}
function firmwareView() {
  const grid = h("ul", { className: "fw" }), count = h("small", { role: "status" }), more = btn("Show more", () => { S.fw.shown += 48; draw(); }, { className: "more" });
  const draw = () => {
    const all = filteredFirmware();
    grid.replaceChildren(...all.slice(0, S.fw.shown).map(firmwareCard));
    count.textContent = plural(all.length, "firmware").replace(/s$/, "");
    more.hidden = all.length <= S.fw.shown;
  };
  const set = (k, v) => { S.fw[k] = v; S.fw.shown = 48; draw(); };
  const toggle = (k, text) => btn(text, (e) => { set(k, !S.fw[k]); e.target.setAttribute("aria-pressed", S.fw[k]); }, { "aria-pressed": String(S.fw[k]) });
  const select = (id, label, k, opts) => h("select", { id, "aria-label": label, onchange: (e) => set(k, e.target.value) },
    Object.entries(opts).map(([v, t]) => h("option", { value: v, selected: S.fw[k] === v }, t)));
  draw();
  const c = S.catalog;
  return [
    h("div", { className: "head" }, h("div", {}, h("h2", {}, "Firmware"),
      h("p", {}, "Preview runs the real firmware in an emulator. Install writes it to your FM-1 after a few checks.")),
      h("div", { className: "row" }, count, fileButton("Import .fwsc", ".fwsc", importFiles))),
    S.catalogError && h("p", { className: "error" }, S.catalogError),
    c?.stale && h("p", { className: "error" }, `Showing the list from ${c.updated}: refreshing it failed.`),
    h("div", { className: "row filters" },
      h("input", { type: "search", id: "fwq", placeholder: "Search name, maker or description", "aria-label": "Search firmware", value: S.fw.q, oninput: (e) => set("q", e.target.value) }),
      select("fwkind", "Kind", "kind", { "": "All kinds", ...KINDS }),
      select("fwsort", "Sort by", "sort", { installs: "Most installed", stars: "Most starred", date: "Newest", name: "Name" }),
      toggle("safe", "Both flash chips"), toggle("stable", "No betas"), toggle("mine", "My library")),
    grid, more,
    c && h("p", { className: "dim", style: "margin-top:28px" }, "Firmware list: ", link("The Firmware Hub", "https://thefirmwarehub.com"), " (",
      link("CC BY 4.0", "https://creativecommons.org/licenses/by/4.0/"), `, shortened here), updated ${c.updated}. Texts and firmware belong to their makers.`),
  ];
}
const saveFirmware = async (f) => {
  const have = libraryOf(f);
  if (have) return have;
  const rec = await api(`download/${f.id}`, { method: "POST" });
  await reload("firmware");
  return rec;
};
function firmwareDetails(f) {
  const have = libraryOf(f), msg = h("div");
  const again = async () => { await reload("firmware"); render(); firmwareDetails(f); };
  openDialog(`${f.name} ${f.version}`, [
    h("p", {}, f.what), f.notice && h("p", {}, f.notice),
    h("div", { className: "facts" }, h("span", {}, `by ${f.author}`), f.license && h("span", {}, f.license), chipFact(f), h("span", {}, "Identity ", h("code", {}, f.product))),
    h("div", { className: "row" }, link("Website", f.site), link("Release", f.release), link("Source", f.source), link("Editor", f.editor)),
    h("small", {}, "SHA-256 ", h("code", {}, f.sha256)),
    have?.warning && h("p", { className: "warn" }, `Package note: ${have.warning}`),
    have && h("label", {}, "Your notes", h("textarea", { id: "fwnotes", value: have.notes, onchange: attempt(async (e) => { await api(`firmware/${have.sha256}`, { method: "PATCH", body: { notes: e.target.value } }); await reload("firmware"); }) })),
    have?.installs.length > 0 && h("div", {}, h("h3", {}, "Installed from this computer"), h("ul", {}, have.installs.map((i) => h("li", {}, `${when(i.at)}, over ${i.from}`)))),
    msg,
    h("div", { className: "row" },
      have ? [
        btn(have.favorite ? "Remove favourite" : "Favourite", attempt(async () => { await api(`firmware/${have.sha256}`, { method: "PATCH", body: { favorite: !have.favorite } }); await again(); })),
        btn("Download file", attempt(async () => download(await api(`firmware/${have.sha256}/file`, { raw: true }), have.filename))),
        btn("Remove from library", attempt(async () => { await api(`firmware/${have.sha256}`, { method: "DELETE" }); toast("Moved to library/.trash"); closeDialog(); await reload("firmware"); render(); })),
      ] : btn("Save to library", async (e) => {
        e.target.disabled = true; msg.replaceChildren(h("p", {}, "Fetching from the maker…"));
        try { await saveFirmware(f); toast(`${f.name} ${f.version} saved and verified`); await again(); }
        catch (x) { e.target.disabled = false; msg.replaceChildren(h("p", { className: "error" }, x.message, " ", link("Open the maker's page", x.page))); }
      }, { className: "main" })),
  ]);
}
function preview(f) {
  const EMU = "https://joakimeriksson.github.io/fm1-emu/";
  if (f.emulator) {
    openDialog(`Preview: ${f.name}`, [
      h("iframe", { src: `${EMU}?fw=${encodeURIComponent(f.emulator)}&embed=1`, title: `${f.name} running in the FM-1 emulator`, allow: "midi; autoplay; fullscreen; clipboard-write" }),
      h("small", {}, "Press Start, then play with the mouse, the computer keyboard or a MIDI keyboard. The emulator may run a slightly different version than the one listed. ",
        link("fm1-emu by Joakim Eriksson", "https://github.com/joakimeriksson/fm1-emu"), " · ", link("Open full size", `${EMU}?fw=${encodeURIComponent(f.emulator)}`)),
    ], { wide: true });
    return;
  }
  openDialog(`Preview: ${f.name}`, [
    f.play ? h("p", {}, "This one has its own preview page.") : h("p", {}, "There is no ready-made preview for this one. Save the file, open the emulator, and choose “Open .fwsc…” there."),
    h("div", { className: "row" }, f.play ? h("a", { className: "button", href: f.play, target: "_blank", rel: "noopener noreferrer" }, "Open its preview")
      : [h("a", { className: "button", href: EMU, target: "_blank", rel: "noopener noreferrer" }, "Open the emulator"),
        libraryOf(f) && btn("Download file", attempt(async () => download(await api(`firmware/${f.sha256}/file`, { raw: true }), libraryOf(f).filename)))]),
  ]);
}

function installDialog(f) {
  if (f.ownInstaller) {
    openDialog(`Install ${f.name}`, [h("p", {}, "Its maker asks for this firmware to be installed from their own page, because the file alone is not everything it needs."),
      h("div", { className: "row" }, h("a", { className: "button", href: f.ownInstaller, target: "_blank", rel: "noopener noreferrer" }, "Open the maker's installer"))]);
    return;
  }
  const ok = { saved: false, chip: false, unlisted: false }, isV15 = f.id === "official-v15";
  const body = h("div", { className: "dlg", style: "padding:0" });
  const check = (id, key, text) => h("label", { className: "check", htmlFor: id }, h("input", { type: "checkbox", id, checked: ok[key], onchange: (e) => { ok[key] = e.target.checked; draw(); } }), h("span", {}, text));
  const draw = (error) => {
    const d = S.device, have = libraryOf(f), lastBackup = S.backups[0];
    const chipSafe = f.chip === "new" || f.chip === "any", chipBlocked = f.chip === "old" && S.chip === "new", needChip = !chipSafe && S.chip !== "old" && !chipBlocked;
    const unlisted = f.local && !f.verified;
    const ready = d && !chipBlocked && ok.saved && (!needChip || ok.chip) && (!unlisted || ok.unlisted) && (V15() || isV15);
    body.replaceChildren(
      error || "",
      h("ul", { className: "steps" },
        h("li", {}, h("div", { className: "row" }, h("h3", {}, d ? `Connected: ${describe(d.identity)}` : "Connect your FM-1"), btn(d ? "Check again" : "Connect", async () => { await connect(); draw(); }, { "data-device": true })),
          d && /^ota-/i.test(d.identity) && h("p", {}, "An earlier update did not finish, or update mode was chosen. Installing continues from here. A dark screen is normal.")),
        h("li", {}, h("div", { className: "row" }, h("h3", {}, "Which flash chip is in your FM-1?"),
          h("select", { id: "chip", "aria-label": "Flash chip", onchange: (e) => { S.chip = e.target.value; store.set("chip", S.chip); draw(); } },
            Object.entries({ unknown: "I don't know", old: "Older: Puya, 0x856014", new: "Newer: UC25HQ80, 0xB36014" }).map(([v, t]) => h("option", { value: v, selected: S.chip === v }, t)))),
          chipSafe ? h("p", { className: "good" }, "This firmware works on both.")
            : chipBlocked ? h("p", { className: "error" }, "This firmware does not support the newer chip. It would lose your saves at power-off and could refuse every later update, so it cannot be installed here.")
              : needChip ? [h("p", { className: "warn" }, `${f.chip === "old" ? "This firmware supports only the older chip." : "Nobody has recorded which chips this firmware supports."} On a newer unit (sold since autumn 2026) saves can vanish at power-off, and the FM-1 can refuse later updates over MIDI.`),
                check("ackchip", "chip", "I accept that risk")] : null),
        !isV15 && h("li", {}, h("div", { className: "row" }, h("h3", {}, V15() ? "Way back: official V15 is in your library" : "Keep a way back"),
          !V15() && btn("Save official V15", async (e) => { e.target.disabled = true; try { await saveFirmware({ id: "official-v15" }); draw(); } catch (x) { draw(h("p", { className: "error" }, x.message)); } })),
          !V15() && h("p", {}, "Most firmware can be undone by installing M-VAVE's V15. Save a copy first.")),
        h("li", {}, h("h3", {}, "Save what you want to keep"),
          h("p", {}, "The new firmware may not read your current presets and projects. ", lastBackup ? `Last backup: ${when(lastBackup.added)} (${lastBackup.identity}). ` : "You have no backups yet. ", h("a", { href: "#backups", onclick: closeDialog }, "Go to Backups")),
          check("acksaved", "saved", "I have saved what I want to keep")),
        unlisted && h("li", {}, h("h3", {}, "This file is not in the checked list"), h("p", { className: "warn" }, "Its checksums are consistent, but nobody has confirmed that it boots or can be replaced afterwards."), check("ackunlisted", "unlisted", "I trust where this file came from"))),
      h("div", { className: "row" }, btn(S.sim ? "Install on the simulator" : `Install ${f.name}`, run, { className: "main", disabled: !ready, "data-install": true }),
        h("small", {}, have ? "The file is verified again right before writing." : "The file is fetched from its maker and verified first.")));
  };
  const run = async () => {
    const from = S.device.identity;
    try {
      const done = await job("Preparing…", async (progress) => {
        body.replaceChildren(h("p", {}, h("strong", {}, "Do not unplug the FM-1, and leave this window open.")), h("p", {}, "It restarts during the install and its screen can stay dark for a while. Writing usually takes a few minutes."));
        progress("Fetching and verifying the file…");
        const rec = await saveFirmware(f), bytes = await api(`firmware/${rec.sha256}/file`, { raw: true });
        await dev.checkPackage(bytes, rec, S.chip, ok.chip);
        if (S.sim) S.sim.expect(rec.product, bytes.length - 20);
        const total = Math.ceil(bytes.length / 512) + 74;
        const names = { start: "Asking the FM-1…", verify: "The FM-1 is reading the package…", loader: "Restarting into update mode…", write: "Writing. Do not unplug.", reboot: "Restarting…", done: "Done" };
        log(`install ${rec.name} ${rec.version} ${rec.product} over ${from}`);
        let last = "";
        const id = await dev.installFirmware(await midi(), bytes, rec, { log, onStep: (k, a) => {
          if (k !== last) log(`step ${k} ${typeof a === "object" ? "" : a ?? ""}`);
          last = k;
          progress(names[k], k === "verify" ? Math.min(a, 74) / total : k === "write" ? Math.min(0.99, (74 + a) / Math.max(total, 74 + a)) : k === "done" ? 1 : null);
        } });
        if (!S.sim) await api(`firmware/${rec.sha256}`, { method: "PATCH", body: { installed: from } });
        return id;
      });
      if (!done) return;
      setDevice({ identity: done, port: S.device?.port, mboot: null });
      await reload("firmware");
      body.replaceChildren(h("p", { className: "good" }, `${f.name} ${f.version} is on ${S.sim ? "the simulator" : "your FM-1"}, and it reports ${done}.`),
        (!S.sim && h("p", {}, "Before relying on it, save something on the synth, switch it off and on, and check that it is still there.")) || "", btn("Close", closeDialog));
    } catch (e) {
      log(`error ${e.code || ""} ${e.message}`);
      setDevice(null);
      draw(h("div", { className: "error" }, h("p", {}, e.message), captureInfo(e.code) && h("p", {}, captureInfo(e.code)), h("p", {}, btn("Download log", () => download(S.log.join("\n"), "fm1-suite-log.txt")))));
    }
  };
  openDialog(`Install ${f.name} ${f.version}`, [body], { closed: () => render() });
  draw();
}

// ---------- presets ----------
async function voicesOf(p) {
  if (!S.voices.has(p.id)) {
    const { voices } = dx.parsePresetFile(await api(`presets/${p.id}/file`, { raw: true }));
    S.voices.set(p.id, voices.map((data, i) => ({ data, i, file: p.id, name: dx.voiceName(data), key: dx.soundKey(data) })));
  }
  return S.voices.get(p.id);
}
let audio = null, playing = null;
function play(packed) {
  audio ??= new AudioContext();
  audio.resume();
  try { playing?.stop(); } catch { /* already over */ }
  const data = renderVoice(packed, { sampleRate: audio.sampleRate });
  const buf = audio.createBuffer(1, data.length, audio.sampleRate);
  buf.copyToChannel(data, 0);
  playing = new AudioBufferSourceNode(audio, { buffer: buf });
  playing.connect(audio.destination);
  playing.start();
}
const keepTray = () => store.set("tray", S.tray.map((v) => [...v]));

async function presetsView() {
  const files = S.presets, o = S.pre;
  if (o.file && !files.some((p) => p.id === o.file)) o.file = "";
  await Promise.all(files.map((p) => voicesOf(p).catch(() => S.voices.set(p.id, []))));
  const list = h("ul", { className: "voices" }), count = h("small", { role: "status" }), more = btn("Show more", () => { o.shown += 240; draw(); }, { className: "more" });
  const tray = h("section", { className: "tray", "aria-label": "Bank builder" });
  const fileOf = (id) => files.find((p) => p.id === id);
  const canSend = () => S.device && dev.capabilities(S.device.identity).sendVoices;

  const draw = () => {
    const q = o.q.toLowerCase(), seen = new Set();
    const all = files.filter((p) => !o.file || p.id === o.file).flatMap((p) => S.voices.get(p.id)).filter((v) => {
      const p = fileOf(v.file);
      if (q && !`${v.name} ${p.name} ${p.tags.join(" ")}`.toLowerCase().includes(q)) return false;
      if (o.fav && !p.favorites.includes(v.i)) return false;
      if (o.unique && !o.file) { if (seen.has(v.key)) return false; seen.add(v.key); }
      return true;
    });
    count.textContent = plural(all.length, "sound");
    more.hidden = all.length <= o.shown;
    list.replaceChildren(...all.slice(0, o.shown).map((v) => {
      const p = fileOf(v.file), fav = p.favorites.includes(v.i);
      return h("li", {}, btn("Play", () => play(v.data), { "aria-label": `Play ${v.name}` }),
        h("span", { className: "name" }, v.name, !o.file && h("small", {}, p.name)),
        canSend() && btn("On FM-1", attempt(() => job(`Playing ${v.name} on the FM-1…`, async () => dev.auditionOnSynth(await midi(), v.data, { channel: S.channel }))), { "data-device": true, title: "Loads it into the synth's edit buffer and plays a note. Not saved unless you press SAVE." }),
        btn(fav ? "★" : "☆", attempt(async () => {
          p.favorites = fav ? p.favorites.filter((i) => i !== v.i) : [...p.favorites, v.i];
          await api(`presets/${p.id}`, { method: "PATCH", body: { favorites: p.favorites } });
          draw();
        }), { className: "quiet", "aria-label": `${fav ? "Remove" : "Add"} ${v.name} ${fav ? "from" : "to"} favourites` }),
        btn("+", () => { if (S.tray.length >= 32) { toast("The bank is full: 32 sounds.", true); return; } S.tray.push(v.data); keepTray(); drawTray(); toast(`${v.name} added to the bank: ${S.tray.length} of 32`); }, { className: "quiet", "aria-label": `Add ${v.name} to the bank` }));
    }));
  };
  const drawTray = () => {
    const syx = () => dx.bankSysex(S.tray), some = S.tray.length > 0;
    tray.replaceChildren(h("div", { className: "row" }, h("h3", {}, `Bank builder: ${S.tray.length} of 32`), h("small", {}, "Collect sounds with +. Click one here to remove it. Empty slots become INIT VOICE.")),
      h("ol", { className: "slots" }, S.tray.map((v, i) => h("li", {}, btn(`${i + 1} ${dx.voiceName(v)}`, () => { S.tray.splice(i, 1); keepTray(); drawTray(); }, { "aria-label": `Remove ${dx.voiceName(v)} from the bank` })))),
      h("div", { className: "row" },
        h("input", { id: "bankname", placeholder: "Bank name", "aria-label": "Bank name", value: "My bank" }),
        btn("Save to library", attempt(async () => { const n = $("bankname").value.trim() || "My bank"; const r = await api(`presets?name=${encodeURIComponent(`${n}.syx`)}&origin=Bank%20builder`, { method: "POST", body: syx() }); toast(r.duplicate ? `Already saved as ${r.name}` : `${n} saved`); await reload("presets"); render(); }), { disabled: !some }),
        btn("Download .syx", () => download(syx(), `${$("bankname").value.trim() || "bank"}.syx`), { disabled: !some }),
        btn("Send to FM-1", () => sendBank(S.tray), { disabled: !some, "data-device": true }),
        btn("Clear", () => { S.tray = []; keepTray(); drawTray(); }, { disabled: !some, className: "quiet" })));
  };
  const pick = (id) => { o.file = id; o.shown = 120; render(); };
  const toggle = (k, text) => btn(text, (e) => { o[k] = !o[k]; e.target.setAttribute("aria-pressed", o[k]); draw(); }, { "aria-pressed": String(o[k]) });
  const cur = fileOf(o.file);
  draw(); drawTray();
  return [
    h("div", { className: "head" }, h("div", {}, h("h2", {}, "Presets"),
      h("p", {}, "Any DX7 .syx file works on the FM-1. Play uses a built-in FM engine: close to the synth, without its effects.")),
      h("div", { className: "row" }, count, fileButton("Import .syx", ".syx,.bin", importFiles))),
    !files.length ? h("div", { className: "empty" }, h("h3", {}, "No presets yet"), h("p", {}, "Import .syx files, or start with the FM-1's original 128 sounds."),
      h("div", { className: "row", style: "justify-content:center;margin-top:16px" }, btn("Get the factory presets", factory, { className: "main" }),
        h("a", { className: "button", href: "https://mene311.github.io/fm1-banks/", target: "_blank", rel: "noopener noreferrer" }, "Browse fm1-banks")))
      : h("div", { className: "split" },
        h("section", { "aria-label": "Preset files" },
          h("ul", { className: "files" }, h("li", {}, btn([h("span", {}, "All sounds"), h("small", {}, String(files.reduce((n, p) => n + p.count, 0)))], () => pick(""), { "aria-pressed": String(!o.file) })),
            files.map((p) => h("li", {}, btn([h("span", {}, p.name), h("small", {}, String(p.count))], () => pick(p.id), { "aria-pressed": String(o.file === p.id), title: p.name })))),
          !files.some((p) => p.origin.includes("factory")) && btn("Get the factory presets", factory, { style: "margin-top:12px" })),
        h("section", { "aria-label": "Sounds" },
          h("div", { className: "row filters" }, h("input", { type: "search", id: "preq", placeholder: "Search sounds, files and tags", "aria-label": "Search sounds", value: o.q, oninput: (e) => { o.q = e.target.value; o.shown = 120; draw(); } }),
            toggle("fav", "Favourites"), !o.file && toggle("unique", "Hide duplicates"), cur && btn("File details", () => presetDetails(cur))),
          list, more, tray)),
  ];
}
const factory = attempt(async () => { const r = await api("factory", { method: "POST" }); toast(`${r.name}: ${r.count} sounds`); await reload("presets"); render(); });
function presetDetails(p) {
  const save = (k, f = (x) => x) => attempt(async (e) => { await api(`presets/${p.id}`, { method: "PATCH", body: { [k]: f(e.target.value) } }); await reload("presets"); render(); });
  openDialog(p.name, [
    h("p", { className: "dim" }, `${plural(p.count, "sound")}, added ${day(p.added)}${p.origin ? `, from ${p.origin}` : ""}`),
    p.warnings.length > 0 && h("p", { className: "warn" }, p.warnings.join(". ")),
    h("label", {}, "Name", h("br"), h("input", { id: "pname", value: p.name, onchange: save("name") })),
    h("label", {}, "Tags, separated by commas", h("br"), h("input", { id: "ptags", value: p.tags.join(", "), onchange: save("tags", (v) => v.split(",").map((x) => x.trim()).filter(Boolean)) })),
    h("label", {}, "Notes, such as where it came from and its licence", h("textarea", { id: "pnotes", value: p.notes, onchange: save("notes") })),
    h("div", { className: "row" },
      p.count >= 32 && Array.from({ length: Math.floor(p.count / 32) }, (_, b) => btn(`Send bank ${b + 1}`, () => sendBank(S.voices.get(p.id).slice(b * 32, b * 32 + 32).map((v) => v.data)), { "data-device": true })),
      btn("Download", attempt(async () => download(await api(`presets/${p.id}/file`, { raw: true }), `${p.name}.syx`))),
      btn("Delete", attempt(async () => { await api(`presets/${p.id}`, { method: "DELETE" }); toast("Moved to library/.trash"); closeDialog(); await reload("presets"); render(); }))),
  ]);
}
const sendBank = attempt(async (voices) => {
  if (!voices.length) { toast("Add sounds to the bank first.", true); return; }
  if (!S.device) { await connect(); if (!S.device) return; }
  await job("Sending the bank…", async () => dev.sendBank(await midi(), voices));
  openDialog("Finish on the FM-1", [
    h("p", {}, "The FM-1 now asks which bank to overwrite. ", h("strong", {}, "Turning a knob saves at once"), " and replaces all 32 presets of that bank:"),
    h("ul", {}, ["A", "B", "C", "D"].map((b, i) => h("li", {}, `Knob ${i + 1}: bank ${b} (presets ${i * 32 + 1} to ${i * 32 + 32})`))),
    h("p", {}, "To cancel without changing anything, turn SELECT left."), btn("OK", closeDialog, { className: "main" })]);
});

// ---------- backups ----------
const KIND = { presets: "Presets", felucca: "Felucca projects, sounds and samples", flash: "Whole flash" };
async function keepBackup(bytes, kind, identity, notes = "") {
  if (S.sim) { toast("Backup finished on the simulator. Pretend data is not saved."); return; }
  await api(`backups?${new URLSearchParams({ kind, identity, notes })}`, { method: "POST", body: bytes });
  await reload("backups");
  toast("Backup saved");
  render();
}
const toSysex = (voices) => Uint8Array.from(Array.from({ length: Math.ceil(voices.length / 32) }, (_, b) => [...dx.bankSysex(voices.slice(b * 32, b * 32 + 32))]).flat());
const sweep = attempt(async () => {
  const got = await job("Reading presets…", async (progress, signal) => dev.readAllPresets(await midi(), { channel: S.channel, signal, onProgress: (n, t) => progress(`Reading preset ${n} of ${t}`, n / t) }), { cancel: true });
  if (got) await keepBackup(toSysex(got.voices), "presets", got.identity, "Read one by one");
});
const receive = attempt(async () => {
  const banks = [];
  openDialog("Export from the FM-1", [h("p", {}, "The suite is listening. On the FM-1 open GLOBE, choose Export, and pick bank A. Then do the same for B, C and D, in that order."), h("p", { id: "heard", role: "status" }, "Nothing received yet."), h("p", {}, "Press Finish below when you have the banks you want.")]);
  let identity = "FM-1_016";
  $("jobstop").textContent = "Finish";
  const exports = S.sim ? [0, 1, 2, 3].map((b) => setTimeout(() => S.sim?.exportBank(b), 2500 + b * 700)) : [];   // the simulator has no buttons to press
  try {
    await job("Listening for banks…", async (progress, signal) => dev.receiveBanks(await midi(), { signal, onBank: (v, id) => {
      identity = id;
      if (v) banks.push(v);
      $("heard").textContent = v ? `Received ${plural(banks.length, "bank")}. Last one starts with “${dx.voiceName(v[0])}”.` : "A bank arrived damaged. Export it again.";
    } }), { cancel: true });
  } finally { exports.forEach(clearTimeout); $("jobstop").textContent = "Cancel"; closeDialog(); }
  if (banks.length) await keepBackup(toSysex(banks.flat()), "presets", identity, `${plural(banks.length, "bank")} from GLOBE > Export, in the order received`);
});
const readOne = attempt(async () => {
  const v = await job("Reading the current sound…", async () => dev.readCurrentVoice(await midi()));
  if (!v) return;
  const name = dx.voiceName(v);
  if (S.sim) { toast(`Read “${name}” from the simulator`); play(v); return; }
  await api(`presets?name=${encodeURIComponent(`${name}.syx`)}&origin=${encodeURIComponent("Read from the FM-1")}`, { method: "POST", body: dx.voiceSysex(v) });
  await reload("presets");
  toast(`“${name}” saved to Presets`);
});
const felucca = attempt(async () => {
  if (S.sim) { toast("The simulator cannot rehearse Felucca's own backup."); return; }
  const f = await job("Backing up Felucca…", async (progress) => dev.backupFelucca(await midi(), { onProgress: (a, b) => progress(null, a / b) }));
  if (f) await keepBackup(new TextEncoder().encode(JSON.stringify(f)), "felucca", f.firmware);
});
const flash = attempt(async () => {
  const got = await job("Reading the whole flash…", async (progress) => dev.backupFlash(await midi(), { onProgress: (a, b) => progress(null, a / b) }));
  if (got) await keepBackup(got.image, "flash", S.device.identity, `m-bootloader ${got.mboot.version}, flash chip 0x${got.mboot.jedec.toString(16)}`);
});

function backupsView() {
  const d = S.device, c = d && dev.capabilities(d.identity), action = (t, f, main) => btn(t, f, { "data-device": true, className: main ? "main" : "" });
  const cards = [];
  const card = (title, text, ...a) => cards.push(h("article", { className: "card" }, h("h3", {}, title), h("p", {}, text), ...a));
  if (!d) card("Connect your FM-1", "What can be backed up depends on the firmware it is running.", action("Connect", connect, true));
  else {
    if (c.bankExport) card("Preset banks", "M-VAVE V16 can export its own banks. This is the most reliable way.", action("Listen for banks", receive, true));
    if (c.readVoices) card("All 128 presets", "Selects each preset in turn and reads it back. Nothing is written, but unsaved edits on the synth are lost. Effects settings are not included.",
      h("label", {}, "MIDI channel ", h("select", { id: "channel", onchange: (e) => { S.channel = Number(e.target.value); store.set("channel", S.channel); } }, Array.from({ length: 16 }, (_, i) => h("option", { value: i, selected: S.channel === i }, String(i + 1))))),
      h("div", { className: "row" }, action("Read all presets", sweep, !c.bankExport), action("Current sound only", readOne)));
    if (c.feluccaBackup) card("Everything in Felucca", "Projects, sounds, samples and settings, in Felucca's own backup format. Restore it with Felucca's web editor.", action("Back up", felucca, true));
    if (d.mboot) card("Whole flash", "m-bootloader can read the entire 1 MB: firmware, presets and all.", action("Back up everything", flash, true));
    if (c.updateMode && !d.mboot) card("In update mode", "Nothing can be read in this mode. Finish the update by installing a firmware, or official V15.");
    const own = S.catalog?.firmwares.filter((f) => f.product === d.identity && f.editor) || [];
    if (!c.stock && !c.feluccaBackup && !c.updateMode) card(`${describe(d.identity)}`, own.length ? "This firmware keeps its data in its own format. Use its own editor to save it." : "This firmware has no known way to export its data over USB. Check its page, or back up the whole flash.",
      h("div", { className: "row" }, own.map((f) => link(`${f.name} editor`, f.editor))));
  }
  card("The current firmware itself", "The FM-1 does not send its firmware over MIDI. For an exact copy of the whole flash, use the free M-Flasher app, then import its .bin file here.",
    h("div", { className: "row" }, h("a", { className: "button", href: "https://jvitkauskas.github.io/m-apps/flasher/", target: "_blank", rel: "noopener noreferrer" }, "Get M-Flasher"), fileButton("Import .bin", ".bin", importFlash)));
  return [
    h("div", { className: "head" }, h("div", {}, h("h2", {}, "Backups"), h("p", {}, "Save your sounds before changing firmware. Backups are plain files in the suite's library folder."))),
    h("div", { className: "cards" }, cards),
    h("h3", {}, plural(S.backups.length, "backup")),
    S.backups.length ? h("ul", { className: "list" }, S.backups.map((b) => h("li", {},
      h("div", {}, h("strong", {}, KIND[b.kind]), h("div", { className: "dim" }, `${when(b.added)}, from ${b.identity}, ${Math.ceil(b.size / 1024)} KB`), b.notes && h("small", {}, b.notes)),
      h("div", { className: "row" },
        b.hasPresets && btn("Open in Presets", attempt(async () => { const r = await api(`backups/${b.id}/presets`, { method: "POST" }); await reload("presets"); S.pre.file = r.id; location.hash = "presets"; })),
        btn("Download", attempt(async () => download(await api(`backups/${b.id}/file`, { raw: true }), `fm1-${b.kind}-${b.added.slice(0, 10)}${{ presets: ".syx", felucca: ".json", flash: ".bin" }[b.kind]}`))),
        btn("Delete", attempt(async () => { await api(`backups/${b.id}`, { method: "DELETE" }); toast("Moved to library/.trash"); await reload("backups"); render(); }), { className: "quiet" })))))
      : h("p", { className: "dim" }, "Your backups will be listed here."),
  ];
}

// ---------- files ----------
function fileButton(text, accept, handler) {
  const input = h("input", { type: "file", accept, multiple: true, hidden: true, onchange: () => { handler([...input.files]); input.value = ""; } });
  return h("span", {}, input, btn(text, () => input.click()));
}
const bytesOf = async (f) => new Uint8Array(await f.arrayBuffer());
async function importFiles(files) {
  let fw = 0, pre = 0, dup = 0;
  for (const f of files) {
    try {
      if (/\.fwsc$/i.test(f.name)) { await api(`firmware?name=${encodeURIComponent(f.name)}`, { method: "POST", body: await bytesOf(f) }); fw++; }
      else { const r = await api(`presets?name=${encodeURIComponent(f.name)}`, { method: "POST", body: await bytesOf(f) }); if (r.duplicate) dup++; else pre++; }
    } catch (e) { toast(`${f.name}: ${e.message}`, true); }
  }
  if (fw) toast(`${plural(fw, "firmware file")} imported`);
  if (pre || dup) toast(`${plural(pre, "preset file")} imported${dup ? `, ${dup} already there` : ""}`);
  await reload("firmware", "presets");
  render();
}
const importFlash = attempt(async (files) => {
  for (const f of files) await api(`backups?${new URLSearchParams({ kind: "flash", identity: S.device && !S.sim ? S.device.identity : "imported file", notes: f.name })}`, { method: "POST", body: await bytesOf(f) });
  await reload("backups"); render(); toast("Flash backup imported");
});
let drags = 0;
addEventListener("dragenter", (e) => { if (e.dataTransfer?.types.includes("Files")) { drags++; document.body.classList.add("drop"); } });
addEventListener("dragleave", () => { if (--drags <= 0) { drags = 0; document.body.classList.remove("drop"); } });
addEventListener("dragover", (e) => e.preventDefault());
addEventListener("drop", (e) => { e.preventDefault(); drags = 0; document.body.classList.remove("drop"); const f = [...(e.dataTransfer?.files || [])]; if (f.length && !S.busy) importFiles(f); });

// ---------- pages ----------
function helpView() {
  return [h("div", { className: "prose" }, h("h2", {}, "Help"),
    HELP.map((s) => [h("h3", {}, s.title), s.text && h("p", {}, s.text), s.steps && h("ol", {}, s.steps.map((x) => h("li", {}, x))),
      s.links && h("div", { className: "row" }, s.links.map(([t, u]) => link(t, u)))]),
    h("h3", {}, "Simulator"), h("p", {}, "Rehearse an install or a backup on a pretend FM-1. Nothing is sent to a real synth."),
    h("div", { className: "row" }, btn("Simulate V15", () => simulator(true)), btn("Simulate V16", () => simulator(true, "FM-1_016"))),
    h("h3", {}, "Session log"), h("p", {}, "Useful when you report a problem to a firmware's maker. It holds device replies and install steps."),
    btn("Download log", () => download(S.log.join("\n") || "Nothing logged yet.", "fm1-suite-log.txt")))];
}
const VIEWS = { firmware: firmwareView, presets: presetsView, backups: backupsView, help: helpView };
let drawn = 0;
async function render() {
  const name = location.hash.slice(1) in VIEWS ? location.hash.slice(1) : "firmware", turn = ++drawn;
  document.querySelectorAll("#nav a").forEach((a) => { if (a.hash === `#${name}`) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current"); });
  const content = await VIEWS[name]();
  if (turn === drawn) $("main").replaceChildren(...content.flat(9).filter(Boolean));
  if (S.busy) document.querySelectorAll("[data-device]").forEach((b) => { b.disabled = true; });
}
addEventListener("hashchange", () => { render(); $("main").focus({ preventScroll: true }); scrollTo(0, 0); });
$("connect").addEventListener("click", connect);
$("connect").dataset.device = "";
$("simoff").addEventListener("click", () => simulator(false));

$("main").replaceChildren(h("p", { className: "dim" }, "Loading your library and the firmware list…"));
try { await reload("firmware", "presets", "backups"); } catch (e) { toast(e.message, true); }
api("catalog").then((c) => { S.catalog = c; }, (e) => { S.catalogError = e.message; }).finally(() => { if (!$("dialog").open) render(); });
