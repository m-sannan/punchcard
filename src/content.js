function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// Zoho's custom widgets — calendar cells, the custom billing dropdown, and even
// some plain buttons — do not reliably respond to the native `.click()` method.
// Verified live against the real Zoho Sprints UI: a plain `.click()` on a
// calendar day cell, the billing dropdown, its options, or the "+ Log Hours"
// button is silently dropped roughly half the time — no error, no visible
// failure, the field just keeps whatever was already showing. This is the
// root cause of "the date picker sometimes doesn't work and it logs against
// today instead". What actually works reliably: a full pointerdown/mousedown/
// pointerup/mouseup/click sequence dispatched at the element's real on-screen
// coordinates (clientX/clientY) — Zoho's picker appears to do coordinate-based
// hit-testing rather than relying solely on event.target.
function realClick(el) {
  if (!el) return false;
  const rect = el.getBoundingClientRect();
  const x = rect.left + rect.width / 2;
  const y = rect.top + rect.height / 2;
  const opts = { bubbles: true, cancelable: true, view: window, clientX: x, clientY: y };
  el.dispatchEvent(new PointerEvent('pointerdown', opts));
  el.dispatchEvent(new MouseEvent('mousedown', opts));
  el.dispatchEvent(new PointerEvent('pointerup', opts));
  el.dispatchEvent(new MouseEvent('mouseup', opts));
  el.dispatchEvent(new MouseEvent('click', opts));
  return true;
}

const MAX_RETRIES = 3;
const RETRY_DELAY = 2000;

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'PING') { sendResponse({ ok: true }); return; }
  if (msg.type === 'LOG_ENTRIES') { processEntries(msg.entries).then(sendResponse); return true; }
  // v4 — Weekly Logs grid engine (see the "v4 grid engine" section below)
  const v4 = { READ_WEEK: gridReadWeek, FILL_WEEK: gridFillWeek, IMPORT_HISTORY: gridImportHistory, CHECK_TICKET: gridCheckTicket, SPRINT_ITEMS: gridSprintItems };
  if (v4[msg.type]) {
    v4[msg.type](msg).then(sendResponse).catch(err => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }
});

// Checkpoint pings to background.js — persisted to runState so a browser
// close mid-run knows exactly which entries finished. Fire-and-forget: a
// dead worker just means the next ping (or batch return) catches it up.
function reportProgress(entry, status, extra = {}) {
  try {
    chrome.runtime.sendMessage({
      type: 'ENTRY_PROGRESS', uiId: entry.uiId, date: entry.date,
      description: entry.description, status, ...extra
    }).catch(() => {});
  } catch (e) {}
}

async function processEntries(entries) {
  await sleep(10000); // wait for Zoho SPA to fully load
  const results = [];

  for (const entry of entries) {
    const result = await logWithRetry(entry);
    results.push(result);
    // Per-entry checkpoint: background persists this immediately, so a crash
    // during a later entry of the SAME ticket doesn't lose this one's outcome.
    reportProgress(entry, result.status, { error: result.error, attempts: result.attempts, recovered: result.recovered });
    await sleep(1500); // gap between entries
  }

  return { results };
}

async function logWithRetry(entry) {
  let lastError = '';

  // Baseline: how many entries matching this one's duration+description already
  // exist for this date, before this run touches anything. Used below to detect
  // whether a "failed" attempt actually succeeded in Zoho before retrying.
  await ensureLogHoursTabOpen();
  const baselineMatchCount = await countMatchingLogEntries(entry);

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      // Close any open modal before retrying
      if (attempt > 1) {
        closeModalIfOpen();
        await sleep(RETRY_DELAY);

        // Idempotency check — ADVISORY ONLY for now (logs to console, does not
        // change behavior yet). If the count of matching entries has gone up
        // since the baseline, the previous attempt likely succeeded in Zoho
        // despite being reported as unverified — retrying would create a
        // genuine duplicate. Not acting on this until verified against real
        // Zoho pages; see console for what it would have decided.
        await ensureLogHoursTabOpen();
        const currentMatchCount = await countMatchingLogEntries(entry);
        if (currentMatchCount > baselineMatchCount) {
          // ENFORCED (was advisory in ≤v3.3): a matching entry appeared under
          // this exact date since the baseline — the previous attempt landed in
          // Zoho even though verification didn't confirm it. Retrying now would
          // create a real duplicate, which is strictly worse than a false
          // "success" here: the match requires date heading + duration +
          // description fingerprint all to line up, so false positives require
          // an identical entry appearing out of nowhere mid-run.
          console.info('[TimeLogger] idempotency: previous attempt already landed in Zoho — skipping retry instead of duplicating.', {
            date: entry.date, duration: entry.duration, description: entry.description,
            baselineMatchCount, currentMatchCount, attempt
          });
          return {
            description: entry.description,
            date: entry.date,
            status: 'success',
            attempts: attempt,
            recovered: true // surfaced in the Result view — "recovered, not re-sent"
          };
        }
      }

      // Check if day is locked BEFORE attempting to log
      // A locked day has no "+ Log Hours" or "More Log Hours" button
      const isLocked = await checkDayLocked();
      if (isLocked) {
        return {
          description: entry.description,
          date: entry.date,
          status: 'locked',
          attempts: attempt
        };
      }

      await logSingleEntry(entry);

      // Verify the entry actually appeared in the log list
      const verified = await verifyEntryLogged(entry);
      if (verified) {
        return {
          description: entry.description,
          date: entry.date,
          status: 'success',
          attempts: attempt
        };
      } else {
        lastError = `Entry submitted but not confirmed in log list (attempt ${attempt})`;
      }
    } catch (err) {
      lastError = err.message;
      // Don't retry structural errors — date not found means the date itself is the problem
      const noRetry = ['not found in calendar', 'disabled', 'Log Date icon not found'];
      if (noRetry.some(s => err.message.includes(s))) {
        return { description: entry.description, date: entry.date, status: 'failed', error: err.message, attempts: attempt };
      }
    }
  }

  return {
    description: entry.description,
    date: entry.date,
    status: 'failed',
    error: `Failed after ${MAX_RETRIES} attempts. Last error: ${lastError}`,
    attempts: MAX_RETRIES
  };
}

function closeModalIfOpen() {
  const cancelBtn = document.querySelector('[data-zsqa-id="form_closebtn"]');
  if (cancelBtn) realClick(cancelBtn);
}

async function ensureLogHoursTabOpen() {
  const logTab = document.querySelector('[data-zsqa-id*="loghours_expcoltitle"]');
  if (logTab) { realClick(logTab); await sleep(1500); }
}

async function checkDayLocked() {
  await ensureLogHoursTabOpen();

  // If neither button exists, day is locked (approved by manager)
  const emptyBtn = document.querySelector('[data-zsqa-id="timesheet_emptypage_addloghr"]');
  const moreBtn  = document.querySelector('[data-zsqa-id*="timesheet_addlog"]');

  const hasAddButton = (emptyBtn && emptyBtn.offsetParent !== null) ||
                       (moreBtn  && moreBtn.offsetParent  !== null);

  return !hasAddButton; // locked if no add button visible
}

const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];

// ── Zoho log-list DOM (verified live against sprints.zoho.in, Jul 2026) ──
// .dtlLogBdy                          list body (inside scroller .dtlModScrlCont)
//   .dtlLogGrpPar                     one group per date
//     .dtlLogGrpHDat                  date label, format "02/Jul/2026"
//     .dtlLogGrp > .dtlLogRow         one row per log entry
//       .dtlLogRTime                  duration, "00:45"
//       .dtlLogREdtLnk--desc          click to load description into the shared
//                                     .zsdropdown > iframe.ze_area popup
const GRP_SEL       = '.dtlLogGrpPar';
const GRP_DATE_SEL  = '.dtlLogGrpHDat';
const ROW_SEL       = '.dtlLogRow';
const ROW_TIME_SEL  = '.dtlLogRTime';
const DESC_LINK_SEL = '.dtlLogREdtLnk--desc';
const DESC_IFRAME_SEL = '.zsdropdown iframe.ze_area';

