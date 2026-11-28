# Chrome Web Store listing: Build Route Sheet

Copy each block into the matching field in the Chrome Web Store Developer Dashboard.

## Package
Upload `BuildRouteSheet-extension-<version>.zip` (made from the `extension/` folder).

## Store listing tab

**Description**
```
Builds the daily route sheet for a delivery service partner from Amazon Logistics (Cortex).

Pick a date in the Build Route Sheet app and the extension pulls that day's Routes download and Dispatch schedule export from Cortex for you, using your own logged-in Cortex session. The app then builds the C0 / C1 sheet: preferred driver names, route, staging, leave-lot time, packages, duration, and a Klamath Falls flag for routes that need chains or winter gear.

- No downloading or dragging files: pick a date and the sheet builds.
- Every route in the Routes download is listed, with any mismatch against the schedule clearly flagged.
- Copy straight into Google Sheets, download CSV, or print.

Requires a Cortex login. The extension only works with the Build Route Sheet app at https://latlogistics45-commits.github.io/BuildRouteSheet/
```

**Category:** Workflow & Planning (or Tools)
**Language:** English
**Store icon:** `extension/icons/icon128.png`
**Screenshot:** `store/screenshot-1280x800.png`

## Privacy practices tab

**Single purpose**
```
Pull the Cortex Routes download and Dispatch schedule export for a chosen date into the Build Route Sheet app, which builds the daily route sheet.
```

**Permission justification: scripting**
```
Runs the export step inside the Cortex pages the extension opened: clicks the Routes download and Export schedule buttons and collects the files those pages build, instead of saving them to the Downloads folder.
```

**Permission justification: tabs**
```
Opens the Cortex Routes and Dispatch pages for the chosen date in background tabs and closes them afterwards, checks the tab's address to tell whether the user is logged in to Cortex, and brings an already-open app tab to the front when the toolbar icon is clicked.
```

**Permission justification: host permission (logistics.amazon.com)**
```
The route data comes from the user's own Amazon Logistics (Cortex) pages; the extension needs access to them to click the export buttons and read the route list with each route's center location.
```

**Content script on latlogistics45-commits.github.io (if asked)**
```
A small bridge that lets the Build Route Sheet app page ask the extension to pull a date and receive the files. It runs only on the app's own address.
```

**Remote code:** No, I am not using remote code.

**Data usage:** tick **Website content** only (it reads the Cortex export files and route list). Then tick all three certifications:
- I do not sell or transfer user data to third parties, outside of the approved use cases
- I do not use or transfer user data for purposes that are unrelated to my item's single purpose
- I do not use or transfer user data to determine creditworthiness or for lending purposes

**Privacy policy URL**
```
https://latlogistics45-commits.github.io/BuildRouteSheet/privacy.html
```

## Distribution tab
- **Visibility: Unlisted** (only people with the link can install it)
- Regions: United States (or all regions)

## Releasing an update later
1. Bump `"version"` in `extension/manifest.json`.
2. Re-zip the `extension/` folder.
3. Dashboard → the item → Package → Upload new package → Submit for review.
Installed copies update automatically after approval.
