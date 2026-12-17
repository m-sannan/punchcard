const APP_URL = chrome.runtime.getURL('index.html');

chrome.runtime.onInstalled.addListener(d => {
  if (d.reason === 'update') {
    try { chrome.action.setBadgeBackgroundColor({ color: '#E5006D' }); chrome.action.setBadgeText({ text: 'NEW' }); } catch (e) {}
  }
});

chrome.action.onClicked.addListener(async () => {
  const tabs = await chrome.tabs.query({ url: APP_URL });
  if (tabs.length > 0) {
    chrome.tabs.update(tabs[0].id, { active: true });
    chrome.windows.update(tabs[0].windowId, { focused: true });
  } else {
    chrome.tabs.create({ url: APP_URL });
  }
});

// ── Background-owned logging runs ────────────────────────────────────────────
// v3.1 kept the run alive via a long-lived port from the dashboard tab. That
// had a fatal flaw: if the port dropped mid-run (dashboard tab discarded by
// Memory Saver while the Zoho tabs held focus, tab reloaded, renderer killed),
// background.js cleared its own heartbeat on onDisconnect while handleLogging
// kept running — so Chrome idle-killed the service worker mid-await and every
// ticket after the current one was silently never attempted. That is exactly
// the "meetings ticket logged, product ticket never ran" failure.
//
// v3.2 removes the dashboard tab from the reliability equation entirely:
//   1. The run is OWNED by the service worker. The dashboard only sends a
//      one-shot START_LOGGING and gets an immediate ack.
//   2. The keepalive heartbeat lives for the whole run, tied to the run
//      itself — never to any port or tab.
//   3. All progress is persisted to chrome.storage.local under `runState`
//      after every state change. The dashboard renders purely from storage
//      (chrome.storage.onChanged), so the user can navigate to any week,
//      close the tab, or reopen it — the run continues and the UI catches up.
const RUN_KEY = 'runState';
const STALE_RUN_MS = 30 * 60 * 1000; // treat a >30min "active" run as crashed
const DEAD_BEAT_MS = 60 * 1000;      // no heartbeat write for 60s ⇒ worker died

async function getRun() {
  const d = await chrome.storage.local.get(RUN_KEY);
  return d[RUN_KEY] || null;
}
async function setRun(rs) { await chrome.storage.local.set({ [RUN_KEY]: rs }); }

// All runState mutations inside the worker go through this promise-chain mutex
// so heartbeat / per-entry progress / per-ticket updates never clobber each
// other's read-modify-write.
let __runQ = Promise.resolve();
function withRun(fn) {
  __runQ = __runQ.then(async () => {
    const rs = await getRun();
    if (!rs) return;
    const out = await fn(rs);
    if (out !== false) await setRun(rs);
  }).catch(e => console.warn('[TimeLogger bg] withRun error', e));
  return __runQ;
}

// Count entries that reached a FINAL state (drives doneCount + resume math).
const FINAL = new Set(['success', 'failed', 'locked', 'skipped', 'unknown']);
function countFinal(rs) {
  return Object.values(rs.entryStatus || {}).filter(s => FINAL.has(s.status)).length;
}
// Insert-or-replace a result by uiId so a resumed run never duplicates rows.
function recordResult(rs, r) {
  rs.results = rs.results || [];
  const i = r.uiId ? rs.results.findIndex(x => x.uiId === r.uiId) : -1;
  if (i >= 0) rs.results[i] = r; else rs.results.push(r);
}

