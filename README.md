# Build Route Sheet

Builds the daily C0 / C1 route sheet (driver, route, staging, leave lot, packages, duration,
Klamath Falls flag) from two Cortex exports: the Routes download and the Dispatch schedule export.

**App:** https://latlogistics45-commits.github.io/BuildRouteSheet/

## How it fits together

| Part | Where | Updates |
|---|---|---|
| The app (sheet building, name matching, rules, layout) | repo root: `index.html`, `app.js`, `app.css`, `vendor/` | Live for everyone about a minute after a push to `main` (GitHub Pages). Just refresh. |
| The Chrome extension (opens Cortex, clicks the two exports, hands the files to the app) | `extension/` | Only when Cortex changes. Published to the Chrome Web Store, which updates installs automatically. |

Without the extension the app still works: open **Load files by hand** and drop in the two files.

## Install the extension (until it's on the Chrome Web Store)

1. Download this repo (Code → Download ZIP) and unzip it somewhere permanent.
2. Go to `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**, and pick the
   `extension` folder.
3. Log in to Cortex in the same Chrome, then click the extension's toolbar icon.

## Standard rules

Set in `DEFAULTS` at the top of `app.js` (change them there to change them for everyone):
leave-lot offsets (C0 10 min, C1 5 min), `MRA=C1`, Klamath Falls radius 30 miles, and the DRIVERS
sheet. The Settings panel can override them on one computer only; those overrides are highlighted
and can be reset.
