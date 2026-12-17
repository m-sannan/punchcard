# Punchcard

Punchcard is a Chrome extension that fills your Zoho Sprints weekly timesheet for you. Set up your tickets and a typical week once, and Punchcard turns that into a full weekly log and enters it through Zoho's own "Add Weekly Logs" grid in your browser.

## What it does

- **Weekly Log:** see every day of the week, its hours and its tickets, and log the whole week in one go.
- **Daily and Week Templates:** describe a normal day or week once and reuse it.
- **Backfill Queue:** lists past weeks since a start date you pick that still need hours. Fill empty weeks from your Week Template, check them, approve, and the queue logs them week by week.
- **Safe by design:** before saving, Punchcard reads what Zoho already has, so nothing is logged twice and days that are already full are skipped. It runs a dry run before every save and reads the result back afterwards.
- **Plan import:** import a JSON plan of entries per day.

Punchcard works in your own signed-in Zoho Sprints tab, the same way you would by hand. It doesn't use the Zoho API, needs no API keys and has no server. Everything you set up stays in your browser. It works with Zoho Sprints on zoho.in.

## Install

- **Chrome Web Store:** [Punchcard on the Chrome Web Store](https://chromewebstore.google.com/detail/punchcard/jphnlomppppoddhkoadilafccjhpcajc)
- **Load unpacked (for development):**
  1. Clone this repo: `git clone https://github.com/m-sannan/punchcard.git`
  2. Open `chrome://extensions` and turn on **Developer mode**.
  3. Click **Load unpacked** and pick the cloned `punchcard` folder (the one with `manifest.json`).
  4. Open the Punchcard dashboard from the toolbar icon.

There's no build step: it's plain JavaScript, HTML and CSS (Manifest V3).

## Layout

| Path | What it is |
|---|---|
| `manifest.json` | Extension manifest |
| `index.html`, `app.js`, `app.css` | Dashboard |
| `src/background.js` | Service worker, runs the logging jobs |
| `src/content.js` | Drives the Zoho Sprints timesheet grid |
| `icons/`, `fonts/` | Icons and the bundled Inter font (SIL OFL, see `fonts/OFL.txt`) |
| `store/` | Store listing copy and screenshots |
| `privacy.html` | Privacy policy |

## Versions

- `v3.9.1`: the build previously published on the Chrome Web Store.
- `v4.4.1`: grid-based logging with dry run and read-back, Backfill Queue, Week Templates, and a one-time "What's new" note for existing users.

## Privacy

See the [privacy policy](https://m-sannan.github.io/punchcard/privacy.html).

Punchcard is an independent tool and is not made by or affiliated with Zoho Corporation.