// Browser closed / restarted mid-run: the run object is still in storage with
// active:true. Flip it to interrupted so the dashboard offers Resume/Discard
// instead of letting a fresh full run double-log what already landed.
function markInterruptedIfActive(reason) {
  return withRun(rs => {
    if (!rs.active) return false;
    rs.active = false;
    rs.interrupted = true;
    rs.interruptReason = reason;
    // pending/running/submitting statuses are left untouched on purpose —
    // resume uses them to decide what to requeue vs. flag for manual check.
  });
}
chrome.runtime.onStartup.addListener(() => markInterruptedIfActive('Browser was closed mid-run'));

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'CLEAR_BADGE') { chrome.action.setBadgeText({ text: '' }); sendResponse({ ok: true }); return; }
  // v4.2.6: the Zoho tab found itself hidden mid-run — bring it back to the front.
  if (msg.type === 'ZOHO_FOCUS_ME') {
    if (sender?.tab?.id) { bringToFront(sender.tab.id).then(() => sendResponse({ ok: true })); return true; }
    sendResponse({ ok: false }); return;
  }

  // Per-entry progress pings from content.js. 'submitting' = Create is about
  // to be clicked (ambiguous if we die right after); anything else is final.
  if (msg.type === 'ENTRY_PROGRESS') {
    withRun(rs => {
      if (!rs.active || !rs.entryStatus?.[msg.uiId]) return false;
      if (msg.status === 'submitting') {
        rs.entryStatus[msg.uiId] = { status: 'submitting' };
      } else {
        rs.entryStatus[msg.uiId] = { status: msg.status, error: msg.error || null, attempts: msg.attempts || 1 };
        recordResult(rs, { uiId: msg.uiId, date: msg.date, description: msg.description,
          status: msg.status, error: msg.error || null, attempts: msg.attempts || 1, recovered: msg.recovered || false });
        rs.doneCount = countFinal(rs);
      }
    });
    return;
  }

  // v4 grid: content.js is about to click Save for one week — every entry of that
  // week that is still running enters the ambiguous window.
  if (msg.type === 'GRID_SUBMITTING') {
    withRun(rs => {
      if (!rs.active) return false;
      const wk = msg.weekMonday;
      (rs.entries || []).forEach(e => {
        if (mondayOf(e.date) === wk && rs.entryStatus[e.uiId]?.status === 'running') rs.entryStatus[e.uiId] = { status: 'submitting' };
      });
    });
    return;
  }

  // v4: one-off Zoho reads requested by the dashboard (Tickets view).
  if (msg.type === 'CHECK_TICKETS') { withKeepAlive(() => checkTickets(msg.tickets || [])).then(sendResponse); return true; }
  if (msg.type === 'IMPORT_HISTORY') { withKeepAlive(() => importHistory(msg.base, msg.days)).then(sendResponse); return true; }
  if (msg.type === 'SPRINT_ITEMS') { withKeepAlive(() => sprintItems(msg.base, msg.boardUrl)).then(sendResponse); return true; }

  if (msg.type === 'RESUME_LOGGING') {
    (async () => {
      const rs = await getRun();
      if (!rs || rs.active || !rs.interrupted || !Array.isArray(rs.entries)) {
        sendResponse({ started: false, reason: 'No interrupted run to resume.' }); return;
      }
      const remaining = [];
      for (const e of rs.entries) {
        const st = rs.entryStatus[e.uiId]?.status;
        if (st === 'pending' || st === 'running') { remaining.push(e); continue; }
        // Grid mode reads Zoho back before every fill, so an entry that was mid-save
        // is re-checked (and skipped if it landed) instead of being flagged 'unknown'.
        if (st === 'submitting' && rs.mode === 'grid') { remaining.push(e); continue; }
        if (st === 'submitting') {
          // Create may or may not have landed in Zoho — never auto re-log it.
          const err = 'Interrupted mid-submit — check this entry manually in Zoho before re-logging it.';
          rs.entryStatus[e.uiId] = { status: 'unknown', error: err };
          recordResult(rs, { uiId: e.uiId, date: e.date, description: e.description, status: 'unknown', error: err });
        }
      }
      rs.interrupted = false;
      rs.doneCount = countFinal(rs);
      if (!remaining.length) {
        rs.active = false; rs.finishedAt = Date.now();
        await notifyRunFinished(rs); await setRun(rs); await recordRunHistory(rs);
        sendResponse({ started: true, remaining: 0 }); return;
      }
      rs.active = true; rs.startedAt = Date.now(); rs.finishedAt = null;
      rs.applied = false; rs.dismissed = false;
      rs.lastBeatAt = Date.now();
      rs.doneAtStart = rs.doneCount; // ETA math ignores pre-resume entries
      remaining.forEach(e => { rs.entryStatus[e.uiId] = { status: 'pending' }; });
      await setRun(rs);
      sendResponse({ started: true, remaining: remaining.length });
      runBatch(remaining, rs.mode);
    })();
    return true;
  }

  // v4.3: stop the backfill queue after the week it is on.
  if (msg.type === 'STOP_QUEUE') {
    withRun(rs => { if (!rs.active) return false; rs.stopRequested = true; }).then(() => sendResponse({ ok: true }));
    return true;
  }
  if (msg.type !== 'START_LOGGING') return;
  (async () => {
    const cur = await getRun();
    if (cur?.interrupted && !cur.applied) {
      sendResponse({ started: false, reason: 'A previous run was interrupted — resume or discard it first (see the banner).' });
      return;
    }
    if (cur?.active) {
      const beat = cur.lastBeatAt || cur.startedAt || 0;
      if (Date.now() - beat < DEAD_BEAT_MS && Date.now() - (cur.startedAt || 0) < STALE_RUN_MS) {
        sendResponse({ started: false, reason: 'A logging run is already in progress.' });
        return;
      }
      // Active but heartbeat is dead — the worker was killed. Don't start a
      // fresh full run over it (duplicate risk); hand it to the resume flow.
      await markInterruptedIfActive('Worker died mid-run');
      sendResponse({ started: false, reason: 'The previous run died mid-way — resume or discard it first (see the banner).' });
      return;
    }
    const rs = {
      active: true,
      interrupted: false,
      mode: msg.mode === 'grid' ? 'grid' : 'log',
      owner: msg.owner || '',     // grid mode: Zoho display name used to filter the Timesheet list
      dryRunOnly: !!msg.dryRunOnly,         // v4.2.6: preflight only — select + verify every row, never Save
      preflight: msg.preflight !== false,   // v4.2.6: dry-run every batch before the first real Save
      learnedSprints: {},         // grid mode: ticketId -> sprint scope the item was found in
      startedAt: Date.now(),
      lastBeatAt: Date.now(),
      finishedAt: null,
      applied: false,           // dashboard flips this after it consumes the results
      ticketIndex: 0,
      ticketCount: 0,
      currentTicketId: '',
      entryCount: msg.entries.length,
      doneCount: 0,
      doneAtStart: 0,
      entries: msg.entries,      // full payload persisted ⇒ a resume needs nothing from the dashboard
      entryStatus: {},           // uiId -> { status, error?, attempts? }
      results: [],
      skipped: msg.skipped || [],// pre-computed skips (orphaned tickets) from the dashboard
      skippedApplied: false,
      queue: msg.queue || null,  // v4.3 backfill queue: { minByDate, fallback }
      weekSummaries: {},         // v4.3: week -> { status, days, sent, failed, moved }
      stopRequested: false,
    };
    msg.entries.forEach(e => { rs.entryStatus[e.uiId] = { status: 'pending' }; });
    await setRun(rs);
    sendResponse({ started: true });
    runBatch(msg.entries, rs.mode); // deliberately not awaited — the ack returns immediately
  })();
  return true; // async sendResponse
});

