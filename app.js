// ── Helpers ────────────────────────────────────────────────────
const DAYS = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const MTG_KW = ['standup','call','sync','huddle','review','meeting','1:1','qa','interview','demo','catchup','check-in'];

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
function uid() { return Math.random().toString(36).slice(2,9); }

function parseTicketUrl(raw) {
  const m = raw.trim().match(/https:\/\/sprints\.zoho\.in\/workspace\/([^#]+)#([^/]+)\/itemdetails\/([^/]+)/);
  if (!m) return null;
  return { workspace:m[1], project:m[2], ticketId:m[3], ticketUrl:`https://sprints.zoho.in/workspace/${m[1]}#${m[2]}/itemdetails/${m[3]}/loghours` };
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
  const fallback = tickets.find(t=>isMtg?t.billing==='Non-billable':t.billing==='Billable') || tickets[0];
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
};

// ── Storage ────────────────────────────────────────────────────
async function loadState() {
  return new Promise(resolve => {
    chrome.storage.local.get(['tickets','templates','template','dayData','titleMemory','weekTemplates','runState','onboarded'], d => {
      S.tickets = d.tickets || [];
      S.onboarded = !!d.onboarded;
      S.dayData = d.dayData || {};
      S.titleMemory = d.titleMemory || {};
      S.weekTemplates = d.weekTemplates || [];
      S.runState = d.runState || null;
      // Backfill colorIdx on tickets created before the color system existed
      let colored = false;
      S.tickets.forEach(t=>{
        if (!Number.isInteger(t.colorIdx)) { t.colorIdx = nextColorIdx(); colored = true; }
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
function save() { chrome.storage.local.set({ tickets:S.tickets, templates:S.templates, dayData:S.dayData, titleMemory:S.titleMemory, weekTemplates:S.weekTemplates, onboarded:S.onboarded }); }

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
      <input class="form-inp ntf-url" placeholder="https://sprints.zoho.in/workspace/…" value="${esc(d.url)}">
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
    { done: hasTicket,  title: 'Add your first ticket',  sub: 'Paste a Zoho Sprints ticket URL under Tickets', act: 'tickets' },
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
    <div class="view-header">
      <div class="view-header-left">
        <div class="eyebrow">Weekly Log</div>
        <div class="view-title">${fmtShort(S.weekMonday)} – ${fmtShort(weekEnd)} ${S.weekMonday.getFullYear()}</div>
      </div>
      <div class="week-nav">
        <button class="nav-pill" id="btn-prev">← Prev</button>
        <button class="nav-pill active" id="btn-this">This week</button>
        <button class="nav-pill" id="btn-next" ${isCurrentWeek?'disabled':''}>Next →</button>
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
      <button class="btn-cta" id="btn-log-week">Log week to Zoho →</button>
      <button class="btn-cta btn-cta-ghost" id="btn-mark-week-logged" title="Mark every remaining working day this week as already logged to Zoho — for weeks you logged outside the extension">✓ Mark week as logged</button>
    </div>
  `;

  dates.forEach(d=>renderDayCard(d));
  wireOnboarding();

  document.getElementById('btn-prev').onclick = ()=>{ S.weekMonday=new Date(S.weekMonday); S.weekMonday.setDate(S.weekMonday.getDate()-7); S.expandedDays={}; renderWeek(); };
  document.getElementById('btn-next').onclick = ()=>{ if(!isCurrentWeek){S.weekMonday=new Date(S.weekMonday); S.weekMonday.setDate(S.weekMonday.getDate()+7); S.expandedDays={}; renderWeek();} };
  document.getElementById('btn-this').onclick = ()=>{ S.weekMonday=getMondayOf(new Date()); S.expandedDays={}; renderWeek(); };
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

// ── Settings / Tickets view ────────────────────────────────────
function renderSettings() {
  const view = document.getElementById('view-settings');
  view.innerHTML = `
    <div class="view-header">
      <div class="view-header-left">
        <div class="eyebrow">Configuration</div>
        <div class="view-title">Ticket setup</div>
        <div class="view-desc">Add your Zoho Sprints ticket URLs. The extension parses the ticket ID automatically.</div>
      </div>
    </div>
    <div class="ticket-list" id="ticket-list"></div>
    <div class="add-ticket-form">
      <div class="form-section-title">Add Ticket</div>
      <div class="form-field">
        <div class="form-label">Display name</div>
        <input class="form-inp" id="new-name" placeholder="e.g. Meetings &amp; Syncs" value="${esc(S.newName)}">
      </div>
      <div class="form-field">
        <div class="form-label">Billing type</div>
        <div class="billing-toggle">
          <button class="billing-opt ${S.newBilling==='Billable'?'active-bill':''}" data-billing="Billable">Billable</button>
          <button class="billing-opt ${S.newBilling==='Non-billable'?'active-nonbill':''}" data-billing="Non-billable">Non-billable</button>
        </div>
      </div>
      <div class="form-field">
        <div class="form-label">Zoho ticket URL</div>
        <input class="form-inp" id="new-url" placeholder="https://sprints.zoho.in/workspace/…" value="${esc(S.newUrl)}">
        <div id="url-parsed" style="font-size:11px;margin-top:5px;color:var(--text-mu)"></div>
      </div>
      <div class="form-field">
        <div class="form-label">Keywords (comma-separated, optional)</div>
        <input class="form-inp" id="new-keywords" placeholder="e.g. standup, 1:1, tata 1mg" value="${esc(S.newKeywords)}">
        <div style="font-size:11px;margin-top:5px;color:var(--text-mu)">The ticket's display name is always matched too — keywords are extra phrases to catch (e.g. an Epic or client name).</div>
      </div>
      <button class="btn-add-ticket-submit" id="btn-add-ticket">Add ticket</button>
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

  document.getElementById('btn-export-backup').onclick = exportBackup;
  const backupFile = document.getElementById('backup-file');
  document.getElementById('btn-import-backup').onclick = () => backupFile.click();
  backupFile.onchange = e => { if (e.target.files[0]) importBackup(e.target.files[0]); e.target.value=''; };

  document.getElementById('new-name').oninput = e=>{ S.newName=e.target.value; };
  document.getElementById('new-keywords').oninput = e=>{ S.newKeywords=e.target.value; };
  document.getElementById('new-url').oninput = e=>{
    S.newUrl=e.target.value;
    const p=parseTicketUrl(e.target.value);
    const el=document.getElementById('url-parsed');
    if(p) el.innerHTML=`<span style="color:var(--green)">✓ Ticket: ${esc(p.ticketId)} · Workspace: ${esc(p.workspace)}</span>`;
    else if(e.target.value.trim()) el.innerHTML=`<span style="color:var(--mag)">✗ Could not parse — paste the full ticket URL</span>`;
    else el.innerHTML='';
  };
  document.querySelectorAll('.billing-opt').forEach(btn=>{
    btn.onclick=()=>{ S.newBilling=btn.dataset.billing; renderSettings(); };
  });
  document.getElementById('btn-add-ticket').onclick=()=>{
    if(!S.newName.trim()){showToast('Enter a display name');return;}
    const p=parseTicketUrl(S.newUrl);
    if(!p){showToast('Enter a valid Zoho ticket URL');return;}
    S.tickets.push({ id:uid(), name:S.newName.trim(), billing:S.newBilling, url:S.newUrl, ticketUrl:p.ticketUrl, ticketId:p.ticketId, keywords:S.newKeywords.trim(), colorIdx:nextColorIdx() });
    S.newName=''; S.newUrl=''; S.newKeywords=''; save(); renderSettings();
    showToast(`Ticket "${S.tickets[S.tickets.length-1].name}" added`);
  };
}

function renderTicketList() {
  const cont = document.getElementById('ticket-list');
  if(!cont) return;
  if(!S.tickets.length){ cont.innerHTML='<div style="color:var(--text-mu);font-size:12px;padding:4px 0 12px">No tickets yet — add one below.</div>'; return; }
  cont.innerHTML='';
  S.tickets.forEach((tk,idx)=>{
    const urlParsed = parseTicketUrl(tk.url||'');
    const urlParsedHtml = urlParsed
      ? `<span style="color:var(--green)">✓ Ticket: ${esc(urlParsed.ticketId)} · Workspace: ${esc(urlParsed.workspace)}</span>`
      : `<span style="color:var(--mag)">✗ Could not parse this URL</span>`;
    const row=document.createElement('div');
    row.className='ticket-row';
    row.innerHTML=`
      <div class="ticket-row-top">
        <span class="tk-color-chip" style="background:${tkColor(tk).fg}" title="Auto-assigned ticket color"></span>
        <input class="form-inp tk-name-inp" value="${esc(tk.name)}" placeholder="Display name">
        <button class="btn-remove-tk" data-idx="${idx}">Remove</button>
      </div>
      <div class="billing-toggle tk-billing-toggle">
        <button type="button" class="billing-opt tk-bill-opt ${tk.billing==='Billable'?'active-bill':''}" data-billing="Billable">Billable</button>
        <button type="button" class="billing-opt tk-bill-opt ${tk.billing==='Non-billable'?'active-nonbill':''}" data-billing="Non-billable">Non-billable</button>
      </div>
      <input class="form-inp tk-url-inp" value="${esc(tk.url||'')}" placeholder="Zoho ticket URL">
      <div class="tk-url-parsed">${urlParsedHtml}</div>
      <input class="form-inp tk-keywords-inp" placeholder="Keywords (comma-separated)…" value="${esc(tk.keywords||'')}">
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
      S.tickets.splice(idx,1); save(); renderSettings();
    };

    row.querySelector('.tk-name-inp').onblur=e=>{
      const v = e.target.value.trim();
      if (!v) { e.target.value = tk.name; showToast('Display name cannot be empty'); return; }
      tk.name = v; save();
    };

    row.querySelectorAll('.tk-bill-opt').forEach(btn=>{
      btn.onclick = () => { tk.billing = btn.dataset.billing; save(); renderSettings(); };
    });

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
      const p = parseTicketUrl(raw);
      if (!p) {
        showToast('Could not parse that URL — reverted to the previous one');
        e.target.value = tk.url||'';
        urlParsedEl.innerHTML = urlParsedHtml;
        return;
      }
      tk.url = raw; tk.ticketUrl = p.ticketUrl; tk.ticketId = p.ticketId; save();
    };

    row.querySelector('.tk-keywords-inp').onblur=e=>{ tk.keywords=e.target.value.trim(); save(); };
    cont.appendChild(row);
  });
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
        <div class="view-desc">${fmtShort(start)} ${start.getFullYear()} – today · click a day to skip / un-skip it, or drag across a range</div>
      </div>
      <button class="btn-save-tmpl" id="btn-export-csv" style="align-self:flex-start">⬇ Export CSV</button>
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
  let drag = null; // { intent:boolean, keys:Set }

  gridEl.onmousedown = e => {
    const cell = e.target.closest('.hm-cell');
    if (!cell) return;
    e.preventDefault(); // stop text selection while dragging
    const key = cell.dataset.hkey;
    if (key > today) return;
    const s = ovDayState(key, today).state;
    if (s === 'logged') { showToast('Already logged — unlock it from the Weekly Log if you need to change it'); return; }
    if (s === 'off')    { showToast('Marked as leave — change it from the Weekly Log day menu'); return; }
    drag = { intent: !S.dayData[key]?.skip, keys: new Set([key]) };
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
    const { intent, keys } = drag;
    drag = null;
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
  gridEl.onmouseleave = () => { if (drag) commitDrag(); };

  document.getElementById('btn-export-csv').onclick = exportCsv;
  renderRunHistory();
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
      if (h.ok) parts.push(`${h.ok} ${h.mode==='verify'?'found':'logged'}`);
      if (h.failed) parts.push(`${h.failed} ${h.mode==='verify'?'missing':'failed'}`);
      if (h.locked) parts.push(`${h.locked} locked`);
      if (h.skipped) parts.push(`${h.skipped} skipped`);
      if (h.recovered) parts.push(`${h.recovered} recovered`);
      const row = document.createElement('div');
      row.className = 'run-hist-row';
      row.innerHTML = `
        <span class="run-hist-mode ${h.mode==='verify'?'rhm-verify':'rhm-log'}">${h.mode==='verify'?'🔍 Verify':'⤴ Log'}</span>
        <span class="run-hist-when">${when}</span>
        <span class="run-hist-sum">${parts.join(' · ')||'—'}${h.crashError?' · ⚠ crashed':''}</span>
        <button class="rb-btn run-hist-view" data-i="${i}">View</button>
      `;
      row.querySelector('.run-hist-view').onclick = () => {
        S.logItems = h.results || [];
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
    const ok = confirm(
      `Import backup from ${data.exportedAt?.slice(0,10)||'unknown date'}?\n\n`+
      `${(data.tickets||[]).length} tickets · ${days} days (${synced} marked synced)\n\n`+
      `This REPLACES all current data in the extension.`
    );
    if (!ok) return;
    S.tickets = data.tickets||[];
    S.templates = data.templates||[];
    S.weekTemplates = data.weekTemplates||[];
    S.dayData = data.dayData||{};
    S.titleMemory = data.titleMemory||{};
    // Re-run color backfill for backups from before the color system
    S.tickets.forEach(t=>{ if (!Number.isInteger(t.colorIdx)) t.colorIdx = nextColorIdx(); });
    save();
    renderSettings();
    showToast(`Imported ${S.tickets.length} tickets · ${days} days`);
  };
  reader.readAsText(file);
}

// ── Result view ────────────────────────────────────────────────
function renderResult() {
  const view = document.getElementById('view-result');
  const ok = S.logItems.filter(r=>r.status==='success').length;
  const fail = S.logItems.filter(r=>r.status==='failed').length;
  const locked = S.logItems.filter(r=>r.status==='locked').length;
  const skipped = S.logItems.filter(r=>r.status==='skipped').length;
  const retried = S.logItems.filter(r=>r.attempts>1).length;
  const retryable = retryableFailures();
  const summaryParts = [];
  if (ok) summaryParts.push(`${ok} logged`);
  if (locked) summaryParts.push(`${locked} already locked`);
  if (fail) summaryParts.push(`${fail} failed`);
  if (skipped) summaryParts.push(`${skipped} skipped`);

  view.innerHTML=`
    <div class="view-header">
      <div class="view-header-left">
        <div class="eyebrow">Done</div>
        <div class="view-title">${summaryParts.join(', ')||'Nothing logged'}</div>
        ${retried>0?`<div class="view-desc">${retried} entr${retried===1?'y':'ies'} needed retries</div>`:''}
      </div>
    </div>
    <div class="result-list">
      ${S.logItems.map(r=>`
        <div class="result-item">
          <div class="result-ico">${r.status==='success'?'✅':r.status==='locked'?'🔒':r.status==='skipped'?'⚠️':'❌'}</div>
          <div class="result-date">${esc(r.date||'')}</div>
          <div class="result-desc">
            ${esc(r.description)}
            ${r.status==='locked'?`<div style="font-size:10px;color:var(--text-mu);margin-top:2px">Already approved in Zoho — skipped</div>`:''}
            ${r.recovered?`<div style="font-size:10px;color:var(--green);margin-top:2px">Recovered — already in Zoho from a prior attempt, not re-sent</div>`:''}
            ${r.attempts>1?`<div style="font-size:10px;color:var(--text-mu);margin-top:2px">Attempt ${r.attempts}</div>`:''}
            ${r.error?`<div class="result-err">${esc(r.error)}</div>`:''}
          </div>
        </div>
      `).join('')}
    </div>
    <div class="cta-wrap" style="gap:10px">
      ${retryable.length?`<button class="btn-cta" id="btn-retry-failed">↻ Retry failed (${retryable.length}) →</button>`:''}
      <button class="btn-cta" style="background:var(--bg-tint-mid);color:var(--text-md);box-shadow:none;" id="btn-back">← Back to week</button>
    </div>
  `;
  document.getElementById('btn-back').onclick=()=>{ switchView('week'); };
  const retryBtn = document.getElementById('btn-retry-failed');
  if (retryBtn) retryBtn.onclick = retryFailedOnly;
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
    entries.push({ uiId:e.id, date:r.date, ticketUrl:tk.ticketUrl, ticketId:tk.ticketId, duration:e.duration, billing:tk.billing, description:e.note||tk.name });
  });
  if (!entries.length && !skipped.length) { showToast('Nothing to retry'); return; }
  if (!entries.length) { S.logItems = skipped; renderResult(); return; }
  const res = await chrome.runtime.sendMessage({ type:'START_LOGGING', entries, skipped });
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
      entries.push({ uiId:e.id, date:key, ticketUrl:tk.ticketUrl, ticketId:tk.ticketId, duration:e.duration, billing:tk.billing, description:e.note||tk.name });
    });
  });
  if(!entries.length && !skipped.length){showToast('Nothing to log'); return;}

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
const ETA_STATIC = { log: { perEntry: 9000, perTicket: 16000 } };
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
  const mode = 'log';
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
    runBanner.innerHTML = `
      <span class="rb-spin"></span>
      <span>${verb} — ticket ${rs.ticketIndex+1}/${rs.ticketCount||'?'}${tkName?` · ${esc(tkName)}`:''} · ${rs.doneCount}/${rs.entryCount} entries done
        <span class="rb-eta">${estimateRunEta(rs)}</span></span>
    `;
  } else if (!rs.dismissed) {
    stopRunTick();
    const ok = (rs.results||[]).filter(r=>r.status==='success').length;
    const bad = (rs.results||[]).filter(r=>r.status==='failed').length;
    runBanner.className = `show ${bad?'has-fail':'all-ok'}`;
    const doneMsg = `Run complete — ${ok} logged${bad?`, ${bad} failed`:''}`;
    runBanner.innerHTML = `
      <span>${bad?'⚠':'✅'} ${doneMsg}</span>
      <button class="rb-btn" id="rb-view">View results</button>
      <button class="rb-x" id="rb-dismiss">×</button>
    `;
    runBanner.querySelector('#rb-view').onclick = () => { S.logItems = rs.results||[]; switchView('result'); renderResult(); };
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
  const byDate = {};
  S.logItems.forEach(r=>{ if(r.date) (byDate[r.date]=byDate[r.date]||[]).push(r); });
  Object.entries(byDate).forEach(([date, items])=>{
    const allDone = items.every(r=>r.status==='success'||r.status==='locked');
    if (allDone && S.dayData[date]) { S.dayData[date].zohoLogged = true; delete S.editUnlocked[date]; }
  });
  save();
  try { chrome.action?.setBadgeText?.({ text:'' }); } catch(e) {}
  rs.applied = true;
  S.runState = rs;
  chrome.storage.local.set({ runState: rs });
  S.logDone = true;
  if (rs.crashError) showToast('Run crashed: '+rs.crashError);
  if (S.view === 'week') renderWeek(); // refresh day badges ("Logged by script" etc.)
  updateRunBanner();
}

// Mirror background progress. Fires in this tab for every runState write the
// service worker makes — regardless of which week/view the user is on.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.runState) return;
  S.runState = changes.runState.newValue || null;
  updateRunBanner();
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

// ── Init ───────────────────────────────────────────────────────
loadState().then(()=>{
  try { chrome.action?.setBadgeText?.({ text:'' }); } catch(e) {}
  switchView('week');
  // Resume UI for a run that's still going (or finished while this tab was
  // closed) — the run itself lives in background.js + storage, not here.
  if (S.runState) {
    detectDeadRun(); // active run + dead heartbeat ⇒ flip to interrupted (resume/discard banner)
    updateRunBanner();
    applyRunStatusesToDom();
    if (!S.runState.active && !S.runState.applied) finalizeRun(S.runState);
  }
});
