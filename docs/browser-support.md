# Browser support

Sinter supports the current and previous major releases of Chrome, Edge, Firefox, and Safari. The interactive preview requires WebGL 2; project editing and browser recovery remain available when preview initialization fails, with an actionable message explaining how to restore it.

## Automated release coverage

- Chromium runs the complete editor, mobile-emulation, geometry-parity, and visual suites.
- Firefox and desktop WebKit each gate a bounded workflow covering editor boot, parameter editing, undo, browser-save interception, STL import, and STL export.
- The **iPhone WebKit Smoke** check runs five workflows on each of Playwright’s iPhone 13 and iPad Mini profiles. It covers touch edits and browser recovery, editable project downloads and reopening, layout changes, native menu labels and dialog dismissal. It also reopens Draft STL and 3MF downloads in Sinter, checks the mesh dimensions and imports the STL. Run both profiles with `npx playwright test --project=ios-webkit-smoke`.
- The phone keeps its drawers in landscape. The iPad Mini switches from drawers at 768 × 1024 to desktop sidebars at 1024 × 768. The suite checks both transitions and returns each profile to its original portrait viewport.
- Browser failures upload Playwright diagnostics from CI.

## Real-device cadence

Before a production release that changes touch, viewport, storage, workers, or downloads, run this checklist on a currently supported iPhone or iPad in Safari:

1. Open a named browser draft from Projects. Reload Safari and confirm the name and model return.
2. Add a box and select it by touch. Use the virtual keyboard to change Width from 50 to 42 mm. Close and reopen Properties and confirm the value persisted.
3. Rotate to landscape and back with the node tree open. Repeat with Properties open. Check that controls remain reachable and that a drawer replaced by desktop sidebars stays closed on return.
4. Import a known STL from Files. Check its dimensions and confirm the imported mesh appears in the tree.
5. Export Draft STL and 3MF files. Locate both downloads in Files and reopen them through Import mesh to check the bounds and units.
6. Open and close AI chat, Help, Projects and Settings by touch. Scroll to the last Help entry and make sure the close control remains accessible.

Record the release from Settings, device, OS, Safari version, date and findings here. Include the build commit and any failed step numbers in the findings. WebKit emulation cannot verify the native keyboard, physical rotation or Files integration.

| Release | Date | Device | OS | Safari | Result | Findings/issues | Tester |
| --- | --- | --- | --- | --- | --- | --- | --- |
| manual-157 | — | — | — | — | Not run | Physical Safari check outstanding | — |

A pass requires all six checklist steps above. Use `Not run`, `Pass`, or `Fail` in Result; a failure must link the follow-up issue so the record remains auditable.