async function runBatch(entries, mode) {
  if (mode === 'grid') return runGridBatch(entries);
  // Heartbeat for the WHOLE run, unconditionally. A real chrome.* API call
  // every 15s resets the MV3 idle timer, so the worker survives the long
  // awaits inside each ticket even with no port and no dashboard tab open.
  // It also stamps lastBeatAt into runState — a stale stamp is how a reopened
  // dashboard tells "run still going" apart from "worker died mid-run".
  const heartbeat = setInterval(() => { withRun(rs => { rs.lastBeatAt = Date.now(); }); }, 15000);
  try {
    const byTicket = {};
    for (const e of entries) (byTicket[e.ticketUrl] = byTicket[e.ticketUrl] || []).push(e);
    const ticketUrls = Object.keys(byTicket);

    await withRun(rs => { rs.ticketCount = ticketUrls.length; });

    for (let i = 0; i < ticketUrls.length; i++) {
      const ticketUrl = ticketUrls[i];
      const ticketEntries = byTicket[ticketUrl];

      await withRun(rs => {
        rs.ticketIndex = i;
        rs.currentTicketId = ticketEntries[0]?.ticketId || '';
        ticketEntries.forEach(e => { rs.entryStatus[e.uiId] = { status: 'running' }; });
      });

      let tab;
      let ticketResults;
      try {
        tab = await openTab(ticketUrl);
        await waitForContentScript(tab.id, 12000);
        const res = await chrome.tabs.sendMessage(tab.id, { type: 'LOG_ENTRIES', entries: ticketEntries });
        ticketResults = res?.results || ticketEntries.map(e => ({
          description: e.description, date: e.date, status: 'failed', error: 'No response from content script'
        }));
      } catch (err) {
        ticketResults = ticketEntries.map(e => ({ description: e.description, date: e.date, status: 'failed', error: err.message }));
      } finally {
        if (tab) { await sleep(800); await chrome.tabs.remove(tab.id).catch(() => {}); }
      }

      // content.js returns results in the same order entries were sent — carry
      // the uiId across so the dashboard can map statuses back to specific rows.
      // recordResult replaces by uiId, so this is a no-op for entries that
      // already checkpointed via ENTRY_PROGRESS and a backfill for any that
      // didn't (e.g. content script never answered).
      ticketResults.forEach((r, j) => { r.uiId = ticketEntries[j]?.uiId || null; });
      await withRun(rs => {
        ticketResults.forEach(r => {
          if (r.uiId) rs.entryStatus[r.uiId] = { status: r.status, error: r.error || null, attempts: r.attempts || 1 };
          recordResult(rs, r);
        });
        rs.doneCount = countFinal(rs);
      });
    }

    let finalRs;
    await withRun(rs => {
      rs.active = false;
      rs.interrupted = false;
      rs.finishedAt = Date.now();
      if (!rs.skippedApplied && (rs.skipped || []).length) {
        rs.results = [...(rs.results || []), ...rs.skipped];
        rs.skippedApplied = true;
      }
      finalRs = rs;
      return false; // don't write yet — badge must be set BEFORE the write below
    });
    // Badge/notification BEFORE the final runState write: that write triggers
    // an open dashboard's finalize (which clears the badge as "seen") — setting
    // the badge afterwards would immediately resurrect it.
    await notifyRunFinished(finalRs);
    await setRun(finalRs);
    await recordRunHistory(finalRs);
  } catch (err) {
    // Never leave a run stuck "active" — surface the crash instead.
    let finalRs;
    await withRun(rs => {
      rs.active = false;
      rs.finishedAt = Date.now();
      rs.crashError = err?.message || String(err);
      Object.keys(rs.entryStatus || {}).forEach(id => {
        const st = rs.entryStatus[id];
        if (st.status === 'pending' || st.status === 'running' || st.status === 'submitting') {
          rs.entryStatus[id] = { status: 'failed', error: 'Run crashed: ' + rs.crashError };
        }
      });
      rs.doneCount = countFinal(rs);
      finalRs = rs;
      return false; // write after the badge/notification, same ordering as the happy path
    });
    if (finalRs) {
      await notifyRunFinished(finalRs);
      await setRun(finalRs);
      await recordRunHistory(finalRs);
    }
  } finally {
    clearInterval(heartbeat);
  }
}

// ── Run history: keep the last 10 finished runs as an audit trail ──
const HISTORY_KEY = 'runHistory';
const HISTORY_MAX = 10;

async function recordRunHistory(rs) {
  try {
    const results = rs.results || [];
    const rec = {
      startedAt: rs.startedAt, finishedAt: rs.finishedAt, mode: rs.mode || 'log', dryRun: !!rs.dryRunOnly,
      entryCount: rs.entryCount || results.length,
      ok: results.filter(r => r.status === 'success').length,
      failed: results.filter(r => r.status === 'failed').length,
      locked: results.filter(r => r.status === 'locked').length,
      skipped: results.filter(r => r.status === 'skipped').length,
      recovered: results.filter(r => r.recovered).length,
      crashError: rs.crashError || null,
      zohoDays: rs.zohoDays || {},
      weekSummaries: rs.weekSummaries || {},
      queue: !!rs.queue,
      results, // full detail so any past run can be re-opened in the Result view
    };
    const d = await chrome.storage.local.get(HISTORY_KEY);
    const hist = d[HISTORY_KEY] || [];
    hist.unshift(rec);
    await chrome.storage.local.set({ [HISTORY_KEY]: hist.slice(0, HISTORY_MAX) });
  } catch (e) { /* history is best-effort — never fail the run over it */ }
}

// ── Completion notification + toolbar badge ──
// The user is usually in another tab while a multi-minute run grinds through
// Zoho — surface the outcome without requiring the dashboard to be visible.
async function notifyRunFinished(rs) {
  const results = rs.results || [];
  const ok = results.filter(r => r.status === 'success').length;
  const failed = results.filter(r => r.status === 'failed').length;
  const inZoho = results.filter(r => r.status === 'success' && r.recovered).length;
  const verb = rs.mode === 'grid' ? 'Weekly log' : 'Logging';
  try {
    await chrome.action.setBadgeBackgroundColor({ color: failed ? '#B45309' : '#1D9E75' });
    await chrome.action.setBadgeText({ text: failed ? String(failed) : '✓' });
  } catch (e) {}
  try {
    chrome.notifications?.create?.({
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon128.png'),
      title: `${rs.dryRunOnly ? 'Dry run' : `${verb} run`} ${rs.crashError ? 'crashed' : 'complete'}`,
      message: rs.crashError
        ? rs.crashError
        : rs.dryRunOnly
          ? `${results.filter(r => r.dryRun).length} entries passed the dry run${failed ? ` · ${failed} failed` : ''} · nothing saved`
          : `${ok - inZoho} sent${inZoho ? ` · ${inZoho} already in Zoho` : ''}${failed ? ` · ${failed} failed` : ''}`,
    });
  } catch (e) {}
}

// v4.2.6: back to a NORMAL tab in the user's normal Chrome window. 4.2.4 opened Zoho in
// a 1400×900 popup window; a popup that is covered, off-screen or clamped is reported
// "hidden" by Chrome and its clicks land outside the viewport — every ticket then came
// back "not found". The manual run that worked used a normal foreground tab, so we copy
// that. The tab is brought to front before every step (bringToFront), and the content
// script asks for it again (ZOHO_FOCUS_ME) whenever it finds itself hidden.
async function openTab(url) {
  let win = null;
  try { win = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }); } catch (e) {}
  const tab = await chrome.tabs.create({ url, active: true, ...(win?.id ? { windowId: win.id } : {}) });
  await bringToFront(tab.id);
  return tab;
}
async function bringToFront(tabId) {
  try {
    const t = await chrome.tabs.update(tabId, { active: true });
    if (t?.windowId) await chrome.windows.update(t.windowId, { focused: true });
  } catch (e) {}
}