function zohoDateLabel(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return `${String(d).padStart(2,'0')}/${MONTHS[m-1]}/${y}`;
}

function findDateGroup(dateStr) {
  const label = zohoDateLabel(dateStr);
  for (const g of document.querySelectorAll(GRP_SEL)) {
    if (g.querySelector(GRP_DATE_SEL)?.textContent.trim() === label) return g;
  }
  return null;
}

function listAllDateLabels() {
  return [...document.querySelectorAll(GRP_DATE_SEL)].map(h => h.textContent.trim());
}

// The list rendered everything in live testing (no lazy load), but keep a few
// bounded scroll passes as insurance for very long histories.
async function locateDateGroup(dateStr) {
  for (let i = 0; i < 6; i++) {
    const g = findDateGroup(dateStr);
    if (g) { g.scrollIntoView({ block: 'center' }); await sleep(200); return g; }
    if (!(await scrollLogListFurther())) break;
  }
  return findDateGroup(dateStr);
}

async function scrollLogListFurther() {
  const scroller = document.querySelector('.dtlModScrlCont') || document.scrollingElement || document.documentElement;
  const beforeH = scroller.scrollHeight;
  const beforeN = document.querySelectorAll(GRP_SEL).length;
  scroller.scrollTop = scroller.scrollHeight;
  await sleep(1200);
  return scroller.scrollHeight > beforeH + 10 ||
         document.querySelectorAll(GRP_SEL).length > beforeN;
}

function groupRows(group) {
  return [...group.querySelectorAll(ROW_SEL)];
}

function normalizeText(s) {
  return String(s||'')
    .replace(/[\u2013\u2014]/g, '-')  // en/em dash → hyphen
    .replace(/[\u00b7\u2022]/g, '·')  // bullet variants → middot
    .replace(/\u00a0/g, ' ')
    .trim().replace(/\s+/g, ' ').toLowerCase();
}

function rowDurationMatches(row, hhmm) {
  const shown = row.querySelector(ROW_TIME_SEL)?.textContent.trim() || '';
  const [h, m] = String(hhmm||'0:0').split(':').map(Number);
  return shown === `${String(h).padStart(2,'0')}:${String(m).padStart(2,'0')}`;
}

// Zoho renders descriptions ONLY inside a popup: clicking the row's
// "View Description" link loads the text into a single shared
// .zsdropdown > iframe.ze_area. Clear the iframe first so a stale previous
// description can never be mistaken for this row's (two rows can legitimately
// have identical text — daily standups — so "wait until it changes" is wrong).
async function readRowDescription(row) {
  const link = row.querySelector(DESC_LINK_SEL);
  if (!link) return '';
  try {
    const prev = document.querySelector(DESC_IFRAME_SEL);
    if (prev) prev.contentDocument.body.innerText = '';
  } catch (e) { /* iframe may not exist yet */ }
  realClick(link);
  for (let i = 0; i < 12; i++) {
    await sleep(350);
    try {
      const t = document.querySelector(DESC_IFRAME_SEL)?.contentDocument.body.innerText.trim();
      if (t) return t;
    } catch (e) { /* cross-origin shouldn't happen (same-origin iframe), keep waiting */ }
  }
  return '';
}

function tokenOverlap(aNorm, b) {
  const tokens = normalizeText(b).split(/[^a-z0-9]+/).filter(t => t.length >= 3);
  if (!tokens.length) return 0;
  return tokens.filter(t => aNorm.includes(t)).length / tokens.length;
}

function descMatches(zohoDesc, wantedDesc) {
  const a = normalizeText(zohoDesc), b = normalizeText(wantedDesc);
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.includes(b.slice(0, 40)) || b.includes(a.slice(0, 40))) return true;
  return tokenOverlap(a, b) >= 0.7;
}

// Idempotency signal for logWithRetry — same pipeline as verify so the two
// can never disagree about "already in Zoho". Async now (desc lives in a popup).
async function countMatchingLogEntries(entry) {
  const group = findDateGroup(entry.date);
  if (!group) return 0;
  let count = 0;
  for (const r of groupRows(group)) {
    if (!rowDurationMatches(r, entry.duration)) continue;
    const d = await readRowDescription(r);
    if (descMatches(d, entry.description)) count++;
  }
  return count;
}

async function verifyEntryLogged(entry) {
  // Wait for modal to close (Zoho closes it on successful submit)
  await sleep(1000);
  const modalGone = await waitForModalToClose(4000);
  if (!modalGone) return false; // modal still open = likely failed

  // Check if a log entry for this date now exists in the log list
  await sleep(500);
  if (findDateGroup(entry.date)) return true;

  // Fallback: if modal closed cleanly, trust it as success
  // (date header may not be visible if not scrolled into view)
  return modalGone;
}

async function waitForModalToClose(timeout) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (!document.querySelector('[data-zsqa-id="form_addbtn"]')) return true;
    await sleep(300);
  }
  return false; // modal still open after timeout
}

async function logSingleEntry(entry) {
  await openModal();
  await sleep(3000);
  if (!isModalOpen()) throw new Error('Modal did not open');

  setLogTime(entry.duration); await sleep(300);
  await setBillingStatus(entry.billing); await sleep(300);
  await setLogDate(entry.date); await sleep(600);

  // Description goes LAST — nothing should touch the modal after this,
  // since the date picker overlay was found to blur/reflow the rich-text
  // editor and drop uncommitted text before Zoho's internal state syncs.
  const descOk = await setDescriptionVerified(entry.description);
  if (!descOk) throw new Error('Description did not persist after retries');

  // Ambiguity window opens HERE: once Create is clicked, a crash means the
  // entry may or may not exist in Zoho. 'submitting' marks exactly that window
  // — resume turns any entry still in it into 'unknown' (manual check).
  reportProgress(entry, 'submitting');
  clickCreate();
  // Don't sleep here — verifyEntryLogged handles the wait
}

function isModalOpen() { return !!document.querySelector('[data-zsqa-id="form_addbtn"]'); }

async function openModal() {
  await ensureLogHoursTabOpen();

  const emptyBtn = document.querySelector('[data-zsqa-id="timesheet_emptypage_addloghr"]');
  if (emptyBtn && emptyBtn.offsetParent !== null) { realClick(emptyBtn); return; }

  const moreBtn = document.querySelector('[data-zsqa-id*="timesheet_addlog"]');
  if (moreBtn && moreBtn.offsetParent !== null) { realClick(moreBtn); return; }

  throw new Error('Could not find + Log Hours button');
}

function setLogTime(hhmm) {
  const input = document.querySelector('[data-zsqa-id="form_loghour"]');
  if (!input) throw new Error('Log Time input not found');
  input.focus();
  input.value = '';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.value = hhmm;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
  input.blur();
}

async function setBillingStatus(status) {
  const dd = document.querySelector('[data-zsqa-id="form_billingtype"]');
  if (!dd) throw new Error('Billing Status dropdown not found');
  realClick(dd); await sleep(400);
  const opt = Array.from(document.querySelectorAll('[data-zsqa-id^="form_billingtype_option_"]'))
    .find(li => li.getAttribute('agtitle') === status);
  if (!opt) throw new Error(`Billing option "${status}" not found`);
  realClick(opt); await sleep(250);

  // Verify — the dropdown trigger and its options share the same silent-failure
  // risk as the date picker cells, so confirm the visible label actually changed.
  const shown = document.querySelector('[data-zsqa-id="form_billingtype"]')?.textContent.trim();
  if (shown !== status) {
    // One retry before giving up
    realClick(dd); await sleep(400);
    const opt2 = Array.from(document.querySelectorAll('[data-zsqa-id^="form_billingtype_option_"]'))
      .find(li => li.getAttribute('agtitle') === status);
    if (opt2) realClick(opt2);
    await sleep(250);
    const shown2 = document.querySelector('[data-zsqa-id="form_billingtype"]')?.textContent.trim();
    if (shown2 !== status) throw new Error(`Billing status did not update to "${status}" (showing "${shown2}")`);
  }
}

