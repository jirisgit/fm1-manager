// SPDX-License-Identifier: GPL-3.0-only
// What to do next, by the updater's error code. The recovery advice follows the Firmware Hub's.
const NEXT = {
  notfound: "Check the USB cable and close other MIDI apps. If this firmware never answers, hold OCT− while switching the FM-1 on, then install official V15.",
  stopped: "If it stopped after 0 requests, the running firmware takes no updates: hold OCT− while switching the FM-1 on, install official V15, then try again.",
  lost: "Replug the USB cable, reload this page and install again. If the write had begun, it starts over from update mode.",
  noloader: "The FM-1 stays in update mode, with a dark screen, until an install finishes. Replug USB, reload this page (F5) and install again.",
  unfinished: "The FM-1 stays in update mode, with a dark screen. Replug USB, reload this page (F5) and install again.",
  foreign: "In this update mode the FM-1 takes only official firmware. Install official V15, then the one you want.",
  noreturn: "Switch the FM-1 off and on, then press Connect.",
  mismatch: "The write finished. Press Connect to see what is running.",
};
export const captureInfo = (code) => NEXT[code] || null;

export const HELP = [
  { title: "The screen went dark during an install", text: "That is usually update mode, not damage. The FM-1 stays there until an install finishes.",
    steps: ["Leave the FM-1 switched on and replug the USB cable.", "Reload this page and press Connect. It should say “In update mode”.",
      "Install the same firmware again. If that is refused, install official V15 from the Firmware page."] },
  { title: "Nothing answers over USB", text: "Hold OCT− while switching the FM-1 on to start its update mode, then press Connect. If that fails too, the chip's own download mode is the last resort. Follow a rescue guide instead of experimenting.",
    links: [["Firmware Hub rescue guide", "https://thefirmwarehub.com/tools/rescue/"], ["M-Flasher", "https://github.com/jvitkauskas/m-flasher"], ["MvaveFM1Unbricker", "https://github.com/Quixotic7/MvaveFM1Unbricker"]] },
  { title: "Which flash chip do I have?", text: "FM-1s sold since autumn 2026 can have a newer chip. The FM-1 does not reveal it over MIDI. M-Flasher shows it under Device Info: 0x856014 is the older one, 0xB36014 the newer. Until you know, choose firmware marked “Works on both flash chips”." },
  { title: "Installing V16 over community firmware", text: "Some owners report that this stops half way. Installing official V15 first is the safer route." },
];