function waitForContentScript(tabId, timeout) {
  return new Promise(resolve => {
    const start = Date.now();
    const iv = setInterval(async () => {
      try { await chrome.tabs.sendMessage(tabId, { type: 'PING' }); clearInterval(iv); resolve(); }
      catch { if (Date.now() - start > timeout) { clearInterval(iv); resolve(); } }
    }, 400);
  });
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// ════════════════════════════════════════════════════════════════════════════
// v4 — Weekly grid runs
// One Zoho tab per WEEK (not per ticket). Per week:
//   1. READ_WEEK  — read the Timesheet list for Mon–Sun (dedupe: never re-send a
//                   ticket/day Zoho already has; logs are auto-approved)
//   2. FILL_WEEK  — Add Weekly Logs grid: one row per ticket, one cell per day, Save once
//   3. READ_WEEK  — read back after a reload and settle every entry from what Zoho shows
// ════════════════════════════════════════════════════════════════════════════
function mondayOf(dateStr) {
  const [y, m, d] = String(dateStr).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const dow = dt.getUTCDay();
  dt.setUTCDate(dt.getUTCDate() - (dow === 0 ? 6 : dow - 1));
  return dt.toISOString().slice(0, 10);
}
function addDaysStr(dateStr, n) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}
function toMinsBg(hhmm) { const [h, m] = String(hhmm || '0:0').split(':').map(Number); return (h || 0) * 60 + (m || 0); }
function fmtMins(m) { return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`; }
function normName(s) { return String(s || '').replace(/\s+/g, ' ').trim().toLowerCase(); }

// v4.4: every Zoho Sprints data centre (in, com, eu, com.au, jp, ca, sa), not just .in
const ZOHO_HOST_RE = /^sprints\.zoho\.(in|com|eu|com\.au|jp|ca|sa)$/;
function zohoBaseFrom(url) {
  const m = String(url || '').match(/https:\/\/(sprints\.zoho\.[a-z.]+)\/workspace\/([^#/]+)#([^/]+)\//);
  return m && ZOHO_HOST_RE.test(m[1]) ? { host: m[1], workspace: m[2], project: m[3] } : null;
}
function timesheetUrlFrom(url) {
  const b = zohoBaseFrom(url);
  return b ? `https://${b.host}/workspace/${b.workspace}#${b.project}/timesheet` : null;
}
function itemUrlFrom(ticketUrl) { return String(ticketUrl || '').replace(/\/loghours\/?$/, ''); }

function sendToTab(tabId, msg, timeoutMs) {
  return Promise.race([
    chrome.tabs.sendMessage(tabId, msg).catch(err => ({ ok: false, error: err?.message || 'The Zoho tab stopped responding' })),
    new Promise(r => setTimeout(() => r({ ok: false, error: `Timed out after ${Math.round(timeoutMs / 1000)}s` }), timeoutMs)),
  ]);
}

async function focusDashboard() {
  try {
    const tabs = await chrome.tabs.query({ url: APP_URL });
    if (tabs[0]) { await chrome.tabs.update(tabs[0].id, { active: true }); await chrome.windows.update(tabs[0].windowId, { focused: true }); }
  } catch (e) {}
}

// Keep the worker alive during long dashboard-initiated reads (health check, import).
async function withKeepAlive(fn) {
  const ka = setInterval(() => { chrome.storage.local.get('runState'); }, 15000);
  try { return await fn(); }
  catch (err) { return { ok: false, error: err?.message || String(err) }; }
  finally { clearInterval(ka); }
}

// Only the user's own rows count. With a known name, filter by it; without one,
// refuse a list that mixes several people (a saved Zoho filter can do that).
function ownRows(rows, owner) {
  if (owner) {
    // Lenient: "Mohammed Sannan" matches "Mohammed Sannan V S" (Zoho prints the full name in
    // user-grouped lists). A miss here would make Punchcard think nothing is logged and re-send.
    const want = normName(owner).split(' ').filter(Boolean);
    const same = n => { const have = normName(n).split(' ').filter(Boolean);
      return have.length && (want.every(w => have.includes(w)) || have.every(h => want.includes(h))); };
    return rows.filter(r => same(r.owner));
  }
  const owners = [...new Set(rows.map(r => normName(r.owner)).filter(Boolean))];
  if (owners.length > 1) throw new Error('The Zoho Timesheet list shows logs from more than one person. Run "Import from my Zoho history" once in Tickets so Punchcard knows your name.');
  return rows;
}
// v4.2.7: total minutes per date (all of the user's rows), for the per-day read-back.
function minutesByDate(rows) {
  const out = {};
  rows.forEach(r => { if (r.date) out[r.date] = (out[r.date] || 0) + (r.mins || 0); });
  return out;
}
function minutesByCell(rows) {
  const out = {};
  rows.forEach(r => { if (r.id) { const k = `${r.id}|${r.date}`; out[k] = (out[k] || 0) + r.mins; } });
  return out;
}

