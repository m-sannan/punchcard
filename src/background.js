const APP_URL = chrome.runtime.getURL('index.html');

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
      mode: 'log',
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
    };
    msg.entries.forEach(e => { rs.entryStatus[e.uiId] = { status: 'pending' }; });
    await setRun(rs);
    sendResponse({ started: true });
    runBatch(msg.entries, rs.mode); // deliberately not awaited — the ack returns immediately
  })();
  return true; // async sendResponse
});

async function runBatch(entries, mode) {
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
      startedAt: rs.startedAt, finishedAt: rs.finishedAt, mode: rs.mode || 'log',
      entryCount: rs.entryCount || results.length,
      ok: results.filter(r => r.status === 'success').length,
      failed: results.filter(r => r.status === 'failed').length,
      locked: results.filter(r => r.status === 'locked').length,
      skipped: results.filter(r => r.status === 'skipped').length,
      recovered: results.filter(r => r.recovered).length,
      crashError: rs.crashError || null,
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
  const verb = 'Logging';
  try {
    await chrome.action.setBadgeBackgroundColor({ color: failed ? '#B45309' : '#1D9E75' });
    await chrome.action.setBadgeText({ text: failed ? String(failed) : '✓' });
  } catch (e) {}
  try {
    chrome.notifications?.create?.({
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon128.png'),
      title: `${verb} run ${rs.crashError ? 'crashed' : 'complete'}`,
      message: rs.crashError
        ? rs.crashError
        : `${ok} logged${failed ? `, ${failed} failed` : ''}`,
    });
  } catch (e) {}
}

function openTab(url) { return new Promise(r => chrome.tabs.create({ url, active: true }, r)); }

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