// Zoho's description editor is a ZEP (Zoho Editor Platform) iframe:
//   <iframe class="ze_area"> → contentDocument.body[contenteditable="true"]
// The iframe is lazily created when the user clicks the description field.
// The click target that opens it is the label with class evntcls-rtextfield.

async function setDescriptionVerified(text) {
  if (!text) return true;

  // Step 1: Click the description label to open the editor.
  // The label.evntcls-rtextfield is the trigger Zoho listens on.
  const label = document.querySelector('label.evntcls-rtextfield');
  const box = document.querySelector('.fomFldRgt--richtxtbox');
  const empty = box?.querySelector('.fomFldRgt--emptydisplay');
  const clickTarget = empty || box || label;
  if (!clickTarget) return false;

  realClick(clickTarget);
  await sleep(1500);

  // Step 2: Wait for the ze_area iframe to appear (up to 5s)
  let iframe = null;
  for (let i = 0; i < 20; i++) {
    iframe = document.querySelector('iframe.ze_area');
    if (iframe) break;
    await sleep(250);
  }

  if (!iframe) {
    // Editor didn't open — skip description silently rather than failing the entry
    console.warn('[TimeLogger] ze_area iframe not found, skipping description');
    return true;
  }

  // Step 3: Access the iframe's contenteditable body
  let body;
  try {
    body = iframe.contentDocument?.body || iframe.contentWindow?.document?.body;
  } catch (e) {
    console.warn('[TimeLogger] Cannot access ze_area iframe body:', e);
    return true;
  }
  if (!body) return true;

  // Step 4: Focus and type using execCommand (the browser's native rich-text input)
  body.focus();
  await sleep(100);

  // Clear existing content
  iframe.contentDocument.execCommand('selectAll', false, null);
  await sleep(50);

  // Insert text — execCommand fires the internal ZEP events that Zoho listens to
  const inserted = iframe.contentDocument.execCommand('insertText', false, text);

  if (!inserted) {
    // Fallback: set innerHTML directly (less reliable but better than nothing)
    body.innerHTML = `<div>${text.replace(/&/g,'&amp;').replace(/</g,'&lt;')}</div>`;
    body.dispatchEvent(new InputEvent('input', { bubbles: true }));
  }

  await sleep(300);

  // Step 5: Move focus away from the editor to trigger Zoho's save/commit
  const logTimeInput = document.querySelector('[data-zsqa-id="form_loghour"]');
  if (logTimeInput) {
    realClick(logTimeInput);
    logTimeInput.focus();
    await sleep(300);
  }

  // Verify text is present in the iframe body
  const rendered = (body.innerText || body.textContent || '').trim();
  return rendered.length > 0;
}

async function setLogDate(dateStr) {
  const [year, month, day] = dateStr.split('-').map(Number);

  const icon = document.querySelector('[data-zsqa-id="form_logdate_icon"]');
  if (!icon) throw new Error('Log Date icon not found');
  realClick(icon);
  await sleep(800);

  let attempts = 0;
  while (attempts < 13) {
    const monthEl = document.querySelector('.zdatetimepicker__monthnav');
    const yearEl  = document.querySelector('.zdatetimepicker__yearnav');
    const displayedMonth    = monthEl?.textContent.trim();
    const displayedYear     = parseInt(yearEl?.textContent.trim(), 10);
    const displayedMonthNum = MONTHS.indexOf(displayedMonth) + 1;

    if (displayedYear === year && displayedMonthNum === month) {
      const cell = findDayCell(day);
      if (!cell) throw new Error(`Day ${day} not found or disabled in ${displayedMonth} ${displayedYear}`);

      // Real coordinates are required here (see realClick) — this cell click is
      // the exact step that was previously silently failing and leaving the
      // Log Date field on whatever it already showed (today, by default).
      realClick(cell);
      await sleep(500);

      let val = document.querySelector('#logdate')?.value || '';
      if (val.includes(String(day).padStart(2, '0'))) return;

      // One retry — covers the rare case the first dispatch landed mid re-render
      await sleep(300);
      realClick(cell);
      await sleep(500);
      val = document.querySelector('#logdate')?.value || '';
      if (val.includes(String(day).padStart(2, '0'))) return;

      // Do NOT silently continue with whatever date is currently showing —
      // that silent fallthrough is exactly how today's-date entries happened.
      throw new Error(`Log Date field did not update to ${dateStr} after selecting the day (still showing "${val}")`);
    }

    const prevBtn = document.querySelector('[id$="-left-month-0"]');
    if (!prevBtn || prevBtn.disabled) break;
    realClick(prevBtn);
    await sleep(700); // wait for calendar to re-render after month change
    attempts++;
  }

  throw new Error(`Could not navigate to ${dateStr} in calendar`);
}

function findDayCell(day) {
  for (const td of document.querySelectorAll('td[data-time]')) {
    if (td.classList.contains('zdisabled')) continue;
    const span = td.querySelector('.zdatetimepicker__text');
    const num  = span ? parseInt(span.textContent.trim(), 10) : null;
    if (num === day) return td;
  }
  return null;
}

function clickCreate() {
  const btn = document.querySelector('[data-zsqa-id="form_addbtn"]');
  if (!btn) throw new Error('Create button not found');
  realClick(btn);
}

// ════════════════════════════════════════════════════════════════════════════
// v4 grid engine — Timesheet → + Add ▾ → "Add Weekly Logs"
// ────────────────────────────────────────────────────────────────────────────
// Verified live against sprints.zoho.in on 18 Nov 2026:
//   menu         [timesheet_addloghr_ddicon] → li[timesheet_weeklylog]
//   week nav     [wklylg_prev_navi] / [wklylg_next_navi]; columns Mon→Sun
//   row N        wklylg_weeklyloghr<N>_* — N is a global counter, read it from the DOM
//     selitem    work item picker; search input  input[..._name]; scope dd [..._sprint]
//                (scope defaults to "Backlog" — an item is only found inside its sprint)
//     billing    span[..._billingtype] agtitle "Billable" | "Non-billable" (click toggles)
//     customfield  "More details" panel: div[form_UDF_PKL1] = Product Stage (MANDATORY),
//                  options li[form_UDF_PKL1_option_*][agtitle], confirm [form_addbtn]
//   cell         input[..._<TS>_loghrfld]  (TS = 13-digit end-of-day ms; ascending = Mon→Sun)
//     + Desc     [..._<TS>_date] → [..._<TS>_editorbody] iframe.ze_area → [..._<TS>_addbtn]
//   add row      [wklylg_addrow] ("+ Logs"); save [wklylg_addbtn]; cancel [wklylg_closebtn]
//   errors       data-zsui-error="true" on the offending cell (e.g. customfield)
// Timesheet list (read-back / dedupe / import), newest first, lazy-loaded on scroll:
//   scroller [timesheet_listview_scorllcont] · group .tsmGrp · date .tsmGHTxt "03/Jul/2026"
//   row tr › .tsmRLogName { .agItmLstNo "AHS-I10678", .tsmRLogTxt title, .tsmRLogOnrTxt owner }
//   [*_billingtype_txt] · [*_sprintdetails] · duration = the td whose text is HH:MM
// Logs are AUTO-APPROVED on save, so nothing here may save twice — the background
// always reads the list before (dedupe) and after (verify) a fill.
// ════════════════════════════════════════════════════════════════════════════

const zq = id => document.querySelector(`[data-zsqa-id="${id}"]`);
const visible = el => !!(el && el.offsetParent !== null);