async function runGridBatch(entries) {
  const heartbeat = setInterval(() => { withRun(rs => { rs.lastBeatAt = Date.now(); }); }, 15000);
  try {
    const byWeek = {};
    for (const e of entries) (byWeek[mondayOf(e.date)] = byWeek[mondayOf(e.date)] || []).push(e);
    const weeks = Object.keys(byWeek).sort();
    await withRun(rs => { rs.ticketCount = weeks.length; });

    let failedInRow = 0, haltWhy = '';
    for (let i = 0; i < weeks.length; i++) {
      const week = weeks[i], list = byWeek[week];
      const pre = await getRun();
      if (pre?.queue && (pre.stopRequested || haltWhy)) {
        const why = pre.stopRequested ? 'Not run: you stopped the queue.' : haltWhy;
        await withRun(rs => {
          list.forEach(e => { const r = { uiId: e.uiId, date: e.date, description: e.description, status: 'skipped', error: why, queueSkipped: true };
            rs.entryStatus[e.uiId] = { status: 'skipped', error: why }; recordResult(rs, r); });
          rs.weekSummaries = { ...(rs.weekSummaries || {}), [week]: { status: 'not run', why } };
          rs.doneCount = countFinal(rs);
        });
        continue;
      }
      await withRun(rs => {
        rs.ticketIndex = i;
        rs.currentWeek = week;
        rs.currentTicketId = '';
        list.forEach(e => { rs.entryStatus[e.uiId] = { status: 'running' }; });
      });
      const cur = await getRun();
      const owner = cur?.owner || '';
      const opts = { dryRunOnly: !!cur?.dryRunOnly, preflight: cur?.preflight !== false,
        // v4.4: queue only — never pile entries on a day Zoho already holds in full,
        // and never top a partly-logged day up with a template guess.
        dayGuard: cur?.queue ? { targetByDate: cur.queue.targetByDate || {}, tmplDays: cur.queue.tmplDays || [] } : null };
      let outcome;
      try {
        outcome = await processGridWeek(week, list, owner, opts);
      } catch (err) {
        outcome = { results: list.map(e => ({ uiId: e.uiId, date: e.date, description: e.description, status: 'failed', error: err?.message || String(err) })) };
      }
      // v4.3: queue runs retry once (with the Product-work fallback) and grade the week
      if (cur?.queue && !opts.dryRunOnly) {
        outcome = await queueSettle(week, list, owner, opts, outcome, cur.queue);
        failedInRow = outcome.summary.status === 'failed' ? failedInRow + 1 : 0;
        if (failedInRow >= 2) haltWhy = 'Not run: the queue paused after 2 weeks in a row saved nothing. Check Zoho (logged in? visible?) and start it again.';
      }
      await withRun(rs => {
        outcome.results.forEach(r => {
          rs.entryStatus[r.uiId] = { status: r.status, error: r.error || null, attempts: r.attempts || 1 };
          recordResult(rs, r);
        });
        rs.learnedSprints = Object.assign(rs.learnedSprints || {}, outcome.learnedSprints || {});
        rs.zohoDays = Object.assign(rs.zohoDays || {}, outcome.zohoDays || {});
        if (outcome.summary) rs.weekSummaries = { ...(rs.weekSummaries || {}), [week]: outcome.summary };
        if (haltWhy) rs.queueHalted = haltWhy;
        rs.doneCount = countFinal(rs);
      });
    }

    let finalRs;
    await withRun(rs => {
      rs.active = false; rs.interrupted = false; rs.finishedAt = Date.now();
      if (!rs.skippedApplied && (rs.skipped || []).length) { rs.results = [...(rs.results || []), ...rs.skipped]; rs.skippedApplied = true; }
      finalRs = rs;
      return false;
    });
    await notifyRunFinished(finalRs);
    await setRun(finalRs);
    await recordRunHistory(finalRs);
  } catch (err) {
    let finalRs;
    await withRun(rs => {
      rs.active = false; rs.finishedAt = Date.now(); rs.crashError = err?.message || String(err);
      Object.keys(rs.entryStatus || {}).forEach(id => {
        const st = rs.entryStatus[id];
        if (st.status === 'pending' || st.status === 'running') rs.entryStatus[id] = { status: 'failed', error: 'Run crashed: ' + rs.crashError };
        if (st.status === 'submitting') rs.entryStatus[id] = { status: 'unknown', error: 'Run crashed while saving — check this week in Zoho before re-logging.' };
      });
      rs.doneCount = countFinal(rs);
      finalRs = rs;
      return false;
    });
    if (finalRs) { await notifyRunFinished(finalRs); await setRun(finalRs); await recordRunHistory(finalRs); }
  } finally {
    clearInterval(heartbeat);
    focusDashboard();
  }
}

// ── v4.3 Backfill queue ──────────────────────────────────────────────────────
// After a week's normal run: retry what didn't land once. Entries whose ticket Zoho
// wouldn't select (or that saved but vanished) go to the fallback ticket (Product
// work) with the original id in the description. Then grade the week against the
// per-day minimums the dashboard sent (7:00 for a full day).
function isNotSelectable(e, r) {
  const id = e.displayId || e.ticketId;
  const err = String(r?.error || '');
  return err.includes(`${id} could not be selected`) || /does not show in the Timesheet list/.test(err);
}
function queueRetryList(list, byId, fallback) {
  const out = [];
  for (const e of list) {
    const r = byId.get(e.uiId);
    if (!r) continue;
    const retryable = r.status === 'failed' || (r.status === 'unknown' && /does not show in the Timesheet list/.test(r.error || ''));
    if (!retryable) continue;
    if (fallback && fallback.ticketId !== e.ticketId && isNotSelectable(e, r)) {
      out.push({ ...e, ticketId: fallback.ticketId, ticketUrl: fallback.ticketUrl, displayId: fallback.displayId, sprint: fallback.sprint,
        stage: fallback.stage, billing: fallback.billing, ticketName: fallback.ticketName,
        description: `[${e.displayId || e.ticketId}] ${e.description || ''}`.slice(0, 1900), movedFrom: e.displayId || e.ticketId });
    } else out.push(e);
  }
  return out;
}
function gradeWeek(dates, zohoDays, minByDate, results) {
  const sent = results.filter(r => r.status === 'success').length;
  const ok = dates.every(d => (zohoDays[d] || 0) >= (minByDate[d] ?? 420));
  return !sent ? 'failed' : ok ? 'complete' : 'short';
}
async function queueSettle(week, list, owner, opts, outcome, q) {
  const byId = new Map((outcome.results || []).map(r => [r.uiId, r]));
  const retry = queueRetryList(list, byId, q.fallback);
  let zohoDays = { ...(outcome.zohoDays || {}) };
  if (retry.length) {
    let second;
    try { second = await processGridWeek(week, retry, owner, { ...opts, preflight: true, baseline: outcome.zohoCells || {} }); }
    catch (err) { second = { results: [], zohoDays: {} }; }
    for (const r of second.results || []) {
      const sent = retry.find(x => x.uiId === r.uiId);
      if (sent?.movedFrom && r.status === 'success') { r.movedTo = sent.ticketId; r.recoveredNote = `Moved from ${sent.movedFrom} to ${sent.ticketName || sent.ticketId}: Zoho would not select it`; }
      if (r.status === 'success' || !byId.has(r.uiId) || byId.get(r.uiId).status !== 'success') byId.set(r.uiId, { ...r, attempts: 2 });
    }
    zohoDays = { ...zohoDays, ...(second.zohoDays || {}) };
  }
  const results = [...byId.values()];
  const dates = [...new Set(list.map(e => e.date))].sort();
  const status = gradeWeek(dates, zohoDays, q.minByDate || {}, results);
  const summary = { status, days: Object.fromEntries(dates.map(d => [d, zohoDays[d] || 0])),
    sent: results.filter(r => r.status === 'success' && !r.recovered).length,
    failed: results.filter(r => r.status === 'failed' || r.status === 'unknown').length,
    moved: results.filter(r => r.movedTo).length, retried: retry.length };
  return { ...outcome, results, zohoDays, summary };
}

