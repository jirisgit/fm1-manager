# FM-1 suite

A local app for the M-VAVE FM-1: browse and preview firmware, install it, back up presets, and manage DX7 patches.

## Start

You need Node.js 20 or later, and Chrome or Edge (they have Web MIDI).

On Windows, double-click `Start FM-1 Suite.bat`. Keep its window open while you use the app. Or, from a terminal:

```powershell
node server.mjs --open
```

The app opens at http://localhost:4316. It is only reachable from this computer. Set `PORT` or `FM1_LIBRARY` to
change the port or the library folder.

## What it does

- **Firmware**: the Firmware Hub's list, with search and filters. Preview runs the real firmware in
  [fm1-emu](https://github.com/joakimeriksson/fm1-emu). Files come from each maker's own release and are accepted only
  if their SHA-256 matches the list.
- **Presets**: import `.syx` files, listen without the synth, find duplicates, tag, and build and send 32-sound banks.
- **Backups**: see the table below.
- **Simulator** (Help page): rehearse installs and backups on a pretend FM-1.

## What can be backed up

| Running firmware | Over USB-MIDI |
| --- | --- |
| M-VAVE V16 | Banks A to D through GLOBE > Export; or all 128 presets read one by one |
| M-VAVE V14, V15 | All 128 presets read one by one; or the current sound |
| Felucca | Projects, sounds, samples and settings, in Felucca's own format |
| m-bootloader's MIDI MODE | The whole 1 MB flash |
| Other firmware | Through that firmware's own editor |

The FM-1 does not send its firmware over MIDI. An exact copy of the flash needs
[M-Flasher](https://github.com/jvitkauskas/m-flasher); its `.bin` can be imported.

## Before anything is written

The file's SHA-256, its identity and its device model are checked again on the bytes about to be sent. Firmware known
not to support your flash chip is refused. The official V15 has to be in the library as a way back.

Installing firmware is still at your own risk: the FM-1 has a single firmware bank.

## Files

`library/` holds everything as plain files: `firmware/`, `presets/`, `backups/`, and `.trash/` for what you delete.

## Credits and licence

GPL-3.0-only, because it includes GPL code; see [public/js/vendor](public/js/vendor/README.md). The firmware list is by
[The Firmware Hub](https://thefirmwarehub.com) (CC BY 4.0). It asks for at most one read a day, so the list is cached
for 24 hours. The voice read comes from Christian Zietz's
[fm1-read-voice](https://github.com/czietz/fm1-read-voice), the protocol from
[FM-1-RE](https://github.com/AL-255/FM-1-RE).