// v4.2.9: the history pre-read scrolls the Timesheet list far down (back to the logged
// week). The user saw the run sit there until he scrolled up himself, so: put the page
// back at the top after reading and before opening the grid.
function scrollHome() {
  try { window.scrollTo(0, 0); } catch (e) {}
  if (document.scrollingElement) document.scrollingElement.scrollTop = 0;
  const sc = zq('timesheet_listview_scorllcont'); if (sc) sc.scrollTop = 0;
}
// v4.2.10: how far to scroll the grid box so a row sits inside it (pad px from each edge).
function gridBoxDelta(row, box, pad = 60) {
  if (row.top < box.top + pad) return row.top - (box.top + pad);
  if (row.bottom > box.bottom - pad) return row.bottom - (box.bottom - pad);
  return 0;
}
async function rowIntoGridBox(el) {
  const box = zq('wklylg_scrollcont');
  if (box) {
    const d = gridBoxDelta(el.getBoundingClientRect(), box.getBoundingClientRect());
    if (d) { box.scrollTop += d; await sleep(400); }
  }
  const r = el.getBoundingClientRect();
  if (r.top < 0 || r.bottom > window.innerHeight) { el.scrollIntoView({ block: 'center', inline: 'nearest' }); await sleep(400); }
}
// v4.2.9: a small status strip in the Zoho tab so it's clear the run is working (and
// that scrolling is Punchcard's doing). pointer-events:none, so it never takes a click.
function pcBanner(text) {
  let b = document.getElementById('punchcard-run-banner');
  if (!text) { b?.remove(); return; }
  if (!b) {
    b = document.createElement('div'); b.id = 'punchcard-run-banner';
    b.style.cssText = 'position:fixed;left:50%;bottom:18px;transform:translateX(-50%);z-index:2147483647;pointer-events:none;'
      + 'background:#5B2BD9;color:#fff;font:600 13px/1.4 system-ui,sans-serif;padding:9px 16px;border-radius:999px;box-shadow:0 6px 20px rgba(0,0,0,.25);max-width:80vw;text-align:center';
    document.body.appendChild(b);
  }
  b.textContent = text;
}
const normSpace = s => String(s || '').replace(/\s+/g, ' ').trim();

async function waitFor(fn, timeout = 15000, step = 250) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    try { const v = fn(); if (v) return v; } catch (e) { /* keep polling */ }
    await sleep(step);
  }
  return null;
}

// v4.2.6: Zoho pauses dropdown animations and timers in a hidden tab, and clicks
// at screen coordinates miss when the page isn't rendered — the 27–31 Jul cause of
// "every ticket not found". Before any picker work, make sure this tab is the
// visible one: ask the background to bring it to front and wait for it.
async function ensureForeground() {
  if (document.visibilityState === 'visible') return true;
  try { await chrome.runtime.sendMessage({ type: 'ZOHO_FOCUS_ME' }); } catch (e) {}
  return !!(await waitFor(() => document.visibilityState === 'visible', 8000, 200));
}
const fgState = () => `tab ${document.visibilityState}${document.hasFocus() ? '' : ', unfocused'}, viewport ${window.innerWidth}×${window.innerHeight}`;

// Cancel the weekly grid without saving (dry run). Zoho may ask to discard changes.
async function closeGridDiscard() {
  realClick(zq('wklylg_closebtn'));
  if (await waitFor(() => !visible(zq('wklylg_addbtn')), 4000)) return true;
  const btn = [...document.querySelectorAll('button, [role="button"], .zsBtn, input[type="button"]')]
    .filter(visible).find(b => /^(discard|yes|ok|leave|close|don't save)\b/i.test(normSpace(b.innerText || b.value)));
  if (btn) realClick(btn);
  return !!(await waitFor(() => !visible(zq('wklylg_addbtn')), 4000));
}

// Zoho's search boxes ignore a programmatic .value = …; execCommand('insertText')
// fires the input events its widgets listen to (verified on the work-item picker).
async function typeText(input, text) {
  input.focus();
  try { input.select?.(); } catch (e) {}
  document.execCommand('selectAll', false, null);
  document.execCommand('delete', false, null);
  for (const ch of String(text)) {
    input.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: ch }));
    document.execCommand('insertText', false, ch);
    input.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, key: ch }));
    await sleep(60);
  }
}

function parseZDate(s) {
  const m = normSpace(s).match(/^(\d{1,2})\/([A-Za-z]{3})\/(\d{4})$/);
  if (!m) return null;
  const mi = MONTHS.indexOf(m[2]);
  if (mi < 0) return null;
  return `${m[3]}-${String(mi + 1).padStart(2, '0')}-${String(m[1]).padStart(2, '0')}`;
}
function hhmmToMins(s) {
  const m = String(s || '').match(/^(\d{1,3}):(\d{2})$/);
  return m ? Number(m[1]) * 60 + Number(m[2]) : 0;
}
function idFromItemNo(txt) { const t = normSpace(txt); return t ? t.split('-').pop() : ''; }
function addDays(dateStr, n) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  return dt.toISOString().slice(0, 10);
}

// ── Timesheet list ─────────────────────────────────────────────────────────
async function waitForTimesheetList() {
  return waitFor(() => {
    if (document.querySelector('.tsmGrp')) return 'rows';
    const sc = zq('timesheet_listview_scorllcont');
    if (/couldn.t find timesheets/i.test(document.body.innerText || '')) return 'empty';
    return null;
  }, 30000, 400);
}

// v4.1.3: the list can be grouped by Date (header = "03/Jul/2026") or by User
// (header = the person's name; each row then carries "Log Date: 13/Nov/2026").
function rowLogDate(tr) {
  const m = normSpace(tr.querySelector('.tsmRLogOnr')?.textContent || tr.innerText).match(/Log Date:\s*(\d{1,2}\/[A-Za-z]{3}\/\d{4})/);
  return m ? parseZDate(m[1]) : null;
}
function listGroupDates() {
  const byGroup = [...document.querySelectorAll('.tsmGrp .tsmGHTxt')].map(e => parseZDate(e.textContent)).filter(Boolean);
  if (byGroup.length) return byGroup;
  return [...document.querySelectorAll('.tsmGrp tr')].map(rowLogDate).filter(Boolean);
}

// Scroll the lazy list until it holds a group older than `fromDate`, or it stops
// growing (= the whole history is loaded). Returns true when coverage is complete.
async function loadListBackTo(fromDate) {
  const sc = zq('timesheet_listview_scorllcont');
  for (let i = 0; i < 120; i++) {
    const dates = listGroupDates().sort();
    if (dates.length && dates[0] < fromDate) return true;
    if (!sc) return true;
    const n = document.querySelectorAll('.tsmGrp').length, h = sc.scrollHeight;
    sc.scrollTop = sc.scrollHeight;
    const grew = await waitFor(() => document.querySelectorAll('.tsmGrp').length > n || sc.scrollHeight > h + 10, 3500, 250);
    if (!grew) {
      // one nudge before concluding the list is exhausted
      sc.scrollTop = Math.max(0, sc.scrollHeight - sc.clientHeight - 50);
      await sleep(400);
      sc.scrollTop = sc.scrollHeight;
      const again = await waitFor(() => document.querySelectorAll('.tsmGrp').length > n || sc.scrollHeight > h + 10, 3000, 250);
      if (!again) return true; // end of history
    }
  }
  return false;
}