async function processGridWeek(week, list, owner, opts = {}) {
  const weekEnd = addDaysStr(week, 6);
  const base = timesheetUrlFrom(list[0]?.ticketUrl);
  if (!base) throw new Error('Could not work out the Zoho workspace from the ticket URL');
  const results = [], learnedSprints = {};
  let zohoDays = {}, zohoCells = {};
  // v4.3: a queue retry passes what Zoho already holds per ticket×day (baseline), so a
  // moved entry can land on a ticket that already has time that day (Product work).
  const baseCells = opts.baseline || {};
  const res = (e, status, error, extra = {}) => ({ uiId: e.uiId, date: e.date, description: e.description, status, error: error || null, ...extra });

  let tab;
  try {
    tab = await openTab(base);
    await waitForContentScript(tab.id, 20000);
    await bringToFront(tab.id);

    // 1 — what does Zoho already have this week?
    let pre = await sendToTab(tab.id, { type: 'READ_WEEK', from: week, to: weekEnd }, 180000);
    if (!pre?.ok) {
      await chrome.tabs.reload(tab.id); await sleep(1500); await waitForContentScript(tab.id, 20000);
      pre = await sendToTab(tab.id, { type: 'READ_WEEK', from: week, to: weekEnd }, 180000);
    }
    if (!pre?.ok) throw new Error(pre?.error || 'Could not read the Zoho Timesheet list');
    const preOwn = ownRows(pre.rows || [], owner);
    const existing = minutesByCell(preOwn);
    zohoDays = minutesByDate(preOwn); zohoCells = existing;

    // v4.4 day guard (queue runs, first pass only)
    if (opts.dayGuard && !opts.baseline) {
      const g = opts.dayGuard, keep = [];
      for (const e of list) {
        const have = zohoDays[e.date] || 0, target = g.targetByDate[e.date] ?? 480;
        if (have > 0 && have >= target) results.push(res(e, 'success', null, { recovered: true, dayFull: true, recoveredNote: `Day already has ${fmtMins(have)} in Zoho — not sent` }));
        else if (have > 0 && g.tmplDays.includes(e.date)) results.push(res(e, 'unknown', `Zoho already has ${fmtMins(have)} on ${e.date}. Template entries were not sent — top this day up in the Weekly Log.`));
        else keep.push(e);
      }
      list = keep;
      if (!list.length) return { results, learnedSprints, zohoDays, zohoCells };
    }

    // 2 — aggregate entries into ticket × day cells; skip cells Zoho already has
    const cells = new Map();
    for (const e of list) {
      const key = `${e.ticketId}|${e.date}`;
      const c = cells.get(key) || { key, ticketId: e.ticketId, date: e.date, mins: 0, descs: [], entries: [], meta: e };
      c.mins += toMinsBg(e.duration);
      if (e.description && !c.descs.includes(e.description)) c.descs.push(e.description);
      c.entries.push(e);
      cells.set(key, c);
    }
    const toFill = [];
    for (const c of cells.values()) {
      const have = Math.max(0, (existing[c.key] || 0) - (baseCells[c.key] || 0));
      if (!have) { toFill.push(c); continue; }
      c.entries.forEach(e => results.push(have === c.mins
        ? res(e, 'success', null, { recovered: true, recoveredNote: `Already in Zoho (${fmtMins(have)}) — not re-sent` })
        : res(e, 'unknown', `Zoho already has ${fmtMins(have)} on this ticket for ${c.date} (planned ${fmtMins(c.mins)}). Not re-sent — check it in Zoho.`)));
    }
    if (!toFill.length) return { results, learnedSprints, zohoDays, zohoCells };

    // 3 — one grid row per ticket
    const rowsById = new Map();
    for (const c of toFill) {
      const m = c.meta;
      if (!m.stage) { c.entries.forEach(e => results.push(res(e, 'failed', `Set a Product Stage for "${m.ticketName || m.ticketId}" in Tickets, then log again.`))); continue; }
      // v4.2: one grid row per ENTRY slot, so each call / block lands in Zoho as its
      // own log with its own description (a breakdown, not one collated cell).
      // Row k of a ticket carries the k-th entry of every day. Read-back still
      // checks the per ticket+day total, so settlement is unchanged.
      const durs = c.entries.filter(e => toMinsBg(e.duration) > 0);
      durs.forEach((e, k) => {
        const rk = `${c.ticketId}#${k}`;
        const row = rowsById.get(rk) || { ticketId: c.ticketId, displayId: m.displayId || '', label: m.ticketName || m.ticketId,
          sprint: m.sprint || '', billable: m.billing === 'Billable', stage: m.stage, cells: [], _cells: [] };
        row.cells.push({ date: c.date, duration: fmtMins(toMinsBg(e.duration)), description: String(e.description || m.ticketName || '').slice(0, 1900) });
        if (k === 0) row._cells.push(c);
        rowsById.set(rk, row);
      });
    }
    const rows = [...rowsById.values()];
    if (!rows.length) return { results, learnedSprints, zohoDays, zohoCells };
    // Sprints we already know about make the picker's slow path fast when a ticket moved.
    const scopeHints = [...new Set(list.map(e => e.sprint).filter(Boolean))];
    rows.forEach(r => { r.scopeHints = scopeHints; });
    const payloadRows = rows.map(({ _cells, ...r }) => r);

    // 4 — fill + save. Zoho's weekly grid holds at most 20 rows (verified live), so
    // rows go in batches of whole tickets (≤ 18 rows each), one Save per batch.
    // v4.2.8: on 26 Nov (13–17 Jul) Zoho's row picker never rendered its sprint
    // dropdown on ANY row ("dropdown did not open (shows nothing)") although the same
    // tickets were all selectable minutes later. When every miss in a batch is that
    // picker failure, it's the page, not the tickets: reload and retry the batch once.
    const pickerDead = r => !!r && (r.notFound || []).length > 0
      && (r.notFound || []).every(id => /dropdown did not open/i.test((r.notFoundBy || {})[id] || ''));
    const goList = async () => {
      await chrome.tabs.update(tab.id, { url: base }); await sleep(1500);
      await chrome.tabs.reload(tab.id); await sleep(1500); await waitForContentScript(tab.id, 20000);
      await bringToFront(tab.id);
    };
    const byTicket = new Map();
    payloadRows.forEach((r, i) => { const g = byTicket.get(r.ticketId) || []; g.push(i); byTicket.set(r.ticketId, g); });
    const batches = []; let cur = [];
    for (const idxs of byTicket.values()) {
      if (cur.length && cur.length + idxs.length > 18) { batches.push(cur); cur = []; }
      cur.push(...idxs);
    }
    if (cur.length) batches.push(cur);
    // v4.2.6 PREFLIGHT: fill every batch as a dry run (select every row, set every
    // cell, check Zoho's row totals, then Cancel) BEFORE the first real Save. If any
    // ticket can't be selected or any batch errors, NOTHING is saved for the week and
    // every entry gets the reason. No partial weeks, no silent drops.
    if (opts.preflight !== false || opts.dryRunOnly) {
      const pfNf = new Set(), pfWhy = {}, pfErrs = [];
      for (let bi = 0; bi < batches.length; bi++) {
        const bRows = batches[bi].map(i => payloadRows[i]);
        await goList();
        let r = await sendToTab(tab.id, { type: 'FILL_WEEK', weekMonday: week, rows: bRows, dryRun: true }, 1800000);
        if (!r?.submitted && pickerDead(r)) {
          await chrome.tabs.reload(tab.id); await sleep(3000); await waitForContentScript(tab.id, 20000);
          await goList();
          r = await sendToTab(tab.id, { type: 'FILL_WEEK', weekMonday: week, rows: bRows, dryRun: true }, 1800000);
        }
        if (r?.submitted) throw new Error('Preflight: Zoho reported a save during a dry run — stopping. Check this week in Zoho.');
        Object.assign(learnedSprints, r?.learnedSprints || {});
        (r?.notFound || []).forEach(t => pfNf.add(t));
        Object.assign(pfWhy, r?.notFoundBy || {});
        if (!r?.ok || !r?.dryRun) pfErrs.push(r?.error || 'No response from the Zoho tab');
      }
      // Sprints found during preflight make the real fill go straight to the right scope.
      payloadRows.forEach(r => { if (learnedSprints[r.ticketId]) r.sprint = learnedSprints[r.ticketId]; });
      const pfFailed = pfNf.size > 0 || pfErrs.length > 0;
      if (pfFailed || opts.dryRunOnly) {
        const blockers = [...pfNf].map(id => rows.find(r => r.ticketId === id)?.displayId || id);
        for (const c of rows.flatMap(r => r._cells)) {
          const id = c.meta?.displayId || c.ticketId;
          c.entries.forEach(e => results.push(!pfFailed
            ? res(e, 'skipped', null, { dryRun: true, recoveredNote: 'Dry run passed: selected and verified in Zoho\'s grid, then cancelled. Not saved.' })
            : res(e, 'failed', `Preflight stopped this week before saving, so nothing was saved. ${pfNf.has(c.ticketId)
                ? `${id} could not be selected (${pfWhy[c.ticketId] || 'no detail'}).`
                : pfNf.size ? `Blocked by ${blockers.join(', ')}, which could not be selected.` : pfErrs[0]}`)));
        }
        return { results, learnedSprints, zohoDays, zohoCells };
      }
    }

    const nf = new Set(), nfWhy = {}, failedTickets = new Map();
    let lastFillErr = '';
    let anySubmitted = false;
    for (let bi = 0; bi < batches.length; bi++) {
      const bRows = batches[bi].map(i => payloadRows[i]);
      // Always start each batch on a freshly loaded list: the pre-read scrolls the lazy list back
      // months (hundreds of rows), and a grid opened on top of that page is too slow to drive.
      await goList();
      let fill = await sendToTab(tab.id, { type: 'FILL_WEEK', weekMonday: week, rows: bRows }, 1800000);
      // Retry once only for page-level hiccups, from the list page (not a reload of the grid URL).
      if (!fill?.ok && !fill?.submitted && (pickerDead(fill) || /did not load|Unexpected grid|No response/i.test(fill?.error || 'No response'))) {
        const first = fill?.error || 'No response';
        await goList();
        fill = await sendToTab(tab.id, { type: 'FILL_WEEK', weekMonday: week, rows: bRows }, 1800000);
        if (!fill?.ok && !fill?.submitted && fill) fill.error = `${first}; retry: ${fill.error || 'no response'}`;
      }
      Object.assign(learnedSprints, fill?.learnedSprints || {});
      if (fill?.error) lastFillErr = fill.error;
      // v4.2.4: a sprint found in this batch is used straight away by later batches
      batches.slice(bi + 1).forEach(ix => ix.forEach(i => { const r = payloadRows[i]; if (learnedSprints[r.ticketId]) r.sprint = learnedSprints[r.ticketId]; }));
      (fill?.notFound || []).forEach(t => nf.add(t));
      Object.assign(nfWhy, fill?.notFoundBy || {});
      if (fill?.submitted) anySubmitted = true;
      if (!fill?.submitted || !fill?.ok) bRows.forEach(r => { if (!nf.has(r.ticketId)) failedTickets.set(r.ticketId, { submitted: !!fill?.submitted, why: fill?.error || 'No response from the Zoho tab' }); });
    }
    // v4.2.2: a ticket with several rows can be found on some rows and missed on
    // others, and the found rows DO get saved. So never mark a ticket failed up
    // front — settle every cell of a submitted batch from what Zoho actually shows.
    const NF_MSG = id => `${id} could not be selected on one or more grid rows, so nothing was saved for it here. Move this entry to your Product work ticket or the right ticket, then log again.`;
    const filled = [];
    for (const c of rows.flatMap(r => r._cells)) {
      const f = failedTickets.get(c.ticketId);
      if (f && !f.submitted) c.entries.forEach(e => results.push(res(e, 'failed', `${f.why} — nothing was saved for this ticket.`)));
      else filled.push(c);
    }
    // v4.2.4: nothing was saved in any batch → every remaining entry gets an explicit
    // failure (4.2.3 and earlier returned here with NO result, so entries vanished silently).
    if (!anySubmitted) {
      filled.forEach(c => c.entries.forEach(e => results.push(res(e, 'failed', nf.has(c.ticketId)
        ? `${c.meta?.displayId || c.ticketId} could not be found in the Zoho weekly grid for this week, so nothing was saved. (${nfWhy[c.ticketId] || lastFillErr || 'no detail'})`
        : `${lastFillErr || 'The grid was never saved'} — nothing was saved for this ticket/day.`))));
      return { results, learnedSprints, zohoDays, zohoCells };
    }
    if (!filled.length) return { results, learnedSprints, zohoDays, zohoCells };
    const fill = { ok: failedTickets.size === 0, error: [...failedTickets.values()][0]?.why };

    // 5 — read back and settle every entry from what Zoho actually shows
    await goList();
    const post = await sendToTab(tab.id, { type: 'READ_WEEK', from: week, to: weekEnd }, 180000);
    if (!post?.ok) {
      filled.forEach(c => c.entries.forEach(e => results.push(res(e, 'unknown', `Saved, but Punchcard could not read the week back (${post?.error || 'no response'}). Check it in Zoho before re-logging.`))));
      return { results, learnedSprints, zohoDays, zohoCells };
    }
    const postOwn = ownRows(post.rows || [], owner);
    const got = minutesByCell(postOwn);
    zohoDays = minutesByDate(postOwn); zohoCells = got;
    for (const c of filled) {
      const actual = Math.max(0, (got[c.key] || 0) - (baseCells[c.key] || 0));
      c.entries.forEach(e => {
        if (actual === c.mins) results.push(res(e, 'success'));
        else if (!actual && nf.has(c.ticketId)) results.push(res(e, 'failed', NF_MSG(c.meta?.displayId || c.ticketId)));
        else if (nf.has(c.ticketId)) results.push(res(e, 'unknown', `Zoho shows ${fmtMins(actual)} for this ticket on ${c.date}, planned ${fmtMins(c.mins)} — some rows of this ticket could not be selected. Check it in Zoho; do not re-log the whole day.`));
        else if (!actual && !fill.ok) results.push(res(e, 'failed', `${fill.error || 'Zoho rejected the save'} — nothing was saved for this ticket/day.`));
        else if (!actual) results.push(res(e, 'unknown', 'Saved, but it does not show in the Timesheet list yet. Check Zoho before re-logging.'));
        else results.push(res(e, 'unknown', `Zoho shows ${fmtMins(actual)} for this ticket on ${c.date}, expected ${fmtMins(c.mins)}. Check it in Zoho.`));
      });
    }
    return { results, learnedSprints, zohoDays, zohoCells };
  } finally {
    if (tab) { await sleep(600); await chrome.tabs.remove(tab.id).catch(() => {}); }
  }
}

