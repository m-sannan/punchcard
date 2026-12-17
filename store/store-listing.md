# Punchcard 4.4.1: Chrome Web Store submission

Item: existing item `jphnlomppppoddhkoadilafccjhpcajc` (upload the new package to it, don't create a new item).
Package: `punchcard-4.4.1-store.zip`  ·  Visibility: **Unlisted**

## Store listing

**Name:** Punchcard
**Summary (≤132 chars):** Fill your Zoho Sprints weekly timesheet from templates or a plan, and backfill missed weeks safely.
**Category:** Productivity → Tools · **Language:** English

**Description:**
Punchcard fills your Zoho Sprints timesheet for you. You set up your tickets and a typical week once; Punchcard turns it into a full weekly log and enters it through Zoho's own "Add Weekly Logs" grid in your browser.

What it does
• Weekly Log: see every day of the week, its hours and its tickets, and log the whole week in one go.
• Daily and Week Templates: describe a normal day or week once and reuse it.
• Backfill Queue: lists every past week since a start date you pick that still needs hours. Fill empty weeks from your Week Template, check them, approve, and the queue logs them week by week.
• Safe by design: before saving, Punchcard reads what Zoho already has, so nothing is logged twice and days that are already full are skipped. It runs a dry run before every save and reads the result back afterwards.
• Plan import: import a JSON plan of entries per day if your team generates one.

How it works
Punchcard works in your own signed-in Zoho Sprints tab, the same way you would by hand. It does not use the Zoho API, needs no API keys and has no server. Everything you set up stays in your browser.

Works with Zoho Sprints on zoho.in.

Tips: keep the Zoho window visible while a run is going (Chrome slows down hidden tabs). Logs in Zoho Sprints may auto-approve on save, so review each week before you approve it.

Punchcard is an independent tool and is not made by or affiliated with Zoho Corporation.

## Privacy practices tab

**Single purpose:** Enter the user's working hours into their own Zoho Sprints timesheet.

**Permission justifications**
- `storage`: Saves the user's tickets, templates, weekly entries and settings locally in the browser.
- `tabs`: Opens the user's Zoho Sprints timesheet in a tab, brings it to the front while hours are entered (Chrome pauses hidden tabs), and finds the Punchcard dashboard tab so it isn't opened twice.
- `notifications`: Tells the user when a logging run has finished and how many entries were saved.
- Host permission `https://sprints.zoho.in/*`: Reads the user's own timesheet and sprint board, and fills the "Add Weekly Logs" grid on those pages. No other sites are accessed.

**Remote code:** No. All JavaScript, CSS and fonts are packaged in the extension.

**Data usage (tick):** Website content (it reads the user's own timesheet entries and work items on Zoho Sprints pages to avoid double logging).
Certify: not sold to third parties · not used or transferred for purposes unrelated to the single purpose · not used for creditworthiness or lending.

**Privacy policy URL:** publish `punchcard-privacy-policy.html` (Google Docs → Publish to web, or any public page) and paste the link.

## Graphics
- Icon 128×128: `icons/icon128.png` (in the package)
- Screenshots 1280×800: `store-1-queue.png`, `store-2-week.png`, `store-3-template.png`

## Notes for review (optional field)
"Punchcard automates the user's own manual timesheet entry in Zoho Sprints. It needs a Zoho Sprints account to test. All data stays in chrome.storage.local; the extension makes no network requests of its own."
