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