// ── Tickets view helpers ─────────────────────────────────────────────────────
async function checkTickets(tickets) {
  const out = [];
  if (!tickets.length) return { ok: true, results: out };
  let tab;
  try {
    tab = await openTab(itemUrlFrom(tickets[0].ticketUrl));
    await waitForContentScript(tab.id, 20000);
    for (let i = 0; i < tickets.length; i++) {
      const t = tickets[i];
      if (i > 0) { await chrome.tabs.update(tab.id, { url: itemUrlFrom(t.ticketUrl) }); await sleep(1200); await waitForContentScript(tab.id, 20000); }
      let r = await sendToTab(tab.id, { type: 'CHECK_TICKET', ticketId: t.ticketId }, 30000);
      if (r?.status !== 'ok') { // SPA hash routes can stall — retry once on a full reload
        await chrome.tabs.reload(tab.id); await sleep(1500); await waitForContentScript(tab.id, 20000);
        r = await sendToTab(tab.id, { type: 'CHECK_TICKET', ticketId: t.ticketId }, 30000);
      }
      out.push({ id: t.id, ...(r?.ok ? r : { status: 'error', error: r?.error }) });
    }
    return { ok: true, results: out };
  } finally {
    if (tab) await chrome.tabs.remove(tab.id).catch(() => {});
    focusDashboard();
  }
}

