// ── Helpers ────────────────────────────────────────────────────
const DAYS = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const MTG_KW = ['standup','call','sync','huddle','review','meeting','1:1','qa','interview','demo','catchup','check-in'];

// ── v4: ticket roles + Product Stage ───────────────────────────
// Every hour lands in one of three places: a ticket you worked on, the Meetings
// bucket, or the Product work bucket. Zoho's weekly grid REQUIRES a Product Stage
// per row, so each ticket carries a default the user picks (never guessed).
const STAGES = ['Pre-Development','Development','Post-Development'];
const ROLES = [
  { id:'work',     label:'Work ticket',  hint:'A specific feature or bug you worked on' },
  { id:'meetings', label:'Meetings',     hint:'Standups, syncs, client calls, 1:1s' },
  { id:'product',  label:'Product work', hint:'Product work not tied to one ticket' },
];
function roleLabel(id) { return (ROLES.find(r=>r.id===id)||ROLES[0]).label; }
function ticketByRole(role) { return S.tickets.find(t=>t.role===role); }
function displayIdOf(tk) { return tk?.displayId || tk?.ticketId || ''; }
// Best-effort role for tickets created before v4 (user can change it in Tickets).
function guessRole(tk) {
  const n = normTitle(`${tk.name||''} ${tk.zohoTitle||''}`);
  if (/meeting/.test(n)) return 'meetings';
  if (/product work/.test(n)) return 'product';
  return 'work';
}

// ── Ticket colors ──────────────────────────────────────────────
// Fixed 6-color palette (no user picker). Each pair is a light background +
// a dark accent that passes contrast on it, tuned to sit alongside the app's
// purple/magenta theme. Tickets get the least-used color automatically.
const TICKET_COLORS = [
  { bg:'#F2ECFD', fg:'#6C3BD4', bd:'#DDD5F8' }, // purple
  { bg:'#FCE8F2', fg:'#C0005A', bd:'#F5C3DC' }, // magenta
  { bg:'#E0F5F1', fg:'#0F766E', bd:'#BEE7DE' }, // teal
  { bg:'#FEF3C7', fg:'#B45309', bd:'#FDE68A' }, // amber
  { bg:'#E3EDFC', fg:'#1D4ED8', bd:'#C9DBF7' }, // blue
  { bg:'#FDEAE0', fg:'#C2410C', bd:'#F8D3BE' }, // coral
];
function tkColor(tk) {
  const idx = Number.isInteger(tk?.colorIdx) ? tk.colorIdx % TICKET_COLORS.length : 0;
  return TICKET_COLORS[idx];
}
function tkColorStyle(tk) {
  const c = tkColor(tk);
  return `background:${c.bg};color:${c.fg};border-color:${c.bd};`;
}
// Least-used color index so a small ticket set spreads across the palette.
function nextColorIdx() {
  const counts = TICKET_COLORS.map(()=>0);
  S.tickets.forEach(t=>{ if (Number.isInteger(t.colorIdx)) counts[t.colorIdx % TICKET_COLORS.length]++; });
  return counts.indexOf(Math.min(...counts));
}

function fmt(mins) {
  mins = Math.max(0, mins||0);
  return `${String(Math.floor(mins/60)).padStart(2,'0')}:${String(mins%60).padStart(2,'0')}`;
}
function toMins(hhmm) {
  const [h,m] = (hhmm||'00:00').split(':').map(Number);
  return (h||0)*60+(m||0);
}
function dateStr(d) {
  // Use local date components — toISOString() converts to UTC first,
  // which can shift the date by ±1 day depending on system timezone offset.
  const y = d.getFullYear();
  const m = String(d.getMonth()+1).padStart(2,'0');
  const day = String(d.getDate()).padStart(2,'0');
  return `${y}-${m}-${day}`;
}
function todayStr() { return dateStr(new Date()); }
function esc(s) {
  return String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}
function getMondayOf(d) {
  const c = new Date(d); const day = c.getDay();
  c.setDate(c.getDate()-(day===0?6:day-1)); c.setHours(0,0,0,0); return c;
}
function getWeekDates(monday) {
  return Array.from({length:5},(_,i)=>{ const d=new Date(monday); d.setDate(d.getDate()+i); return d; });
}
function fmtShort(d) { return `${d.getDate()} ${MONTHS[d.getMonth()]}`; }
function fmtIsoShort(iso) { const [y,m,d] = String(iso).split('-').map(Number); return `${d} ${MONTHS[m-1]}`; }
function uid() { return Math.random().toString(36).slice(2,9); }