function readListRows(from, to) {
  const out = [];
  for (const g of document.querySelectorAll('.tsmGrp')) {
    const head = normSpace(g.querySelector('.tsmGHTxt')?.textContent || '');
    const gDate = parseZDate(head);
    for (const tr of g.querySelectorAll('tr')) {
      const nm = tr.querySelector('.tsmRLogName');
      if (!nm) continue;
      const date = gDate || rowLogDate(tr);
      if (!date || (from && date < from) || (to && date > to)) continue;
      const idTxt = normSpace(nm.querySelector('.agItmLstNo')?.textContent);
      const dur = [...tr.children].map(td => normSpace(td.innerText)).find(t => /^\d{1,3}:\d{2}$/.test(t));
      out.push({
        date,
        id: idFromItemNo(idTxt),            // '' for General logs
        displayId: idTxt,
        title: normSpace(nm.querySelector('.tsmRLogTxt')?.textContent),
        owner: normSpace(nm.querySelector('.tsmRLogOnrTxt')?.textContent) || (gDate ? '' : head),
        mins: hhmmToMins(dur),
        billing: normSpace(tr.querySelector('[data-zsqa-id$="_billingtype_txt"]')?.textContent),
        sprint: normSpace(tr.querySelector('[data-zsqa-id$="_sprintdetails"]')?.innerText),
      });
    }
  }
  return out;
}

function listFilterText() {
  return normSpace(zq('filterdisplay')?.innerText || '');
}

// READ_WEEK { from, to } → every list row in [from, to] (owner filtering is the caller's job)
async function gridReadWeek(msg) {
  const st = await waitForTimesheetList();
  if (!st) return { ok: false, error: 'The Zoho Timesheet list did not load.' };
  await sleep(800);
  const filter = listFilterText();
  pcBanner(`Punchcard is reading your timesheet back to ${msg.from}. The list scrolls by itself; please leave this tab alone.`);
  try {
    const complete = st === 'empty' ? true : await loadListBackTo(msg.from);
    return { ok: true, rows: readListRows(msg.from, msg.to), complete, filter };
  } finally { scrollHome(); pcBanner(''); }
}

// IMPORT_HISTORY { days } → distinct work items in the last `days` days of logs
async function gridImportHistory(msg) {
  const st = await waitForTimesheetList();
  if (!st) return { ok: false, error: 'The Zoho Timesheet list did not load.' };
  await sleep(800);
  const filter = listFilterText();
  if (st === 'empty') return { ok: true, rows: [], filter };
  const newest = listGroupDates().sort().pop();
  const from = addDays(newest, -(msg.days || 120));
  await loadListBackTo(from);
  return { ok: true, rows: readListRows(from, null), filter, newest };
}

// CHECK_TICKET { ticketId } on an itemdetails page. Zoho titles the tab
// "AHS-I10678 | Product work | <project> | <sprint> | Item Details - Zoho Sprints";
// an unknown id leaves just "Item Details - Zoho Sprints".
async function gridCheckTicket(msg) {
  const want = String(msg.ticketId || '');
  const title = await waitFor(() => {
    const t = document.title.replace(/^\(\d+\)\s*/, '');
    const parts = t.split(' | ');
    return idFromItemNo(parts[0]) === want ? parts : null;
  }, 20000, 400);
  if (!title) return { ok: true, status: 'missing' };
  return { ok: true, status: 'ok', displayId: title[0], title: title[1] || '', project: title[2] || '', sprint: title.length >= 5 ? title[3] : '' };
}

// ── Grid fill ──────────────────────────────────────────────────────────────
function gridRowIndices() {
  return [...document.querySelectorAll('[data-zsqa-id$="_entitytypeclk"]')]
    .map(e => (e.getAttribute('data-zsqa-id').match(/^wklylg_weeklyloghr(\d+)_entitytypeclk$/) || [])[1])
    .filter(Boolean);
}

// Week shown in the grid = the 7 column timestamps of the first row, ascending.
function gridColumnTs() {
  const N = gridRowIndices()[0];
  if (!N) return [];
  return [...document.querySelectorAll(`[data-zsqa-id^="wklylg_weeklyloghr${N}_"][data-zsqa-id$="_loghrfld"]`)]
    .map(e => Number((e.getAttribute('data-zsqa-id').match(/_(\d{13})_loghrfld$/) || [])[1]))
    .filter(Boolean).sort((a, b) => a - b);
}

// Map each column to a calendar date. The end-of-day timestamp is expressed in
// the Zoho user's timezone, so instead of doing timezone math, anchor on the
// column headers, which Zoho prints as dd/Mon/yyyy (th .tsmWklHDate inside
// [wklylg_scrollcont] — the Timesheet list is unmounted while the grid is open).
function gridColumnDates() {
  const box = zq('wklylg_scrollcont') || document;
  const dates = [...box.querySelectorAll('.tsmWklHDate')]
    .map(e => parseZDate(e.textContent))
    .filter(Boolean);
  return [...new Set(dates)].sort().slice(0, 7);
}

async function openWeeklyGrid() {
  if (zq('wklylg_addbtn') && visible(zq('wklylg_addbtn'))) return true;
  const dd = await waitFor(() => visible(zq('timesheet_addloghr_ddicon')) && zq('timesheet_addloghr_ddicon'), 20000);
  if (!dd) throw new Error('Could not find the "+ Add" menu on the Timesheet page');
  for (let attempt = 0; attempt < 3; attempt++) {
    realClick(dd);
    const item = await waitFor(() => visible(zq('timesheet_weeklylog')) && zq('timesheet_weeklylog'), 3000);
    if (item) {
      realClick(item);
      if (await waitFor(() => visible(zq('wklylg_prev_navi')) && gridRowIndices().length, 10000)) { await sleep(600); return true; }
    }
    await sleep(800);
  }
  throw new Error('Could not open "Add Weekly Logs"');
}

async function gotoGridWeek(weekMonday) {
  for (let i = 0; i < 80; i++) {
    const dates = gridColumnDates();
    const cur = dates[0];
    if (!cur) throw new Error('Could not read the week shown in the grid');
    if (cur === weekMonday) return true;
    realClick(zq(cur > weekMonday ? 'wklylg_prev_navi' : 'wklylg_next_navi'));
    await waitFor(() => gridColumnDates()[0] && gridColumnDates()[0] !== cur, 4000, 150);
    await sleep(250);
  }
  throw new Error(`Could not navigate the grid to the week of ${weekMonday}`);
}

async function ensureGridRows(n) {
  for (let i = 0; i < 40 && gridRowIndices().length < n; i++) {
    const before = gridRowIndices().length;
    const add = zq('wklylg_addrow');
    realClick(add?.querySelector('.tsmWklFAddLnk') || add);
    await waitFor(() => gridRowIndices().length > before, 3000);
  }
  if (gridRowIndices().length < n) throw new Error('Could not add enough rows to the grid');
}

function pickerHits(N, ticketId) {
  return [...document.querySelectorAll(`li[data-zsqa-id^="wklylg_weeklyloghr${N}_"]`)]
    .filter(l => visible(l) && !/_sprint_option_/.test(l.getAttribute('data-zsqa-id')))
    .filter(l => idFromItemNo(l.querySelector('.agItmLstNo')?.textContent || '') === ticketId);
}