async function importHistory(base, days) {
  const url = timesheetUrlFrom(base);
  if (!url) return { ok: false, error: 'Add one ticket first (or paste any Zoho Sprints link) so Punchcard knows your workspace.' };
  let tab;
  try {
    tab = await openTab(url);
    await waitForContentScript(tab.id, 20000);
    const r = await sendToTab(tab.id, { type: 'IMPORT_HISTORY', days: days || 120 }, 240000);
    return r?.ok ? { ...r, base: zohoBaseFrom(base) } : { ok: false, error: r?.error || 'No response from the Zoho tab' };
  } finally {
    if (tab) await chrome.tabs.remove(tab.id).catch(() => {});
    focusDashboard();
  }
}

// v4.0.1: read the sprint board (current sprint unless a board link is given).
async function sprintItems(base, boardUrl) {
  const b = zohoBaseFrom(base || boardUrl);
  const url = boardUrl && /\/board/.test(boardUrl) ? boardUrl : (b ? `https://${b.host}/workspace/${b.workspace}#${b.project}/board` : null);
  if (!url) return { ok: false, error: 'Add one ticket first (or paste your sprint board link) so Punchcard knows your workspace.' };
  let tab;
  try {
    tab = await openTab(url);
    await waitForContentScript(tab.id, 20000);
    const r = await sendToTab(tab.id, { type: 'SPRINT_ITEMS' }, 300000);
    return r?.ok ? { ...r, base: zohoBaseFrom(url) } : { ok: false, error: r?.error || 'No response from the Zoho tab' };
  } finally {
    if (tab) await chrome.tabs.remove(tab.id).catch(() => {});
    focusDashboard();
  }
}
