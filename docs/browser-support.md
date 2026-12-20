# Browser support

Sinter supports the current and previous major releases of Chrome, Edge, Firefox, and Safari. The interactive preview requires WebGL 2; project editing and browser recovery remain available when preview initialization fails, with an actionable message explaining how to restore it.

## Automated release coverage

- Chromium runs the complete editor, mobile-emulation, geometry-parity, and visual suites.
- Firefox and desktop WebKit each gate a bounded workflow covering editor boot, parameter editing, undo, browser-save interception, STL import, and STL export.
- An iPhone-sized WebKit job covers touch editing, numeric inputs, browser recovery, editable project downloads and reopening, drawer cleanup on rotation, and dialog dismissal. It opens exported Draft STL and 3MF files in Sinter, checks mesh dimensions and imports the STL. Run it with `npx playwright test --project=ios-webkit-smoke`.
- Browser failures upload Playwright diagnostics from CI.

## Real-device cadence

Before a production release that changes touch, viewport, storage, workers, or downloads, run this checklist on a currently supported iPhone or iPad in Safari:

1. Open a browser-backed project and confirm recovery survives a reload.
2. Add and select a node by touch; edit a number with the virtual keyboard.
3. Rotate with the tree drawer and property sheet both open; neither may reappear stale after returning orientation.
4. Import an STL from Files.
5. Export Draft STL and 3MF files and open the downloads from Files.
6. Open and close AI chat, help, Projects, and Settings.

Record the release, device, OS, Safari version, date and findings here. WebKit emulation cannot verify the native keyboard, physical rotation, or Files integration.

| Release | Date | Device | OS | Safari | Result | Findings/issues | Tester |
| --- | --- | --- | --- | --- | --- | --- | --- |
| manual-157 | — | — | — | — | Not run | Physical Safari check outstanding | — |

A pass requires all six checklist steps above. Use `Not run`, `Pass`, or `Fail` in Result; a failure must link the follow-up issue so the record remains auditable.