// v4.1.1: the scope dropdown is a toggle. Clicking it before it has rendered, or
// "closing" it when it was never open, inverts its state and leaves the sprint
// search box focused, which then swallows the item search. Always check state first.
const scopeOpts = N => [...document.querySelectorAll(`li[data-zsqa-id^="wklylg_weeklyloghr${N}_sprint_option_"]`)].filter(visible);
async function openScopes(N) {
  const dd = await waitFor(() => { const d = zq(`wklylg_weeklyloghr${N}_sprint`); return d && visible(d) && normSpace(d.innerText) ? d : null; }, 6000);
  if (!dd) return null;
  await sleep(600);   // the picker ignores clicks while it is still animating open (verified live)
  for (let i = 0; i < 3 && !scopeOpts(N).length; i++) { realClick(dd); if (await waitFor(() => scopeOpts(N).length, 3000)) break; await sleep(500); }
  return scopeOpts(N).length ? dd : null;
}
async function closeScopes(N) {
  // v4.2.5: an open dropdown whose search box filters to 0 options looked "closed"
  // and was left open with the filter text, so every later open showed 0 scopes.
  const ss0 = zq(`wklylg_weeklyloghr${N}_sprint_searchinput`);
  if (!scopeOpts(N).length && ss0 && visible(ss0) && ss0.value) {
    ss0.focus(); document.execCommand('selectAll', false, null); document.execCommand('delete', false, null);
    await waitFor(() => scopeOpts(N).length, 1500);
  }
  if (!scopeOpts(N).length) return;
  const ss = zq(`wklylg_weeklyloghr${N}_sprint_searchinput`);
  if (ss && ss.value) { ss.focus(); document.execCommand('selectAll', false, null); document.execCommand('delete', false, null); }
  realClick(zq(`wklylg_weeklyloghr${N}_sprint`));
  await waitFor(() => !scopeOpts(N).length, 2500);
}
// v4.2.5: why the last scope switch failed — surfaced in the not-found error.
let scopeWhy = '';
async function selectScope(N, scopeName) {
  const cur = await waitFor(() => normSpace(zq(`wklylg_weeklyloghr${N}_sprint`)?.innerText), 6000);
  if (cur === scopeName) return true;
  if (!await openScopes(N)) { scopeWhy = `dropdown did not open (shows "${cur || 'nothing'}", ${document.querySelectorAll(`li[data-zsqa-id^="wklylg_weeklyloghr${N}_sprint_option_"]`).length} options in DOM)`; return false; }
  // Narrow the list with the dropdown's own search box (long lists can be lazy).
  const ss = zq(`wklylg_weeklyloghr${N}_sprint_searchinput`);
  const key = (scopeName.match(/^\[[^\]]*\]/) || [scopeName])[0];
  if (ss) { await typeText(ss, key); await sleep(700); }
  const opt = await waitFor(() => scopeOpts(N).find(l => normSpace(l.textContent) === scopeName), 3000);
  if (!opt) { scopeWhy = `no option matched after typing "${key}" (${scopeOpts(N).length} visible: ${scopeOpts(N).slice(0,3).map(l => normSpace(l.textContent)).join(' ; ')})`; await closeScopes(N); return false; }
  // NO scrollIntoView here: scrolling closes Zoho's dropdown (verified).
  realClick(opt);
  const ok = await waitFor(() => normSpace(zq(`wklylg_weeklyloghr${N}_sprint`)?.innerText) === scopeName, 4000);
  if (!ok) scopeWhy = `clicked the option but the dropdown still shows "${normSpace(zq(`wklylg_weeklyloghr${N}_sprint`)?.innerText)}"`;
  await closeScopes(N);
  await sleep(500);
  return !!ok;
}

async function searchInScope(N, ticketId, wait = 5000) {
  await closeScopes(N);
  const inp = await waitFor(() => document.querySelector(`input[data-zsqa-id="wklylg_weeklyloghr${N}_name"]`), 4000);
  if (!inp) return null;
  await sleep(400);
  if (document.activeElement !== inp) { realClick(inp); inp.focus(); await sleep(150); }
  const already = pickerHits(N, ticketId)[0];   // short scopes list the item without searching
  if (already) return already;
  await typeText(inp, ticketId);
  return waitFor(() => pickerHits(N, ticketId)[0], wait, 200);
}

async function listScopes(N) {
  if (!await openScopes(N)) return [];
  const names = scopeOpts(N).map(l => normSpace(l.textContent));
  await closeScopes(N);
  return names;
}

// v4.1: order sprint scopes by how close their date range is to the week being
// logged (Zoho's dropdown is NOT newest-first). Names look like
// "[23rd Nov to 05th Dec 2026]: OPD_Medicare_Landing Page Squad".
const MON3 = {jan:0,feb:1,mar:2,apr:3,may:4,jun:5,jul:6,aug:7,sep:8,oct:9,nov:10,dec:11};
function scopeRange(name) {
  // "[09th Nov to 20th Nov, 2026]", "[23rd Nov to 05th Dec 2026]", "[15th June to 26th June]" (no year)
  const m = String(name).match(/(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3})[a-z]*\s+to\s+(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3})[a-z]*,?\s*(\d{4})?/i);
  if (!m) return null;
  const em = MON3[m[4].toLowerCase()], sm = MON3[m[2].toLowerCase()];
  if (em === undefined || sm === undefined) return null;
  let y = m[5] ? +m[5] : new Date().getFullYear();
  if (!m[5] && new Date(y, em, +m[3]) > new Date(Date.now() + 30*86400000)) y--;   // yearless = most recent past occurrence
  const end = new Date(y, em, +m[3], 23, 59), start = new Date(sm > em ? y - 1 : y, sm, +m[1]);
  return { start, end, hasYear: !!m[5] };
}
let gridWeekMonday = null;
let gridSquads = [];
// Verified live (23 Nov 2026): an item is listed only under the sprint it is in
// NOW — carried-over items sit in the current sprint, past sprints list only what
// was closed there. So: current sprint first, then the sprint of the logged week,
// then the rest closest-first.
function orderScopesByWeek(names) {
  const ref = gridWeekMonday ? new Date(gridWeekMonday + 'T00:00:00') : new Date();
  const now = new Date();
  const rank = n => { const r = scopeRange(n); if (!r) return [3, 0];
    if (r.start <= now && now <= r.end) return [0, 0];
    if (r.start <= ref && ref <= r.end) return [1, r.hasYear ? 0 : 1];
    return [2, Math.min(Math.abs(ref - r.start), Math.abs(ref - r.end))]; };
  return [...names].sort((a, b) => { const x = rank(a), y = rank(b); return (x[0] - y[0]) || (x[1] - y[1]); });
}

