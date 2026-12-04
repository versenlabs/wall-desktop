# The Wall

A website and app blocker for Windows where the only way through is a **stare**: hold
your gaze on the screen, through the webcam, for a set number of seconds. Then the site
or app opens for a timed window and the wall closes again behind you.

The point isn't to make access impossible. It's to put a few calm seconds between the
impulse and the scroll.

## What it does

- **Blocklist**: walls sites system-wide through the Windows hosts file, in every browser.
  Each site can have its own stare length and unlock time.
- **Apps**: holds any Windows program behind a stare.
- **Schedules**: wall a site only at certain hours or days.
- **Filter**: walls searches by keyword, and adult sites. This needs the
  [browser companion extension](https://github.com/versenlabs/wall-extension), which also
  walls tabs that were already open when an unlock ran out.
- **Hard lock**: once armed, nothing can be loosened in the moment. There are two doors out:
  opening the wall for the day takes a 20-minute wait and a stare; changing settings takes a
  written request, a 24-hour wait and a stare.
- **Meditation**: the stare screen as a timed sit, with an optional kasina disc.
- **Phone**: pairs over USB with the Android companion app ([wall-phone](https://github.com/versenlabs/wall-phone)), which holds
  apps and sites on the phone the same way.

## Privacy

- The face tracking runs on your machine with MediaPipe. No video or image ever leaves it.
- No account, no analytics, no server of ours. The app itself makes no network requests.
- The extension's adult-site check asks a public family DNS resolver (AdGuard) whether a
  hostname is adult. Only the hostname is sent, and only when that filter is on.
- The companion extension talks to the app on `127.0.0.1:8737`. Web pages are refused;
  only browser extensions and local programs get an answer.

## Install

1. Download `TheWall-Setup-<version>.exe` from the [Releases page](https://github.com/versenlabs/wall-desktop/releases).
2. Run it. It installs for all users in `C:\Program Files\The Wall`, where only an
   administrator can change the app's files.
3. Start The Wall. It asks for administrator rights (UAC) at each launch, because only
   an administrator can change the hosts file.

Windows SmartScreen may warn about an unsigned installer. Choose "More info", then
"Run anyway", or build it yourself from source.

Requirements: Windows 10 or 11 and a webcam.

## Run from source

Needs Node.js 20 or newer.

```powershell
npm install
npm start
```

`npm start -- --no-admin` opens the panel without elevation, for UI work. Blocking won't
apply in that mode.

Running elevated from a folder your own account can write to is fine for development, but
anything running as you could change the code that then runs as admin. For daily use,
install with the installer.

Build an installer with `npm run dist`. It lands in `release/`.

## Tests

Each file in `tests/` is a standalone script:

```powershell
Get-ChildItem tests\*-test.*js | ForEach-Object { node $_.FullName }
```

`tests/persist-test.js` copies a real `state.json` from the app folder, so it is skipped
on a fresh clone.

## Known limits

- Browsers with "secure DNS" (DNS over HTTPS) turned on skip the hosts file. Turn it off,
  or use the companion extension.
- A page that is already open keeps working until it's reloaded.
- Wildcard subdomains aren't supported yet.

## License

GPL-3.0-or-later. See `LICENSE`. The bundled MediaPipe files are Apache-2.0; see
`THIRD-PARTY.md`.
