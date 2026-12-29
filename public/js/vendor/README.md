# Vendored code

All GPL-3.0-only. The protocol code is unmodified, because it writes the synth's only firmware bank.

| File | From | Version |
| --- | --- | --- |
| `fm1update.js` | Inline installer script of [The Firmware Hub](https://thefirmwarehub.com/), based on Felucca by Leo Kuroshita. A header and an export line were added. | Page as of 2026-12-29 |
| `fm1pkg.js`, `fm1backup.js` | [hugelton/Felucca-WebApp](https://github.com/hugelton/Felucca-WebApp) | Commit `9508e33d9659bd19926d94acac7e86064fa2692e` |

The Hub's updater is used rather than Felucca's because it closes the MIDI ports before the FM-1 restarts. On
Windows, Chromium can otherwise keep the old port open and never see the synth in update mode.