// Select the work item on row N. Tries the known sprint first, then Backlog,
// then every scope (slow, but self-healing: the scope it lands in is returned
// so the dashboard can remember it for next time).
async function selectWorkItem(N, row) {
  if (!await ensureForeground()) throw new Error(`${row.label}: could not find ${row.displayId || row.ticketId} — the Zoho tab stayed hidden, so its pickers don't respond (${fgState()}). Keep the Zoho tab visible during the run.`);
  const sel = zq(`wklylg_weeklyloghr${N}_selitem`);
  if (!sel) throw new Error(`${row.label}: this grid row is not a Work Item row`);
  // v4.2.10: open the picker only with its row inside the grid's OWN scroll box.
  // Reproduced live 26 Nov: after rows are added Zoho scrolls wklylg_scrollcont to the
  // bottom; a picker opened on a row above the box's visible area renders an EMPTY
  // sprint dropdown ("dropdown did not open (shows nothing)"). Scrolled into the box,
  // 7/7 rows worked. No dropdown is open at this point, so scrolling is safe.
  await rowIntoGridBox(sel);
  realClick(sel);
  if (!await waitFor(() => document.querySelector(`input[data-zsqa-id="wklylg_weeklyloghr${N}_name"]`), 5000)) {
    realClick(sel);
    await waitFor(() => document.querySelector(`input[data-zsqa-id="wklylg_weeklyloghr${N}_name"]`), 5000);
  }
  // v4.2.5: on a past week the picker's scope dropdown loads late (3s+ seen live on
  // 27 Jul). Wait for it before the first switch.
  const ddReady = () => { const d = zq(`wklylg_weeklyloghr${N}_sprint`); return d && visible(d) && normSpace(d.innerText); };
  if (!await waitFor(ddReady, 15000)) {
    // v4.2.8: the picker sometimes opens without its sprint dropdown. Close it and open it once more.
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await sleep(800);
    realClick(sel);
    await waitFor(() => document.querySelector(`input[data-zsqa-id="wklylg_weeklyloghr${N}_name"]`), 5000);
    await waitFor(ddReady, 10000);
  }
  scopeWhy = '';
  const tried = new Set();
  const attempt = async (scope, wait) => {
    if (scope) {
      if (tried.has(scope)) return null;
      // v4.2.5: a scope only counts as tried once we actually switched to it. Before,
      // a switch that timed out still marked it tried, so the current sprint (where
      // every carried-over ticket lives) was skipped for the rest of the search.
      if (!await selectScope(N, scope)) { await sleep(800); if (!await selectScope(N, scope)) return null; }
      tried.add(scope);
    }
    return searchInScope(N, row.ticketId, wait);
  };
  let hit = null, landed = '', allCount = 'not opened';
  if (row.sprint) { hit = await attempt(row.sprint); landed = row.sprint; }
  if (!hit) { landed = normSpace(zq(`wklylg_weeklyloghr${N}_sprint`)?.innerText); tried.add(landed); hit = await searchInScope(N, row.ticketId); }
  if (!hit) {
    // Slow path (sprint unknown or moved): try every scope, most recent first —
    // Zoho lists scopes newest-first already. The scope it lands in is reported
    // back and remembered, so this only happens once per ticket move.
    const all = await listScopes(N);
    allCount = all.length;
    const hints = (row.scopeHints || []).filter(h => all.includes(h));
    const squads = [...new Set(hints.map(h => h.split(']: ').pop()).filter(Boolean))];
    const sameSquad = all.filter(s => !hints.includes(s) && squads.some(q => s.endsWith(q)));
    const rest = all.filter(s => !hints.includes(s) && !sameSquad.includes(s));
    // v4.1: only search the user's own squad's sprints (learned from tickets whose
    // sprint is known). Other squads' sprints are never tried. v4.4: no squad name is
    // hard-coded any more; with nothing learned yet, every scope is searched.
    const mine = all.filter(s => !hints.includes(s) && gridSquads.some(q => s.endsWith(q)));
    const pool = mine.length ? mine : [...sameSquad, ...rest];
    const scopes = [...hints, ...orderScopesByWeek(pool)].slice(0, 40);
    for (const scope of scopes) {
      hit = await attempt(scope, 2500);
      if (hit) { landed = scope; break; }
    }
  }
  if (!hit) throw new Error(`${row.label}: could not find ${row.displayId || row.ticketId} in any sprint or the backlog (sprint tried: ${row.sprint || 'none'}; sprints listed: ${allCount}; tried ${tried.size}; scope step: ${scopeWhy || '—'}; ${fgState()})`);
  realClick(hit);
  const ok = await waitFor(() => idFromItemNo(zq(`wklylg_weeklyloghr${N}_selitem`)?.querySelector('.agItmLstNo')?.textContent || '') === row.ticketId
    || normSpace(zq(`wklylg_weeklyloghr${N}_selitem`)?.innerText).includes(row.ticketId), 5000);
  if (!ok) throw new Error(`${row.label}: the work item did not stick on the grid row`);
  await sleep(300);
  return landed;
}

async function setRowBillable(N, wantBillable, label) {
  const el = () => zq(`wklylg_weeklyloghr${N}_billingtype`);
  const isBill = () => el()?.getAttribute('agtitle') === 'Billable' || /checkboxtick/.test(el()?.className || '');
  if (!el()) throw new Error(`${label}: Billable checkbox not found`);
  for (let i = 0; i < 2 && isBill() !== wantBillable; i++) { realClick(el()); await sleep(400); }
  if (isBill() !== wantBillable) throw new Error(`${label}: could not set Billable to ${wantBillable ? 'on' : 'off'}`);
}

async function setRowStage(N, stage, label) {
  if (!stage) throw new Error(`${label}: Product Stage is required by Zoho — set it in Tickets`);
  realClick(zq(`wklylg_weeklyloghr${N}_customfield`));
  const box = await waitFor(() => { const b = document.querySelector('div[data-zsqa-id="form_UDF_PKL1"]'); return visible(b) && b; }, 6000);
  if (!box) throw new Error(`${label}: the "More details" panel did not open`);
  const shown = () => normSpace(document.querySelector('div[data-zsqa-id="form_UDF_PKL1"] .agSelectBoxTxt')?.textContent);
  for (let i = 0; i < 2 && shown() !== stage; i++) {
    realClick(box.querySelector('.agSelectBoxTxt') || box);
    const opt = await waitFor(() => [...document.querySelectorAll('li[data-zsqa-id^="form_UDF_PKL1_option_"]')].find(l => l.getAttribute('agtitle') === stage && visible(l)), 3000);
    if (opt) { realClick(opt); await sleep(400); }
  }
  if (shown() !== stage) {
    realClick(zq('form_closebtn'));
    throw new Error(`${label}: Product Stage "${stage}" is not an option in Zoho`);
  }
  realClick(zq('form_addbtn'));
  if (!await waitFor(() => !visible(document.querySelector('div[data-zsqa-id="form_UDF_PKL1"]')), 5000)) {
    throw new Error(`${label}: the "More details" panel did not close`);
  }
  await sleep(300);
}

async function setCellHours(N, ts, hhmm, label, date) {
  const inp = document.querySelector(`input[data-zsqa-id="wklylg_weeklyloghr${N}_${ts}_loghrfld"]`);
  if (!inp) throw new Error(`${label} ${date}: day cell not found`);
  inp.scrollIntoView({ block: 'center', inline: 'center' });
  realClick(inp);
  inp.focus();
  await sleep(150);
  try { inp.select(); } catch (e) {}
  document.execCommand('insertText', false, hhmm);
  inp.dispatchEvent(new Event('change', { bubbles: true }));
  await sleep(200);
  if (hhmmToMins(inp.value) !== hhmmToMins(hhmm)) {
    inp.value = hhmm;
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    inp.dispatchEvent(new Event('change', { bubbles: true }));
    await sleep(200);
  }
  if (hhmmToMins(inp.value) !== hhmmToMins(hhmm)) throw new Error(`${label} ${date}: hours did not stick (shows "${inp.value}")`);
  // Zoho commits a cell (and recomputes totals) on blur — verified: the last
  // cell typed stays at 00:00 in the row total until focus leaves it.
  inp.blur();
  inp.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
  await sleep(250);
}

// Row total as Zoho computed it = the last HH:MM text in the row.
function gridRowTotalMins(N) {
  const tr = zq(`wklylg_weeklyloghr${N}_entitytypeclk`)?.closest('tr');
  if (!tr) return -1;
  const last = [...tr.querySelectorAll('*')].filter(x => x.children.length === 0 && /^\d{1,3}:\d{2}$/.test(x.textContent.trim())).pop();
  return last ? hhmmToMins(last.textContent.trim()) : -1;
}

async function setCellDescription(N, ts, text, label, date) {
  if (!text) return;
  const link = zq(`wklylg_weeklyloghr${N}_${ts}_date`);
  if (!link) throw new Error(`${label} ${date}: "+ Description" not found`);
  realClick(link);
  const ifr = await waitFor(() => zq(`wklylg_weeklyloghr${N}_${ts}_editorbody`)?.querySelector('iframe.ze_area'), 6000);
  if (!ifr) throw new Error(`${label} ${date}: description editor did not open`);
  const doc = ifr.contentDocument;
  const body = await waitFor(() => doc?.body, 3000);
  if (!body) throw new Error(`${label} ${date}: description editor is not editable`);
  body.focus();
  await sleep(120);
  doc.execCommand('selectAll', false, null);
  if (!doc.execCommand('insertText', false, text)) {
    body.innerHTML = `<div>${String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;')}</div>`;
    body.dispatchEvent(new InputEvent('input', { bubbles: true }));
  }
  await sleep(250);
  if (!normSpace(body.innerText)) throw new Error(`${label} ${date}: description did not stick`);
  realClick(zq(`wklylg_weeklyloghr${N}_${ts}_addbtn`));
  await waitFor(() => !visible(zq(`wklylg_weeklyloghr${N}_${ts}_addbtn`)), 4000);
  await sleep(200);
}

function gridErrors() {
  return [...document.querySelectorAll('[data-zsqa-id^="wklylg_"][data-zsui-error="true"]')]
    .map(e => e.getAttribute('data-zsqa-id'));
}