// v4.4: every Zoho Sprints data centre, not just sprints.zoho.in
const ZOHO_HOST_RE = /^sprints\.zoho\.(in|com|eu|com\.au|jp|ca|sa)$/;
function parseTicketUrl(raw) {
  const m = String(raw||'').trim().match(/https:\/\/(sprints\.zoho\.[a-z.]+)\/workspace\/([^#]+)#([^/]+)\/itemdetails\/([^/]+)/);
  if (!m || !ZOHO_HOST_RE.test(m[1])) return null;
  return { host:m[1], workspace:m[2], project:m[3], ticketId:m[4], ticketUrl:`https://${m[1]}/workspace/${m[2]}#${m[3]}/itemdetails/${m[4]}/loghours` };
}
// The user's Zoho host / workspace / project, from any ticket or the saved board link.
function zohoHost() {
  const u = (S.tickets||[]).find(t=>t.ticketUrl)?.ticketUrl || S.zohoBase || '';
  const m = String(u).match(/https:\/\/(sprints\.zoho\.[a-z.]+)\//);
  return m && ZOHO_HOST_RE.test(m[1]) ? m[1] : 'sprints.zoho.in';
}
function zohoWs() {
  const u = (S.tickets||[]).find(t=>t.ticketUrl)?.ticketUrl || S.zohoBase || '';
  const m = String(u).match(/\/workspace\/([^#/]+)#([^/]+)\//);
  return m ? { workspace:m[1], project:m[2] } : null;
}

// ── Title → ticket matching (calendar import) ───────────────────
function normTitle(s) { return String(s||'').toLowerCase().trim().replace(/\s+/g,' '); }

// Keyword pool for a ticket: its own name (covers Epics/tickets named after
// the work itself) plus any explicit comma-separated keywords configured for it.
function ticketKeywordPool(tk) {
  const kws = (tk.keywords||'').split(',').map(k=>normTitle(k)).filter(Boolean);
  return [normTitle(tk.name), ...kws].filter(Boolean);
}

// Resolve a calendar event title to a ticket. Priority: remembered past choice
// (titleMemory) > configured keyword/name match > Billable/Non-billable guess.
// matched=false means it's a guess and should be flagged for manual review.
function matchTicketForTitle(title, tickets, titleMemory) {
  const norm = normTitle(title);
  const rememberedId = titleMemory[norm];
  if (rememberedId) {
    const tk = tickets.find(t=>t.id===rememberedId);
    if (tk) return { ticket:tk, matched:true };
  }
  for (const tk of tickets) {
    if (ticketKeywordPool(tk).some(p=>norm.includes(p))) return { ticket:tk, matched:true };
  }
  const isMtg = MTG_KW.some(k=>norm.includes(k));
  // v4: route unmatched events to the right bucket first (Meetings / Product work),
  // then fall back to the old billable/non-billable guess. Still flagged for review.
  const bucket = tickets.find(t=>t.role===(isMtg?'meetings':'product'));
  const fallback = bucket || tickets.find(t=>isMtg?t.billing==='Non-billable':t.billing==='Billable') || tickets[0];
  return { ticket:fallback, matched:false };
}

// Build one calendar-derived entry (shared by single-day and weekly-grouped parsing).
function buildCalendarEntry(s, e, title, tickets, titleMemory) {
  const { ticket:tk, matched } = matchTicketForTitle(title, tickets, titleMemory||{});
  if (!tk) return null;
  const h=Math.floor(s/60), m2=s%60, h2=Math.floor(e/60)%12||12, m3=e%60, ampm=e<720?'AM':'PM';
  return { id:uid(), ticketId:tk.id, duration:fmt(e-s), srcTitle:title, needsReview:!matched,
    note:`${String(h).padStart(2,'0')}:${String(m2).padStart(2,'0')} – ${h2}:${String(m3).padStart(2,'0')} ${ampm} · ${title}` };
}

// Parse calendar text into entries, matching each title to a ticket.
// Flexible calendar-text parser. Handles every paste shape seen so far:
//   1. Same-line:        "9:30–10:20 Daily Standup"          (original format)
//   2. Title-next-line:  "9:30 – 10:20am\nDaily Standup"     (native GCal day/week copy —
//                        attendee/location lines after the title are ignored)
//   3. am/pm markers:    "10:30 – 11am", "1 – 2pm"           (marker on either or both times)
//   4. Hour-only times:  "9 – 10am"
//   5. "to" separator:   "9:30am to 10:20am"
//   6. Day headers:      "Monday, July 6" / "Mon" — events are tagged with their
//      day; pass targetDow to keep only one day's events from a week-view paste.
// Returns { entries, meta:{ dayHeaders, matchedDow, droppedOtherDays } }.
const CAL_TIME_RE = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*(?:[-–—~]|to)\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s+(.*))?$/i;
const CAL_DAY_RE = /^(monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tues?|weds?|thur?s?|fri|sat|sun)\b/i;

function calToMins(h, m, mer) {
  h = parseInt(h); m = parseInt(m||0);
  if (mer) {
    mer = mer.toLowerCase();
    if (mer==='pm' && h<12) h += 12;
    if (mer==='am' && h===12) h = 0;
  }
  return h*60+m;
}

function parseCalendarTextEx(raw, tickets, titleMemory, targetDow) {
  const entries = [];
  const meta = { dayHeaders:new Set(), matchedDow:null, droppedOtherDays:0 };
  let currentDow = null;   // set when a day header line is seen
  let pending = null;      // time range waiting for a title on a following line

  const flush = title => {
    if (!pending) return;
    const { s, e, dow } = pending; pending = null;
    if (targetDow && dow && dow !== targetDow) { meta.droppedOtherDays++; return; }
    const entry = buildCalendarEntry(s, e, (title||'(untitled)').trim(), tickets, titleMemory);
    if (entry) { if (dow) entry.srcDow = dow; entries.push(entry); }
  };

  raw.split('\n').forEach(lineRaw => {
    const line = stripMdNoise(lineRaw);
    if (!line) return;

    const dm = line.match(CAL_DAY_RE);
    // A day header must be the whole word start AND not itself a time line
    if (dm && !CAL_TIME_RE.test(line)) {
      flush(null); // a dangling range before a new day header gets '(untitled)'
      const dowKey = dm[1].toLowerCase();
      currentDow = DAY_HEADER_MAP[dowKey] || (dowKey.startsWith('sat')||dowKey.startsWith('sun') ? 'WKND' : null);
      if (currentDow && currentDow!=='WKND') meta.dayHeaders.add(currentDow);
      return;
    }

    const m = line.match(CAL_TIME_RE);
    if (m) {
      flush(null); // previous range never got a title line
      const [, h1, m1, mer1, h2, m2, mer2, inlineTitle] = m;
      const e = calToMins(h2, m2, mer2 || null);
      let s;
      if (mer1) s = calToMins(h1, m1, mer1);
      else if (mer2) {
        // Only the end has am/pm (GCal style "10:30 – 11am"): assume the same
        // meridiem for the start unless that puts the start after the end.
        const sSame = calToMins(h1, m1, mer2);
        s = sSame < e ? sSame : calToMins(h1, m1, null);
      } else s = calToMins(h1, m1, null);
      let end = e;
      if (end <= s) end += 12*60; // 24h paste crossing noon, e.g. "11:30–1:00"
      pending = { s, e:end, dow: currentDow==='WKND' ? 'WKND' : currentDow };
      if (currentDow==='WKND') { meta.droppedOtherDays++; pending = null; return; }
      if (inlineTitle && inlineTitle.trim()) flush(inlineTitle);
      return;
    }

    // Plain text line: it's the title for a pending range; otherwise it's
    // attendee/location noise under an already-completed event — ignore.
    if (pending) flush(line);
  });
  flush(null);

  if (targetDow && meta.dayHeaders.has(targetDow)) meta.matchedDow = targetDow;
  return { entries, meta };
}

// Back-compat wrapper — existing callers get a plain entries array.
function parseCalendarText(raw, tickets, titleMemory, targetDow) {
  return parseCalendarTextEx(raw, tickets, titleMemory, targetDow).entries;
}

// ── Weekly calendar screenshot import (via an external AI chat, see WEEKLY_IMPORT_PROMPT) ──
// Expects text grouped under Mon/Tue/Wed/Thu/Fri headers, each followed by HH:MM–HH:MM lines.
const DAY_HEADER_MAP = {
  mon:'Mon', monday:'Mon',
  tue:'Tue', tues:'Tue', tuesday:'Tue',
  wed:'Wed', weds:'Wed', wednesday:'Wed',
  thu:'Thu', thur:'Thu', thurs:'Thu', thursday:'Thu',
  fri:'Fri', friday:'Fri',
};

const WEEKLY_IMPORT_PROMPT = `You're looking at a screenshot of a weekly calendar. Extract the events using these exact rules:

- Use a 24-hour clock format for all times (e.g., 15:00–16:30).
- Keep the event title exactly as it appears in the screenshot.
- Completely exclude any event related to: lunch (e.g., "Lunch", "Lunch (hopefully)"), workout time, check-in, day closure, product tech sync, prayer time, focus breaks, and "[No Meetings Block] - Readiness for PM". Do not output these events.
- If an end time is not explicitly written in the text, infer it from the visual size of the calendar block.
- If multiple calls with the exact same person happen consecutively or close together with minimal time difference, combine them into a single time block spanning from the first call's start time to the last call's end time.
- The working day starts at 9 AM — ignore any entries before that.
- List events in chronological order by start time within each day.

Output STRICTLY in this format, nothing else — no preamble, no explanations, no notes about overlapping events:

Mon
HH:MM–HH:MM Event title
HH:MM–HH:MM Event title

Tue
HH:MM–HH:MM Event title

Only include Mon, Tue, Wed, Thu, Fri. Omit a day's header entirely if it has no events after applying the rules above.`;

// Strips common AI-chat markdown noise (bullets, bold wrapping, heading hashes) that
// survives even when the prompt explicitly asks for plain text.
function stripMdNoise(lineRaw) {
  return lineRaw
    .replace(/\*\*/g, '')             // bold wrapping, anywhere on the line — strip first,
                                       // so a bullet-regex below can't misread "**" as a bullet
    .replace(/^[\s>]*[-*•]\s*/, '')   // leading bullet / blockquote markers
    .replace(/^#+\s*/, '')            // markdown headings
    .replace(/^_+|_+$/g, '')          // stray underscore emphasis at line ends
    .trim();
}

function parseWeeklyGroupedText(raw, tickets, titleMemory) {
  const days = { Mon:[], Tue:[], Wed:[], Thu:[], Fri:[] };
  let current = null;
  raw.split('\n').forEach(lineRaw => {
    const line = stripMdNoise(lineRaw);
    if (!line) return;
    const headerKey = line.replace(/:$/,'').toLowerCase();
    if (DAY_HEADER_MAP[headerKey]) { current = DAY_HEADER_MAP[headerKey]; return; }
    if (!current) return;
    const m = line.match(/^(\d{1,2}):(\d{2})\s*[-–—]\s*(\d{1,2}):(\d{2})\s+(.+)$/);
    if (!m) return;
    const s = parseInt(m[1])*60+parseInt(m[2]);
    let e = parseInt(m[3])*60+parseInt(m[4]);
    if (e<=s) e+=12*60;
    const entry = buildCalendarEntry(s, e, m[5].trim(), tickets, titleMemory);
    if (entry) days[current].push(entry);
  });
  return days;
}

// Ticket ids that appear more than once among a day/template's entries.
function dupTicketIds(entries) {
  // v4.2: several entries on one ticket in a day are a deliberate breakdown (each is logged as its own row)
  return new Set();
}
function dupTicketIdsLegacy(entries) {
  const counts = {};
  (entries||[]).forEach(e=>{ if (e.ticketId) counts[e.ticketId] = (counts[e.ticketId]||0)+1; });
  return new Set(Object.keys(counts).filter(id=>counts[id]>1));
}

// Where a ticket is still referenced, so deleting it can be a warned, informed choice
// instead of silently orphaning entries in day data / templates / week templates.
function ticketUsageSummary(ticketId) {
  let dayEntries = 0;
  Object.values(S.dayData).forEach(day => {
    dayEntries += (day.entries||[]).filter(e=>e.ticketId===ticketId).length;
  });
  const templateNames = S.templates
    .filter(t=>t.entries.some(e=>e.ticketId===ticketId))
    .map(t=>t.name);
  const weekTemplateNames = S.weekTemplates
    .filter(w=>WEEK_TMPL_DAYS.some(dow=>(w.days[dow]||[]).some(e=>e.ticketId===ticketId)))
    .map(w=>w.name);
  return { dayEntries, templateNames, weekTemplateNames };
}

// Called when the user manually assigns/reassigns a ticket on a calendar-derived
// entry — remembers the choice so the same calendar title auto-maps next time.
function confirmEntryTicket(entry, ticketId) {
  entry.ticketId = ticketId;
  if (entry.srcTitle) {
    S.titleMemory[normTitle(entry.srcTitle)] = ticketId;
  }
  entry.needsReview = false;
  save();
}

// ── State ──────────────────────────────────────────────────────
const S = {
  view: 'week',
  weekMonday: getMondayOf(new Date()),
  expandedDays: {},
  futureIncluded: {},
  editUnlocked: {},        // day keys the user explicitly unlocked for editing after script-log
  queueApproved: {},       // v4.3: week Monday -> true (approved for the backfill queue)
  queueStatus: {},         // v4.3: week Monday -> { status: complete|short|failed|retry, days, sent, failed, moved }
  queueN: 4,               // v4.3: weeks per queue run
  queueFrom: '',           // v4.4: backfill from this date (default 1 Jan this year)
  queueTmpl: '',           // v4.4: week template used to fill empty weeks
  queueBiweekly: false,    // v4.4: include "every other week" template entries when filling
  dayData: {},
  tickets: [],
  templates: [],           // [{id,name,entries:[{id,ticketId,duration,note}]}]
  expandedTemplates: {},   // template id -> bool
  tmplCalOpen: {},         // template id -> bool (paste panel)
  weekTemplates: [],       // [{id,name,days:{Mon:[...],Tue:[...],Wed:[...],Thu:[...],Fri:[...]}}]
  expandedWeekTemplates: {}, // week template id -> bool
  weekTmplApplyId: '',     // week template currently selected in the Week view's apply picker
  weeklyImportOpen: false, // whether the "build from pasted calendar text" panel is showing
  applyPickerOpen: {},     // day key -> bool (which-template picker)
  titleMemory: {},         // normalized calendar title -> ticketId (learned mappings)
  newName: '', newBilling: 'Billable', newUrl: '', newKeywords: '',
  newTicketDraftFor: null, // entry.id currently showing the inline "new ticket" form, or null
  newTicketDraft: { name:'', billing:'Billable', url:'' },
  calPreview: {},          // day key -> { entries, checked:{entryId:bool}, templateId } — transient, not persisted
  logging: false, logDone: false, logItems: [],
  runState: null,          // mirror of chrome.storage runState (background-owned run)
  engine: 'grid',          // v4: 'grid' = Zoho "Add Weekly Logs" grid · 'classic' = per-ticket Log Hours modal
  zohoUserName: '',        // v4: your name as Zoho prints it in the Timesheet list (read-back filter)
  zohoBase: '',            // v4: any Zoho Sprints URL of your workspace (import needs one when no ticket exists)
  newRole: 'work', newStage: '',
  ticketChecking: false, importing: false, picking: false,
};

// ── Storage ────────────────────────────────────────────────────
async function loadState() {
  return new Promise(resolve => {
    chrome.storage.local.get(['tickets','templates','template','dayData','titleMemory','weekTemplates','runState','onboarded','engine','zohoUserName','zohoBase','queueApproved','queueStatus','queueN','queueFrom','queueTmpl','queueBiweekly','seenVersion'], d => {
      S.seenVersion = d.seenVersion || '';
      S.queueApproved = d.queueApproved || {}; S.queueStatus = d.queueStatus || {}; S.queueN = d.queueN || 4;
      S.queueFrom = d.queueFrom || `${new Date().getFullYear()}-01-01`; S.queueTmpl = d.queueTmpl || ''; S.queueBiweekly = !!d.queueBiweekly;
      S.engine = d.engine === 'classic' ? 'classic' : 'grid';
      S.zohoUserName = d.zohoUserName || '';
      S.zohoBase = d.zohoBase || '';
      S.tickets = d.tickets || [];
      S.onboarded = !!d.onboarded;
      S.dayData = d.dayData || {};
      S.titleMemory = d.titleMemory || {};
      S.weekTemplates = d.weekTemplates || [];
      S.runState = d.runState || null;
      // v4.2.3 repair: 4.2.2 locked a day when every entry SENT in a run succeeded,
      // even if that run covered only part of the day (e.g. a "Retry failed" run).
      // Re-check the last run: plan-imported days it locked without confirming
      // every entry are unlocked again. Confirmed entries get inZoho=true.
      if (!d.fix423) {
        const rr = (S.runState && !S.runState.active && S.runState.results) || [];
        const dates = [...new Set(rr.filter(r=>r.date).map(r=>r.date))];
        const ok = new Set(rr.filter(r=>r.status==='success'||r.status==='locked').map(r=>r.uiId));
        dates.forEach(date=>{
          const day = S.dayData[date];
          if (!day?.zohoLogged) return;
          const timed = (day.entries||[]).filter(e=>toMins(e.duration)>0);
          if (!timed.length || !timed.every(e=>e.fromPlan)) return;
          timed.forEach(e=>{ if (ok.has(e.id)) e.inZoho = true; });
          if (!timed.every(e=>e.inZoho)) { day.zohoLogged = false; S.repaired423 = (S.repaired423||[]).concat(date); }
        });
        chrome.storage.local.set({ dayData: S.dayData, fix423: true });
      }
      // Backfill colorIdx on tickets created before the color system existed
      let colored = false;
      S.tickets.forEach(t=>{
        if (!Number.isInteger(t.colorIdx)) { t.colorIdx = nextColorIdx(); colored = true; }
      });
      // v4 migration: every ticket gets a role, a (possibly empty) stage and a health record
      S.tickets.forEach(t=>{
        if (!t.role) { t.role = guessRole(t); colored = true; }
        if (t.stage === undefined) { t.stage = ''; colored = true; }
        if (!t.health) { t.health = { status:'unchecked' }; colored = true; }
      });
      if (colored) chrome.storage.local.set({ tickets: S.tickets });
      // Migrate old single-template format to new named-templates format
      if (d.templates && d.templates.length) {
        S.templates = d.templates;
      } else if (d.template && d.template.length) {
        S.templates = [{ id:uid(), name:'My template', entries:d.template.map(t=>({id:uid(),ticketId:t.ticketId,duration:t.duration,note:t.note||''})) }];
      } else {
        S.templates = [];
      }
      resolve();
    });
  });
}
function save() { chrome.storage.local.set({ tickets:S.tickets, templates:S.templates, dayData:S.dayData, titleMemory:S.titleMemory, weekTemplates:S.weekTemplates, onboarded:S.onboarded, engine:S.engine, zohoUserName:S.zohoUserName, zohoBase:S.zohoBase }); }

// One run-payload entry. Grid mode needs the extra fields (stage, sprint, ids).
function runEntry(e, key, tk) {
  return { uiId:e.id, date:key, ticketUrl:tk.ticketUrl, ticketId:tk.ticketId, duration:e.duration, billing:tk.billing,
    description:e.note||tk.name, stage:tk.stage||'', sprint:tk.sprint||'', displayId:tk.displayId||'', ticketName:tk.name };
}

// ── v4.2.3: per-entry proof + honest run summaries ─────────────
// An entry gets inZoho=true once a run confirms Zoho holds it (sent now, or
// already there). A day is locked ("Logged by script") only when EVERY entry
// with time on that day is inZoho — never because a partial run succeeded.
function summarizeResults(items) {
  const c = { sent:0, inZoho:0, failed:0, locked:0, skipped:0, unknown:0 };
  (items||[]).forEach(r=>{
    if (r.status==='success') { if (r.recovered) c.inZoho++; else c.sent++; }
    else if (r.status==='failed') c.failed++;
    else if (r.status==='locked') c.locked++;
    else if (r.status==='skipped') c.skipped++;
    else c.unknown++;
  });
  return c;
}
function resultSummaryText(items) {
  if (!(items||[]).length) return 'Nothing logged';
  const c = summarizeResults(items);
  const dry = (items||[]).filter(r=>r.dryRun).length;
  if (dry || (items||[]).some(r=>/^Preflight/.test(r.error||''))) {
    const q = [`Dry run: ${dry} passed`];
    if (c.failed) q.push(`${c.failed} failed`);
    if (c.inZoho) q.push(`${c.inZoho} already in Zoho`);
    if (c.unknown) q.push(`${c.unknown} to check`);
    q.push('nothing saved');
    return q.join(' · ');
  }
  const p = [`${c.sent} sent`];
  if (c.inZoho) p.push(`${c.inZoho} already in Zoho`);
  if (c.locked) p.push(`${c.locked} already locked`);
  if (c.failed) p.push(`${c.failed} failed`);
  if (c.unknown) p.push(`${c.unknown} to check`);
  if (c.skipped) p.push(`${c.skipped} skipped`);
  return p.join(' · ');
}
function applyResultsToDays(results, zohoDays) {
  const touched = new Set();
  (results||[]).forEach(r=>{
    if (!r.date) return;
    touched.add(r.date);
    if (!r.uiId || (r.status!=='success' && r.status!=='locked')) return;
    const e = S.dayData[r.date]?.entries?.find(x=>x.id===r.uiId);
    if (e) e.inZoho = true;
  });
  const lockedDays = [], openDays = [];
  touched.forEach(date=>{
    const day = S.dayData[date]; if (!day) return;
    const timed = (day.entries||[]).filter(e=>toMins(e.duration)>0);
    const planned = timed.reduce((s,e)=>s+toMins(e.duration),0);
    // v4.2.7: also require Zoho's read-back day total to cover the planned hours
    const short = zohoDays && zohoDays[date] != null && zohoDays[date] < planned;
    if (timed.length && timed.every(e=>e.inZoho) && !short) { day.zohoLogged = true; delete S.editUnlocked[date]; lockedDays.push(date); }
    else openDays.push(date);
  });
  return { lockedDays, openDays };
}
// Every entry in the run's week(s) that Zoho doesn't hold yet: failed, never
// sent, or left out of a partial run. Background dedupe skips cells already in Zoho.
function missingEntriesForRun(items) {
  const mons = [...new Set((items||[]).filter(r=>r.date).map(r=>dateStr(getMondayOf(new Date(r.date+'T00:00:00')))))].sort();
  const entries = [], skipped = [], dates = [];
  mons.forEach(mon=>{
    getWeekDates(new Date(mon+'T00:00:00')).forEach(d=>{
      const key = dateStr(d), day = S.dayData[key];
      if (!day || day.off || day.skip || day.manualLogged || day.zohoLogged) return;
      if (getDayStatus(d)==='future' && !S.futureIncluded[key]) return;
      dates.push(d);
      (day.entries||[]).forEach(e=>{
        if (!toMins(e.duration) || e.inZoho) return;
        const tk = S.tickets.find(t=>t.id===e.ticketId);
        if (!tk?.ticketUrl) { skipped.push({ date:key, description:e.note||'(no ticket)', status:'skipped', error:'Ticket no longer exists — reassign it in the Weekly Log, then log again.' }); return; }
        entries.push(runEntry(e, key, tk));
      });
    });
  });
  return { mons, entries, skipped, dates };
}
async function rerunMissing() {
  if (S.runState?.active) { showToast('A logging run is already in progress'); return; }
  const { mons, entries, skipped, dates } = missingEntriesForRun(S.logItems);
  const reviewCount = unresolvedReviewCount(dates);
  if (reviewCount > 0) { showToast(`${reviewCount} entr${reviewCount===1?'y':'ies'} still need a ticket confirmed — resolve the "New · review" tags first`); return; }
  if (!entries.length) { showToast('Nothing missing — every entry in this week is confirmed in Zoho'); return; }
  if (mons.length) S.weekMonday = new Date(mons[0]+'T00:00:00');
  if (S.engine === 'grid') { openWeekPreview(entries, skipped); return; }
  const res = await chrome.runtime.sendMessage({ type:'START_LOGGING', entries, skipped });
  if (!res?.started) { showToast(res?.reason || 'Could not start the run'); return; }
  showToast(`Logging ${entries.length} missing entr${entries.length===1?'y':'ies'} in the background`);
  switchView('week');
}

function ensureDay(key) {
  if (!S.dayData[key]) S.dayData[key] = { off:false, reason:'', entries:[] };
  return S.dayData[key];
}

// Apply a specific template's entries to a day (replace or append)
function applyNamedTemplate(key, templateId, mode) {
  const day = ensureDay(key);
  const tmpl = S.templates.find(t=>t.id===templateId);
  if (!tmpl) return;
  const newEntries = tmpl.entries.map(t=>({ id:uid(), ticketId:t.ticketId, duration:t.duration, note:t.note||'', srcTitle:t.srcTitle, needsReview:!!t.needsReview }));
  if (mode === 'append') day.entries.push(...newEntries);
  else day.entries = newEntries; // replace
  save();
}

const WEEK_TMPL_DAYS = ['Mon','Tue','Wed','Thu','Fri'];

// Apply a weekly template to the currently displayed Mon–Fri week.
// "Every other week" entries are included/excluded based on a one-time
// per-application choice, not computed date math — the user just says
// whether this particular week is one where those entries occur.
function applyWeekTemplate(weekTemplateId) {
  const wt = S.weekTemplates.find(w=>w.id===weekTemplateId);
  if (!wt) return;

  const hasBiweekly = WEEK_TMPL_DAYS.some(dow => (wt.days[dow]||[]).some(e=>e.biweekly));
  const includeBiweekly = hasBiweekly
    ? confirm('This template has "every other week" entries.\n\nDo they apply this week?\n\nOK = Yes, include them\nCancel = No, skip them this week')
    : false;

  const dates = getWeekDates(S.weekMonday);
  const targets = [];
  dates.forEach((d,i) => {
    const key = dateStr(d);
    const day = ensureDay(key);
    const isSpecial = day.off || day.skip || day.manualLogged;
    const locked = day.zohoLogged && !S.editUnlocked[key];
    if (isSpecial || locked) return;
    targets.push({ key, day, dow: WEEK_TMPL_DAYS[i] });
  });
  if (!targets.length) { showToast('No editable days this week to apply to'); return; }

  const anyHasEntries = targets.some(t=>t.day.entries.length);
  const mode = anyHasEntries
    ? (confirm('Some days this week already have entries.\n\nOK = Replace them with this template\nCancel = Add on top of existing entries') ? 'replace' : 'append')
    : 'replace';

  targets.forEach(({day, dow}) => {
    const src = (wt.days[dow]||[]).filter(e => !e.biweekly || includeBiweekly);
    const newEntries = src.map(e=>({ id:uid(), ticketId:e.ticketId, duration:e.duration, note:e.note||'', srcTitle:e.srcTitle, needsReview:!!e.needsReview }));
    if (mode==='append') day.entries.push(...newEntries);
    else day.entries = newEntries;
  });
  save();
  renderWeek();
  showToast(`Applied "${wt.name}" to ${targets.length} day${targets.length===1?'':'s'}`);
}

function dayTotal(key) {
  const d = S.dayData[key]; if (!d||d.off) return 0;
  return d.entries.reduce((s,e)=>s+toMins(e.duration),0);
}
function getDayStatus(date) {
  const key=dateStr(date), today=todayStr(), d=S.dayData[key];
  if (d?.off) return 'off';
  if (d?.skip) return 'skip';
  if (d?.manualLogged) return 'manual';
  if (d?.zohoLogged) return 'logged';
  if (key>today) return 'future';
  if (key===today) return 'today';
  return dayTotal(key)>=480?'logged':'needs';
}

// ── Routing ────────────────────────────────────────────────────
function switchView(v) {
  S.view = v;
  document.querySelectorAll('.view').forEach(el=>el.classList.remove('active'));
  document.querySelectorAll('.snav').forEach(b=>{ b.classList.toggle('active', b.dataset.view===v); });
  document.getElementById(`view-${v}`).classList.add('active');
  if (v==='week')     renderWeek();
  if (v==='template') renderTemplate();
  if (v==='weektmpl') renderWeekTemplateView();
  if (v==='settings') renderSettings();
  if (v==='overview') renderOverview();
  if (v==='queue')    renderQueue();
}
document.querySelectorAll('.snav').forEach(btn => { btn.onclick = () => switchView(btn.dataset.view); });

// ── Shared floating-portal infrastructure ───────────────────────
// Both the day-status menu and the duration quick-pick need to render outside
// any ancestor with overflow:hidden (e.g. .day-card, which clips content to its
// rounded corners) and outside the scrolling .main-panel. A position:fixed
// element appended straight to <body> and positioned via getBoundingClientRect
// sidesteps both problems.
function positionFloating(el, anchorEl, { align='right', minWidth=150 } = {}) {
  const r = anchorEl.getBoundingClientRect();
  el.style.minWidth = minWidth + 'px';
  el.style.top = (r.bottom + 4) + 'px';
  if (align === 'left') {
    el.style.left = r.left + 'px';
    el.style.right = 'auto';
  } else {
    let left = r.right - Math.max(minWidth, el.offsetWidth || minWidth);
    if (left < 8) left = 8;
    el.style.left = left + 'px';
  }
}

const dayMenuPortal = document.createElement('div');
dayMenuPortal.className = 'day-menu-portal';
document.body.appendChild(dayMenuPortal);

function openDayMenu(key, day, isSpecial, btn) {
  const isOff = !!day.off, isSkipped = !!day.skip, isManual = !!day.manualLogged;
  const isScript = !!day.zohoLogged;
  dayMenuPortal.innerHTML = `
    <button data-act="working"${!isSpecial&&!isScript?' class="cur"':''}>Working day</button>
    <button data-act="leave"${isOff?' class="cur"':''}>Mark leave</button>
    <button data-act="skip"${isSkipped?' class="cur"':''}>Skip for now</button>
    <button data-act="manual"${isManual?' class="cur"':''}>Logged manually</button>
    <button data-act="script"${isScript?' class="cur"':''}>Logged by script</button>
  `;
  dayMenuPortal.querySelectorAll('button').forEach(b=>{
    b.onclick = e => {
      e.stopPropagation();
      const act = b.dataset.act;
      // Dropping a synced flag by a stray menu click would silently reopen a
      // day that's already in Zoho — make that explicit.
      if (day.zohoLogged && act!=='script') {
        if (!confirm('This day is marked as already logged to Zoho. Un-mark it? (It will become editable and re-loggable — risk of duplicates if the entries are really in Zoho.)')) {
          dayMenuPortal.classList.remove('open');
          return;
        }
        day.zohoLogged = false;
        delete S.editUnlocked[key];
      }
      day.off=false; day.reason=''; day.skip=false; day.manualLogged=false;
      if (act==='leave')  { const r=prompt('Mark as? (Holiday / Leave / Other)')||'Leave'; day.off=true; day.reason=r; }
      if (act==='skip')   { day.skip=true; }
      if (act==='manual') { day.manualLogged=true; }
      if (act==='script') { day.zohoLogged=true; delete S.editUnlocked[key]; }
      save();
      dayMenuPortal.classList.remove('open');
      renderWeek();
    };
  });
  positionFloating(dayMenuPortal, btn, { align:'right', minWidth:150 });
  dayMenuPortal.classList.add('open');
}

// Duration quick-pick — 15-minute-increment shortcuts for any .entry-dur field,
// additive to (not a replacement for) typing a value directly.
const DUR_QUICK_MINUTES = [15,30,45,60,75,90];
const durQuickPick = document.createElement('div');
durQuickPick.className = 'dur-quickpick';
durQuickPick.innerHTML = DUR_QUICK_MINUTES.map(m=>`<button class="dur-pill" data-m="${m}" type="button">${fmt(m)}</button>`).join('');
document.body.appendChild(durQuickPick);
let durQuickPickTarget = null;

document.addEventListener('focusin', e => {
  if (e.target.matches('.entry-dur')) {
    durQuickPickTarget = e.target;
    durQuickPick.querySelectorAll('.dur-pill').forEach(p=>{
      p.classList.toggle('cur', p.dataset.m && fmt(parseInt(p.dataset.m,10))===e.target.value);
    });
    positionFloating(durQuickPick, e.target, { align:'left', minWidth: Math.max(e.target.offsetWidth, 176) });
    durQuickPick.classList.add('open');
  }
});
// mousedown (not click) + preventDefault keeps focus on the input so its own
// onblur commit-handler still fires normally when we call .blur() below —
// no duplicate save logic needed here.
durQuickPick.addEventListener('mousedown', e => {
  const pill = e.target.closest('.dur-pill');
  if (!pill || !durQuickPickTarget) return;
  e.preventDefault();
  durQuickPickTarget.value = fmt(parseInt(pill.dataset.m, 10));
  durQuickPickTarget.blur();
  durQuickPick.classList.remove('open');
});
document.addEventListener('focusout', e => {
  if (e.target.matches('.entry-dur')) {
    setTimeout(()=>{ if (!durQuickPick.matches(':hover')) durQuickPick.classList.remove('open'); }, 120);
  }
});

// Close either floating portal on outside click, or when the day list scrolls
// out from under a now-stale fixed position.
document.addEventListener('click', e => {
  if (!e.target.closest('.day-menu-wrap') && !e.target.closest('.day-menu-portal')) {
    dayMenuPortal.classList.remove('open');
  }
  if (!e.target.closest('.entry-dur') && !e.target.closest('.dur-quickpick')) {
    durQuickPick.classList.remove('open');
  }
});
document.querySelector('.main-panel')?.addEventListener('scroll', () => {
  dayMenuPortal.classList.remove('open');
  durQuickPick.classList.remove('open');
});

// Shared: build a ticket <select> for an entry row. Always offers "+ New ticket…"
// so an unrecognized calendar entry can get a brand-new ticket without leaving the row.
function ticketSelectHtml(selectedId) {
  const newOpt = `<option value="__new__">+ New ticket…</option>`;
  const opts = S.tickets.map(tk =>
    `<option value="${tk.id}" ${tk.id===selectedId?'selected':''}>${esc(tk.name)}</option>`
  ).join('');
  // If the entry points at a ticket that no longer exists, show that honestly instead
  // of letting the browser silently default to displaying the first real ticket.
  const isOrphaned = selectedId && !S.tickets.some(tk=>tk.id===selectedId);
  const unknownOpt = isOrphaned ? `<option value="${esc(selectedId)}" selected disabled>⚠ Unknown ticket</option>` : '';
  const selTk = S.tickets.find(tk=>tk.id===selectedId);
  const style = selTk ? tkColorStyle(selTk) : '';
  return `<select class="ticket-select" style="${style}">${unknownOpt}${opts}${newOpt}</select>`;
}

// ── Inline "create new ticket" form shown on an entry row ────────
function newTicketFormHtml() {
  const d = S.newTicketDraft;
  const p = parseTicketUrl(d.url);
  let parsedMsg = '';
  if (p) parsedMsg = `<span style="color:var(--green)">✓ Ticket: ${esc(p.ticketId)} · Workspace: ${esc(p.workspace)}</span>`;
  else if (d.url.trim()) parsedMsg = `<span style="color:var(--mag)">✗ Could not parse — paste the full ticket URL</span>`;
  return `
    <div class="new-ticket-form">
      <input class="form-inp ntf-name" placeholder="Ticket display name" value="${esc(d.name)}">
      <div class="billing-toggle">
        <button type="button" class="billing-opt ntf-bill ${d.billing==='Billable'?'active-bill':''}" data-billing="Billable">Billable</button>
        <button type="button" class="billing-opt ntf-bill ${d.billing==='Non-billable'?'active-nonbill':''}" data-billing="Non-billable">Non-billable</button>
      </div>
      <input class="form-inp ntf-url" placeholder="https://sprints.zoho.com/workspace/…" value="${esc(d.url)}">
      <div class="ntf-parsed">${parsedMsg}</div>
      <div class="ntf-actions">
        <button class="btn-tmpl-cancel ntf-cancel">Cancel</button>
        <button class="btn-tmpl-parse ntf-save">Create & assign</button>
      </div>
    </div>
  `;
}

// Wires a freshly-inserted new-ticket-form element for a given entry.
// onDone() is called after the ticket is created/assigned or the form is cancelled.
function wireNewTicketForm(formEl, entry, onDone) {
  const nameInp = formEl.querySelector('.ntf-name');
  const urlInp = formEl.querySelector('.ntf-url');
  nameInp.oninput = e => { S.newTicketDraft.name = e.target.value; };
  urlInp.oninput = e => {
    S.newTicketDraft.url = e.target.value;
    const p = parseTicketUrl(e.target.value);
    formEl.querySelector('.ntf-parsed').innerHTML = p
      ? `<span style="color:var(--green)">✓ Ticket: ${esc(p.ticketId)} · Workspace: ${esc(p.workspace)}</span>`
      : (e.target.value.trim() ? `<span style="color:var(--mag)">✗ Could not parse — paste the full ticket URL</span>` : '');
  };
  formEl.querySelectorAll('.ntf-bill').forEach(btn => {
    btn.onclick = () => {
      S.newTicketDraft.billing = btn.dataset.billing;
      formEl.querySelectorAll('.ntf-bill').forEach(b=>b.classList.remove('active-bill','active-nonbill'));
      btn.classList.add(btn.dataset.billing==='Billable'?'active-bill':'active-nonbill');
    };
  });
  formEl.querySelector('.ntf-cancel').onclick = () => {
    S.newTicketDraftFor = null;
    onDone();
  };
  formEl.querySelector('.ntf-save').onclick = () => {
    const name = S.newTicketDraft.name.trim();
    if (!name) { showToast('Enter a display name'); return; }
    const p = parseTicketUrl(S.newTicketDraft.url);
    if (!p) { showToast('Enter a valid Zoho ticket URL'); return; }
    const newTicket = { id:uid(), name, billing:S.newTicketDraft.billing, url:S.newTicketDraft.url,
      ticketUrl:p.ticketUrl, ticketId:p.ticketId, keywords:entry.srcTitle||'', colorIdx:nextColorIdx() };
    S.tickets.push(newTicket);
    confirmEntryTicket(entry, newTicket.id);
    S.newTicketDraftFor = null;
    save();
    onDone();
    showToast(`Ticket "${name}" created and assigned`);
  };
}

// Short label for the day status menu button
function statusLabel(day) {
  if (day.off) return 'Leave';
  if (day.skip) return 'Skipped';
  if (day.manualLogged) return 'Manual';
  if (day.zohoLogged) return 'Logged';
  return 'Working';
}

// ── Week view ─────────────────────────────────────────────────
// Entries whose ticket assignment is an unconfirmed guess (see matchTicketForTitle's
// fallback) must be resolved before they're allowed to reach Zoho. A silent guess here
// is exactly how entries meant for one ticket ended up logged against a different one —
// the fallback is a binary billable/non-billable coin-flip and cannot route correctly
// once there are more than two tickets, or even reliably with exactly two.
function unresolvedReviewCount(dates) {
  let count = 0;
  dates.forEach(d=>{
    const key = dateStr(d), day = S.dayData[key];
    if (!day || day.off || day.skip || day.manualLogged) return;
    if (day.zohoLogged && !S.editUnlocked[key]) return;
    const status = getDayStatus(d);
    if (status==='future' && !S.futureIncluded[key]) return;
    day.entries.forEach(e=>{
      if (!toMins(e.duration)) return;
      if (e.needsReview) count++;
    });
  });
  return count;
}

// ── First-run onboarding checklist ──────────────────────────────
// Shown at the top of the Weekly Log until the member has done the three
// things that make the extension useful: a ticket, a filled day, a logged
// run. Steps tick off live from real state (no separate wizard state to
// drift). Auto-dismisses permanently when all three are done; the ×
// dismisses early. New team installs land here with zero data.
function onboardingSteps() {
  const hasTicket = S.tickets.length > 0;
  const hasEntries = Object.values(S.dayData).some(d => (d.entries||[]).some(e=>toMins(e.duration)));
  const hasLogged = Object.values(S.dayData).some(d => d.zohoLogged || d.manualLogged);
  return [
    { done: hasTicket,  title: 'Set up your tickets',  sub: 'Tickets → Import from my Zoho history, then pick a Product Stage for each', act: 'tickets' },
    { done: hasEntries, title: 'Fill a day with entries', sub: 'Add entries manually, apply a template, or 📅 Import calendar (copy the AI prompt there)', act: 'expand' },
    { done: hasLogged,  title: 'Log your week to Zoho',  sub: 'One click — the run continues even if you close this tab', act: null },
  ];
}

function onboardingHtml() {
  if (S.onboarded) return '';
  const steps = onboardingSteps();
  if (steps.every(s=>s.done)) { S.onboarded = true; save(); return ''; }
  return `
    <div class="onboard-card" id="onboard-card">
      <div class="onboard-head">
        <div>
          <div class="onboard-title">Welcome to Punchcard 👋</div>
          <div class="onboard-sub">Three steps and your week logs itself.</div>
        </div>
        <button class="onboard-x" id="onboard-dismiss" title="Dismiss — you can figure it out">×</button>
      </div>
      ${steps.map((s,i)=>`
        <div class="onboard-step${s.done?' done':''}" ${s.act?`data-act="${s.act}"`:''}>
          <span class="onboard-tick">${s.done?'✓':i+1}</span>
          <div><div class="onboard-step-title">${s.title}</div><div class="onboard-step-sub">${s.sub}</div></div>
        </div>`).join('')}
    </div>`;
}

function wireOnboarding() {
  const card = document.getElementById('onboard-card');
  if (!card) return;
  document.getElementById('onboard-dismiss').onclick = () => { S.onboarded = true; save(); renderWeek(); };
  card.querySelectorAll('.onboard-step[data-act]').forEach(el=>{
    el.onclick = () => {
      if (el.dataset.act === 'tickets') switchView('settings');
      if (el.dataset.act === 'expand') {
        const todayKey = todayStr();
        S.expandedDays[todayKey] = true;
        renderWeek();
        document.querySelector(`.day-card[data-key="${todayKey}"]`)?.scrollIntoView({behavior:'smooth', block:'center'});
      }
    };
  });
}

// v4: until the three buckets + stages are set up, say exactly what's missing.
function v4SetupNudgeHtml() {
  if (S.engine !== 'grid' || !S.tickets.length) return '';
  const sum = setupSummary();
  const todo = [];
  if (!sum.meet || !sum.prod) todo.push('set your Meetings and Product work buckets');
  if (sum.noStage.length) todo.push(`pick a Product Stage for ${sum.noStage.length} ticket${sum.noStage.length===1?'':'s'}`);
  if (sum.bad.length) todo.push(`fix ${sum.bad.length} ticket${sum.bad.length===1?'':'s'} not found in Zoho`);
  if (!todo.length) return '';
  return `<div class="v4-nudge"><div><b>Punchcard 4.0 logs a whole week in one Zoho save.</b> To finish setup, ${todo.join(', ')}. <span>Pick from my sprint (in Tickets) does most of it.</span></div><button id="v4-nudge-go">Open Tickets →</button></div>`;
}

function renderWeek() {
  const view = document.getElementById('view-week');
  const dates = getWeekDates(S.weekMonday);
  const weekEnd = dates[4];
  const isCurrentWeek = dateStr(S.weekMonday)===dateStr(getMondayOf(new Date()));

  const active = dates.filter(d=>!S.dayData[dateStr(d)]?.off);
  const totalMins = dates.reduce((s,d)=>s+dayTotal(dateStr(d)),0);
  const targetMins = active.length*480;
  const pct = targetMins>0?Math.min(100,Math.round(totalMins/targetMins*100)):0;
  const reviewCount = unresolvedReviewCount(dates);

  view.innerHTML = `
    ${onboardingHtml()}
    ${v4SetupNudgeHtml()}
    <div class="view-header">
      <div class="view-header-left">
        <div class="eyebrow">Weekly Log</div>
        <div class="view-title">${fmtShort(S.weekMonday)} – ${fmtShort(weekEnd)} ${S.weekMonday.getFullYear()}</div>
      </div>
      <div class="week-nav">
        <button class="nav-pill" id="btn-prev">← Prev</button>
        <button class="nav-pill active" id="btn-this">This week</button>
        <button class="nav-pill" id="btn-next" ${isCurrentWeek?'disabled':''}>Next →</button>
        <input type="week" class="nav-pill week-jump" id="week-jump" value="${isoWeekStr(S.weekMonday)}" max="${isoWeekStr(new Date())}" title="Jump to any week">
        <button class="nav-pill" id="btn-next-pending" title="Jump to the next week that still needs hours">Next pending ⇥</button>
        <button class="nav-pill" id="btn-import-plan" title="Load drafted weeks from the Punchcard brain">⬆ Import plan</button>
      </div>
    </div>

    <div class="stats-strip">
      <div class="stat-card"><div class="stat-lbl">Logged</div><div class="stat-val" style="color:var(--green)">${fmt(totalMins)}</div></div>
      <div class="stat-card"><div class="stat-lbl">Target</div><div class="stat-val" style="color:var(--purple)">${fmt(targetMins)}</div></div>
      <div class="stat-card prog-card"><div class="stat-lbl">Progress</div><div class="stat-val" style="color:var(--mag)">${pct}%</div></div>
      <div class="stat-card"><div class="stat-lbl">Active Days</div><div class="stat-val" style="color:var(--purple)">${active.length} <span style="font-size:16px;font-weight:500;color:var(--text-mu)">/ 5</span></div></div>
    </div>

    <div class="prog-wrap">
      <div class="prog-track"><div class="prog-fill" style="width:${pct}%"></div></div>
      <div class="prog-labels"><span>Week progress toward target</span><span>${fmt(totalMins)} / ${fmt(targetMins)}</span></div>
    </div>

    ${S.weekTemplates.length ? `
      <div class="week-tmpl-apply-row">
        <span>Apply week template:</span>
        <select id="week-tmpl-select">
          ${S.weekTemplates.map(w=>`<option value="${w.id}" ${S.weekTmplApplyId===w.id?'selected':''}>${esc(w.name)}</option>`).join('')}
        </select>
        <button id="btn-apply-week-tmpl">Apply to this week →</button>
      </div>` : ''}

    <div class="days-list" id="days-list"></div>

    ${reviewCount ? `
      <div class="review-block-banner">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>
        <span>${reviewCount} entr${reviewCount===1?'y has':'ies have'} an unconfirmed ticket guess ("New · review") this week. Confirm or reassign each one before logging — an unresolved guess is exactly how entries land on the wrong ticket.</span>
      </div>` : ''}

    <div class="cta-wrap" style="gap:10px">
      <button class="btn-cta" id="btn-log-week">${S.engine==='grid'?'Review &amp; log week →':'Log week to Zoho →'}</button>
      <button class="btn-cta btn-cta-ghost" id="btn-mark-week-logged" title="Mark every remaining working day this week as already logged to Zoho — for weeks you logged outside the extension">✓ Mark week as logged</button>
    </div>
  `;

  dates.forEach(d=>renderDayCard(d));
  wireOnboarding();
  document.getElementById('v4-nudge-go')?.addEventListener('click', ()=>switchView('settings'));

  document.getElementById('btn-prev').onclick = ()=>{ S.weekMonday=new Date(S.weekMonday); S.weekMonday.setDate(S.weekMonday.getDate()-7); S.expandedDays={}; renderWeek(); };
  document.getElementById('btn-next').onclick = ()=>{ if(!isCurrentWeek){S.weekMonday=new Date(S.weekMonday); S.weekMonday.setDate(S.weekMonday.getDate()+7); S.expandedDays={}; renderWeek();} };
  document.getElementById('btn-this').onclick = ()=>{ S.weekMonday=getMondayOf(new Date()); S.expandedDays={}; renderWeek(); };
  document.getElementById('week-jump').onchange = e => { const m = mondayFromIsoWeek(e.target.value); if (m && m <= new Date()) gotoWeek(m); };
  document.getElementById('btn-next-pending').onclick = () => { const m = nextPendingWeek(S.weekMonday); if (m) gotoWeek(m); else showToast('No pending weeks. Everything is logged or off.'); };
  document.getElementById('btn-import-plan').onclick = pickPlanFile;
  document.getElementById('btn-log-week').onclick = startLogging;
  const markBtn = document.getElementById('btn-mark-week-logged');
  markBtn.onclick = markWeekLogged;
  markBtn.disabled = !!S.runState?.active;

  const weekTmplSel = document.getElementById('week-tmpl-select');
  if (weekTmplSel) {
    if (!S.weekTmplApplyId) S.weekTmplApplyId = S.weekTemplates[0]?.id||'';
    weekTmplSel.onchange = e => { S.weekTmplApplyId = e.target.value; };
    document.getElementById('btn-apply-week-tmpl').onclick = () => applyWeekTemplate(weekTmplSel.value);
  }

  const hasEntries = dates.some(d=>{
    const k=dateStr(d), day=S.dayData[k];
    const isIncluded = getDayStatus(d)!=='future' || S.futureIncluded[k];
    return day&&!day.off&&!day.skip&&!day.manualLogged&&day.entries.length&&isIncluded;
  });
  const logBtn = document.getElementById('btn-log-week');
  const runActive = !!S.runState?.active;
  logBtn.disabled = !hasEntries||!S.tickets.length||reviewCount>0||runActive;
  if (runActive) logBtn.textContent = 'Logging run in progress…';
  if (reviewCount>0) logBtn.title = `Resolve ${reviewCount} unconfirmed ticket assignment${reviewCount===1?'':'s'} first`;
}

function renderDayCard(date) {
  const key = dateStr(date);
  const day = ensureDay(key);
  const status = getDayStatus(date);
  const isExpanded = !!S.expandedDays[key];
  const isFuture = status==='future';
  const scriptLogged = !!day.zohoLogged;
  const isSkipped = !!day.skip;
  const isManual = !!day.manualLogged;
  const isOff = !!day.off;
  const isSpecial = isOff || isSkipped || isManual; // states that hide entries + progress
  const unlocked = !!S.editUnlocked[key];
  const total = dayTotal(key);
  const pct = Math.min(100, Math.round(total/480*100));
  const isIncluded = S.futureIncluded[key];
  const hasDup = !isSpecial && dupTicketIds(day.entries).size>0;

  const BADGE = {
    logged: scriptLogged
      ? `<span class="status-badge badge-logged">✓ Logged by script</span>`
      : `<span class="status-badge badge-logged">✓ Logged</span>`,
    needs:  `<span class="status-badge badge-needs">⚠ Needs update</span>`,
    today:  `<span class="status-badge badge-today">Today</span>`,
    future: `<span class="status-badge badge-future">Future</span>`,
    off:    `<span class="status-badge badge-off">${esc(day.reason||'Leave')}</span>`,
    skip:   `<span class="status-badge badge-skip">↷ Skipped</span>`,
    manual: `<span class="status-badge badge-manual">✓ Logged manually</span>`,
  };

  const progColor = status==='logged'?'var(--green)':status==='needs'?'var(--amber)':'var(--purple)';
  const totalColor = total>=480?'complete':total>0?'partial':'empty';

  const card = document.createElement('div');
  card.className = `day-card s-${status}${isExpanded?' expanded':''}`;
  card.dataset.key = key;

  // Body content depends on script-logged + unlocked state
  let bodyInner = '';
  if (isFuture) {
    bodyInner += `
      <div class="future-notice">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>
        <span>This is a future day. Tick the checkbox in the header to include it in the Zoho log.</span>
      </div>`;
  }

  if (scriptLogged && !unlocked) {
    // Soft-lock: show entries read-only + Edit anyway
    bodyInner += `
      <div class="logged-notice">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20 6L9 17l-5-5"/></svg>
        <span>These logs were pushed to Zoho by the extension. To change them, edit or delete them in Zoho first, then use “Edit anyway” to avoid duplicates.</span>
      </div>
      <div id="entries-${key}" class="entries-readonly"></div>
      <div class="action-row">
        <button class="act-btn act-btn-edit" data-key="${key}">✎ Edit anyway</button>
      </div>`;
  } else {
    bodyInner += `<div id="entries-${key}"></div>
      <div class="action-row">
        <button class="act-btn act-btn-add" data-key="${key}">+ Add entry</button>
        <button class="act-btn act-btn-cal" data-key="${key}">📅 Import calendar</button>
        <button class="act-btn act-btn-tmpl" data-key="${key}">↺ Apply template</button>
      </div>
      <div class="tmpl-picker" id="tmplpick-${key}"></div>
      <div class="cal-panel${S.calPreview[key]?' open':''}" id="cal-${key}">${calPanelInnerHtml(key)}</div>`;
  }

  card.innerHTML = `
    <div class="day-header" id="dh-${key}">
      ${isFuture?`<input type="checkbox" class="future-cb" ${isIncluded?'checked':''} title="Include this day in the log">`:'' }
      <span class="day-dow">${DAYS[date.getDay()]}</span>
      <span class="day-date">${date.getDate()} ${MONTHS[date.getMonth()]}</span>
      ${BADGE[status]}
      ${!isSpecial&&!isFuture?`
        ${hasDup?`<span class="dup-flag" title="The same ticket appears more than once today">⚠ dup</span>`:''}
        <div class="mini-prog"><div class="mini-prog-fill" style="background:${progColor};width:${pct}%"></div></div>
        <span class="day-total ${totalColor}">${fmt(total)}</span>
      `:''}
      <div class="day-menu-wrap">
        <button class="btn-day-menu" title="Day status">${statusLabel(day)} ▾</button>
      </div>
      <svg class="chevron" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"/></svg>
    </div>
    <div class="day-body" id="db-${key}">${bodyInner}</div>
  `;

  document.getElementById('days-list').appendChild(card);
  renderDayEntries(key, scriptLogged && !unlocked);
  if (!scriptLogged || unlocked) wireCalPanel(key);

  // Header click — expand/collapse
  document.getElementById(`dh-${key}`).onclick = e => {
    if (e.target.closest('.day-menu-wrap')||e.target.classList.contains('future-cb')) return;
    if (isSpecial) return; // special-state days have nothing to expand
    S.expandedDays[key] = !S.expandedDays[key];
    if (S.expandedDays[key] && !day.entries.length && !scriptLogged) {
      if (S.templates.length===1) applyNamedTemplate(key, S.templates[0].id, 'replace');
      if(isFuture) S.futureIncluded[key]=true;
    }
    renderWeek();
  };

  const cb = card.querySelector('.future-cb');
  if (cb) cb.onchange = e=>{ e.stopPropagation(); S.futureIncluded[key]=e.target.checked; renderWeek(); };

  // Status menu — rendered into a shared portal (see openDayMenu) so it isn't
  // clipped by .day-card's overflow:hidden, which rounds the card's corners.
  const menuBtn = card.querySelector('.btn-day-menu');
  menuBtn.onclick = e => { e.stopPropagation(); openDayMenu(key, day, isSpecial, menuBtn); };

  // Edit anyway (unlock a script-logged day)
  const editBtn = card.querySelector('.act-btn-edit');
  if (editBtn) editBtn.onclick = () => { S.editUnlocked[key]=true; renderWeek(); };

  // Add / calendar / template only exist when editable
  const addBtn = card.querySelector('.act-btn-add');
  if (addBtn) addBtn.onclick = () => {
    const tk = S.tickets[0];
    day.entries.push({ id:uid(), ticketId:tk?.id||'', duration:'01:00', note:'' });
    save(); renderDayEntries(key, false); updateDayTotals(key);
  };

  const calBtn = card.querySelector('.act-btn-cal');
  if (calBtn) calBtn.onclick = () => document.getElementById(`cal-${key}`).classList.toggle('open');

  // Apply template — opens picker of named templates
  const tmplBtn = card.querySelector('.act-btn-tmpl');
  if (tmplBtn) tmplBtn.onclick = () => renderTemplatePicker(key);

}

// Template picker shown when "Apply template" clicked
function renderTemplatePicker(key) {
  const cont = document.getElementById(`tmplpick-${key}`);
  if (!cont) return;
  if (cont.classList.contains('open')) { cont.classList.remove('open'); cont.innerHTML=''; return; }

  if (!S.templates.length) {
    cont.classList.add('open');
    cont.innerHTML = `<div class="tmpl-pick-empty">No templates yet. Create one in the Daily Template tab.</div>`;
    return;
  }
  cont.classList.add('open');
  cont.innerHTML = `
    <div class="tmpl-pick-title">Apply which template?</div>
    <div class="tmpl-pick-list">
      ${S.templates.map(t=>`
        <button class="tmpl-pick-btn" data-tid="${t.id}">
          ${esc(t.name)} <span class="tmpl-pick-count">${t.entries.length} entr${t.entries.length===1?'y':'ies'}</span>
        </button>
      `).join('')}
    </div>
  `;
  cont.querySelectorAll('.tmpl-pick-btn').forEach(btn=>{
    btn.onclick = () => {
      const tid = btn.dataset.tid;
      const day = ensureDay(key);
      if (day.entries.length) {
        // Ask each time: replace or append
        const choice = confirm('This day already has entries.\n\nOK = Replace them with this template\nCancel = Add template on top of existing entries');
        applyNamedTemplate(key, tid, choice ? 'replace' : 'append');
      } else {
        applyNamedTemplate(key, tid, 'replace');
      }
      cont.classList.remove('open'); cont.innerHTML='';
      renderDayEntries(key, false); updateDayTotals(key); renderWeek();
    };
  });
}

// Shared markup for the "guessed ticket, needs review" pill shown on an entry row
function reviewTagHtml() {
  return `<button class="review-tag" title="Couldn't match this calendar title to a ticket — pick the right one above, or click to confirm the guess">New · review</button>`;
}

// ── Calendar import panel (Week view) — parse, then review one-time vs template ──
// Preview state lives in S.calPreview[key] so it survives a full day-card re-render.
function calPanelInnerHtml(key) {
  const preview = S.calPreview[key];
  if (!preview) {
    return `
      <div class="cal-hint">Paste time blocks: <code>9:30–10:20 Daily Standup</code></div>
      <textarea class="cal-ta" id="calta-${key}" placeholder="9:30–10:20 Daily Standup&#10;11:00–13:00 PRD work - Pharmacy"></textarea>
      <button class="btn-parse" data-key="${key}">Parse & add entries →</button>
    `;
  }
  const rows = preview.entries.map(pe => {
    const tk = S.tickets.find(t=>t.id===pe.ticketId);
    const isBill = tk?.billing==='Billable';
    return `
      <div class="cal-preview-row">
        <label class="cal-preview-check">
          <input type="checkbox" class="cal-preview-cb" data-pid="${pe.id}" ${preview.checked[pe.id]?'checked':''} ${S.templates.length?'':'disabled'}>
          <span>Save to template</span>
        </label>
        <span class="ticket-badge ${isBill?'tb-bill':'tb-nonbill'}">${esc(tk?.name||'Unknown')}</span>
        <span class="entry-dur-ro">${esc(pe.duration)}</span>
        <span class="entry-note-ro">${esc(pe.note)}</span>
      </div>`;
  }).join('');
  const tmplPicker = S.templates.length ? `
    <div class="cal-preview-tmpl-row">
      <span>Template for checked entries:</span>
      <select class="cal-preview-tmpl-select">
        ${S.templates.map(t=>`<option value="${t.id}" ${preview.templateId===t.id?'selected':''}>${esc(t.name)}</option>`).join('')}
      </select>
    </div>` : `<div class="cal-hint">No templates yet — create one in the Daily Template tab to save recurring entries there.</div>`;

  return `
    <div class="cal-hint">Tick "Save to template" for recurring entries — everything else logs today only (one-time).</div>
    <div class="cal-preview-list">${rows}</div>
    ${tmplPicker}
    <div class="ntf-actions">
      <button class="btn-tmpl-cancel cal-preview-cancel">Cancel</button>
      <button class="btn-tmpl-parse cal-preview-confirm">Add ${preview.entries.length} entr${preview.entries.length===1?'y':'ies'} →</button>
    </div>
  `;
}

function refreshCalPanel(key) {
  const panel = document.getElementById(`cal-${key}`);
  if (!panel) return;
  panel.innerHTML = calPanelInnerHtml(key);
  wireCalPanel(key);
}

function wireCalPanel(key) {
  const panel = document.getElementById(`cal-${key}`);
  if (!panel) return;
  const preview = S.calPreview[key];

  if (!preview) {
    const parseBtn = panel.querySelector('.btn-parse');
    if (parseBtn) parseBtn.onclick = () => {
      const raw = document.getElementById(`calta-${key}`).value;
      const dow = DAYS[new Date(key+'T00:00:00').getDay()];
      const { entries: parsed, meta } = parseCalendarTextEx(raw, S.tickets, S.titleMemory, dow);
      if (!parsed.length) {
        showToast(meta.droppedOtherDays
          ? `Found events, but none under ${dow} — this looks like a week-view paste for other days`
          : 'No time blocks found — check format');
        return;
      }
      if (meta.droppedOtherDays) showToast(`Week-view paste detected — imported ${dow} only (${meta.droppedOtherDays} events on other days ignored)`);
      S.calPreview[key] = { entries:parsed, checked:{}, templateId: S.templates[0]?.id||'' };
      refreshCalPanel(key);
    };
    return;
  }

  panel.querySelectorAll('.cal-preview-cb').forEach(cb => {
    cb.onchange = e => { preview.checked[cb.dataset.pid] = e.target.checked; };
  });
  const tmplSel = panel.querySelector('.cal-preview-tmpl-select');
  if (tmplSel) tmplSel.onchange = e => { preview.templateId = e.target.value; };

  panel.querySelector('.cal-preview-cancel').onclick = () => {
    delete S.calPreview[key];
    refreshCalPanel(key);
  };
  panel.querySelector('.cal-preview-confirm').onclick = () => {
    const day = ensureDay(key);
    const checkedEntries = preview.entries.filter(pe=>preview.checked[pe.id]);
    day.entries.push(...preview.entries);
    if (checkedEntries.length && preview.templateId) {
      const tmpl = S.templates.find(t=>t.id===preview.templateId);
      if (tmpl) tmpl.entries.push(...checkedEntries.map(pe=>(
        { id:uid(), ticketId:pe.ticketId, duration:pe.duration, note:pe.note, srcTitle:pe.srcTitle, needsReview:pe.needsReview }
      )));
    }
    const addedCount = preview.entries.length;
    delete S.calPreview[key];
    save();
    renderDayEntries(key, false); updateDayTotals(key);
    document.getElementById(`cal-${key}`).classList.remove('open');
    refreshCalPanel(key);
    showToast(`Added ${addedCount} entr${addedCount===1?'y':'ies'}${checkedEntries.length?`, ${checkedEntries.length} saved to template`:''}`);
  };
}

function renderDayEntries(key, readonly) {
  const cont = document.getElementById(`entries-${key}`);
  if (!cont) return;
  const day = S.dayData[key];
  if (!day||!day.entries.length) { cont.innerHTML = readonly?'<div class="entry-empty">No entries.</div>':''; return; }

  const dupSet = dupTicketIds(day.entries);
  cont.innerHTML = '';
  day.entries.forEach((entry, idx) => {
    const tk = S.tickets.find(t=>t.id===entry.ticketId);
    const isBill = tk?.billing==='Billable';
    const isDup = dupSet.has(entry.ticketId);
    const row = document.createElement('div');
    row.className = `entry-row${isDup?' entry-dup':''}`;
    row.dataset.eid = entry.id; // lets the run-status listener decorate this exact row live
    if (isDup) row.title = 'This ticket already has another entry logged today';

    if (readonly) {
      row.innerHTML = `
        <span class="ticket-badge" style="${tk?tkColorStyle(tk):''}">${esc(tk?.name||'Unknown')}</span>
        <span class="entry-dur-ro">${esc(entry.duration)}</span>
        <span class="entry-note-ro">${esc(entry.note||'—')}</span>
      `;
      cont.appendChild(row);
      return;
    }

    row.innerHTML = `
      ${ticketSelectHtml(entry.ticketId)}
      ${entry.needsReview?reviewTagHtml():''}
      <input class="entry-dur" value="${esc(entry.duration)}" maxlength="5">
      <input class="entry-note" placeholder="Note…" value="${esc(entry.note||'')}">
      <button class="btn-remove-entry">×</button>
    `;
    // Ticket dropdown — manually assigning a ticket to a review entry confirms + remembers it
    const sel = row.querySelector('.ticket-select');
    if (sel) sel.onchange = e => {
      if (e.target.value === '__new__') {
        S.newTicketDraft = { name: day.entries[idx].srcTitle||'', billing:'Billable', url:'' };
        S.newTicketDraftFor = day.entries[idx].id;
        renderDayEntries(key, false); updateDayTotals(key);
        return;
      }
      confirmEntryTicket(day.entries[idx], e.target.value);
      renderDayEntries(key, false); updateDayTotals(key);
    };
    // Clicking the review tag confirms the guessed ticket as-is
    const tag = row.querySelector('.review-tag');
    if (tag) tag.onclick = () => {
      confirmEntryTicket(day.entries[idx], day.entries[idx].ticketId);
      renderDayEntries(key, false); updateDayTotals(key);
    };
    // Duration
    row.querySelector('.entry-dur').onblur = e => {
      const m = e.target.value.match(/^(\d{1,2}):(\d{2})$/);
      if (m) { day.entries[idx].duration=fmt(parseInt(m[1])*60+parseInt(m[2])); save(); }
      e.target.value = day.entries[idx].duration;
      updateDayTotals(key);
    };
    row.querySelector('.entry-note').oninput = e => { day.entries[idx].note=e.target.value; save(); };
    row.querySelector('.btn-remove-entry').onclick = () => {
      day.entries.splice(idx,1); save(); renderDayEntries(key, false); updateDayTotals(key);
    };
    cont.appendChild(row);

    if (S.newTicketDraftFor === entry.id) {
      const formRow = document.createElement('div');
      formRow.innerHTML = newTicketFormHtml();
      const formEl = formRow.firstElementChild;
      cont.appendChild(formEl);
      wireNewTicketForm(formEl, entry, () => { renderDayEntries(key, false); updateDayTotals(key); });
    }
  });
  if (typeof applyRunStatusesToDom === 'function') applyRunStatusesToDom();
}

function updateDayTotals(key) {
  const totalEl = document.querySelector(`[data-key="${key}"] .day-total`);
  if (totalEl) {
    const t = dayTotal(key);
    totalEl.textContent = fmt(t);
    totalEl.className = `day-total ${t>=480?'complete':t>0?'partial':'empty'}`;
  }
  const fill = document.querySelector(`[data-key="${key}"] .mini-prog-fill`);
  if (fill) fill.style.width = Math.min(100,Math.round(dayTotal(key)/480*100))+'%';

  // Duplicate-ticket badge in the day header — only relevant when the header shows a total at all
  const day = S.dayData[key];
  const header = document.getElementById(`dh-${key}`);
  const miniProg = header?.querySelector('.mini-prog');
  if (header && miniProg) {
    const hasDup = dupTicketIds(day?.entries).size>0;
    let flag = header.querySelector('.dup-flag');
    if (hasDup && !flag) {
      flag = document.createElement('span');
      flag.className = 'dup-flag';
      flag.title = 'The same ticket appears more than once today';
      flag.textContent = '⚠ dup';
      header.insertBefore(flag, miniProg);
    } else if (!hasDup && flag) {
      flag.remove();
    }
  }
}

// ── Template view (multiple named templates) ───────────────────
function renderTemplate() {
  const view = document.getElementById('view-template');
  view.innerHTML = `
    <div class="view-header">
      <div class="view-header-left">
        <div class="eyebrow">Configuration</div>
        <div class="view-title">Daily templates</div>
        <div class="view-desc">Create reusable day templates. Apply any of them to a day in the Weekly Log.</div>
      </div>
      <button class="btn-save-tmpl" id="btn-new-tmpl">+ New template</button>
    </div>
    <div id="templates-list"></div>
    ${!S.tickets.length?`<div class="tmpl-info">⚠ Add tickets first in the Tickets tab — templates need tickets to tag entries to.</div>`:''}
  `;
  renderTemplatesList();
  document.getElementById('btn-new-tmpl').onclick = () => {
    const name = prompt('Template name (e.g. "Standup day", "Sprint planning")') || 'Untitled template';
    const t = { id:uid(), name, entries:[] };
    S.templates.push(t); S.expandedTemplates[t.id]=true; save(); renderTemplate();
  };
}

function renderTemplatesList() {
  const cont = document.getElementById('templates-list');
  if (!cont) return;
  if (!S.templates.length) {
    cont.innerHTML = `<div class="tmpl-info">No templates yet. Click “+ New template” to create your first one — for example a “Standup day” with your usual meetings and PRD blocks.</div>`;
    return;
  }
  cont.innerHTML = '';
  S.templates.forEach((tmpl, tIdx) => {
    const expanded = !!S.expandedTemplates[tmpl.id];
    const totalMins = tmpl.entries.reduce((s,e)=>s+toMins(e.duration),0);
    const block = document.createElement('div');
    block.className = `tmpl-block${expanded?' expanded':''}`;
    block.innerHTML = `
      <div class="tmpl-block-head" data-tid="${tmpl.id}">
        <span class="tmpl-block-name">${esc(tmpl.name)}</span>
        <span class="tmpl-block-meta">${tmpl.entries.length} entr${tmpl.entries.length===1?'y':'ies'} · ${fmt(totalMins)}</span>
        <button class="tmpl-rename" data-tid="${tmpl.id}" title="Rename">✎</button>
        <button class="tmpl-delete" data-tid="${tmpl.id}" title="Delete">🗑</button>
        <svg class="chevron" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"/></svg>
      </div>
      <div class="tmpl-block-body">
        <div class="tmpl-entries" id="tentries-${tmpl.id}"></div>
        <div class="action-row">
          <button class="act-btn act-btn-add" data-tid="${tmpl.id}">+ Add entry</button>
          <button class="act-btn act-btn-cal" data-tid="${tmpl.id}">📅 Paste calendar</button>
        </div>
        <div class="cal-panel" id="tcal-${tmpl.id}">
          <div class="cal-hint">Paste time blocks: <code>9:30–10:20 Daily Standup</code></div>
          <textarea class="cal-ta" id="tcalta-${tmpl.id}" placeholder="9:30–10:20 Daily Standup&#10;11:00–13:00 PRD work"></textarea>
          <button class="btn-parse" data-tid="${tmpl.id}">Parse & add →</button>
        </div>
      </div>
    `;
    cont.appendChild(block);
    renderTmplEntries(tmpl.id);

    block.querySelector('.tmpl-block-head').onclick = e => {
      if (e.target.closest('.tmpl-rename')||e.target.closest('.tmpl-delete')) return;
      S.expandedTemplates[tmpl.id] = !S.expandedTemplates[tmpl.id]; renderTemplate();
    };
    block.querySelector('.tmpl-rename').onclick = () => {
      const n = prompt('Rename template', tmpl.name); if (n){ tmpl.name=n; save(); renderTemplate(); }
    };
    block.querySelector('.tmpl-delete').onclick = () => {
      if (confirm(`Delete template "${tmpl.name}"?`)) { S.templates.splice(tIdx,1); save(); renderTemplate(); }
    };
    block.querySelector('.act-btn-add').onclick = () => {
      const tk = S.tickets[0];
      tmpl.entries.push({ id:uid(), ticketId:tk?.id||'', duration:'01:00', note:'' });
      save(); renderTmplEntries(tmpl.id);
    };
    block.querySelector('.act-btn-cal').onclick = () => document.getElementById(`tcal-${tmpl.id}`).classList.toggle('open');
    block.querySelector('.btn-parse').onclick = () => {
      const raw = document.getElementById(`tcalta-${tmpl.id}`).value;
      const parsed = parseCalendarText(raw, S.tickets, S.titleMemory);
      if (!parsed.length) { showToast('No time blocks found — check format'); return; }
      tmpl.entries.push(...parsed); save(); renderTmplEntries(tmpl.id);
      document.getElementById(`tcal-${tmpl.id}`).classList.remove('open');
      showToast(`Added ${parsed.length} entr${parsed.length===1?'y':'ies'}`);
    };
  });
}

function renderTmplEntries(templateId) {
  const cont = document.getElementById(`tentries-${templateId}`);
  if (!cont) return;
  const tmpl = S.templates.find(t=>t.id===templateId);
  if (!tmpl) return;
  cont.innerHTML='';
  if (!tmpl.entries.length) {
    cont.innerHTML='<div class="entry-empty">No entries yet — add one or paste a calendar.</div>';
    return;
  }
  const dupSet = dupTicketIds(tmpl.entries);
  tmpl.entries.forEach((entry,idx)=>{
    const isDup = dupSet.has(entry.ticketId);
    const row = document.createElement('div');
    row.className = `entry-row${isDup?' entry-dup':''}`;
    if (isDup) row.title = 'This ticket already has another entry in this template';
    row.innerHTML = `
      ${ticketSelectHtml(entry.ticketId)}
      ${entry.needsReview?reviewTagHtml():''}
      <input class="entry-dur" value="${esc(entry.duration)}" maxlength="5">
      <input class="entry-note" placeholder="Note…" value="${esc(entry.note||'')}">
      <button class="btn-remove-entry">×</button>
    `;
    const sel = row.querySelector('.ticket-select');
    if (sel) sel.onchange = e => {
      if (e.target.value === '__new__') {
        S.newTicketDraft = { name: tmpl.entries[idx].srcTitle||'', billing:'Billable', url:'' };
        S.newTicketDraftFor = tmpl.entries[idx].id;
        renderTmplEntries(templateId);
        return;
      }
      confirmEntryTicket(tmpl.entries[idx], e.target.value); renderTmplEntries(templateId);
    };
    const tag = row.querySelector('.review-tag');
    if (tag) tag.onclick = () => { confirmEntryTicket(tmpl.entries[idx], tmpl.entries[idx].ticketId); renderTmplEntries(templateId); };
    row.querySelector('.entry-dur').onblur = e => {
      const m = e.target.value.match(/^(\d{1,2}):(\d{2})$/);
      if (m) { tmpl.entries[idx].duration=fmt(parseInt(m[1])*60+parseInt(m[2])); save(); }
      e.target.value = tmpl.entries[idx].duration;
    };
    row.querySelector('.entry-note').oninput = e => { tmpl.entries[idx].note=e.target.value; save(); };
    row.querySelector('.btn-remove-entry').onclick = () => { tmpl.entries.splice(idx,1); save(); renderTmplEntries(templateId); };
    cont.appendChild(row);

    if (S.newTicketDraftFor === entry.id) {
      const formRow = document.createElement('div');
      formRow.innerHTML = newTicketFormHtml();
      const formEl = formRow.firstElementChild;
      cont.appendChild(formEl);
      wireNewTicketForm(formEl, entry, () => renderTmplEntries(templateId));
    }
  });
}

// ── Week Template view (Mon–Fri patterns, applied to a whole week) ────
const WEEK_TMPL_DAY_LABELS = { Mon:'Monday', Tue:'Tuesday', Wed:'Wednesday', Thu:'Thursday', Fri:'Friday' };

function renderWeekTemplateView() {
  const view = document.getElementById('view-weektmpl');
  view.innerHTML = `
    <div class="view-header">
      <div class="view-header-left">
        <div class="eyebrow">Configuration</div>
        <div class="view-title">Weekly templates</div>
        <div class="view-desc">Build a Mon–Fri pattern to apply to a whole week at once from the Weekly Log tab. Mark an entry "Biweekly" for fortnightly items — you'll be asked whether they apply each time you apply the template.</div>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <button class="btn-save-tmpl" id="btn-new-week-tmpl">+ New week template</button>
        <button class="btn-save-tmpl" id="btn-new-week-tmpl-img" style="background:var(--bg-tint-mid);color:var(--purple)">🖼 New from calendar screenshot</button>
      </div>
    </div>
    <div id="weekly-import-panel"></div>
    <div id="week-templates-list"></div>
    ${!S.tickets.length?`<div class="tmpl-info">⚠ Add tickets first in the Tickets tab — templates need tickets to tag entries to.</div>`:''}
  `;
  renderWeekTemplatesList();
  renderWeeklyImportPanel();
  document.getElementById('btn-new-week-tmpl').onclick = () => {
    const name = prompt('Week template name (e.g. "Sprint week", "Normal week")') || 'Untitled week template';
    const wt = { id:uid(), name, days:{Mon:[],Tue:[],Wed:[],Thu:[],Fri:[]} };
    S.weekTemplates.push(wt); S.expandedWeekTemplates[wt.id]=true; save(); renderWeekTemplateView();
  };
  document.getElementById('btn-new-week-tmpl-img').onclick = () => {
    S.weeklyImportOpen = !S.weeklyImportOpen;
    renderWeeklyImportPanel();
  };
}

// Build a whole new week template from calendar text extracted (by an external AI
// chat, using WEEKLY_IMPORT_PROMPT) from a screenshot. No API key / network call —
// the extraction happens outside the extension; this just parses the pasted result.
function renderWeeklyImportPanel() {
  const cont = document.getElementById('weekly-import-panel');
  if (!cont) return;
  if (!S.weeklyImportOpen) { cont.innerHTML = ''; return; }

  cont.innerHTML = `
    <div class="weekly-import-panel">
      <div class="cal-hint">
        1. Share your weekly calendar screenshot with Claude (or another AI chat) along with the prompt below.<br>
        2. Paste its reply into the box beneath.
      </div>
      <textarea class="cal-ta wi-prompt" readonly rows="4">${esc(WEEKLY_IMPORT_PROMPT)}</textarea>
      <button class="btn-tmpl-cancel" id="btn-copy-wi-prompt">📋 Copy prompt</button>
      <div class="form-field" style="margin:10px 0 0">
        <div class="form-label">Monday of this week</div>
        <input type="date" class="form-inp" id="wi-monday" value="${esc(dateStr(S.weekMonday))}">
      </div>
      <div class="form-field" style="margin-bottom:0">
        <div class="form-label">Paste the extracted calendar text here</div>
        <textarea class="cal-ta" id="wi-text" rows="8" placeholder="Mon&#10;09:30–10:20 Daily Standup&#10;&#10;Tue&#10;09:00–09:30 Sync"></textarea>
      </div>
      <div class="ntf-actions" style="margin-top:10px">
        <button class="btn-tmpl-cancel" id="btn-wi-cancel">Cancel</button>
        <button class="btn-tmpl-parse" id="btn-wi-build">Build week template →</button>
      </div>
    </div>
  `;

  document.getElementById('btn-copy-wi-prompt').onclick = async () => {
    try { await navigator.clipboard.writeText(WEEKLY_IMPORT_PROMPT); showToast('Prompt copied'); }
    catch(err) { showToast('Could not copy automatically — select the text above and copy it manually'); }
  };
  document.getElementById('btn-wi-cancel').onclick = () => { S.weeklyImportOpen = false; renderWeeklyImportPanel(); };
  document.getElementById('btn-wi-build').onclick = () => {
    const mondayStr = document.getElementById('wi-monday').value;
    const raw = document.getElementById('wi-text').value;
    if (!mondayStr) { showToast('Pick the Monday date for this week'); return; }
    if (!raw.trim()) { showToast('Paste the extracted calendar text first'); return; }

    const monday = new Date(mondayStr+'T00:00:00');
    const friday = new Date(monday); friday.setDate(friday.getDate()+4);
    const days = parseWeeklyGroupedText(raw, S.tickets, S.titleMemory);
    const totalCount = WEEK_TMPL_DAYS.reduce((s,dow)=>s+days[dow].length,0);
    if (!totalCount) { showToast('No events found — check the pasted text format'); return; }

    const name = `Week from_${fmtShort(monday)}_${fmtShort(friday)}`;
    const wt = { id:uid(), name, days };
    S.weekTemplates.push(wt);
    S.expandedWeekTemplates[wt.id] = true;
    S.weeklyImportOpen = false;
    save();
    renderWeekTemplateView();
    showToast(`Created "${name}" with ${totalCount} entr${totalCount===1?'y':'ies'}`);
  };
}

function renderWeekTemplatesList() {
  const cont = document.getElementById('week-templates-list');
  if (!cont) return;
  if (!S.weekTemplates.length) {
    cont.innerHTML = `<div class="tmpl-info">No week templates yet. Click "+ New week template" to build a Mon–Fri pattern.</div>`;
    return;
  }
  cont.innerHTML = '';
  S.weekTemplates.forEach((wt, wIdx) => {
    const expanded = !!S.expandedWeekTemplates[wt.id];
    const totalEntries = WEEK_TMPL_DAYS.reduce((s,dow)=>s+(wt.days[dow]||[]).length,0);
    const block = document.createElement('div');
    block.className = `tmpl-block${expanded?' expanded':''}`;
    block.innerHTML = `
      <div class="tmpl-block-head" data-wid="${wt.id}">
        <span class="tmpl-block-name">${esc(wt.name)}</span>
        <span class="tmpl-block-meta">${totalEntries} entr${totalEntries===1?'y':'ies'}</span>
        <button class="tmpl-rename" data-wid="${wt.id}" title="Rename">✎</button>
        <button class="tmpl-delete" data-wid="${wt.id}" title="Delete">🗑</button>
        <svg class="chevron" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"/></svg>
      </div>
      <div class="tmpl-block-body">
        <div class="week-tmpl-days" id="wtdays-${wt.id}"></div>
      </div>
    `;
    cont.appendChild(block);
    renderWeekTmplDaySections(wt.id);

    block.querySelector('.tmpl-block-head').onclick = e => {
      if (e.target.closest('.tmpl-rename')||e.target.closest('.tmpl-delete')) return;
      S.expandedWeekTemplates[wt.id] = !S.expandedWeekTemplates[wt.id]; renderWeekTemplateView();
    };
    block.querySelector('.tmpl-rename').onclick = () => {
      const n = prompt('Rename week template', wt.name); if (n){ wt.name=n; save(); renderWeekTemplateView(); }
    };
    block.querySelector('.tmpl-delete').onclick = () => {
      if (confirm(`Delete week template "${wt.name}"?`)) {
        S.weekTemplates.splice(wIdx,1);
        if (S.weekTmplApplyId === wt.id) S.weekTmplApplyId = ''; // don't leave the apply-picker pointing at a deleted template
        save(); renderWeekTemplateView();
      }
    };
  });
}

function renderWeekTmplDaySections(weekTemplateId) {
  const cont = document.getElementById(`wtdays-${weekTemplateId}`);
  if (!cont) return;
  const wt = S.weekTemplates.find(w=>w.id===weekTemplateId);
  if (!wt) return;

  cont.innerHTML = WEEK_TMPL_DAYS.map(dow => `
    <div class="week-tmpl-day">
      <div class="week-tmpl-day-head">${WEEK_TMPL_DAY_LABELS[dow]}</div>
      <div class="week-tmpl-day-entries" id="wtentries-${weekTemplateId}-${dow}"></div>
      <div class="action-row">
        <button class="act-btn act-btn-add" data-dow="${dow}">+ Add entry</button>
        <button class="act-btn act-btn-cal" data-dow="${dow}">📅 Paste calendar</button>
      </div>
      <div class="cal-panel" id="wtcal-${weekTemplateId}-${dow}">
        <div class="cal-hint">Paste time blocks: <code>9:30–10:20 Daily Standup</code></div>
        <textarea class="cal-ta" id="wtcalta-${weekTemplateId}-${dow}" placeholder="9:30–10:20 Daily Standup"></textarea>
        <button class="btn-parse" data-dow="${dow}">Parse & add →</button>
      </div>
    </div>
  `).join('');

  WEEK_TMPL_DAYS.forEach(dow => {
    renderWeekTmplDayEntries(weekTemplateId, dow);
    cont.querySelector(`.act-btn-add[data-dow="${dow}"]`).onclick = () => {
      const tk = S.tickets[0];
      wt.days[dow].push({ id:uid(), ticketId:tk?.id||'', duration:'01:00', note:'', biweekly:false });
      save(); renderWeekTmplDayEntries(weekTemplateId, dow);
    };
    cont.querySelector(`.act-btn-cal[data-dow="${dow}"]`).onclick = () => {
      document.getElementById(`wtcal-${weekTemplateId}-${dow}`).classList.toggle('open');
    };
    cont.querySelector(`.btn-parse[data-dow="${dow}"]`).onclick = () => {
      const raw = document.getElementById(`wtcalta-${weekTemplateId}-${dow}`).value;
      const parsed = parseCalendarText(raw, S.tickets, S.titleMemory);
      if (!parsed.length) { showToast('No time blocks found — check format'); return; }
      wt.days[dow].push(...parsed.map(p=>({ ...p, biweekly:false })));
      save(); renderWeekTmplDayEntries(weekTemplateId, dow);
      document.getElementById(`wtcal-${weekTemplateId}-${dow}`).classList.remove('open');
      showToast(`Added ${parsed.length} entr${parsed.length===1?'y':'ies'}`);
    };
  });
}

function renderWeekTmplDayEntries(weekTemplateId, dow) {
  const cont = document.getElementById(`wtentries-${weekTemplateId}-${dow}`);
  if (!cont) return;
  const wt = S.weekTemplates.find(w=>w.id===weekTemplateId);
  if (!wt) return;
  const entries = wt.days[dow] || (wt.days[dow] = []);
  if (!entries.length) { cont.innerHTML = '<div class="entry-empty">No entries — add one or paste a calendar.</div>'; return; }

  const dupSet = dupTicketIds(entries);
  cont.innerHTML = '';
  entries.forEach((entry, idx) => {
    const isDup = dupSet.has(entry.ticketId);
    const row = document.createElement('div');
    row.className = `entry-row${isDup?' entry-dup':''}`;
    if (isDup) row.title = 'This ticket already has another entry on this day';
    row.innerHTML = `
      ${ticketSelectHtml(entry.ticketId)}
      ${entry.needsReview?reviewTagHtml():''}
      <label class="entry-biweekly" title="Only include this entry every other week when applying the template">
        <input type="checkbox" class="wt-biweekly-cb" ${entry.biweekly?'checked':''}>
        <span>Biweekly</span>
      </label>
      <input class="entry-dur" value="${esc(entry.duration)}" maxlength="5">
      <input class="entry-note" placeholder="Note…" value="${esc(entry.note||'')}">
      <button class="btn-remove-entry">×</button>
    `;
    const sel = row.querySelector('.ticket-select');
    if (sel) sel.onchange = e => {
      if (e.target.value === '__new__') {
        S.newTicketDraft = { name: entries[idx].srcTitle||'', billing:'Billable', url:'' };
        S.newTicketDraftFor = entries[idx].id;
        renderWeekTmplDayEntries(weekTemplateId, dow);
        return;
      }
      confirmEntryTicket(entries[idx], e.target.value); renderWeekTmplDayEntries(weekTemplateId, dow);
    };
    const tag = row.querySelector('.review-tag');
    if (tag) tag.onclick = () => { confirmEntryTicket(entries[idx], entries[idx].ticketId); renderWeekTmplDayEntries(weekTemplateId, dow); };
    row.querySelector('.wt-biweekly-cb').onchange = e => { entries[idx].biweekly = e.target.checked; save(); };
    row.querySelector('.entry-dur').onblur = e => {
      const m = e.target.value.match(/^(\d{1,2}):(\d{2})$/);
      if (m) { entries[idx].duration=fmt(parseInt(m[1])*60+parseInt(m[2])); save(); }
      e.target.value = entries[idx].duration;
    };
    row.querySelector('.entry-note').oninput = e => { entries[idx].note=e.target.value; save(); };
    row.querySelector('.btn-remove-entry').onclick = () => { entries.splice(idx,1); save(); renderWeekTmplDayEntries(weekTemplateId, dow); };
    cont.appendChild(row);

    if (S.newTicketDraftFor === entry.id) {
      const formRow = document.createElement('div');
      formRow.innerHTML = newTicketFormHtml();
      const formEl = formRow.firstElementChild;
      cont.appendChild(formEl);
      wireNewTicketForm(formEl, entry, () => renderWeekTmplDayEntries(weekTemplateId, dow));
    }
  });
}

// ── Modal infrastructure (v4) ──────────────────────────────────
const pcModal = document.createElement('div');
pcModal.id = 'pc-modal';
document.body.appendChild(pcModal);
let pcModalOnClose = null;
function openModal(html, { wide=false, onClose=null } = {}) {
  pcModal.innerHTML = `<div class="pcm-backdrop"></div><div class="pcm-card${wide?' wide':''}" role="dialog" aria-modal="true">${html}</div>`;
  pcModal.className = 'show';
  pcModalOnClose = onClose;
  pcModal.querySelector('.pcm-backdrop').onclick = closeModal;
  return pcModal.querySelector('.pcm-card');
}
function closeModal() {
  pcModal.className = ''; pcModal.innerHTML = '';
  const cb = pcModalOnClose; pcModalOnClose = null;
  if (cb) cb();
}
document.addEventListener('keydown', e => { if (e.key === 'Escape' && pcModal.className === 'show') closeModal(); });

function stageSelectHtml(value, cls='', attrs='') {
  return `<select class="stage-sel ${cls}${value?'':' stage-missing'}" ${attrs}>
    <option value="" ${value?'':'selected'} disabled>Pick Product Stage…</option>
    ${STAGES.map(s=>`<option value="${s}" ${s===value?'selected':''}>${s}</option>`).join('')}
  </select>`;
}

// ── Pre-save preview (v4) ──────────────────────────────────────
// Shows exactly what goes into Zoho's weekly grid: one row per ticket, one cell
// per day. Zoho auto-approves weekly logs, so this is the last safe moment to
// catch a mistake. Missing Product Stages are fixed right here (saved as the
// ticket's default) — no detour to the Tickets view.
function previewModel(entries) {
  const days = getWeekDates(S.weekMonday).map(d=>dateStr(d));
  const rows = new Map();
  entries.forEach(e=>{
    const tk = S.tickets.find(t=>t.ticketId===e.ticketId);
    const r = rows.get(e.ticketId) || { tk, ticketId:e.ticketId, cells:{}, notes:{}, total:0 };
    r.cells[e.date] = (r.cells[e.date]||0) + toMins(e.duration);
    (r.notes[e.date] = r.notes[e.date]||[]).push(e.description);
    r.total += toMins(e.duration);
    rows.set(e.ticketId, r);
  });
  const order = { work:0, product:1, meetings:2 };
  const list = [...rows.values()].sort((a,b)=>(order[a.tk?.role]??0)-(order[b.tk?.role]??0) || (a.tk?.name||'').localeCompare(b.tk?.name||''));
  const dayTotals = days.map(d=>list.reduce((s,r)=>s+(r.cells[d]||0),0));
  const missingStage = list.filter(r=>!r.tk?.stage);
  const notFound = list.filter(r=>r.tk?.health?.status==='missing');
  return { days, rows:list, dayTotals, total:dayTotals.reduce((a,b)=>a+b,0), missingStage, notFound };
}

// v4.2.7: problems to show before saving. dates = the week's Mon–Fri keys,
// totals = minutes per date that this run will send.
function previewWarnings(dates, dayData, totals) {
  const DN = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'], MN = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  const lbl = k => { const d = new Date(k+'T00:00:00'); return `${DN[d.getDay()]} ${d.getDate()} ${MN[d.getMonth()]}`; };
  const hm = m => `${String(Math.floor(m/60)).padStart(2,'0')}:${String(m%60).padStart(2,'0')}`;
  const out = [];
  (dates||[]).forEach(k => {
    const d = dayData[k]; if (!d || d.zohoLogged || d.manualLogged || d.off) return;
    const timed = (d.entries||[]).filter(e => toMins(e.duration) > 0);
    if (d.skip) {
      out.push(timed.length
        ? `${lbl(k)} is marked Skipped, so its ${timed.length} entr${timed.length===1?'y':'ies'} won't be sent. Un-skip it in the Weekly Log if you worked that day.`
        : `${lbl(k)} is marked Skipped and has no entries. If you worked that day, un-skip it and import the plan again.`);
      return;
    }
    const sent = (totals||{})[k] || 0;
    if (d.planMins && sent && sent !== d.planMins) out.push(`${lbl(k)}: ${hm(sent)} will go to Zoho, but the plan had ${hm(d.planMins)}.`);
  });
  return out;
}
function openWeekPreview(entries, skipped) {
  const render = () => {
    const m = previewModel(entries);
    const blocked = m.missingStage.length || m.notFound.length;
    const totalsByDate = {}; m.days.forEach((d,i) => { totalsByDate[d] = m.dayTotals[i]; });
    const warns = previewWarnings(getWeekDates(S.weekMonday).map(d=>dateStr(d)), S.dayData, totalsByDate);
    const weekLabel = `${fmtShort(S.weekMonday)} – ${fmtShort(getWeekDates(S.weekMonday)[4])} ${S.weekMonday.getFullYear()}`;
    const card = openModal(`
      <div class="pcm-head">
        <div>
          <div class="eyebrow">Review before saving</div>
          <div class="pcm-title">Week of ${weekLabel}</div>
          <div class="pcm-sub">This is exactly what goes into Zoho's weekly grid. Zoho approves these logs instantly, so check them now.</div>
        </div>
        <button class="pcm-x" id="pv-x" title="Close">×</button>
      </div>
      <div class="pv-table-wrap">
        <table class="pv-table">
          <thead><tr>
            <th class="pv-tk">Ticket</th><th>Billable</th><th>Product Stage</th>
            ${m.days.map(d=>`<th class="pv-day">${DAYS[new Date(d+'T00:00:00').getDay()]}<span>${fmtIsoShort(d)}</span></th>`).join('')}
            <th class="pv-day">Total</th>
          </tr></thead>
          <tbody>
            ${m.rows.map(r=>`
              <tr class="${r.tk?.health?.status==='missing'?'pv-bad':''}">
                <td class="pv-tk">
                  <span class="ticket-badge" style="${tkColorStyle(r.tk)}">${esc(r.tk?.name||r.ticketId)}</span>
                  <div class="pv-tk-meta">${esc(displayIdOf(r.tk))} · ${esc(roleLabel(r.tk?.role))}${r.tk?.health?.status==='missing'?' · <b class="pv-err">not found in Zoho</b>':''}</div>
                </td>
                <td><span class="pv-bill ${r.tk?.billing==='Billable'?'on':''}">${r.tk?.billing==='Billable'?'Billable':'Non-billable'}</span></td>
                <td>${stageSelectHtml(r.tk?.stage||'', 'pv-stage', `data-tid="${esc(r.ticketId)}"`)}</td>
                ${m.days.map(d=>`<td class="pv-cell${r.cells[d]?'':' empty'}" title="${esc((r.notes[d]||[]).join('\n'))}">${r.cells[d]?fmt(r.cells[d]):'–'}${(r.notes[d]||[]).length>1?`<span class="pv-n">${r.notes[d].length}</span>`:''}</td>`).join('')}
                <td class="pv-cell pv-total">${fmt(r.total)}</td>
              </tr>`).join('')}
          </tbody>
          <tfoot><tr>
            <td class="pv-tk" colspan="3">Day total</td>
            ${m.dayTotals.map(t=>`<td class="pv-cell ${t===480?'ok':t?'warn':'empty'}">${t?fmt(t):'–'}</td>`).join('')}
            <td class="pv-cell pv-total">${fmt(m.total)}</td>
          </tr></tfoot>
        </table>
      </div>
      ${m.missingStage.length?`<div class="pv-note warn">Pick a Product Stage for ${m.missingStage.map(r=>`<b>${esc(r.tk?.name||r.ticketId)}</b>`).join(', ')}. Zoho won't save a row without one; your pick becomes that ticket's default.</div>`:''}
      ${m.notFound.length?`<div class="pv-note bad">${m.notFound.map(r=>`<b>${esc(r.tk?.name)}</b>`).join(', ')} ${m.notFound.length===1?'was':'were'} not found in Zoho. Fix the URL in Tickets, or move those entries to another ticket.</div>`:''}
      ${warns.map(w=>`<div class="pv-note warn">⚠ ${esc(w)}</div>`).join('')}
      ${(skipped||[]).length?`<div class="pv-note warn">${skipped.length} entr${skipped.length===1?'y is':'ies are'} skipped: the ticket no longer exists in Punchcard.</div>`:''}
      <div class="pv-note info">Punchcard checks Zoho first and skips any ticket and day that's already logged. It then does a <b>dry run</b> of every row (select, fill, check totals, cancel) and saves only if every row passes. Afterwards it reads the week back to confirm. Keep the Zoho tab visible while it runs.</div>
      <div class="pcm-foot">
        <button class="btn-tmpl-cancel" id="pv-cancel">Cancel</button>
        <button class="btn-tmpl-cancel" id="pv-dry" ${blocked||!m.rows.length?'disabled':''} title="Selects and fills every row in Zoho's grid, checks the totals, then cancels. Nothing is saved.">🧪 Dry run only</button>
        <button class="btn-cta pcm-cta" id="pv-go" ${blocked||!m.rows.length?'disabled':''}>Save week to Zoho →</button>
      </div>
    `, { wide:true });
    card.querySelector('#pv-x').onclick = closeModal;
    card.querySelector('#pv-cancel').onclick = closeModal;
    card.querySelectorAll('.pv-stage').forEach(sel=>{
      sel.onchange = e => {
        const tid = e.target.dataset.tid;
        S.tickets.filter(t=>t.ticketId===tid).forEach(t=>{ t.stage = e.target.value; });
        save(); render();
      };
    });
    const start = async (dryRunOnly) => {
      const btn = card.querySelector(dryRunOnly ? '#pv-dry' : '#pv-go');
      const label = btn.textContent;
      btn.disabled = true; btn.textContent = 'Starting…';
      entries.forEach(e=>{
        const tk = S.tickets.find(t=>t.ticketId===e.ticketId);
        if (tk) { e.stage = tk.stage||''; e.sprint = tk.sprint||''; e.displayId = tk.displayId||''; e.ticketName = tk.name; }
      });
      const res = await chrome.runtime.sendMessage({ type:'START_LOGGING', entries, skipped, mode:'grid', owner:S.zohoUserName, dryRunOnly, preflight:true }).catch(()=>null);
      if (!res?.started) { btn.disabled = false; btn.textContent = label; showToast(res?.reason || 'Could not start the logging run'); return; }
      closeModal();
      showToast(dryRunOnly
        ? 'Dry run started. A Zoho tab opens in front; leave it visible. Nothing will be saved.'
        : 'Saving your week to Zoho. A Zoho tab opens in front; leave it visible until the run finishes.');
      renderWeek();
    };
    card.querySelector('#pv-go').onclick = () => start(false);
    card.querySelector('#pv-dry').onclick = () => start(true);
  };
  render();
}

// ── Tickets view (v4) ──────────────────────────────────────────
function zohoBaseUrl() {
  return S.tickets.find(t=>t.ticketUrl)?.ticketUrl || S.zohoBase || '';
}
function healthChipHtml(tk) {
  const h = tk.health || { status:'unchecked' };
  if (S.ticketChecking) return `<span class="hl-chip hl-run">Checking…</span>`;
  if (h.status==='ok') return `<span class="hl-chip hl-ok" title="Found in Zoho${h.checkedAt?` · checked ${new Date(h.checkedAt).toLocaleDateString()}`:''}">✓ In Zoho</span>`;
  if (h.status==='missing') return `<span class="hl-chip hl-bad" title="Zoho has no item with this ID — fix the URL">✗ Not found</span>`;
  if (h.status==='error') return `<span class="hl-chip hl-warn" title="${esc(h.error||'Check failed')}">? Check failed</span>`;
  return `<span class="hl-chip hl-none" title="Not checked against Zoho yet">Not checked</span>`;
}

function setupSummary() {
  const meet = ticketByRole('meetings'), prod = ticketByRole('product');
  const noStage = S.tickets.filter(t=>!t.stage);
  const bad = S.tickets.filter(t=>t.health?.status==='missing');
  const unchecked = S.tickets.filter(t=>!t.health || t.health.status==='unchecked');
  return { meet, prod, noStage, bad, unchecked };
}

function renderSettings() {
  const view = document.getElementById('view-settings');
  const sum = setupSummary();
  const ready = sum.meet && sum.prod && !sum.noStage.length && !sum.bad.length && S.tickets.length;
  view.innerHTML = `
    <div class="view-header">
      <div class="view-header-left">
        <div class="eyebrow">Configuration</div>
        <div class="view-title">Tickets</div>
        <div class="view-desc">Every hour goes to a ticket you worked on, the Meetings bucket, or the Product work bucket.</div>
      </div>
    </div>

    <div class="setup-card ${ready?'ready':''}">
      <div class="setup-steps">
        <div class="setup-step ${sum.meet?'done':''}"><span class="ss-dot">${sum.meet?'✓':'1'}</span><div><b>Meetings bucket</b><span>${sum.meet?esc(`${sum.meet.name} · ${displayIdOf(sum.meet)}`):'Not set: give one ticket the Meetings role'}</span></div></div>
        <div class="setup-step ${sum.prod?'done':''}"><span class="ss-dot">${sum.prod?'✓':'2'}</span><div><b>Product work bucket</b><span>${sum.prod?esc(`${sum.prod.name} · ${displayIdOf(sum.prod)}`):'Not set: give one ticket the Product work role'}</span></div></div>
        <div class="setup-step ${S.tickets.length&&!sum.noStage.length?'done':''}"><span class="ss-dot">${S.tickets.length&&!sum.noStage.length?'✓':'3'}</span><div><b>Product Stage</b><span>${!S.tickets.length?'Add tickets first':sum.noStage.length?`${sum.noStage.length} ticket${sum.noStage.length===1?' needs':'s need'} a stage (Zoho requires it)`:'Set on every ticket'}</span></div></div>
        <div class="setup-step ${S.tickets.length&&!sum.bad.length&&!sum.unchecked.length?'done':''}"><span class="ss-dot">${S.tickets.length&&!sum.bad.length&&!sum.unchecked.length?'✓':'4'}</span><div><b>Checked in Zoho</b><span>${sum.bad.length?`${sum.bad.length} not found in Zoho`:sum.unchecked.length?`${sum.unchecked.length} not checked yet`:S.tickets.length?'All tickets found':'—'}</span></div></div>
      </div>
      <div class="setup-actions">
        <button class="btn-save-tmpl" id="btn-pick-sprint" ${S.picking?'disabled':''}>${S.picking?'Reading your sprint board…':'⬇ Pick from my sprint'}</button>
        <button class="btn-tmpl-cancel" id="btn-import-zoho" ${S.importing?'disabled':''}>${S.importing?'Reading your Zoho history…':'Import from my Zoho history'}</button>
        <button class="btn-tmpl-cancel" id="btn-check-zoho" ${S.ticketChecking||!S.tickets.length?'disabled':''}>${S.ticketChecking?`Checking ${S.tickets.length} ticket${S.tickets.length===1?'':'s'}…`:'↻ Check tickets in Zoho'}</button>
        <span class="setup-hint">A Zoho tab opens briefly, then closes.</span>
      </div>
    </div>

    <div class="ticket-list" id="ticket-list"></div>

    <div class="add-ticket-form">
      <div class="form-section-title">Add a ticket by URL</div>
      <div class="form-field">
        <div class="form-label">Zoho ticket URL</div>
        <input class="form-inp" id="new-url" placeholder="https://sprints.zoho.com/workspace/…/itemdetails/I123" value="${esc(S.newUrl)}">
        <div id="url-parsed" style="font-size:11px;margin-top:5px;color:var(--text-mu)"></div>
      </div>
      <div class="form-field">
        <div class="form-label">Display name</div>
        <input class="form-inp" id="new-name" placeholder="e.g. Integrated Diagnostics PRD" value="${esc(S.newName)}">
      </div>
      <div class="form-field">
        <div class="form-label">Role</div>
        <div class="role-toggle" id="new-role">${ROLES.map(r=>`<button type="button" class="role-opt ${S.newRole===r.id?'active':''}" data-role="${r.id}" title="${esc(r.hint)}">${r.label}</button>`).join('')}</div>
      </div>
      <div class="form-row-2">
        <div class="form-field">
          <div class="form-label">Billing type</div>
          <div class="billing-toggle">
            <button class="billing-opt new-bill ${S.newBilling==='Billable'?'active-bill':''}" data-billing="Billable">Billable</button>
            <button class="billing-opt new-bill ${S.newBilling==='Non-billable'?'active-nonbill':''}" data-billing="Non-billable">Non-billable</button>
          </div>
        </div>
        <div class="form-field">
          <div class="form-label">Product Stage</div>
          ${stageSelectHtml(S.newStage, 'form-inp', 'id="new-stage"')}
        </div>
      </div>
      <div class="form-field">
        <div class="form-label">Keywords (comma-separated, optional)</div>
        <input class="form-inp" id="new-keywords" placeholder="e.g. diagnostics, lab partner" value="${esc(S.newKeywords)}">
        <div style="font-size:11px;margin-top:5px;color:var(--text-mu)">Calendar events whose title contains the ticket name or a keyword go to this ticket.</div>
      </div>
      <button class="btn-add-ticket-submit" id="btn-add-ticket">Add ticket</button>
    </div>

    <div class="add-ticket-form adv-box">
      <div class="form-section-title">Logging engine</div>
      <div class="engine-opts">
        <label class="engine-opt ${S.engine==='grid'?'active':''}"><input type="radio" name="engine" value="grid" ${S.engine==='grid'?'checked':''}>
          <div><b>Weekly grid</b> <span class="rec-tag">Recommended</span><span>One Zoho tab per week, one Save. Checks Zoho before and after, so nothing is logged twice.</span></div></label>
        <label class="engine-opt ${S.engine==='classic'?'active':''}"><input type="radio" name="engine" value="classic" ${S.engine==='classic'?'checked':''}>
          <div><b>Classic</b><span>v3 behaviour: one tab per ticket, entry by entry through Log Hours. Fallback if Zoho changes the weekly grid.</span></div></label>
      </div>
      <div class="form-field" style="margin-top:14px">
        <div class="form-label">Your name in Zoho</div>
        <input class="form-inp" id="zoho-name" placeholder="Filled automatically by Import" value="${esc(S.zohoUserName)}">
        <div style="font-size:11px;margin-top:5px;color:var(--text-mu)">Used to read back only your own logs from the Zoho Timesheet list.</div>
      </div>
    </div>

    <div class="add-ticket-form backup-box">
      <div class="form-section-title">Backup &amp; Restore</div>
      <div class="view-desc" style="margin-bottom:12px">Export everything — tickets, templates, and every day's data including which days are already synced to Zoho. Import restores it after a reinstall or a botched test run.</div>
      <div class="backup-btns">
        <button class="btn-save-tmpl" id="btn-export-backup">⬇ Export backup (.json)</button>
        <button class="btn-tmpl-cancel" id="btn-import-backup">⬆ Import backup…</button>
        <input type="file" id="backup-file" accept="application/json,.json" style="display:none">
      </div>
    </div>
  `;
  renderTicketList();

  document.getElementById('btn-import-zoho').onclick = importFromZohoHistory;
  document.getElementById('btn-pick-sprint').onclick = () => pickFromSprint();
  document.getElementById('btn-check-zoho').onclick = checkTicketsInZoho;

  document.getElementById('btn-export-backup').onclick = exportBackup;
  const backupFile = document.getElementById('backup-file');
  document.getElementById('btn-import-backup').onclick = () => backupFile.click();
  backupFile.onchange = e => { if (e.target.files[0]) importBackup(e.target.files[0]); e.target.value=''; };

  view.querySelectorAll('input[name="engine"]').forEach(r=>{
    r.onchange = e => { S.engine = e.target.value; save(); renderSettings(); showToast(S.engine==='grid'?'Weekly grid engine on':'Classic engine on'); };
  });
  document.getElementById('zoho-name').onblur = e => { S.zohoUserName = e.target.value.replace(/\s+/g,' ').trim(); save(); };

  document.getElementById('new-name').oninput = e=>{ S.newName=e.target.value; };
  document.getElementById('new-keywords').oninput = e=>{ S.newKeywords=e.target.value; };
  document.getElementById('new-stage').onchange = e=>{ S.newStage=e.target.value; e.target.classList.remove('stage-missing'); };
  document.getElementById('new-url').oninput = e=>{
    S.newUrl=e.target.value;
    const p=parseTicketUrl(e.target.value);
    const el=document.getElementById('url-parsed');
    if(p) el.innerHTML=`<span style="color:var(--green)">✓ Ticket: ${esc(p.ticketId)} · Workspace: ${esc(p.workspace)}</span>`;
    else if(e.target.value.trim()) el.innerHTML=`<span style="color:var(--mag)">✗ Could not parse — paste the full ticket URL</span>`;
    else el.innerHTML='';
  };
  view.querySelectorAll('#new-role .role-opt').forEach(btn=>{
    btn.onclick = () => {
      S.newRole = btn.dataset.role;
      if (S.newRole==='meetings') S.newBilling='Non-billable';
      if (S.newRole==='product') S.newBilling='Billable';
      renderSettings();
    };
  });
  view.querySelectorAll('.new-bill').forEach(btn=>{ btn.onclick=()=>{ S.newBilling=btn.dataset.billing; renderSettings(); }; });
  document.getElementById('btn-add-ticket').onclick=()=>{
    const p=parseTicketUrl(S.newUrl);
    if(!p){showToast('Paste a valid Zoho ticket URL');return;}
    if(!S.newName.trim()){showToast('Enter a display name');return;}
    if(S.tickets.some(t=>t.ticketId===p.ticketId)){showToast(`${p.ticketId} is already in your tickets`);return;}
    const tk = { id:uid(), name:S.newName.trim(), billing:S.newBilling, url:S.newUrl.trim(), ticketUrl:p.ticketUrl, ticketId:p.ticketId,
      keywords:S.newKeywords.trim(), colorIdx:nextColorIdx(), role:'work', stage:S.newStage||'', health:{status:'unchecked'} };
    S.tickets.push(tk);
    setTicketRole(tk, S.newRole, true);
    S.newName=''; S.newUrl=''; S.newKeywords=''; S.newStage=''; S.newRole='work';
    save(); renderSettings();
    showToast(`Added "${tk.name}"${tk.stage?'':' — pick its Product Stage'}`);
  };
}

// Meetings and Product work are single buckets: giving the role to one ticket
// moves it off whichever ticket had it before.
function setTicketRole(tk, role, quiet) {
  if (role !== 'work') {
    S.tickets.forEach(t=>{ if (t!==tk && t.role===role) { t.role='work'; if (!quiet) showToast(`${roleLabel(role)} moved from "${t.name}" to "${tk.name}"`); } });
  }
  tk.role = role;
}

function renderTicketList() {
  const cont = document.getElementById('ticket-list');
  if(!cont) return;
  if(!S.tickets.length){
    cont.innerHTML='<div class="empty-tickets"><b>No tickets yet.</b> The fastest start is <b>Pick from my sprint</b> above: it lists every ticket assigned to you in the current sprint, including your Meetings and Product work buckets. <b>Import from my Zoho history</b> adds tickets you have logged time against. Or add one by URL below.</div>';
    return;
  }
  cont.innerHTML='';
  const order = { meetings:0, product:1, work:2 };
  [...S.tickets].sort((a,b)=>(order[a.role]??2)-(order[b.role]??2)).forEach(tk=>{
    const urlParsed = parseTicketUrl(tk.url||'');
    const urlParsedHtml = urlParsed
      ? `<span style="color:var(--green)">✓ Ticket: ${esc(urlParsed.ticketId)} · Workspace: ${esc(urlParsed.workspace)}</span>`
      : `<span style="color:var(--mag)">✗ Could not parse this URL</span>`;
    const titleDiffers = tk.zohoTitle && normTitle(tk.zohoTitle) !== normTitle(tk.name);
    const row=document.createElement('div');
    row.className=`ticket-row role-${tk.role}${tk.health?.status==='missing'?' tk-bad':''}`;
    row.innerHTML=`
      <div class="ticket-row-top">
        <span class="tk-color-chip" style="background:${tkColor(tk).fg}" title="Auto-assigned ticket color"></span>
        <input class="form-inp tk-name-inp" value="${esc(tk.name)}" placeholder="Display name">
        ${healthChipHtml(tk)}
        <button class="btn-remove-tk">Remove</button>
      </div>
      <div class="tk-meta">
        <span class="tk-id">${esc(displayIdOf(tk))}</span>
        ${tk.sprint?`<span class="tk-sprint" title="Sprint this ticket was last found in">${esc(tk.sprint)}</span>`:''}
      </div>
      ${titleDiffers?`<div class="tk-zoho-title">Zoho calls this <b>“${esc(tk.zohoTitle)}”</b> <button class="tk-use-title">Use Zoho title</button></div>`:''}
      <div class="role-toggle tk-role">${ROLES.map(r=>`<button type="button" class="role-opt ${tk.role===r.id?'active':''}" data-role="${r.id}" title="${esc(r.hint)}">${r.label}</button>`).join('')}</div>
      <div class="form-row-2">
        <div class="billing-toggle tk-billing-toggle">
          <button type="button" class="billing-opt tk-bill-opt ${tk.billing==='Billable'?'active-bill':''}" data-billing="Billable">Billable</button>
          <button type="button" class="billing-opt tk-bill-opt ${tk.billing==='Non-billable'?'active-nonbill':''}" data-billing="Non-billable">Non-billable</button>
        </div>
        ${stageSelectHtml(tk.stage||'', 'form-inp tk-stage')}
      </div>
      <details class="tk-more">
        <summary>URL &amp; keywords</summary>
        <input class="form-inp tk-url-inp" value="${esc(tk.url||'')}" placeholder="Zoho ticket URL">
        <div class="tk-url-parsed">${urlParsedHtml}</div>
        <input class="form-inp tk-keywords-inp" placeholder="Keywords (comma-separated)…" value="${esc(tk.keywords||'')}">
      </details>
    `;
    row.querySelector('.btn-remove-tk').onclick=()=>{
      const usage = ticketUsageSummary(tk.id);
      const parts = [];
      if (usage.dayEntries) parts.push(`${usage.dayEntries} day entr${usage.dayEntries===1?'y':'ies'}`);
      if (usage.templateNames.length) parts.push(`${usage.templateNames.length} daily template${usage.templateNames.length===1?'':'s'}`);
      if (usage.weekTemplateNames.length) parts.push(`${usage.weekTemplateNames.length} week template${usage.weekTemplateNames.length===1?'':'s'}`);
      if (parts.length) {
        const ok = confirm(`"${tk.name}" is used in ${parts.join(' and ')}.\n\nRemoving it will leave those entries unassigned — they'll be skipped (and flagged) when you next log to Zoho, until reassigned.\n\nRemove anyway?`);
        if (!ok) return;
      }
      S.tickets = S.tickets.filter(t=>t.id!==tk.id); save(); renderSettings();
    };
    row.querySelector('.tk-name-inp').onblur=e=>{
      const v = e.target.value.trim();
      if (!v) { e.target.value = tk.name; showToast('Display name cannot be empty'); return; }
      tk.name = v; save();
    };
    row.querySelector('.tk-use-title')?.addEventListener('click', ()=>{ tk.name = tk.zohoTitle; save(); renderSettings(); });
    row.querySelectorAll('.tk-role .role-opt').forEach(btn=>{
      btn.onclick = () => {
        const role = btn.dataset.role;
        if (role === tk.role) return;
        setTicketRole(tk, role, false);
        if (role==='meetings' && tk.billing!=='Non-billable') { tk.billing='Non-billable'; showToast(`"${tk.name}" is now the Meetings bucket (Non-billable)`); }
        else if (role==='product' && tk.billing!=='Billable') { tk.billing='Billable'; showToast(`"${tk.name}" is now the Product work bucket (Billable)`); }
        save(); renderSettings();
      };
    });
    row.querySelectorAll('.tk-bill-opt').forEach(btn=>{ btn.onclick = () => { tk.billing = btn.dataset.billing; save(); renderSettings(); }; });
    row.querySelector('.tk-stage').onchange = e => { tk.stage = e.target.value; save(); renderSettings(); };

    const urlInp = row.querySelector('.tk-url-inp');
    const urlParsedEl = row.querySelector('.tk-url-parsed');
    urlInp.oninput = e => {
      const p = parseTicketUrl(e.target.value);
      urlParsedEl.innerHTML = p
        ? `<span style="color:var(--green)">✓ Ticket: ${esc(p.ticketId)} · Workspace: ${esc(p.workspace)}</span>`
        : `<span style="color:var(--mag)">✗ Could not parse — paste the full ticket URL</span>`;
    };
    urlInp.onblur = e => {
      const raw = e.target.value.trim();
      if (raw === (tk.url||'')) return;
      const p = parseTicketUrl(raw);
      if (!p) { showToast('Could not parse that URL — reverted'); e.target.value = tk.url||''; urlParsedEl.innerHTML = urlParsedHtml; return; }
      tk.url = raw; tk.ticketUrl = p.ticketUrl; tk.ticketId = p.ticketId;
      tk.health = { status:'unchecked' }; tk.displayId = ''; tk.sprint = ''; tk.zohoTitle = '';
      save(); renderSettings();
    };
    row.querySelector('.tk-keywords-inp').onblur=e=>{ tk.keywords=e.target.value.trim(); save(); };
    cont.appendChild(row);
  });
}

// ── Health check: open each ticket in Zoho and read its title + sprint ──
async function checkTicketsInZoho() {
  if (S.ticketChecking || !S.tickets.length) return;
  if (S.runState?.active) { showToast('Wait for the logging run to finish first'); return; }
  S.ticketChecking = true; renderSettings();
  const res = await chrome.runtime.sendMessage({ type:'CHECK_TICKETS', tickets:S.tickets.map(t=>({ id:t.id, ticketId:t.ticketId, ticketUrl:t.ticketUrl })) }).catch(e=>({ ok:false, error:e.message }));
  S.ticketChecking = false;
  if (!res?.ok) { showToast(res?.error || 'Could not check tickets'); renderSettings(); return; }
  let ok=0, bad=0;
  res.results.forEach(r=>{
    const tk = S.tickets.find(t=>t.id===r.id); if (!tk) return;
    if (r.status==='ok') {
      ok++;
      tk.health = { status:'ok', checkedAt:Date.now() };
      tk.displayId = r.displayId || tk.displayId; tk.zohoTitle = r.title || tk.zohoTitle;
      if (r.sprint) tk.sprint = r.sprint;
    } else if (r.status==='missing') { bad++; tk.health = { status:'missing', checkedAt:Date.now() }; }
    else tk.health = { status:'error', error:r.error||'Check failed', checkedAt:Date.now() };
  });
  save(); renderSettings();
  showToast(bad ? `${ok} found, ${bad} not found in Zoho` : ok===1 ? 'Ticket found in Zoho' : `All ${ok} tickets found in Zoho`);
}

// ── Pick from my sprint: tickets assigned to you on the sprint board ──
async function pickFromSprint(boardUrl) {
  if (S.picking) return;
  if (S.runState?.active) { showToast('Wait for the logging run to finish first'); return; }
  let base = zohoBaseUrl();
  if (!base && !boardUrl) {
    boardUrl = (prompt('Paste your Zoho Sprints board link (for example …#P3/board):') || '').trim();
    if (!/sprints\.zoho\.(in|com|eu|com\.au|jp|ca|sa)\/workspace\/[^#]+#[^/]+\/board/.test(boardUrl)) { if (boardUrl) showToast('That does not look like a Zoho Sprints board link'); return; }
    S.zohoBase = boardUrl; save();
  }
  S.picking = true; renderSettings();
  const res = await chrome.runtime.sendMessage({ type:'SPRINT_ITEMS', base, boardUrl:boardUrl||'' }).catch(e=>({ ok:false, error:e.message }));
  S.picking = false; renderSettings();
  if (!res?.ok) { showToast(res?.error || 'Could not read your sprint board'); return; }
  openSprintModal(res);
}

function openSprintModal(res) {
  const all = res.items || [];
  const names = [...new Set(all.flatMap(i=>i.assignees))].sort((a,b)=>a.localeCompare(b));
  let owner = names.find(n=>normTitle(n)===normTitle(S.zohoUserName)) || '';
  const picks = {};
  let bulkStage = '';
  const pickFor = it => {
    if (!picks[it.id]) {
      const ex = S.tickets.find(t=>t.ticketId===it.id);
      picks[it.id] = { on:!ex, role: ex?.role || guessRole({ name:it.title }), stage: ex?.stage || '' };
    }
    return picks[it.id];
  };
  const render = () => {
    const mine = owner ? all.filter(i=>i.assignees.some(a=>normTitle(a)===normTitle(owner))) : [];
    mine.forEach(pickFor);
    const nOn = mine.filter(i=>picks[i.id].on && !S.tickets.some(t=>t.ticketId===i.id)).length;
    const card = openModal(`
      <div class="pcm-head">
        <div>
          <div class="eyebrow">Pick from my sprint</div>
          <div class="pcm-title">${owner ? `${mine.length} ticket${mine.length===1?'':'s'} assigned to you` : 'Whose tickets?'}</div>
          <div class="pcm-sub">${esc(res.sprint || 'Current sprint')} · ${all.length} items on the board. Tick the ones you work on; you can change roles and stages later. <a href="#" id="sp-other" class="sp-link">Use another sprint…</a></div>
        </div>
        <button class="pcm-x" id="sp-x" title="Close">×</button>
      </div>
      <div class="sp-bar">
        <label>Assigned to <select id="sp-owner" class="im-role"><option value="" ${owner?'':'selected'} disabled>Pick your name…</option>${names.map(n=>`<option ${n===owner?'selected':''}>${esc(n)}</option>`).join('')}</select></label>
        ${owner && mine.length ? `<label>Product Stage for all ticked ${stageSelectHtml(bulkStage, 'im-stage', 'id="sp-bulk"')}</label>` : ''}
      </div>
      ${owner && !mine.length ? `<div class="pv-note info">Nothing on this board is assigned to ${esc(owner)}.</div>` : ''}
      <div class="im-list">
        ${mine.map(it=>{
          const ex = S.tickets.find(t=>t.ticketId===it.id);
          const p = picks[it.id];
          return `<div class="im-row ${p.on?'on':''} ${ex?'exists':''}" data-tid="${esc(it.id)}">
            <input type="checkbox" class="im-chk" ${p.on||ex?'checked':''} ${ex?'disabled':''}>
            <div class="im-main">
              <div class="im-title"><span class="tk-id">${esc(it.displayId)}</span> ${esc(it.title)} ${ex?'<span class="im-have">Already added</span>':''}</div>
              <div class="im-meta">${it.assignees.length>1?`Shared with ${esc(it.assignees.filter(a=>a!==owner).join(', '))}`:'Only you'}</div>
            </div>
            ${ex?'':`<select class="im-role">${ROLES.map(r=>`<option value="${r.id}" ${p.role===r.id?'selected':''}>${r.label}</option>`).join('')}</select>
            ${stageSelectHtml(p.stage, 'im-stage')}`}
          </div>`;}).join('')}
      </div>
      <div class="pcm-foot">
        <button class="btn-tmpl-cancel" id="sp-cancel">Cancel</button>
        <button class="btn-cta pcm-cta" id="sp-go" ${owner?'':'disabled'}>${nOn?`Add ${nOn} ticket${nOn===1?'':'s'} →`:'Update tickets →'}</button>
      </div>
    `, { wide:true });
    card.querySelector('#sp-x').onclick = closeModal;
    card.querySelector('#sp-cancel').onclick = closeModal;
    card.querySelector('#sp-other').onclick = e => {
      e.preventDefault();
      const u = (prompt('Paste the Zoho board link of the sprint you want (for example …#P3/board/SP302):') || '').trim();
      if (!u) return;
      if (!/sprints\.zoho\.in\/workspace\/[^#]+#[^/]+\/board/.test(u)) { showToast('That does not look like a Zoho Sprints board link'); return; }
      closeModal(); pickFromSprint(u);
    };
    card.querySelector('#sp-owner').onchange = e => { owner = e.target.value; render(); };
    card.querySelector('#sp-bulk')?.addEventListener('change', e => {
      bulkStage = e.target.value;
      Object.entries(picks).forEach(([id, p])=>{ if (p.on && !S.tickets.some(t=>t.ticketId===id)) p.stage = bulkStage; });
      render();
    });
    card.querySelectorAll('.im-row').forEach(el=>{
      const p = picks[el.dataset.tid];
      el.querySelector('.im-chk').onchange = e => { p.on = e.target.checked; render(); };
      el.querySelector('.im-role')?.addEventListener('change', e => {
        const role = e.target.value;
        if (role!=='work') Object.values(picks).forEach(q=>{ if (q!==p && q.role===role) q.role='work'; });
        p.role = role; p.on = true; render();
      });
      el.querySelector('.im-stage')?.addEventListener('change', e => { p.stage = e.target.value; p.on = true; render(); });
    });
    card.querySelector('#sp-go').onclick = () => {
      const base = res.base;
      let added = 0, refreshed = 0;
      mine.forEach(it=>{
        const p = picks[it.id];
        const ex = S.tickets.find(t=>t.ticketId===it.id);
        if (ex) { // the sprint we found it in makes the next Zoho run go straight there
          ex.displayId = it.displayId; ex.zohoTitle = it.title; if (res.sprint) ex.sprint = res.sprint;
          ex.health = { status:'ok', checkedAt:Date.now() }; refreshed++;
          return;
        }
        if (!p.on || !base) return;
        const url = `https://${base.host||zohoHost()}/workspace/${base.workspace}#${base.project}/itemdetails/${it.id}`;
        const parsed = parseTicketUrl(url);
        const tk = { id:uid(), name:it.title, billing:p.role==='meetings'?'Non-billable':'Billable', url, ticketUrl:parsed.ticketUrl,
          ticketId:it.id, displayId:it.displayId, zohoTitle:it.title, sprint:res.sprint||'', keywords:'', colorIdx:nextColorIdx(),
          role:'work', stage:p.stage||'', health:{ status:'ok', checkedAt:Date.now() } };
        S.tickets.push(tk);
        setTicketRole(tk, p.role, true);
        added++;
      });
      if (owner) S.zohoUserName = owner.replace(/\s+/g,' ').trim();
      save(); closeModal(); renderSettings();
      showToast(added ? `Added ${added} ticket${added===1?'':'s'} from your sprint` : `${refreshed} ticket${refreshed===1?'':'s'} updated from your sprint`);
    };
  };
  render();
}

// ── Import from Zoho history: tickets you've actually logged against ──
async function importFromZohoHistory() {
  if (S.importing) return;
  if (S.runState?.active) { showToast('Wait for the logging run to finish first'); return; }
  let base = zohoBaseUrl();
  if (!base) {
    base = (prompt('Paste any Zoho Sprints link from your workspace (for example your sprint board):') || '').trim();
    if (!/sprints\.zoho\.in\/workspace\/[^#]+#[^/]+\//.test(base)) { if (base) showToast('That does not look like a Zoho Sprints link'); return; }
    S.zohoBase = base; save();
  }
  S.importing = true; renderSettings();
  const res = await chrome.runtime.sendMessage({ type:'IMPORT_HISTORY', base, days:120 }).catch(e=>({ ok:false, error:e.message }));
  S.importing = false; renderSettings();
  if (!res?.ok) { showToast(res?.error || 'Could not read your Zoho history'); return; }
  openImportModal(res);
}

function summarizeHistory(rows) {
  const owners = {};
  rows.forEach(r=>{ if (r.owner) owners[r.owner] = (owners[r.owner]||0)+1; });
  const owner = Object.entries(owners).sort((a,b)=>b[1]-a[1])[0]?.[0] || '';
  const mine = rows.filter(r=>!owner || r.owner===owner);
  const items = new Map();
  mine.forEach(r=>{
    if (!r.id) return;
    const it = items.get(r.id) || { ticketId:r.id, displayId:r.displayId, title:r.title, logs:0, mins:0, lastDate:'', bill:{}, sprint:'' };
    it.logs++; it.mins += r.mins;
    if (r.date > it.lastDate) { it.lastDate = r.date; it.sprint = r.sprint || it.sprint; it.title = r.title || it.title; }
    it.bill[r.billing] = (it.bill[r.billing]||0)+1;
    items.set(r.id, it);
  });
  const list = [...items.values()].map(it=>({ ...it, billing: Object.entries(it.bill).sort((a,b)=>b[1]-a[1])[0]?.[0]==='Billable' ? 'Billable' : 'Non-billable' }));
  list.sort((a,b)=>b.lastDate.localeCompare(a.lastDate) || b.logs-a.logs);
  return { owner, owners:Object.keys(owners), items:list };
}

function openImportModal(res) {
  const sum = summarizeHistory(res.rows || []);
  const base = res.base;
  const picks = {};
  sum.items.forEach(it=>{
    const existing = S.tickets.find(t=>t.ticketId===it.ticketId);
    const role = existing?.role || guessRole({ name:it.title });
    picks[it.ticketId] = { on:!existing, role, stage:existing?.stage||'' };
  });
  const filterWarn = /owner/i.test(res.filter||'') ? `<div class="pv-note warn">Your Zoho Timesheet has a filter on (“${esc(res.filter)}”). If these aren't your logs, clear the filter in Zoho and import again.</div>` : '';
  const render = () => {
    const nOn = Object.values(picks).filter(p=>p.on).length;
    const card = openModal(`
      <div class="pcm-head">
        <div>
          <div class="eyebrow">Import from Zoho</div>
          <div class="pcm-title">${sum.items.length} ticket${sum.items.length===1?'':'s'} in your last 120 days of logs</div>
          <div class="pcm-sub">${sum.owner?`Logs by <b>${esc(sum.owner)}</b>. `:''}Pick the ones to add and set each one's role and Product Stage. You can change these later.</div>
        </div>
        <button class="pcm-x" id="im-x" title="Close">×</button>
      </div>
      ${filterWarn}
      ${sum.owners.length>1?`<div class="pv-note warn">The list shows logs from ${sum.owners.length} people. Using the most frequent name, ${esc(sum.owner)}.</div>`:''}
      ${!sum.items.length?`<div class="pv-note info">No ticket logs found in the last 120 days. Add tickets by URL instead.</div>`:''}
      <div class="im-list">
        ${sum.items.map(it=>{
          const ex = S.tickets.find(t=>t.ticketId===it.ticketId);
          const p = picks[it.ticketId];
          return `<div class="im-row ${p.on?'on':''} ${ex?'exists':''}" data-tid="${esc(it.ticketId)}">
            <input type="checkbox" class="im-chk" ${p.on?'checked':''} ${ex?'disabled':''}>
            <div class="im-main">
              <div class="im-title"><span class="tk-id">${esc(it.displayId)}</span> ${esc(it.title)} ${ex?'<span class="im-have">Already added</span>':''}</div>
              <div class="im-meta">${it.logs} log${it.logs===1?'':'s'} · ${fmt(it.mins)} · last ${fmtIsoShort(it.lastDate)} · ${it.billing}${it.sprint?` · ${esc(it.sprint)}`:''}</div>
            </div>
            ${ex?'':`<select class="im-role">${ROLES.map(r=>`<option value="${r.id}" ${p.role===r.id?'selected':''}>${r.label}</option>`).join('')}</select>
            ${stageSelectHtml(p.stage, 'im-stage')}`}
          </div>`;}).join('')}
      </div>
      <div class="pcm-foot">
        <button class="btn-tmpl-cancel" id="im-cancel">Cancel</button>
        <button class="btn-cta pcm-cta" id="im-go" ${nOn?'':'disabled'}>Add ${nOn} ticket${nOn===1?'':'s'} →</button>
      </div>
    `, { wide:true });
    card.querySelector('#im-x').onclick = closeModal;
    card.querySelector('#im-cancel').onclick = closeModal;
    card.querySelectorAll('.im-row').forEach(el=>{
      const p = picks[el.dataset.tid];
      el.querySelector('.im-chk').onchange = e => { p.on = e.target.checked; render(); };
      el.querySelector('.im-role')?.addEventListener('change', e => {
        const role = e.target.value;
        if (role!=='work') Object.values(picks).forEach(q=>{ if (q!==p && q.role===role) q.role='work'; });
        p.role = role; p.on = true; render();
      });
      el.querySelector('.im-stage')?.addEventListener('change', e => { p.stage = e.target.value; p.on = true; render(); });
    });
    card.querySelector('#im-go').onclick = () => {
      let added = 0;
      sum.items.forEach(it=>{
        const p = picks[it.ticketId];
        const ex = S.tickets.find(t=>t.ticketId===it.ticketId);
        if (ex) { // refresh what Zoho told us about tickets we already have
          ex.displayId = it.displayId; ex.zohoTitle = it.title; if (it.sprint) ex.sprint = it.sprint;
          ex.health = { status:'ok', checkedAt:Date.now() };
          return;
        }
        if (!p.on || !base) return;
        const url = `https://${base.host||zohoHost()}/workspace/${base.workspace}#${base.project}/itemdetails/${it.ticketId}`;
        const parsed = parseTicketUrl(url);
        const tk = { id:uid(), name:it.title, billing:p.role==='meetings'?'Non-billable':p.role==='product'?'Billable':it.billing,
          url, ticketUrl:parsed.ticketUrl, ticketId:it.ticketId, displayId:it.displayId, zohoTitle:it.title, sprint:it.sprint,
          keywords:'', colorIdx:nextColorIdx(), role:'work', stage:p.stage||'', health:{ status:'ok', checkedAt:Date.now() } };
        S.tickets.push(tk);
        setTicketRole(tk, p.role, true);
        added++;
      });
      if (sum.owner) S.zohoUserName = sum.owner.replace(/\s+/g,' ').trim();
      save(); closeModal(); renderSettings();
      showToast(added ? `Added ${added} ticket${added===1?'':'s'} from Zoho` : 'Tickets refreshed from Zoho');
    };
  };
  render();
}

// ── Overview (GitHub-style heatmap of logged days) ─────────────
// Weekday-only grid (Mon–Fri rows, weeks as columns) from the earliest
// tracked day (or 12 months back, whichever is earlier) through today.
// Click a cell to toggle "Skipped" on a plain day — logged/off days are
// protected so a stray click can't silently drop a synced day.
function overviewRange() {
  const today = new Date(); today.setHours(0,0,0,0);
  let start = new Date(today); start.setDate(start.getDate()-364);
  const keys = Object.keys(S.dayData).sort();
  if (keys.length) {
    const first = new Date(keys[0]+'T00:00:00');
    if (first < start) start = first;
  }
  return { start: getMondayOf(start), end: today };
}

// A day counts as "logged" for the overview when it was synced by the script,
// marked manually logged, or its entries already total the 8h target.
function ovDayState(key, today) {
  if (key > today) return { state:'future' };
  const d = S.dayData[key];
  const mins = dayTotal(key);
  if (d?.off) return { state:'off', reason:d.reason||'Leave' };
  if (d?.skip) return { state:'skip' };
  if (d?.zohoLogged || d?.manualLogged) return { state:'logged', mins, how: d.zohoLogged?'script':'manual' };
  if (mins >= 480) return { state:'full', mins };
  if (mins > 0) return { state:'partial', mins };
  return { state:'empty', mins:0 };
}

function renderOverview() {
  const view = document.getElementById('view-overview');
  const { start, end } = overviewRange();
  const today = dateStr(end);

  // Build week columns of Mon–Fri
  const weeks = [];
  const cursor = new Date(start);
  while (cursor <= end) {
    const col = { monday: new Date(cursor), days: [] };
    for (let i=0;i<5;i++) {
      const d = new Date(cursor); d.setDate(d.getDate()+i);
      col.days.push(d);
    }
    weeks.push(col);
    cursor.setDate(cursor.getDate()+7);
  }

  // Stats over the displayed range (past weekdays only)
  let logged=0, off=0, skipped=0, remaining=0, totalPast=0;
  weeks.forEach(w=>w.days.forEach(d=>{
    const key = dateStr(d);
    if (key > today) return;
    totalPast++;
    const st = ovDayState(key, today).state;
    if (st==='logged'||st==='full') logged++;
    else if (st==='off') off++;
    else if (st==='skip') skipped++;
    else remaining++;
  }));

  // Month labels: mark columns where the Monday's month changes
  let prevMonth = -1;
  const monthLabels = weeks.map(w=>{
    const m = w.monday.getMonth();
    const label = m!==prevMonth ? MONTHS[m] : '';
    prevMonth = m;
    return label;
  });

  const CELL_TITLE = {
    logged: s => `Logged (${s.how==='script'?'by script':'manually'})${s.mins?` · ${fmt(s.mins)}`:''}`,
    full:   s => `${fmt(s.mins)} entered (not yet synced)`,
    partial:s => `${fmt(s.mins)} entered`,
    empty:  () => 'Nothing logged — click to skip',
    off:    s => s.reason,
    skip:   () => 'Skipped — click to un-skip',
    future: () => '',
  };

  view.innerHTML = `
    <div class="view-header">
      <div class="view-header-left">
        <div class="eyebrow">Overview</div>
        <div class="view-title">Logged days</div>
        <div class="view-desc">${fmtShort(start)} ${start.getFullYear()} – today · click a day to skip / un-skip it, drag across a range, or double-click to open its week</div>
      </div>
      <div style="display:flex;gap:8px;align-self:flex-start;flex-wrap:wrap">
        <button class="btn-tmpl-cancel" id="btn-ov-import-plan">⬆ Import plan</button>
        <button class="btn-tmpl-cancel" id="btn-ov-import-backup">⬆ Import backup</button>
        <button class="btn-save-tmpl" id="btn-export-csv">⬇ Export CSV</button>
      </div>
    </div>

    <div class="stats-strip stats-strip-ov">
      <div class="stat-card"><div class="stat-lbl">Logged</div><div class="stat-val" style="color:var(--green)">${logged}</div></div>
      <div class="stat-card"><div class="stat-lbl">Remaining</div><div class="stat-val" style="color:var(--mag)">${remaining}</div></div>
      <div class="stat-card"><div class="stat-lbl">Off / Leave</div><div class="stat-val" style="color:var(--text-md)">${off}</div></div>
      <div class="stat-card"><div class="stat-lbl">Skipped</div><div class="stat-val" style="color:var(--amber)">${skipped}</div></div>
    </div>
    <div class="prog-wrap">
      <div class="prog-track"><div class="prog-fill" style="width:${totalPast?Math.round((logged+off+skipped)/totalPast*100):0}%"></div></div>
      <div class="prog-labels"><span>Days accounted for (logged + off + skipped)</span><span>${logged+off+skipped} / ${totalPast}</span></div>
    </div>

    <div class="hm-scroll">
      <div class="hm-months">${monthLabels.map(l=>`<span class="hm-month">${l}</span>`).join('')}</div>
      <div class="hm-body">
        <div class="hm-dows"><span>Mon</span><span></span><span>Wed</span><span></span><span>Fri</span></div>
        <div class="hm-grid" id="hm-grid">
          ${weeks.map(w=>`<div class="hm-col">${w.days.map(d=>{
            const key = dateStr(d);
            const s = ovDayState(key, today);
            const t = s.state==='future' ? '' :
              `${DAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()} · ${CELL_TITLE[s.state](s)}`;
            return `<span class="hm-cell hc-${s.state}" data-hkey="${key}" title="${esc(t)}"></span>`;
          }).join('')}</div>`).join('')}
        </div>
      </div>
    </div>

    <div class="hm-legend">
      <span class="hm-leg"><span class="hm-cell hc-empty"></span> Nothing</span>
      <span class="hm-leg"><span class="hm-cell hc-partial"></span> Partial</span>
      <span class="hm-leg"><span class="hm-cell hc-full"></span> 8h entered</span>
      <span class="hm-leg"><span class="hm-cell hc-logged"></span> Logged / synced</span>
      <span class="hm-leg"><span class="hm-cell hc-off"></span> Off / Leave</span>
      <span class="hm-leg"><span class="hm-cell hc-skip"></span> Skipped</span>
    </div>

    <div class="runs-box">
      <div class="form-section-title">Recent runs</div>
      <div id="runs-list"></div>
    </div>
  `;

  // Auto-scroll to the most recent weeks
  const scroller = view.querySelector('.hm-scroll');
  if (scroller) scroller.scrollLeft = scroller.scrollWidth;

  // Click OR drag to toggle skip. Logged and off days are protected here —
  // they have their own explicit flows in the Weekly Log (unlock / day menu).
  // Drag semantics: the first cell decides the intent (skip vs un-skip) and
  // the whole selection gets that state — so dragging over a mixed range is
  // deterministic, not per-cell flipping.
  const gridEl = view.querySelector('#hm-grid');
  const isToggleable = key => {
    if (key > today) return false;
    const s = ovDayState(key, today).state;
    return s !== 'logged' && s !== 'off' && s !== 'future';
  };
  let drag = null; // { intent:boolean, keys:Set, shift:boolean }

  gridEl.onmousedown = e => {
    const cell = e.target.closest('.hm-cell');
    if (!cell) return;
    e.preventDefault(); // stop text selection while dragging
    const key = cell.dataset.hkey;
    if (key > today) return;
    const s = ovDayState(key, today).state;
    if (s === 'logged') { showToast('Already logged — unlock it from the Weekly Log if you need to change it'); return; }
    if (s === 'off')    { showToast('Marked as leave — change it from the Weekly Log day menu'); return; }
    drag = { intent: !S.dayData[key]?.skip, keys: new Set([key]), shift: !!e.shiftKey };
    cell.classList.add('hm-sel');
  };

  gridEl.onmouseover = e => {
    if (!drag) return;
    const cell = e.target.closest('.hm-cell');
    if (!cell) return;
    const key = cell.dataset.hkey;
    if (!isToggleable(key) || drag.keys.has(key)) return;
    drag.keys.add(key);
    cell.classList.add('hm-sel');
  };

  const commitDrag = () => {
    if (!drag) return;
    const { intent, keys, shift } = drag;
    drag = null;
    // v4.2.7: a plain click used to toggle Skip by accident (how 10 Jul got skipped).
    if (!heatmapShouldToggle(keys.size, shift)) {
      renderOverview();
      showToast('To skip or un-skip a day, drag across days or Shift-click it. Double-click opens the week.');
      return;
    }
    let changed = 0;
    keys.forEach(key => {
      const day = ensureDay(key);
      if (day.skip !== intent) { day.skip = intent; changed++; }
    });
    if (changed) save();
    renderOverview();
    showToast(keys.size === 1
      ? `${[...keys][0]} ${intent?'skipped':'un-skipped'}`
      : `${changed} day${changed===1?'':'s'} ${intent?'skipped':'un-skipped'}`);
  };
  gridEl.onmouseup = commitDrag;
  gridEl.ondblclick = e => { const c = e.target.closest('.hm-cell'); if (c?.dataset.hkey) gotoWeek(new Date(c.dataset.hkey+'T00:00:00')); };
  gridEl.onmouseleave = () => { if (drag) commitDrag(); };

  document.getElementById('btn-export-csv').onclick = exportCsv;
  document.getElementById('btn-ov-import-plan').onclick = pickPlanFile;
  document.getElementById('btn-ov-import-backup').onclick = () => {
    let inp = document.getElementById('ov-backup-file');
    if (!inp) { inp = document.createElement('input'); inp.type='file'; inp.id='ov-backup-file'; inp.accept='application/json,.json'; inp.style.display='none'; document.body.appendChild(inp); }
    inp.onchange = e => { if (e.target.files[0]) importBackup(e.target.files[0]); e.target.value=''; };
    inp.click();
  };
  renderRunHistory();
}


// ── v4.3 Backfill Queue ────────────────────────────────────────
// Week-by-week autopilot for the backlog. You approve weeks; "Start queue" sends
// the next N approved weeks in ONE run. Per week the background reads Zoho,
// dry-runs, saves, reads back, retries once (tickets Zoho won't select go to
// Product work), and grades the week: every day ≥ its minimum = complete.
const QUEUE_SLACK = 60;          // a full day counts as done at 7:00 (8:00 − 1h)
function queueDayMin(dayData, key) {
  const d = dayData[key] || {};
  const planned = (d.entries||[]).reduce((s,e)=>s+toMins(e.duration),0);
  const target = d.half ? 240 : 480;
  return Math.max(0, Math.min(planned, target) - QUEUE_SLACK);
}
// Weeks with work still to send: past weekdays that have timed entries not yet in
// Zoho and are not logged / off / skipped. Oldest first.
// v4.4: also every past weekday from `from` (the "Backfill from" date) that has
// nothing at all yet ("empty"), so missed months show up even without a plan.
// Today counts only once it is over (empty days must be < today).
function queueDayEmpty(d) {
  return !d || (!d.off && !d.skip && !d.manualLogged && !d.zohoLogged && !(d.entries||[]).some(e=>toMins(e.duration)>0));
}
function queueWeeks(dayData, today, from) {
  const weeks = {};
  const wk = key => { const mon = dateStr(getMondayOf(new Date(key+'T00:00:00')));
    return weeks[mon] || (weeks[mon] = { mon, days:[], mins:0, entries:0, review:0, empty:[], tmpl:0 }); };
  Object.keys(dayData||{}).sort().forEach(key => {
    if (key > today) return;
    const d = dayData[key]; if (!d || d.off || d.skip || d.manualLogged || d.zohoLogged) return;
    const dow = new Date(key+'T00:00:00').getDay(); if (dow===0 || dow===6) return;
    const timed = (d.entries||[]).filter(e=>toMins(e.duration)>0 && !e.inZoho);
    if (!timed.length) return;
    const w = wk(key);
    w.days.push(key);
    w.mins += timed.reduce((s,e)=>s+toMins(e.duration),0);
    w.entries += timed.length;
    w.review += (d.entries||[]).filter(e=>e.needsReview).length;
    if (d.tmplFilled) w.tmpl++;
  });
  if (from && /^\d{4}-\d{2}-\d{2}$/.test(from)) {
    const cur = new Date(from+'T00:00:00'), end = new Date(today+'T00:00:00');
    for (; cur < end; cur.setDate(cur.getDate()+1)) {
      const dow = cur.getDay(); if (dow===0 || dow===6) continue;
      const key = dateStr(cur);
      if (queueDayEmpty((dayData||{})[key])) wk(key).empty.push(key);
    }
  }
  return Object.values(weeks).sort((a,b)=>a.mon.localeCompare(b.mon));
}
// Which weeks the next "Start queue" sends: approved, no open review tags, not
// already graded by an earlier queue run (short/failed weeks wait for Retry).
function queueNextWeeks(weeks, approved, status, n) {
  return weeks.filter(w => approved[w.mon] && !w.review && !(w.empty||[]).length && (!w.days || w.days.length) && !(status[w.mon] && status[w.mon].status && status[w.mon].status !== 'retry'))
    .slice(0, Math.max(1, n|0));
}
function queueFallback(tickets) {
  const tk = (tickets||[]).find(t=>t.role==='product' && t.ticketUrl);
  return tk ? { ticketId:tk.ticketId, ticketUrl:tk.ticketUrl, displayId:tk.displayId||'', sprint:tk.sprint||'', stage:tk.stage||'', billing:tk.billing, ticketName:tk.name } : null;
}
function buildQueueRun(weeks) {
  const entries = [], skipped = [], minByDate = {};
  weeks.forEach(w => w.days.forEach(key => {
    const day = S.dayData[key];
    minByDate[key] = queueDayMin(S.dayData, key);
    day.entries.forEach(e => {
      if (!toMins(e.duration) || e.inZoho) return;
      const tk = S.tickets.find(t=>t.id===e.ticketId);
      if (!tk?.ticketUrl) { skipped.push({ date:key, description:e.note||'(no ticket)', status:'skipped', error:'Ticket no longer exists — reassign it in the Weekly Log.' }); return; }
      entries.push(runEntry(e, key, tk));
    });
  }));
  return { entries, skipped, minByDate };
}
// v4.4: fill the EMPTY days of these weeks from a Week Template. Only days with
// nothing on them are touched; entries are tagged so the row says "from template".
function fillWeeksFromTemplate(mons, tmplId, includeBiweekly, weeks) {
  const wt = S.weekTemplates.find(w=>w.id===tmplId); if (!wt) return 0;
  let n = 0;
  (weeks||[]).filter(w=>mons.includes(w.mon)).forEach(w => w.empty.forEach(key => {
    const dow = WEEK_TMPL_DAYS[new Date(key+'T00:00:00').getDay()-1]; if (!dow) return;
    const src = (wt.days[dow]||[]).filter(e => !e.biweekly || includeBiweekly);
    if (!src.length) return;
    const day = ensureDay(key);
    day.entries = src.map(e=>({ id:uid(), ticketId:e.ticketId, duration:e.duration, note:e.note||'', srcTitle:e.srcTitle, needsReview:!!e.needsReview, fromTemplate:true }));
    day.tmplFilled = true; n++;
  }));
  return n;
}
async function startQueue() {
  if (S.runState?.active) { showToast('A run is already in progress'); return; }
  const weeks = queueWeeks(S.dayData, todayStr(), S.queueFrom);
  const next = queueNextWeeks(weeks, S.queueApproved, S.queueStatus, S.queueN);
  if (!next.length) { showToast('Approve at least one week first'); return; }
  const noStage = [...new Set(next.flatMap(w=>w.days.flatMap(k=>(S.dayData[k].entries||[]).map(e=>S.tickets.find(t=>t.id===e.ticketId)))).filter(t=>t && !t.stage).map(t=>t.name))];
  if (noStage.length) { showToast(`Pick a Product Stage first (Tickets): ${noStage.slice(0,3).join(', ')}`); return; }
  const { entries, skipped, minByDate } = buildQueueRun(next);
  const fallback = queueFallback(S.tickets);
  const res = await chrome.runtime.sendMessage({ type:'START_LOGGING', entries, skipped, mode:'grid', owner:S.zohoUserName, preflight:true,
    queue:{ minByDate, fallback, weeks: next.map(w=>w.mon),
      targetByDate: Object.fromEntries(Object.keys(minByDate).map(k=>[k, S.dayData[k]?.half ? 240 : 480])),
      tmplDays: Object.keys(minByDate).filter(k=>S.dayData[k]?.tmplFilled) } }).catch(()=>null);
  if (!res?.started) { showToast(res?.reason || 'Could not start the queue'); return; }
  showToast(`Queue started: ${next.length} week${next.length===1?'':'s'}. Keep the Zoho window visible; you can stop after the current week.`);
  renderQueue();
}
async function stopQueue() {
  await chrome.runtime.sendMessage({ type:'STOP_QUEUE' }).catch(()=>null);
  showToast('The queue will stop after the week it is on');
}
function saveQueue() { chrome.storage.local.set({ queueApproved:S.queueApproved, queueStatus:S.queueStatus, queueN:S.queueN, queueFrom:S.queueFrom, queueTmpl:S.queueTmpl, queueBiweekly:S.queueBiweekly }); }
// Apply a finished queue run: grade each week, move fallback entries to Product work.
function applyQueueRun(rs) {
  if (!rs?.queue) return;
  Object.entries(rs.weekSummaries||{}).forEach(([mon, sm]) => {
    if (sm.status === 'not run') return;
    S.queueStatus[mon] = { ...sm, at: Date.now() };
  });
  const prod = S.tickets.find(t=>t.role==='product');
  (rs.results||[]).forEach(r => {
    if (!r.movedTo || !prod) return;
    const e = S.dayData[r.date]?.entries?.find(x=>x.id===r.uiId);
    if (e && e.ticketId !== prod.id) { const old = S.tickets.find(t=>t.id===e.ticketId); e.note = `[${displayIdOf(old)||'?'}] ${e.note||''}`.trim(); e.ticketId = prod.id; }
  });
  // A complete week: lock every day whose entries are all in Zoho (short-by-≤1h days included).
  Object.entries(rs.weekSummaries||{}).forEach(([mon, sm]) => {
    if (sm.status !== 'complete') return;
    Object.keys(sm.days||{}).forEach(k => { const d = S.dayData[k]; if (!d) return;
      const timed = (d.entries||[]).filter(e=>toMins(e.duration)>0);
      if (timed.length && timed.every(e=>e.inZoho)) d.zohoLogged = true; });
  });
  saveQueue(); save();
}
function renderQueue() {
  const view = document.getElementById('view-queue'); if (!view) return;
  const today = todayStr();
  if (!S.queueFrom) S.queueFrom = `${new Date().getFullYear()}-01-01`;
  if (S.queueTmpl && !S.weekTemplates.some(w=>w.id===S.queueTmpl)) S.queueTmpl = '';
  if (!S.queueTmpl) S.queueTmpl = S.weekTemplates[0]?.id || '';
  const weeks = queueWeeks(S.dayData, today, S.queueFrom);
  const running = !!(S.runState?.active && S.runState?.queue);
  const next = new Set(queueNextWeeks(weeks, S.queueApproved, S.queueStatus, S.queueN).map(w=>w.mon));
  const done = Object.entries(S.queueStatus).filter(([m,s])=>s.status==='complete' && !weeks.some(w=>w.mon===m)).sort();
  const emptyWeeks = weeks.filter(w=>w.empty.length);
  const ready = weeks.filter(w=>!w.empty.length && w.days.length);
  const lbl = k => `${DAYS[new Date(k+'T00:00:00').getDay()]} ${fmtIsoShort(k)}`;
  const tmplName = S.weekTemplates.find(w=>w.id===S.queueTmpl)?.name || '';
  const stBadge = (w) => { const s = S.queueStatus[w.mon];
    if (w.empty.length) return `<span class="q-badge q-empty" title="${w.empty.length} day${w.empty.length===1?'':'s'} with nothing planned">Empty · ${w.empty.length}d</span>`;
    if (w.review) return '<span class="q-badge q-warn">To review</span>';
    if (!s || s.status==='retry') return next.has(w.mon) ? '<span class="q-badge q-next">Next</span>' : S.queueApproved[w.mon] ? '<span class="q-badge q-appr">Approved</span>' : '<span class="q-badge q-idle">Ready</span>';
    return { complete:'<span class="q-badge q-ok">✓ Complete</span>', short:'<span class="q-badge q-warn">⚠ Short</span>', failed:'<span class="q-badge q-bad">✕ Failed</span>' }[s.status] || ''; };
  const dayCells = w => getWeekDates(new Date(w.mon+'T00:00:00')).map(d => { const k = dateStr(d), dd = S.dayData[k];
    const s = S.queueStatus[w.mon]?.days?.[k];
    if (s != null) return `<td class="pv-cell ${s >= queueDayMin(S.dayData,k) ? 'ok':'warn'}" title="In Zoho after the queue run">${fmt(s)}</td>`;
    if (w.empty.includes(k)) return `<td class="pv-cell q-cell-empty" title="Nothing planned">Empty</td>`;
    if (k >= today && !w.days.includes(k)) return `<td class="pv-cell empty">·</td>`;
    if (!dd || !w.days.includes(k)) return `<td class="pv-cell empty">${dd?.off?'Off':dd?.zohoLogged||dd?.manualLogged?'✓':'–'}</td>`;
    return `<td class="pv-cell${dd.tmplFilled?' q-cell-tmpl':''}">${fmt((dd.entries||[]).filter(e=>!e.inZoho).reduce((a,e)=>a+toMins(e.duration),0))}</td>`; }).join('');
  const wkLabel = w => { const fri = dateStr(getWeekDates(new Date(w.mon+'T00:00:00'))[4]); const y = fri.slice(0,4) !== today.slice(0,4) ? ` ${fri.slice(0,4)}` : '';
    return `${fmtIsoShort(w.mon)} – ${fmtIsoShort(fri)}${y}`; };
  view.innerHTML = `
    <div class="view-header"><div class="view-header-left">
      <div class="eyebrow">Backfill</div>
      <div class="view-title">Backfill Queue</div>
      <div class="view-desc">Every past week since your start date that still needs hours in Zoho. Fill empty weeks from a Week Template, check them, approve, then start. The queue reads Zoho first, so nothing is logged twice and days that are already full are skipped. Days at <b>7:00 or more</b> count as done. Keep the Zoho window visible.</div>
    </div></div>
    <div class="q-panel">
      <div class="q-settings">
        <label class="q-field"><span>Backfill from</span><input type="date" id="q-from" value="${esc(S.queueFrom)}" max="${today}"></label>
        <label class="q-field"><span>Fill empty weeks with</span>
          ${S.weekTemplates.length ? `<select id="q-tmpl">${S.weekTemplates.map(w=>`<option value="${w.id}" ${w.id===S.queueTmpl?'selected':''}>${esc(w.name)}</option>`).join('')}</select>`
            : `<button class="nav-pill" id="q-mk-tmpl">+ Create a Week Template</button>`}</label>
        ${S.weekTemplates.length ? `<label class="q-check"><input type="checkbox" id="q-bi" ${S.queueBiweekly?'checked':''}> Include every-other-week entries</label>` : ''}
        <label class="q-field"><span>Weeks per run</span><input type="number" id="q-n" min="1" max="20" value="${S.queueN}"></label>
      </div>
      <div class="q-actions">
        <div class="q-stats"><b>${ready.length}</b> ready · <b>${emptyWeeks.length}</b> empty · <b>${done.length}</b> done</div>
        <div class="q-btns">
          ${emptyWeeks.length && S.weekTemplates.length ? `<button class="nav-pill" id="q-fill-all" ${running?'disabled':''}>Fill ${emptyWeeks.length} empty week${emptyWeeks.length===1?'':'s'}</button>` : ''}
          <button class="nav-pill" id="q-all" ${ready.length?'':'disabled'}>Approve all ready</button>
          ${running ? `<button class="btn-tmpl-cancel" id="q-stop">Stop after this week</button>` : `<button class="btn-cta q-go" id="q-go" ${next.size?'':'disabled'}>▶ Start queue (${next.size} week${next.size===1?'':'s'})</button>`}
        </div>
      </div>
    </div>
    ${running ? `<div class="pv-note info">Running: week ${(S.runState.ticketIndex||0)+1} of ${S.runState.ticketCount||'?'}${S.runState.currentWeek?` · w/c ${esc(fmtIsoShort(S.runState.currentWeek))}`:''}. Leave the Zoho tab visible.</div>` : ''}
    ${S.runState?.queueHalted && !running ? `<div class="pv-note bad">${esc(S.runState.queueHalted)}</div>` : ''}
    ${emptyWeeks.length && !S.weekTemplates.length ? `<div class="pv-note warn">${emptyWeeks.length} week${emptyWeeks.length===1?' has':'s have'} nothing planned. Create a Week Template to fill them, or import a plan in the Weekly Log.</div>` : ''}
    ${weeks.length ? `<div class="pv-table-wrap q-wrap"><table class="pv-table q-table">
      <colgroup><col class="q-c-ck"><col class="q-c-wk"><col class="q-c-d"><col class="q-c-d"><col class="q-c-d"><col class="q-c-d"><col class="q-c-d"><col class="q-c-tot"><col class="q-c-st"><col class="q-c-act"></colgroup>
      <thead><tr><th class="q-sticky0" title="Approve">✓</th><th class="q-sticky1">Week</th><th class="pv-day">Mon</th><th class="pv-day">Tue</th><th class="pv-day">Wed</th><th class="pv-day">Thu</th><th class="pv-day">Fri</th><th class="pv-day">To send</th><th>Status</th><th class="q-act-h">Actions</th></tr></thead>
      <tbody>${weeks.map(w => { const s = S.queueStatus[w.mon]; const warn = w.days.length ? previewWarnings(getWeekDates(new Date(w.mon+'T00:00:00')).map(d=>dateStr(d)), S.dayData, {}) : [];
        const blocked = w.empty.length ? 'Fill the empty days first' : w.review ? 'Resolve the New · review tags first' : '';
        return `<tr class="${next.has(w.mon)?'q-row-next':''}${w.empty.length?' q-row-empty':''}">
        <td class="q-sticky0"><input type="checkbox" class="q-ck" data-mon="${w.mon}" ${S.queueApproved[w.mon]&&!blocked?'checked':''} ${blocked?`disabled title="${blocked}"`:''}></td>
        <td class="q-sticky1"><div class="q-wk">${wkLabel(w)}</div>
          <div class="pv-tk-meta">${w.entries ? `${w.entries} entries` : 'nothing planned'}${w.tmpl?` · <span class="q-tag">from template · check leaves</span>`:''}${w.review?` · <b class="pv-err">${w.review} to review</b>`:''}${warn.length?` · <span title="${esc(warn.join('\n'))}">⚠ ${warn.length}</span>`:''}${s?.moved?` · ${s.moved} moved`:''}</div></td>
        ${dayCells(w)}
        <td class="pv-cell pv-total">${w.mins ? fmt(w.mins) : '–'}</td>
        <td>${stBadge(w)}</td>
        <td class="q-act">${w.empty.length && S.weekTemplates.length ? `<button class="nav-pill q-fill" data-mon="${w.mon}" title="Fill the empty days from ${esc(tmplName)}">Fill</button>` : ''}${s && s.status!=='retry' && !w.empty.length ? `<button class="nav-pill q-retry" data-mon="${w.mon}" title="Queue this week again (only what is missing is sent)">↻ Retry</button>` : ''}<button class="nav-pill q-open" data-mon="${w.mon}">Open</button></td>
      </tr>`; }).join('')}</tbody></table></div>` : `<div class="tmpl-info">Nothing left to send since ${esc(fmtIsoShort(S.queueFrom))}. Move the start date back, or import a plan (Weekly Log → Import plan).</div>`}
    ${done.length ? `<div class="form-section-title" style="margin-top:18px">Done by the queue (${done.length})</div>
      <div class="q-done">${done.map(([m,s])=>`<span class="q-badge q-ok" title="${esc(Object.entries(s.days||{}).map(([k,v])=>`${lbl(k)} ${fmt(v)}`).join('\n'))}">✓ ${fmtIsoShort(m)}</span>`).join(' ')}</div>` : ''}
  `;
  const q = sel => view.querySelector(sel);
  const n = q('#q-n'); if (n) n.onchange = () => { S.queueN = Math.min(20, Math.max(1, parseInt(n.value,10)||4)); saveQueue(); renderQueue(); };
  const fr = q('#q-from'); if (fr) fr.onchange = () => { if (/^\d{4}-\d{2}-\d{2}$/.test(fr.value) && fr.value <= today) { S.queueFrom = fr.value; saveQueue(); } renderQueue(); };
  const tm = q('#q-tmpl'); if (tm) tm.onchange = () => { S.queueTmpl = tm.value; saveQueue(); renderQueue(); };
  const bi = q('#q-bi'); if (bi) bi.onchange = () => { S.queueBiweekly = bi.checked; saveQueue(); };
  const mk = q('#q-mk-tmpl'); if (mk) mk.onclick = () => switchView('weektmpl');
  const fill = mons => { if (running) return; const k = fillWeeksFromTemplate(mons, S.queueTmpl, S.queueBiweekly, weeks); save();
    showToast(k ? `Filled ${k} day${k===1?'':'s'} from ${tmplName}. Check leaves and holidays, then approve.` : `${tmplName} has no entries for those days`); renderQueue(); };
  const fa = q('#q-fill-all'); if (fa) fa.onclick = () => { if (confirm(`Fill ${emptyWeeks.reduce((a,w)=>a+w.empty.length,0)} empty days in ${emptyWeeks.length} weeks from "${tmplName}"?\n\nOnly days with nothing on them are filled. Mark leaves and holidays as Off before you approve.`)) fill(emptyWeeks.map(w=>w.mon)); };
  view.querySelectorAll('.q-fill').forEach(b => b.onclick = () => fill([b.dataset.mon]));
  view.querySelectorAll('.q-ck').forEach(c => c.onchange = () => { if (c.checked) S.queueApproved[c.dataset.mon] = true; else delete S.queueApproved[c.dataset.mon]; saveQueue(); renderQueue(); });
  const all = q('#q-all'); if (all) all.onclick = () => { ready.filter(w=>!w.review).forEach(w=>{ S.queueApproved[w.mon] = true; }); saveQueue(); renderQueue(); };
  view.querySelectorAll('.q-retry').forEach(b => b.onclick = () => { S.queueStatus[b.dataset.mon] = { status:'retry' }; S.queueApproved[b.dataset.mon] = true; saveQueue(); renderQueue(); });
  view.querySelectorAll('.q-open').forEach(b => b.onclick = () => gotoWeek(new Date(b.dataset.mon+'T00:00:00')));
  const go = q('#q-go'); if (go) go.onclick = startQueue;
  const st = q('#q-stop'); if (st) st.onclick = stopQueue;
}

// ── Recent runs list (audit trail from background's runHistory) ──
function renderRunHistory() {
  const cont = document.getElementById('runs-list');
  if (!cont) return;
  chrome.storage.local.get('runHistory', d => {
    const hist = d.runHistory || [];
    if (!hist.length) { cont.innerHTML = '<div class="entry-empty">No runs yet.</div>'; return; }
    cont.innerHTML = '';
    hist.forEach((h, i) => {
      const dt = new Date(h.finishedAt || h.startedAt);
      const when = `${dt.getDate()} ${MONTHS[dt.getMonth()]} · ${String(dt.getHours()).padStart(2,'0')}:${String(dt.getMinutes()).padStart(2,'0')}`;
      const parts = [];
      if (h.mode==='verify') { if (h.ok) parts.push(`${h.ok} found`); }
      else if (h.dryRun) { parts.push(`${(h.results||[]).filter(r=>r.dryRun).length} passed`); }
      else { parts.push(`${(h.ok||0)-(h.recovered||0)} sent`); if (h.recovered) parts.push(`${h.recovered} already in Zoho`); }
      if (h.failed) parts.push(`${h.failed} ${h.mode==='verify'?'missing':'failed'}`);
      if (h.locked) parts.push(`${h.locked} locked`);
      if (h.skipped && !h.dryRun) parts.push(`${h.skipped} skipped`);
      if (h.recovered && h.mode==='verify') parts.push(`${h.recovered} recovered`);
      const row = document.createElement('div');
      row.className = 'run-hist-row';
      row.innerHTML = `
        <span class="run-hist-mode ${h.mode==='verify'?'rhm-verify':'rhm-log'}">${h.mode==='verify'?'🔍 Verify':h.dryRun?'🧪 Dry run':'⤴ Log'}</span>
        <span class="run-hist-when">${when}</span>
        <span class="run-hist-sum">${parts.join(' · ')||'—'}${h.crashError?' · ⚠ crashed':''}</span>
        <button class="rb-btn run-hist-view" data-i="${i}">View</button>
      `;
      row.querySelector('.run-hist-view').onclick = () => {
        S.logItems = h.results || []; S.logZohoDays = h.zohoDays || {};
        switchView('result'); renderResult();
      };
      cont.appendChild(row);
    });
  });
}

// ── CSV export of all entries in the overview range ─────────────
function exportCsv() {
  const { start, end } = overviewRange();
  const today = dateStr(end);
  const csvEsc = v => `"${String(v??'').replace(/"/g,'""')}"`;
  const rows = [['Date','Day','Status','Ticket','Billing','Duration','Minutes','Note']];
  const cursor = new Date(start);
  while (cursor <= end) {
    const dow = cursor.getDay();
    if (dow >= 1 && dow <= 5) {
      const key = dateStr(cursor);
      const day = S.dayData[key];
      const st = ovDayState(key, today).state;
      const statusLabel = { logged:'Synced', full:'Entered (unsynced)', partial:'Partial', empty:'Empty', off:(day?.reason||'Leave'), skip:'Skipped' }[st] || st;
      if (day?.entries?.length && !day.off && !day.skip) {
        day.entries.forEach(e=>{
          const tk = S.tickets.find(t=>t.id===e.ticketId);
          rows.push([key, DAYS[dow], statusLabel, tk?.name||'Unknown', tk?.billing||'', e.duration, toMins(e.duration), e.note||'']);
        });
      } else if (st!=='empty') {
        rows.push([key, DAYS[dow], statusLabel, '', '', '', 0, '']);
      }
    }
    cursor.setDate(cursor.getDate()+1);
  }
  const csv = rows.map(r=>r.map(csvEsc).join(',')).join('\r\n');
  const blob = new Blob(['\ufeff'+csv], { type:'text/csv;charset=utf-8' }); // BOM so Excel opens UTF-8 cleanly
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `zoho-hours-${todayStr()}.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
  showToast(`Exported ${rows.length-1} rows`);
}

// ── Backup: export / import all extension data ─────────────────
// Insurance while the extension lives outside the Web Store: dev-mode
// reinstalls and repeated test runs can wipe chrome.storage. Export bundles
// everything (tickets, templates, day data incl. sync flags) into one JSON.
const BACKUP_KEYS = ['tickets','templates','weekTemplates','dayData','titleMemory'];

function exportBackup() {
  const payload = {
    app: 'zoho-timelogger',
    version: chrome.runtime.getManifest?.()?.version || 'dev',
    exportedAt: new Date().toISOString(),
    tickets: S.tickets, templates: S.templates, weekTemplates: S.weekTemplates,
    dayData: S.dayData, titleMemory: S.titleMemory,
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type:'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `zoho-timelogger-backup-${todayStr()}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
  const days = Object.keys(S.dayData).length;
  const synced = Object.values(S.dayData).filter(d=>d.zohoLogged||d.manualLogged).length;
  showToast(`Exported ${S.tickets.length} tickets · ${days} days (${synced} synced)`);
}

function importBackup(file) {
  const reader = new FileReader();
  reader.onload = () => {
    let data;
    try { data = JSON.parse(reader.result); }
    catch { showToast('Not a valid JSON file'); return; }
    if (data?.app !== 'zoho-timelogger' || typeof data.dayData !== 'object') {
      showToast('Not a Punchcard backup file'); return;
    }
    const days = Object.keys(data.dayData||{}).length;
    const synced = Object.values(data.dayData||{}).filter(d=>d.zohoLogged||d.manualLogged).length;
    const merge = confirm(
      `Import backup from ${data.exportedAt?.slice(0,10)||'unknown date'}?\n`+
      `${(data.tickets||[]).length} tickets · ${days} days (${synced} marked synced) · ${(data.weekTemplates||[]).length} week templates\n\n`+
      `OK = MERGE (recommended): keep everything here, add only what's missing. Old week templates come in as “History”.\n`+
      `Cancel = other options`
    );
    if (merge) {
      const r = mergeBackup(data);
      renderSettings(); if (S.view==='overview') renderOverview();
      showToast(`Merged: ${r.tAdded} tickets · ${r.dAdded} days · ${r.wAdded} week templates added`);
      return;
    }
    const ok = confirm(`REPLACE all current data with this backup?\n\nEverything in the extension now (tickets, days, templates) is overwritten. This can't be undone.`);
    if (!ok) return;
    S.tickets = data.tickets||[];
    S.templates = data.templates||[];
    S.weekTemplates = data.weekTemplates||[];
    S.dayData = data.dayData||{};
    S.titleMemory = data.titleMemory||{};
    // Re-run color backfill for backups from before the color system
    S.tickets.forEach(t=>{ if (!Number.isInteger(t.colorIdx)) t.colorIdx = nextColorIdx(); });
    // v4 migration for backups made in v3.x: role, stage and health on every ticket
    S.tickets.forEach(t=>{
      if (!t.role) t.role = guessRole(t);
      if (t.stage === undefined) t.stage = '';
      if (!t.health) t.health = { status:'unchecked' };
    });
    save();
    renderSettings();
    showToast(`Imported ${S.tickets.length} tickets · ${days} days`);
  };
  reader.readAsText(file);
}

// ── v4.1: week jump (ISO week picker + next pending week) ──────
function isoWeekStr(d) {
  const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const day = t.getUTCDay() || 7; t.setUTCDate(t.getUTCDate() + 4 - day);
  const y0 = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  const wk = Math.ceil(((t - y0) / 86400000 + 1) / 7);
  return `${t.getUTCFullYear()}-W${String(wk).padStart(2,'0')}`;
}
function mondayFromIsoWeek(v) {
  const m = String(v||'').match(/^(\d{4})-W(\d{2})$/); if (!m) return null;
  const y = +m[1], w = +m[2];
  const jan4 = new Date(y, 0, 4); const mon1 = getMondayOf(jan4);
  const d = new Date(mon1); d.setDate(d.getDate() + (w-1)*7); return d;
}
function gotoWeek(monday) { S.weekMonday = getMondayOf(monday); S.expandedDays = {}; if (S.view !== 'week') switchView('week'); else renderWeek(); }
function weekHasPending(monday) {
  return getWeekDates(monday).some(d => { const s = getDayStatus(d); return s === 'needs'; });
}
function nextPendingWeek(fromMonday) {
  const cur = getMondayOf(new Date());
  const d = new Date(fromMonday); d.setDate(d.getDate()+7);
  for (; d <= cur; d.setDate(d.getDate()+7)) if (weekHasPending(d)) return new Date(d);
  // wrap: oldest pending week in the overview range
  const { start } = overviewRange();
  for (const x = new Date(start); x < fromMonday; x.setDate(x.getDate()+7)) if (weekHasPending(x)) return new Date(x);
  return null;
}

// ── v4.1: Import plan (drafted weeks from the Punchcard brain) ──
// A plan is { app:'punchcard-plan', v:1, workspace, project, days:{ 'YYYY-MM-DD': { off, reason, entries:[
//   { ticketId:'I10833', displayId:'AHS-I10833', name, billing, role, duration:'HH:MM', note, flag } ] } } }.
// Days that already have entries, are synced, marked logged, skipped or off are KEPT as they are.
function dayIsTaken(key) {
  const d = S.dayData[key];
  if (!d) return false;
  if (d.zohoLogged || d.manualLogged || d.skip) return true;
  const es = d.entries || [];
  // Days filled by an earlier plan import (and never synced) can be re-planned.
  if (es.length && es.every(e => e.fromPlan)) return false;
  if (d.off && d.fromPlan) return false;
  return !!(es.length || d.off);
}
// v4.2.7: why Import plan leaves a day alone ('' = it will be filled).
// v4.2.7: Overview heatmap toggles Skip only on a drag over 2+ days or a Shift-click.
function heatmapShouldToggle(cellCount, shift) { return cellCount > 1 || !!shift; }
function dayKeptReason(key) {
  const d = S.dayData[key];
  if (!d) return '';
  if (d.zohoLogged) return 'Logged';
  if (d.manualLogged) return 'Logged manually';
  if (d.skip) return 'Skipped';
  if (!dayIsTaken(key)) return '';
  return d.off ? 'Marked off' : 'Your own entries';
}
function planMonOf(key) { return dateStr(getMondayOf(new Date(key+'T00:00:00'))); }
// Days in the picked weeks that the import keeps as they are, with the reason.
function planKeptDays(plan, monSet) {
  return Object.keys(plan.days||{}).sort()
    .filter(k => !monSet || monSet.has(planMonOf(k)))
    .map(k => ({ date:k, why:dayKeptReason(k), planned:((plan.days[k]||{}).entries||[]).length, off:!!(plan.days[k]||{}).off }))
    .filter(x => x.why);
}
// Skipped days the plan has work for: the 10 Jul case. These can be un-skipped on import.
function unskippableDays(plan, monSet) {
  return planKeptDays(plan, monSet).filter(x => x.why==='Skipped' && !x.off && x.planned>0).map(x => x.date);
}
function planWeeks(plan) {
  const weeks = {};
  Object.keys(plan.days||{}).sort().forEach(key => {
    const mon = dateStr(getMondayOf(new Date(key+'T00:00:00')));
    const w = weeks[mon] || (weeks[mon] = { mon, fill:0, keep:0, off:0, mins:0, flags:0, skipFix:0 });
    const pd = plan.days[key];
    if (dayIsTaken(key)) {
      w.keep++;
      if (dayKeptReason(key)==='Skipped' && !pd.off && (pd.entries||[]).length) { w.skipFix++; (pd.entries||[]).forEach(e => { w.mins += toMins(e.duration); }); }
      return;
    }
    if (pd.off) { w.off++; return; }
    w.fill++;
    (pd.entries||[]).forEach(e => { w.mins += toMins(e.duration); if (e.flag) w.flags++; });
  });
  return Object.values(weeks);
}
function ensurePlanTicket(plan, e) {
  let tk = S.tickets.find(t => t.ticketId === e.ticketId);
  if (tk) { if (e.sprint && !tk.sprint) tk.sprint = e.sprint; if (!tk.stage && STAGES.includes(e.stage)) tk.stage = e.stage; return tk; }
  const mine = zohoWs();
  const ws = plan.workspace || mine?.workspace, pr = plan.project || mine?.project;
  const host = ZOHO_HOST_RE.test(plan.host||'') ? plan.host : zohoHost();
  const url = `https://${host}/workspace/${ws}#${pr}/itemdetails/${e.ticketId}`;
  const p = parseTicketUrl(url);
  tk = { id:uid(), name:e.name, billing:e.billing||'Billable', url, ticketUrl:p.ticketUrl, ticketId:e.ticketId,
    displayId:e.displayId||'', sprint:e.sprint||'', keywords:'', colorIdx:nextColorIdx(), role:'work', stage:STAGES.includes(e.stage)?e.stage:'', health:{status:'unchecked'} };
  S.tickets.push(tk);
  setTicketRole(tk, e.role||'work', true);
  return tk;
}
function applyPlan(plan, monSet, opts = {}) {
  let filled = 0, offd = 0, added = S.tickets.length;
  const unskipped = [];
  if (opts.unskip) unskippableDays(plan, monSet).forEach(k => { S.dayData[k].skip = false; unskipped.push(k); });
  const kept = planKeptDays(plan, monSet);
  Object.keys(plan.days).sort().forEach(key => {
    const mon = dateStr(getMondayOf(new Date(key+'T00:00:00')));
    if (!monSet.has(mon) || dayIsTaken(key)) return;
    const pd = plan.days[key];
    const day = ensureDay(key);
    if (pd.off) { day.off = true; day.fromPlan = true; day.reason = pd.reason || 'Leave'; day.entries = []; offd++; return; }
    day.planMins = (pd.entries||[]).reduce((s,e) => s + toMins(e.duration), 0); // v4.2.7: review warns if this drifts
    day.entries = (pd.entries||[]).map(e => {
      const tk = ensurePlanTicket(plan, e);
      return { id:uid(), ticketId:tk.id, duration:e.duration, note:e.note||'', srcTitle:e.flag ? e.note : '', needsReview:!!e.flag, fromPlan:true };
    });
    filled++;
  });
  save();
  return { filled, offd, newTickets: S.tickets.length - added, unskipped, kept };
}
function openPlanModal(plan) {
  const weeks = planWeeks(plan);
  const pick = {}; weeks.forEach(w => pick[w.mon] = (w.fill + w.skipFix) > 0);
  let unskip = true;
  const render = () => {
    const n = weeks.filter(w => pick[w.mon]).length;
    const picked = new Set(weeks.filter(w => pick[w.mon]).map(w => w.mon));
    const fixable = unskippableDays(plan, picked);
    const keptOther = planKeptDays(plan, picked).filter(x => x.why!=='Logged' && x.why!=='Logged manually' && !(unskip && fixable.includes(x.date)));
    const dl = k => `${DAYS[new Date(k+'T00:00:00').getDay()]} ${fmtIsoShort(k)}`;
    const card = openModal(`
      <div class="pcm-head"><div>
        <div class="eyebrow">Import plan</div>
        <div class="pcm-title">${weeks.length} week${weeks.length===1?'':'s'} drafted</div>
        <div class="pcm-sub">Days you filled yourself, synced, skipped or marked off are kept as they are. Days from an earlier plan import (not yet in Zoho) are replaced with this plan. Imported days land as drafts. Nothing goes to Zoho until you review a week and press “Review &amp; log week”.</div>
      </div><button class="pcm-x" id="pl-x" title="Close">×</button></div>
      <div class="pv-table-wrap"><table class="pv-table">
        <thead><tr><th style="width:34px"><input type="checkbox" id="pl-all" ${weeks.every(w=>pick[w.mon]||!w.fill)?'checked':''}></th><th class="pv-tk">Week</th><th class="pv-day">Days to fill</th><th class="pv-day">Kept as is</th><th class="pv-day">Off</th><th class="pv-day">Hours</th><th class="pv-day">To confirm</th><th></th></tr></thead>
        <tbody>${weeks.map(w => { const m = new Date(w.mon+'T00:00:00'); const f = getWeekDates(m)[4]; return `
          <tr><td><input type="checkbox" class="pl-ck" data-mon="${w.mon}" ${pick[w.mon]?'checked':''} ${(w.fill+w.skipFix)?'':'disabled'}></td>
          <td class="pv-tk">${fmtShort(m)} – ${fmtShort(f)} ${m.getFullYear()}</td>
          <td class="pv-cell">${(w.fill+(unskip?w.skipFix:0))||'–'}</td><td class="pv-cell">${(w.keep-(unskip?w.skipFix:0))||'–'}${w.skipFix?` <span class="pv-n" title="Skipped days the plan has work for">${w.skipFix} skipped</span>`:''}</td><td class="pv-cell">${w.off||'–'}</td>
          <td class="pv-cell">${w.mins?fmt(w.mins):'–'}</td><td class="pv-cell">${w.flags?`<b class="pv-err">${w.flags}</b>`:'–'}</td>
          <td><button class="nav-pill pl-view" data-mon="${w.mon}" ${(w.fill+w.skipFix)?'':'disabled'}>Fill &amp; open →</button></td></tr>`; }).join('')}</tbody>
      </table></div>
      ${fixable.length?`<label class="pv-note warn" style="display:flex;gap:8px;align-items:flex-start;cursor:pointer"><input type="checkbox" id="pl-unskip" ${unskip?'checked':''} style="margin-top:2px"><span><b>${fixable.length} day${fixable.length===1?' is':'s are'} marked Skipped but the plan has work for ${fixable.length===1?'it':'them'}:</b> ${fixable.map(dl).join(', ')}. Un-skip and fill ${fixable.length===1?'it':'them'}.</span></label>`:''}
      ${keptOther.length?`<div class="pv-note info"><b>Kept as they are:</b> ${keptOther.map(x=>`${dl(x.date)} (${x.why})`).join(', ')}.</div>`:''}
      <div class="pv-note info">“To confirm” entries are tickets without a Zoho ID. They sit in Product work and are flagged “New · review”, so you confirm or reassign them before a week can be logged. Your choice is remembered.</div>
      <div class="pcm-foot"><button class="btn-tmpl-cancel" id="pl-cancel">Cancel</button>
        <button class="btn-cta pcm-cta" id="pl-go" ${n?'':'disabled'}>Fill ${n} week${n===1?'':'s'} →</button></div>`, { wide:true });
    card.querySelector('#pl-x').onclick = closeModal;
    card.querySelector('#pl-cancel').onclick = closeModal;
    card.querySelector('#pl-all').onchange = e => { weeks.forEach(w => { if (w.fill+w.skipFix) pick[w.mon] = e.target.checked; }); render(); };
    const us = card.querySelector('#pl-unskip'); if (us) us.onchange = () => { unskip = us.checked; render(); };
    card.querySelectorAll('.pl-ck').forEach(c => c.onchange = () => { pick[c.dataset.mon] = c.checked; render(); });
    const finish = (mons, openMon) => {
      const r = applyPlan(plan, new Set(mons), { unskip });
      closeModal();
      const dl = k => `${DAYS[new Date(k+'T00:00:00').getDay()]} ${fmtIsoShort(k)}`;
      const keptNote = r.kept.filter(x => x.why!=='Logged' && x.why!=='Logged manually' && !r.unskipped.includes(x.date));
      showToast(`Filled ${r.filled} day${r.filled===1?'':'s'}${r.offd?` · ${r.offd} off`:''}${r.newTickets?` · ${r.newTickets} ticket${r.newTickets===1?'':'s'} added`:''}`
        + `${r.unskipped.length?` · un-skipped ${r.unskipped.map(dl).join(', ')}`:''}`
        + `${keptNote.length?` · kept: ${keptNote.slice(0,4).map(x=>`${dl(x.date)} (${x.why})`).join(', ')}${keptNote.length>4?` +${keptNote.length-4} more`:''}`:''}`);
      gotoWeek(new Date((openMon || mons[0]) + 'T00:00:00'));
    };
    card.querySelectorAll('.pl-view').forEach(b => b.onclick = () => finish([b.dataset.mon], b.dataset.mon));
    card.querySelector('#pl-go').onclick = () => { const mons = weeks.filter(w=>pick[w.mon]).map(w=>w.mon); if (mons.length) finish(mons); };
  };
  render();
}
function importPlanFile(file) {
  const reader = new FileReader();
  reader.onload = () => {
    let plan; try { plan = JSON.parse(reader.result); } catch { showToast('Not a valid JSON file'); return; }
    if (plan?.app !== 'punchcard-plan' || typeof plan.days !== 'object') { showToast('Not a Punchcard plan file'); return; }
    openPlanModal(plan);
  };
  reader.readAsText(file);
}
function pickPlanFile() {
  let inp = document.getElementById('plan-file');
  if (!inp) { inp = document.createElement('input'); inp.type='file'; inp.id='plan-file'; inp.accept='application/json,.json'; inp.style.display='none'; document.body.appendChild(inp); }
  inp.onchange = e => { if (e.target.files[0]) importPlanFile(e.target.files[0]); e.target.value=''; };
  inp.click();
}

// ── v4.1: merge a backup instead of replacing everything ───────
function mergeBackup(data) {
  const idMap = {};
  let tAdded = 0, dAdded = 0, wAdded = 0;
  (data.tickets||[]).forEach(ot => {
    let tk = S.tickets.find(t => t.ticketId && t.ticketId === ot.ticketId);
    if (!tk) {
      tk = { ...ot, id:uid(), colorIdx:nextColorIdx() };
      if (!tk.role) tk.role = guessRole(tk);
      if (tk.stage === undefined) tk.stage = '';
      if (!tk.health) tk.health = { status:'unchecked' };
      S.tickets.push(tk); tAdded++;
    }
    idMap[ot.id] = tk.id;
  });
  const remap = list => (list||[]).map(e => ({ ...e, id:uid(), ticketId: idMap[e.ticketId] || e.ticketId }));
  Object.entries(data.dayData||{}).forEach(([key, od]) => {
    if (dayIsTaken(key)) return;
    S.dayData[key] = { ...od, entries: remap(od.entries) };
    dAdded++;
  });
  const have = new Set(S.weekTemplates.map(w => w.name.replace(/^History · /,'')));
  (data.weekTemplates||[]).forEach(w => {
    if (have.has(w.name)) return;
    const days = {}; WEEK_TMPL_DAYS.forEach(dow => days[dow] = remap(w.days?.[dow]));
    S.weekTemplates.push({ id:uid(), name:`History · ${w.name}`, history:true, days }); wAdded++;
  });
  Object.entries(data.titleMemory||{}).forEach(([k,v]) => { if (!S.titleMemory[k] && idMap[v]) S.titleMemory[k] = idMap[v]; });
  save();
  return { tAdded, dAdded, wAdded };
}

// ── Result view ────────────────────────────────────────────────
// v4.2.7: per-day totals Zoho shows after the run (before it, for a dry run).
function zohoDayHours(zohoDays, dayData) {
  return Object.keys(zohoDays||{}).sort().map(date => {
    const target = dayData?.[date]?.half ? 240 : 480;
    const mins = zohoDays[date] || 0;
    return { date, mins, target, ok: mins >= target };
  });
}
function renderResult() {
  const view = document.getElementById('view-result');
  const dayHrs = zohoDayHours(S.logZohoDays, S.dayData);
  const isDry = (S.logItems||[]).some(r => r.dryRun);
  const ok = S.logItems.filter(r=>r.status==='success').length;
  const fail = S.logItems.filter(r=>r.status==='failed').length;
  const locked = S.logItems.filter(r=>r.status==='locked').length;
  const skipped = S.logItems.filter(r=>r.status==='skipped').length;
  const retried = S.logItems.filter(r=>r.attempts>1).length;
  const missing = missingEntriesForRun(S.logItems);
  const summaryParts = [];
  if (ok) summaryParts.push(`${ok} logged`);
  if (locked) summaryParts.push(`${locked} already locked`);
  if (fail) summaryParts.push(`${fail} failed`);
  if (skipped) summaryParts.push(`${skipped} skipped`);

  view.innerHTML=`
    <div class="view-header">
      <div class="view-header-left">
        <div class="eyebrow">Done</div>
        <div class="view-title">${esc(resultSummaryText(S.logItems))}</div>
        ${retried>0?`<div class="view-desc">${retried} entr${retried===1?'y':'ies'} needed retries</div>`:''}
      </div>
    </div>
    ${dayHrs.length?`<div class="rd-hours">
      <div class="rd-hours-t">${isDry?'Zoho before this dry run':'Zoho after this run'} · hours per day</div>
      <div class="rd-hours-row">${dayHrs.map(h=>`<span class="rd-h ${h.ok?'ok':'short'}" title="${h.ok?'Meets':'Below'} the ${fmt(h.target)} day">${DAYS[new Date(h.date+'T00:00:00').getDay()]} ${esc(fmtIsoShort(h.date))} <b>${fmt(h.mins)}</b>${h.ok?' ✓':' ⚠'}</span>`).join('')}</div>
    </div>`:''}
    <div class="result-list">
      ${S.logItems.map(r=>`
        <div class="result-item">
          <div class="result-ico">${r.dryRun?'🧪':r.status==='success'?(r.recovered?'☑️':'✅'):r.status==='locked'?'🔒':r.status==='skipped'?'⚠️':r.status==='failed'?'❌':'❔'}</div>
          <div class="result-date">${esc(r.date||'')}</div>
          <div class="result-desc">
            ${esc(r.description)}
            ${r.status==='locked'?`<div style="font-size:10px;color:var(--text-mu);margin-top:2px">Already approved in Zoho — skipped</div>`:''}
            ${r.recovered?`<div style="font-size:10px;color:var(--green);margin-top:2px">${esc(r.recoveredNote||'Recovered — already in Zoho from a prior attempt, not re-sent')}</div>`:''}
            ${r.dryRun?`<div style="font-size:10px;color:var(--purple);margin-top:2px">${esc(r.recoveredNote||'Dry run passed. Not saved.')}</div>`:''}
            ${r.attempts>1?`<div style="font-size:10px;color:var(--text-mu);margin-top:2px">Attempt ${r.attempts}</div>`:''}
            ${r.error?`<div class="result-err">${esc(r.error)}</div>`:''}
          </div>
        </div>
      `).join('')}
    </div>
    <div class="cta-wrap" style="gap:10px">
      ${missing.entries.length?`<button class="btn-cta" id="btn-rerun-missing" title="Sends every entry in this week that Zoho doesn't hold yet — failed, never sent, or left out of a partial run. Entries already in Zoho are skipped.">↻ Rerun what's missing (${missing.entries.length}) →</button>`:''}
      <button class="btn-cta" style="background:var(--bg-tint-mid);color:var(--text-md);box-shadow:none;" id="btn-back">← Back to week</button>
    </div>
  `;
  document.getElementById('btn-back').onclick=()=>{ switchView('week'); };
  const rerunBtn = document.getElementById('btn-rerun-missing');
  if (rerunBtn) rerunBtn.onclick = rerunMissing;
}

// ── Retry failed only ───────────────────────────────────────────
// Rebuilds a run payload from just the ❌ results of the last run, resolving
// each failed result back to its live entry via uiId. Entries that were edited
// away or whose ticket was deleted since the run are surfaced as skipped
// instead of silently dropped. Successful entries are never re-sent, so a
// partial re-run can't double-log what already landed.
function retryableFailures() {
  return (S.logItems||[]).filter(r=>r.status==='failed' && r.uiId && r.date);
}

async function retryFailedOnly() {
  if (S.runState?.active) { showToast('A logging run is already in progress'); return; }
  const failures = retryableFailures();
  const entries = [], skipped = [];
  failures.forEach(r=>{
    const day = S.dayData[r.date];
    const e = day?.entries.find(x=>x.id===r.uiId);
    if (!e) {
      skipped.push({ date:r.date, description:r.description, status:'skipped', error:'Entry no longer exists — it was removed or edited since the last run.' });
      return;
    }
    const tk = S.tickets.find(t=>t.id===e.ticketId);
    if (!tk?.ticketUrl) {
      skipped.push({ date:r.date, description:e.note||r.description, status:'skipped', error:'Ticket no longer exists — reassign it in the Weekly Log first.' });
      return;
    }
    entries.push(runEntry(e, r.date, tk));
  });
  if (!entries.length && !skipped.length) { showToast('Nothing to retry'); return; }
  if (!entries.length) { S.logItems = skipped; S.logZohoDays = {}; renderResult(); return; }
  const res = await chrome.runtime.sendMessage({ type:'START_LOGGING', entries, skipped, mode:S.engine==='grid'?'grid':'log', owner:S.zohoUserName });
  if (!res?.started) { showToast(res?.reason || 'Could not start the retry run'); return; }
  showToast(`Retrying ${entries.length} failed entr${entries.length===1?'y':'ies'} in the background`);
  switchView('week');
}

// ── Logging ────────────────────────────────────────────────────
async function startLogging() {
  const dates = getWeekDates(S.weekMonday);

  // Hard gate, independent of the button's disabled state — an unresolved ticket
  // guess must never reach Zoho silently. See unresolvedReviewCount().
  const reviewCount = unresolvedReviewCount(dates);
  if (reviewCount > 0) {
    showToast(`${reviewCount} entr${reviewCount===1?'y':'ies'} still ${reviewCount===1?'has':'have'} an unconfirmed ticket guess — resolve the "New · review" tags first`);
    renderWeek();
    return;
  }

  const entries = [];
  const skipped = []; // entries whose ticket was deleted after the entry was created
  dates.forEach(d=>{
    const key=dateStr(d), day=S.dayData[key];
    const status=getDayStatus(d);
    if(!day||day.off||day.skip||day.manualLogged) return;
    if(day.zohoLogged && !S.editUnlocked[key]) return; // skip already-logged unless unlocked
    if(status==='future'&&!S.futureIncluded[key]) return;
    day.entries.forEach(e=>{
      if(!toMins(e.duration)) return;
      const tk=S.tickets.find(t=>t.id===e.ticketId);
      if(!tk?.ticketUrl) {
        skipped.push({ date:key, description:e.note||'(no ticket)', status:'skipped',
          error:'Ticket no longer exists — reassign it in the Weekly Log, then log again.' });
        return;
      }
      entries.push(runEntry(e, key, tk));
    });
  });
  if(!entries.length && !skipped.length){showToast('Nothing to log'); return;}
  if (S.engine === 'grid') { openWeekPreview(entries, skipped); return; }

  // Hand the run to background.js and return immediately. The run is owned by
  // the service worker and all progress is persisted to chrome.storage under
  // `runState` — this UI just mirrors it (see the storage.onChanged listener).
  // That's what lets the user navigate to any week (or close the tab entirely)
  // while logging continues, instead of the run dying with the page context.
  const res = await chrome.runtime.sendMessage({ type:'START_LOGGING', entries, skipped });
  if (!res?.started) {
    showToast(res?.reason || 'Could not start the logging run');
    return;
  }
  showToast(`Logging ${entries.length} entr${entries.length===1?'y':'ies'} in the background — you can keep working`);
  renderWeek(); // picks up the active runState → disables the CTA
}

// ── Mark week as logged (manual reconcile) ─────────────────────
// Replacement for the removed "Verify with Zoho": instead of reading Zoho
// back (fragile against their SPA), the user asserts the truth. One click
// marks every remaining past/today working day of the visible week as
// zohoLogged — for weeks that were logged outside the extension or where
// the flags were lost. Individual days: day menu → "Logged by script".
function markWeekLogged() {
  if (S.runState?.active) { showToast('A run is in progress — wait for it to finish'); return; }
  const dates = getWeekDates(S.weekMonday);
  const targets = [];
  dates.forEach(d=>{
    const key=dateStr(d), day=S.dayData[key];
    if (getDayStatus(d)==='future') return;
    if (day && (day.off || day.skip || day.manualLogged || day.zohoLogged)) return;
    targets.push(key);
  });
  if (!targets.length) { showToast('Every day this week already has a final status'); return; }
  if (!confirm(`Mark ${targets.length} day${targets.length===1?'':'s'} of this week as already logged to Zoho?\n\nThey will be soft-locked ("Logged by script") and excluded from future runs. Only do this if the hours are really in Zoho.`)) return;
  targets.forEach(key=>{
    const day = ensureDay(key);
    day.zohoLogged = true;
    delete S.editUnlocked[key];
  });
  save();
  renderWeek();
  showToast(`${targets.length} day${targets.length===1?'':'s'} marked as logged`);
}

// ── Run mirror: banner + live entry statuses ───────────────────
// Everything below renders FROM runState in storage; nothing here owns the run.

const runBanner = document.createElement('div');
runBanner.id = 'run-banner';
document.body.appendChild(runBanner);

const RUN_CHIP = {
  pending:    { txt:'queued',    cls:'rc-pending' },
  running:    { txt:'logging…',  cls:'rc-running' },
  submitting: { txt:'submitting…', cls:'rc-running' },
  success:    { txt:'✓ logged',  cls:'rc-success' },
  locked:     { txt:'🔒 locked',  cls:'rc-locked' },
  failed:     { txt:'✗ failed',  cls:'rc-failed' },
  skipped:    { txt:'↷ skipped', cls:'rc-failed' },
  unknown:    { txt:'? check manually', cls:'rc-unknown' },
};

// ── Run ETA ─────────────────────────────────────────────────────
// Priority: measured rate of this run → last same-mode run from runHistory →
// static heuristic (per-entry cost + per-ticket tab overhead).
const ETA_STATIC = { log: { perEntry: 9000, perTicket: 16000 }, grid: { perEntry: 6000, perTicket: 70000 } };
let __histRate = {};   // mode → ms per entry, learned from run history
let __histRateLoaded = false;
let runTick = null;

function loadHistRates() {
  if (__histRateLoaded) return;
  __histRateLoaded = true;
  chrome.storage.local.get('runHistory', d => {
    for (const rec of (d.runHistory || [])) {
      const mode = rec.mode || 'log';
      if (!__histRate[mode] && rec.startedAt && rec.finishedAt && rec.entryCount > 0) {
        __histRate[mode] = (rec.finishedAt - rec.startedAt) / rec.entryCount;
      }
    }
  });
}

function fmtEta(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
}

function estimateRunEta(rs) {
  const mode = rs.mode === 'grid' ? 'grid' : 'log';
  const elapsed = Date.now() - (rs.startedAt || Date.now());
  // On a resumed run, doneCount includes entries finished BEFORE the resume —
  // measure the rate only against entries done since this (re)start.
  const doneThisRun = Math.max(0, (rs.doneCount || 0) - (rs.doneAtStart || 0));
  const remainingEntries = Math.max(0, (rs.entryCount || 0) - (rs.doneCount || 0));
  let remainMs;
  if (doneThisRun > 0) {
    remainMs = (elapsed / doneThisRun) * remainingEntries;                // measured
  } else if (__histRate[mode]) {
    remainMs = __histRate[mode] * remainingEntries - elapsed;             // learned
  } else {
    const c = ETA_STATIC[mode];
    remainMs = remainingEntries * c.perEntry + (rs.ticketCount || 1) * c.perTicket - elapsed;
  }
  return `~${fmtEta(remainMs)} left · ${fmtEta(elapsed)} elapsed`;
}

function updateRunBanner() {
  const rs = S.runState;
  if (!rs || (!rs.active && rs.applied && rs.dismissed)) { runBanner.className=''; stopRunTick(); return; }

  // Interrupted run (browser closed / worker killed mid-run) — the user must
  // pick resume or discard before anything else can start; a fresh full run
  // would re-log everything that already landed.
  if (!rs.active && rs.interrupted) {
    stopRunTick();
    const st = Object.values(rs.entryStatus||{});
    const done = st.filter(s=>s.status==='success'||s.status==='locked').length;
    const ambiguous = st.filter(s=>s.status==='submitting'||s.status==='unknown').length;
    const remaining = st.filter(s=>s.status==='pending'||s.status==='running').length;
    runBanner.className = 'show has-fail';
    runBanner.innerHTML = `
      <span>⏸ Logging run interrupted (${esc(rs.interruptReason||'stopped mid-run')}) —
        ${done} done · ${remaining} remaining${ambiguous?` · ${ambiguous} need manual check`:''}</span>
      <button class="rb-btn" id="rb-resume">Resume remaining</button>
      <button class="rb-btn" id="rb-discard">Discard run</button>
    `;
    runBanner.querySelector('#rb-resume').onclick = resumeRun;
    runBanner.querySelector('#rb-discard').onclick = discardRun;
    return;
  }

  if (rs.active) {
    loadHistRates();
    if (!runTick) runTick = setInterval(updateRunBanner, 1000); // keep the ETA ticking
    const tkName = S.tickets.find(t=>t.ticketId===rs.currentTicketId)?.name || rs.currentTicketId || '';
    runBanner.className = 'show running';
    const verb = 'Logging to Zoho';
    const where = rs.mode === 'grid'
      ? `week ${rs.ticketIndex+1}/${rs.ticketCount||'?'}${rs.currentWeek?` · w/c ${esc(fmtIsoShort(rs.currentWeek))}`:''}`
      : `ticket ${rs.ticketIndex+1}/${rs.ticketCount||'?'}${tkName?` · ${esc(tkName)}`:''}`;
    runBanner.innerHTML = `
      <span class="rb-spin"></span>
      <span>${verb} — ${where} · ${rs.doneCount}/${rs.entryCount} entries done
        <span class="rb-eta">${estimateRunEta(rs)}</span></span>
    `;
  } else if (!rs.dismissed) {
    stopRunTick();
    const ok = (rs.results||[]).filter(r=>r.status==='success').length;
    const bad = (rs.results||[]).filter(r=>r.status==='failed').length;
    runBanner.className = `show ${bad?'has-fail':'all-ok'}`;
    const doneMsg = `Run complete — ${resultSummaryText(rs.results)}`;
    runBanner.innerHTML = `
      <span>${bad?'⚠':'✅'} ${doneMsg}</span>
      <button class="rb-btn" id="rb-view">View results</button>
      <button class="rb-x" id="rb-dismiss">×</button>
    `;
    runBanner.querySelector('#rb-view').onclick = () => { S.logItems = rs.results||[]; S.logZohoDays = rs.zohoDays||{}; switchView('result'); renderResult(); };
    runBanner.querySelector('#rb-dismiss').onclick = () => {
      rs.dismissed = true;
      chrome.storage.local.set({ runState: rs });
      updateRunBanner();
    };
  } else {
    runBanner.className='';
    stopRunTick();
  }
}

function stopRunTick() { if (runTick) { clearInterval(runTick); runTick = null; } }

// Decorate any currently-visible week entry rows with their live run status.
function applyRunStatusesToDom() {
  const rs = S.runState;
  if (!rs?.entryStatus) return;
  document.querySelectorAll('.entry-row[data-eid]').forEach(row => {
    const st = rs.entryStatus[row.dataset.eid];
    let chip = row.querySelector('.entry-run-chip');
    if (!st) { if (chip) chip.remove(); return; }
    if (!chip) {
      chip = document.createElement('span');
      chip.className = 'entry-run-chip';
      row.insertBefore(chip, row.firstChild);
    }
    const c = RUN_CHIP[st.status] || RUN_CHIP.pending;
    chip.textContent = c.txt;
    chip.className = `entry-run-chip ${c.cls}`;
    if (st.error) chip.title = st.error;
  });
}

// ── Interrupted-run recovery ────────────────────────────────────
// Resume re-queues only entries that never reached a final state. Entries that
// were mid-submit when the crash hit become 'unknown' — they may already be in
// Zoho, so they're surfaced for a manual check instead of auto re-logged.
async function resumeRun() {
  const res = await chrome.runtime.sendMessage({ type:'RESUME_LOGGING' }).catch(()=>null);
  if (!res?.started) { showToast(res?.reason || 'Could not resume the run'); return; }
  showToast(res.remaining ? `Resuming — ${res.remaining} entr${res.remaining===1?'y':'ies'} left` : 'Nothing left to run — finishing up');
}

function discardRun() {
  const rs = S.runState;
  if (!rs?.interrupted) return;
  Object.entries(rs.entryStatus||{}).forEach(([id, st])=>{
    if (st.status==='pending'||st.status==='running') {
      rs.entryStatus[id] = { status:'skipped', error:'Run discarded after interruption — never attempted.' };
    } else if (st.status==='submitting') {
      rs.entryStatus[id] = { status:'unknown', error:'Interrupted mid-submit — check this entry manually in Zoho before re-logging it.' };
    }
  });
  // Rebuild results so the Result view reflects the discard.
  const byId = {}; (rs.results||[]).forEach(r=>{ if(r.uiId) byId[r.uiId]=r; });
  (rs.entries||[]).forEach(e=>{
    const st = rs.entryStatus[e.uiId];
    if (!byId[e.uiId] && st) byId[e.uiId] = { uiId:e.uiId, date:e.date, description:e.description, status:st.status, error:st.error||null };
  });
  rs.results = Object.values(byId);
  rs.interrupted = false;
  rs.finishedAt = Date.now();
  S.runState = rs;
  chrome.storage.local.set({ runState: rs }); // onChanged listener finalizes it
}

// A reopened dashboard finding runState active must decide: still running, or
// did the worker die with the browser? The heartbeat stamps lastBeatAt every
// 15s — no stamp for 60s means dead. (onStartup in background.js usually
// catches this first; this is the fallback for worker-only deaths.)
function detectDeadRun() {
  const rs = S.runState;
  if (!rs?.active) return;
  const beat = rs.lastBeatAt || rs.startedAt || 0;
  if (Date.now() - beat > 60000) {
    rs.active = false;
    rs.interrupted = true;
    rs.interruptReason = rs.interruptReason || 'Run stopped mid-way (browser or worker closed)';
    S.runState = rs;
    chrome.storage.local.set({ runState: rs });
  }
}

// Consume a finished run exactly once: mark fully-successful days as
// zohoLogged, stash results for the Result view, flag runState as applied.
function finalizeRun(rs) {
  if (!rs || rs.active || rs.applied || rs.interrupted) return;
  S.logItems = rs.results || [];
  S.logZohoDays = rs.zohoDays || {};
  // v4: remember which sprint each ticket was found in, so the next run goes straight there
  Object.entries(rs.learnedSprints || {}).forEach(([ticketId, sprint])=>{
    S.tickets.filter(t=>t.ticketId===ticketId).forEach(t=>{ t.sprint = sprint; });
  });
  // v4.2.3: lock a day only when Zoho holds ALL of its entries (see applyResultsToDays)
  applyResultsToDays(S.logItems, rs.zohoDays);
  applyQueueRun(rs);   // v4.3
  save();
  try { chrome.action?.setBadgeText?.({ text:'' }); } catch(e) {}
  rs.applied = true;
  S.runState = rs;
  chrome.storage.local.set({ runState: rs });
  S.logDone = true;
  if (rs.crashError) showToast('Run crashed: '+rs.crashError);
  if (S.view === 'week') renderWeek(); // refresh day badges ("Logged by script" etc.)
  if (S.view === 'queue') renderQueue();
  updateRunBanner();
}

// Mirror background progress. Fires in this tab for every runState write the
// service worker makes — regardless of which week/view the user is on.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.runState) return;
  S.runState = changes.runState.newValue || null;
  updateRunBanner();
  if (S.view === 'queue' && S.runState?.queue) { clearTimeout(window.__qT); window.__qT = setTimeout(renderQueue, 400); }
  applyRunStatusesToDom();
  if (S.runState && !S.runState.active && !S.runState.applied) finalizeRun(S.runState);
});

// ── Toast ──────────────────────────────────────────────────────
let toastTimer;
function showToast(msg) {
  const t=document.getElementById('toast');
  t.textContent=msg; t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer=setTimeout(()=>t.classList.remove('show'),2200);
}


// ── What's new (one-time, shown after an update to existing users) ──
function maybeShowWhatsNew() {
  let ver = '';
  try { ver = chrome.runtime.getManifest().version; } catch (e) { return; }
  if (S.seenVersion === ver) return;
  const existing = !!(S.onboarded || (S.tickets && S.tickets.length) || (S.weekTemplates && S.weekTemplates.length) || Object.keys(S.dayData || {}).length);
  const mark = () => { S.seenVersion = ver; chrome.storage.local.set({ seenVersion: ver }); };
  if (!existing) { mark(); return; } // fresh install: nothing to explain
  const el = document.createElement('div');
  el.id = 'pc-whatsnew';
  el.innerHTML = `
    <div class="pcm-backdrop"></div>
    <div class="pcm-card" role="dialog" aria-modal="true" aria-label="What's new in Punchcard">
      <div class="pcm-head"><div><div class="wn-tag">UPDATED TO ${ver}</div><div class="pcm-title">What's new in Punchcard</div>
        <div class="pcm-sub">Your tickets, templates and saved weeks are untouched. Here is what changed and what to expect.</div></div>
        <button class="pcm-x" id="wn-x" aria-label="Close">×</button></div>
      <div class="wn-sec">New</div>
      <ul class="wn-list">
        <li><b>Faster, safer logging.</b> Hours are entered through Zoho's "Add Weekly Logs" grid in small batches, with a dry run before every save and a read-back after.</li>
        <li><b>No double logging.</b> Punchcard reads what Zoho already has first. Days that are already full are skipped.</li>
        <li><b>Backfill Queue</b> (new tab). Lists every past week that still needs hours. Approve weeks and Punchcard logs them one by one.</li>
        <li><b>Fill from Week Template.</b> Fills empty days in the queue from your Week Template. Check leaves and holidays before approving.</li>
        <li><b>Clearer results.</b> After a run you see how many entries were sent, how many were already in Zoho, and what to check.</li>
      </ul>
      <div class="wn-sec">What to expect</div>
      <ul class="wn-list">
        <li>Keep the Zoho window visible during a run. Chrome slows down hidden tabs.</li>
        <li>Zoho may auto-approve logs on save, so review each week before you approve it.</li>
        <li>Open <b>Tickets</b> once and check each ticket's role and Product Stage. Zoho needs a Product Stage on every row.</li>
        <li>The first run on an old week reads the Zoho timesheet, so it can take a little longer.</li>
      </ul>
      <div class="wn-sec">You can skip</div>
      <ul class="wn-list">
        <li><b>Import plan</b> is only for teams that generate a JSON plan. Ignore it if you log by hand or from templates.</li>
        <li><b>Backfill Queue</b> is only needed if you have missed weeks.</li>
      </ul>
      <div class="pcm-foot"><button class="btn-cta pcm-cta" id="wn-ok">Got it</button></div>
    </div>`;
  document.body.appendChild(el);
  el.classList.add('show');
  const close = () => { el.remove(); mark(); };
  el.querySelector('#wn-ok').onclick = close;
  el.querySelector('#wn-x').onclick = close;
  el.querySelector('.pcm-backdrop').onclick = close;
}

// ── Init ───────────────────────────────────────────────────────
loadState().then(()=>{
  try { chrome.action?.setBadgeText?.({ text:'' }); } catch(e) {}
  switchView('week');
  maybeShowWhatsNew();
  if (S.repaired423?.length) setTimeout(()=>showToast(`v4.2.3: unlocked ${S.repaired423.length} day${S.repaired423.length===1?'':'s'} only partly in Zoho (${S.repaired423.map(k=>fmtIsoShort(k)).join(', ')})`), 600);
  // Resume UI for a run that's still going (or finished while this tab was
  // closed) — the run itself lives in background.js + storage, not here.
  if (S.runState) {
    detectDeadRun(); // active run + dead heartbeat ⇒ flip to interrupted (resume/discard banner)
    updateRunBanner();
    applyRunStatusesToDom();
    if (!S.runState.active && !S.runState.applied) finalizeRun(S.runState);
  }
});