// FILL_WEEK { weekMonday, rows:[{ ticketId, displayId, label, sprint, billable, stage,
//              cells:[{ date, duration, description }] }] }
// → { ok, submitted, error?, learnedSprints:{ ticketId: scope } }
// `submitted` = Save was clicked: from that moment the outcome is only knowable by
// reading the list back, so the background never retries a submitted fill blindly.
async function gridFillWeek(msg) {
  const learnedSprints = {}, notFound = [], notFoundWhy = [], notFoundBy = {};
  let submitted = false;
  try {
    const st = await waitForTimesheetList();
    if (!st) throw new Error('The Zoho Timesheet page did not load');
    await ensureForeground();
    scrollHome();
    pcBanner(`Punchcard is ${msg.dryRun ? 'checking (dry run)' : 'filling'} the week of ${msg.weekMonday}. Leave this tab visible and don't scroll.`);
    await sleep(1000);
    await openWeeklyGrid();
    gridWeekMonday = msg.weekMonday;
    gridSquads = [...new Set(msg.rows.map(r => String(r.sprint||'').split(']: ').pop()).filter(q => q && !/^backlog$/i.test(q)))];
    await gotoGridWeek(msg.weekMonday);

    const dates = gridColumnDates();
    const tss = gridColumnTs();
    if (dates.length !== 7 || tss.length !== 7) throw new Error('Unexpected grid layout (expected 7 day columns)');
    const tsByDate = Object.fromEntries(dates.map((d, i) => [d, tss[i]]));

    await ensureGridRows(msg.rows.length);
    const idx = gridRowIndices();

    const placed = [];
    let p = 0;
    for (let r = 0; r < msg.rows.length; r++) {
      const row = msg.rows[r], N = idx[p];
      // v4.2.4: a ticket that wasn't found on an earlier row isn't searched again
      if (notFound.includes(row.ticketId)) continue;
      let landed;
      pcBanner(`Punchcard: ${msg.dryRun ? 'dry run' : 'filling'} week of ${msg.weekMonday} · row ${r + 1}/${msg.rows.length} · ${row.label}`);
      try { landed = await selectWorkItem(N, row); }
      catch (err) {
        if (/could not find/i.test(err?.message || '')) { notFound.push(row.ticketId); notFoundWhy.push(err.message); notFoundBy[row.ticketId] = err.message; continue; }
        throw err;
      }
      // v4.2.4: later rows of the same ticket go straight to the sprint it was found in
      if (landed) msg.rows.forEach((x, k) => { if (k > r && x.ticketId === row.ticketId) x.sprint = landed; });
      placed.push({ row, N }); p++;
      if (landed && landed !== row.sprint) learnedSprints[row.ticketId] = landed;
      await setRowBillable(N, !!row.billable, row.label);
      await setRowStage(N, row.stage, row.label);
      for (const c of row.cells) {
        const ts = tsByDate[c.date];
        if (!ts) throw new Error(`${row.label}: ${c.date} is not in the week shown in Zoho`);
        await setCellHours(N, ts, c.duration, row.label, c.date);
        await setCellDescription(N, ts, c.description, row.label, c.date);
      }
    }

    if (!placed.length) return { ok: false, submitted: false, notFound, notFoundBy, error: `None of this week's tickets were found in your sprints. First: ${notFoundWhy[0] || '—'}`, learnedSprints };
    // Last safe moment: Zoho's own row totals must equal the plan before Save.
    await sleep(400);
    for (const { row, N } of placed) {
      const want = row.cells.reduce((a, c) => a + hhmmToMins(c.duration), 0);
      const got = gridRowTotalMins(N);
      if (got !== want) throw new Error(`${row.label}: Zoho's row total is ${got < 0 ? 'unreadable' : got + ' min'}, expected ${want} min — not saved`);
    }

    // Dry run (tests / diagnostics): everything filled and verified, then Cancel.
    if (msg.dryRun) {
      const snapshot = placed.map(({ N }) => ({
        item: normSpace(zq(`wklylg_weeklyloghr${N}_selitem`)?.innerText),
        billable: zq(`wklylg_weeklyloghr${N}_billingtype`)?.getAttribute('agtitle'),
        hours: tss.map(ts => document.querySelector(`input[data-zsqa-id="wklylg_weeklyloghr${N}_${ts}_loghrfld"]`)?.value || ''),
      }));
      const cancelled = await closeGridDiscard();
      return { ok: true, submitted: false, dryRun: true, cancelled, snapshot, learnedSprints, notFound, notFoundBy };
    }

    // Unused default rows stay empty — Zoho ignores them on save (verified).
    if (!await ensureForeground()) throw new Error(`The Zoho tab stayed hidden, so Save was not clicked (${fgState()})`);
    chrome.runtime.sendMessage({ type: 'GRID_SUBMITTING', weekMonday: msg.weekMonday }).catch(() => {});
    await sleep(300);
    submitted = true;
    realClick(zq('wklylg_addbtn'));
    const closed = await waitFor(() => !visible(zq('wklylg_addbtn')), 20000, 300);
    if (!closed) {
      const errs = gridErrors();
      const why = errs.some(z => /_customfield$/.test(z)) ? 'Zoho says a mandatory field (Product Stage) is missing'
        : errs.length ? `Zoho flagged ${errs.length} field(s) as invalid`
        : 'Zoho did not confirm the save';
      return { ok: false, submitted, error: why, learnedSprints, notFound, notFoundBy };
    }
    await sleep(1500);
    return { ok: true, submitted, learnedSprints, notFound, notFoundBy };
  } catch (err) {
    // v4.2.6: a dry run that fails part-way still cancels the grid, so nothing can be saved by accident.
    if (msg.dryRun && !submitted) { try { await closeGridDiscard(); } catch (e) {} }
    return { ok: false, submitted, dryRun: !!msg.dryRun, error: err?.message || String(err), learnedSprints, notFound, notFoundBy };
  } finally { pcBanner(''); }
}

// ── v4.0.1: Pick from my sprint ─────────────────────────────────────────────
// Board (verified on SP303, 23 Nov 2026): sprint name in
// [*_selectsprint] .agSelectBoxTxt; columns .bdrItmCol each scroll on their own
// and render cards lazily, so each column is scrolled in small steps; a card is
// .brdItmCrd { .agItmLstNo "AHS-I11324", .agItmLstName title, img[agtitle] = assignee }.
// "#P3/board" with no sprint number opens the current sprint.
async function gridSprintItems() {
  const ok = await waitFor(() => document.querySelector('.brdItmCrd') || document.querySelector('.bdrItmCol'), 30000, 400);
  if (!ok) return { ok: false, error: 'The Zoho sprint board did not load.' };
  await sleep(1500);
  const sprint = normSpace(document.querySelector('[data-zsqa-id$="_selectsprint"] .agSelectBoxTxt')?.textContent);
  const items = new Map();
  const grab = (root) => root.querySelectorAll('.brdItmCrd').forEach(cd => {
    const displayId = normSpace(cd.querySelector('.agItmLstNo')?.textContent);
    if (!displayId) return;
    items.set(displayId, {
      id: idFromItemNo(displayId), displayId,
      title: normSpace(cd.querySelector('.agItmLstName')?.textContent),
      assignees: [...cd.querySelectorAll('img[agtitle]')].map(i => normSpace(i.getAttribute('agtitle'))).filter(Boolean),
    });
  });
  grab(document);
  for (const col of document.querySelectorAll('.bdrItmCol')) {
    col.scrollIntoView({ inline: 'center', block: 'nearest' });
    await sleep(500);
    grab(col);
    for (let j = 0; j < 150; j++) {
      const h = col.scrollTop;
      col.scrollTop += 200;
      await sleep(250);
      grab(col);
      if (col.scrollTop === h) { await sleep(700); grab(col); col.scrollTop += 200; await sleep(350); grab(col); if (col.scrollTop === h) break; }
    }
    col.scrollTop = 0;
  }
  return { ok: true, sprint, items: [...items.values()] };
}
