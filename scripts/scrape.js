const fs = require('fs');
const path = require('path');
const dns = require('dns');
const ical = require('node-ical');
const { tagInterests } = require('./interests');   // 2026-11-12: scrape-time interest tagging (events.interests[])

dns.setDefaultResultOrder('ipv4first');
process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";

const baseHeaders = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
};

const SCRAPE_HORIZON_DAYS = 60;

const sportsList = ['Baseball', 'Softball', 'Track', 'Soccer', 'Lacrosse', 'Tennis', 'Volleyball', 'Wrestling', 'Basketball', 'Football', 'Field Hockey', 'Golf', 'Cross Country', 'Cheerleading', 'Swimming', 'Bowling', 'Rugby', 'Fencing', 'Esports', 'Archery'];

// Resolve an event's end time for events.json serialization. Returns an ISO
// string when the source carries an explicit end that should be persisted;
// otherwise returns undefined and the consumer (app.js getEventEndTime,
// events_ics.php) falls back to a sport/type default at render time. Rules:
//   - Non-all-day: pass through any explicit end > start.
//   - All-day: skip unless iCal end is materially after start (>25h). Single-
//     day all-day events have iCal end = next-day-midnight per RFC 5545
//     exclusive-end semantics, which would falsely flag them as multi-day on
//     the frontend (where the rule is duration > 12h). True multi-day all-day
//     events (festivals, art shows) sail past the 25h cutoff and pass through.
// For recurring events pass the *occurrence's* start as `instanceStart` and
// the original duration is computed from origStart/origEnd. For non-recurring
// events, instanceStart === origStart and the helper just normalizes the
// existing ev.end into ISO. Returns undefined defensively whenever any input
// is missing or NaN, never throws.
function resolveEndTime({ origStart, origEnd, instanceStart, isAllDay = false }) {
    if (!origEnd || !origStart || !instanceStart) return undefined;
    const startMs = new Date(origStart).getTime();
    const endMs = new Date(origEnd).getTime();
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return undefined;
    const durationMs = endMs - startMs;
    if (durationMs <= 0) return undefined;
    if (isAllDay && durationMs <= 25 * 3600 * 1000) return undefined;
    const end = new Date(new Date(instanceStart).getTime() + durationMs);
    if (isNaN(end.getTime())) return undefined;
    return end.toISOString();
}

// icalIsAllDay(ev) — is this iCal entry a DATE entry (no clock time)?  (2026-12-01)
// The Borough and Backyard parsers used to ask "does it start at midnight UTC?". That is
// also exactly what a 7 PM Eastern meeting looks like in winter (and an 8 PM one in summer),
// so the Borough's Historic Commission — 7 PM, second Monday — was treated as all-day and
// parked on the NEXT day ("All Day, Tue Dec 15" for Mon Dec 14, 7 PM). The feed says which
// it is: all-day entries are written DTSTART;VALUE=DATE (node-ical: datetype 'date',
// start.dateOnly), timed ones DTSTART;TZID=America/New_York or a UTC instant. Probe of the
// live Borough feed, 12-01: 476 VALUE=DATE / 1,554 TZID / 477 UTC entries.
// The last clause keeps one shape-only fallback (the MU Sidearm rule): a midnight-UTC start
// whose span is a whole number of days. A meeting never has that; a date-typed entry that
// lost its type would.
function icalIsAllDay(ev) {
    if (!ev) return false;
    if (ev.datetype === 'date' || (ev.start && ev.start.dateOnly)) return true;
    const st = new Date(ev.start), en = ev.end ? new Date(ev.end) : null;
    if (isNaN(st.getTime()) || !en || isNaN(en.getTime())) return false;
    const span = en.getTime() - st.getTime();
    return st.getUTCHours() === 0 && st.getUTCMinutes() === 0 && span >= 86400000 && span % 86400000 === 0;
}
// An all-day entry sits at noon UTC on its own date so the calendar day holds in Eastern.
function icalNoonUTC(d) {
    const x = new Date(d);
    return new Date(Date.UTC(x.getUTCFullYear(), x.getUTCMonth(), x.getUTCDate(), 12, 0, 0));
}
// icalOccInstant(ev, occ) — the true instant of one expanded occurrence of a TIMED series.
// On the runner (clock zone UTC) the occurrence node-ical's repeat rule hands back already IS
// that instant: a DTSTART;TZID=America/New_York series is expanded in its own zone, so 6 PM
// stays 6 PM on both sides of the clock change (proven on node-ical 0.20.1 with the Borough
// feed's exact entry shapes). On a machine whose clock zone is NOT UTC, rrule.js shifts such
// occurrences by that machine's own UTC offset — adding the offset back makes the result the
// same everywhere (it adds 0 on the runner). Series written in UTC carry no zone and are
// returned unshifted, so they are left alone. NOTE: this covers the TIME only. The EXDATE /
// edited-instance keys and the all-day dates in the Borough and Backyard blocks have always
// assumed a UTC clock (the old code gave different rows under America/New_York too) — the
// scraper is meant to run on the UTC runner.
function icalOccInstant(ev, occ) {
    const zoned = !!(ev && ev.rrule && ev.rrule.origOptions && ev.rrule.origOptions.tzid);
    return new Date(occ.getTime() + (zoned ? occ.getTimezoneOffset() * 60000 : 0));
}


// Load shortnames-overlay.json once at startup. Used to populate event
// orgShortName fields on the way out, so the marauder home pill can show
// "IAEM" instead of "International Association of Emergency Managers"
// without doing a clubs.json lookup at render time.
let shortNameOverlay = {};
try {
    const overlayPath = path.join(__dirname, '../shortnames-overlay.json');
    if (fs.existsSync(overlayPath)) {
        const overlayData = JSON.parse(fs.readFileSync(overlayPath, 'utf8'));
        shortNameOverlay = (overlayData && overlayData.overrides) || {};
        console.log(`📛 Loaded ${Object.keys(shortNameOverlay).length} shortname overrides`);
    }
} catch (err) {
    console.log(`  ⚠️ Shortname overlay load failed: ${err.message}`);
}

// Load org-overrides.json — title-pattern overrides for events that have
// no Customer field set in MU's calendar API. Many events leave the host
// org blank; this file maps event title patterns to their actual host so
// the marauder home pill can show "GSA" instead of "MU" for Lavender
// Legacy, etc. Applied ONLY when customerName is empty — explicit Customer
// values always win.
let orgOverrides = [];
try {
    const orgOverridesPath = path.join(__dirname, '../org-overrides.json');
    if (fs.existsSync(orgOverridesPath)) {
        const data = JSON.parse(fs.readFileSync(orgOverridesPath, 'utf8'));
        const list = (data && data.overrides) || [];
        orgOverrides = list.map(entry => ({
            re: new RegExp(entry.titlePattern, 'i'),
            orgName: entry.orgName
        }));
        console.log(`🏷️ Loaded ${orgOverrides.length} org-name overrides`);
    }
} catch (err) {
    console.log(`  ⚠️ Org overrides load failed: ${err.message}`);
}
function resolveOrgFromTitle(title) {
    if (!title) return '';
    for (const o of orgOverrides) {
        if (o.re.test(title)) return o.orgName;
    }
    return '';
}

// Resolve an org's display short name. Returns the overlay value if present,
// otherwise the original name if it's already short enough (<22 chars), or
// empty string when there's nothing useful to show. The 22-char threshold
// matches the audit threshold I used when building the overlay.
// Compute a canonical "room signature" — building code + room number — used
// to detect when two upstream sources reference the same room in different
// formats. Returns "BLDG|ROOM" (e.g. "SMC|202") or empty string if either
// piece can't be extracted. Empty signatures intentionally don't match each
// other, so generic locations like "Quad" or "Brooks Field" won't get
// accidentally merged with each other or with empty-location events.
function buildingToken(location) {
    if (!location) return '';
    let s = String(location);
    // Expand long-form building names to their short codes so both forms
    // produce the same signature. Add new entries here as they surface.
    const buildingAliases = [
        [/\bStudent Memorial Center\b/i, 'SMC'],
        [/\bWare Center\b/i, 'WARE']
    ];
    for (const [re, code] of buildingAliases) {
        s = s.replace(re, code);
    }
    // Find building code. Try in priority order:
    //   (1) Capitalized word at start of string ("Caputo 130", "McComsey 202").
    //       Anchored to start so it's specific.
    //   (2) All-caps acronym anywhere in string ("SMC Room 202", "WARE 100").
    // Priority matters: "McComsey" must beat the "MC" prefix that the all-caps
    // pattern would otherwise greedily match.
    const capWordMatch = s.match(/^([A-Z][a-zA-Z]{2,})/);
    let bldg = '';
    if (capWordMatch) {
        bldg = capWordMatch[1];
    } else {
        const upperMatch = s.match(/\b([A-Z]{2,6})\b/);
        if (upperMatch) bldg = upperMatch[1];
    }
    return bldg.toUpperCase();
}
// Split out of roomSignature 2026-11-18 so the same-org rule can compare the
// BUILDING alone when one side names no room (Pass 2, one-side-roomless branch).
function roomSignature(location) {
    const bldg = buildingToken(location);
    if (!bldg) return '';
    // Find room number: digit sequence, optionally with a trailing letter
    // ("100A", "202B"). Pick the LAST one in the string since building codes
    // sometimes have leading numbers we want to skip.
    const roomMatches = String(location).match(/\b(\d{1,4}[A-Za-z]?)\b/g);
    const room = roomMatches ? roomMatches[roomMatches.length - 1] : '';
    if (!room) return '';
    return `${bldg}|${room.toUpperCase()}`;
}

// Parse an event date string into an absolute UTC instant (ms since epoch),
// timezone-aware. The cross-source dedupe needs both halves of a duplicate
// pair to land at the same number even when upstream sources serialize
// differently. Two formats show up in our data:
//
//   "2026-04-22T20:00:00"        — naive (no Z, no offset). MU Calendar emits
//                                   these and intends Eastern Time wall-clock.
//                                   On a UTC runner, `new Date(...)` would
//                                   wrongly treat it as UTC.
//   "2026-04-23T00:00:00.000Z"   — true UTC. GetInvolved emits these. The two
//                                   examples above are the SAME event (8 PM ET
//                                   on Apr 22 = 00:00 UTC on Apr 23).
//
// We detect a TZ marker (Z or ±HH:MM) and parse natively when present;
// otherwise we treat the string as ET wall-clock and back out the ET offset
// for that calendar moment via Intl (DST-aware — handles EDT/EST correctly).
function parseEventInstant(s) {
    if (!s) return NaN;
    const str = String(s).trim();
    if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(str)) {
        return new Date(str).getTime();
    }
    const m = str.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?/);
    if (!m) return NaN;
    const candidate = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
    const dt = new Date(candidate);
    const fmt = (tz) => new Intl.DateTimeFormat('en-CA', {
        timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
    });
    const partsToMs = (parts) => {
        const g = (t) => parts.find(p => p.type === t)?.value || '0';
        return Date.UTC(+g('year'), +g('month') - 1, +g('day'),
                        +g('hour') % 24, +g('minute'), +g('second'));
    };
    const offsetMs = partsToMs(fmt('America/New_York').formatToParts(dt))
                   - partsToMs(fmt('UTC').formatToParts(dt));
    return candidate - offsetMs;
}

// Combine an ISO date ("2026-05-03") with a human clock string ("1:00 PM",
// "10:30am", "5 PM") into a naive ET wall-clock ISO ("2026-05-03T13:00:00")
// suitable for parseEventInstant. Used by VFW Vision extraction where flyers
// publish times like "Bingo 1:00 PM – 5:00 PM" — the date comes from one
// field, the time from another. Returns null on parse failure (caller falls
// back to whatever default the source uses).
function combineDateAndClockTime(dateStr, clockStr) {
    if (!dateStr || !clockStr) return null;
    const s = String(clockStr).trim();
    // Accept "1:00 PM", "1 PM", "13:00", "10:30am", etc.
    const m = s.match(/^(\d{1,2})(?::(\d{2}))?\s*(AM|PM|am|pm)?$/);
    if (!m) return null;
    let hours = parseInt(m[1], 10);
    const minutes = parseInt(m[2] || '0', 10);
    const ampm = (m[3] || '').toUpperCase();
    if (ampm === 'PM' && hours < 12) hours += 12;
    else if (ampm === 'AM' && hours === 12) hours = 0;
    if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return null;
    // No Z / no offset — parseEventInstant treats this as ET wall-clock and
    // applies the DST-correct offset (EDT or EST as appropriate for the date).
    return `${dateStr}T${String(hours).padStart(2,'0')}:${String(minutes).padStart(2,'0')}:00`;
}

// Derive the ET calendar day (YYYY-MM-DD) from a UTC instant. Used by the
// dedupe pass to group events occurring on the same Millersville day even
// when one source phrases them as "Apr 22 8pm ET" and another as
// "Apr 23 00:00 UTC" (which crosses the calendar-day boundary in UTC).
function deriveDayET(ms) {
    if (isNaN(ms)) return '';
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/New_York',
        year: 'numeric', month: '2-digit', day: '2-digit'
    }).formatToParts(new Date(ms));
    const g = (t) => parts.find(p => p.type === t)?.value;
    return `${g('year')}-${g('month')}-${g('day')}`;
}

// Build a TZ-correct dedup key for camps and arts events: title-prefix + ET
// calendar day. Both halves resolved via parseEventInstant + deriveDayET so
// that an existing event with naive ET date "2026-07-15T20:00:00" and a
// freshly-built UTC ISO "2026-07-16T00:00:00.000Z" map to the SAME key
// (they're the same wall-clock instant on the same Millersville day). The
// original logic mixed `(e.date||'').slice(0,10)` against
// `toISOString().slice(0,10)`, so any 8pm+ ET event would slip past dedup
// and double-add. Used by both the artsmu camps pass and the camps.json
// hand-maintained pass since they share the same dedup shape.
//
// `dateRef` accepts either a Date object (when callers have already built
// one) or a date string. Falls back to a raw 10-char slice for unparseable
// inputs to preserve legacy behavior.
function buildCampDedupKey(title, dateRef) {
    const ms = dateRef instanceof Date ? dateRef.getTime() : parseEventInstant(dateRef);
    const day = !isNaN(ms) ? deriveDayET(ms)
              : (typeof dateRef === 'string' ? dateRef.slice(0, 10) : '');
    return (title || '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 40) + '|' + day;
}

function resolveOrgShortName(orgName) {
    if (!orgName) return '';
    const trimmed = orgName.trim();
    if (shortNameOverlay[trimmed]) return shortNameOverlay[trimmed];
    // Allow names up to 24 chars to flow through unchanged. Examples:
    //   "Advancement Department" (22) — fits a pill cleanly
    //   "Office of the Provost" (21) — fits a pill cleanly
    // Longer names need an explicit overlay mapping or they'd produce
    // awkwardly wide pills, so we return empty and let the frontend fall
    // back to the generic "MU" pill.
    if (trimmed.length <= 24) return trimmed;
    return '';
}

const hGameClubSports = [
    'baseball', 'bowling', 'equestrian', 'fencing', 'ice hockey', 'mma',
    "men's basketball", "men's ice hockey", "men's lacrosse", "men's rugby",
    "men's soccer", "men's volleyball", 'dance team', 'running', 'softball',
    'tennis', 'ultimate frisbee', "women's basketball", "women's rugby",
    "women's soccer", "women's volleyball"
];

// ===== UTILITY FUNCTIONS =====

// Per-feed predicates for the status dashboard's per-source rows (2026-08-07,
// D1/D2b). Pure + top-level per the harness convention.
// artsmu.com events are identified by sourceLink — same precedent as the
// dedupe sourceBucket; tag-shape ('MU' + an arts tag) would silently collide
// if the MU Calendar ever publishes the same category tags.
function isArtsmuEvent(e) {
    return ((e && e.sourceLink) || '').toLowerCase().includes('artsmu.com');
}
// Eckert Art Gallery rows (2026-11-09, block 3c). orgName is the origin marker:
// a merge WINNER from MU Calendar / GetInvolved adopts the gallery page as its
// sourceLink (Adam's rule -- the calendar entry only points there anyway), so a
// link-only test would count calendar rows as gallery rows.
function isEckertEvent(e) {
    return !!e && e.orgName === 'Eckert Art Gallery'
        && ((e.sourceLink) || '').toLowerCase().includes('millersville.edu/eckertartgallery');
}
// camps.json (the weekly alumni/camps Cowork sync) is tag-keyed because its
// sourceLinks are non-distinctive external pages. Two guards keep this
// strictly per-feed: (1) the calendar-link guard leaves the MU Calendar's
// OWN alumni twins (deliberately kept by dedupe — different title-heads) in
// the calendar row; (2) the artsmu guard leaves Arts Smarts camps in the
// artsmu row. With the guards in place, 'Alumni Event' can safely be in the
// tag list, so camps.json's alumni-office rows count here too.
function isCampsAlumniEvent(e) {
    const link = ((e && e.sourceLink) || '').toLowerCase();
    if (link.includes('millersville.edu/calendar')) return false;
    if (isArtsmuEvent(e)) return false;
    const t = (e && e.tags) || [];
    return t.includes('Summer Camp') || t.includes('Athletic Camp') ||
           t.includes('Summer Fun Series') || t.includes('Alumni Event');
}

// Parse an etix.com /ticket/p/ event page for the real price and the Tell
// School of Music's MU-students-free-with-ID boilerplate. Pure + top-level
// (harness convention). Tolerant by design: works on tag-stripped text, never
// a DOM. Price preference order:
//   1. "Registration: $45" (workshops/classes — the Picasso case)
//   2. all $ amounts in the description region, collapsed to the etixEvents
//      table's range style ('$8 - $10') — fee-context amounts excluded
//   3. explicit free-admission language -> 'Free' (exact string, so the
//      free-badge rule's eventIsFree() exact-match fires correctly)
// Anything unparseable returns price '' — the enrichment sweep's false-Free
// veto covers that case, so a parse miss can never assert "Free".
// The price hunt is cut at the Public Onsale / OTHER EVENTS / CONTINUE
// SHOPPING chrome so seat-map and cross-sell amounts can't pollute a range.
function parseEtixTicketInfo(html) {
    const out = { price: '', muFreeTicket: false };
    if (!html || typeof html !== 'string') return out;
    const text = html
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ')
        .replace(/&#0?39;|&#8217;|&rsquo;/g, "'")
        .replace(/\s+/g, ' ');
    // Stable phrase on every Tell School of Music etix page (and mirrored on
    // the artsmu event pages): "...up to one (1) free ticket with a valid MU ID."
    if (/free ticket with a valid MU ID/i.test(text)) out.muFreeTicket = true;
    const cut = text.search(/Public Onsale Begins|OTHER EVENTS|CONTINUE SHOPPING/i);
    const region = cut > 0 ? text.slice(0, cut) : text;
    const reg = region.match(/Registration:\s*\$(\d{1,3}(?:\.\d{2})?)/i);
    if (reg) {
        out.price = '$' + reg[1];
        return out;
    }
    const amounts = [];
    for (const m of region.matchAll(/\$(\d{1,3}(?:\.\d{2})?)\b/g)) {
        // Skip fee-context amounts ("plus a $3.50 service fee") — they'd
        // silently widen a real range.
        const tail = region.slice(m.index + m[0].length, m.index + m[0].length + 32);
        if (/^\s*(?:per[- ]ticket\s*)?(?:service|convenience|processing|facility|handling)?\s*fee/i.test(tail)) continue;
        const v = parseFloat(m[1]);
        if (v >= 0 && v <= 500) amounts.push(v);
    }
    if (amounts.length) {
        const fmt = v => '$' + (Number.isInteger(v) ? String(v) : v.toFixed(2));
        const min = Math.min.apply(null, amounts), max = Math.max.apply(null, amounts);
        out.price = min === max ? fmt(min) : fmt(min) + ' - ' + fmt(max);
        return out;
    }
    if (/free admission|admission is free|this event is free/i.test(region)) out.price = 'Free';
    return out;
}

function extractPricing(desc, title = "", location = "", apiLink = "", startET = "") {
    // Etix direct ticket links for known MU events
    const etixEvents = [
        // Picasso workshop series (verified from the etix page 2026-08-24 —
        // "Registration: $45"; covers all three Sep sessions by title match).
        // NOTE: with etix challenge-walled to GHA, this table is UN-RETIRED —
        // it is again how real prices enter, one hand-maintained row at a
        // time. The enrichment pass never overwrites a table price.
        { match: /jazz ensembles|jazz.*java/i, url: 'https://www.etix.com/ticket/p/71762678/jazz-ensemblesjazz-java-with-alumni-band-millersville-winter-visual-performing-arts-center', price: '$18' },
        // Ware Center season rows (2026-09-17, from etix.com/ticket/v/23604/list):
        // MU Calendar winners that were reading 'Ticket Required' (false-Free
        // veto). Prices are etix ALL-IN. `start` is DATE-ONLY on purpose -- MU
        // Calendar's times disagree with etix on several (2pm vs 3pm; Rivers &
        // Big Sky is stamped 07:30 upstream) and one show per date is enough.
        // A guarded row goes inert after its date; nothing to prune.
        { match: /lino cut stamps/i,                      start: '2026-10-12', url: 'https://www.etix.com/ticket/p/32151568/design-your-own-tote-baglino-cut-stamps-lancaster-ware-center-for-the-arts', price: '$25.50' },
        { match: /cirque du canines/i,                    start: '2026-10-17', url: 'https://www.etix.com/ticket/p/57819498/cirque-du-canines-lancaster-ware-center-for-the-arts', price: '$10.50 - $15.50' },
        { match: /layer the walls/i,                      start: '2026-11-21', url: 'https://www.etix.com/ticket/p/55463060/layer-the-wallsturn-of-the-century-lancaster-ware-center-for-the-arts', price: '$10.50 - $15.50' },
        { match: /rivers (&|and) big sky/i,               start: '2026-12-11', url: 'https://www.etix.com/ticket/p/68682136/rivers-big-sky-quartet-lancaster-ware-center-for-the-arts', price: '$15.50' },
        { match: /best brass christmas/i,                 start: '2026-12-20', url: 'https://www.etix.com/ticket/p/51499096/lbbb-presents-our-best-brass-christmas-lancaster-ware-center-for-the-arts', price: '$25.50' },
        { match: /kita p\.? (&|and) hadassah/i,           start: '2027-02-19', url: 'https://www.etix.com/ticket/p/97599637/kita-phadassah-edith-lancaster-ware-center-for-the-arts', price: '$15.50' },
        { match: /tanner bingaman/i,                      start: '2027-03-13', url: 'https://www.etix.com/ticket/p/67121509/seasons-with-tanner-bingaman-virginia-masland-lancaster-ware-center-for-the-arts', price: '$15.50' },
        { match: /taikoproject/i,                         start: '2027-04-18', url: 'https://www.etix.com/ticket/p/93081881/taikoproject-lancaster-ware-center-for-the-arts', price: '$10.50 - $15.50' },
        { match: /reji woods/i,                           start: '2027-04-24', url: 'https://www.etix.com/ticket/p/54094145/music-of-the-silver-screen-with-reji-woods-friends-lancaster-ware-center-for-the-arts', price: '$25.50' },
        // Multi-session workshops (2026-09-17): one etix registration per series,
        // but MU Calendar lists every session and only session 1 pairs with the
        // artsmu twin's /p/ link. Sessions 2+ would fall to a bare 'Free'. Month
        // guard (YYYY-MM prefix) covers the whole series; venue page is the only
        // link that exists for them.
        // `status` (2026-09-21): 'Sold Out' = etix shows "SOLD OUT -" / "This event is
        // sold out." (Picasso, verified 09-21) or "This registration has reached
        // capacity." (O'Keeffe, verified 09-21 — etix's wording for a full
        // registration-type event). Both link through: the etix page is the proof.
        // Real /p/ pages (found on the millersville.edu event pages 09-21) replace the
        // /v/23604/ venue fallback — one registration page covers all sessions.
        { match: /pablo picasso/i,                        start: '2026-09',    url: 'https://www.etix.com/ticket/p/42699702/', price: '$45', status: 'Sold Out' },
        { match: /georgia o.keeffe/i,                     start: '2026-11',    url: 'https://www.etix.com/ticket/p/53909629/', price: '$45', status: 'Sold Out' },
        // Faculty Recital: Strings Faculty (2026-09-17): MU Calendar row carried
        // only the /v/23659/ venue fallback. Verified Free / $0.00 on etix; the
        // pid is in ETIX_KNOWN_FREE_PIDS so the sweep flips the placeholder.
        // `start`-guarded -- recurring recital titles MUST carry start (Xun Pan
        // Apr/Oct pid mixup, same day).
        { match: /strings faculty/i, start: '2026-10-24T19:30', url: 'https://www.etix.com/ticket/p/95826673/faculty-recitalstrings-faculty-millersville-winter-visual-performing-arts-center', price: 'Tickets Available' },
        // Glorious Sounds of the Season (2026-09-09): THREE performances, three
        // etix pages, identical titles — the optional `start` field (naive ET
        // "YYYY-MM-DDTHH:MM", prefix-matched against the calendar's startDate)
        // is what tells them apart. Rows without `start` behave as before.
        // Verified from the etix pages: Advanced $30 / Day-of $34; MU students
        // $5 w/ ID (not free, so no muFreeTicket).
        { match: /glorious sounds of the season/i, start: '2026-12-05T16:00', url: 'https://www.etix.com/ticket/p/77607860/glorious-sounds-of-the-season-millersville-winter-visual-performing-arts-center', price: '$30 - $34' },
        { match: /glorious sounds of the season/i, start: '2026-12-05T19:30', url: 'https://www.etix.com/ticket/p/87843009/glorious-sounds-of-the-season-millersville-winter-visual-performing-arts-center', price: '$30 - $34' },
        { match: /glorious sounds of the season/i, start: '2026-12-06T14:30', url: 'https://www.etix.com/ticket/p/47389845/glorious-sounds-of-the-season-millersville-winter-visual-performing-arts-center', price: '$30 - $34' },
    ];

    // Check for direct etix match first
    const etixMatch = etixEvents.find(e => e.match.test(title) && (!e.start || String(startET || '').startsWith(e.start)));
    if (etixMatch) {
        // /p/-beats-venue (2026-09-21): a table row that points at an etix VENUE page
        // (/ticket/v/) is a fallback. When the description carries the event's own
        // /p/ page (MU Calendar does for the Ware workshops), that link wins — the
        // price still comes from the table (etix is challenge-walled to GHA).
        let link = etixMatch.url;
        if (/\/ticket\/v\//i.test(link || '')) {
            const p = /https:\/\/www\.etix\.com\/ticket\/p\/\d+\/?[^"'\s<>)]*/i.exec(desc || '') || (/etix\.com\/ticket\/p\//i.test(apiLink || '') ? [apiLink] : null);
            if (p) link = p[0];
        }
        // `status` (2026-09-21): hand-maintained sold-out / at-capacity flag → display field.
        return { price: etixMatch.price, link, ...(etixMatch.status ? { ticketStatus: etixMatch.status } : {}) };
    }

    let price = "Free";
    let link = apiLink || "";
    if (desc) {
        const priceRegex = /\$\d+(?:\.\d{2})?(?:\s+(student|public|general|admission|door|advance|mu|adult|child)s?)?/gi;
        const prices = desc.match(priceRegex);
        if (prices) price = [...new Set(prices)].join(' / ');
        // Free-admission phrasing must beat the paid-signal sniff below:
        // "\ud83c\udf9f\ufe0f Admission: Free" used to hit the else-if ("admission" ->
        // Ticket Required), which then armed the Pucillo/Biemesderfer etix
        // venue-page fallback -- a free Club Sports game shipped a paid
        // Tickets button pointing at the BASEBALL venue listing (2026-09-01).
        // $-amounts still win above ("$10, kids free" never reaches this).
        // + "free and open to the public" / "no ticket(s) required|needed|
        //   necessary" (2026-09-09, Field Notes case): that boilerplate hit
        //   the "ticket" sniff below and armed the Winter Center venue link.
        else if (/free\s+admission|admission(?:\s+is)?\s*:?\s*free\b|\bno\s+(?:admission\s+)?(?:charge|cost|fee)\b|\bfree\s+and\s+open\s+to\s+(?:the\s+)?public\b|\bno\s+tickets?\s+(?:are\s+)?(?:required|needed|necessary)\b/i.test(desc)) price = "Free";
        else if (/ticket|admission|cover charge|cost:/i.test(desc)) price = "Ticket Required";

        if (!link) {
            const anchorRegex = /<a[^>]*href=["'](https?:\/\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
            let match, bestLink = null, highestScore = 0;
            while ((match = anchorRegex.exec(desc)) !== null) {
                const url = match[1], anchorText = match[2].toLowerCase(), lowerUrl = url.toLowerCase();
                let score = 0;
                if (/instagram\.com|facebook\.com|twitter\.com|campusgroups\.com\/organization/.test(lowerUrl)) continue;
                if (/etix\.com|universitytickets\.com|muticketsonline\.com|eventbrite\.com/.test(lowerUrl)) score = 3;
                else if (/ticket|register|buy|rsvp|purchase/.test(anchorText)) score = 2;
                else if (/ticket|register|rsvp/.test(lowerUrl)) score = 1;
                if (score > highestScore) { highestScore = score; bestLink = url; }
            }
            if (!bestLink) {
                const rawMatch = desc.match(/(https?:\/\/[^\s"'<]+)/gi);
                if (rawMatch) {
                    const ticketRaw = rawMatch.find(l => /etix\.com|universitytickets|eventbrite/.test(l.toLowerCase()));
                    if (ticketRaw) bestLink = ticketRaw;
                }
            }
            if (bestLink) link = bestLink;
        }
        // Bare-domain ticket fallback (2026-08-07): some descriptions name a
        // ticketing site with no scheme and no anchor ("Tickets go on sale
        // Sunday, July 19th at 3LWTIX.com" — the 3 Legacies Wrestling case).
        // MU's calendar popup builds its Buy Tickets button from exactly this
        // text; the Coursedog proxy carries NO ticket field (probed
        // 2026-08-07 — record keys fully inventoried, no detail endpoint).
        // Double-gated: only when the link hunt above found NOTHING, and the
        // domain must sit in the SAME SENTENCE as the word "ticket(s)"
        // ([^.!?] cannot cross a sentence boundary), so "Tickets at the
        // door. Follow us at ourclub.com" never matches. (?<!@) blocks
        // domains inside email addresses; the host blocklist drops social/
        // mail hosts. Worst realistic miss: a non-ticket org site named in
        // the ticket sentence — wrong-but-harmless link to the org's page.
        if (!link) {
            const plainForTickets = desc.replace(/<[^>]+>/g, ' ');
            const bareDomainMatch = plainForTickets.match(/tickets?[^.!?]*?(?<!@)\b((?:[a-z0-9][a-z0-9-]*\.)+(?:com|org|net))\b/i);
            if (bareDomainMatch &&
                !/^(www\.)?(facebook|instagram|twitter|x|youtube|tiktok|gmail|yahoo|outlook|hotmail|aol)\./i.test(bareDomainMatch[1])) {
                link = 'https://' + bareDomainMatch[1];
            }
        }
    }
    if (!link && price !== "Free") {
        const lt = title.toLowerCase(), ll = location.toLowerCase();
        // Location mapping beats title guessing (2026-08-24): the title-only
        // OR handed the WINTER venue page to paid concerts/recitals at the
        // Ware Center. Title guesses now only apply when the location names
        // no known Ware-family venue (the Ware branch below handles those).
        if (/winter|lyte/.test(ll) || (!/ware|steinman/.test(ll) && /concert|recital|theatre/.test(lt))) link = "https://www.etix.com/ticket/v/23659/";
        // MU etix venue pages by LOCATION (2026-11-09, ids verified by Adam on
        // etix.com). The old branch sent pucillo|biemesderfer -- and any title with
        // game/match/tournament -- to /v/23684/, which is COOPER PARK (baseball),
        // not a gym/stadium page; zero live holders at fix time. The title-only
        // guess is dropped: a venue link needs a venue. Club sports are never
        // ticketed via the varsity venue pages (2026-09-01). Known MU venues not
        // mapped: Pucillo Pool 23676 (passes, no events), Lancaster Ice Rink 26749
        // (club hockey -- MU-only, unpriced). Full table in the manifest's etix section.
        // Rafters/Dutcher is a box-office venue like Winter/Ware: MU Theatre's only
        // ticketing is etix, so a priced row there is on etix. Ungated.
        else if (/dutcher|rafters/.test(ll)) link = "https://www.etix.com/ticket/v/26344/";
        // The rest are GENERAL-USE buildings. The 2026-11-09 landing build linked a
        // sorority bingo (Xingo, Ville Courts -- raffle $) and an alumni RSVP lunch
        // (Salute to Service, Ford Atrium) to etix venue pages etix has never sold
        // for. A link to these venues needs the description to name the seller:
        // etix itself, the (SMC) ticket office, or a box office.
        else if (!/club sport/.test(lt) && /etix|ticket(?:ing)?\s+office|box\s+office/i.test(desc || '')) {
            if (/cooper park/.test(ll)) link = "https://www.etix.com/ticket/v/23684/";
            else if (/biemesderfer|chryst/.test(ll)) link = "https://www.etix.com/ticket/v/23683/";
            else if (/pucillo/.test(ll)) link = "https://www.etix.com/ticket/v/23673/";
            else if (/ville courts/.test(ll)) link = "https://www.etix.com/ticket/v/23672/";   // inside the SMC -- before the generic SMC rule
            else if (/\bsmc\b|student memorial/.test(ll)) link = "https://www.etix.com/ticket/v/23671/";
            else if (/mccomsey|myers/.test(ll)) link = "https://www.etix.com/ticket/v/26394/";
            else if (/gordinier|lehr/.test(ll)) link = "https://www.etix.com/ticket/v/26343/";
        }
    }
    // Ware Center / Steinman Hall events with admission → etix
    if (!link) {
        const lt = title.toLowerCase(), ll = location.toLowerCase();
        if (/ware|steinman/.test(ll)) {
            if (price !== "Free" || /concert|ensemble|recital|performance|theatre|theater|film|screening|opera|symphony|jazz|music|dance|ballet|on screen|in person/.test(lt)) {
                // /v/23604/ is THE WARE CENTER's venue page. This branch shipped
                // /v/23659/ (the WINTER Center) since inception — every one of the
                // 18 holders at fix time was a Ware-location event landing users
                // on the wrong venue's listings (2026-08-24, Redemption Time case).
                link = "https://www.etix.com/ticket/v/23604/";
                if (price === "Free") price = "Tickets Available";
            }
        }
        // Winter Center / Lyte events
        if (/winter|lyte/.test(ll) && price === "Free") {
            if (/concert|ensemble|recital|performance|theatre|theater|musical|show/.test(lt)) {
                link = "https://www.etix.com/ticket/v/23659/";
                price = "Tickets Available";
            }
        }
    }
    return { price, link };
}

// Classify whether an event is open to the general public or student-only.
// Used by both the GetInvolved scraper (where it was originally defined inline) and the
// MU Calendar scraper (for "Student Event" items, which we relabel as GetInvolved below).
// Returns 'public' or 'mu-only'. Credit-granting events are always student-only.
//
// Heuristic order:
//   1. Credit events → mu-only (unconditional)
//   2. Strong mu-only signals (bible study, fellowship meeting, chapter meeting, weekly
//      meeting, members only, tabling, orientation, info session) → mu-only even if the
//      text also mentions public-ish words. These are student-facing by nature even when
//      the word "community" appears (e.g. "our club community").
//   3. Public signals (keyword / category / org / fundraising tag) → public
//   4. Everything else → mu-only (default)
// Overly generic event titles ("Practice", "Meeting", "Informational") don't
// identify the event in a mixed feed — a bare "Practice" card is useless when
// the reader hasn't already opened a specific club page. When the source
// provides an owner/org name, prepend it so titles become "Men's Rugby Club
// Practice" or "Greek Life Informational" on cards and the home page.
//
// Covers the common single-word/short-phrase titles posted by student orgs on
// GetInvolved. Extend this list when you spot new offenders.
const GENERIC_CLUB_EVENT_TITLES = /^(practice|rehearsal|meeting|tabling|informational|info session|information session|interest meeting|general meeting|general body meeting|gbm|e-?board|e-?board meeting|executive meeting|officer meeting|chapter meeting|chapter business|weekly meeting|open house|office hours|game night|movie night|social|rush|recruitment|recruitment night|welcome back|orientation|new member|initiation|banquet|cookout|hangout|bible study|fellowship|prayer meeting|worship|study group|study session|workshop|fundraiser)$/i;

function decorateGenericTitle(title, orgName) {
    const t = (title || '').trim();
    const o = (orgName || '').trim();
    if (!t || !o) return t;
    if (!GENERIC_CLUB_EVENT_TITLES.test(t)) return t;
    // Title-case the generic part (2026-11-09, Adam): orgs post "general meeting" /
    // "e-board" in lowercase and the timeline strips the org prefix back off for
    // display, so the row read "general meeting" beside the ADAPT / CWG badge. The
    // vocabulary above is closed, so word-capitalizing it is safe ("e-board" -> "E-Board").
    const tc = genericTitleCase(t);
    // Avoid redundancy: if the org name is already somewhere in the title, skip.
    // Prevents "Rugby Club Practice" from becoming "Men's Rugby Club Rugby Club Practice".
    if (t.toLowerCase().includes(o.toLowerCase())) return tc;
    return `${o} ${tc}`;
}

// Post-dedupe title capitalization (2026-11-09, Adam: titles should read consistently).
// Two cases, both display-only: (a) a title that begins with a lowercase letter -- unless
// the first word is a brand/handle spelled that way (iPhone, eSports, mRNA: a lowercase
// letter followed by an uppercase inside the same word) -- gets its first letter raised;
// (b) a title that begins with the event's own orgName followed by a GENERIC club title
// in lowercase ("Creative Writers Guild general meeting", written whole by the org) gets
// that generic part title-cased, because the timeline strips the org prefix and showed
// the lowercase remainder. Nothing else in the title is touched.
// Word-capitalize a GENERIC club title ("general meeting" -> "General Meeting", "e-board"
// -> "E-Board", "gbm" -> "GBM"). Only ever applied to strings that matched
// GENERIC_CLUB_EVENT_TITLES -- never to free-text titles.
function genericTitleCase(t) {
    return t.replace(/(^|[\s-])([a-z])/g, (m, pre, c) => pre + c.toUpperCase()).replace(/\bGbm\b/g, 'GBM');
}
function tidyTitleCase(title, orgName) {
    let t = String(title || '');
    if (!t) return t;
    if (/^[a-z]/.test(t) && !/^[a-z]+[A-Z]/.test(t)) {
        t = GENERIC_CLUB_EVENT_TITLES.test(t) ? genericTitleCase(t) : t[0].toUpperCase() + t.slice(1);
    }
    // A generic club phrase ENDING the title is title-cased whoever wrote the prefix --
    // the org (GetInvolved rows carry orgName) or Coursedog's customerName (MU Calendar
    // rows carry none: "ADAPT General meeting", 2026-11-09). Longest generic tail wins;
    // a lowercase "at" / "of" inside an org's own longer name never matches the closed
    // vocabulary, so "Students for Life at Millersville University General Meeting" is
    // left alone. The orgName argument is kept for callers; it no longer gates anything.
    const words = t.split(' ');
    for (let i = 1; i < words.length; i++) {
        const tail = words.slice(i).join(' ');
        if (GENERIC_CLUB_EVENT_TITLES.test(tail)) {
            const tc = genericTitleCase(tail);
            if (tc !== tail) t = words.slice(0, i).join(' ') + ' ' + tc;
            break;
        }
    }
    return t;
}

// Penn Manor school names spelled out (2026-11-09, Adam: "HB = Hambright, ESH = Eshleman,
// Marticville MS = Marticville Middle School, Mtg = Meeting, there may be others").
// Applied to the GENERAL-calendar rows' title and location only -- athletics rows keep
// Penn Manor's own "JV" / opponent "HS" spellings. Leading-token abbreviations are the
// district's (they open the title: "HB PTO Mtg", "ESH Chorus", "PEQ – Popsicles…");
// "Mtg", "PMHS"/"PM HS", "MVMS"/"MTV" and "<School> MS" expand anywhere. A school name
// repeated back to back collapses ("Marticville MS MVMS School Play"). Extend the two
// tables when a new abbreviation shows up in the harvest.
const PM_ABBR_LEADING = [
    [/^HB\b/, 'Hambright Elementary'], [/^ESH\b/, 'Eshleman Elementary'], [/^PEQ\b/, 'Pequea Elementary'],
    [/^CM\b/, 'Central Manor Elementary'], [/^CON\b/, 'Conestoga Elementary'], [/^LET\b/, 'Letort Elementary'],
    [/^MAR\b/, 'Martic Elementary'], [/^MMS\b/, 'Manor Middle School'], [/^MTV\b/, 'Marticville Middle School'],
    [/^PMHS\b/, 'Penn Manor High School'], [/^PM HS\b/, 'Penn Manor High School'],
];
const PM_ABBR_ANYWHERE = [
    [/\bMtg\b/g, 'Meeting'], [/\bMVMS\b/g, 'Marticville Middle School'], [/\bPMHS\b/g, 'Penn Manor High School'],
    [/\bPM HS\b/g, 'Penn Manor High School'],
    [/\b(Marticville|Manor|Combined) MS\b/g, '$1 Middle School'],
    [/\b(Hambright|Eshleman|Pequea|Central Manor|Conestoga|Letort|Martic) Elem\b\.?/g, '$1 Elementary'],
];
function expandPmSchoolAbbr(text) {
    let t = String(text || '');
    if (!t) return t;
    for (const [re, rep] of PM_ABBR_LEADING) t = t.replace(re, rep);
    for (const [re, rep] of PM_ABBR_ANYWHERE) t = t.replace(re, rep);
    // "Marticville Middle School Marticville Middle School School Play" -> one school name
    t = t.replace(/\b((?:[A-Z][\w']+ ){1,3}(?:Elementary|Middle School|High School)) \1\b/g, '$1');
    return t.replace(/\s{2,}/g, ' ').trim();
}

// Intramural-registration skip (2026-08-21, Adam's call): Campus Rec began
// entering intramural sport registration windows on GetInvolved, duplicating
// the DSE Rec API (scrape.js section 6c-2) -- the canonical intramural source
// with correct deadlines, division labels, and sport deep links. Drop these at
// scrape time from BOTH GetInvolved entry points -- the GetInvolved API block
// AND the MU Calendar "Student Event" relabel path (the calendar republishes
// GetInvolved posts; filtering only one path would leave the other copy with
// nothing to dedupe against). SHARED PREDICATE, both call sites -- change
// here, both paths follow (isProgramSignup twin-comment discipline).
// Two-term match, deliberately conservative: an intramural token in the
// title/org AND a registration signal in the title/description. A plain
// intramural EVENT (championship night, open play) with no registration
// language is NOT dropped. If a duplicate slips through under a title that
// never says "intramural", extend the first regex -- same
// extend-when-you-spot-new-offenders convention as GENERIC_CLUB_EVENT_TITLES.
// No Hard Rule 7/10 exposure: single-source scrape-time filter; no match
// lines, eventMatch.js / events.ics.php untouched.
function isIntramuralRegistration(title, desc, orgName) {
    // v2 (2026-08-21, landing-run audit): the definitive marker. Every real
    // Campus Rec post routes registration to the DSE intramurals module in
    // its DESCRIPTION -- the word "intramural" never appears in their titles
    // ("<Sport> Registration Deadline") or org name ("Campus Recreation"),
    // so the v1 two-term match below caught zero of the 11 live entries.
    // Match the MODULE PATH, not the bare dserec.com domain, so a
    // hypothetical non-intramural dserec link (e.g. a group-fitness signup,
    // which our DSE source does NOT cover) survives. Call sites pass the
    // RAW upstream description -- pre-truncation, pre-tag-strip -- so the
    // URL cannot arrive cut mid-path here.
    if (/dserec\.com\/online\/intramurals/i.test(desc || '')) return true;
    // v1 two-term fallback, kept: an intramural-titled registration post
    // that omits the dserec link still drops.
    if (!/\bintramurals?\b/i.test(`${title || ''} ${orgName || ''}`)) return false;
    return /\bregist(er|ration)|\bsign[\s-]?ups?\b|\bdeadline\b/i.test(`${title || ''} ${desc || ''}`);
}

// Extract a linescore (box score) from a Sidearm recap page's HTML.
// REMOVED 2026-05-09: Sidearm changed markup such that this returned 0/0 for
// every cron for an extended period. Status dashboard tile for box scores
// was removed first. Then we discovered the underlying recap-URL extraction
// was itself broken (regex mismatch with new Sidearm template); fixed that
// 2026-05-08, but the box score parser still didn't yield results because
// Sidearm's recap pages no longer ship StatCrew linescore tables in the
// HTML — they're rendered client-side now.
//
// Rather than rewrite a parser that has very low ROI (a recap link is
// already on the event card and clicking through is one tap), the whole
// feature was retired. The status dashboard tile that surfaced "X/Y box
// scores parsed" was removed earlier; this is the corresponding cleanup
// on the scraper side. The `periodScores` field still flows through the
// frontend rendering code (kept harmless when undefined) so legacy
// events.json files with cached values don't break — they just stop
// being refreshed.

// ---- Gate-rule recorder (2026-11-24, gated-rows status card) ----
// classifyAudience() answers 'public' | 'mu-only'. For the status page's "Gated to
// Students" review card we also want to know WHICH rule said mu-only. Every mu-only
// return below goes through gatedBy(rule); the two call sites read lastGateRule
// straight after the call and carry it on the row as a private `_gate` field, which
// buildGatedRegister() reads and deletes before events.json is written. The audience
// decisions themselves are unchanged.
let lastGateRule = '';
function gatedBy(rule) { lastGateRule = rule; return 'mu-only'; }

function classifyAudience({ titleText, descText, orgName = '', rawTags = [], tags = [], benefits = [] }) {
    lastGateRule = '';
    if (benefits.includes('Credit')) return gatedBy('credit');
    const combinedText = ((titleText || '') + ' ' + (descText || '') + ' ' + (orgName || '')).toLowerCase();

    // ===== Highest-priority public signals =====
    // Public org names ("Red Cross", "Habitat for Humanity") and explicit
    // public-facing event types (blood drive, 5K, food drive). Win over softer
    // mu-only signals like "host org is a fraternity" — a blood drive hosted
    // BY a frat is still genuinely a blood drive open to all.
    const publicOrgRegex = /\b(red cross|food pantry|habitat for humanity|goodwill|salvation army|special olympics|make[- ]?a[- ]?wish)\b/i;
    const publicNamedEventRegex = /\b(blood drive|food drive|clothing drive|toy drive|5k|10k|walkathon|run for|habitat for humanity|red cross|food pantry|soup kitchen)\b/i;
    if (publicNamedEventRegex.test(combinedText)) return 'public';
    if (publicOrgRegex.test(orgName)) return 'public';
    // Commencement ceremonies are public (Adam, 2026-11-24, from the gated-rows card):
    // Locals should see them coming for the traffic. The TITLE must be the ceremony
    // itself -- "December Commencement", "Spring Commencement", "Commencement
    // Ceremony" -- so "Cocoa Before Commencement" and the like stay student-only.
    const COMMENCEMENT_TITLE_RE = /^\s*(?:(?:december|winter|spring|may|fall|summer|august)\s+)?commencement(?:\s+ceremon(?:y|ies))?\s*$/i;
    if (COMMENCEMENT_TITLE_RE.test(titleText || '')) return 'public';

    // Explicit public marker -- hoisted here (2026-10-07) so the tabling guard
    // below can honor it; semantics unchanged for every later use.
    const hasExplicitPublicMarker = /\b(open to (the )?(public|community)|community (is )?welcome|public event|for the public|free and open to the (public|community))\b/i.test(combinedText);

    // ===== Tabling guard (2026-10-07) =====
    // A tabling is student-facing by construction, whatever the blurb says --
    // "FSL: Sigma Alpha Iota Tabling" leaked to locals because its description
    // said "recruitment and fundraising efforts" and the Fundraising gates below
    // ran BEFORE the tabling checks further down (the header comment always
    // listed tabling as step 2; the code had drifted). Title word or Engage
    // category "Tabling" -> mu-only here, ahead of the fundraiser gates. An
    // explicit open-to-the-public phrase still wins, as in the category check.
    // Description-only mentions ("stop by our table") are NOT a tabling.
    // TITLE word only (v2, same day): the landing run showed the category
    // branch swallowing "Homecoming Block Party 2026" -- Engage category
    // Tabling (tables on the lawn), genuinely public via the "fair" keyword.
    // Category-Tabling rows keep the ORIGINAL path: the category check below,
    // after the fundraising gates, exactly as before this guard existed.
    // "meeting" added same evening (2026-10-07): "MEMU Meeting" leaked public via
    // "Math Fair" in its description -- a GI row TITLED ...Meeting is club business.
    if (/\b(tabling|meetings?)\b/i.test(titleText || '') && !hasExplicitPublicMarker) return gatedBy('title-meeting-tabling');

    // Fundraising-tagged events. A frat bake sale or sorority charity event
    // is still a fundraiser open to the public — the tag is the signal.
    if (tags.includes('Fundraising')) return 'public';

    // Fundraiser/bake sale/festival keywords in title or description. Same
    // reasoning as the Fundraising tag — these are public-facing event types.
    // 'fair' guarded (2026-09-05): meant for craft/street/vendor fairs, it was
    // also matching Job & Internship Fair, Graduate School Fair, Major Fair
    // and the Wellness Fair - student-services events that only students
    // attend. A fair whose preceding word names a student service stays
    // mu-only; "Arts and Crafts Fair", "Mid-Autumn Festival" etc. still win.
    // 2026-11-24: 'cookie sale' + 'raise/raising money|funds' added -- a sale that raises
    // money is a fundraiser by another name ("Delta Zeta's Holiday Cookie Sale ... to raise
    // money for their philanthropies" was gated by the Greek Life tag below).
    const publicFundraisingKeywordRegex = /\b(fundraiser|bake sale|cookie sale|rais(?:e|es|ed|ing) (?:money|funds)|festival|(?<!\b(?:career|job|internship|major|graduate school|grad school|wellness|health|resource|involvement|activities|activity|club|org|study abroad|housing)s?\s)fair|charity|donation|donate|benefit (for|concert))\b/i;
    if (publicFundraisingKeywordRegex.test(combinedText)) return 'public';

    // ===== Academic-internal signals =====
    // Run AFTER strong public markers (so "Department of Theatre Public
    // Recital" with explicit "public" still wins as public), but BEFORE the
    // soft public-keyword regex (so "End of Year Celebration" tagged
    // Community doesn't leak). Excludes "Office of Sustainability" since
    // it runs genuinely public events.
    // Tightened 2026-09-16: bare "public" ("public health" - CHEP), "all
    // (are) welcome" and "open to all" dropped - from a student club those
    // mean all STUDENTS ("Film Club: All are welcome!" x12 leaked; same trap
    // as "practice open to all"). Only a phrase that NAMES the public or the
    // community is an invitation. The last soft return below uses this same
    // marker, so this list is the single gate for GetInvolved -> locals.
    const muOnlyAcademicRegex = /\b(college of |department of |school of |office of (?!sustainability)|honors college|honors program|year[- ]end|end of (the )?year|end of (the )?semester|faculty (mixer|concert|event)|senior (recognition|celebration|class)|graduating class|provost'?s|dean'?s (list|reception)|alumni (and student|student)|student[- ]faculty|capstone|thesis defense|comprehensive exam)\b/i;
    if (muOnlyAcademicRegex.test(combinedText) && !hasExplicitPublicMarker) return gatedBy('academic-internal');

    // ===== GetInvolved CATEGORY signals (2026-09-05) =====
    // Engage's categoryNames carry the same club-business words the text
    // regex below looks for, but they were never checked here - "988 Day"
    // (category Tabling) leaked to townies because its DESCRIPTION said
    // "campus awareness event" and the text-only tabling check never saw the
    // category. Tabling / Meeting / GroupBusiness are student-facing by
    // construction; an explicit public marker in the text still wins.
    const muOnlyCategoryRegex = /^(tabling|meeting|group ?business)$/i;
    if (rawTags.some(t => muOnlyCategoryRegex.test(String(t).trim())) && !hasExplicitPublicMarker) return gatedBy('category');

    // ===== Strong mu-only signals (club business) =====
    const muOnlyKeywordRegex = /\b(bible study|fellowship(?! hall)|chapter meeting|chapter business|weekly meeting|general body meeting|gbm|e-?board meeting|executive meeting|officer meeting|members only|tabling|orientation|info session|information session|club meeting|resume review|mock interview|study group|study session|homework help|office hours|interest meeting|rush|recruitment night|new member|initiation|brother hood|sister hood|sisterhood|brotherhood)\b/i;
    const muOnlyOrgRegex = /\b(fraternity|sorority|christian fellowship|campus ministry|cru |intervarsity|reformed university fellowship|ruf\b|gsa\b|gender and sexuality alliance|residence hall|housing community)\b/i;
    if (muOnlyKeywordRegex.test(combinedText)) return gatedBy('club-keyword');
    if (muOnlyOrgRegex.test(orgName.toLowerCase() + ' ' + combinedText)) return gatedBy('club-org');
    if (rawTags.some(t => /greek life|residence hall/i.test(t))) return gatedBy('greek-reshall-tag');

    // ===== Explicit public-language signals =====
    // STRICT POSTURE (Adam, 2026-09-16): GetInvolved reaches locals ONLY on a
    // drive / fundraiser (above), a club-sports HOME game (no varsity program;
    // the community may attend), or an explicit open-to-the-public phrase.
    // The soft words that used to live here (concert, performance, recital,
    // exhibition, gallery, volunteer, service project, community service,
    // awareness walk) were how "JDogs Community Service", "Volunteer Day"
    // and a CHEP "Homecoming Pre-Party" (Homecoming fast-path, also removed)
    // reached the community view. Coursedog carries MU's genuinely public
    // copies; a poster who wants a student-posted event public writes
    // "open to the public" in the description.
	// Club/team practices, scrimmages, tryouts and open gyms are student
    // programming whatever the blurb says ("open to all" = all students) —
    // "Women's Rugby Club Practice" ×12 leaked to locals (2026-09-11).
    // Fundraiser / drive / Homecoming rules above still win first.
    if (/\b(practices?|scrimmages?|try-?outs?|open gym)\b/i.test(titleText || '')) return gatedBy('practice');
    if (hasExplicitPublicMarker) return 'public';
    // Club-sport HOME games are MU-only like every other club row (gate retired
    // 2026-10-01, Adam's call — it had made GetInvolved-sourced club games public
    // while the calendar-sourced copies of the same games stayed student-only).
    // No category-only last resort (removed 2026-09-16): an Engage
    // "Service"/"Volunteer" category is a student-org activity type, not an
    // invitation to the community. Default closed.
    return gatedBy('default-closed');
}

// ---- Alumni-event audience routing (title-keyed; 2026-08-18) ----
// Used by BOTH alumni rule sites (MU Calendar parser + camps.json loader) —
// keep the tiers here, not inline, so the two sites can never drift.
// FULLY_EXEMPT: alumni-hosted but campus-wide — no audience stamped on either
//   twin; every viewer sees the event (Homecoming cluster, 2026-07-30).
// DUAL_AUDIENCE: the alumni office rides along at a student-facing event
//   (donor presence at big campus moments) and publishes its own townie-facing
//   copy (family badge, Free) via the camps sync, while the MU Calendar
//   carries the campus-facing copy. The CALENDAR twin gets 'mu-only'; the
//   CAMPS twin keeps the townie-only stamp — each confirmed identity sees
//   exactly one copy (unset sees both: mu-only bypasses to unset and
//   townie-only fails open — accepted). The twins are LOAD-BEARING for this
//   split: never title-tidy a dual-audience pair into a dedupe collapse.
//   Future dual events: add the title here (Candlelighting precedent).
const ALUMNI_FULLY_EXEMPT_RE = /homecoming/i;
const ALUMNI_DUAL_AUDIENCE_RE = /candle\s*light/i;
// Calendar/GetInvolved dual-audience twins (2026-09-09, Field Notes precedent):
// when MU Calendar AND GetInvolved both publish an event on the same ET day and
// the title matches here, the pair is SPLIT rather than merged — the calendar
// copy (richer description, room number) goes townie-only, the GetInvolved
// copy (Free Food perk, org branding) goes mu-only. Hand-curated like the
// alumni table above: generalizing would flip every existing clubs-over-mu
// merge. Post-dedupe pass; only fires when BOTH twins are present that day.
const CALENDAR_CLUBS_SPLIT_RE = /field\s*notes/i;

// ---- Academic-milestone cross-check (warn-only; 2026-07-23 arc, restored 2026-08-18) ----
// MIRROR of app.js muFallStartISO/muCommencementISO (the academic-tradition
// math behind hours resolution): fall classes start the 4th MONDAY of August;
// spring commencement is the SATURDAY of the week containing the first Monday
// of May. Drift HERE mis-warns in the Action log but never mis-renders the
// site — app.js owns rendering. Change one side, change both in the same
// push (twin comment lives above app.js muFallStartISO).
function muFallStartISO(year) {
    const dow = new Date(Date.UTC(year, 7, 1)).getUTCDay();      // Aug 1
    const firstMonday = 1 + ((8 - dow) % 7);
    return year + '-08-' + String(firstMonday + 21).padStart(2, '0');   // 4th Monday
}
function muCommencementISO(year) {
    const dow = new Date(Date.UTC(year, 4, 1)).getUTCDay();      // May 1
    const firstMonday = 1 + ((8 - dow) % 7);
    return year + '-05-' + String(firstMonday + 5).padStart(2, '0');    // that week's Saturday
}
// Compares MU's OWN calendar rows against the computed tradition dates.
// Month-gated: only AUG "first day of classes"/"classes begin" rows and MAY
// "commencement" rows count — the Jan spring first-day and Dec winter-
// commencement copies are deliberately ignored. No milestone in the feed →
// silent (titles are uncontrolled upstream text). A ⚠️ here is the trigger
// for a SUMMER_OVERRIDES entry in app.js (see its comment) — the automated
// half of the twice-yearly registrar check (manifest §8).
function checkAcademicMilestones(rows) {
    try {
        const fallRe = /first day of classes|classes begin/i;
        const commRe = /commencement/i;
        (rows || []).forEach(obj => {
            const title = obj.title || '';
            const iso = String(obj.startDate || '').slice(0, 10);   // YYYY-MM-DD
            if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return;
            const year = +iso.slice(0, 4);
            const month = iso.slice(5, 7);
            let kind, expect;
            if (month === '08' && fallRe.test(title)) {
                kind = 'fall start'; expect = muFallStartISO(year);
            } else if (month === '05' && commRe.test(title)) {
                kind = 'commencement'; expect = muCommencementISO(year);
            } else return;
            if (iso === expect) {
                console.log(`✅ academic calendar: "${title}" ${iso} matches computed ${kind}`);
            } else {
                console.log(`⚠️ academic calendar: "${title}" ${iso} ≠ computed ${kind} ${expect} — check app.js SUMMER_OVERRIDES / MU_BREAK_RANGES`);
            }
        });
    } catch (e) {
        console.log(`⚠️ academic milestone check error (warn-only): ${e.message}`);
    }
}

// Decode the HTML entities that actually appear in scraped titles/descriptions:
// straight + curly apostrophes and quotes, en/em dashes, ellipsis, &, <, >,
// nbsp (named + &#160;). Ampersand is decoded
// LAST so an already-escaped sequence like "&amp;lt;" stays "&lt;" instead of
// collapsing to "<". Idempotent on clean text (a second pass finds no entities).
function decodeEntities(str) {
    return String(str == null ? '' : str)
        .replace(/&#0?39;|&apos;|&rsquo;|&#8217;/g, "'")
        .replace(/&ldquo;|&rdquo;|&#8220;|&#8221;/g, '"')
        .replace(/&quot;/g, '"')
        .replace(/&nbsp;/g, ' ')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&lsquo;|&#8216;/g, "'")
        .replace(/&ndash;|&#8211;/g, '\u2013')
        .replace(/&mdash;|&#8212;/g, '\u2014')
        .replace(/&hellip;|&#8230;/g, '\u2026')
        .replace(/&#0?160;/g, ' ')
        .replace(/&#(x[0-9a-fA-F]{1,6}|\d{1,7});/g, (m, n) => { const cp = /^x/i.test(n) ? parseInt(n.slice(1), 16) : parseInt(n, 10); if (cp === 38) return '&#38;'; return (cp >= 32 && cp <= 0x10FFFF && !(cp >= 0xD800 && cp <= 0xDFFF) && !(cp >= 127 && cp <= 159)) ? String.fromCodePoint(cp) : m; })
        .replace(/&#0?38;|&amp;/g, '&');
}

// The Corn Wagon current-info parser. Input: raw HTML of
// https://www.thecornwagon.com/current-info (Duda site, server-rendered —
// plain text in the markup, no JS rendering needed). Output: array of
// "Item – price text" strings (en-dash house style), max 20. Priced lines
// look like "Sweet Corn (bi-color) - Price drop - now only $4.00/13 ears":
// the item name is the text before the FIRST " - "; the remainder keeps its
// own wording. Lines without a $ amount ("coming soon", "expected mid-July",
// "crop lost", the * disclaimers) are skipped — so an off-season or frozen
// page yields [] and the specials box simply doesn't render. Standalone pure
// function so the harness can test it without running the scraper.
function parseCornWagonItems(html) {
    if (!html) return [];
    const text = String(html)
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<[^>]+>/g, '\n');
    const items = [];
    // Tiered-pricing support (2026-09-22): a $-free header line ("Cabbage")
    // followed by quantity-tier lines ("1-9 - $1.50/head", "50+ - $1.00/head")
    // folds into ONE item: "Cabbage – 1-9 $1.50/head · 10-49 $1.25/head · …".
    // Without this the tiers surfaced as orphan items named "1-9"/"10-49"/"50+"
    // and burned cap slots (Cayenne + Watermelons fell off the bottom).
    let header = null;   // last short $-free candidate name, or null
    let tiers = null;    // {name, parts[]} while consuming tier lines
    const flushTiers = () => {
        if (tiers && tiers.parts.length) items.push(`${tiers.name} – ${tiers.parts.join(' · ')}`);
        tiers = null;
    };
    for (let line of text.split('\n')) {
        line = decodeEntities(line).replace(/\s+/g, ' ').trim();
        if (!line || line.startsWith('*')) continue;   // price/availability disclaimers
        if (!/\$\s?\d/.test(line)) {
            flushTiers();
            // Header candidate: short, letter-led, no prose punctuation, not a status note.
            header = (/^[A-Za-z][A-Za-z0-9 .,'()/&-]{1,44}$/.test(line)
                      && !/[!?]/.test(line)
                      && !/coming soon|crop lost|expected|sold out/i.test(line)) ? line : null;
            continue;
        }
        if (line.length > 120) { flushTiers(); header = null; continue; }   // paragraph, not an item line
        // Quantity-tier line under a header: "1-9 - $1.50/head" / "50+ - $1.00/head"
        const t = line.match(/^(\d+(?:\s*-\s*\d+|\+)?)\s*[-–—]\s*(\$\d.*)$/);
        if (t && (tiers || header)) {
            if (!tiers) { tiers = { name: header, parts: [] }; header = null; }
            tiers.parts.push(`${t[1].replace(/\s+/g, '')} ${t[2].trim()}`);
            continue;
        }
        flushTiers(); header = null;
        let m = line.match(/^(.{2,60}?)\s+[-–—]\s+(.+)$/);
        // Dash-less fallback (2026-08-06): the stand sometimes omits the
        // separator ("Cayenne Peppers 4/$1.00"). Accept "ShortName <price...>"
        // when the name is short, $-free, and prose-punctuation-free — the
        // freeze-corn bulk banner (63-char name, contains "!") can't slip through.
        if (!m) m = line.match(/^([A-Za-z][A-Za-z0-9 .,'()/&-]{1,44}?)\s+((?:\d+\s*\/\s*)?\$\d.*)$/);
        if (!m) continue;
        items.push(`${m[1].trim()} – ${m[2].trim()}`);
        if (items.length >= 20) break;
    }
    flushTiers();
    return items.slice(0, 20);
}

// Corn Wagon carry-forward (2026-07-15): the Duda host intermittently drops
// the runner's fetch (~seen live 07-14/15 — one run fails, the next is fine),
// and because specials.json is rewritten hourly, each failed run blanked the
// box site-wide for an hour. On a NETWORK-level failure only (HTTP error or
// thrown fetch — a success-but-empty page is a genuine off-crop state and is
// NOT carried), the previous run's committed specials.json (already in the
// checkout) is reused if its last GOOD scrape is within the TTL. The
// weeklyFetchedAt stamp is preserved from the last SUCCESS — the TTL is
// absolute, never sliding — so continuous failures age out to boxless
// (Phase 2's "stale prices never resurrect" rule, with a 24h grace).
// Known imperfection: if the previous run's commit was skipped (the
// empty-merge quirk), the on-disk copy is one run staler — the TTL bounds it.
// Pure + top-level for the harness, like parseCornWagonItems above.
const CORN_WAGON_CARRY_TTL_MS = 24 * 60 * 60 * 1000;
function cornWagonCarryForward(prevSpecials, nowMs) {
    const prev = prevSpecials && prevSpecials['corn-wagon'];
    if (!prev || !Array.isArray(prev.weekly) || !prev.weekly.length) return null;
    if (!prev.weeklyFetchedAt) return null;
    const fetchedMs = Date.parse(prev.weeklyFetchedAt);
    if (isNaN(fetchedMs)) return null;
    if (nowMs - fetchedMs > CORN_WAGON_CARRY_TTL_MS) return null;
    return { weekly: prev.weekly.slice(), weeklyFetchedAt: prev.weeklyFetchedAt };
}

// Expand a place's hand-maintained recurringEvents — standing weekly items a
// venue never posts dated flyers for (e.g. "Trivia Night, Tuesdays 8 PM") —
// into the next `count` dated instances. Stateless: recomputed every hourly
// run, nothing persists between runs. Each item: { title, day (weekday name),
// time ("HH:MM" 24h ET), description?, link?, price?, kidFriendly?,
// benefits? (['Free Food', …] — perk badges + the Marauder free-food filter),
// perkFoodIcon? (glyph replacing 🍕 on this event's Free Food badge),
// expandCount? / expandDays? (per-item widening of the default
// next-3-within-28-days window — a series that should list EVERY upcoming
// date sets these high, e.g. 60/365, and the call-site activeRanges filter
// then clips instances to the entry's windows; legacy items without the
// fields are byte-identical to the old behavior), skipDates? (['YYYY-MM-DD', …] — one-off cancellations: an instance falling on a listed ET day is not emitted and does not count toward expandCount, so the series simply resumes the following week; added 2026-11-24 for Jack's "no karaoke this Wednesday") }.
// benefits/perkFoodIcon pass through sanitized via eventPerkFields (below).
// Calendar iteration is done in pure date arithmetic at UTC noon (DST-free),
// then each instance's ET wall-clock is converted to a true instant via
// parseEventInstant (DST-aware) — so a 20:00 trivia night stays 20:00 ET
// across the EDT/EST boundary. Malformed items (unknown day, bad time) are
// skipped with a log line, never thrown — one bad entry must not sink the
// scrape (the main.yml shape check catches missing fields pre-deploy).
// Pure + top-level for the harness, like parseCornWagonItems above.
function expandRecurringEvents(recArr, nowMs, count = 3) {
    const DAY_INDEX = { sunday: 0, monday: 1, tuesday: 2, wednesday: 3,
                        thursday: 4, friday: 5, saturday: 6 };
    const out = [];
    if (!Array.isArray(recArr)) return out;
    const todayET = deriveDayET(nowMs);                    // "YYYY-MM-DD"
    const [ty, tm, td] = todayET.split('-').map(Number);
    for (const rec of recArr) {
        if (!rec || !rec.title) continue;
        const wantDay = DAY_INDEX[String(rec.day || '').toLowerCase()];
        const timeOk = /^([01]\d|2[0-3]):[0-5]\d$/.test(rec.time || '');
        if (wantDay === undefined || !timeOk) {
            console.log(`  ⚠️ recurringEvents: skipping malformed entry "${rec.title || '?'}" (day="${rec.day}", time="${rec.time}")`);
            continue;
        }
        // Per-item expansion overrides (2026-07-17, for Jesus Dogs): clamped,
        // and garbage values fall back to the defaults so a typo can't flood
        // or zero a series.
        const capN = (rec.expandCount != null && Number.isFinite(+rec.expandCount))
            ? Math.max(1, Math.min(60, Math.trunc(+rec.expandCount))) : count;
        const horizonN = (rec.expandDays != null && Number.isFinite(+rec.expandDays))
            ? Math.max(7, Math.min(366, Math.trunc(+rec.expandDays))) : 28;
        const skipDates = new Set(Array.isArray(rec.skipDates)
            ? rec.skipDates.filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d || '')) : []);
        let found = 0;
        for (let i = 0; i < horizonN && found < capN; i++) {
            const dUtcNoon = new Date(Date.UTC(ty, tm - 1, td + i, 12));
            if (dUtcNoon.getUTCDay() !== wantDay) continue;
            const dayStr = dUtcNoon.toISOString().slice(0, 10);
            if (skipDates.has(dayStr)) continue;               // one-off cancellation (skipDates)
            const instant = parseEventInstant(`${dayStr}T${rec.time}:00`);
            if (isNaN(instant) || instant <= nowMs) continue;  // today's already-passed slot rolls to next week
            out.push({
                title: rec.title,
                date: new Date(instant).toISOString(),
                description: rec.description || '',
                link: rec.link || '',
                price: rec.price || '',
                kidFriendly: rec.kidFriendly === true,
                ...eventPerkFields(rec)
            });
            found++;
        }
    }
    return out;
}

// Well-formed subset of an entry-level activeRanges array — the calendar
// windows during which a place's STANDING specials content is live (the
// daily/recurring/weekly passthrough into specials.json AND recurringEvents
// expansion; dated events[] are exempt — dated content carries its own
// calendar). Ranges are {from,to} ISO dates, inclusive both ends, compared
// as strings. The caller fails CLOSED when a gate was written but nothing
// valid survives — a deliberate gate that's broken must not spray standing
// content year-round (the main.yml shape check catches it pre-deploy).
// First user: Jesus Dogs (fall + spring semester windows). Pure + top-level
// for the harness, like parseCornWagonItems above.
function parseActiveRanges(raw) {
    if (!Array.isArray(raw)) return [];
    const ISO = /^\d{4}-\d{2}-\d{2}$/;
    return raw
        .filter(r => r && typeof r === 'object' && ISO.test(r.from || '') && ISO.test(r.to || '') && r.from <= r.to)
        .map(r => ({ from: r.from, to: r.to }));
}

// Optional per-item event perk fields, sanitized once at emission so the
// render sites stay simple: benefits (string array, e.g. ['Free Food'] —
// drives the perk badges AND the Marauder free-food filter) and perkFoodIcon
// (a short glyph replacing the default 🍕 on that event's Free Food badge —
// Jesus Dogs sets 🌭). Returns a spread-ready object; empty when neither
// field is usable. Pure + top-level for the harness.
function eventPerkFields(src) {
    const out = {};
    if (src && Array.isArray(src.benefits)) {
        const b = src.benefits.filter(x => typeof x === 'string' && x.trim()).slice(0, 4);
        if (b.length) out.benefits = b;
    }
    if (src && src.perkFoodIcon) {
        const ic = String(src.perkFoodIcon).replace(/[<>&"']/g, '').trim().slice(0, 8);
        if (ic) out.perkFoodIcon = ic;
    }
    return out;
}

// Parse the CWS "Daily Summaries" climate page (www.atmos.millersville.edu/
// ~cws/climo/dailysum.html) — a month-to-date ledger: one table row per day
// with max/min temp (+ occurrence times), peak wind dir/speed (+ time), and
// daily rainfall, then a month Total Rainfall row and year-to-date footer
// lines. The page's HTML is hand-generated and messy (doubled <html>
// wrappers, tags split across newlines mid-attribute), so this parses with
// whitespace-tolerant regexes, never a DOM. Values stay STRINGS end to end —
// the station publishes literal "Missing" for sensor gaps and it must render
// as-is. Returns null when no day rows parse (structure drift / non-HTML
// body) so the caller omits the whole section; footer fields degrade to ''
// individually. Pure + top-level for the harness, like parseCornWagonItems.
function parseCwsDailySummary(html) {
    if (typeof html !== 'string' || !html) return null;
    const clean = (s) => (s || '')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&#160;|&nbsp;/g, ' ')
        .replace(/&#176;|&deg;/g, '\u00B0')
        .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .replace(/\s+/g, ' ').trim();
    // "98 (15:59)" | "Missing (12:32)" | "0.00" → { v, t }
    const splitVT = (s) => {
        const m = s.match(/^(.*?)\s*\((\d{1,2}:\d{2})\)$/);
        return m ? { v: m[1].trim(), t: m[2] } : { v: s, t: '' };
    };
    const tbl = html.match(/<table[^>]*>([\s\S]*?)<\/table>/i);
    if (!tbl) return null;
    const days = [];
    let totalRain = '';
    let tr; const trRe = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
    while ((tr = trRe.exec(tbl[1])) !== null) {
        const cells = []; let td; const tdRe = /<td[^>]*>([\s\S]*?)<\/td>/gi;
        while ((td = tdRe.exec(tr[1])) !== null) cells.push(clean(td[1]));
        if (!cells.length) continue;                        // header row is <th>s
        if (/^\d{1,2}\/\d{1,2}$/.test(cells[0]) && cells.length >= 6) {
            const mx = splitVT(cells[1]), mn = splitVT(cells[2]),
                  wd = splitVT(cells[3]), ws = splitVT(cells[4]);
            days.push({ date: cells[0], max: mx.v, maxTime: mx.t, min: mn.v, minTime: mn.t,
                        windDir: wd.v, windSpeed: ws.v, windTime: ws.t || wd.t, rain: cells[5] });
        } else if (cells.some(c => /total\s*rainfall/i.test(c))) {
            const val = [...cells].reverse().find(c => /^[\d.]+$/.test(c));
            if (val) totalRain = val;
        }
    }
    if (!days.length) return null;
    const h1 = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
    const mLblM = h1 ? clean(h1[1]).match(/for\s+(.+)$/i) : null;
    const flat = clean(html);
    const ytd  = flat.match(/Year-to-date rainfall:\s*([\d.]+)/i);
    const yMax = flat.match(/Max temp for the year:\s*(-?\d+)\s*\(([^)]+)\)/i);
    const yMin = flat.match(/Min temp for the year:\s*(-?\d+)\s*\(([^)]+)\)/i);
    return {
        monthLabel: mLblM ? mLblM[1].trim() : '',
        days,
        totalRain,
        ytdRain: ytd ? ytd[1] : '',
        yearMax: yMax ? yMax[1] : '', yearMaxDate: yMax ? yMax[2].trim() : '',
        yearMin: yMin ? yMin[1] : '', yearMinDate: yMin ? yMin[2].trim() : ''
    };
}

function extractEventbriteEvents(ldData, eventsArray, now, futureLimit, overrideUrl = null) {
    if (Array.isArray(ldData)) {
        ldData.forEach(item => extractEventbriteEvents(item, eventsArray, now, futureLimit, overrideUrl));
    } else if (ldData && typeof ldData === 'object') {
        if (ldData['@type'] === 'Event' && ldData.name && ldData.startDate) {
            const eventDate = new Date(ldData.startDate);
            if (eventDate >= now && eventDate < futureLimit) {
                // Prefer the override (we know exactly which event page we fetched);
                // fall back to the url embedded in the LD-JSON; last resort the organizer.
                const url = overrideUrl || ldData.url || "https://www.eventbrite.com/o/phantom-power-29187724817";
                // schema.org Event.image can be a string URL, an array of URLs,
                // or an ImageObject ({url:...}). Take the first usable form.
                let image = '';
                const rawImg = ldData.image;
                if (typeof rawImg === 'string') image = rawImg;
                else if (Array.isArray(rawImg) && rawImg.length) {
                    image = typeof rawImg[0] === 'string' ? rawImg[0] : (rawImg[0]?.url || '');
                } else if (rawImg && typeof rawImg === 'object') {
                    image = rawImg.url || '';
                }
                eventsArray.push({
                    title: decodeEntities(ldData.name), date: eventDate.toISOString(), location: "Phantom Power",
                    tags: ["Other", "Live Music"], price: "Ticket Required",
                    ticketLink: url,
                    sourceLink: url,
                    ...(image ? { image } : {})
                });
            }
        } else {
            for (let key in ldData) if (typeof ldData[key] === 'object') extractEventbriteEvents(ldData[key], eventsArray, now, futureLimit, overrideUrl);
        }
    }
}

// Parses a single Eventbrite event page HTML. Tries JSON-LD first (if Eventbrite
// ever restores it), then falls back to regex extraction against embedded JSON
// (Next.js __NEXT_DATA__, Apollo state, or any other serialized blob — all of
// which serialize the event shape with "startDate":"..." and "name":"..."). The
// visible <h1> is a very reliable title source because Eventbrite event pages
// have exactly one. Returns number of events added.
function extractPhantomPowerEventFromHTML(html, url, eventsArray, now, futureLimit) {
    const before = eventsArray.length;

    // --- Attempt 1: JSON-LD (primary, preserves old behavior) ---
    const ldMatches = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/gi);
    if (ldMatches) {
        ldMatches.forEach(block => {
            try {
                const json = JSON.parse(block.replace(/<script type="application\/ld\+json">|<\/script>/gi, ''));
                extractEventbriteEvents(json, eventsArray, now, futureLimit, url);
            } catch (e) { /* skip malformed blocks silently — very common on real pages */ }
        });
        if (eventsArray.length > before) return eventsArray.length - before;
    }

    // --- Attempt 2: regex over any embedded JSON ---
    // "startDate" in an Eventbrite event page appears inside __NEXT_DATA__ or an
    // Apollo/Relay cache. The first occurrence is the event's own start date.
    const startMatch = html.match(/"startDate":"([^"]+)"/);
    if (!startMatch) return 0;

    const eventDate = new Date(startMatch[1]);
    if (isNaN(eventDate) || eventDate < now || eventDate >= futureLimit) return 0;

    // Title: prefer the <h1> (exactly one on event pages). Strip any nested
    // tags and HTML-decode the basic entities we're likely to encounter.
    let title = null;
    const h1Match = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
    if (h1Match) {
        title = decodeEntities(h1Match[1].replace(/<[^>]+>/g, '')).trim();
    }
    // og:title is a reliable fallback if <h1> has odd nesting or is missing.
    if (!title) {
        const ogMatch = html.match(/<meta\s+property="og:title"\s+content="([^"]+)"/i);
        if (ogMatch) title = decodeEntities(ogMatch[1].replace(/\s*[|\-–]\s*Eventbrite\s*$/i, '')).trim();
    }
    if (!title) return 0;

    // og:image: most Eventbrite pages set this even when LD-JSON has been
    // stripped from the page. Cheap fallback for the HTML-regex path so we
    // get image coverage equivalent to the JSON-LD path above.
    let image = '';
    const ogImageMatch = html.match(/<meta\s+property="og:image"\s+content="([^"]+)"/i);
    if (ogImageMatch) image = ogImageMatch[1];

    eventsArray.push({
        title, date: eventDate.toISOString(), location: "Phantom Power",
        tags: ["Other", "Live Music"], price: "Ticket Required",
        ticketLink: url, sourceLink: url,
        ...(image ? { image } : {})
    });
    return 1;
}

// ===== MAIN SCRAPER =====

// ---- Skipped-by-rule register (2026-11-09, Adam: "a way to see the events the scraper
// decided not to include, in case something being skipped should be on the site").
// Rows a CONTENT RULE excluded are recorded here and written to skipped.json (an
// operator-only sidecar the status page reads; the site never loads it). Scope is
// deliberate: date-window drops and duplicates are NOT recorded (the dedupe log already
// lists the twins; Adam ruled duplicates out), and gated rows (mu-only / townie-only)
// are emitted, not skipped -- they get their own review card later. Reasons marked
// countOnly carry no rows (hundreds of Sidearm-covered calendar games, sub-varsity PM
// games, trash days): the number is the signal. Item-level reasons cap at 40 rows each,
// first-come, so a feed incident can't balloon the file.
const SKIP_ITEM_CAP = 40;
const skipRegister = { counts: {}, items: {} };
function recordSkip(reason, row = {}, opts = {}) {
    skipRegister.counts[reason] = (skipRegister.counts[reason] || 0) + 1;
    if (opts.countOnly) return;
    const list = (skipRegister.items[reason] = skipRegister.items[reason] || []);
    if (list.length >= SKIP_ITEM_CAP) return;
    const clean = v => (v == null ? '' : String(v)).replace(/\s+/g, ' ').trim();
    list.push({
        source: clean(row.source), title: clean(row.title).slice(0, 160),
        date: clean(row.date).slice(0, 25), location: clean(row.location).slice(0, 120),
        link: clean(row.link).slice(0, 300), note: clean(row.note).slice(0, 160)
    });
}
// Human labels for the status card; a reason missing here still renders (raw key).
const SKIP_REASON_LABELS = {
    'borough-reservation':       'Borough: unenriched "Reserve Public Meeting Room" bookings',
    'borough-spam':              'Borough: vendor/transaction spam filtered',
    'borough-collection':        'Borough: trash / yard-waste / appliance collection days',
    'mu-calendar-athletics':     'MU Calendar: Athletic Competitions (varsity games come from Sidearm)',
    'mu-calendar-phantom':       'MU Calendar: bare "Summer Fun Series" phantom',
    'mu-calendar-club-lobby':    'MU Calendar: Club Sports lobby double-entry',
    'intramural-dup':            'Intramural registration (dup of DSE Rec)',
    'artsmu-cancelled':          'artsmu: CANCELLED show',
    'pm-sub-varsity':            'Penn Manor Athletics: sub-varsity level',
    'camps-skipped':             'camps.json: malformed / out of window / already on the calendar',
    'override-registration-closed': 'Curated override: registration deadline passed',
    'curated-row-skipped':       'Curated lane: row malformed or not approved',
    'submission-not-approved':   'Community submission: not approved (review queue)',
    'submission-bad-date':       'Community submission: unparseable date',
    'submission-out-of-range':   'Community submission: outside the 90d/365d window',
    'submission-no-deadline':    'Community submission: Signup row with no deadline',
    'pm-stale-twin':             'Penn Manor: game listed twice, the copy with no location dropped'
};

// ---- Penn Manor vs Hudl schedule cross-check (2026-11-24) ----
// LOG-ONLY second opinion on Penn Manor game dates/times. Adam's ruling: neither source
// is the authority yet (Hudl lists ~77 of ~860 games and runs ~10 minutes ahead of
// tip-off; Penn Manor's calendar has carried a stale duplicate), so this never edits a
// row -- it lists the disagreements for a human. Flags: time (>15 min apart), day (same
// opponent within 3 days, different day), opponent (same team + day, different opponent),
// no-time (site row is a time-TBA placeholder, Hudl has a time). Silent when Hudl has a
// game the site lacks, and when Hudl lacks a game. Hudl entries carry a teamId but no
// Varsity/JV label: a team's level is LEARNED from its own entries that already line up
// with a site row (2+ agreeing, 80%+), and unlearned teams are skipped.
const PM_HUDL_TOLERANCE_MIN = 15;
const PM_HUDL_FLAG_CAP = 40;
const PM_OPP_STOP = new Set(['high', 'school', 'schools', 'sc', 'hs', 'sr', 'jr', 'senior', 'junior', 'area', 'the', 'of', 'and', 'county', 'district', 'academy', 'middle', 'ms']);
const PM_OPP_ALIASES = [[/\belco\b/g, 'eastern lebanon county'], [/\be-?town\b/g, 'elizabethtown'], [/\bl-?s\b/g, 'lampeter strasburg'], [/\bcv\b/g, 'conestoga valley'], [/\blcd\b/g, 'lancaster country day']];
function pmOppWords(name) {
    let s = String(name || '').toLowerCase().replace(/[\u2018\u2019']/g, '');
    PM_OPP_ALIASES.forEach(([re, to]) => { s = s.replace(re, to); });
    return s.replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean);
}
function pmOppSame(a, b) {
    const wa = pmOppWords(a), wb = pmOppWords(b);
    const ta = wa.filter(w => w.length >= 3 && !PM_OPP_STOP.has(w)), tb = wb.filter(w => w.length >= 3 && !PM_OPP_STOP.has(w));
    if (!ta.length || !tb.length) return true;                       // nothing to compare: do not flag
    if (ta.some(w => tb.includes(w))) return true;
    const ia = wa.map(w => w[0]).join(''), ib = wb.map(w => w[0]).join('');
    return (ia.length >= 3 && wb.includes(ia)) || (ib.length >= 3 && wa.includes(ib));   // "NYHS" = Northern York High School
}
function crossCheckPmHudl(hudlItems, rowsIn, hudlSportMap, nowMs = Date.now()) {
    const fmt = ms => new Date(ms).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' });
    const clock = ms => new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'America/New_York' });
    const sportNames = new Set(Object.values(hudlSportMap));
    const rows = [];
    for (const e of rowsIn) {
        const t = e && e.tags || [];
        if (t[0] !== 'PM' || !t.includes('Athletics')) continue;
        const level = t.includes('Varsity') ? 'Varsity' : t.includes('JV') ? 'JV' : '';
        const gender = t.includes('Girls') ? 1 : t.includes('Boys') ? 0 : -1;
        const sportTag = t.find(x => sportNames.has(String(x).toLowerCase()));
        const m = String(e.title || '').match(/^(.*?)\s(?:vs\.?|@|at)\s+(.+)$/i);
        const ms = parseEventInstant(e.date);
        if (!level || gender < 0 || !sportTag || !m || isNaN(ms)) continue;
        const hm = clock(ms);
        rows.push({ e, ms, day: deriveDayET(ms), key: sportTag.toLowerCase() + '|' + gender, level, team: m[1].trim(), opp: m[2].trim(), tba: !!(e.timeTBA || e.allDay) || hm === '00:01' || hm === '00:00' });
    }
    const items = [];
    for (const it of hudlItems || []) {
        const ms = Date.parse(it.timeUtc), sport = hudlSportMap[it.sportId];
        if (isNaN(ms) || !sport || !it.opp || it.teamId == null) continue;
        items.push({ ms, day: deriveDayET(ms), key: sport + '|' + (it.genderId === 1 ? 1 : 0), teamId: String(it.teamId), opp: String(it.opp).trim() });
    }
    const nearest = (list, ms) => list.reduce((best, r) => (!best || Math.abs(r.ms - ms) < Math.abs(best.ms - ms)) ? r : best, null);
    const tolMs = PM_HUDL_TOLERANCE_MIN * 60000;
    // Pass 1: learn each Hudl team's level.
    const votes = {};
    for (const it of items) {
        const r = nearest(rows.filter(x => x.key === it.key && x.day === it.day && !x.tba && pmOppSame(x.opp, it.opp)), it.ms);
        if (r && Math.abs(r.ms - it.ms) <= tolMs) { const v = (votes[it.teamId] = votes[it.teamId] || {}); v[r.level] = (v[r.level] || 0) + 1; }
    }
    const levelOf = {};
    for (const [team, v] of Object.entries(votes)) {
        const total = Object.values(v).reduce((a, b) => a + b, 0);
        const [lvl, n] = Object.entries(v).sort((a, b) => b[1] - a[1])[0];
        if (n >= 2 && n / total >= 0.8) levelOf[team] = lvl;
    }
    // Pass 2: compare upcoming entries of learned teams.
    let checked = 0, agree = 0, unlisted = 0, skippedTeams = 0;
    const flags = [];
    const flag = (kind, it, r) => flags.push({
        kind, team: r.team, title: String(r.e.title || '').slice(0, 160), key: (r.e.title || '') + '|' + (r.e.date || ''), link: String(r.e.sourceLink || '').slice(0, 300),
        sortMs: Math.min(it.ms, r.ms), site: (r.tba ? fmt(r.ms).replace(/,[^,]*$/, '') + ', time TBA' : fmt(r.ms)) + ' \u00b7 ' + r.opp, hudl: fmt(it.ms) + ' \u00b7 ' + it.opp
    });
    for (const it of items) {
        if (it.ms < nowMs) continue;
        const lvl = levelOf[it.teamId];
        if (!lvl) { skippedTeams++; continue; }
        const pool = rows.filter(x => x.key === it.key && x.level === lvl);
        const sameDay = pool.filter(x => x.day === it.day);
        const matched = sameDay.filter(x => pmOppSame(x.opp, it.opp));
        if (matched.length) {
            const r = nearest(matched, it.ms); checked++;
            if (r.tba) flag('no-time', it, r);
            else if (Math.abs(r.ms - it.ms) > tolMs) flag('time', it, r);
            else agree++;
        } else if (sameDay.length === 1) { checked++; flag('opponent', it, sameDay[0]); }
        else if (sameDay.length === 0) {
            const r = nearest(pool.filter(x => pmOppSame(x.opp, it.opp) && Math.abs(x.ms - it.ms) <= 3.5 * 86400000), it.ms);
            if (r) { checked++; flag('day', it, r); } else unlisted++;
        }
    }
    flags.sort((a, b) => a.sortMs - b.sortMs);
    flags.forEach(f => { delete f.sortMs; });
    return {
        generatedAt: new Date(nowMs).toISOString(), toleranceMin: PM_HUDL_TOLERANCE_MIN,
        hudlEntries: items.length, teamsLeveled: Object.keys(levelOf).length,
        checked, agree, unlisted, skippedTeams, flagCount: flags.length, flags: flags.slice(0, PM_HUDL_FLAG_CAP)
    };
}

// ---- Borough agendas (2026-12-23) ------------------------------------------------
// The Borough posts "<Body> Agenda Posted – <Month D, YYYY>" on its news feed a few days
// before a meeting; the post's content holds the agenda PDF (and often supporting PDFs).
// Pure and harness-testable. boroughAgendaParse reads the feed's XML; boroughAgendaAttach
// puts each agenda on the Borough meeting of that body on that Eastern day (agendaLink).
// The link is the PDF whose file name says "agenda"; a post with exactly one PDF uses it;
// otherwise the post itself. Nothing here touches titles, dates or matching of events.
function boroughAgendaNorm(s) {
    return String(s || '').toLowerCase().replace(/&amp;|&#0?38;/g, ' and ').replace(/[^a-z0-9]+/g, ' ').replace(/\b(meeting|meetings|mtg|the|millersville)\b/g, ' ').replace(/\s+/g, ' ').trim();
}
function boroughAgendaParse(xml) {
    const out = [];
    const dec = s => String(s || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/&#8211;|&#8212;|&ndash;|&mdash;/g, '–').replace(/&#0?38;|&amp;/g, '&').replace(/&#8217;|&rsquo;/g, "'").replace(/&nbsp;|&#160;/g, ' ').trim();
    const tag = (it, name) => { const m = it.match(new RegExp('<' + name + '(?:\\s[^>]*)?>([\\s\\S]*?)</' + name + '>', 'i')); return m ? m[1] : ''; };
    String(xml || '').split(/<item[\s>]/i).slice(1).forEach(it => {
        const title = dec(tag(it, 'title'));
        const m = title.match(/^(.+?)\s+agendas?\s+posted\s*[–—:-]\s*(.+?)\s*$/i);
        if (!m) return;
        const t = Date.parse(m[2].replace(/(\d)(st|nd|rd|th)\b/i, '$1') + ' 12:00:00 UTC');
        if (!isFinite(t)) return;
        const date = new Date(t).toISOString().slice(0, 10);
        const post = dec(tag(it, 'link'));
        if (!/^https:\/\/millersvilleborough\.org\//i.test(post)) return;
        const body = dec(tag(it, 'content:encoded')) + ' ' + dec(tag(it, 'description'));
        const pdfs = [];
        (body.match(/https:\/\/millersvilleborough\.org\/wp-content\/uploads\/[^\s"'<>)]+?\.pdf/gi) || []).forEach(u => { if (pdfs.indexOf(u) === -1) pdfs.push(u); });
        const named = pdfs.filter(u => /agenda/i.test(u.split('/').pop()));
        const pdf = named[0] || (pdfs.length === 1 ? pdfs[0] : '');
        out.push({ key: boroughAgendaNorm(m[1]) + '|' + date, body: m[1].trim(), date, link: pdf || post, pdf: !!pdf, post, title });
    });
    return out;
}
function boroughAgendaAttach(events, agendas) {
    const etDay = d => { try { return new Date(d).toLocaleDateString('en-CA', { timeZone: 'America/New_York' }); } catch (_) { return ''; } };
    const attached = [], orphans = [];
    Object.keys(agendas || {}).forEach(k => {
        const a = agendas[k];
        if (!a || !a.date || !a.link || !/^https:\/\/millersvilleborough\.org\//i.test(a.link)) return;
        const want = boroughAgendaNorm(a.body);
        if (!want) return;
        let n = 0;
        (events || []).forEach(e => {
            if (!e || !e.tags || e.tags.indexOf('Borough') === -1 || !e.date || e.allDay) return;
            if (/cancel/i.test(e.title || '') || etDay(e.date) !== a.date) return;
            const have = boroughAgendaNorm(e.title);
            if (have !== want && have.indexOf(want + ' ') !== 0 && have.indexOf(' ' + want) === -1) return;
            e.agendaLink = a.link;
            n++;
        });
        (n ? attached : orphans).push(a);
    });
    return { attached, orphans };
}

// ---- Penn Manor: pair Hudl schedule entries with game rows (2026-12-11) -------
// Pure and harness-testable. Replaces the old "UTC date | sportId | boys-girls" key, which
// (a) put an evening game on the WRONG day (7 PM Eastern is past midnight UTC), (b) could
// not tell Varsity from JV, so one entry landed on both rows or on neither, and (c) let a
// JV or freshman entry's score reach the Varsity row. An entry is paired with ONE row:
//   - same Eastern day, same boys/girls, same sport, same opponent (pmOppSame)
//   - sport: sportMap[sportId]; an id NOT in the table is learned from that Hudl team's
//     entries that fit exactly one sport (2+), so a new sport heals itself
//   - two entries for one game within 30 minutes are one entry (Hudl lists some twice);
//     the one with a broadcast survives and keeps the other's score
//   - level: Hudl has no Varsity/JV field and one Hudl team can carry both. Two entries
//     vs one opponent on one day are matched to the JV and Varsity rows in time order.
//     A single entry goes to the team's LEARNED level (its entries that sit within 15
//     minutes of a row: 2+ and a majority); an unlearned team's entry
//     must be within 90 minutes of a row (Varsity first) -- a freshman game is not
//   - opponent spelled differently, or none on the row: the one unclaimed row of that
//     level that day, within 90 minutes
// A row is claimed once. Returns { pairs: Map(row -> entry), ... counts for the log }.
// dayOf(ms) -> 'YYYY-MM-DD' Eastern. Never edits a row.
const PM_HUDL_TWIN_MS = 30 * 60000, PM_HUDL_NEAR_MS = 90 * 60000;
function pmHudlPair(events, hudlItems, sportMap, dayOf) {
    const out = { pairs: new Map(), entries: 0, folded: 0, unpaired: 0, varsity: 0, jv: 0, levels: {}, learnedSports: {}, unknownSportIds: {} };
    const META = new Set(['PM', 'Athletics', 'Home Game Mode', 'Varsity', 'JV', 'Boys', 'Girls']);
    const rows = [];
    for (const ev of (Array.isArray(events) ? events : [])) {
        const t = (ev && ev.tags) || [];
        if (!t.includes('PM') || !t.includes('Athletics')) continue;
        const ms = new Date(ev.date).getTime();
        const level = t.includes('Varsity') ? 'Varsity' : t.includes('JV') ? 'JV' : '';
        if (isNaN(ms) || !level) continue;
        const m = /^(.*?)\s(?:vs\.?|@|at)\s+(.+)$/i.exec(String(ev.title || ''));
        const sportTags = t.filter(x => !META.has(x)).map(x => String(x).toLowerCase());
        rows.push({ ev, ms, day: dayOf(ms), girls: t.includes('Girls'), level, sport: sportTags.slice().sort().join('+'), sportLow: sportTags, opp: m ? m[2].trim() : '', tba: !!(ev.timeTBA || ev.allDay), by: null });
    }
    const oppKey = s => pmOppWords(s).filter(w => w.length >= 3 && !PM_OPP_STOP.has(w)).join(' ');
    const named = s => { const k = oppKey(s); return !!k && k !== 'tbd' && k !== 'tba'; };
    // Stricter than pmOppSame (which accepts any shared word: "Central York" = "Central Dauphin"):
    // every word of the shorter name must be in the longer one.
    const oppSame = (p, q) => { const x = oppKey(p).split(' ').filter(Boolean), y = oppKey(q).split(' ').filter(Boolean); if (!x.length || !y.length) return false; const [sh, lg] = x.length <= y.length ? [x, y] : [y, x]; return sh.every(w => lg.includes(w)); };
    let items = [];
    for (const it of (Array.isArray(hudlItems) ? hudlItems : [])) {
        const ms = Date.parse(it && it.timeUtc);
        if (!it || isNaN(ms) || it.teamId == null) continue;
        out.entries++;
        items.push({ it, ms, day: dayOf(ms), girls: it.genderId === 1, team: String(it.teamId), opp: String(it.opp || '').trim(), sportId: it.sportId, known: String((sportMap && sportMap[it.sportId]) || '').toLowerCase(), cast: it.broadcastStatus !== null && it.broadcastStatus !== undefined });
    }
    // Fold twins: same team, day and opponent within 30 minutes.
    items.sort((a, b) => a.ms - b.ms);
    const kept = [];
    for (const x of items) {
        const twin = kept.find(k => k.team === x.team && k.day === x.day && oppKey(k.opp) === oppKey(x.opp) && Math.abs(k.ms - x.ms) <= PM_HUDL_TWIN_MS);
        if (!twin) { kept.push(x); continue; }
        out.folded++;
        const win = (!twin.cast && x.cast) ? x : twin, lose = win === x ? twin : x;
        if ((win.it.score1 == null || win.it.score2 == null) && lose.it.score1 != null && lose.it.score2 != null) win.it = { ...win.it, score1: lose.it.score1, score2: lose.it.score2, outcome: lose.it.outcome };
        if (win === x) kept[kept.indexOf(twin)] = x;
    }
    items = kept;
    const sameSide = (x, w) => w.day === x.day && w.girls === x.girls;
    const sportOk = (x, w) => x.sport ? (x.byTag ? w.sportLow.includes(x.sport) : w.sport === x.sport) : false;
    // Sport: the table, else learned per team.
    const sVotes = {};
    for (const x of items) {
        if (x.known) { x.sport = x.known; x.byTag = true; continue; }
        if (!named(x.opp)) continue;
        const s = [...new Set(rows.filter(w => sameSide(x, w) && w.opp && oppSame(w.opp, x.opp)).map(w => w.sport))];
        if (s.length === 1) { (sVotes[x.team] = sVotes[x.team] || {})[s[0]] = (sVotes[x.team][s[0]] || 0) + 1; }
    }
    for (const x of items) {
        if (x.sport) continue;
        const v = sVotes[x.team], top = v ? Object.keys(v).sort((a, b) => v[b] - v[a])[0] : '';
        if (top && v[top] >= 2) { x.sport = top; x.byTag = false; out.learnedSports[x.sportId] = top; }
        else out.unknownSportIds[x.sportId] = (out.unknownSportIds[x.sportId] || 0) + 1;
    }
    const cands = x => rows.filter(w => sameSide(x, w) && sportOk(x, w) && w.opp && named(x.opp) && oppSame(w.opp, x.opp));
    const near = (list, ms) => list.slice().sort((a, b) => Math.abs(a.ms - ms) - Math.abs(b.ms - ms));
    // Level: learned per team from entries that sit on a row's time.
    const lVotes = {};
    for (const x of items) {
        if (!x.sport) continue;
        const r = near(cands(x).filter(w => !w.tba), x.ms)[0];
        if (r && Math.abs(r.ms - x.ms) <= PM_HUDL_TOLERANCE_MIN * 60000) { const v = (lVotes[x.team] = lVotes[x.team] || {}); v[r.level] = (v[r.level] || 0) + 1; }
    }
    for (const [team, v] of Object.entries(lVotes)) {
        const total = Object.values(v).reduce((a, b) => a + b, 0);
        const [lvl, n] = Object.entries(v).sort((a, b) => b[1] - a[1])[0];
        if (n >= 2 && n / total > 0.5) out.levels[team] = lvl;   // majority: one Hudl team can carry a few JV games
        out.levelVotes = out.levelVotes || {}; out.levelVotes[team] = v;
    }
    const claim = (w, x) => { if (!w || w.by) return false; w.by = x; out.pairs.set(w.ev, x.it); if (w.level === 'Varsity') out.varsity++; else out.jv++; return true; };
    // Groups: one team, one day, one opponent.
    const groups = new Map();
    for (const x of items) {
        if (!x.sport) { out.unpaired++; continue; }
        const k = x.team + '|' + x.day + '|' + oppKey(x.opp);
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k).push(x);
    }
    const order = [...groups.values()].sort((a, b) => ((out.levels[b[0].team] ? 1 : 0) - (out.levels[a[0].team] ? 1 : 0)) || (a[0].ms - b[0].ms));
    for (const g of order) {
        const lvl = out.levels[g[0].team] || '';
        const c = cands(g[0]);
        if (g.length >= 2 && c.some(w => w.level === 'Varsity') && c.some(w => w.level === 'JV')) {
            // JV and Varsity the same day: match in time order (same listed time: JV first).
            const rs = c.slice().sort((a, b) => (a.ms - b.ms) || (a.level === 'JV' ? -1 : 1));
            const es = g.slice().sort((a, b) => a.ms - b.ms);
            es.forEach((x, i) => { const w = rs[Math.min(i, rs.length - 1)]; if (!(i < rs.length && claim(w, x))) out.unpaired++; });
            continue;
        }
        for (const x of g) {
            let pick = null;
            const free = c.filter(w => !w.by);
            if (free.length) {
                if (lvl) pick = near(free.filter(w => w.level === lvl), x.ms)[0] || near(free, x.ms).find(w => Math.abs(w.ms - x.ms) <= PM_HUDL_NEAR_MS) || null;
                else pick = near(free.filter(w => w.level === 'Varsity'), x.ms).find(w => Math.abs(w.ms - x.ms) <= PM_HUDL_NEAR_MS) || near(free, x.ms).find(w => Math.abs(w.ms - x.ms) <= PM_HUDL_NEAR_MS) || null;
            } else if (!c.length) {
                // Opponent spelled differently, or the row names none: one free row of the level, close in time.
                const want = lvl || 'Varsity';
                const loose = rows.filter(w => sameSide(x, w) && sportOk(x, w) && !w.by && w.level === want && Math.abs(w.ms - x.ms) <= PM_HUDL_NEAR_MS);
                if (loose.length === 1) pick = loose[0];
            }
            if (!claim(pick, x)) out.unpaired++;
        }
    }
    return out;
}

// ---- Gated-rows register (2026-11-24; the follow-on Adam agreed on 2026-11-09) ----
// The skip register above lists rows kept OFF the site. This one lists rows that are
// ON the site but hidden from Locals: every UPCOMING row whose audience is mu-only,
// grouped by the classifier rule that gated it (the row's private _gate field, set at
// the two classifyAudience call sites). Adam's scope: list EVERY classifier-gated row,
// and list club-sport rows too (MU-only by his 2026-10-01 ruling) in their own group.
// Repeating titles collapse to one line (count + next date). mu-only rows that never
// went through the classifier (The HUB, Jesus Dogs, The Backyard, sheet-stamped rows,
// the alumni/twin splits) are by design: counted per source, not listed.
// Written to gated.json (operator-only sidecar; the site never loads it).
const GATE_ITEM_CAP = 200;   // distinct titles listed per rule
const GATE_RULE_ORDER = ['default-closed', 'academic-internal', 'club-org', 'greek-reshall-tag', 'club-keyword', 'category', 'title-meeting-tabling', 'practice', 'credit', 'club-sports'];
const GATE_RULE_LABELS = {
    'default-closed':        'No public signal found (default closed)',
    'academic-internal':     'Department / office / year-end wording',
    'club-org':              'Greek, ministry or residence-hall org named',
    'greek-reshall-tag':     'Greek Life / Residence Hall category',
    'club-keyword':          'Club-business keyword (bible study, info session, ...)',
    'category':              'GetInvolved category: Tabling / Meeting / Group Business',
    'title-meeting-tabling': 'Title says meeting or tabling',
    'practice':              'Title says practice / scrimmage / tryout / open gym',
    'credit':                'Benefit: Credit',
    'club-sports':           'Club sports (MU-only by ruling)'
};
let gatedSummary = { rows: 0, titles: 0, rules: {}, other: 0 };
function buildGatedRegister(rows, nowMs = Date.now()) {
    const today = deriveDayET(nowMs);
    const groups = {};          // rule -> Map(lowercased title -> item)
    const counts = {};          // rule -> { rows, titles }
    const otherBySource = {};
    let other = 0;
    for (const e of rows) {
        if (!e) continue;
        const recorded = e._gate || '';
        if ('_gate' in e) delete e._gate;                 // never ships in events.json
        if (e.audience !== 'mu-only') continue;
        const d = String(e.date || '');
        const day = /(?:Z|[+-]\d\d:\d\d)$/.test(d) ? deriveDayET(Date.parse(d)) : d.slice(0, 10);
        if (!day || day < today) continue;                // upcoming only (today counts)
        const tags = e.tags || [];
        const rule = tags.includes('Club Sports') ? 'club-sports' : recorded;
        if (!rule) {
            other++;
            const src = tags[0] === 'MU' ? 'MU Calendar / sheet' : (tags[0] || 'Untagged');
            otherBySource[src] = (otherBySource[src] || 0) + 1;
            continue;
        }
        const c = (counts[rule] = counts[rule] || { rows: 0, titles: 0 });
        c.rows++;
        const g = (groups[rule] = groups[rule] || new Map());
        const title = String(e.title || '').replace(/\s+/g, ' ').trim();
        const k = title.toLowerCase();
        const link = String(e.sourceLink || '');
        const hit = g.get(k);
        if (hit) {
            hit.count++;
            if (day < hit.next) { hit.next = day; hit.key = title + '|' + d; hit.link = link.slice(0, 300); }
        } else {
            c.titles++;
            g.set(k, {
                title: title.slice(0, 160),
                org: String(e.orgName || '').slice(0, 80),
                source: link.includes('getinvolved.millersville.edu') ? 'GetInvolved' : link.includes('millersville.edu/calendar') ? 'MU Calendar' : (tags[0] || ''),
                next: day, count: 1,
                key: title + '|' + d,                     // app.js getEventKey() -> /?e=<key>
                link: link.slice(0, 300)
            });
        }
    }
    const items = {};
    for (const rule of Object.keys(groups)) {
        items[rule] = [...groups[rule].values()]
            .sort((a, b) => (a.next < b.next ? -1 : a.next > b.next ? 1 : a.title.localeCompare(b.title)))
            .slice(0, GATE_ITEM_CAP);
    }
    const ruleRows = {};
    let totalRows = 0, totalTitles = 0;
    for (const r of Object.keys(counts)) { ruleRows[r] = counts[r].rows; totalRows += counts[r].rows; totalTitles += counts[r].titles; }
    gatedSummary = { rows: totalRows, titles: totalTitles, rules: ruleRows, other };
    return {
        generatedAt: new Date(nowMs).toISOString(),
        scope: 'upcoming mu-only rows (hidden from Locals), grouped by the classifier rule that gated them; repeats collapsed per title; club sports listed by ruling; non-classifier mu-only rows counted under other',
        itemCap: GATE_ITEM_CAP,
        order: GATE_RULE_ORDER,
        labels: GATE_RULE_LABELS,
        counts, items,
        other: { total: other, bySource: otherBySource }
    };
}

// ---- Penn Manor fetch-failure carry-forward (2026-09-17) -------------------------
// Pure and harness-testable. On a PM feed failure the run reuses that feed's rows
// from the previous committed events.json, capped at 24h since the last GOOD
// harvest of that feed (events-snapshot.json sourceLastGood[kind]). kind is
// 'general' | 'athletics'; the split mirrors the sourceHealth isAth predicate.
// Returns { rows, lastGood, reason } -- rows is [] whenever reason is set.
const PM_CARRY_MAX_MS = 24 * 60 * 60 * 1000;

// ---- Manor Township fetch plan (2026-12-15) ---------------------------------------
// Pure and harness-testable. manortownship.net's host refused the build about one run
// in four from 12-09 (403 / 503 / connect ETIMEDOUT - a firewall, not WordPress), while
// the build asked up to 37 times a day for a calendar that changes a few times a month.
// So: FETCH every 6 h; in between, REST on the rows of the last good fetch (not a miss).
// After a failed try, WAIT 2 h before the next one instead of knocking again every run;
// the last good rows stand in for up to 7 days (Adam's rarely-changing-page cap).
//   lastGoodIso = events-snapshot.json sourceLastGood.manor (last fetch that worked)
//   lastTryIso  = events-snapshot.json sourceLastTry.manor  (last fetch attempted)
// Returns { mode: 'rest' | 'wait' | 'fetch', ageMs }.
const MANOR_FETCH_EVERY_MS = 6 * 60 * 60 * 1000;
const MANOR_RETRY_AFTER_FAIL_MS = 2 * 60 * 60 * 1000;
const MANOR_CARRY_MAX_MS = 7 * 24 * 60 * 60 * 1000;
function manorFetchPlan(lastGoodIso, lastTryIso, prevRowCount, nowMs) {
    const goodMs = lastGoodIso ? new Date(lastGoodIso).getTime() : NaN;
    const tryMs = lastTryIso ? new Date(lastTryIso).getTime() : NaN;
    const goodAge = nowMs - goodMs;
    if (goodAge >= 0 && goodAge < MANOR_FETCH_EVERY_MS && prevRowCount >= 10) return { mode: 'rest', ageMs: goodAge };
    const failedSince = !isNaN(tryMs) && (isNaN(goodMs) || tryMs > goodMs);
    const tryAge = nowMs - tryMs;
    if (failedSince && tryAge >= 0 && tryAge < MANOR_RETRY_AFTER_FAIL_MS) return { mode: 'wait', ageMs: tryAge };
    return { mode: 'fetch', ageMs: isNaN(goodAge) ? null : goodAge };
}

function pmCarryForward(prevEvents, lastGoodIso, kind, nowMs, maxMs = PM_CARRY_MAX_MS) {
    const isAth = e => (e.tags || []).includes('Athletics') || (e.tags || []).includes('Athletic Competitions');
    if (!lastGoodIso) return { rows: [], lastGood: null, reason: 'no last-good timestamp for this feed' };
    const ageMs = nowMs - new Date(lastGoodIso).getTime();
    if (!(ageMs >= 0) || ageMs > maxMs) return { rows: [], lastGood: lastGoodIso, reason: `last good ${lastGoodIso} is >${Math.round(maxMs / 3600000)}h old` };
    // kind 'manor' (Manor carry-forward (2026-10-07)): Manor Township rows carry a
    // single 'Manor' tag; the PM kinds split 'PM' rows by the athletics predicate.
    // kind 'eckert' (2026-11-09): gallery rows are keyed by isEckertEvent (orgName +
    // sourceLink); a gallery row that merged INTO a calendar twin is not in the
    // previous events.json, and needs no carry -- the calendar copy survives.
    // maxMs is 7 days for this feed: the page changes a few times a year, and the
    // risk being covered is a fetch failure the week of a reception.
    const rows = kind === 'manor'
        ? (Array.isArray(prevEvents) ? prevEvents : []).filter(e => (e.tags || []).includes('Manor'))
        : kind === 'eckert'
        ? (Array.isArray(prevEvents) ? prevEvents : []).filter(isEckertEvent)
        : (() => { const want = kind === 'athletics' ? isAth : (e => !isAth(e));
                   return (Array.isArray(prevEvents) ? prevEvents : []).filter(e => (e.tags || []).includes('PM') && want(e)); })();
    if (!rows.length) return { rows: [], lastGood: lastGoodIso, reason: 'previous events.json had no rows for this feed' };
    return { rows, lastGood: lastGoodIso, reason: null };
}

// ---- Event-source carry-forward plan (2026-12-08) ---------------------------------
// Pure and harness-testable. Decides whether a source failed this run and whether its
// previous rows may stand in. A source fails when (1) its block recorded an outright
// miss, or a partial miss and no rows at all; (2) it recorded a partial miss and returned
// fewer rows than on its last good run; or (3) with NO miss recorded, it returned fewer
// than half the rows of its last good run (a challenge page, a changed format) -- rule 3
// needs 8+ rows last time and is off for hand-edited sources (opts.soft === false).
// last = { good: ISO of the last good run, n: rows that run } from events-snapshot.json.
// Returns { fail:false } or { fail:true, silent, why, carry, reason }.
function feedCarryPlan(freshN, prevRowCount, last, miss, nowMs, opts = {}) {
    const maxMs = opts.maxMs || PM_CARRY_MAX_MS, minPrev = opts.minPrev || 8, floor = opts.floor || 0.5;
    const lastN = (last && Number(last.n)) || 0;
    // miss: 'hard' (outright miss), 'partial' (the block reported trouble) or '' (no miss recorded).
    const hard = miss === 'hard' || (miss === 'partial' && freshN === 0);
    const partial = !hard && miss === 'partial' && freshN < lastN;
    const silent = !hard && !partial && opts.soft !== false && lastN >= minPrev && freshN < Math.floor(lastN * floor);
    if (!hard && !partial && !silent) return { fail: false };
    const why = hard ? 'fetch failed'
        : partial ? `partial failure, ${freshN} row(s) against ${lastN} on the last good run`
        : `only ${freshN} row(s) against ${lastN} on the last good run`;
    const hours = Math.round(maxMs / 3600000);
    if (!last || !last.good) return { fail: true, silent, why, carry: false, reason: 'no last-good stamp for this source yet' };
    const age = nowMs - new Date(last.good).getTime();
    if (!(age >= 0 && age <= maxMs)) return { fail: true, silent, why, carry: false, reason: `last good ${last.good} is more than ${hours}h old` };
    if (!prevRowCount) return { fail: true, silent, why, carry: false, reason: 'previous events.json has no rows stamped for this source' };
    return { fail: true, silent, why, carry: true };
}

// ---- Penn Manor RESULT carry-forward (2026-12-08) ---------------------------------
// Pure and harness-testable. Results are rebuilt from scratch every run, so a score
// source that fails (District 3 challenge page, wrestling relay unreachable, Hudl
// error) used to blank every result it supplied until the next good run. For each
// Penn Manor athletics row with NO result this run, the same row in the previous
// committed events.json lends its result back -- but only when failedKeyFor() says
// the source that supplied it FAILED this run for that row (a source that answered
// is always believed, so a withdrawn score is not kept), and only within maxMs of
// that source's last GOOD fetch (lastGood[key], absolute -- never sliding).
// failedKeyFor(src, ev) -> '' or a stamp key ('D3:Soccer - Boys', 'PAW:Girls', 'Hudl').
// only: optional list of sources this pass may carry.
const PM_RESULT_FIELDS = ['gameResult', 'gameScore', 'scoreSource', 'placement', 'placementEvent', 'placementLink'];
const PM_PAW_CARRY_DAYS = 7;   // 2026-12-11: PA-Wrestling keys carry this many times the normal 24h cap
function pmResultCarry(events, prevEvents, failedKeyFor, lastGood, nowMs, maxMs = PM_CARRY_MAX_MS, only = null) {
    const out = { carried: 0, bySource: {}, byKey: {}, stale: 0, staleKeys: [] };
    const isPmAth = e => { const t = (e && e.tags) || []; return t.includes('PM') && t.includes('Athletics'); };
    // Titles are compared case- and spacing-blind: the title-capitalization pass runs
    // AFTER this point, so the previous file's titles may differ in case only.
    const keyOf = e => String(e.title || '').toLowerCase().replace(/\s+/g, ' ').trim() + '|' + (e.date || '');
    const prevByKey = new Map();
    for (const p of (Array.isArray(prevEvents) ? prevEvents : [])) {
        if (!isPmAth(p) || (!p.gameResult && !p.placement && !p.placementEvent)) continue;   // 2026-12-11: + a tournament that has only its name so far
        prevByKey.set(keyOf(p), p);
    }
    if (!prevByKey.size) return out;
    for (const ev of (Array.isArray(events) ? events : [])) {
        if (!isPmAth(ev) || ev.gameResult || ev.placement) continue;
        const p = prevByKey.get(keyOf(ev));
        if (!p || p === ev) continue;
        // 2026-12-11: the tournament's name is already set this run and the previous run holds
        // nothing more (no placement, no score) -- nothing to carry, and not a carried result.
        if (ev.placementEvent && !p.gameResult && !p.placement) continue;
        const src = p.gameResult ? (p.scoreSource || '') : 'PAW';
        if (!src || (only && !only.includes(src))) continue;
        const key = failedKeyFor(src, ev);
        if (!key) continue;
        const iso = lastGood ? lastGood[key] : null;
        const age = iso ? nowMs - new Date(iso).getTime() : NaN;
        // 2026-12-11: a PA-Wrestling result is final once posted -- keep it PM_PAW_CARRY_DAYS, not 24h.
        const capMs = /^PAW:/.test(key) ? maxMs * PM_PAW_CARRY_DAYS : maxMs;
        if (!(age >= 0 && age <= capMs)) { out.stale++; if (!out.staleKeys.includes(key)) out.staleKeys.push(key); continue; }
        for (const f of PM_RESULT_FIELDS) { if (p[f] !== undefined && p[f] !== null && p[f] !== '') ev[f] = p[f]; }
        ev.resultCarried = true;
        out.carried++;
        out.bySource[src] = (out.bySource[src] || 0) + 1;
        out.byKey[key] = (out.byKey[key] || 0) + 1;
    }
    return out;
}

// ---- Penn Manor highlight reels from Hudl (2026-12-11) ----------------------
// Pure and harness-testable. reels = highlightReelSummaries nodes; schedItems = the
// schedule entries this run already read (scheduleEntryId / teamId -> genderId).
// A reel is tied to ONE Penn Manor athletics row: same Eastern day, same boys/girls,
// and the opponent its title names ("Penn Manor at Hempfield • Game Recap • ..."). The
// sport is NOT taken from Hudl's sportId on trust (sportMap has 6 as softball; the fall
// 2026 reels show sport 6 is girls soccer): a Hudl team's sport is LEARNED from the reels
// that match exactly one sport, and only breaks ties. Varsity row first; a second Hudl
// team on the same game falls to the JV row. One clip per row (the auto "Game Recap",
// then the longest). Sets highlightLink / highlightThumb / highlightDur (seconds).
// dayOf(ms) -> 'YYYY-MM-DD' Eastern. Edits `events` in place.
const PM_HL_WATCH = 'https://fan.hudl.com/usa/pa/millersville/organization/6727/penn-manor-high-school/watch';
const PM_HL_MAX_PAGES = 3;
function pmHighlightsAttach(events, reels, schedItems, sportMap, dayOf, minMs = 0) {
    const out = { reels: 0, inWindow: 0, attached: 0, extra: 0, unmatched: [], byTeam: {} };
    const META = new Set(['PM', 'Athletics', 'Home Game Mode', 'Varsity', 'JV', 'Boys', 'Girls']);
    const norm = s => String(s || '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ')
        .replace(/\b(high|school|area|junior|senior|jr|sr|hs|the)\b/g, ' ').replace(/\s+/g, ' ').trim();
    const oppHit = (a, b) => !!a && !!b && (a === b || (' ' + b + ' ').includes(' ' + a + ' ') || (' ' + a + ' ').includes(' ' + b + ' '));
    const isHudl = u => /^https:\/\/([a-z0-9-]+\.)*hudl\.com\//i.test(String(u || ''));
    const rows = [];
    for (const ev of (Array.isArray(events) ? events : [])) {
        const t = (ev && ev.tags) || [];
        if (!t.includes('PM') || !t.includes('Athletics')) continue;
        const ms = new Date(ev.date).getTime();
        if (isNaN(ms)) continue;
        const m = /\s(vs\.?|@|at)\s+(.+)$/i.exec(String(ev.title || ''));
        const sportTags = t.filter(x => !META.has(x));
        rows.push({
            ev, ms, day: dayOf(ms), girls: t.includes('Girls'), boys: t.includes('Boys'),
            level: t.includes('Varsity') ? 'V' : t.includes('JV') ? 'J' : '',
            sport: sportTags.slice().sort().join('+'), sportLow: sportTags.map(x => x.toLowerCase()),
            home: m ? /^vs/i.test(m[1]) : null, opp: m ? norm(m[2]) : '', by: ''
        });
    }
    const bySched = new Map(), teamGender = new Map();
    for (const it of (Array.isArray(schedItems) ? schedItems : [])) {
        if (!it) continue;
        if (it.scheduleEntryId) bySched.set(it.scheduleEntryId, it);
        if (it.teamId && !teamGender.has(it.teamId) && it.genderId != null) teamGender.set(it.teamId, it.genderId);
    }
    const parsed = [], perTeam = {};
    for (const n of (Array.isArray(reels) ? reels : [])) {
        if (!n) continue;
        out.reels++;
        const ti = (Array.isArray(n.teamInfo) ? n.teamInfo[0] : n.teamInfo) || {};
        const g = (Array.isArray(ti.games) ? ti.games[0] : null) || {};
        const si = bySched.get(g.scheduleEntryId);
        const ms = Date.parse(n.gameDateUtc || (si && si.timeUtc) || '');
        if (isNaN(ms) || ms < minMs || !n.id || !n.ownerId) continue;
        out.inWindow++;
        const title = String(n.title || '').replace(/\s+/g, ' ').trim();
        const tm = /^Penn Manor\s+(at|vs\.?)\s+(.+?)\s*(?:\u2022.*)?$/i.exec(title);
        const team = String(ti.teamId || n.ownerId);
        perTeam[team] = (perTeam[team] || 0) + 1;
        parsed.push({
            n, ms, day: dayOf(ms), team, title,
            gender: si && si.genderId != null ? si.genderId : teamGender.has(ti.teamId) ? teamGender.get(ti.teamId) : null,
            sportName: String((sportMap && sportMap[ti.sportId]) || '').toLowerCase(),
            home: tm ? /^vs/i.test(tm[1]) : null, opp: tm ? norm(tm[2]) : '',
            dur: Math.round((+n.durationInMs || 0) / 1000)
        });
    }
    const candsOf = r => rows.filter(w => w.day === r.day
        && (r.gender == null || (Number(r.gender) === 1 ? w.girls : !w.girls))
        && (r.opp ? oppHit(r.opp, w.opp) : true));
    const sportsIn = c => [...new Set(c.map(w => w.sport))];
    // Pass 1: learn each Hudl team's sport from reels that can only be one sport.
    const votes = {};
    for (const r of parsed) {
        if (!r.opp) continue;
        const s = sportsIn(candsOf(r));
        if (s.length === 1) { (votes[r.team] = votes[r.team] || {})[s[0]] = (votes[r.team][s[0]] || 0) + 1; }
    }
    const teamSport = team => { const v = votes[team]; return v ? Object.keys(v).sort((a, b) => v[b] - v[a])[0] : ''; };
    // Pass 2: busiest team first (the varsity team claims the Varsity row), recap before
    // hand-cut clip, longer before shorter.
    parsed.sort((a, b) => (perTeam[b.team] - perTeam[a.team]) || ((b.n.isAutoGen ? 1 : 0) - (a.n.isAutoGen ? 1 : 0)) || (b.dur - a.dur));
    const miss = (r, why) => { out.unmatched.push(`${r.day} "${r.title.slice(0, 60)}" (${why})`); };
    for (const r of parsed) {
        let c = candsOf(r);
        if (!c.length) { miss(r, 'no game that day'); continue; }
        if (r.gender == null && c.some(w => w.girls) && c.some(w => !w.girls)) { miss(r, 'boys or girls not known'); continue; }
        if (sportsIn(c).length > 1 || !r.opp) {
            const ts = teamSport(r.team);
            const viaTeam = ts ? c.filter(w => w.sport === ts) : [];
            const viaMap = r.sportName ? c.filter(w => w.sportLow.includes(r.sportName)) : [];
            if (viaTeam.length) c = viaTeam;
            else if (viaMap.length) c = viaMap;
            else if (!r.opp) { miss(r, 'title names no opponent'); continue; }
            if (sportsIn(c).length > 1 && r.home !== null) { const h = c.filter(w => w.home === r.home); if (h.length) c = h; }
            if (sportsIn(c).length > 1) { miss(r, 'two sports fit'); continue; }
        }
        const near = list => list.slice().sort((x, y) => Math.abs(x.ms - r.ms) - Math.abs(y.ms - r.ms));
        const order = near(c.filter(w => w.level === 'V')).concat(near(c.filter(w => w.level === 'J')), near(c.filter(w => !w.level)));
        const first = order[0];
        let target = null;
        if (!first.by) target = first;
        else if (first.by !== r.team) target = order.find(w => !w.by && w.level === 'J') || null;
        if (!target) { out.extra++; continue; }
        target.by = r.team;
        target.ev.highlightLink = `${PM_HL_WATCH}?hr=${encodeURIComponent(r.n.id)}&ot=${encodeURIComponent(r.n.ownerType || 'TEAM')}&oi=${encodeURIComponent(r.n.ownerId)}`;
        if (isHudl(r.n.thumbnail)) target.ev.highlightThumb = String(r.n.thumbnail);
        if (r.dur > 0) target.ev.highlightDur = r.dur;
        out.attached++;
        const label = ((target.girls ? 'Girls ' : target.boys ? 'Boys ' : '') + target.sport.replace(/\+/g, ' ')).trim();
        out.byTeam[label] = (out.byTeam[label] || 0) + 1;
    }
    return out;
}

// ---- Penn Manor games inside a named tournament (2026-12-29) ----------------
// Pure and harness-testable. For a tournament Penn Manor ENTERS, the district posts
// two things: one multi-day row that carries only the event's name (no opponent, no
// site -- it printed "Penn Manor School District"), and a row per game titled
// "<Sport>, <team> @ <opponent>" whose Site: is the HOST's gym (12-29: Girls
// Basketball "@ Lampeter Strasburg High School" played at Solanco High School).
// For each name-only row with a game of the same team + level inside its days:
//   - the game takes the event's name as `round` (the row hint and popup line)
//   - an "@" game whose site names neither the opponent nor Penn Manor is a
//     neutral-site game: "@" -> "vs" + neutralSite (the pm-postseason "N" rule)
//   - the name-only row goes when every one of its days has a game; otherwise it
//     moves to the first day without one as "Time TBA" at the tournament's site
// Any Penn Manor athletics title that repeats its sport up front ("Basketball, Girls
// Varsity Basketball ...") loses the repeat. A second run is a no-op.
// dayOf(ms) -> 'YYYY-MM-DD' Eastern. Edits `events` in place.
const PM_EVENT_SPAN_MAX_DAYS = 7;
function pmNamedEventGames(events, dayOf) {
    const out = { named: 0, neutral: 0, dropped: 0, moved: 0, retitled: 0, notes: [] };
    const META = new Set(['PM', 'Athletics', 'Home Game Mode']);
    const MATCHUP = /\s(?:vs\.?|@|at)\s+(.+)$/i;
    const GENERIC = new Set(['high', 'school', 'senior', 'junior', 'middle', 'area', 'the', 'and', 'for', 'district', 'campus', 'gym', 'gymnasium', 'large', 'small', 'main', 'field', 'stadium', 'center', 'complex', 'athletic', 'county', 'township', 'twp']);
    const words = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(' ').filter(w => w.length >= 3 && !GENERIC.has(w));
    const shares = (a, b) => { const B = new Set(words(b)); return words(a).some(w => B.has(w)); };
    const rows = [];
    for (const ev of (Array.isArray(events) ? events : [])) {
        const t = (ev && ev.tags) || [];
        if (!t.includes('PM') || !t.includes('Athletics')) continue;
        const dup = /^([A-Za-z][A-Za-z&' ]*?),\s+(.+)$/.exec(String(ev.title || ''));
        if (dup && new RegExp('\\b' + dup[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'i').test(dup[2])) { ev.title = dup[2].trim(); out.retitled++; }
        const ms = new Date(ev.date).getTime();
        const level = t.includes('Varsity') ? 'Varsity' : t.includes('JV') ? 'JV' : '';
        const team = t.filter(x => !META.has(x) && x !== 'Varsity' && x !== 'JV').sort().join('+');
        if (isNaN(ms) || !level || !team) continue;
        rows.push({ ev, ms, key: team + '|' + level, m: MATCHUP.exec(String(ev.title || '')) });
    }
    const drop = new Set();
    for (const u of rows) {
        const name = String(u.ev.title || '').trim();
        if (u.m || u.ev.tournament || u.ev.timeTBA || u.ev.allDay || !name) continue;
        const endMs = u.ev.endTime ? new Date(u.ev.endTime).getTime() : NaN;
        const days = [dayOf(u.ms)];
        if (endMs > u.ms) {
            const last = dayOf(endMs - 1);
            for (let d = Date.parse(days[0] + 'T12:00:00Z') + 864e5; days.length < PM_EVENT_SPAN_MAX_DAYS && days[days.length - 1] < last; d += 864e5) days.push(new Date(d).toISOString().slice(0, 10));
        }
        const games = rows.filter(r => r !== u && r.m && r.key === u.key && days.includes(dayOf(r.ms)));
        if (!games.length) continue;
        for (const g of games) {
            if (!g.ev.round) { g.ev.round = name; out.named++; }
            const loc = String(g.ev.location || '').trim();
            if (/\s@\s/.test(g.ev.title) && !g.ev.neutralSite && words(loc).length && !shares(loc, g.m[1]) && !/penn\s+manor|millersville|comet/i.test(loc)) {
                g.ev.title = String(g.ev.title).replace(/\s@\s/, ' vs ');
                g.ev.neutralSite = true;
                out.neutral++;
            }
        }
        const open = days.filter(d => !games.some(g => dayOf(g.ms) === d));
        if (!open.length) { drop.add(u.ev); out.dropped++; }
        else {
            const sites = [...new Set(games.map(g => String(g.ev.location || '').trim()).filter(Boolean))];
            // Noon EST / 1 PM EDT: the same Eastern day either way. JV sits one minute later so the
            // exact-match dedupe (title + instant + location) keeps both the Varsity and the JV row.
            u.ev.date = open[0] + (u.key.endsWith('|JV') ? 'T17:01:00.000Z' : 'T17:00:00.000Z');
            if (!(endMs > new Date(u.ev.date).getTime())) u.ev.endTime = new Date(Date.parse(u.ev.date) + 11 * 3600e3).toISOString();
            u.ev.allDay = true; u.ev.timeTBA = true;
            if (sites.length === 1) u.ev.location = sites[0];
            // 2026-12-29 (Adam): the Varsity and JV rows read alike on Home -- name the team.
            const teamName = String(games[0].ev.title || '').slice(0, games[0].m.index).trim();
            if (teamName && !name.toLowerCase().includes(teamName.toLowerCase())) u.ev.title = teamName + ' · ' + name;
            out.moved++;
        }
        out.notes.push(`${days[0]} ${name} (${u.key.replace(/\|/, ' ')}: ${games.length} game${games.length === 1 ? '' : 's'}${open.length ? ', ' + open[0] + ' still to be posted' : ''})`);
    }
    if (drop.size) for (let i = events.length - 1; i >= 0; i--) if (drop.has(events[i])) events.splice(i, 1);
    return out;
}

// ---- Penn Manor tournament days (2026-12-11) --------------------------------
// Pure and harness-testable. The district enters a tournament it HOSTS as one
// "<team> vs <school>" event per visiting school, per day, with arbitrary times (the
// Holiday Tournament of 2026-12-11/12: 8 varsity rows a day). A team with
// PM_TOURN_MIN_OPP or more "vs" rows on one Eastern day at one site is ONE event:
//   - the row that names no opponent survives when there is one (its time and link are
//     the tournament's own); otherwise the earliest row with a real time
//   - title "<team> Tournament" (kept as-is when it already names an event),
//     tournament: true, participants: [school names as the calendar spells them]
//   - the same sport + gender at the other level (JV) at that site that day folds too
// Away rows are never touched. Runs again safely: a folded row has no "vs".
// dayOf(ms) -> 'YYYY-MM-DD' Eastern. Edits `events` in place.
const PM_TOURN_MIN_OPP = 3;
function pmTournamentCollapse(events, dayOf) {
    const out = { days: 0, folded: 0, notes: [] };
    const META = new Set(['PM', 'Athletics', 'Home Game Mode']);
    const untimed = ev => !!(ev.allDay || ev.timeTBA);
    const groups = new Map();
    for (const ev of (Array.isArray(events) ? events : [])) {
        const t = (ev && ev.tags) || [];
        if (!t.includes('PM') || !t.includes('Athletics') || ev.tournament) continue;
        const ms = new Date(ev.date).getTime();
        const level = t.includes('Varsity') ? 'Varsity' : t.includes('JV') ? 'JV' : '';
        const team = t.filter(x => !META.has(x) && x !== 'Varsity' && x !== 'JV').sort().join('+');
        const title = String(ev.title || '');
        if (isNaN(ms) || !level || !team || /\s(?:@|at)\s/i.test(title)) continue;
        const m = /^(.*?)\s+vs\.?\s+(.+)$/i.exec(title);
        const siteKey = dayOf(ms) + '|' + team + '|' + String(ev.location || '').toLowerCase().trim();
        const gk = siteKey + '|' + level;
        let g = groups.get(gk);
        if (!g) { g = { siteKey, level, vs: [], generic: [] }; groups.set(gk, g); }
        if (m) g.vs.push({ ev, ms, team: m[1].trim(), opp: m[2].trim() }); else g.generic.push({ ev, ms });
    }
    const oppCount = g => new Set(g.vs.map(r => r.opp.toLowerCase())).size;
    const primarySites = new Set([...groups.values()].filter(g => oppCount(g) >= PM_TOURN_MIN_OPP).map(g => g.siteKey));
    const drop = new Set();
    for (const g of groups.values()) {
        if (!g.vs.length || !primarySites.has(g.siteKey)) continue;
        const byTime = (a, b) => a.ms - b.ms;
        const gen = g.generic.slice().sort(byTime);
        const vs = g.vs.slice().sort(byTime);
        const keep = gen.find(r => !untimed(r.ev)) || gen[0] || vs.find(r => !untimed(r.ev)) || vs[0];
        const row = keep.ev;
        if (untimed(row)) {
            const timed = vs.find(r => !untimed(r.ev));
            if (timed) { row.date = timed.ev.date; delete row.allDay; delete row.timeTBA; }
        }
        const startMs = new Date(row.date).getTime();
        let endMs = 0;
        for (const r of gen.concat(vs)) {
            const e = r.ev.endTime ? new Date(r.ev.endTime).getTime() : NaN;
            if (e > startMs && e - startMs <= 18 * 3600e3 && e > endMs) endMs = e;
        }
        if (endMs) row.endTime = new Date(endMs).toISOString();
        const label = gen.includes(keep) ? String(row.title || '').trim() : keep.team;
        row.title = /\b(?:tournament|invitational|invite|classic|duals|championships?|brawl|relays)\b/i.test(label) ? label : label + ' Tournament';
        row.tournament = true;
        const names = [...new Map(g.vs.map(r => [r.opp.toLowerCase(), r.opp])).values()].sort((a, b) => a.localeCompare(b));
        if (names.length >= PM_TOURN_MIN_OPP) row.participants = names;
        if (!(row.tags || []).includes('Home Game Mode')) row.tags = [...(row.tags || []), 'Home Game Mode'];
        for (const r of gen.concat(vs)) {
            if (r.ev === row) continue;
            if (!row.streamLink && r.ev.streamLink) row.streamLink = r.ev.streamLink;
            drop.add(r.ev);
        }
        out.days++;
        out.notes.push(`${g.siteKey.slice(0, 10)} ${row.title} (${names.length} school${names.length === 1 ? '' : 's'})`);
    }
    if (drop.size) {
        for (let i = events.length - 1; i >= 0; i--) if (drop.has(events[i])) events.splice(i, 1);
        out.folded = drop.size;
    }
    return out;
}

// ---- Eckert Art Gallery season-page parser (2026-11-09) ----------------------
// Pure and harness-testable. millersville.edu/eckertartgallery/current-season/ is a
// hand-edited page: one block per exhibition -- a heading, "Exhibition Dates: <Month D>
// - <Month D, YYYY>", zero or more reception lines, "Exhibition Description: ...".
// Reception phrasings seen across seasons (all handled; keep this list honest):
//   "Opening Reception: Wednesday, September 9 from 5 – 6:30 p.m."   (no year, en dash)
//   "Reception: Thursday November 12 from 5:30 - 7 p.m., Gallery Talk at 6 p.m."
//   "Reception: Thursday September 11, 2025 from 5:30 - 7 p.m. Gallery Talk at 6 p.m."
//   "Opening Reception - Thursday, February 29, 5–7 PM"                (2024 press copy)
// A missing year is taken from the exhibition's date range (the year that puts the
// reception inside the range; the range's end year otherwise). The gallery talk is
// read from the reception line or the line after it. Output is wall-clock ET
// ('YYYY-MM-DD' + 'HH:MM'); the caller builds instants via parseEventInstant.
const ECKERT_URL = 'https://www.millersville.edu/eckertartgallery/current-season/';
const ECKERT_MONTHS = { january: 0, february: 1, march: 2, april: 3, may: 4, june: 5, july: 6,
    august: 7, september: 8, october: 9, november: 10, december: 11 };
function eckertTo24(clock, ampm) {
    // "5:30" + "p.m." -> [17, 30]; ampm null -> hour as written (caller resolves)
    const m = /^(\d{1,2})(?::(\d{2}))?$/.exec(clock || '');
    if (!m) return null;
    let h = +m[1]; const min = +(m[2] || 0);
    const ap = (ampm || '').toLowerCase().replace(/\./g, '');
    if (ap === 'pm' && h < 12) h += 12;
    if (ap === 'am' && h === 12) h = 0;
    return [h, min];
}
function eckertHHMM(hm) { return String(hm[0]).padStart(2, '0') + ':' + String(hm[1]).padStart(2, '0'); }
function eckertTitleCase(t) {
    // Headings are sometimes typeset ALL CAPS ("UNFOLDING"); the calendar twin and
    // the catalog use title case. Mixed-case headings pass through untouched.
    if (!/[a-z]/.test(t) && /[A-Z]/.test(t)) {
        return t.toLowerCase().replace(/(^|[\s:(\-])([a-z])/g, (m, pre, c) => pre + c.toUpperCase());
    }
    return t;
}
function parseEckertSeason(html, refDate = new Date()) {
    const text = String(html || '')
        .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<\/(?:p|div|h[1-6]|li|tr|section|article|header|figcaption)\s*>|<br\s*\/?>/gi, '\n')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;|&#160;/g, ' ').replace(/&amp;/g, '&')
        .replace(/&#8211;|&ndash;/g, '\u2013').replace(/&#8212;|&mdash;/g, '\u2014')
        .replace(/&#821[67];|&lsquo;|&rsquo;/g, "'").replace(/&#822[01];|&ldquo;|&rdquo;/g, '"')
        .replace(/&#(\d+);/g, (m, n) => String.fromCharCode(+n));
    const lines = text.split('\n').map(l => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
    const dateIdx = lines.map((l, i) => /^Exhibition Dates:/i.test(l) ? i : -1).filter(i => i >= 0);
    const exhibitions = [], receptions = [];
    const RANGE_RE = /([A-Za-z]+)\s+(\d{1,2}),?\s*(\d{4})?\s*(?:[\u2013\u2014-]|to|through)\s*([A-Za-z]+)\s+(\d{1,2}),?\s*(\d{4})?/;
    const RECEP_RE = /^(Opening Reception|Closing Reception|Reception)\s*[:\u2013\u2014-]?\s*(?:(?:Mon|Tues?|Wednes|Thurs?|Fri|Satur|Sun)day,?\s*)?([A-Za-z]+)\s+(\d{1,2}),?\s*(\d{4})?,?\s*(?:from\s+)?(\d{1,2}(?::\d{2})?)\s*(a\.?m\.?|p\.?m\.?)?\s*(?:[\u2013\u2014-]|to)\s*(\d{1,2}(?::\d{2})?)\s*(a\.?m\.?|p\.?m\.?)/i;
    const TALK_RE = /Gallery Talk(?:\s+with\s+([^,.]+?))?\s+at\s+(\d{1,2}(?::\d{2})?)\s*(a\.?m\.?|p\.?m\.?)/i;
    for (let k = 0; k < dateIdx.length; k++) {
        const i = dateIdx[k];
        const next = k + 1 < dateIdx.length ? dateIdx[k + 1] : lines.length;
        // Heading: nearest preceding short line that isn't an image/logo/artists caption.
        let show = '';
        for (let j = i - 1; j >= Math.max(0, i - 4); j--) {
            const l = lines[j];
            if (/^(image|logo|artists?|exhibition description):/i.test(l)) continue;
            if (l.length <= 80) { show = eckertTitleCase(l); break; }
        }
        const datesText = lines[i].replace(/^Exhibition Dates:\s*/i, '').trim();
        const r = RANGE_RE.exec(datesText);
        let rangeStart = null, rangeEnd = null;
        if (r && ECKERT_MONTHS[r[1].toLowerCase()] != null && ECKERT_MONTHS[r[4].toLowerCase()] != null) {
            const m1 = ECKERT_MONTHS[r[1].toLowerCase()], m2 = ECKERT_MONTHS[r[4].toLowerCase()];
            const yEnd = r[6] ? +r[6] : (r[3] ? +r[3] : null);
            let yStart = r[3] ? +r[3] : (yEnd != null ? (m1 > m2 ? yEnd - 1 : yEnd) : null);
            if (yStart != null && yEnd != null) {
                rangeStart = new Date(Date.UTC(yStart, m1, +r[2]));
                rangeEnd = new Date(Date.UTC(yEnd, m2, +r[5], 23, 59));
            }
        }
        // Blurb: first sentence of the description, for the description field.
        let blurb = '';
        for (let j = i + 1; j < next; j++) {
            const dm = /^Exhibition Description:\s*(.+)$/i.exec(lines[j]);
            if (dm) {
                const sent = /^(.+?[.!?])(\s|$)/.exec(dm[1]);
                blurb = (sent ? sent[1] : dm[1]).slice(0, 220).trim();
                break;
            }
        }
        exhibitions.push({ show, datesText, rangeStart, rangeEnd, blurb });
        for (let j = i + 1; j < next; j++) {
            const m = RECEP_RE.exec(lines[j]);
            if (!m) continue;
            const kind = m[1].replace(/\s+/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
            const mon = ECKERT_MONTHS[m[2].toLowerCase()];
            if (mon == null) continue;
            const day = +m[3];
            // Year: stated > inside the exhibition range > range end year > nearest to refDate.
            let year = m[4] ? +m[4] : null;
            if (year == null && rangeStart && rangeEnd) {
                const cands = [...new Set([rangeStart.getUTCFullYear(), rangeEnd.getUTCFullYear()])];
                year = cands.find(y => { const d = Date.UTC(y, mon, day); return d >= rangeStart.getTime() && d <= rangeEnd.getTime(); });
                if (year == null) year = rangeEnd.getUTCFullYear();
            }
            if (year == null) {
                const ry = refDate.getUTCFullYear();
                const pick = [ry - 1, ry, ry + 1].map(y => ({ y, d: Math.abs(Date.UTC(y, mon, day) - refDate.getTime()) })).sort((a, b) => a.d - b.d)[0];
                year = pick.y;
            }
            let endHM = eckertTo24(m[7], m[8]);
            let startHM = eckertTo24(m[5], m[6] || m[8]);   // start inherits the end's meridiem
            if (!startHM || !endHM) continue;
            // "11 - 1 PM" style: inherited meridiem put the start after the end -- flip it.
            if (startHM[0] * 60 + startHM[1] >= endHM[0] * 60 + endHM[1] && !m[6]) startHM = [startHM[0] >= 12 ? startHM[0] - 12 : startHM[0] + 12, startHM[1]];
            const talkSrc = lines[j] + ' ' + (lines[j + 1] || '');
            const t = TALK_RE.exec(talkSrc);
            const talkHM = t ? eckertTo24(t[2], t[3]) : null;
            receptions.push({
                show, kind, datesText, blurb,
                date: `${year}-${String(mon + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
                start: eckertHHMM(startHM), end: eckertHHMM(endHM),
                talkTime: talkHM ? eckertHHMM(talkHM) : null,
                talkWith: t && t[1] ? t[1].trim() : null,
                raw: lines[j]
            });
        }
    }
    return { exhibitions, receptions };
}
// ---- /eckert parser -----------------------------------------------------------

// ===== SOURCE-MISS REGISTER (2026-11-24) =====
// "Did a past scrape miss a source, and how often?" Each source's existing error
// handler calls recordMiss(); flushSourceMisses() runs once at the very end of the
// run (after NEWS, so the feeds count too) and folds this run into TODAY's entry
// in status-history.json:  runs (scrapes recorded that ET day) and
// misses { key: { label, count, partial, lastTs, lastError, lastCarried? } }.
// count = runs where the source failed outright; partial = runs where only part
// failed (one Manor page, one weather sub-feed) -- a run counts once per source,
// outright beating partial. status.html renders the last 7 days as the "Source
// Misses" card. Informational ONLY: sourceHealth stays the alarm. Not seen: a run
// that dies before this point, and deploy / smoke-test failures (Actions history).
const sourceMisses = [];
function recordMiss(key, label, err, opts = {}) {
    try {
        const msg = String((err && err.message) || err || 'unknown error').replace(/\s+/g, ' ').trim().slice(0, 160);
        sourceMisses.push({ key, label, error: msg, partial: !!opts.partial });
    } catch (_) { /* bookkeeping never breaks the scrape */ }
}
function flushSourceMisses(carried = {}) {
    try {
        const historyPath = path.join(__dirname, '../status-history.json');
        const history = JSON.parse(fs.readFileSync(historyPath, 'utf-8'));
        const todayET = deriveDayET(Date.now());
        const day = history && Array.isArray(history.days) ? history.days.find(d => d.date === todayET) : null;
        if (!day) { console.log('🩹 Source misses: no status-history entry for today -- tally skipped this run'); return; }
        // One miss per source per run; an outright failure beats a partial one.
        const perRun = {};
        for (const m of sourceMisses) {
            const cur = perRun[m.key];
            if (!cur || (cur.partial && !m.partial)) perRun[m.key] = m;
        }
        const nowIso = new Date().toISOString();
        day.runs = (day.runs || 0) + 1;
        const misses = day.misses || {};
        for (const m of Object.values(perRun)) {
            const t = misses[m.key] || { label: m.label, count: 0, partial: 0 };
            t.label = m.label;
            if (m.partial) t.partial = (t.partial || 0) + 1; else t.count = (t.count || 0) + 1;
            t.lastTs = nowIso;
            t.lastError = m.error;
            if (carried[m.key]) t.lastCarried = carried[m.key]; else delete t.lastCarried;
            misses[m.key] = t;
        }
        if (Object.keys(misses).length) day.misses = misses;
        fs.writeFileSync(historyPath, JSON.stringify(history, null, 2));
        const list = Object.values(perRun).map(m => `${m.label}${m.partial ? ' (partial)' : ''}: ${m.error}${carried[m.key] ? ` [carried ${carried[m.key]}]` : ''}`);
        const todayTotal = Object.values(misses).reduce((n, t) => n + (t.count || 0) + (t.partial || 0), 0);
        console.log(`🩹 Source misses: ${list.length} this run${list.length ? ' — ' + list.join(' | ') : ''} · today ${todayTotal} across ${day.runs} run(s)`);
    } catch (e) { console.log(`  ⚠️ Source-miss tally error: ${e.message}`); }
}

async function runScraper() {
    const PAST_DAYS = 90;
    const FUTURE_DAYS = 365;
    console.log(`🚀 Starting Millersville Scraper (${PAST_DAYS}d back + ${FUTURE_DAYS}d forward)...`);

    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()); // midnight today
    const pastDate = new Date(today);
    pastDate.setDate(today.getDate() - PAST_DAYS);
    const futureDate = new Date(today);
    futureDate.setDate(today.getDate() + FUTURE_DAYS);
    const startDay = pastDate.toISOString().split('T')[0];
    const endDay = futureDate.toISOString().split('T')[0];

    // ===== WEATHER (MU Station + Open-Meteo combined) =====
    try {
        // Source 1: MU Weather Information Center — hyper-local station data
        let muTemp = null, muHumidity = null, muWindDir = null, muWindSpeed = null, muUpdate = null;
        try {
            const muRes = await fetch('https://snowball.millersville.edu/~cws/current.xml', { headers: baseHeaders });
            if (muRes.ok) {
                const muXml = await muRes.text();
                // Sentinel guard (2026-07-17): the station XML serializes sensor
                // gaps as literal TEXT ("null", also seen "Missing" on the CWS
                // climo pages) — a truthy string that sails past every JS
                // null-check and shipped `wind: "2 mph null"` onto the
                // current-conditions card. Map those to a real null so the
                // existing guards work; a gapped temp now correctly falls
                // through to the Open-Meteo fallback instead of "null°F".
                const gx = (tag) => { const m = muXml.match(new RegExp(`<${tag}>([^<]+)</${tag}>`, 'i')); const v = m ? m[1].trim() : null; return v && !/^(null|missing|n\/?a|--?)$/i.test(v) ? v : null; };
                muTemp = gx('temp');
                muHumidity = gx('humidity');
                muWindDir = gx('wind_direction');
                muWindSpeed = gx('wind_speed');
                muUpdate = gx('update');
                console.log(`  ✅ MU Station: ${muTemp}°F, Wind ${muWindSpeed ? `${muWindSpeed} mph ${muWindDir || ''}`.trim() : 'Calm'}, Humidity ${muHumidity}%`);
            }
        } catch (e) { console.log(`  ⚠️ MU Station unavailable: ${e.message}`); recordMiss('weather', 'Weather', 'MU station: ' + e.message, { partial: true }); }

        // Source 2: Open-Meteo — condition text, icon, feels-like (free, no API key)
        let condition = 'Unknown', icon = '🌡️', feelsLike = null;
        let omOk = false, conditionAt = null;   // 2026-11-24: condition carry-forward (below)
        try {
            const omUrl = 'https://api.open-meteo.com/v1/forecast?latitude=39.9982&longitude=-76.3541&current=weather_code,apparent_temperature,temperature_2m,wind_speed_10m,relative_humidity_2m&temperature_unit=fahrenheit&wind_speed_unit=mph&timezone=America%2FNew_York';
            const omRes = await fetch(omUrl);
            if (omRes.ok) {
                const omData = await omRes.json();
                const c = omData.current;
                const wmoMap = {
                    0:{cond:'Clear sky',icon:'☀️'},1:{cond:'Mainly clear',icon:'🌤️'},2:{cond:'Partly cloudy',icon:'⛅'},3:{cond:'Overcast',icon:'☁️'},
                    45:{cond:'Fog',icon:'🌫️'},48:{cond:'Rime fog',icon:'🌫️'},
                    51:{cond:'Light drizzle',icon:'🌦️'},53:{cond:'Drizzle',icon:'🌦️'},55:{cond:'Dense drizzle',icon:'🌧️'},
                    61:{cond:'Slight rain',icon:'🌦️'},63:{cond:'Rain',icon:'🌧️'},65:{cond:'Heavy rain',icon:'🌧️'},
                    66:{cond:'Freezing rain',icon:'🌧️'},67:{cond:'Heavy freezing rain',icon:'🌧️'},
                    71:{cond:'Light snow',icon:'🌨️'},73:{cond:'Snow',icon:'❄️'},75:{cond:'Heavy snow',icon:'❄️'},77:{cond:'Snow grains',icon:'❄️'},
                    80:{cond:'Light showers',icon:'🌦️'},81:{cond:'Rain showers',icon:'🌧️'},82:{cond:'Heavy showers',icon:'⛈️'},
                    85:{cond:'Snow showers',icon:'🌨️'},86:{cond:'Heavy snow showers',icon:'❄️'},
                    95:{cond:'Thunderstorm',icon:'⛈️'},96:{cond:'Thunderstorm w/ hail',icon:'⛈️'},99:{cond:'Severe thunderstorm',icon:'⛈️'}
                };
                const wmo = wmoMap[c.weather_code] || {cond:'Unknown',icon:'🌡️'};
                condition = wmo.cond;
                icon = wmo.icon;
                feelsLike = Math.round(c.apparent_temperature);
                omOk = true; conditionAt = new Date().toISOString();
                // Use Open-Meteo as fallback if MU station is down
                if (muTemp === null) {
                    muTemp = Math.round(c.temperature_2m);
                    muHumidity = Math.round(c.relative_humidity_2m);
                    const dirs = ['N','NNE','NE','ENE','E','ESE','SE','SSE','S','SSW','SW','WSW','W','WNW','NW','NNW'];
                    muWindDir = dirs[Math.round(c.wind_direction_10m / 22.5) % 16];
                    muWindSpeed = Math.round(c.wind_speed_10m);
                    console.log(`  ⚠️ Using Open-Meteo as fallback for readings`);
                }
                console.log(`  ✅ Open-Meteo: ${condition} ${icon}, Feels like ${feelsLike}°F`);
            }
        } catch (e) { console.log(`  ⚠️ Open-Meteo unavailable: ${e.message}`); recordMiss('weather', 'Weather', 'Open-Meteo: ' + e.message, { partial: true }); }

        // Condition carry-forward (2026-11-24). Open-Meteo is the ONLY source of the
        // condition text + icon; when it fails (throw or non-200) the file used to ship
        // condition "Unknown" (16:21Z 11-24). Reuse the last good condition from the
        // committed weather.json while it is at most WEATHER_CONDITION_CARRY_MIN old
        // (conditionAt = when Open-Meteo last answered). Older than that, or no stamp
        // yet: unchanged behavior. The source-miss record above is not affected.
        const WEATHER_CONDITION_CARRY_MIN = 180;
        if (!omOk) {
            try {
                const prevW = JSON.parse(fs.readFileSync(path.join(__dirname, '../weather.json'), 'utf8'));
                const ageMin = prevW && prevW.conditionAt ? Math.round((Date.now() - Date.parse(prevW.conditionAt)) / 60000) : NaN;
                if (prevW && prevW.condition && prevW.condition !== 'Unknown' && ageMin >= 0 && ageMin <= WEATHER_CONDITION_CARRY_MIN) {
                    condition = prevW.condition;
                    icon = prevW.icon || icon;
                    conditionAt = prevW.conditionAt;
                    console.log(`  ♻️ Open-Meteo down — carrying condition "${condition}" forward (${ageMin} min old, limit ${WEATHER_CONDITION_CARRY_MIN})`);
                } else {
                    console.log(`  ⚠️ Open-Meteo down — no recent condition to carry (${Number.isNaN(ageMin) ? 'no conditionAt stamp' : ageMin + ' min old'}); condition stays "Unknown"`);
                }
            } catch (_) { /* no previous weather.json — nothing to carry */ }
        }

        fs.writeFileSync(path.join(__dirname, '../weather.json'), JSON.stringify({
            temp: muTemp ? parseInt(muTemp) : '--',
            feelsLike: feelsLike || (muTemp ? parseInt(muTemp) : '--'),
            condition,
            icon,
            conditionAt,
            wind: muWindSpeed ? `${muWindSpeed} mph ${muWindDir || ''}`.trim() : 'Calm',
            humidity: muHumidity ? muHumidity + '%' : '--',
            stationUpdate: muUpdate || '',
            lastUpdated: new Date().toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' }),
            source: muTemp ? 'MU Weather Station + Open-Meteo' : 'Open-Meteo'
        }, null, 2));
        console.log(`✅ Weather saved: ${muTemp || '--'}°F, ${condition}`);
    } catch (e) { console.error("❌ Weather error:", e.message); recordMiss('weather', 'Weather', e); }
    // ---- Side-file and link carry-forward stamps (2026-12-08, phase 3) ----
    // sideLastGood in events-snapshot.json: ISO of the last GOOD fetch per key ('wx:forecast',
    // 'link:pmHudl', 'news:newsBorough', 'clubs'...). The main snapshot writer saves it; blocks
    // that run after that writer (clubs directory, news) are covered by sideSave() at the end.
    const sideState = { last: {}, carried: {} };
    try {
        const snap = JSON.parse(fs.readFileSync(path.join(__dirname, '../events-snapshot.json'), 'utf8'));
        if (snap && snap.sideLastGood && typeof snap.sideLastGood === 'object') sideState.last = { ...snap.sideLastGood };
    } catch (_) { /* no snapshot yet */ }
    const sideFresh = (key, maxMs = PM_CARRY_MAX_MS) => { const iso = sideState.last[key]; const age = iso ? Date.now() - new Date(iso).getTime() : NaN; return age >= 0 && age <= maxMs; };
    const sideGood = (key) => { sideState.last[key] = new Date().toISOString(); };
    const sideSave = () => {
        try {
            const p = path.join(__dirname, '../events-snapshot.json');
            const snap = JSON.parse(fs.readFileSync(p, 'utf8'));
            snap.sideLastGood = { ...sideState.last };
            fs.writeFileSync(p, JSON.stringify(snap));
        } catch (e) { console.log(`  ⚠️ carry-forward stamps not saved: ${e.message}`); }
    };

    // ===== MU WEATHER CENTER (forecast, 7-day, observations, discussion, images, videos) =====
    // Scrapes the Millersville University Weather Information Center — plain
    // server-rendered HTML with stable table IDs — and writes weather-mu.json
    // for the weather page to render. Radar/surface-analysis are stable public
    // image URLs (embedded directly, no scrape). Discussion is EXCERPTED with a
    // link back (it's the meteorologist's authored prose — we don't republish it
    // wholesale). All failures are non-fatal so weather-mu.json degrades section
    // by section rather than blocking the cron.
    try {
        const WX_BASE = 'https://www.millersville.edu/weathercenter';
        const wxClean = (s) => (s || '')
            .replace(/<[^>]+>/g, ' ')
            .replace(/&#160;|&nbsp;/g, ' ')
            .replace(/&#176;|&deg;/g, '\u00B0')
            .replace(/&rsquo;|&#8217;/g, "'").replace(/&ldquo;|&rdquo;/g, '"')
            .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
            .replace(/\s+/g, ' ').trim();
        const wxRows = (html, id) => {
            const tbl = html.match(new RegExp(`<table[^>]*id="${id}"[^>]*>([\\s\\S]*?)</table>`, 'i'));
            if (!tbl) return [];
            const bm = tbl[1].match(/<tbody[^>]*>([\s\S]*?)<\/tbody>/i);
            const body = bm ? bm[1] : tbl[1];
            const rows = []; let tr; const trRe = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
            while ((tr = trRe.exec(body)) !== null) {
                const cells = []; let td; const tdRe = /<td[^>]*>([\s\S]*?)<\/td>/gi;
                while ((td = tdRe.exec(tr[1])) !== null) cells.push(wxClean(td[1]));
                if (cells.length) rows.push(cells);
            }
            return rows;
        };
        const wxIssued = (html) => { const m = html.match(/Issued:\s*([^<]+?)\s*(?:<|$)/i); return m ? wxClean(m[1]) : ''; };

        const muWx = {
            forecast: { synopsis: '', issued: '', periods: [] },
            sevenDay: { issued: '', days: [] },
            observations: [],
            dailySummary: null,
            discussion: { headline: '', dateLine: '', excerpt: '', url: `${WX_BASE}/forecasts/weather-discussion.php` },
            images: {
                radar: 'https://sirocco.accuweather.com/nx_mosaic_640x480c/RE/inmaREPA_.gif',
                surfaceAnalysis: 'https://www.wpc.ncep.noaa.gov/sfc/radsfcus_exp_new.gif'
            },
            videos: [],
            sourceUrl: `${WX_BASE}/`,
            updated: new Date().toISOString()
        };

        // --- Forecast (synopsis + 2-col table) from the main center page ---
        try {
            const r = await fetch(`${WX_BASE}/`, { headers: baseHeaders });
            if (r.ok) {
                const html = await r.text();
                muWx.forecast.periods = wxRows(html, 'forecast-table')
                    .map(c => ({ period: c[0], text: c[1] })).filter(x => x.period && x.text);
                muWx.forecast.issued = wxIssued(html);
                const before = html.split(/id="forecast-table"/i)[0];
                const ps = [...before.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/gi)];
                if (ps.length) muWx.forecast.synopsis = wxClean(ps[ps.length - 1][1]);
                console.log(`  ✅ MU forecast: ${muWx.forecast.periods.length} periods`);
            }
        } catch (e) { console.log(`  ⚠️ MU forecast unavailable: ${e.message}`); recordMiss('muWeatherCenter', 'MU Weather Center', 'forecast: ' + e.message, { partial: true }); }

        // --- 7-day outlook ---
        try {
            const r = await fetch(`${WX_BASE}/forecasts/7-day-forecast.php`, { headers: baseHeaders });
            if (r.ok) {
                const html = await r.text();
                const cols = ['period', 'sky', 'weather', 'pop', 'temp', 'conf'];
                muWx.sevenDay.days = wxRows(html, 'sevenday-table').filter(c => c.length >= 6)
                    .map(c => Object.fromEntries(cols.map((k, i) => [k, c[i]])));
                muWx.sevenDay.issued = wxIssued(html);
                console.log(`  ✅ MU 7-day: ${muWx.sevenDay.days.length} rows`);
            }
        } catch (e) { console.log(`  ⚠️ MU 7-day unavailable: ${e.message}`); recordMiss('muWeatherCenter', 'MU Weather Center', '7-day: ' + e.message, { partial: true }); }

        // --- Observations (past 6 hours) ---
        try {
            const r = await fetch(`${WX_BASE}/observations.php`, { headers: baseHeaders });
            if (r.ok) {
                const html = await r.text();
                const cols = ['time', 'temp', 'dewpoint', 'rh', 'windDir', 'windSpeed', 'precip', 'visibility', 'condition'];
                muWx.observations = wxRows(html, 'obs-table').filter(c => c.length >= 9)
                    .map(c => Object.fromEntries(cols.map((k, i) => [k, c[i]])));
                console.log(`  ✅ MU observations: ${muWx.observations.length} rows`);
            }
        } catch (e) { console.log(`  ⚠️ MU observations unavailable: ${e.message}`); recordMiss('muWeatherCenter', 'MU Weather Center', 'observations: ' + e.message, { partial: true }); }

        // --- Daily climate summary (CWS month-to-date ledger) ---
        // Different HOST than the rest of this block: the Campus Weather
        // Service's climate pages live on www.atmos.millersville.edu (the WIC
        // pages above are www.millersville.edu). First-deploy watch item: if
        // the runner can't reach that subdomain this logs ⚠️ and the section
        // is simply absent — nothing else in the block is affected.
        try {
            const r = await fetch('https://www.atmos.millersville.edu/~cws/climo/dailysum.html', { headers: baseHeaders });
            if (r.ok) {
                const dsum = parseCwsDailySummary(await r.text());
                if (dsum) {
                    muWx.dailySummary = dsum;
                    console.log(`  ✅ MU daily summary: ${dsum.days.length} day(s) — ${dsum.monthLabel || 'month ?'}`);
                } else {
                    console.log('  ⚠️ MU daily summary: page fetched but no day rows parsed — section omitted');
                }
            }
        } catch (e) { console.log(`  ⚠️ MU daily summary unavailable: ${e.message}`); recordMiss('muWeatherCenter', 'MU Weather Center', 'daily summary: ' + e.message, { partial: true }); }

        // --- Weather discussion (EXCERPT + link, tweets/scripts stripped) ---
        try {
            const r = await fetch(`${WX_BASE}/forecasts/weather-discussion.php`, { headers: baseHeaders });
            if (r.ok) {
                const html = await r.text();
                let block = (html.match(/<div class="user-markup">([\s\S]*?)<\/div>\s*(?:<\/div>|$)/i) || [null, html])[1]
                    .replace(/<blockquote[\s\S]*?<\/blockquote>/gi, '')
                    .replace(/<script[\s\S]*?<\/script>/gi, '');
                const h3 = block.match(/<h3[^>]*>([\s\S]*?)<\/h3>/i);
                muWx.discussion.headline = h3 ? wxClean(h3[1]).replace(/^\*\s*a?\s*/i, '').replace(/\s*\*$/, '').trim() : '';
                const paras = [...block.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/gi)].map(m => wxClean(m[1])).filter(Boolean);
                let start = 0;
                if (paras.length && paras[0].length < 60 && /(a\.m\.|p\.m\.|\d{4})/i.test(paras[0])) {
                    muWx.discussion.dateLine = paras[0].replace(/:\s*$/, ''); start = 1;
                }
                const MAX = 480; let ex = '';
                for (let i = start; i < paras.length; i++) {
                    if (ex && ex.length + paras[i].length > MAX) break;
                    ex += (ex ? ' ' : '') + paras[i];
                    if (ex.length >= MAX) break;
                }
                if (ex.length > MAX) {
                    const cut = ex.slice(0, MAX);
                    const stop = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
                    ex = (stop > MAX * 0.5 ? cut.slice(0, stop + 1) : cut.trim()) + ' \u2026';
                } else if (start < paras.length) { ex += ' \u2026'; }
                muWx.discussion.excerpt = ex;
                console.log(`  ✅ MU discussion: "${muWx.discussion.headline.slice(0, 40)}..."`);
            }
        } catch (e) { console.log(`  ⚠️ MU discussion unavailable: ${e.message}`); recordMiss('muWeatherCenter', 'MU Weather Center', 'discussion: ' + e.message, { partial: true }); }

        // --- Latest videos via the channel's RSS feed (resolve channelId from the handle) ---
        try {
            const ch = await fetch('https://www.youtube.com/@MUweather', { headers: baseHeaders });
            if (ch.ok) {
                const chHtml = await ch.text();
                const idM = chHtml.match(/"(?:channelId|externalId)":"(UC[\w-]+)"/)
                    || chHtml.match(/\/channel\/(UC[\w-]+)/);
                if (idM) {
                    const rss = await fetch(`https://www.youtube.com/feeds/videos.xml?channel_id=${idM[1]}`, { headers: baseHeaders });
                    if (rss.ok) {
                        const xml = await rss.text();
                        const entries = [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].slice(0, 4);
                        muWx.videos = entries.map(e => {
                            const g = (re) => { const m = e[1].match(re); return m ? m[1] : ''; };
                            const vid = g(/<yt:videoId>([^<]+)<\/yt:videoId>/);
                            return {
                                title: wxClean(g(/<title>([^<]+)<\/title>/)),
                                videoId: vid,
                                url: vid ? `https://www.youtube.com/watch?v=${vid}` : '',
                                published: g(/<published>([^<]+)<\/published>/),
                                thumbnail: g(/<media:thumbnail[^>]*url="([^"]+)"/)
                            };
                        }).filter(v => v.videoId);
                        console.log(`  ✅ MU videos: ${muWx.videos.length}`);
                    }
                }
            }
        } catch (e) { console.log(`  ⚠️ MU videos unavailable: ${e.message}`); recordMiss('muWeatherCenter', 'MU Weather Center', 'videos: ' + e.message, { partial: true }); }

        // Section carry-forward (2026-12-08, phase 3): when part of the Weather Center failed this
        // run, an empty section takes the previous file's copy -- 24h for the forecast, 7-day,
        // daily summary and discussion (each shows its own issue time), 3h for observations, 7 days
        // for videos. Only when a Weather Center miss was recorded: an empty section on a clean run
        // (no videos posted, a new month's summary) is real and is left empty.
        try {
            let prevWx = null;
            try { prevWx = JSON.parse(fs.readFileSync(path.join(__dirname, '../weather-mu.json'), 'utf8')); } catch (_) { prevWx = null; }
            const WX_SECTIONS = [
                ['forecast', w => !!(w.forecast && w.forecast.periods && w.forecast.periods.length), PM_CARRY_MAX_MS],
                ['sevenDay', w => !!(w.sevenDay && w.sevenDay.days && w.sevenDay.days.length), PM_CARRY_MAX_MS],
                ['observations', w => !!(w.observations && w.observations.length), 3 * 3600000],
                ['dailySummary', w => !!(w.dailySummary && w.dailySummary.days && w.dailySummary.days.length), PM_CARRY_MAX_MS],
                ['discussion', w => !!(w.discussion && w.discussion.excerpt), PM_CARRY_MAX_MS],
                ['videos', w => !!(w.videos && w.videos.length), 7 * PM_CARRY_MAX_MS]
            ];
            const wxMissed = sourceMisses.some(m => m.key === 'muWeatherCenter');
            const wxCarried = [];
            for (const [sec, has, maxMs] of WX_SECTIONS) {
                if (has(muWx)) { sideGood('wx:' + sec); continue; }
                if (wxMissed && prevWx && has(prevWx) && sideFresh('wx:' + sec, maxMs)) { muWx[sec] = prevWx[sec]; wxCarried.push(sec); }
            }
            if (wxCarried.length) {
                muWx.carried = wxCarried;
                sideState.carried.muWeatherCenter = wxCarried.length;
                console.log(`♻️ MU Weather Center: carried forward ${wxCarried.join(', ')} from the last good run`);
            }
        } catch (e) { console.log(`  ⚠️ MU Weather Center carry-forward error: ${e.message}`); }
        fs.writeFileSync(path.join(__dirname, '../weather-mu.json'), JSON.stringify(muWx, null, 2));
        console.log(`✅ MU Weather Center saved (forecast ${muWx.forecast.periods.length}, 7-day ${muWx.sevenDay.days.length}, obs ${muWx.observations.length}, daily ${muWx.dailySummary ? muWx.dailySummary.days.length : 0}, videos ${muWx.videos.length})`);
    } catch (e) { console.error('❌ MU Weather Center error:', e.message); recordMiss('muWeatherCenter', 'MU Weather Center', e); }


    let events = [];

    // Cache of recap URLs keyed by "{scheduleSlug}|{YYYY-M-D}". Populated once per scrape
    // by fetching each sport's schedule page HTML and extracting Recap links for past games.
    // Sidearm doesn't expose this in the iCal (their ev.url is a useless composite link),
    // so we parse the schedule HTML directly. A single doubleheader usually shares one recap.
    const muRecapCache = new Map();
    // Sidearm Live Stats page per schedule slug (2026-09-20): harvested from the same
    // schedule HTML — first anchor whose href hits /sidearmstats/<code>/…, normalized
    // to the /summary view. Display field only (liveStatsLink); no feed matching.
    const muLiveStatsCache = new Map();
    // ---- Sidearm schedule PAYLOAD (2026-09-28) ----
    // Each /sports/<slug>/schedule page inlines its Nuxt state (<script id="__NUXT_DATA__">,
    // devalue-encoded: a flat array where objects hold key→index). The schedule object in
    // it carries every game with location_indicator H/A/N, opponent, result {status W/L/T,
    // team_score, opponent_score, boxscore, recap} and a record {overall, home, away,
    // neutral, streak, conference}. The iCal we build rows from OMITS some games (probe
    // 2026-09-28: the 8/27 Women's Volleyball opener at Goldey-Beacom — feed 3-8 vs official
    // 3-9) and cannot say "neutral". Decoded on the SAME fetch the recap prefetch already
    // makes, so this costs zero extra requests. Keyed by the payload's own sport.title
    // (e.g. "Women's Volleyball") — the iCal summary carries the identical string.
    const muScheduleCache = new Map();   // normSportTitle -> { slug, sportTitle, shortname, record, games[] }
    const normSportTitle = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    function decodeSidearmSchedule(html) {
        const m = html.match(/<script[^>]*id="__NUXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
        if (!m) return null;
        let raw; try { raw = JSON.parse(m[1]); } catch (_) { return null; }
        if (!Array.isArray(raw)) return null;
        const out = new Map();
        const res = (i, depth = 0) => {
            if (typeof i !== 'number') return i;
            if (i < 0) return i === -1 ? undefined : null;
            if (out.has(i)) return out.get(i);
            if (depth > 60) return null;
            const v = raw[i];
            if (Array.isArray(v)) {
                if (typeof v[0] === 'string' && v.length === 2 && /^(Date|ShallowRef|Ref|Reactive|ShallowReactive|EmptyRef|EmptyShallowRef|Set|Map|Object)$/.test(v[0])) {
                    const r = res(v[1], depth + 1); out.set(i, r); return r;
                }
                const a = []; out.set(i, a); v.forEach(x => a.push(res(x, depth + 1))); return a;
            }
            if (v && typeof v === 'object') { const o = {}; out.set(i, o); for (const [k, x] of Object.entries(v)) o[k] = res(x, depth + 1); return o; }
            out.set(i, v); return v;
        };
        const idx = raw.findIndex(v => v && !Array.isArray(v) && typeof v === 'object' && 'games' in v && 'record' in v && 'sport' in v);
        if (idx < 0) return null;
        const s = res(idx);
        if (!s || !Array.isArray(s.games)) return null;
        const rec = s.record || {};
        const digits = h => { const d = String(h || '').replace(/<[^>]+>/g, '').match(/(\d+)\s*-\s*(\d+)(?:\s*-\s*(\d+))?/); return d ? { w: +d[1], l: +d[2], t: +(d[3] || 0) } : null; };
        return {
            sportTitle: s.sport && s.sport.title || '', shortname: s.sport && s.sport.shortname || '',
            record: { overall: digits(rec.overall), home: rec.home || '', away: rec.away || '', neutral: rec.neutral || '', streak: rec.streak || '', conference: rec.conference || '' },
            games: s.games.map(g => ({
                id: g.id, date: g.date || '', indicator: String(g.location_indicator || '').toUpperCase(), atVs: g.at_vs || '',
                type: g.type || '', status: g.status || '', location: g.location || '', facility: g.facility && (g.facility.title || g.facility) || '',
                opponent: g.opponent && g.opponent.title || '', opponentPrefix: g.opponent && g.opponent.prefix || '',
                result: g.result && typeof g.result === 'object' ? {
                    status: String(g.result.status || '').toUpperCase(), team: g.result.team_score, opp: g.result.opponent_score,
                    recap: g.result.recap && g.result.recap.url || '', box: g.result.boxscore && g.result.boxscore.url || ''
                } : null,
                stream: g.media && g.media.video && g.media.video.url || ''
            }))
        };
    }
    // Schedule slug -> Sidearm GlobalSportShortname (the /sidearmstats/<code>/ segment and the
    // game.json folder). Fixed vendor codes; the probe below decides which are configured.
    const MU_LIVESTATS_CODES = {
        'football': 'football', 'field-hockey': 'fhockey', 'mens-soccer': 'msoc', 'womens-soccer': 'wsoc',
        'womens-volleyball': 'wvball', 'mens-basketball': 'mbball', 'womens-basketball': 'wbball',
        'baseball': 'baseball', 'softball': 'softball', 'womens-lacrosse': 'wlax'
    };
    // Fetch and parse one sport's schedule page. Extracts recap URLs keyed by date.
    async function fetchSportRecapMap(scheduleSlug, seasonYear) {
        // seasonYear optional — omit for current season (Sidearm's default view)
        const url = seasonYear
            ? `https://millersvilleathletics.com/sports/${scheduleSlug}/schedule/${seasonYear}`
            : `https://millersvilleathletics.com/sports/${scheduleSlug}/schedule`;
        // 10s timeout so a hung Sidearm host can't block the whole scrape. Stalls here used
        // to silently freeze the GitHub Action until the job's default timeout killed it.
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 10000);
        try {
            const res = await fetch(url, { headers: baseHeaders, signal: ctrl.signal });
            if (!res.ok) return;
            const html = await res.text();
            // Payload decode (2026-09-28): same HTML, no second request.
            try {
                const sched = decodeSidearmSchedule(html);
                if (sched && sched.sportTitle) muScheduleCache.set(normSportTitle(sched.sportTitle), { slug: scheduleSlug, ...sched });
            } catch (e) { console.log(`  ⚠️ Sidearm payload decode failed for ${scheduleSlug}: ${e.message}`); }
            // (2026-09-20 anchor harvest for Live Stats RETIRED same day — schedule HTML carries no
            //  /sidearmstats/ anchor server-side; see the MU_LIVESTATS_CODES probe below.)
            // Match every anchor whose href is a Sidearm news article URL, then post-filter
            // to keep only the ones whose visible text is the schedule's "Recap" button.
            //
            // Regex changes vs. the previous version:
            //   - href accepts both relative (/news/...) and absolute (https://...millersvilleathletics.com/news/...).
            //     Sidearm switched to absolute URLs at some point and the old regex silently
            //     started returning 0 matches across all 21 sports — a finished game's "Recap"
            //     button on our site fell back to the team's schedule page link.
            //   - inner content uses `[\s\S]*?` instead of `[^>]*` so "Recap" text wrapped in
            //     a child element (e.g. <span>Recap</span>) still gets recognized.
            //
            // Post-filter on innerText is what distinguishes the schedule's small "Recap"
            // button (innerText is literally "Recap", maybe with a trailing arrow) from
            // news cards elsewhere on the page that happen to contain "Recap" in a headline
            // ("Baseball Recap: Marauders dispatch Vulcans"). The 30-char ceiling is generous
            // for the button case and excludes any headline.
            const recapAnchorRegex = /<a\s[^>]*href="(?:https?:\/\/[^"\/]*millersvilleathletics\.com)?(\/news\/(\d{4})\/(\d{1,2})\/(\d{1,2})\/[^"]+?)"[^>]*>([\s\S]*?)<\/a>/gi;
            let match;
            while ((match = recapAnchorRegex.exec(html)) !== null) {
                const [, relHref, yr, mo, dy, innerHtml] = match;
                // Strip tags, collapse whitespace
                const innerText = innerHtml.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
                if (!/\bRecap\b/i.test(innerText)) continue;
                if (innerText.length > 30) continue;  // exclude headlines that contain "Recap"
                const key = `${scheduleSlug}|${parseInt(yr,10)}-${parseInt(mo,10)}-${parseInt(dy,10)}`;
                const fullUrl = 'https://millersvilleathletics.com' + relHref;
                // First one wins if multiple games share a date (doubleheaders share the recap)
                if (!muRecapCache.has(key)) muRecapCache.set(key, fullUrl);
            }
        } catch (err) {
            const reason = err.name === 'AbortError' ? 'timeout after 10s' : err.message;
            console.log(`  ⚠️ Sidearm schedule fetch failed for ${scheduleSlug}: ${reason}`);
            recordMiss('muSchedulePages', 'MU schedule pages (recaps / Watch links)', scheduleSlug + ': ' + reason, { partial: true });
        } finally {
            clearTimeout(timer);
        }
    }
    // Pre-fetch all sport schedule pages in parallel so the MU iCal loop below can look up
    // recap URLs synchronously. Covers current season only; past-season games (rare in our
    // 60-day past horizon) still fall back to the schedule-page source link.
    {
        console.log("📡 Pre-fetching MU sport schedule pages for recap URLs...");
        // 'womens-volleyball' (2026-09-28): the real Sidearm slug; the short form never decoded a
        // payload. 2026-12-11: swimming is 'womens-swimming-and-diving', indoor track
        // 'womens-indoor-track', outdoor track 'womens-track-and-field' (read from the site's own
        // menu). A wrong slug does NOT 404 - Sidearm serves a generic "@sport" page with no payload.
        const allSlugs = ['baseball', 'softball', 'football', 'wrestling', 'womens-volleyball',
            'field-hockey', 'womens-swimming-and-diving', 'womens-basketball', 'mens-basketball',
            'womens-soccer', 'mens-soccer', 'womens-lacrosse', 'womens-tennis',
            'mens-tennis', 'womens-golf', 'mens-golf', 'womens-cross-country',
            'mens-cross-country', 'womens-track-and-field',
            'womens-indoor-track', 'mens-track-and-field'];
        // Parallelize but cap concurrency at a reasonable number to avoid hammering the host
        const chunks = [];
        for (let i = 0; i < allSlugs.length; i += 4) chunks.push(allSlugs.slice(i, i + 4));
        for (const chunk of chunks) {
            await Promise.all(chunk.map(slug => fetchSportRecapMap(slug)));
        }
        console.log(`  ✅ Loaded ${muRecapCache.size} recap URLs across ${allSlugs.length} sports`);
        // Live Stats probe (2026-09-20 Step 2): one tiny GET per code; 200 with a Game object =
        // configured -> liveStatsLink stamps for that slug; 404/anything else = not (self-correcting).
        const probeCodes = Object.entries(MU_LIVESTATS_CODES);
        await Promise.all(probeCodes.map(async ([slug, code]) => {
            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(), 8000);
            try {
                const r = await fetch(`https://sidearmstats.com/millersville/${code}/game.json?detail=game`, { headers: baseHeaders, signal: ctrl.signal });
                if (!r.ok) return;
                const j = await r.json();
                if (j && (j.Game || j.game)) muLiveStatsCache.set(slug, `https://millersvilleathletics.com/sidearmstats/${code}/summary`);
            } catch (e) { /* probe miss = no stamp this run */ } finally { clearTimeout(timer); }
        }));
        console.log(`  📊 Live Stats probe: ${muLiveStatsCache.size} of ${probeCodes.length} codes live`);
    }

    // ---- Event-source carry-forward (2026-12-08) ----
    // feedMark(key) before a source block and feedGuard(key, label) after it. The guard
    // stamps the block's new rows with srcFeed = key (the miss key), then asks
    // feedCarryPlan whether the source failed; on a failure inside the 24h cap this run's
    // rows are set aside and the previous build's rows for that source stand in. Carried
    // runs keep the feeds.carried health check RED -- the source failed even if the display
    // did not. Rows are found by identity, not position, so a block may remove rows freely.
    const feedState = { marks: {}, last: {}, ok: {}, carried: {}, store: {}, rows: {} };
    try {
        const snap = JSON.parse(fs.readFileSync(path.join(__dirname, '../events-snapshot.json'), 'utf8'));
        if (snap && snap.feedLastGood && typeof snap.feedLastGood === 'object') feedState.last = { ...snap.feedLastGood };
        if (snap && snap.feedRows && typeof snap.feedRows === 'object') feedState.store = { ...snap.feedRows };   // phase 3: opts.keepRows sources
    } catch (_) { /* no snapshot yet */ }
    const feedMark = (key) => { feedState.marks[key] = { seen: new Set(events), misses: sourceMisses.length }; };
    // opts (phase 3): alsoMiss = other miss keys that count as a partial failure of this source
    // (MU Athletics is built from the schedule pages too); keepRows = keep this run's rows, as
    // fetched, in events-snapshot.json and carry THOSE -- for a source whose rows mostly merge
    // into another source's rows and so never appear in events.json under its own stamp (MU Arts:
    // 38 fetched, 1 surviving row; the other 37 hand their ticket link, price and time to a
    // calendar twin).
    const feedGuard = (key, label, opts = {}) => {
        try {
            const mk = feedState.marks[key];
            if (!mk) return;
            const fresh = events.filter(e => !mk.seen.has(e));
            for (const r of fresh) { if (r && !r.srcFeed) r.srcFeed = key; }
            const mine = sourceMisses.slice(mk.misses).filter(m => m.key === key);
            const also = Array.isArray(opts.alsoMiss) && sourceMisses.some(m => opts.alsoMiss.includes(m.key));
            const miss = mine.some(m => !m.partial) ? 'hard' : (mine.length || also) ? 'partial' : '';
            const stored = opts.keepRows && Array.isArray(feedState.store[key]) && feedState.store[key].length ? feedState.store[key] : null;
            const prevRows = stored || pmPrevLoad().prevEvents.filter(e => e && e.srcFeed === key);
            const plan = feedCarryPlan(fresh.length, prevRows.length, feedState.last[key], miss, Date.now(), opts);
            if (!plan.fail) {
                feedState.ok[key] = fresh.length;
                if (opts.keepRows) feedState.rows[key] = JSON.parse(JSON.stringify(fresh));
                return;
            }
            if (plan.silent) recordMiss(key, label, plan.why, { partial: true });
            if (!plan.carry) { console.log(`♻️ ${label}: ${plan.why} — no carry-forward (${plan.reason})`); return; }
            const drop = new Set(fresh);
            for (let i = events.length - 1; i >= 0; i--) { if (drop.has(events[i])) events.splice(i, 1); }
            // Reused rows drop their stale `interests` so the interests pass re-classifies them (as pmCarryApply does).
            for (const row of prevRows) { delete row.interests; events.push(row); }
            feedState.carried[key] = prevRows.length;
            console.log(`♻️ ${label}: ${plan.why} — carried forward ${prevRows.length} row(s) from last good run (${feedState.last[key].good})${fresh.length ? `; ${fresh.length} row(s) from this run set aside` : ''}`);
        } catch (e) { console.log(`  ⚠️ ${label} carry-forward error: ${e.message}`); }
    };

    feedMark('muAthletics');
    // ===== 1. MU ATHLETICS (SIDEARM iCAL) =====
    try {
        console.log("📡 Fetching MU Athletics (Sidearm iCal)...");
        const muAthData = await ical.async.fromURL(
            'https://millersvilleathletics.com/api/v2/Calendar/subscribe?type=ics&downloadFile=false',
            { headers: baseHeaders }
        );
        let muAthCount = 0;
        const muIcalRows = [];   // { row, sportKey, dayET, oppNorm } for the payload reconcile below (2026-09-28)
        // Sport names for the meet-title fallback below — the scheduleSlugMap keys, LONGEST
        // first so "women's cross country" wins over "women's" + anything (2026-10-01).
        const muSportNamesLongestFirst = [
            "women's indoor track and field", "women's outdoor track and field",
            "women's indoor track & field", "women's outdoor track & field", "women's cross country",
            "men's cross country", "women's track and field", "men's track and field",
            "women's basketball", "men's basketball", "women's lacrosse", "women's soccer", "men's soccer",
            "women's tennis", "men's tennis", "women's golf", "men's golf", "field hockey",
            "volleyball", "wrestling", "swimming", "baseball", "softball", "football"
        ];

        for (const ev of Object.values(muAthData)) {
            if (ev.type !== 'VEVENT') continue;
            const eventDate = new Date(ev.start);
            if (isNaN(eventDate.getTime()) || eventDate < pastDate || eventDate >= futureDate) continue;

            const summary = ev.summary || '';
            const desc = ev.description || '';
            const loc = ev.location || '';

            // All-day export = no time announced (2026-11-24). Sidearm publishes a game with
            // no start time as an all-day VEVENT, which parses to midnight UTC -- 7 PM ET the
            // evening BEFORE (8 PM in summer). ~30 upcoming rows sat on the wrong day that way
            // ("Softball at Virginia Union" 3/8 showed 3/7 7:00 PM). Such a row now takes the
            // pm-postseason Time TBA shape: anchored at noon ET (17:00Z) on its TRUE day,
            // through the end of its last day, allDay; a single-day GAME (vs/at) is also
            // timeTBA ("Time TBA"), a meet or multi-day entry just reads "All day". A real
            // 7 PM game (midnight UTC, ends hours later) is NOT an all-day export. eventDate
            // itself is left alone: the payload match below keys on it (dayUTC/allDayExport).
            const muEndMs = ev.end ? new Date(ev.end).getTime() : NaN;
            const muSpanMs = muEndMs - eventDate.getTime();
            const muDateOnly = /T00:00:00\.000Z$/.test(eventDate.toISOString())
                && (ev.datetype === 'date' || !!(ev.start && ev.start.dateOnly) || (muSpanMs >= 86400000 && muSpanMs % 86400000 === 0));
            const muTrueDay = eventDate.toISOString().slice(0, 10);
            const muLastDay = new Date((muSpanMs >= 86400000 ? muEndMs : eventDate.getTime() + 86400000) - 1).toISOString().slice(0, 10);
            const muTbaGame = muDateOnly && muLastDay === muTrueDay && /\s(?:vs\.?|at)\s/i.test(summary);

            // Skip past-game results (have [W], [L], [N] prefix)
            // We still include them — they have scores which could be useful
            // But for upcoming games, no prefix exists

            // Determine sport from summary: "Millersville University {Sport} vs/at {Opponent}"
            const sportMatch = summary.match(/Millersville University\s+([\w''&\s]+?)\s+(?:vs|at)\s/i);
            let sportName = sportMatch ? sportMatch[1].trim() : '';
            // Meet/invitational titles have no " vs "/" at " ("Millersville University Women's
            // Golf Vulcan Invitational", every XC meet): take the LONGEST known sport name the
            // title starts with, and keep the remainder as the "opponent" (meet name) for the
            // 1b reconcile. Without this the row carried no sport/gender tag, the empty-string
            // slug lookup fell on the FIRST map key (baseball links), and 1b created a twin —
            // 11 of the 19 "created" rows and 27 untagged iCal rows on 2026-10-01.
            let meetRemainder = '';
            if (!sportName) {
                const afterSchool = summary.replace(/^\[.\]\s*/, '').replace(/^Millersville University\s+/i, '');
                const probe = afterSchool.toLowerCase().replace(/[\u2018\u2019]/g, "'");
                const hit = muSportNamesLongestFirst.find(n => probe.startsWith(n) && !/[a-z0-9]/i.test(probe.charAt(n.length)));
                if (hit) { sportName = afterSchool.slice(0, hit.length).trim(); meetRemainder = afterSchool.slice(hit.length).trim(); }
            }
            // Clean prefix like [W], [L], [N]
            let cleanTitle = summary.replace(/^\[.\]\s*/, '').trim();

            // Determine home/away: location is authoritative when known ("Millersville, PA, <venue>"
            // = home; any other real place = away/neutral -- Sidearm titles neutral-site tournament
            // games "vs Opponent", so the title alone over-marks Home). Title convention ("vs" =
            // home, "at" = away) is the fallback ONLY when location is empty/TBD (postseason
            // placeholders keep status-quo Home until a site is announced).
            const homeLoc = loc.toLowerCase().trim();
            const isHome = (homeLoc && homeLoc !== 'tbd')
                ? homeLoc.includes('millersville')
                : /\bvs\b/i.test(summary);

            // Extract ticket link from description
            let ticketLink = '';
            const ticketMatch = desc.match(/Tickets:\s*(https?:\/\/[^\s\\]+)/i);
            if (ticketMatch) ticketLink = ticketMatch[1].replace(/&amp;/g, '&');

            // Extract streaming link
            let streamLink = '';
            const streamMatch = desc.match(/Streaming Video:\s*(https?:\/\/[^\s\\]+)/i);
            if (streamMatch) streamLink = streamMatch[1].replace(/&amp;/g, '&');

            // Build tags
            let tags = ["MU", "Athletic Competitions", "Athletics"];
            if (isHome) tags.push("Home Game Mode");

            // Detect gender
            if (/women's|women's/i.test(sportName)) tags.push("Women's");
            else if (/men's|men's/i.test(sportName)) tags.push("Men's");

            // Map sport name to our standard sport list
            sportsList.forEach(s => {
                if (sportName.toLowerCase().includes(s.toLowerCase())) tags.push(s);
            });
            // Handle "Indoor Track" / "Outdoor Track" → Track
            if (/track/i.test(sportName) && !tags.includes('Track')) tags.push('Track');
            // Handle Golf
            if (/golf/i.test(sportName) && !tags.includes('Golf')) tags.push('Golf');

            // Extract game result and score from summary prefix and description
            // Past games: "[W] Title" with "W 16-7" or "L 4-6" in description
            // Upcoming: no prefix
            let gameResult = '';  // 'W', 'L', 'N', or '' for upcoming
            let gameScore = '';
            const resultPrefix = summary.match(/^\[([WLN])\]/);
            if (resultPrefix) {
                gameResult = resultPrefix[1];
                const scoreMatch = desc.match(/^[WLN]\s+(\d+-\d+)/m);
                if (scoreMatch) gameScore = scoreMatch[1];
            }

            // Check if game is live (happening right now)
            const eventEnd = ev.end ? new Date(ev.end) : new Date(eventDate.getTime() + 3*60*60*1000);
            const isLive = now >= eventDate && now <= eventEnd && !gameResult && !!streamLink;

            // Defensive stream URL filter: Sidearm's iCal publishes a generic
            // PSAC-network landing URL for upcoming/past games (e.g.
            // psacsportsdigitalnetwork.com/millersvilleathletics/) which drops
            // the user on the school index with no way to reach the specific
            // broadcast. Game-specific URLs embed a numeric broadcast/event ID
            // either in the path (.../broadcast/3846663) or in a query param
            // (?B=3846663, ?broadcast=...). For anything that isn't currently
            // live we strip generic URLs so the frontend doesn't render a
            // misleading Watch button. Live games keep the URL regardless —
            // during game time the school landing page auto-features the
            // active broadcast, so even a "generic" URL resolves usefully.
            // Path IDs must be 5+ digits: real broadcast ids are 7 digits, while Sidearm
            // article paths carry a 4-digit YEAR (/sports/2022/12/19/watch-the-warriors.aspx)
            // that used to pass this test and leave a Watch button pointing at an opponent's
            // generic "how to watch" page (6 such away games observed 2026-09-05).
            if (streamLink && !isLive) {
                const hasIdInQuery = /[?&][a-z_]+=\d{4,}/i.test(streamLink);
                const hasIdInPath  = /\/\d{5,}(\?|\/|$)/.test(streamLink);
                if (!hasIdInQuery && !hasIdInPath) streamLink = '';
            }

            // Build source URL: prefer the event's own URL (links to specific game on schedule),
            // fall back to sport schedule page, then composite calendar
            const scheduleSlugMap = {
                'baseball': 'baseball', 'softball': 'softball', 'football': 'football',
                'wrestling': 'wrestling', 'volleyball': 'womens-volleyball',
                'field hockey': 'field-hockey', 'swimming': 'womens-swimming-and-diving',
                "women's basketball": 'womens-basketball', "men's basketball": 'mens-basketball',
                "women's soccer": 'womens-soccer', "men's soccer": 'mens-soccer',
                "women's lacrosse": 'womens-lacrosse',
                "women's tennis": 'womens-tennis', "men's tennis": 'mens-tennis',
                "women's golf": 'womens-golf', "men's golf": 'mens-golf',
                "women's cross country": 'womens-cross-country', "men's cross country": 'mens-cross-country',
                "women's indoor track & field": 'womens-indoor-track',
                "women's outdoor track & field": 'womens-track-and-field',
                "women's indoor track and field": 'womens-indoor-track',   // iCal meet titles spell it "and" (2026-10-01)
                "women's outdoor track and field": 'womens-track-and-field',
                "men's track and field": 'mens-track-and-field',
                "women's track and field": 'womens-track-and-field'
            };
            const sportLower = sportName.toLowerCase();
            let scheduleSlug = scheduleSlugMap[sportLower];
            if (!scheduleSlug && sportLower) {   // '' would match the FIRST key via key.includes('') — baseball links (fixed 2026-10-01)
                for (const [key, slug] of Object.entries(scheduleSlugMap)) {
                    if (sportLower.includes(key) || key.includes(sportLower)) { scheduleSlug = slug; break; }
                }
            }
            // Source URL strategy:
            //   - Past games with a recap: use the recap article URL from muRecapCache. Links
            //     users to the game story, which is what they actually want.
            //   - Past games without a recap: use the sport's schedule page for the year.
            //   - Upcoming games: use the sport's top page (`/sports/{slug}`) which shows
            //     Upcoming Events first. Much better than `/schedule` which shows the whole
            //     season chronologically with next games buried at the bottom.
            //   - No sport slug match: fall back to composite calendar.
            let sourceUrl;
            if (scheduleSlug) {
                if (gameResult) {
                    // Past game: try recap cache first
                    const gameYear = eventDate.getFullYear();
                    const gameMonth = eventDate.getMonth() + 1;
                    const gameDay = eventDate.getDate();
                    const recapKey = `${scheduleSlug}|${gameYear}-${gameMonth}-${gameDay}`;
                    const recapUrl = muRecapCache.get(recapKey);
                    if (recapUrl) {
                        sourceUrl = recapUrl;
                    } else {
                        // Fall back to season-specific schedule page
                        const currentYear = now.getFullYear();
                        sourceUrl = gameYear === currentYear
                            ? `https://millersvilleathletics.com/sports/${scheduleSlug}/schedule`
                            : `https://millersvilleathletics.com/sports/${scheduleSlug}/schedule/${gameYear}`;
                    }
                } else {
                    // Upcoming game: top page shows upcoming first
                    sourceUrl = `https://millersvilleathletics.com/sports/${scheduleSlug}`;
                }
            } else {
                sourceUrl = 'https://millersvilleathletics.com/calendar';
            }

            // neutralSite fallback (2026-09-28): Sidearm titles neutral-site tournament games
            // "vs X" with a non-Millersville location. The payload reconcile below overrides
            // this with location_indicator 'N' when it has the sport.
            const neutralFallback = !isHome && !!homeLoc && homeLoc !== 'tbd' && /\bvs\b/i.test(summary);
            const muRow = {
                title: cleanTitle,
                date: muDateOnly ? `${muTrueDay}T17:00:00.000Z` : eventDate.toISOString(),
                endTime: muDateOnly ? new Date(Date.parse(`${muLastDay}T17:00:00.000Z`) + 10 * 3600e3 + 59 * 60e3).toISOString()   // 10:59 PM EST / 11:59 PM EDT: never spills into the next ET day
                    : resolveEndTime({ origStart: ev.start, origEnd: ev.end, instanceStart: eventDate }),
                ...(muDateOnly ? { allDay: true, ...(muTbaGame ? { timeTBA: true } : {}) } : {}),
                location: loc || "TBD",
                tags: [...new Set(tags)],
                price: ticketLink ? "Ticket Required" : "Free",
                ticketLink: ticketLink,
                sourceLink: sourceUrl,
                gameResult,
                gameScore,
                streamLink,
                isLive,
                ...(neutralFallback ? { neutralSite: true } : {}),
                // liveStatsLink (2026-09-20): unscored games only — a live game is never scored.
                ...(!gameResult && scheduleSlug && muLiveStatsCache.get(scheduleSlug) ? { liveStatsLink: muLiveStatsCache.get(scheduleSlug) } : {})
            };
            events.push(muRow);
            const oppMatch = summary.replace(/^\[.\]\s*/, '').match(/\s(?:vs\.?|at)\s+(.+)$/i);
            muIcalRows.push({ row: muRow, sportKey: normSportTitle(sportName), dayET: deriveDayET(eventDate.getTime()), dayUTC: eventDate.toISOString().slice(0, 10), allDayExport: /T00:00:00\.000Z$/.test(eventDate.toISOString()), oppNorm: normSportTitle(oppMatch ? oppMatch[1] : meetRemainder), scheduleSlug, tags: [...new Set(tags)], ticketLink, streamLink, scheduleSlugForLive: scheduleSlug });
            muAthCount++;
        }
        console.log(`✅ MU Athletics: ${muAthCount} events`);

        // ===== 1b. SIDEARM PAYLOAD RECONCILE (2026-09-28) =====
        // The schedule payload (decoded in the recap prefetch) is the authority for results,
        // home/away/NEUTRAL, and completeness. iCal rows are matched by sport + ET day +
        // opponent; matched rows take the payload's result/score/neutral/recap; games the
        // iCal never published are CREATED with the same tag set as iCal rows (same source
        // bucket — matcher/ICS parity, not a new event source). Games outside the scrape
        // window are ignored.
        try {
            let recFilled = 0, recCreated = 0, neutralStamped = 0, recapFilled = 0, timeFixed = 0, placeholdersSkipped = 0;
            const timeCorrected = [];                              // 2026-11-24: start times taken from the schedule page
            let watchSeen = 0, watchFilled = 0, watchGeneric = 0;   // 2026-11-24: schedule-page Watch links
            const fmtET = t => new Date(t).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' });
            const isHttp = u => /^https?:\/\//i.test(String(u || ''));
            const isGenericWatch = u => !/[?&][a-z_]+=\d{4,}/i.test(u) && !/\/\d{5,}(\?|\/|$)/.test(u);
            const missing = [];
            const recordMismatch = [];
            const oppKey = s => normSportTitle(s).replace(/\b(university|college|the|of|state|st)\b/g, ' ').replace(/\s+/g, ' ').trim();
            for (const [sportKey, sched] of muScheduleCache) {
                const rowsForSport = muIcalRows.filter(r => r.sportKey === sportKey);
                if (!rowsForSport.length && !sched.games.length) continue;
                const seen = new Set();
                for (const g of sched.games) {
                    const ms = parseEventInstant(g.date);     // payload dates are ET wall-clock (no offset)
                    if (isNaN(ms)) continue;
                    const inst = new Date(ms);
                    if (inst < pastDate || inst >= futureDate) continue;
                    const dayET = deriveDayET(ms);
                    const gOpp = oppKey(g.opponent);
                    // ET day, OR the UTC date for the iCal's all-day export (T00:00Z = previous ET day).
                    const cands = rowsForSport.filter(r => (r.dayET === dayET || r.dayUTC === dayET) && !seen.has(r));
                    let hit = cands.find(r => { const ro = oppKey(r.oppNorm); return ro && gOpp && (ro === gOpp || ro.includes(gOpp) || gOpp.includes(ro)); });
                    if (!hit && cands.length === 1 && !gOpp) hit = cands[0];
                    if (!hit && cands.length === 1) {
                        // same sport, same day, one candidate, opponent spelled differently
                        // (e.g. "Indiana (PA)" vs "IUP") — accept it; doubleheaders always have 2+.
                        hit = cands[0];
                    }
                    const res = g.result && /^[WLT]$/.test(g.result.status) && g.result.team != null && g.result.opp != null ? g.result : null;
                    const score = res ? `${res.team}-${res.opp}` : '';
                    if (hit) {
                        seen.add(hit);
                        const row = hit.row;
                        if (res && (row.gameResult !== res.status || row.gameScore !== score)) { row.gameResult = res.status; row.gameScore = score; recFilled++; }
                        if (g.indicator === 'N' && !row.neutralSite) { row.neutralSite = true; neutralStamped++; }
                        if (g.indicator !== 'N' && row.neutralSite) delete row.neutralSite;
                        // All-day iCal export but the payload has a real start time → use it (the row
                        // was rendering on the previous ET day at 8 PM).
                        if (hit.allDayExport && !/T00:00(?::00)?$/.test(g.date) && (row.allDay || inst.toISOString() !== row.date)) {
                            // 2026-11-24: an all-day (Time TBA) row is upgraded in place -- flags off; a
                            // single-day row drops its end-of-day end, a multi-day meet keeps its span.
                            if (row.allDay) {
                                const multiDay = !!row.endTime && deriveDayET(Date.parse(row.endTime)) !== deriveDayET(Date.parse(row.date));
                                delete row.allDay; delete row.timeTBA;
                                if (!multiDay) delete row.endTime;
                            }
                            row.date = inst.toISOString(); timeFixed++;
                        }
                        // Start-time authority (2026-11-24). The iCal can keep a stale start after MU
                        // edits the schedule page (WBB at California (PA) 12-04 and at Slippery Rock
                        // 12-05 sat at 5:30 PM in the feed; the page said 3:00 PM / 1:00 PM). For an
                        // UNPLAYED game with a real time on both sides, the page wins and the end time
                        // shifts with it. Not for same-opponent doubleheaders (2+ rows that day): which
                        // payload game belongs to which row is ambiguous there.
                        else if (!hit.allDayExport && !res && !/T00:00(?::00)?$/.test(g.date)) {
                            const rowMs = Date.parse(row.date);
                            const sameOpp = rowsForSport.filter(r => { if (r.dayET !== dayET && r.dayUTC !== dayET) return false; const ro = oppKey(r.oppNorm); return !!(ro && gOpp && (ro === gOpp || ro.includes(gOpp) || gOpp.includes(ro))); });
                            const off = Math.abs(rowMs - ms);
                            if (!isNaN(rowMs) && off >= 60000 && off <= 12 * 3600000 && sameOpp.length <= 1) {
                                const endMs = row.endTime ? Date.parse(row.endTime) : NaN;
                                row.date = inst.toISOString();
                                if (!isNaN(endMs)) row.endTime = new Date(endMs + (ms - rowMs)).toISOString();
                                timeCorrected.push(`${sched.sportTitle} ${dayET} ${g.atVs || ''} ${g.opponent}: ${fmtET(rowMs)} → ${fmtET(ms)}`.replace(/\s+/g, ' '));
                            }
                        }
                        // Watch link (2026-11-24, Adam: "show whatever MU links"). The iCal pass strips
                        // generic channel/article URLs; an unplayed game left with no stream link takes
                        // the schedule page's Watch link as published. The Hudl pass below still swaps
                        // in the per-broadcast ?B= link for games it can pair.
                        if (!res && isHttp(g.stream)) {
                            watchSeen++;
                            if (!row.streamLink && ms >= Date.now() - 4 * 3600000) { row.streamLink = String(g.stream).trim(); watchFilled++; if (isGenericWatch(row.streamLink)) watchGeneric++; }
                        }
                        if (res && res.recap && /\/schedule(\/\d{4})?$/.test(row.sourceLink || '')) { row.sourceLink = 'https://millersvilleathletics.com' + res.recap; recapFilled++; }
                        continue;
                    }
                    // Not in the iCal → create it (the Goldey-Beacom case). Postseason / bracket
                    // placeholders ("vs First Round", "at NCAA Championships") stay out, as they do
                    // in the iCal, until Sidearm names an opponent.
                    if (!res && (!g.opponent || /\b(first|second|third) round\b|\b(quarter|semi)finals?\b|\bchampionships?\b|\bregionals?\b|\bplayoffs?\b|\btournament\b|\btba\b|\btbd\b/i.test(g.opponent))) { placeholdersSkipped++; continue; }
                    const isHome = g.indicator === 'H';
                    const sportTitle = sched.sportTitle;
                    const tags = ["MU", "Athletic Competitions", "Athletics"];
                    if (isHome) tags.push("Home Game Mode");
                    if (/women's/i.test(sportTitle)) tags.push("Women's"); else if (/men's/i.test(sportTitle)) tags.push("Men's");
                    sportsList.forEach(s => { if (sportTitle.toLowerCase().includes(s.toLowerCase())) tags.push(s); });
                    if (/track/i.test(sportTitle) && !tags.includes('Track')) tags.push('Track');
                    if (/golf/i.test(sportTitle) && !tags.includes('Golf')) tags.push('Golf');
                    const atVs = g.atVs || (isHome ? 'vs' : 'at');
                    const title = `Millersville University ${sportTitle} ${atVs} ${g.opponent}`.trim();
                    const location = isHome ? ('Millersville, PA' + (g.facility ? ', ' + g.facility : '')) : (g.location || 'TBD');
                    const sourceLink = res && res.recap ? 'https://millersvilleathletics.com' + res.recap
                        : `https://millersvilleathletics.com/sports/${sched.slug}` + (res ? '/schedule' : '');
                    events.push({
                        title, date: inst.toISOString(), endTime: undefined, location,
                        tags: [...new Set(tags)], price: 'Free', ticketLink: '', sourceLink,
                        gameResult: res ? res.status : '', gameScore: score, streamLink: (!res && isHttp(g.stream)) ? String(g.stream).trim() : '', isLive: false,
                        ...(g.indicator === 'N' ? { neutralSite: true } : {}),
                        _sidearmPayloadCreated: true
                    });
                    recCreated++;
                    missing.push(`${sportTitle} ${dayET} ${atVs} ${g.opponent}${res ? ' (' + res.status + ' ' + score + ')' : ''}`);
                }
                // Record canary: rows (after fill + create) vs Sidearm's published overall.
                const pub = sched.record && sched.record.overall;
                if (pub) {
                    const tally = { w: 0, l: 0, t: 0 };
                    events.forEach(e => { if ((e.tags || []).includes('MU') && (e.tags || []).includes('Athletic Competitions') && normSportTitle(e.title.replace(/^Millersville University\s+/, '').split(/\s(?:vs\.?|at)\s/i)[0]) === sportKey && e.gameResult) { if (e.gameResult === 'W') tally.w++; else if (e.gameResult === 'L') tally.l++; else if (e.gameResult === 'T') tally.t++; } });
                    if ((tally.w + tally.l + tally.t) > 0 && (tally.w !== pub.w || tally.l !== pub.l || tally.t !== pub.t)) recordMismatch.push(`${sched.sportTitle}: rows ${tally.w}-${tally.l}${tally.t ? '-' + tally.t : ''} vs Sidearm ${pub.w}-${pub.l}${pub.t ? '-' + pub.t : ''}`);
                }
            }
            console.log(`  🧾 Sidearm payload: ${muScheduleCache.size} sport(s) decoded — ${recFilled} result(s) set, ${neutralStamped} neutral-site stamp(s), ${recapFilled} recap link(s), ${timeFixed} all-day row(s) given real start times, ${placeholdersSkipped} bracket placeholder(s) skipped, ${recCreated} game(s) CREATED that the iCal lacks`);
            if (timeCorrected.length) { console.log(`  ⏱ Sidearm start time(s) corrected from the schedule page: ${timeCorrected.length}`); timeCorrected.forEach(t => console.log(`     • ${t}`)); }
            console.log(`  📺 Schedule-page Watch links: ${watchSeen} upcoming game(s) carry one, ${watchFilled} filled where the feed had none (${watchGeneric} generic channel/article page(s))`);
            if (missing.length) { console.log(`  ⚠️ Sidearm iCal is missing ${missing.length} game(s) the schedule payload has (created from the payload):`); missing.forEach(m => console.log(`     • ${m}`)); }
            if (recordMismatch.length) { console.log(`  ⚠️ MU record mismatch (rows vs Sidearm published — window-limited seasons are expected to differ early/late):`); recordMismatch.forEach(m => console.log(`     • ${m}`)); }
            else if (muScheduleCache.size) console.log(`  ✓ MU records match Sidearm for every decoded sport`);
        } catch (e) { console.log(`  ⚠️ Sidearm payload reconcile error: ${e.message}`); }
    } catch (e) { console.error("❌ MU Athletics error:", e.message); recordMiss('muAthletics', 'MU Athletics', e); }

    // ===== PENN MANOR — shared TEC REST fetcher (2026-09-17) =====
    // Both Penn Manor blocks (2: general calendar, 2a: athletics category) read the
    // district's The Events Calendar install through its REST API
    // (/wp-json/tribe/events/v1/events). The iCal export the general feed used until
    // 2026-09-16 now 302s to /calendar/ (an HTML page), so ical.fromURL saw 0 VEVENTs
    // every run; the athletics feed had already moved to REST on 2026-09-05 when
    // iCal PAGINATION broke. One fetcher, one mapper: each record is shaped like the
    // VEVENT the old parser produced ({uid,start,end,summary,description,url,location})
    // plus `categories` (TEC category names, comma-joined — block 2 routes athletics on
    // it) and `allDay`, so the per-event loops below are untouched. Dates use the UTC
    // pair so DST/offset never matters; description arrives as HTML → text.
    const pmRestHtmlToText = (html) => decodeEntities(String(html || '')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/p>\s*/gi, '\n')
        .replace(/<[^>]+>/g, '')
        .replace(/\r/g, '')
        .replace(/[ \t]+\n/g, '\n')
        .trim());
    const pmRestUtc = (s) => (s ? new Date(String(s).replace(' ', 'T') + 'Z') : null);
    // extraQuery: '' for every category, or 'categories=athletics'. Returns {records, pages, total}.
    // Throws on a non-2xx page so callers decide how to fall back.
    const fetchPennManorRest = async (extraQuery, maxPages = 60) => {
        const base = 'https://www.pennmanor.net/wp-json/tribe/events/v1/events'
            + `?${extraQuery ? extraQuery + '&' : ''}per_page=50&start_date=${startDay}&end_date=${endDay}&page=`;
        const records = {};
        let pages = 0, total = null;
        for (let rp = 1; rp <= maxPages; rp++) {
            const res = await fetch(base + rp, { headers: baseHeaders });
            if (!res.ok) throw new Error(`HTTP ${res.status} on page ${rp}`);
            const body = await res.json();
            const recs = Array.isArray(body.events) ? body.events : [];
            if (total === null) total = body.total;
            pages++;
            for (const r of recs) {
                const uid = `pm-rest-${r.id}`;
                records[uid] = {
                    type: 'VEVENT', uid,
                    start: pmRestUtc(r.utc_start_date || r.start_date),
                    end: pmRestUtc(r.utc_end_date || r.end_date),
                    summary: decodeEntities(r.title || ''),
                    description: pmRestHtmlToText(r.description),
                    url: r.url || '',
                    location: (r.venue && (r.venue.venue || r.venue.address)) || '',
                    categories: (Array.isArray(r.categories) ? r.categories : []).map(c => c && c.name).filter(Boolean).join(','),
                    allDay: !!r.all_day
                };
            }
            const totalPages = Number(body.total_pages) || 1;
            if (recs.length === 0 || rp >= totalPages) break;
        }
        return { records, pages, total };
    };

    // ---- Penn Manor carry-forward state + IO (2026-09-17) ----
    // A TEC 503 at 19:53Z emptied both PM feeds; the run committed and deployed 0 PM
    // rows (1787 -> 1280) and a cron gap left the site there for 2h+. On a feed
    // failure, pmCarryApply pushes that feed's rows from the previous committed
    // events.json into `events` HERE, at the fetch point, so Hudl / MaxPreps / dedupe
    // treat them as real rows. 24h cap via sourceLastGood (events-snapshot.json);
    // bootstraps from status.json generatedAt on the first run after the patch when
    // the snapshot key does not exist yet. Carried runs keep their count invariants
    // RED (see the sourceHealth block) -- the feed failed even if the display didn't.
    const pmCarry = { manorRested: 0, manorTried: false, manorViaRelay: 0, general: 0, athletics: 0, manor: 0, eckert: 0, ok: { general: false, athletics: false, manor: false, eckert: false } };   // manor added 2026-10-07; eckert 2026-11-09
    const pmPrevLoad = (() => {
        let cache = null;
        return () => {
            if (cache) return cache;
            let prevEvents = [], lastGood = {}, lastTry = {};
            try { prevEvents = JSON.parse(fs.readFileSync(path.join(__dirname, '../events.json'), 'utf8')); } catch (_) { prevEvents = []; }
            if (!Array.isArray(prevEvents)) prevEvents = [];
            try { const snap = JSON.parse(fs.readFileSync(path.join(__dirname, '../events-snapshot.json'), 'utf8')); lastGood = { ...((snap && snap.sourceLastGood) || {}) }; lastTry = { ...((snap && snap.sourceLastTry) || {}) }; } catch (_) { lastGood = {}; lastTry = {}; }
            if (!lastGood.general || !lastGood.athletics) {
                // Bootstrap: before the snapshot carries sourceLastGood, trust the previous
                // run's status.json if it counted any PM rows (combined feeds -- one-time).
                try {
                    const st = JSON.parse(fs.readFileSync(path.join(__dirname, '../status.json'), 'utf8'));
                    if (st && st.generatedAt && st.sources && st.sources.pennManor > 0) {
                        if (!lastGood.general) lastGood.general = st.generatedAt;
                        if (!lastGood.athletics) lastGood.athletics = st.generatedAt;
                    }
                } catch (_) { /* no status.json -- no bootstrap */ }
            }
            if (!lastGood.manor) {
                // Manor bootstrap (2026-10-07): same one-time trust of the previous status.json.
                try {
                    const st = JSON.parse(fs.readFileSync(path.join(__dirname, '../status.json'), 'utf8'));
                    if (st && st.generatedAt && st.sources && st.sources.manor > 0) lastGood.manor = st.generatedAt;
                } catch (_) { /* no status.json -- no bootstrap */ }
            }
            if (!lastGood.eckert) {
                // Eckert bootstrap (2026-11-09): same one-time trust of the previous status.json.
                try {
                    const st = JSON.parse(fs.readFileSync(path.join(__dirname, '../status.json'), 'utf8'));
                    if (st && st.generatedAt && st.sources && st.sources.eckert > 0) lastGood.eckert = st.generatedAt;
                } catch (_) { /* no status.json -- no bootstrap */ }
            }
            cache = { prevEvents, lastGood, lastTry };
            return cache;
        };
    })();
    const pmCarryApply = (kind, label, maxMs) => {
        const { prevEvents, lastGood } = pmPrevLoad();
        const r = pmCarryForward(prevEvents, lastGood[kind], kind, Date.now(), maxMs);
        if (r.rows.length) {
            // 2026-11-13: drop the reused rows' stale `interests` so the interests pass re-classifies
            // them — otherwise they count as "curated" (25 Manor rows did during the 11-13 outage).
            for (const row of r.rows) { delete row.interests; events.push(row); }
            pmCarry[kind] = r.rows.length;
            console.log(`♻️ ${label}: carried forward ${r.rows.length} row(s) from last good run (${r.lastGood})`);
        } else {
            console.log(`♻️ ${label}: no carry-forward (${r.reason})`);
        }
    };

    feedGuard('muAthletics', 'MU Athletics', { alsoMiss: ['muSchedulePages'] });
    // ===== 2. PENN MANOR GENERAL CALENDAR (TEC REST — past + future in one window) =====
    // Every category; athletics rows are skipped in the loop below because block 2a
    // emits them from the pre-filtered athletics query. The zero-record throw stays
    // loud on purpose — a silent empty harvest is exactly what the 2026-09-16 iCal
    // outage looked like for 28 hours.
    try {
        console.log("📡 Fetching Penn Manor calendar (TEC REST, " + startDay + " → " + endDay + ")...");
        const pmGenRest = await fetchPennManorRest('');
        console.log(`  → Penn Manor REST: ${pmGenRest.pages} page(s), ${Object.keys(pmGenRest.records).length} records (server total ${pmGenRest.total})`);

        const totalPMRaw = Object.keys(pmGenRest.records).length;
        if (totalPMRaw === 0) throw new Error('Penn Manor returned no events');

        const pmData = pmGenRest.records;

        let pmAthCount = 0, pmGenCount = 0;

        // Hand-curated YouTube replay links for PM events streamed live and posted
        // afterward. We can't catch the stream beforehand, so these are added after the
        // fact and render as a "Replay" button once the event is past. Keyed by a title
        // regex + the event's ET date (YYYY-MM-DD) so a recurring title — e.g. next
        // year's Commencement — can't inherit the wrong video. To add one: title pattern,
        // Eastern date, URL.  ⚠️ VERIFY the two URLs below are paired to the right event.
        const PM_REPLAY_LINKS = [
            { match: /commencement/i,  date: '2026-06-03', url: 'https://www.youtube.com/watch?v=Vlpy3RsmlW4' },
            { match: /senior awards/i, date: '2026-05-21', url: 'https://www.youtube.com/watch?v=R7PBpOK-ws8' },
        ];

        // SCHOOL-AWARE ROWS (2026-09-17). The district leaves the venue blank on most
        // general-calendar posts and several schools post the identical title ("PTO
        // Meeting") at the identical minute, so before this the title+instant+location
        // dedupe kept one and dropped the rest (8 PTO nights lost on the 09-17 run) and
        // the survivor said "Penn Manor School District". REST gives us the school in
        // `categories` ("Central Manor Elementary School"), so: location = the school
        // when the venue is blank; rows that don't already name their school get a
        // short-name prefix ("Central Manor PTO Meeting"); rows with the same base title
        // at the same instant across schools MERGE into one event that lists every
        // school ("Central Manor & Pequea PTO Meeting"). Rows are collected in
        // pmGenPending and emitted after the loop so the merge can see all of them.
        const PM_SCHOOL_RE = /^(.*?)\s+(elementary|middle|high)\s+school$/i;
        const pmSchoolsOf = (categories) => String(categories || '').split(',')
            .map(c => c.trim()).filter(c => PM_SCHOOL_RE.test(c));
        const pmSchoolShort = (full) => {
            const m = full.match(PM_SCHOOL_RE);
            if (!m) return full;
            const level = m[2].toLowerCase();
            return level === 'elementary' ? m[1] : `${m[1]} ${level === 'middle' ? 'MS' : 'HS'}`;
        };
        // Spelled-out form for the PREFIX (2026-11-09, Adam): "Hambright Elementary PTO
        // Meeting", "Marticville Middle School Laptop Distribution", "Penn Manor High School …".
        // pmSchoolShort stays for DETECTION so a district title that already says
        // "Marticville MS" is still recognized as naming its school (no double prefix).
        const pmSchoolLong = (full) => {
            const m = full.match(PM_SCHOOL_RE);
            if (!m) return full;
            const level = m[2].toLowerCase();
            return level === 'elementary' ? `${m[1]} Elementary` : `${m[1]} ${level === 'middle' ? 'Middle' : 'High'} School`;
        };
        // Title already names a school: the district's own abbreviations (ESH, HB, PEQ,
        // CM, CON, LET, MAR, MMS, MTV, PMHS) as a leading token, or the school's short
        // name anywhere in the title.
        const PM_SCHOOL_ABBR_RE = /^(esh|hb|peq|cm|con|let|mar|mms|mtv|pmhs|pm ?hs)\b/i;
        const pmTitleNamesSchool = (title, shorts, longs = []) =>
            PM_SCHOOL_ABBR_RE.test(title) || shorts.some(s => title.toLowerCase().includes(s.toLowerCase()))
            || longs.some(s => title.toLowerCase().includes(s.toLowerCase()));
        const pmGenPending = []; // {key, title, eventDate, endTime, schools:Set, venue, tags, streamLink, sourceLink}

        for (const ev of Object.values(pmData)) {
            const eventDate = new Date(ev.start);
            if (isNaN(eventDate.getTime()) || eventDate < pastDate || eventDate >= futureDate) continue;

            // Strip a redundant trailing "@6:30pm" style time from the title —
            // the event row already shows the start time in its own column. Only
            // matches @ followed by a time, so away-game "@ <School>" titles are safe.
            const title = (ev.summary || 'Penn Manor Event')
                .replace(/\s*@\s*\d{1,2}(?::\d{2})?\s*[ap]\.?m\.?\s*$/i, '')
                .trim();
            const lowerTitle = title.toLowerCase();
            const desc = ev.description || '';
            const categories = ev.categories ? (Array.isArray(ev.categories) ? ev.categories.join(',') : String(ev.categories)) : '';
            const schools = pmSchoolsOf(categories);
            const loc = ev.location || (schools.length ? schools.join(' · ') : 'Penn Manor School District');

            // Skip noise
            if (/cycle day|^start of|^end of/i.test(lowerTitle)) continue;

            // Skip No School/Closings events entirely — not scraped
            if (/no school|snow day|spring break|weather make|school now in session|vacation|closing|closed/i.test(lowerTitle)) continue;

            // Skip internal school events not relevant to community
            if (/\bsap meeting\b|\bfaculty meeting\b|\bstaff meeting\b|\bin-service\b|\bprofessional development\b|\bteam leader meeting\b/i.test(lowerTitle)) continue;
            if (/\bfield trip\b|\btrip to\b|\bgirls on the run\b|\bgotr\b|\bgotc\b|\bbus evacuation\b/i.test(lowerTitle)) continue;
            if (/\bprogress report|report card|early dismissal|late start|delayed opening/i.test(lowerTitle)) continue;
            if (/\bpicture day\b|\bretake\b|\bphoto day\b|\bpicture retake\b|\bspring pictures\b/i.test(lowerTitle)) continue;
            if (/\brehearsal\b|\bappreciation (day|week)\b|\blibrarian day\b|\ball school assembly\b|\bpride assembly\b/i.test(lowerTitle)) continue;

            const isAthletic = categories.toLowerCase().includes('athletics') || desc.toLowerCase().includes('sport:');

            if (isAthletic) {
                // Athletics now come from the dedicated athletics-category feed
                // (section 2a, just below) - comprehensive (swimming, bowling,
                // cross country, ...) and pre-filtered. Skip them here so the
                // general PM feed emits only non-athletic events (no duplicates).
                continue;
            } else {
                // Non-athletic PM event — categorize by title keywords
                let tags = ["PM"];
                const lt = lowerTitle;

                if (/board/i.test(lt)) tags.push('Board/PTO');
                else if (/pto/i.test(lt)) tags.push('Board/PTO');
                else if (/staff|in-service|act 80|faculty/i.test(lt)) continue; // Skip Staff events
                else if (/concert|band|chorus|choir|orchestra|musical|theater|play|string ensemble|showcase/i.test(lt)) tags.push('Music/Arts');
                else if (/pssa|grades?\s+(due|posted|are)|report card|marking period/i.test(lt)) continue; // Skip Testing/Grades events
                else if (/spirit day|dress down|reward day|talent show|pm cares/i.test(lt)) continue; // Skip Spirit/Fun Days
                else if (/field trip|downtown trip|trip to/i.test(lt)) tags.push('Field Trips');
                else if (/gotr|girls on the run|heart & sole|physicals|health/i.test(lt)) tags.push('Health/Wellness');
                else if (/book fair|food fair|picture|assembly|appreciation|librarian/i.test(lt)) tags.push('School Events');
                // End-of-year ceremonies & recognition events families attend (commencement,
                // graduation, senior awards/walk, moving-up, honors night). Without this branch
                // they match no keyword, fall to 'Other' below, and get skipped.
                else if (/commencement|graduation|baccalaureate|senior (awards?|walk|breakfast)|awards? (ceremony|night)|moving[- ]?up|promotion ceremony|class night|honors? (night|ceremony)/i.test(lt)) tags.push('School Events');
                else if (/sap meeting|team leader|lunch\s*&?\s*learn|house meeting/i.test(lt)) tags.push('Meetings');
                else tags.push('Other');

                // Skip PM-Other events (uncategorized, not useful)
                if (tags.includes('Other')) continue;

                // Stream link: a specific hand-curated replay wins; otherwise board
                // meetings get the channel's streams page (live + archived board videos).
                // ET-or-UTC date check tolerates how all-day events land across timezones.
                const pmDayET = deriveDayET(eventDate.getTime());
                const pmDayUTC = eventDate.toISOString().slice(0, 10);
                const pmReplay = PM_REPLAY_LINKS.find(r => r.match.test(lt) && (r.date === pmDayET || r.date === pmDayUTC));
                const pmBoardStream = pmReplay ? pmReplay.url
                    : (/board/i.test(lt) ? 'https://www.youtube.com/@PennManorSchoolDistrict/streams' : '');

                // Same base title + same instant across schools → one merged row (below).
                const mergeKey = `${lowerTitle}|${eventDate.getTime()}`;
                const prior = pmGenPending.find(p => p.key === mergeKey);
                if (prior) {
                    schools.forEach(s => prior.schools.add(s));
                    continue;
                }
                // ALL-DAY rows (Adam, 2026-12-01): the district enters book fairs, chorus days,
                // assemblies and some concerts as ALL-DAY events — TEC sends 12:00:00 AM → 11:59:59 PM
                // Eastern — and the site printed "12:00 AM". Flagged allDay so the app prints "All
                // Day". Two signals, either is enough: TEC's own `all_day` (carried on the record as
                // ev.allDay since the REST migration, never read until now) OR the whole-day span
                // itself (midnight start AND 23:59:59 end, both read in Eastern so it holds across
                // the clock change). `date` and `endTime` are NOT touched — the event key is
                // title|date, so nothing re-keys, and a week-long Book Fair keeps its date range.
                const pmEtClock = d => (d && !isNaN(d.getTime())) ? new Intl.DateTimeFormat('en-GB', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(d) : '';
                const pmAllDayFlag = ev.allDay === true;
                const pmAllDaySpan = pmEtClock(eventDate) === '00:00:00' && pmEtClock(ev.end ? new Date(ev.end) : null) === '23:59:59';
                pmGenPending.push({
                    key: mergeKey, title, eventDate,
                    allDay: pmAllDayFlag || pmAllDaySpan, allDayFlag: pmAllDayFlag,
                    endTime: resolveEndTime({ origStart: ev.start, origEnd: ev.end, instanceStart: eventDate }),
                    schools: new Set(schools), venue: ev.location || '',
                    tags: [...new Set(tags)],
                    sourceLink: ev.url || "https://www.pennmanor.net/calendar/",
                    streamLink: pmBoardStream
                });
            }
        }
        let pmGenMerged = 0, pmGenPrefixed = 0;
        let pmGenAllDay = 0, pmGenAllDayFlag = 0;   // 2026-12-01: all-day rows, and how many of them TEC flagged itself
        for (const p of pmGenPending) {
            const schoolList = [...p.schools];
            const shorts = schoolList.map(pmSchoolShort);
            const longs = schoolList.map(pmSchoolLong);
            let title = p.title;
            if (schoolList.length && !pmTitleNamesSchool(title, shorts, longs)) {
                const joined = longs.length > 1 ? longs.slice(0, -1).join(', ') + ' & ' + longs[longs.length - 1] : longs[0];
                title = `${joined} ${title}`;
                pmGenPrefixed++;
            }
            if (schoolList.length > 1) pmGenMerged++;
            // District abbreviations spelled out on the general rows (2026-11-09): title and
            // location both ("HB PTO Mtg" @ "HB Library" -> "Hambright Elementary PTO Meeting"
            // @ "Hambright Elementary Library"). Athletics rows never pass through here.
            title = expandPmSchoolAbbr(title);
            const location = expandPmSchoolAbbr(p.venue || (schoolList.length ? schoolList.join(' · ') : 'Penn Manor School District'));
            events.push({
                title, date: p.eventDate.toISOString(),
                endTime: p.endTime,
                ...(p.allDay ? { allDay: true } : {}),
                location,
                tags: p.tags, price: "Free", ticketLink: "",
                sourceLink: p.sourceLink,
                streamLink: p.streamLink
            });
            pmGenCount++;
            if (p.allDay) { pmGenAllDay++; if (p.allDayFlag) pmGenAllDayFlag++; }
        }
        console.log(`✅ Penn Manor (general): ${pmGenCount} non-athletic events (${pmGenPrefixed} school-prefixed, ${pmGenMerged} multi-school merges; athletics come from the athletics-category feed below)`);
        if (pmGenAllDay) console.log(`  🗓 Penn Manor (general): ${pmGenAllDay} all-day row(s) flagged (TEC all_day on ${pmGenAllDayFlag}; ${pmGenAllDay - pmGenAllDayFlag} by whole-day span only)`);
        pmCarry.ok.general = true;
    } catch (e) { console.error("❌ Penn Manor error:", e.message); recordMiss('pennManorGeneral', 'Penn Manor calendar', e); pmCarryApply('general', 'Penn Manor (general)'); }

    // ===== 2a. PENN MANOR ATHLETICS (dedicated athletics-category iCal) =====
    // Penn Manor athletic SCHEDULES now come straight from the district's
    // "Athletics" category feed (same Tribe/WordPress platform as the general PM
    // calendar in section 2, just pre-filtered to athletics). The old approach of
    // detecting athletics inside the all-categories feed silently dropped sports
    // the AD scheduled but the site didn't surface in its default list (confirmed
    // missing: swimming, bowling). This feed is comprehensive: Cross Country,
    // Swimming, Bowling, Wrestling, Basketball, etc. Varsity + JV ONLY
    // (7th/8th/9th/freshman/jr-high dropped). Each game is emitted with the SAME
    // object shape + tags as the old PM athletic events, so the MaxPreps/Hudl score
    // matchers and the Hudl broadcast check (section 2b, which runs immediately
    // after this) attach scores + stream links with no changes. Runs before 2b on
    // purpose. SOURCE (changed 2026-09-05): the site's Events Calendar upgrade (ECPv6.17.x)
    // broke iCal pagination on this category feed - `tribe_paged=2` (and /page/2/, ?paged=2)
    // return ZERO events, so the old loop saw only the first 30 games (~6 days) and every
    // later game, including the whole varsity football season, was silently dropped. We now
    // read the TEC REST API instead (/wp-json/tribe/events/v1/events, server-reported
    // total_pages, 50/page, past+future in ONE start_date..end_date window) and map each
    // record into the same {uid,start,end,summary,description,url,location} shape the iCal
    // parser produced, so everything below this fetch is untouched. Description arrives as
    // HTML; <br>/<p> become newlines so the "Sport:/Level:/Site:" regexes still match.
    // Fallback if the REST call fails outright: the single-page iCal (?ical=1) so the
    // next few days still render rather than nothing.
    try {
        console.log("📡 Fetching Penn Manor Athletics (TEC REST API)...");
        let allPMAth = {};
        // Shared fetcher (defined above block 2) — same record shape this loop always read.
        try {
            const pmAthRest = await fetchPennManorRest('categories=athletics', 40);
            allPMAth = pmAthRest.records;
            console.log(`  → Penn Manor Athletics REST: ${pmAthRest.pages} page(s), ${Object.keys(allPMAth).length} records (server total ${pmAthRest.total})`);
        } catch (restErr) {
            console.log(`  ⚠️ Penn Manor Athletics REST failed (${restErr.message}) - falling back to single-page iCal`);
            recordMiss('pennManorAthletics', 'Penn Manor Athletics', 'REST failed, single-page iCal fallback: ' + restErr.message, { partial: true });
            const pageData = await ical.async.fromURL('https://www.pennmanor.net/events/category/athletics/list/?ical=1', { headers: baseHeaders });
            for (const [key, val] of Object.entries(pageData)) {
                if (val.type === 'VEVENT') allPMAth[val.uid || key] = val;
            }
        }

        let pmAthEmit = 0, pmAthDropLevel = 0;
        // Diagnostic: games the Level filter drops whose Level field is empty or matches no known
        // sub-varsity keyword - these could be real Varsity/JV games silently lost to a feed format
        // change, so we surface them in the run log (see manifest §8/§9).
        const pmAthSuspectDrops = [];
        // Sport-tag fallback bookkeeping (2026-09-18): which Sport: values needed
        // the word-boundary rescue, and which still resolve to nothing.
        const pmAthSportFallback = new Map();   // sportRaw -> count (rescued)
        const pmAthSportUnknown = new Map();    // sportRaw -> count (still bare Athletics)
        const PM_SUBVARSITY_RE = /\b(?:7th|8th|9th|seventh|eighth|ninth|freshman|frosh|jr\.?\s*high|junior\s*high|j\.?h\.?|middle\s*school)\b/i;
        for (const ev of Object.values(allPMAth)) {
            const eventDate = new Date(ev.start);
            if (isNaN(eventDate.getTime()) || eventDate < pastDate || eventDate >= futureDate) continue;

            const title = (ev.summary || 'Penn Manor Athletics')
                .replace(/\s*@\s*\d{1,2}(?::\d{2})?\s*[ap]\.?m\.?\s*$/i, '')
                .trim();
            const lowerTitle = title.toLowerCase();
            const desc = ev.description || '';

            // Feed is games-only, but guard against any non-game rows defensively
            if (/\bpractice\b|\bscrimmage\b|\bopen gym\b|\btryout/i.test(lowerTitle)) continue;

            // Structured description fields: "Sport: X", "Level: <Gender> <Level>", "Site: <venue>"
            // Stop at a newline OR at the next "Label:" token - some rows (seen on football)
            // arrive as one unbroken line, and without the lookahead "Sport:" swallowed the rest.
            const PM_ATH_FIELD_END = '(?=\\s*(?:Sport|Level|Team|Site|Subsite):|\\\\n|\\n|$)';
            const sportRaw = ((desc.match(new RegExp('Sport:\\s*(.+?)' + PM_ATH_FIELD_END, 'i')) || [])[1] || '').trim();
            const levelRaw = ((desc.match(new RegExp('Level:\\s*(.+?)' + PM_ATH_FIELD_END, 'i')) || [])[1] || '').trim();
            const siteRaw  = ((desc.match(new RegExp('(?<!Sub)Site:\\s*(.+?)' + PM_ATH_FIELD_END, 'i'))  || [])[1] || '').trim();

            // Varsity + JV only — drop 7th/8th/9th/freshman/jr-high
            const isVarsity = /\bvarsity\b/i.test(levelRaw);
            const isJV = /\bjv\b/i.test(levelRaw);
            const isUnified = /\bunified\b/i.test(levelRaw);
            if (!(isVarsity || isJV || isUnified)) {
                pmAthDropLevel++;
                recordSkip('pm-sub-varsity', {}, { countOnly: true });
                if (!levelRaw || !PM_SUBVARSITY_RE.test(levelRaw)) {
                    pmAthSuspectDrops.push(`${title} [Level: ${levelRaw || '(empty)'}]`);
                }
                continue;
            }

            const tags = ["PM", "Athletics"];
            if (isVarsity && !isJV) tags.push('Varsity');
            if (isJV) tags.push('JV');
            if (isUnified) tags.push('Unified');

            // Gender (Level carries it; fall back to title). Unified is coed - no gender tag.
            if (!isUnified) {
                if (/\bgirls?\b|girl's/i.test(levelRaw) || /\bgirls\b/i.test(lowerTitle)) tags.push('Girls');
                if (/\bboys?\b|boy's/i.test(levelRaw)   || /\bboys\b/i.test(lowerTitle))  tags.push('Boys');
            }

            // Home vs Away: "vs" = home, "@" = away (mirrors section 2)
            if (lowerTitle.includes(' vs ')) tags.push("Home Game Mode");

            // Sport tag from the authoritative Sport: field, normalized to sportsList casing.
            // Unified is a coed program - tag it as its own sport (Unified Track & Field /
            // Unified Bocce) so it is followable instead of bare Athletics.
            if (isUnified) {
                tags.push((/bocce/i.test(lowerTitle) || /bocce/i.test(sportRaw)) ? 'Unified Bocce' : 'Unified Track & Field');
            } else {
                // Exact match first; then the sport as a WORD inside the Sport: value
                // ("Girls Lacrosse", "Lacrosse - Girls"); then inside the title. The
                // exact-only form shipped 22 lacrosse rows as bare Athletics (2026-09-18).
                const wordRe = s => new RegExp('\\b' + s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'i');
                let sportCanon = sportsList.find(s => s.toLowerCase() === sportRaw.toLowerCase());
                if (!sportCanon) {
                    sportCanon = sportsList.find(s => wordRe(s).test(sportRaw)) || sportsList.find(s => wordRe(s).test(title));
                    if (sportCanon) pmAthSportFallback.set(sportRaw || '(empty)', (pmAthSportFallback.get(sportRaw || '(empty)') || 0) + 1);
                }
                if (sportCanon) tags.push(sportCanon);
                // Bocce (2026-10-13): PM's only bocce program is Unified, but the
                // feed can post it under a plain Level (no "Unified" word), so it
                // fell to bare Athletics. Route to the Unified Bocce tag so the
                // row is followable from the Unified Bocce tile.
                else if (/\bbocce\b/i.test(sportRaw)) { tags.push('Unified Bocce'); pmAthSportFallback.set(sportRaw, (pmAthSportFallback.get(sportRaw) || 0) + 1); }
                else if (sportRaw) { tags.push('Athletics'); pmAthSportUnknown.set(sportRaw, (pmAthSportUnknown.get(sportRaw) || 0) + 1); } // not in sportsList - keep tagged
            }

            // Display location: prefer the venue name (Site:) over the raw address
            let loc = siteRaw || ev.location || 'Penn Manor School District';
            // Bare "Millersville University" site (2026-10-07): the feed uses the
            // campus name for every PM game hosted at MU, so the venue matcher can't
            // place it (the bare string is shared with intramurals, Homecoming, camps
            // -- an alias would route them all to the stadium). Sharpen by SPORT to
            // the two existing alias targets: football/cheer -> Chryst Field
            // (Biemesderfer), swimming -> Anttonen Natatorium (Pucillo). The strings
            // below normalize to the live venue-aliases.json keys -- keep them in sync.
            // Other sports stay on the bare string (honest: no better venue known).
            if (/^\s*millersville\s+university\s*$/i.test(loc)) {
                if (tags.includes('Football') || tags.includes('Cheerleading')) loc = 'Millersville University - Chryst Field';
                else if (tags.includes('Swimming')) loc = 'Millersville, PA - Anttonen Natatorium';
            }

            events.push({
                title, date: eventDate.toISOString(),
                endTime: resolveEndTime({ origStart: ev.start, origEnd: ev.end, instanceStart: eventDate }),
                location: loc,
                tags: [...new Set(tags)], price: "Free", ticketLink: "",
                sourceLink: ev.url || "https://www.pennmanor.net/events/category/athletics/",
                gameResult: '', gameScore: '',
                streamLink: '',
                isLive: false,
                // 2026-12-11: an all-day athletics entry (TEC all_day, or midnight / 12:01 AM Eastern)
                // printed "12:01 AM". No start time is known, so it reads "Time TBA".
                ...((ev.allDay === true || /^00:0[01]$/.test(eventDate.toLocaleTimeString('en-GB', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit' }))) ? { allDay: true, timeTBA: true } : {})
            });
            pmAthEmit++;
        }
        console.log(`✅ Penn Manor Athletics: ${pmAthEmit} games (Varsity/JV) emitted, ${pmAthDropLevel} sub-varsity dropped`);
        const fmtMap = m => Array.from(m.entries()).map(([k, v]) => `"${k}"×${v}`).join(', ');
        if (pmAthSportFallback.size) console.log(`  ℹ️ Penn Manor Athletics: ${Array.from(pmAthSportFallback.values()).reduce((a, b) => a + b, 0)} sport tag(s) via fallback (Sport: field not an exact sportsList name) — ${fmtMap(pmAthSportFallback)}`);
        if (pmAthSportUnknown.size) console.log(`  ⚠️ Penn Manor Athletics: unrecognized Sport: value(s) tagged bare Athletics — ${fmtMap(pmAthSportUnknown)}`);
        pmCarry.ok.athletics = true;
        if (pmAthSuspectDrops.length) {
            console.log(`  ⚠️ Penn Manor Athletics: ${pmAthSuspectDrops.length} drop(s) with empty/unrecognized Level - verify the Level field format in the feed (a real Varsity/JV game may be getting dropped):`);
            pmAthSuspectDrops.slice(0, 20).forEach(t => console.log(`       - ${t}`));
            if (pmAthSuspectDrops.length > 20) console.log(`       ...and ${pmAthSuspectDrops.length - 20} more`);
        }
    } catch (e) { console.error("❌ Penn Manor Athletics error:", e.message); recordMiss('pennManorAthletics', 'Penn Manor Athletics', e); pmCarryApply('athletics', 'Penn Manor Athletics'); }

    // ===== 2a-fold. PENN MANOR TOURNAMENT DAYS (2026-12-11) -- see pmTournamentCollapse() =====
    // Must stay AFTER section 2a and BEFORE the results passes (PA-Wrestling puts the
    // tournament's name and placement on the one row this leaves).
    try {
        const pmT = pmTournamentCollapse(events, deriveDayET);
        if (pmT.days) console.log(`🏟 Penn Manor tournaments: ${pmT.days} team-day(s) folded into one row each, ${pmT.folded} per-school row(s) removed — ${pmT.notes.slice(0, 12).join('; ')}${pmT.notes.length > 12 ? '; …' : ''}`);
    } catch (e) { console.log('  ⚠️ Penn Manor tournaments: fold skipped — ' + e.message); }

    // ===== 2a-named. PENN MANOR GAMES INSIDE A NAMED TOURNAMENT (2026-12-29) -- see pmNamedEventGames() =====
    // Must stay AFTER 2a-fold and BEFORE 2a-post, section 2b (Hudl pairs by opponent) and every results pass.
    try {
        const pmN = pmNamedEventGames(events, deriveDayET);
        if (pmN.named || pmN.neutral || pmN.dropped || pmN.moved || pmN.retitled) console.log(`🏷 Penn Manor named events: ${pmN.named} game(s) given the event's name, ${pmN.neutral} neutral-site ("@" → "vs"), ${pmN.dropped} name-only row(s) removed, ${pmN.moved} moved to a day still to be posted, ${pmN.retitled} repeated-sport title(s) trimmed — ${pmN.notes.slice(0, 8).join('; ')}${pmN.notes.length > 8 ? '; …' : ''}`);
    } catch (e) { console.log('  ⚠️ Penn Manor named events: skipped — ' + e.message); }

    // ===== 2a-post. PENN MANOR POSTSEASON — pm-postseason.json (hand-curated, 2026-11-04) =====
    // The district's TEC feed carries NO playoff marker (tonight's D3 semifinal looked like any
    // game, priced "Free") and sometimes no playoff row at all (the D3 6A football game vs
    // Cumberland Valley at Chryst Field, 2026-11-06, was absent). District 3 and PIAA sell every
    // playoff ticket through HomeTown Ticketing, which sits behind a Cloudflare managed challenge
    // (curl → "Just a moment…"), so this is curated, not harvested: one entry per playoff game.
    // Match-first by ET day + sport + gender against any PM varsity row already in `events`
    // (TEC-fed OR carried forward — so a created row never duplicates on a carry-forward run):
    // stamp round / price / ticketLink / streamLink. No match → CREATE the row in §2a's exact
    // shape; the tags are what lib/eventMatch.js and events.ics.php key on, so Hard Rule 7 holds
    // with NO change in either. price/ticketLink only while the game hasn't ended (the modal's
    // Buy Tickets CTA has no past guard); round always. Must stay BEFORE §2b (Hudl) and the
    // D3/MaxPreps score blocks so streams and scores attach to created rows.
    // Log contract: `🏆 PM postseason: N stamped, M created, K past (T entries)` every run the
    // file exists; `⚠️ PM postseason: … skipped` names a malformed entry.
    try {
        const postPath = path.join(__dirname, '../pm-postseason.json');
        if (fs.existsSync(postPath)) {
            const postRaw = JSON.parse(fs.readFileSync(postPath, 'utf8'));
            const postList = Array.isArray(postRaw) ? postRaw : (Array.isArray(postRaw.games) ? postRaw.games : []);
            const postNowMs = Date.now();
            let postStamped = 0, postCreated = 0, postPast = 0; const postBad = [];
            const postIsPmVarsity = ev => { const t = ev.tags || []; return t.includes('PM') && t.includes('Athletics') && !t.includes('JV') && !t.includes('Jr High'); };
            for (const g of postList) {
                // Date-only entry = time TBA (2026-11-11): the bracket names the day before PIAA posts
                // the time/site. Anchor at 17:00Z (noon EST / 1 PM EDT — the same ET day either way).
                const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(String(g.date || '').trim());
                const ms = dateOnly ? Date.parse(String(g.date).trim() + 'T17:00:00Z') : new Date(g.date).getTime();
                const sport = sportsList.find(s => s.toLowerCase() === String(g.sport || '').trim().toLowerCase());
                const gender = /^girls$/i.test(String(g.gender || '').trim()) ? 'Girls' : /^boys$/i.test(String(g.gender || '').trim()) ? 'Boys' : '';
                if (isNaN(ms) || !sport || !gender || !g.round) { postBad.push(JSON.stringify(g).slice(0, 140)); continue; }
                const day = deriveDayET(ms);
                let row = events.find(ev => { const t = ev.tags || []; return postIsPmVarsity(ev) && t.includes(sport) && t.includes(gender) && deriveDayET(new Date(ev.date).getTime()) === day; });
                if (!row) {
                    const site = String(g.site || 'A').trim().toUpperCase();
                    const opp = String(g.opponent || 'TBA').trim();
                    const tags = ['PM', 'Athletics', 'Varsity', gender, sport];
                    if (site === 'H') tags.push('Home Game Mode');
                    const hours = sport === 'Football' ? 3 : 2;
                    row = {
                        title: `${gender} Varsity ${sport} ${site === 'A' ? '@' : 'vs'} ${opp}`,
                        date: new Date(ms).toISOString(),
                        endTime: new Date(ms + (dateOnly ? 11 : hours) * 3600e3).toISOString(),   // TBA: through end of the ET day
                        ...(dateOnly ? { allDay: true, timeTBA: true } : {}),
                        location: g.location || (site === 'H' ? (sport === 'Football' ? 'Millersville University - Chryst Field' : 'Penn Manor High School') : opp),
                        tags, price: 'Free', ticketLink: '',
                        sourceLink: g.ticketLink || 'https://www.pennmanor.net/events/category/athletics/',
                        gameResult: '', gameScore: '',
                        streamLink: '',
                        isLive: false
                    };
                    if (site === 'N') row.neutralSite = true;
                    events.push(row); postCreated++;
                } else {
                    postStamped++;
                    // The entry's SITE applies to a stamped feed row too (2026-11-15): Penn Manor
                    // posted the 11-17 PIAA semifinal at Exeter Township as "@ Parkland High School".
                    // N → "vs" + neutralSite; H → "vs"; A / blank → untouched. Location: the row's
                    // own venue text wins; the entry's fills it only when the row has none.
                    const stampSite = String(g.site || '').trim().toUpperCase();
                    if (stampSite === 'N' || stampSite === 'H') {
                        row.title = String(row.title || '').replace(/\s@\s/, ' vs ');
                        if (stampSite === 'N') row.neutralSite = true;
                        if (!row.location && g.location && !/site tba/i.test(g.location)) row.location = String(g.location).trim();
                    }
                    // A carried-forward TBA row meets the entry's real time: take it (2026-11-11).
                    if (row.timeTBA && !dateOnly) {
                        row.date = new Date(ms).toISOString();
                        row.endTime = new Date(ms + (sport === 'Football' ? 3 : 2) * 3600e3).toISOString();
                        delete row.allDay; delete row.timeTBA;
                    }
                }
                row.round = String(g.round).trim();
                row.postseason = true;
                const ended = ms + (dateOnly ? 11 : 4) * 3600e3 < postNowMs;
                if (!ended && g.price) row.price = String(g.price).trim();
                if (!ended && g.ticketLink) row.ticketLink = String(g.ticketLink).trim();
                if (g.streamLink) row.streamLink = String(g.streamLink).trim();
                if (g.gameResult && g.gameScore && !row.gameResult) { row.gameResult = String(g.gameResult); row.gameScore = String(g.gameScore); row.scoreSource = 'postseason'; }
                if (ms < postNowMs) postPast++;
            }
            console.log(`🏆 PM postseason: ${postStamped} stamped, ${postCreated} created, ${postPast} past (${postList.length} entries in pm-postseason.json)`);
            if (postBad.length) { console.log(`  ⚠️ PM postseason: ${postBad.length} entry(ies) skipped — need date, sport (a sportsList name), gender (Boys|Girls), round:`); postBad.forEach(b => console.log(`     • ${b}`)); }
        }
    } catch (e) { console.log(`  ⚠️ PM postseason error: ${e.message}`); }

    // ===== 2b. HUDL BROADCAST CHECK (Penn Manor) =====
    // Hoisted for the sourceHealth invariants in status.json (see the status block).
    let pmHudlMatched = 0, pmHudlWithBroadcasts = 0;
    let pmHudlCheck = null;   // 2026-11-24: PM-vs-Hudl schedule cross-check summary (status.json)
    try {
        console.log("📡 Checking Hudl broadcasts for PM games...");
        const hudlQuery = `query Web_Fan_GetScheduleEntrySummaries_r1($input: GetScheduleEntryPublicSummariesInput!) {
  scheduleEntryPublicSummaries(input: $input) {
    items {
      gameType genderId id internalId
      opponentDetails { name shortName __typename }
      scheduleEntryId scheduleEntryLocation scheduleEntryOutcome
      score1 score2 sportId teamId timeUtc broadcastStatus
      __typename
    }
    totalCount __typename
  }
}`;
        // Query in weekly chunks to avoid hitting limits
        const hudlBroadcasts = new Map(); // key: YYYY-MM-DD|sportId|genderId -> broadcast info
        const hudlScores = new Map(); // key: YYYY-MM-DD|sportId|genderId -> score info
        const hudlAllEntries = new Map(); // key: YYYY-MM-DD|sportId|genderId -> all tracked games
        const hudlItems = [];   // 2026-11-24: every entry (time, team, opponent) for the schedule cross-check
        let totalHudlEntries = 0, broadcastCount = 0, scoreCount = 0;

        // Query Hudl in chunks, handling pagination
        const chunkSize = 30 * 24 * 60 * 60 * 1000; // 30 days
        let hudlStart = pastDate.getTime();
        const hudlEnd = futureDate.getTime();
        const sportIdsSeen = new Set();

        while (hudlStart < hudlEnd) {
            const chunkEnd = Math.min(hudlStart + chunkSize, hudlEnd);
            let cursor = null;
            let hasMore = true;

            while (hasMore) {
                const inputVars = {
                    sortType: 'SCHEDULE_ENTRY_DATE',
                    schoolIds: ['U2Nob29sNjcyNw=='],
                    filterStartDate: new Date(hudlStart).toISOString(),
                    filterEndDate: new Date(chunkEnd).toISOString(),
                    sortByAscending: true,
                    first: 100
                };
                if (cursor) inputVars.after = cursor;

                const res = await fetch('https://www.hudl.com/api/public/graphql/query', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        operationName: 'Web_Fan_GetScheduleEntrySummaries_r1',
                        variables: { input: inputVars },
                        query: hudlQuery
                    })
                });

                if (res.ok) {
                    const data = await res.json();
                    // GraphQL endpoints return 200 OK even on schema errors. The
                    // errors appear in the body's `errors` array. Without logging
                    // this, a schema rejection silently produces zero results —
                    // same shape as "no games scheduled this week." Matches the
                    // pattern used for MU Hudl below.
                    if (data?.errors?.length) {
                        const summary = data.errors.map(e => e.message || JSON.stringify(e)).join(' | ');
                        console.log(`  ⚠️ PM Hudl GraphQL errors: ${summary.substring(0, 300)}`);
                        recordMiss('pmHudl', 'Hudl broadcasts (Penn Manor)', 'GraphQL errors: ' + summary, { partial: true });
                    }
                    const result = data?.data?.scheduleEntryPublicSummaries;
                    const items = result?.items || [];
                    totalHudlEntries += items.length;

                    for (const item of items) {
                        sportIdsSeen.add(`${item.sportId}:g${item.genderId}`);
                        hudlItems.push({ timeUtc: item.timeUtc, sportId: item.sportId, genderId: item.genderId, teamId: item.teamId, scheduleEntryId: item.scheduleEntryId, id: item.id, broadcastStatus: item.broadcastStatus, score1: item.score1, score2: item.score2, outcome: item.scheduleEntryOutcome, opp: (item.opponentDetails && (item.opponentDetails.name || item.opponentDetails.shortName)) || '' });
                        const gameDate = new Date(item.timeUtc).toISOString().split('T')[0];
                        const key = `${gameDate}|${item.sportId}|${item.genderId}`;

                        // Store ALL entries (for highlight links on past games)
                        if (!hudlAllEntries.has(key)) {
                            hudlAllEntries.set(key, {
                                id: item.id,
                                timeUtc: item.timeUtc
                            });
                        }

                        // Store broadcast info (full replays / livestreams)
                        if (item.broadcastStatus !== null && item.broadcastStatus !== undefined) {
                            hudlBroadcasts.set(key, {
                                id: item.id,
                                scheduleEntryId: item.scheduleEntryId,
                                broadcastStatus: item.broadcastStatus,
                                timeUtc: item.timeUtc
                            });
                            broadcastCount++;
                        }

                        // Store scores (for all entries that have them)
                        if (item.score1 !== null && item.score2 !== null) {
                            const outcome = item.scheduleEntryOutcome;
                            const result = outcome === 1 ? 'W' : outcome === 2 ? 'L' : outcome === 3 ? 'T' : '';
                            if (result) {
                                hudlScores.set(key, {
                                    result,
                                    score: `${item.score1}-${item.score2}`,
                                    timeUtc: item.timeUtc
                                });
                                scoreCount++;
                            }
                        }
                    }

                    hasMore = result?.pageInfo?.hasNextPage || false;
                    cursor = result?.pageInfo?.endCursor || null;
                    if (items.length === 0) hasMore = false;
                } else {
                    // Non-2xx response. Log status + a snippet of the body so
                    // schema/auth changes don't silently disappear. Matches
                    // the MU Hudl error-logging pattern below.
                    const body = await res.text().catch(() => '');
                    console.log(`  ⚠️ PM Hudl HTTP ${res.status}: ${body.substring(0, 200)}`);
                    recordMiss('pmHudl', 'Hudl broadcasts (Penn Manor)', 'HTTP ' + res.status, { partial: true });
                    hasMore = false;
                }
            }
            hudlStart = chunkEnd;
        }

        console.log(`  📺 Hudl: ${totalHudlEntries} schedule entries, ${broadcastCount} with broadcasts, ${scoreCount} with scores`);

        // Hudl sportId -> sport tag. ONLY ids seen on Penn Manor's own Hudl teams (read from the
        // team list 2026-12-11): 1 Football, 2 Basketball, 4 Volleyball, 6 Soccer, 7 Lacrosse,
        // 14 Field Hockey. The old table guessed the rest and had 6 as softball and 14 as golf,
        // so girls soccer and field hockey never matched. An id that is not here is LEARNED by
        // pmHudlPair() from that team's opponents and named in the log -- add it here then.
        const hudlSportMap = {
            1: 'football', 2: 'basketball', 4: 'volleyball',
            6: 'soccer', 7: 'lacrosse', 14: 'field hockey'
        };
        const sportToHudlId = {};
        for (const [id, name] of Object.entries(hudlSportMap)) sportToHudlId[name] = parseInt(id);

        // Pair each Hudl entry with ONE Penn Manor row (2026-12-11, pmHudlPair): Eastern day,
        // boys/girls, sport, opponent, and the right level. Broadcast link, the generic day
        // link for a past game, and (later, in the HUDL SCORES step) the score all follow
        // that pairing.
        const hudlPair = pmHudlPair(events, hudlItems, hudlSportMap, deriveDayET);
        let matchCount = 0, highlightCount = 0;
        for (const [ev, it] of hudlPair.pairs) {
            const watchDate = new Date(it.timeUtc).toISOString();
            const hudlLink = `https://fan.hudl.com/usa/pa/millersville/organization/6727/penn-manor-high-school/schedule?date=${encodeURIComponent(watchDate)}&range=Day&s=${encodeURIComponent(it.id)}`;
            if (it.broadcastStatus !== null && it.broadcastStatus !== undefined) {
                ev.streamLink = hudlLink;   // actual stream / livestream
                matchCount++;
            } else if (new Date(ev.date) < now) {
                // No broadcast -- only link past games for potential highlights
                ev.streamLink = hudlLink;
                ev._hudlDayLink = true;   // 2026-12-11: generic day link; a real clip replaces it below
                highlightCount++;
            }
            // Update isLive if stream link was added and game is happening now
            if (ev.streamLink && !ev.isLive) {
                const evStart = new Date(ev.date);
                const evEnd = new Date(evStart.getTime() + 2*60*60*1000);
                if (now >= evStart && now <= evEnd && !ev.gameResult) {
                    ev.isLive = true;
                }
            }
        }
        console.log(`  📺 Matched ${matchCount} broadcasts, ${highlightCount} highlight links`);
        {
            const learned = Object.entries(hudlPair.learnedSports).map(([id, s]) => `${id} = ${s}`).join(', ');
            const unknown = Object.entries(hudlPair.unknownSportIds).map(([id, n]) => `${id} \u00d7${n}`).join(', ');
            console.log(`  🔗 Hudl pairing: ${hudlPair.pairs.size} of ${hudlPair.entries} entries on a game row (${hudlPair.varsity} Varsity, ${hudlPair.jv} JV); ${hudlPair.folded} listed twice, ${hudlPair.unpaired} with no row (freshman games, scrimmages, other schools' games); ${Object.keys(hudlPair.levels).length} team level(s) learned`);
            if (learned) console.log(`  ℹ️ Hudl sport id(s) learned from opponents, not in the table: ${learned} -- add to hudlSportMap`);
            if (unknown) console.log(`  ⚠️ Hudl sport id(s) not in the table and not learnable yet: ${unknown} -- those entries were skipped`);
        }
        pmHudlMatched = matchCount; pmHudlWithBroadcasts = broadcastCount;
        // Schedule cross-check (2026-11-24): Penn Manor calendar vs Hudl, log-only. Its own
        // try/catch: a failure here must never disturb the broadcast/score matching above.
        try {
            pmHudlCheck = crossCheckPmHudl(hudlItems, events, hudlSportMap);
            console.log(`  🧭 PM vs Hudl schedule check: ${pmHudlCheck.checked} upcoming game(s) compared, ${pmHudlCheck.agree} agree (within ${pmHudlCheck.toleranceMin} min), ${pmHudlCheck.flagCount} flagged; ${pmHudlCheck.unlisted} Hudl entr${pmHudlCheck.unlisted === 1 ? 'y' : 'ies'} with no site game, ${pmHudlCheck.teamsLeveled} Hudl team(s) recognized`);
            pmHudlCheck.flags.forEach(f => console.log(`     • [${f.kind}] ${f.team} — site: ${f.site} | Hudl: ${f.hudl}`));
        } catch (e) { console.log(`  ⚠️ PM vs Hudl schedule check error: ${e.message}`); }
        // Store for score matching after MaxPreps
        global._hudlScores = hudlScores;
        global._hudlPairs = hudlPair.pairs;
        global._hudlSportToId = sportToHudlId;

        // Highlight reels (2026-12-11): the clips on the school's Hudl video page, tied to
        // their game rows by pmHighlightsAttach(). Own try/catch and own miss key: a failure
        // here never disturbs the broadcast/score matching above, and the link carry-forward
        // below keeps the clips the last good run had.
        try {
            const hlQuery = `query Web_Fan_GetHighlightReelSummaries_r1($input: GetHighlightReelSummariesInput!) { highlightReelSummaries(input: $input) { edges { node { createdAt gameDateUtc durationInMs id isAutoGen ownerId ownerType teamInfo { games { gameId scheduleEntryId } sportId teamId } thumbnail title } } pageInfo { endCursor hasNextPage } totalCount } }`;
            const hlReels = [];
            let hlCursor = null, hlOk = true;
            for (let page = 0; page < PM_HL_MAX_PAGES; page++) {
                const hlInput = { excludePrivateTeamHighlights: true, first: 50, includeDeleted: false, includeDrafts: false, overridePrivacy: false, sortByAscending: false, sortType: 'HIGHLIGHT_CREATION_DATE', usePrimary: false, schoolIds: ['U2Nob29sNjcyNw=='], teamIds: [] };
                if (hlCursor) hlInput.after = hlCursor;
                const hlRes = await fetch('https://www.hudl.com/api/public/graphql/query', {
                    method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(15000),
                    body: JSON.stringify({ operationName: 'Web_Fan_GetHighlightReelSummaries_r1', variables: { input: hlInput }, query: hlQuery })
                });
                if (!hlRes.ok) { hlOk = false; console.log(`  ⚠️ PM Hudl highlights HTTP ${hlRes.status}`); recordMiss('pmHudlHighlights', 'Hudl highlights (Penn Manor)', 'HTTP ' + hlRes.status); break; }
                const hlData = await hlRes.json();
                if (hlData.errors && hlData.errors.length) {
                    const summary = hlData.errors.map(er => er.message || JSON.stringify(er)).join(' | ');
                    hlOk = false; console.log(`  ⚠️ PM Hudl highlights GraphQL errors: ${summary.substring(0, 300)}`);
                    recordMiss('pmHudlHighlights', 'Hudl highlights (Penn Manor)', 'GraphQL errors: ' + summary); break;
                }
                const conn = hlData.data && hlData.data.highlightReelSummaries;
                const nodes = ((conn && conn.edges) || []).map(ed => ed && ed.node).filter(Boolean);
                hlReels.push(...nodes);
                const oldest = nodes.reduce((mn, nd) => { const v = Date.parse(nd.gameDateUtc || nd.createdAt || ''); return isNaN(v) ? mn : Math.min(mn, v); }, Infinity);
                if (!nodes.length || !(conn.pageInfo && conn.pageInfo.hasNextPage) || oldest < pastDate.getTime()) break;
                hlCursor = conn.pageInfo.endCursor;
            }
            if (hlOk && !hlReels.length) { hlOk = false; console.log('  ⚠️ PM Hudl highlights: the feed answered with no reels at all'); recordMiss('pmHudlHighlights', 'Hudl highlights (Penn Manor)', 'no reels returned'); }
            if (hlOk) {
                for (const ev of events) { if (ev && (ev.highlightLink || ev.highlightThumb || ev.highlightDur)) { delete ev.highlightLink; delete ev.highlightThumb; delete ev.highlightDur; } }
                const hl = pmHighlightsAttach(events, hlReels, hudlItems, hudlSportMap, deriveDayET, pastDate.getTime());
                let dayLinksReplaced = 0;
                for (const ev of events) { if (ev && ev._hudlDayLink && ev.highlightLink) { delete ev.streamLink; dayLinksReplaced++; } }
                const teams = Object.entries(hl.byTeam).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(' · ');
                console.log(`  🎬 Hudl highlights: ${hl.reels} reel(s) read, ${hl.inWindow} in the window, ${hl.attached} on game rows${teams ? ' (' + teams + ')' : ''}; ${hl.extra} second clip(s) for a game that already has one, ${hl.unmatched.length} with no matching game, ${dayLinksReplaced} generic Hudl day link(s) replaced`);
                hl.unmatched.slice(0, 8).forEach(u => console.log(`     • ${u}`));
            }
        } catch (e) { console.log(`  ⚠️ PM Hudl highlights error: ${e.message}`); recordMiss('pmHudlHighlights', 'Hudl highlights (Penn Manor)', e); }

    } catch (e) { console.log(`  ⚠️ Hudl broadcast check error: ${e.message}`); recordMiss('pmHudl', 'Hudl broadcasts (Penn Manor)', e); }

    for (const ev of events) { if (ev && ev._hudlDayLink) delete ev._hudlDayLink; }   // 2026-12-11: build-time mark only

    // ===== 2c. HUDL BROADCAST CHECK (Millersville University Athletics) =====
    //
    // Hoisted outside the try-block so it survives partial failures (we still
    // record "0 broadcasts matched" in status.sources, which the dashboard's
    // degradation detector compares against the rolling 7-day median to flag
    // silent breakage — same mechanism that protects the per-source counts).
    let muHudlMatchCount = 0;
    let muHudlInWindow = 0;   // broadcasts inside our date window (denominator for the sourceHealth pair-ratio invariant)
    //
    // MU broadcasts on PSAC Sports Digital Network (https://psacsportsdigitalnetwork.com/
    // millersvilleathletics/), which is powered by Hudl TV (BlueFrame became Hudl in
    // 2022). The user-facing per-game URL is:
    //
    //   https://psacsportsdigitalnetwork.com/millersvilleathletics/?B=<broadcastId>
    //
    // where <broadcastId> is the numeric ID returned by Hudl's `internalId` field
    // on the Broadcast record.
    //
    // PRIOR APPROACH (broken Apr 2026): we joined `scheduleEntryPublicSummaries`
    // items to events by date+sport+gender, then built a `fan.hudl.com/.../&s=<id>`
    // URL. Two failures:
    //   1. The schedule-entries query started returning empty for MU. PSAC
    //      registers broadcasts directly without back-linking to scheduled entries
    //      (scheduleEntryId is null on every MU broadcast we've seen), so this
    //      query was never going to be a reliable source.
    //   2. Even if it had returned data, the `s=<id>` URL pointed at fan.hudl.com,
    //      not the PSAC-branded site users expect.
    //
    // CURRENT APPROACH: query the broadcasts list directly. We pull all current
    // (LIVE + UPCOMING) broadcasts in one page and a date-bounded page of
    // ARCHIVED broadcasts, parse each broadcast's `title` for sport + opponent +
    // game-number, and match against MU events by (date, sport). Doubleheaders
    // are handled by sorting both broadcasts and events for a given date+sport,
    // then assigning earliest-to-earliest. The output URL is the PSAC-branded
    // form with the `internalId` as the `?B=` value.
    //
    // This block OVERRIDES the Sidearm streamLink for MU games when Hudl has a
    // broadcast entry. Combined with the earlier defensive filter (which strips
    // generic PSAC URLs from non-live games), the net effect is: upcoming
    // games without a Hudl broadcast show no Watch button; upcoming games with
    // a Hudl broadcast get a working per-game URL; live and past games work
    // the same as before, improved by specific archive URLs where available.
    try {
        console.log("📡 Checking Hudl broadcasts for MU games...");
        const muBroadcastQuery = `query Web_Fan_GetBroadcasts_r1($input: GetBroadcastsPaginatedInput!) {
  broadcasts(input: $input) {
    edges {
      node {
        broadcastDateUtc
        broadcastId
        internalId
        siteId
        status
        title
        __typename
      }
      cursor
      __typename
    }
    pageInfo { endCursor hasNextPage __typename }
    totalCount
    __typename
  }
}`;

        // Fetch one page of the broadcasts list. The Hudl API tightened in early
        // 2026 and now requires `x-hudl-usehotchocolate: 100` plus a browser-like
        // origin/referer; without those it returns empty results silently. We
        // send the same headers fan.hudl.com sends.
        const fetchBroadcastPage = async (statusFilter, cursor) => {
            const inputVars = {
                first: 100,
                sortByAscending: false,
                sortType: 'BROADCAST_DATE',
                schoolIds: ['U2Nob29sMTIwNjA='],
                teamIds: [],
                broadcastStatusFilter: statusFilter
            };
            if (cursor) inputVars.after = cursor;

            const res = await fetch('https://www.hudl.com/api/public/graphql/query', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'x-hudl-usehotchocolate': '100',
                    'origin': 'https://fan.hudl.com',
                    'referer': 'https://fan.hudl.com/',
                    'user-agent': 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Mobile Safari/537.36'
                },
                body: JSON.stringify({
                    operationName: 'Web_Fan_GetBroadcasts_r1',
                    variables: { input: inputVars },
                    query: muBroadcastQuery
                })
            });
            if (!res.ok) {
                const body = await res.text().catch(() => '');
                console.log(`  ⚠️ MU Hudl HTTP ${res.status} on ${statusFilter}: ${body.substring(0, 200)}`);
                recordMiss('muHudlBroadcasts', 'Hudl broadcasts (MU)', 'HTTP ' + res.status + ' on ' + statusFilter, { partial: true });
                return null;
            }
            const json = await res.json();
            // GraphQL endpoints return 200 OK even on schema errors. The errors
            // appear in the body's `errors` array. Without logging this, a
            // schema rejection (e.g. removing `durationSeconds` because it
            // wasn't really on the Broadcast type) silently produces zero
            // results — the same shape as "no broadcasts available."
            if (json?.errors?.length) {
                const summary = json.errors.map(e => e.message || JSON.stringify(e)).join(' | ');
                console.log(`  ⚠️ MU Hudl GraphQL errors on ${statusFilter}: ${summary.substring(0, 300)}`);
                recordMiss('muHudlBroadcasts', 'Hudl broadcasts (MU)', 'GraphQL errors on ' + statusFilter + ': ' + summary, { partial: true });
            }
            return json;
        };

        // Parse a broadcast title into the sport name. Hudl's title format we've
        // observed:
        //   "Baseball vs. West Chester (Game 1)"
        //   "Softball vs. Bloomsburg (Game 2)"
        //   "Lacrosse vs. Bloomsburg"
        //   "Baseball vs. Wilmington "                 (note trailing space)
        //   "Millersville Invite"                      (track meet — no opponent)
        //
        // Returns the lowercased sport word, or null if the title doesn't fit any
        // expected shape. The sport word is matched against event tags in the
        // assignment loop below — anything we can't parse just doesn't get a link.
        const parseBroadcastTitle = (title) => {
            if (!title) return null;
            const t = title.trim();
            const SPORT_WORD_RE = /\b(field hockey|cross country|track(?: (?:&|and) field)?|baseball|softball|lacrosse|volleyball|football|basketball|soccer|tennis|golf|swimming|wrestling)\b/i;
            const canonSport = (s) => {
                // Gender belongs to the row's title, not the bucket key (2026-11-06):
                // "Women's Swimming vs East Stroudsburg" bucketed as `women's
                // swimming` while every event row buckets as `swimming`, so the
                // broadcast could never pair. The gender gate in the pairing loop
                // keeps men's/women's meets apart once they share a bucket.
                const sport = s.trim().toLowerCase().replace(/^(?:women'?s|men'?s)\s+/, '');
                if (sport.includes('field hockey'))  return 'field hockey';
                if (sport.includes('cross country')) return 'cross country';
                if (sport.includes('track'))         return 'track';
                return sport;
            };
            // Opponent as it should appear in the Sidearm event title: drop
            // parentheticals ("(Game 1)", "(PA)"), a trailing sport phrase, and
            // any leading "Women's"/"Men's" that belongs to the sport, not the school.
            const cleanOpponent = (s) => (s || '')
                .replace(/\([^)]*\)/g, ' ')
                // Tournament seeds (2026-11-04): "#4 East Stroudsburg", "No. 4 ...".
                // Sidearm's own titles carry them too, but opponentInTitle needs
                // the bare school name on the broadcast side.
                .replace(/(?:^|\s)(?:#|no\.?\s*)\d+\s+/gi, ' ')
                .replace(new RegExp("\\b(?:women'?s|men'?s)?\\s*" + SPORT_WORD_RE.source + "\\s*$", 'i'), ' ')
                .replace(/\s+/g, ' ').trim() || null;
            const MU_SELF_RE = /^millersville(?:\s+(?:university|marauders))?$/i;
            // Playoff prefix (2026-11-04): "PSAC Tournament Quarterfinal: Millersville
            // vs. East Stroudsburg" / "2026 PSAC Men's Soccer Championship - Millersville
            // vs ...". The lead regex below rejects digits/colons, and the fallback
            // reads "championship" as a track meet, so these parsed to null/track
            // and were DROPPED before pairing (never in the unpaired count). Strip
            // anything up to the last ":" / " - " / " – " as long as a "vs"/"at"
            // survives on the right of it.
            let core = t;
            const pre = core.match(/^(.*?)(?::|\s[-\u2013\u2014]\s)\s*(.+)$/);
            if (pre && /\b(?:vs\.?|at)\s/i.test(pre[2])) core = pre[2].trim();
            // "A vs. B" / "A at B" / "A vs B"
            const m = core.match(/^([A-Za-z][A-Za-z .'&()-]*?)\s+(?:vs\.?|at)\s+(.+)$/i);
            if (m) {
                const lead = m[1].trim(), rest = m[2].trim();
                // 2026-09 shape: "Millersville vs. Slippery Rock" - no sport word at
                // all. Sport is '*' (wildcard bucket, paired by opponent + time below).
                if (MU_SELF_RE.test(lead)) {
                    const sw = rest.match(SPORT_WORD_RE);
                    return { sport: sw ? canonSport(sw[1]) : '*', opponent: cleanOpponent(rest) };
                }
                // "West Chester vs Millersville Women's Volleyball" - opponent first,
                // sport (if any) trails the Millersville side.
                if (/\bmillersville\b/i.test(rest)) {
                    const sw = rest.match(SPORT_WORD_RE) || lead.match(SPORT_WORD_RE);
                    return { sport: sw ? canonSport(sw[1]) : '*', opponent: cleanOpponent(lead) };
                }
                // Legacy shape: "Baseball vs. West Chester (Game 1)"
                return { sport: canonSport(lead), opponent: cleanOpponent(rest) };
            }
            // Fallbacks for sports without "vs." in the title (track meets, etc).
            // Order matters — check more-specific tokens first.
            const lower = t.toLowerCase();
            if (/\b(invitational|invite|relays|championships?)\b/.test(lower)) {
                if (/\bswim/.test(lower))             return { sport: 'swimming', opponent: null };
                if (/\bcross[- ]country/.test(lower)) return { sport: 'cross country', opponent: null };
                if (/\btrack/.test(lower))            return { sport: 'track', opponent: null };
                // Generic invite/meet — assume track since that's the most common
                return { sport: 'track', opponent: null };
            }
            return null;
        };
        // Opponent-in-title test for wildcard ('*') broadcasts: normalize both sides
        // (lowercase, punctuation -> space) and require the cleaned opponent to appear
        // in the MU event title. "California" matches "...vs California (Pa.)".
        const normOppText = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
        // School-name canon (2026-11-06): PSAC titles and Sidearm titles spell the
        // same school differently -- "IUP" / "#8 Indiana (PA)", "Bowie St" / "Bowie
        // State University", "York College of Pennsylvania" / "York", "East
        // Stroudsburg University" / "East Stroudsburg". Applied to BOTH sides so
        // the containment test compares like with like. Only a trailing "St"
        // expands (St. Francis stays put). Extend OPP_ALIASES when the unpaired
        // diagnostic names a new acronym.
        const OPP_ALIASES = { 'iup': 'indiana pa', 'esu': 'east stroudsburg', 'wcu': 'west chester' };
        const canonSchool = (s) => {
            let t = normOppText(s);
            t = t.replace(/^(?:\d+\s+)+/, '');                        // seeds: "8 indiana pa"
            t = t.replace(/^university of\s+/, '');                     // "university of charleston"
            t = t.replace(/\s+(?:university|college of pennsylvania|college)$/, '');
            t = t.replace(/\s+st$/, ' state');                         // "bowie st" (trailing only)
            return OPP_ALIASES[t] || t;
        };
        const opponentInTitle = (opp, evTitle) => {
            const o = canonSchool(opp); if (!o) return false;
            // Canon the text after " vs "/" at " (the opponent tail) and compare
            // against the canon'd broadcast opponent, anchored at the tail start.
            const t = normOppText(evTitle);
            const m = t.match(/\b(?:vs|at)\s+(.+)$/);
            if (!m) return (' ' + t + ' ').includes(' ' + o + ' ');   // no vs/at: legacy containment
            const tail = canonSchool(m[1]);
            // Anchored to the START of the opponent tail: "york" must not match
            // "new york tech" the way bare containment used to.
            return tail === o || tail.startsWith(o + ' ');
        };
        // Gender word in a title (Women's / Men's), or null. "Women's" is tested
        // first because it contains "men's".
        const genderOf = (s) => /\bwomen'?s\b/i.test(s || '') ? 'w' : (/\bmen'?s\b/i.test(s || '') ? 'm' : null);

        // Pull broadcasts in two passes: current (LIVE/UPCOMING — we always want
        // ALL of these, the count should be small) and ARCHIVED (we cap to our
        // pastDate window so we don't fetch 600+ historical broadcasts each run).
        // ARCHIVED comes back sorted newest-first, so we stop paginating as
        // soon as we cross pastDate.
        const broadcasts = [];   // { sport, dateUtc, internalId, status, title }
        const pastCutoff = pastDate.getTime();
        const futureCutoff = futureDate.getTime();
        let muTotalBroadcasts = 0;

        // Pass 1: anything currently live or scheduled. The set is tiny (typically
        // 0–5 entries) so a single page is enough.
        for (const status of ['LIVE', 'UPCOMING']) {
            const data = await fetchBroadcastPage(status, null);
            const edges = data?.data?.broadcasts?.edges || [];
            for (const edge of edges) {
                muTotalBroadcasts++;
                const node = edge.node;
                const ms = new Date(node.broadcastDateUtc).getTime();
                if (isNaN(ms) || ms < pastCutoff || ms > futureCutoff) continue;
                const parsedTitle = parseBroadcastTitle(node.title);
                const sport = parsedTitle && parsedTitle.sport;
                const opponent = parsedTitle ? parsedTitle.opponent : null;
                if (!sport || !node.internalId) {
                    // 2026-11-04: a title the parser can't read vanishes from BOTH
                    // the matched and unpaired counts -- say so, with the title.
                    if (node.internalId) console.log(`  ⚠️  MU Hudl: unparseable ${status} broadcast title "${node.title}" (?B=${node.internalId}) — dropped`);
                    continue;
                }
                // durationSeconds may be null/0 for UPCOMING broadcasts (length
                // unknown until the broadcast actually airs). endMs is null in
                // that case; step 7's interval-overlap pairing will fall back
                // to a sport-default duration when endMs is null. We store the
                // raw value (preserving null vs 0 vs missing) for debugging —
                // Number(null) === 0 in JS, so we check rawDur first.
                const rawDur = node.durationSeconds;
                const durSec = (rawDur === null || rawDur === undefined) ? null : Number(rawDur);
                const endMs = (Number.isFinite(durSec) && durSec > 0) ? ms + durSec * 1000 : null;
                broadcasts.push({
                    sport,
                    opponent,
                    dateUtc: node.broadcastDateUtc,
                    ms,
                    endMs,
                    durationSeconds: durSec,
                    internalId: node.internalId,
                    status: node.status,
                    title: node.title
                });
            }
        }

        // Pass 2: archived broadcasts within our pastDate window. Paginate until
        // we cross the cutoff (broadcasts come back newest-first, so once we see
        // one older than pastDate we're done — everything after will be older).
        let archCursor = null;
        let archHasMore = true;
        let archPagesFetched = 0;
        const ARCH_PAGE_CAP = 10;  // safety: 100 broadcasts/page × 10 = 1000 max
        while (archHasMore && archPagesFetched < ARCH_PAGE_CAP) {
            const data = await fetchBroadcastPage('ARCHIVED', archCursor);
            archPagesFetched++;
            const result = data?.data?.broadcasts;
            const edges = result?.edges || [];
            if (edges.length === 0) break;
            let crossedCutoff = false;
            for (const edge of edges) {
                muTotalBroadcasts++;
                const node = edge.node;
                const ms = new Date(node.broadcastDateUtc).getTime();
                if (isNaN(ms)) continue;
                if (ms < pastCutoff) { crossedCutoff = true; continue; }
                if (ms > futureCutoff) continue;  // shouldn't happen for archived but defensive
                const parsedTitle = parseBroadcastTitle(node.title);
                const sport = parsedTitle && parsedTitle.sport;
                const opponent = parsedTitle ? parsedTitle.opponent : null;
                if (!sport || !node.internalId) continue;
                // ARCHIVED broadcasts have an actual recorded duration. Defensive
                // fallback to null if Hudl returns an unexpected shape — step 7
                // pairing degrades to sport-default duration when null.
                const rawDur = node.durationSeconds;
                const durSec = (rawDur === null || rawDur === undefined) ? null : Number(rawDur);
                const endMs = (Number.isFinite(durSec) && durSec > 0) ? ms + durSec * 1000 : null;
                broadcasts.push({
                    sport,
                    opponent,
                    dateUtc: node.broadcastDateUtc,
                    ms,
                    endMs,
                    durationSeconds: durSec,
                    internalId: node.internalId,
                    status: node.status,
                    title: node.title
                });
            }
            archHasMore = (result?.pageInfo?.hasNextPage && !crossedCutoff) || false;
            archCursor = result?.pageInfo?.endCursor || null;
        }
        console.log(`  📺 MU Hudl: ${muTotalBroadcasts} broadcasts queried, ${broadcasts.length} matched our window`);
        muHudlInWindow = broadcasts.length;
        // Note: durationSeconds isn't exposed on Hudl's Broadcast GraphQL type
        // (verified empirically when adding the field broke the whole query).
        // We capture rawDur defensively in case the schema changes and starts
        // exposing it later; until then, b.endMs is always null and step 7's
        // interval-overlap pairing uses sport-default durations as fallback —
        // which works fine, just slightly less precise than real durations.
        const withDuration = broadcasts.filter(b => b.durationSeconds !== null).length;
        if (withDuration > 0) {
            console.log(`  ⏱️  MU Hudl durations: ${withDuration}/${broadcasts.length} broadcasts carry durationSeconds`);
        }

        // Group broadcasts by sport only. Day grouping was previously used as
        // a coarse first-cut filter, but it dropped multi-day events: a track
        // meet with DTSTART Apr 28 + DTEND Apr 30 (single event from Sidearm)
        // would land in the Apr 28 bucket, while an Apr 29 broadcast landed
        // in Apr 29's bucket — no pairing. Interval overlap (below) handles
        // multi-day natively, so we drop the day axis entirely.
        const broadcastsBySport = new Map();  // "baseball" -> [b, b, ...]
        for (const b of broadcasts) {
            if (!broadcastsBySport.has(b.sport)) broadcastsBySport.set(b.sport, []);
            broadcastsBySport.get(b.sport).push(b);
        }
        for (const list of broadcastsBySport.values()) {
            list.sort((a, b) => a.ms - b.ms);
        }

        // Sport-default duration in ms — kept in lockstep with SPORT_DEFAULTS
        // in app.js (and ICS_SPORT_DEFAULTS in events_ics.php). Used here only
        // when an event has no explicit endTime; provides a reasonable interval
        // for the overlap test below.
        const SPORT_DURATION_HOURS = {
            'baseball': 3, 'softball': 3, 'football': 3, 'wrestling': 3, 'track': 6,
            'basketball': 2, 'soccer': 2, 'tennis': 2, 'lacrosse': 2,
            'field hockey': 2, 'cross country': 2, 'volleyball': 1.5,
            'swimming': 3, 'golf': 5
        };
        const sportDurationMs = (sport) => (SPORT_DURATION_HOURS[sport] || 2) * 3600 * 1000;

        // Group MU sport events by sport, with start/end ms precomputed for
        // the pairing pass. Event end resolves from explicit endTime (set in
        // step 3 via Sidearm DTEND) when present, otherwise sport-default.
        const eventsBySport = new Map();
        for (const ev of events) {
            if (!ev.tags || !ev.tags.includes('MU')) continue;
            if (!ev.tags.includes('Athletic Competitions')) continue;
            const sportTag = ev.tags.find(t =>
                ['Baseball','Softball','Lacrosse','Volleyball','Football','Basketball',
                 'Soccer','Field Hockey','Tennis','Track','Golf','Swimming','Cross Country',
                 'Wrestling'].includes(t)
            );
            if (!sportTag) continue;
            const evMs = parseEventInstant(ev.date);
            if (isNaN(evMs)) continue;
            const sport = sportTag.toLowerCase();
            let evEndMs;
            if (ev.endTime) {
                const e = parseEventInstant(ev.endTime);
                if (!isNaN(e) && e > evMs) evEndMs = e;
            }
            if (evEndMs === undefined) evEndMs = evMs + sportDurationMs(sport);
            if (!eventsBySport.has(sport)) eventsBySport.set(sport, []);
            eventsBySport.get(sport).push({ ev, ms: evMs, endMs: evEndMs });
        }
        for (const list of eventsBySport.values()) {
            list.sort((a, b) => a.ms - b.ms);
        }

        // Interval-overlap pairing per sport. Walking BROADCASTS in start-time
        // order (not events), each broadcast claims the closest unpaired event
        // whose interval overlaps. Broadcast-centric iteration is the right
        // direction for the cross-contamination case: a multi-day MU Invite
        // (Apr 28–30) and a same-sport single-day PSU game (Apr 29) both
        // overlap an Apr 29 broadcast, but the broadcast is "for" the closer
        // event by start time. Walking events would have the multi-day event
        // greedily claim the broadcast first (events sort by start, MU Invite
        // is earlier) and starve the actually-correct PSU pairing.
        //
        // Half-open interval overlap: [aStart, aEnd) ∩ [bStart, bEnd) ≠ ∅
        //   ⟺  aStart < bEnd  AND  bStart < aEnd
        //
        // Multi-day events (PSAC track championships, multi-day wrestling
        // tournaments, etc.) get exactly ONE streamLink — the first overlap-
        // ping broadcast wins, since later broadcasts find the event already
        // paired and skip. Result: the card always links to Day 1's broadcast.
        //
        // Whether Hudl auto-redirects a Day-1 broadcast ID to the active
        // session on Days 2+ is unverified. Anecdotally, broadcasts get
        // archived independently, so clicking a Day-1 link mid-Day-2 likely
        // lands on Day 1's archive rather than the live Day-2 stream.
        //
        // We don't fix this yet because we don't know how often it actually
        // matters. The diagnostic block immediately below tracks how many
        // broadcasts get skipped due to multi-day already-paired events, so
        // a few weeks of cron logs will tell us whether moving to a
        // streamLinks[] array (one per session) is worth the engineering.
        const pairedEvents = new WeakSet();
        // Wildcard ('*') broadcasts - title carried no sport word - search every MU
        // sport event, gated by opponent-name match (see parseBroadcastTitle).
        const allSportEvents = [...eventsBySport.values()].flat().sort((a, b) => a.ms - b.ms);
        let muHudlOpponentMatches = 0;
        // Diagnostic: count broadcasts that overlap an already-paired event
        // (typical of Day-2+ broadcasts for multi-day meets like PSAC track
        // championships). High counts here = "users would benefit from
        // streamLinks[] per event"; low counts = current single-link is fine.
        // Decision will be made from cron log data, not speculation.
        const multiDaySkips = []; // [{evTitle, evDate, dayNumber, totalDays}]
        for (const [sport, broadcastList] of broadcastsBySport) {
            const eventList = sport === '*' ? allSportEvents : eventsBySport.get(sport);
            if (!eventList || !eventList.length) continue;
            const fbDur = sportDurationMs(sport);
            for (const b of broadcastList) {
                const bEndMs = b.endMs ?? (b.ms + fbDur);
                let best = null;
                let bestDelta = Infinity;
                // Track if this broadcast overlaps an already-paired event —
                // signal for "would have wanted multiple streamLinks here."
                let overlappedPairedEvent = null;
                for (const er of eventList) {
                    // Wildcard bucket: the event must name this broadcast's opponent.
                    if (sport === '*' && !opponentInTitle(b.opponent, er.ev.title)) continue;
                    // Gender gate (2026-11-06): "Women's Swimming vs ESU" must not land
                    // on the men's meet an hour apart just because both are `swimming`.
                    { const bg = genderOf(b.title), eg = genderOf(er.ev.title); if (bg && eg && bg !== eg) continue; }
                    if (pairedEvents.has(er.ev)) {
                        // Check if this paired event overlaps the broadcast
                        if (er.ms < bEndMs && b.ms < er.endMs) {
                            overlappedPairedEvent = er;
                        }
                        continue;
                    }
                    if (er.ms < bEndMs && b.ms < er.endMs) {
                        const delta = Math.abs(b.ms - er.ms);
                        if (delta < bestDelta) { best = er; bestDelta = delta; }
                    }
                }
                if (best) {
                    best.ev.streamLink = `https://psacsportsdigitalnetwork.com/millersvilleathletics/?B=${b.internalId}`;
                    pairedEvents.add(best.ev);
                    muHudlMatchCount++;
                    if (sport === '*') muHudlOpponentMatches++;

                    // Re-evaluate isLive using the precomputed event interval
                    // (may include real endTime from step 3) instead of the old
                    // hardcoded +3h.
                    if (!best.ev.isLive) {
                        const nowMs = now.getTime();
                        if (nowMs >= best.ms && nowMs <= best.endMs && !best.ev.gameResult) {
                            best.ev.isLive = true;
                        }
                    }
                } else if (overlappedPairedEvent) {
                    // No fresh event to pair, but this broadcast overlapped
                    // an event we already paired — that's the multi-day case.
                    const eventSpanMs = overlappedPairedEvent.endMs - overlappedPairedEvent.ms;
                    const eventDays = Math.max(1, Math.round(eventSpanMs / (24 * 60 * 60 * 1000)));
                    multiDaySkips.push({
                        evTitle: overlappedPairedEvent.ev.title || '(untitled)',
                        evDate: new Date(overlappedPairedEvent.ms).toISOString().split('T')[0],
                        eventDays,
                        sport
                    });
                }
            }
        }
        if (multiDaySkips.length > 0) {
            console.log(`  ℹ️  MU Hudl: ${multiDaySkips.length} broadcast(s) overlapped an already-paired multi-day event (Day 2+/championship coverage):`);
            // Group by event title for a cleaner log
            const byEvent = {};
            for (const m of multiDaySkips) {
                const k = `${m.evTitle} (${m.evDate}, ${m.eventDays}d)`;
                byEvent[k] = (byEvent[k] || 0) + 1;
            }
            for (const [evLabel, count] of Object.entries(byEvent)) {
                console.log(`     +${count} skipped: ${evLabel}`);
            }
        }
        // Count unpaired broadcasts for the cron log — useful for spotting
        // schema drift (e.g., parseBroadcastTitle starts returning a sport
        // word that no event ever uses) or genuine away-game broadcasts that
        // we don't have an event record for.
        let unpairedSportBroadcasts = 0;
        const unpairedTitles = [];  // 2026-11-04: the count alone can't tell an away game from a title shape parseBroadcastTitle mis-bucketed (PSAC Tournament men's soccer, 11-04)
        for (const [sport, broadcastList] of broadcastsBySport) {
            const eventList = (sport === '*' ? allSportEvents : eventsBySport.get(sport)) || [];
            for (const b of broadcastList) {
                const matched = eventList.some(er => er.ev.streamLink &&
                    er.ev.streamLink.includes(`?B=${b.internalId}`));
                if (!matched) { unpairedSportBroadcasts++; if (unpairedTitles.length < 12) unpairedTitles.push(`${(b.dateUtc || '').slice(0, 10)} [${sport}${b.opponent ? ' / ' + b.opponent : ''}] "${b.title}" ?B=${b.internalId}`); }
            }
        }
        if (unpairedSportBroadcasts > 0) {
            console.log(`  ⚠️  MU Hudl: ${unpairedSportBroadcasts} broadcasts had no overlapping event (away games or schema drift)`);
            unpairedTitles.forEach(t => console.log(`     • ${t}`));
        }
        console.log(`  📺 MU matched ${muHudlMatchCount} broadcasts to events (${muHudlOpponentMatches} via opponent+time, title had no sport word)`);
    } catch (e) { console.log(`  ⚠️ MU Hudl broadcast check error: ${e.message}`); recordMiss('muHudlBroadcasts', 'Hudl broadcasts (MU)', e); }

    // ---- Stream / recap link carry-forward (2026-12-08, phase 3) ----
    // The Watch link on a game comes from Hudl (Penn Manor), the PSAC network via Hudl (MU), or
    // the MU schedule pages; the MU recap link comes from the schedule pages. When one of those
    // recorded a miss this run, a game that had a link in the previous build and has none now
    // keeps the old one (24h cap from that source's last clean run). A source that answered is
    // believed: a link it no longer lists is not kept.
    try {
        for (const ev of events) { if (ev && ev.linkCarried) delete ev.linkCarried; }
        const linkMissed = k => sourceMisses.some(m => m.key === k);
        const isAthRow = e => { const t = (e && e.tags) || []; return t.includes('Athletics') || t.includes('Athletic Competitions'); };
        const linkKey = e => String(e.title || '').toLowerCase().replace(/\s+/g, ' ').trim() + '|' + (e.date || '');
        const linkSrc = (u, isPM) => /fan\.hudl\.com/.test(u) ? 'pmHudl' : /psacsportsdigitalnetwork\.com/.test(u) ? 'muHudlBroadcasts' : isPM ? '' : 'muSchedulePages';
        const SCHED_RE = /\/schedule(\/\d{4})?$/;
        const prevBy = new Map();
        for (const p of pmPrevLoad().prevEvents) { if (isAthRow(p) && (p.streamLink || p.sourceLink || p.highlightLink)) prevBy.set(linkKey(p), p); }
        const lent = {};
        for (const ev of events) {
            if (!isAthRow(ev)) continue;
            const p = prevBy.get(linkKey(ev));
            if (!p || p === ev) continue;
            const isPM = (ev.tags || []).includes('PM');
            // 2026-12-11: Hudl highlight clip -- kept when the highlights request missed this run.
            if (isPM && !ev.highlightLink && p.highlightLink && linkMissed('pmHudlHighlights') && sideFresh('link:pmHudlHighlights')) {
                ev.highlightLink = p.highlightLink;
                if (p.highlightThumb) ev.highlightThumb = p.highlightThumb;
                if (p.highlightDur) ev.highlightDur = p.highlightDur;
                ev.linkCarried = true; lent.pmHudlHighlights = (lent.pmHudlHighlights || 0) + 1;
            }
            if (!ev.streamLink && p.streamLink) {
                const src = linkSrc(String(p.streamLink), isPM);
                if (src && linkMissed(src) && sideFresh('link:' + src)) { ev.streamLink = p.streamLink; ev.linkCarried = true; lent[src] = (lent[src] || 0) + 1; }
            }
            if (!isPM && linkMissed('muSchedulePages') && sideFresh('link:muSchedulePages')
                && SCHED_RE.test(ev.sourceLink || '') && /^https:\/\/millersvilleathletics\.com\//.test(p.sourceLink || '') && !SCHED_RE.test(p.sourceLink)) {
                ev.sourceLink = p.sourceLink; ev.linkCarried = true; lent.muSchedulePages = (lent.muSchedulePages || 0) + 1;
            }
        }
        for (const k of ['pmHudl', 'pmHudlHighlights', 'muHudlBroadcasts', 'muSchedulePages']) { if (!linkMissed(k)) sideGood('link:' + k); }
        for (const [k, n] of Object.entries(lent)) feedState.carried['links:' + k] = n;
        if (Object.keys(lent).length) console.log(`♻️ Game links: carried forward ${Object.entries(lent).map(([k, n]) => `${k} ×${n}`).join(', ')} from the last good run`);
    } catch (e) { console.log(`  ⚠️ Game link carry-forward error: ${e.message}`); }
    feedMark('muCalendar');
    // ===== 3. MU CALENDAR (NON-SPORT EVENTS ONLY) =====
    try {
        console.log("📡 Fetching MU Calendar (non-sport events)...");
        const pageRes = await fetch('https://www.millersville.edu/calendar/', { headers: baseHeaders });
        const rawCookies = pageRes.headers.get('set-cookie');
        let cookieHeader = rawCookies ? rawCookies.split(', ').map(c => c.split(';')[0]).join('; ') : '';

        const apiHeaders = {
            ...baseHeaders, 'Accept': 'application/json', 'X-Requested-With': 'XMLHttpRequest',
            'Origin': 'https://www.millersville.edu', 'Referer': 'https://www.millersville.edu/calendar/',
            'Content-Type': 'application/json'
        };
        if (cookieHeader) apiHeaders['Cookie'] = cookieHeader;

        const res = await fetch('https://www.millersville.edu/calendar/app/api/index.php', {
            method: 'POST', headers: apiHeaders,
            body: JSON.stringify({ getEvents: true, startDate: startDay, endDate: endDay })
        });
        if (!res.ok) throw new Error(`MU API returned ${res.status}`);
        const data = JSON.parse(await res.text());

        if (!Array.isArray(data.data)) throw new Error('MU API unexpected structure');
        // Loud-fail on an empty feed. A 200 with {data:[]} is the dangerous
        // silent-success shape: the post-deploy smoke test only checks the
        // TOTAL event count, so MU alone going to zero wouldn't trip it.
        // status.html's per-source count is the backstop; throwing here also
        // makes it obvious in the build log instead of a misleading "✅ 0".
        if (data.data.length === 0) throw new Error('MU Calendar returned 0 events — feed empty (body/auth?)');

        // ---- Coursedog "Event Category" LOOKUP (2026-10-01) ----
        // The category did NOT vanish on 09-25: MU moved it onto the Coursedog event
        // form as custom field `lB8e3` ("Event Category": Public Event / Student Event /
        // Athletic Competitions / Arts Concert / Performance, + legacy Alumni Event) and
        // the index.php proxy does not forward customFields. The public events site
        // (events.millersville.edu, Nuxt SSR) reads the same Coursedog API with a
        // caller-chosen returnFields list, so ONE GET for the whole window yields
        // eventId -> category (probe 2026-10-01: 599 meetings / 188 KB / 1.1 s; proxy
        // eventId == eventData.id on 511/511; lB8e3 populated on 591/599). The Origin
        // header is REQUIRED by the API (401 without it). Any failure here leaves the
        // map empty and the customerName heuristics below carry the run as before.
        const cdCategory = new Map();
        let cdLookupNote = '';
        try {
            const cdT0 = Date.now();
            const cdUrl = 'https://app.coursedog.com/api/v1/em/millersville_banner_sql/meetings'
                + `?startDate=${startDay}&endDate=${endDay}`
                + '&skipPendingEvents=true&skipSetupMeetings=true&skipTeardownMeetings=true'
                + '&skipPrivateMeetings=true&skipHiddenPublicMeetings=true'
                + '&excludeInvalidDates=true&excludeInvalidTimes=true&limit=5000&orderBy=startDate%2CstartTime'
                + '&returnFields=' + encodeURIComponent('eventData.id,eventData.customFields.lB8e3');
            const cdRes = await fetch(cdUrl, {
                headers: { ...baseHeaders, 'Accept': 'application/json', 'Origin': 'https://events.millersville.edu', 'Referer': 'https://events.millersville.edu/' },
                signal: AbortSignal.timeout(20000)
            });
            if (!cdRes.ok) throw new Error(`HTTP ${cdRes.status}`);
            const cdJson = JSON.parse(await cdRes.text());
            // Shape: object keyed by meeting id (bare call) or {meetings:{...}} (related-data call).
            const cdRows = Array.isArray(cdJson) ? cdJson
                : Object.values(cdJson && cdJson.meetings ? cdJson.meetings : (cdJson || {}));
            if (cdRows.length === 0) throw new Error('0 meetings returned');
            let cdBlank = 0;
            cdRows.forEach(m => {
                const ed = (m && m.eventData) || {};
                if (!ed.id) return;
                const cat = String((ed.customFields || {}).lB8e3 || '').trim();
                if (cat) cdCategory.set(ed.id, cat); else cdBlank++;
            });
            cdLookupNote = `lookup ${cdRows.length} meetings -> ${cdCategory.size} categorized event ids, ${cdBlank} blank, ${Date.now() - cdT0} ms`;
        } catch (e) {
            cdLookupNote = `lookup FAILED (${e.message})`;
        }

        let muCount = 0;
        let muCalAllDayCount = 0;      // 2026-12-01: rows starting 12:00 AM, flagged all-day (see the emit block)
        const muCalAllDayEnds = {};    // the feed's END time-of-day on those rows — logged, so a REAL midnight event would stand out
        let muCalEtixRows = 0;   // rows carrying an etix /p/ link in ANY field (2026-09-21 canary)

        // ---- Coursedog `category` OUTAGE (2026-09-25) ----
        // The API's positional column 9 (`category`) went blank on every row
        // (probe 2026-09-26: 197/197 empty; MU's own homepage lost its featured
        // events and the per-category calendar views are empty too). That field
        // drove the Athletic-Competitions skip and the Student-Event relabel, so
        // 35 home games began duplicating Sidearm and ~170 student-org rows
        // landed un-gated (muCalendar 162→333). Until it returns, `customerName`
        // stands in: 'Athletics' + a "vs." title = a game (Sidearm covers it);
        // a customerName that matches a GetInvolved org in clubs.json (the
        // previous build's 228-org roster, committed hourly) = a student event.
        // EVERY heuristic below is guarded by `!eventType` so the original
        // category logic resumes the moment Coursedog restores the field; the
        // canary after the loop reports which mode ran. Since 2026-10-01 the
        // Coursedog lookup above fills `eventType` first, so these heuristics
        // only see rows the lookup could not categorize (blank lB8e3 / fetch fail).
        let muCalCatEmpty = 0, muCalAthSkipHeur = 0, muCalStudentHeur = 0, muCalNoCustomer = 0;
        let muCalProxyBlank = 0, muCalViaLookup = 0;
        const muCalStillBlankTitles = [];
        const normOrg = s => String(s || '').toLowerCase()
            .replace(/\b(at|of)\s+millersville(\s+university)?\b/g, ' ')
            .replace(/\bmillersville university\b|\bstudent chapter\b|\bmu\b/g, ' ')
            .replace(/[^a-z0-9]+/g, '');
        const muCalOrgRoster = new Set();
        try {
            const roster = JSON.parse(fs.readFileSync(path.join(__dirname, '../clubs.json'), 'utf8'));
            (Array.isArray(roster) ? roster : []).forEach(o => {
                [o && o.name, o && o.shortName].forEach(n => { const k = normOrg(n); if (k) muCalOrgRoster.add(k); });
            });
        } catch (_) { /* first run / missing file: relabel heuristic simply never fires */ }

        // Club Sports double-entry sweep (2026-09-01): Campus Recreation enters
        // one game as TWO same-day meetings -- a "<building> ... Lobby" check-in
        // row plus the actual field/court row (first case: Women's Soccer vs
        // Shippensburg, Anttonen Lobby 3 PM + Soccer Field 4 PM, same eventId).
        // Keep the real venue; drop the lobby sibling. Fires ONLY when a
        // same-event same-day NON-lobby row exists, so a lobby-only posting
        // still publishes. Deliberately club-sports-scoped: the only other
        // same-event same-day pair in the feed (Family Weekend, Atrium 5 PM +
        // Galley 6:30 PM) is a legitimate two-part evening.
        const isClubSportsRow = o => /^club sports? game\b/i.test(o.title || '');
        const clubDropRows = new Set();
        {
            const rowLoc = o => [o.building, o.roomName, o.roomNumber].filter(Boolean).join(' ');
            const byKey = {};
            data.data.forEach(o => {
                if (!isClubSportsRow(o)) return;
                const k = (o.eventId || o.activityId || '') + '|' + String(o.startDate || '').slice(0, 10);
                (byKey[k] = byKey[k] || []).push(o);
            });
            Object.values(byKey).forEach(rows => {
                if (rows.length < 2) return;
                if (rows.some(o => !/lobby/i.test(rowLoc(o)))) {
                    rows.forEach(o => { if (/lobby/i.test(rowLoc(o))) clubDropRows.add(o); });
                }
            });
        }

        data.data.forEach(obj => {
            const eventTitle = obj.title || "Campus Event";
            // category now plays the old MeetingType role: it drives the athletic
            // skip, the tag, and the "Student Event" relabel below — all unchanged.
            // Proxy value wins if MU ever restores the field; the Coursedog
            // lookup fills the 09-25 gap; blank falls through to the heuristics.
            const proxyCat = (obj.category || '').trim();
            const eventType = proxyCat || cdCategory.get(obj.eventId || obj.activityId || '') || '';
            const custName = (obj.customerName || '').trim();
            if (!proxyCat) muCalProxyBlank++;
            if (!eventType) {
                muCalCatEmpty++;
                if (muCalStillBlankTitles.length < 10) muCalStillBlankTitles.push(`${String(obj.startDate || '').slice(0, 10)} ${eventTitle}`);
            } else if (!proxyCat) muCalViaLookup++;
            if (!custName) muCalNoCustomer++;

            // SKIP Athletic Competitions — we get those from Sidearm now
            if (eventType === 'Athletic Competitions') { recordSkip('mu-calendar-athletics', {}, { countOnly: true }); return; }
            // Category-outage twin (2026-09-25): the Athletics department's own
            // bookings of a game ("Football vs. Slippery Rock", "WBB vs. Virginia
            // State"). Requires the `vs.` so the Hall of Fame Dinner still publishes.
            if (!eventType && custName === 'Athletics' && /\bvs\.?\s/i.test(eventTitle)) { muCalAthSkipHeur++; recordSkip('mu-calendar-athletics', {}, { countOnly: true }); return; }

            // --- TEMP SKIP: bare "Summer Fun Series" calendar phantoms (added 2026-06-24) ---
            // After MU's calendar migration (Ad Astra -> Coursedog, June 2026), the
            // Coursedog feed is publishing Summer Fun Series on the WRONG date (a day
            // early — Wednesday instead of the real Thursday) as a bare, description-less
            // placeholder: title exactly "Summer Fun Series", at "Duncan Alumni House Yard",
            // tagged Public Event / Alumni Engagement. The CORRECT, fully-described copies
            // ("Summer Fun Series: <activity> with <people>", Alumni House Lawn) come from
            // the weekly alumni-events Cowork sync, NOT this calendar — so dropping the
            // calendar copies loses nothing the site doesn't already have from the better
            // source. MU IT estimated ~2 weeks to fix (so ~early July 2026).
            //
            // Matches the BARE title ONLY (optional trailing colon) — the real suffixed
            // titles have text after the colon and are left untouched.
            //
            // REMOVE THIS once MU's calendar dates are corrected: at that point the calendar
            // copy lands on the same Thursday instant as the curated copy, sharing the
            // "Summer Fun Series" title-head, and dedupeEvents() in app.js collapses the
            // pair on its own (richer copy wins) — so this skip becomes redundant.
            if (/^\s*summer fun series\s*:?\s*$/i.test(eventTitle)) {
                console.log(`⏭️  Skipped bare 'Summer Fun Series' calendar phantom (${obj.startDate || 'no date'})`);
                recordSkip('mu-calendar-phantom', { source: 'MU Calendar', title: eventTitle, date: obj.startDate, link: (obj.eventId || obj.activityId) ? `https://www.millersville.edu/calendar/events/${obj.eventId || obj.activityId}` : '' });
                return;
            }

            // Club Sports lobby double-entry (see the sweep above the loop).
            if (clubDropRows.has(obj)) {
                console.log(`⏭️  Skipped Club Sports lobby double-entry: "${eventTitle}" (${obj.startDate || 'no date'})`);
                recordSkip('mu-calendar-club-lobby', { source: 'MU Calendar', title: eventTitle, date: obj.startDate, link: (obj.eventId || obj.activityId) ? `https://www.millersville.edu/calendar/events/${obj.eventId || obj.activityId}` : '' });
                return;
            }

            // Build location from the split named fields (building + roomName +
            // roomNumber). The proxy also returns a pre-combined location, but we
            // compose from the parts to keep the existing cleanups working.
            const bldg = obj.building || '';
            const roomName = obj.roomName || '';
            const roomNum = obj.roomNumber || '';
            let eventLoc = [bldg, roomName, roomNum].filter(Boolean).join(' ').trim() || "Campus";
            // Strip the AcCALEN placeholder building code (campus-wide markers with
            // no real venue). Case-insensitive, matches anywhere in the string.
            if (/\bAccalen\b/i.test(eventLoc)) {
                eventLoc = eventLoc.replace(/\bAccalen\b\s*/gi, '').trim();
                if (!eventLoc) eventLoc = 'Millersville University';
            }
            eventLoc = eventLoc.replace(/^WARE Ware Center$/i, 'Ware Center')
                               .replace(/^WARE\b/, 'Ware Center')
                               .replace(/^Ware Center\s+/, 'Ware Center, ');

            // Description lives in the proxy's positional columns (index 11,
            // duplicated at 2) — there is NO named key for it. Empty string when
            // the event carries none. This is the one field read positionally,
            // so a column reorder upstream would surface as blank/garbage desc
            // (not 0 events) — worth watching.
            const descHtml = obj['11'] || obj['2'] || '';
            // etix /p/ link anywhere on the API row (2026-09-21): the millersville.edu
            // event page shows one for the Ware workshops but the description columns
            // (11/2) don't carry it — scan every string field; passed as apiLink so
            // extractPricing's fallback and the /p/-beats-venue rule can use it.
            let objEtix = '';
            for (const v of Object.values(obj)) {
                if (typeof v !== 'string') continue;
                const m = /https:\/\/www\.etix\.com\/ticket\/p\/\d+\/?[^"'\s<>)]*/i.exec(v);
                if (m) { objEtix = m[0]; break; }
            }
            if (objEtix) muCalEtixRows++;
            const pricing = extractPricing(descHtml, eventTitle, eventLoc, objEtix, String(obj.startDate || ''));

            let tags = ["MU"];
            if (eventType) tags.push(eventType);
            if (custName) tags.push(custName);

            // Club Sports games posted on the MAIN calendar by Campus Recreation
            // (first seen 2026-09: "Club Sports Game: Women's Soccer vs
            // Shippensburg University", category Public Event -- so the
            // Athletic Competitions skip above never sees them). Emit the SAME
            // tag set the GetInvolved club-sports branch emits, so all EXISTING
            // wiring lights up with zero matcher edits (Hard Rule 7 satisfied
            // by tag parity, not new code): Clubs/Orgs + Club Sports + <Sport>
            // + gender feed the cs-* per-sport prefs in lib/eventMatch.js and
            // events.ics.php (both gate on Clubs/Orgs THEN Club Sports);
            // Club Sports alone flips isSportEvent() in app.js -> Sports page,
            // timeline sport treatment, and the search Sports bucket.
            // 2026-09-30: the orgs now post their OWN games ("'Ville Women's Club
            // Soccer Game vs ...", "'Ville Men's Club Soccer vs Franklin & Marshall
            // FC", "Men's Club Soccer Home Game") -- no prefix, customer = the org,
            // so neither original trigger fired and Club Soccer never reached the
            // Sports page. Third trigger: "club" + a sportsList word + a game word
            // in the title. A no-game-word posting ("Club Soccer Friendly") still
            // stays a plain event (documented monitor watch).
            const csTitleHasSport = sportsList.some(s =>
                new RegExp(`\\b${s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(eventTitle));
            const isClubSportsGame = /^club sports? game\b/i.test(eventTitle) ||
                (custName === 'Campus Recreation' && /\bvs\.?\b|\bversus\b/i.test(eventTitle)) ||
                (/\bclub\b/i.test(eventTitle) && csTitleHasSport &&
                    /\bvs\.?\b|\bversus\b|\bgames?\b|\bmatch\b|\bscrimmages?\b/i.test(eventTitle));
            if (isClubSportsGame) {
                if (!tags.includes('Clubs/Orgs')) tags.push('Clubs/Orgs');
                tags.push('Club Sports');
                // Women-first else-if: "women's" CONTAINS "men's", so an
                // unordered pair of substring tests double-tags women's games.
                if (/women['\u2019]?s/i.test(eventTitle)) tags.push("Women's");
                else if (/\bmen['\u2019]?s/i.test(eventTitle)) tags.push("Men's");
                // Word-boundary sport match (mirrors the GetInvolved branch's
                // sportWordMatch -- that helper is scoped to its own block).
                const csEscape = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                sportsList.forEach(s => {
                    if (new RegExp(`\\b${csEscape(s)}\\b`, 'i').test(eventTitle)) tags.push(s);
                });
                // Home detection: same venue-first rule as the GetInvolved club
                // branch (campus playing surfaces), title "vs" as fallback.
                const csLoc = eventLoc.toLowerCase();
                const csHomeWords = ['pucillo', 'chryst', 'biemesderfer', 'cooper park', 'seaber', 'mccomsey', 'anttonen', 'millersville', 'comet'];
                if (csHomeWords.some(k => csLoc.includes(k)) || /\bvs\b|\bhome game\b/i.test(eventTitle)) tags.push("Home Game Mode");
            }

            // RELABEL: "Student Event" from the MU calendar is really the GetInvolved feed
            // being republished on the main calendar, creating duplicates. Treat these as
            // GetInvolved events so they filter/display/dedupe consistently.
            let audience;
            let gateRule = '';   // classifier rule that gated this row (gated-rows card, 2026-11-24)
            // Category-outage twin (2026-09-25): no category, but the booking
            // customer is a GetInvolved org -> this is the calendar republish of
            // a student event, same as the old 'Student Event' category.
            // 'Athletics' is in the roster too (GetInvolved has a department
            // account) -- excluded so the Hall of Fame Dinner stays a public
            // calendar row rather than a mu-only student event.
            const studentByRoster = !eventType && !!custName && custName !== 'Athletics' && muCalOrgRoster.has(normOrg(custName));
            if (studentByRoster) muCalStudentHeur++;
            if (tags.includes('Student Event') || studentByRoster) {
                tags = tags.filter(t => t !== 'Student Event');
                if (!tags.includes('GetInvolved')) tags.push('GetInvolved');
                if (!tags.includes('Clubs/Orgs')) tags.push('Clubs/Orgs');
                // Plain-text description for keyword scanning
                const plainDesc = descHtml.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
                const customerName = custName;

                // Intramural registration windows duplicate the DSE Rec source --
                // the calendar republishes GetInvolved posts, so this relabel
                // path needs the same skip as the GetInvolved API block (shared
                // isIntramuralRegistration(); change there, not here).
                // Pass RAW descHtml, not plainDesc: the tag-strip that builds
                // plainDesc deletes href attributes with their tags, and the
                // predicate's definitive marker is a URL that may live there.
                if (isIntramuralRegistration(eventTitle, descHtml, customerName)) {
                    console.log(`\u23ed\ufe0f  Skipped intramural registration (MU Calendar republish, dup of DSE Rec): "${(eventTitle || '').trim()}"`);
                    recordSkip('intramural-dup', { source: 'MU Calendar', title: eventTitle, date: obj.startDate, note: 'DSE Rec carries the registration' });
                    return;
                }

                // Derived-tag detection — mirrors the GetInvolved API block
                // (greekRegex). Cross-source dedupe prioritizes MU Calendar over
                // GetInvolved, so without this the merged event would lose its
                // Greek Life / Residence Halls / Fundraising tags. classifyAudience
                // below depends on these, so detection MUST run first.
                const greekRegex = /^(alpha|beta|gamma|delta|epsilon|zeta|eta|theta|iota|kappa|lambda|xi|omicron|pi|rho|sigma|tau|upsilon|phi|chi|psi|omega)\b/i;
                const orgLower = customerName.toLowerCase();
                const titleLower = (eventTitle || '').toLowerCase();
                if (/housing and residential|residence hall/.test(orgLower)) {
                    if (!tags.includes('Residence Halls')) tags.push('Residence Halls');
                }
                if (/greek council/.test(orgLower) || greekRegex.test(orgLower) || greekRegex.test(titleLower)) {
                    if (!tags.includes('Greek Life')) tags.push('Greek Life');
                }
                if (/fundrais/i.test(eventTitle) || /fundrais/i.test(plainDesc)) {
                    if (!tags.includes('Fundraising')) tags.push('Fundraising');
                }

                audience = classifyAudience({
                    titleText: eventTitle,
                    descText: plainDesc,
                    orgName: customerName,
                    rawTags: tags,
                    tags,
                    benefits: []
                });
                gateRule = audience === 'mu-only' ? lastGateRule : '';
            }

            // Club sports are MU-only on every surface (Adam's call, 2026-10-01 --
            // gate #3 retired). The calendar branch above only TAGS; a row whose
            // category is `Public Event` never enters the relabel path, so those
            // games shipped with no audience at all (2026-11-04 health run: 10
            // rows, surfacing unlabeled in townie search). Field, not a tag --
            // no Hard Rule 7 exposure.
            if (tags.includes('Club Sports')) audience = 'mu-only';

            // Alumni-audience rows: category 'Alumni Event', or hosted by
            // Alumni Engagement (the customerName tag). Townie-side — see the
            // camps.json loader note; keeps the calendar twins of alumni
            // events in lockstep with the curated camps.json copies.
            if (!audience && (eventType === 'Alumni Event' || tags.includes('Alumni Engagement'))
                && !ALUMNI_FULLY_EXEMPT_RE.test(eventTitle)) {
                // Two-tier routing (constants above classifyAudience, 2026-08-18):
                // dual-audience titles -> this calendar copy is the CAMPUS copy
                // ('mu-only'); everything else stays townie-side. Homecoming is
                // fully exempt (no audience). See the camps.json loader's twin.
                audience = ALUMNI_DUAL_AUDIENCE_RE.test(eventTitle) ? 'mu-only' : 'townie-only';
            }

            const eventId = obj.eventId || obj.activityId || "";
            const sourceLink = eventId
                ? `https://www.millersville.edu/calendar/events/${eventId}`
                : "https://www.millersville.edu/calendar/";

            // Decorate generic single-word titles ("Practice"/"Meeting") with the
            // org name when available. Title-pattern override wins over whatever
            // generic customerName the calendar carries.
            let calCustomerName = custName;
            const titleOverride = resolveOrgFromTitle(eventTitle);
            if (titleOverride) calCustomerName = titleOverride;
            const decoratedTitle = decorateGenericTitle(eventTitle, calCustomerName);

            // startDate is naive Eastern, no seconds ("…T18:00"). Append ":00" to
            // match the prior StartDateTime format the rest of the pipeline (dedup,
            // TZ handling) expects. Stored WITHOUT a Z — read as ET downstream.
            const startRaw = obj.startDate
                ? (obj.startDate.length === 16 ? obj.startDate + ':00' : obj.startDate)
                : '';

            // ALL-DAY rows (Adam's 2026-11-25 ruling, built 12-01): Coursedog publishes holidays,
            // breaks and academic dates with a 12:00 AM start, and the site printed them as
            // "12:00 AM – 2:00 AM" ("HAPPY THANKSGIVING! - University Closed"). A row whose start
            // is exactly 00:00 is flagged allDay — the app prints "All Day". `date` is NOT
            // touched: the event key is title|date, so nothing re-keys (deep links, featured.json
            // and override matches hold) and the row still sorts first on its day. No endTime is
            // added (this source never emitted one). The feed's end time-of-day is only COUNTED
            // for the log line below — a real midnight event would show there as e.g. `02:00`.
            const muCalAllDay = /T00:00(?::00)?$/.test(startRaw);
            if (muCalAllDay) {
                muCalAllDayCount++;
                const endHm = String(obj.endDate || '').slice(11, 16) || 'none';
                muCalAllDayEnds[endHm] = (muCalAllDayEnds[endHm] || 0) + 1;
            }

            events.push({
                title: decoratedTitle, date: startRaw, location: eventLoc,
                ...(muCalAllDay ? { allDay: true } : {}),
                tags: [...new Set(tags)], price: pricing.price,
                ticketLink: pricing.link, sourceLink,
                ...(pricing.ticketStatus ? { ticketStatus: pricing.ticketStatus } : {}),
                description: descHtml,
                ...(calCustomerName ? { orgName: calCustomerName, orgShortName: resolveOrgShortName(calCustomerName) } : {}),
                ...(audience ? { audience } : {}),
                ...(gateRule && audience === 'mu-only' ? { _gate: gateRule } : {})
            });
            muCount++;
        });
        console.log(`✅ MU Calendar (non-sport): ${muCount} events`);
        if (muCalAllDayCount) console.log(`  🗓 MU Calendar: ${muCalAllDayCount} row(s) starting 12:00 AM flagged all-day (feed end times: ${Object.entries(muCalAllDayEnds).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ×${v}`).join(' · ')})`);
        if (muCalProxyBlank === 0) {
            console.log(`  ✓ MU Calendar: category populated by proxy on all ${data.data.length} rows (Coursedog lookup + customerName heuristics dormant; ${cdLookupNote})`);
        } else if (muCalCatEmpty === 0) {
            console.log(`  ✓ MU Calendar: category via Coursedog lookup on ${muCalViaLookup}/${data.data.length} rows (proxy blank on ${muCalProxyBlank}; customerName heuristics dormant; ${cdLookupNote})`);
        } else {
            console.log(`  ⚠️ MU Calendar: category still EMPTY on ${muCalCatEmpty}/${data.data.length} rows (proxy blank ${muCalProxyBlank}, lookup filled ${muCalViaLookup}; ${cdLookupNote}) — customerName heuristics: ${muCalAthSkipHeur} athletics game(s) skipped, ${muCalStudentHeur} student-org row(s) relabeled, ${muCalNoCustomer} row(s) with no customerName, roster ${muCalOrgRoster.size} org keys`);
            if (muCalStillBlankTitles.length) console.log(`     still-blank sample: ${muCalStillBlankTitles.join(' | ')}`);
        }
        console.log(`  🎫 MU Calendar rows with an etix /p/ link in any field: ${muCalEtixRows}`);
        checkAcademicMilestones(data.data);
    } catch (e) { console.error("❌ MU Calendar error:", e.message); recordMiss('muCalendar', 'MU Calendar', e); }

    feedGuard('muCalendar', 'MU Calendar');
    feedMark('artsmu');
    // ===== 3b. ARTSMU.COM (WARE CENTER / WINTER CENTER — supplements MU Calendar) =====
    // Rows the feed DELIVERED this run (2026-11-05). The status dashboard used
    // to count post-merge survivors, and once MU Calendar started carrying the
    // Ware Center's whole season nearly every artsmu row merged away -- the
    // tile slid 20 -> 2 over a month and read "failing" while every show was
    // on the site. This array is what "is the feed alive" actually asks.
    const artsmuFetched = [];
    try {
        console.log("📡 Fetching artsmu.com events...");
        // Fetch multiple list pages to cover regular events + summer camps
        const listPages = [
            'https://artsmu.com/events/',
            'https://artsmu.com/arts-smarts-camps/'
        ];
        const eventUrls = new Set();
        for (const listUrl of listPages) {
            try {
                const listRes = await fetch(listUrl, { headers: baseHeaders, signal: AbortSignal.timeout(30000) });
                if (!listRes.ok) { console.log(`  ⚠️ ${listUrl} returned ${listRes.status}`); recordMiss('artsmu', 'MU Arts (artsmu.com)', 'listing page: HTTP ' + listRes.status, { partial: true }); continue; }
                const listHtml = await listRes.text();
                // Extract event URLs matching the pattern
                // `%` admitted 2026-11-05: accented slugs are percent-encoded on the
                // list page ("les-mis%c3%a9rables-in-concert", "se%c3%a1n-heelys-…")
                // and were silently never harvested -- Les Mis (ACMO rental, not on
                // MU Calendar) was missing from the site outright.
                const urlRegex = /https:\/\/artsmu\.com\/event\/[a-z0-9%-]+\/(?:the-ware-center|winter-visual-performing-arts-center)\/?/gi;
                let pageTotal = 0, pageNew = 0;
                for (const m of listHtml.matchAll(urlRegex)) {
                    const cleanUrl = m[0].replace(/\/$/, '') + '/';
                    pageTotal++;
                    if (!eventUrls.has(cleanUrl)) { eventUrls.add(cleanUrl); pageNew++; }
                }
                const pageLabel = listUrl.split('/').slice(-2,-1)[0];
                console.log(`  🔗 ${pageLabel}: ${pageTotal} URLs found (${pageNew} unique new)`);
            } catch (e) {
                console.log(`  ⚠️ ${listUrl} fetch failed: ${e.message}`); recordMiss('artsmu', 'MU Arts (artsmu.com)', 'listing page: ' + e.message, { partial: true });
            }
        }
        console.log(`  🔗 Total ${eventUrls.size} unique artsmu event URLs to check`);

        // Stage 2: Fetch each event page and parse structured data
        const monthMap = {January:0,February:1,March:2,April:3,May:4,June:5,July:6,August:7,September:8,October:9,November:10,December:11};
        let artsCount = 0, artsFailed = 0, artsSkipped = 0;
        // artsmu dedupes against ITSELF only (2026-09-18). It used to seed this set
        // from MU Calendar rows too, which made the fetch-time skip a DROP: when
        // "Jazz at the 'Ville" finally decoded its &#8216; the artsmu copy was
        // skipped here and its $10 price / etix link / muFreeTicket never reached the
        // kept row. Pass 2 (DEDUPLICATION & SAVE) merges the same pair WITH the
        // enrichment carry, as it already does for every artsmu/MU pair whose titles
        // differ (Kauffman, Xun Pan). buildCampDedupKey stays the TZ-aware key.
        const existingKeys = new Set();

        for (const eventUrl of eventUrls) {
            try {
                const evRes = await fetch(eventUrl, { headers: baseHeaders, signal: AbortSignal.timeout(15000) });
                if (!evRes.ok) { artsFailed++; continue; }
                const evHtml = await evRes.text();

                // Extract title from <title> or h1
                const titleMatch = evHtml.match(/<h1[^>]*>([^<]+)<\/h1>/i);
                if (!titleMatch) { artsFailed++; continue; }
                // Shared decodeEntities (2026-09-18): the inline chain here missed
                // &#8216;/&lsquo; — the LEADING smart quote in "Jazz at the 'Ville"
                // — so the title reached Pass 2 as "…the &#8216;Ville", norm
                // "jazz at the 8216 ville", and never matched MU Calendar (two
                // live dupe pairs, Oct 30 + Feb 26). The post-dedupe decode at
                // write time masked it in events.json.
                let title = decodeEntities(titleMatch[1]).trim();
                if (/^CANCELLED\b/i.test(title)) { artsSkipped++; recordSkip('artsmu-cancelled', { source: 'artsmu', title, link: eventUrl }); continue; }  // \b not ':' — "CANCELLED – Stars at the Break of Day" slipped the colon-only form (2026-08-23)

                // Date: "Friday, May 01, 2026" pattern near the top of the event page
                const dateMatch = evHtml.match(/(Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday),?\s+(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2}),?\s+(\d{4})/);
                if (!dateMatch) { artsFailed++; continue; }
                const [, , monthName, day, year] = dateMatch;

                // Time: "Performance: 7:30 pm" / "Begins: 7:30 pm" / "Show: 5 pm".
                // Deliberately NOT "Doors:" — doors-open is not the start time
                // (the Brandon Martinez recital rendered 7:00 for a 7:30 show
                // because its page says "Doors: 7 pm | Begins: 7:30 pm" and the
                // old Performance-only regex fell through to the 19:00 default).
                let hour = 19, min = 0;
                const timeMatch = evHtml.match(/(?:Performance|Begins|Show):\s*(\d{1,2})(?::(\d{2}))?\s*([ap])m/i);
                if (timeMatch) {
                    hour = parseInt(timeMatch[1]);
                    min = timeMatch[2] ? parseInt(timeMatch[2]) : 0;
                    if (timeMatch[3].toLowerCase() === 'p' && hour !== 12) hour += 12;
                    if (timeMatch[3].toLowerCase() === 'a' && hour === 12) hour = 0;
                }

                // Build date with explicit ET offset so timezone-unaware runners (UTC on GitHub Actions)
                // don't produce wrong times. Use -04:00 (EDT) for DST months, -05:00 (EST) otherwise.
                // Rough US DST: second Sunday of March through first Sunday of November.
                const yearNum = parseInt(year);
                const monthNum = monthMap[monthName]; // 0-indexed
                const dayNum = parseInt(day);
                // DST window approximation: months 3-10 (April-October) are always DST;
                // March and November depend on date — use day-of-month heuristics.
                let isDST;
                if (monthNum >= 3 && monthNum <= 9) isDST = true;           // Apr..Oct
                else if (monthNum === 2) isDST = dayNum >= 8;                // March: second Sunday ≥ day 8
                else if (monthNum === 10) isDST = dayNum < 8;                // November: first Sunday < day 8
                else isDST = false;                                          // Dec, Jan, Feb
                const offset = isDST ? '-04:00' : '-05:00';
                const pad = n => String(n).padStart(2, '0');
                const iso = `${year}-${pad(monthNum + 1)}-${pad(dayNum)}T${pad(hour)}:${pad(min)}:00${offset}`;
                const eventDate = new Date(iso);

                // Date range filter
                if (eventDate < pastDate || eventDate >= futureDate) { artsSkipped++; continue; }

                // Venue
                const venue = eventUrl.includes('winter-visual') ? 'Winter Visual & Performing Arts Center' : 'The Ware Center';

                // Price (2026-11-05b): BODY only, range first. The first "$" on these
                // pages is the <head> meta description, which leads with the adult
                // price ("Adults $35 • Students: $25") or the MU-discount sentence
                // ("one discounted ticket for $5.00") -- Seán Heely read $35, Milo
                // $15, Les Misérables $5. The "$12 to $15" box lives in the body.
                // Drop the MU-discount sentence before the single-"$" fallback.
                const evBody = evHtml.replace(/^[\s\S]*?<body\b[^>]*>/i, '')
                    .replace(/[^.<>]*\bMU\s+(?:ID|Students?)\b[^.<>]*\.?/gi, ' ');
                const priceMatch = evBody.match(/\$\d+(?:\.\d+)?\s*to\s*\$\d+(?:\.\d+)?/i)
                    || evBody.match(/\$\d+(?:\.\d+)?/);
                // "$12 to $15" -> "$12 - $15": the etix sweep writes ranges with a
                // dash, so a standalone artsmu row and an enriched one read alike.
                let price = priceMatch ? priceMatch[0].replace(/\s+to\s+/i, ' - ') : '';
                // Bare price box (2026-12-09): many pages print the price box with no "$"
                // (<div class="... eventCost ..."> ... <span> 10.00 </span>) -- Jazz at the
                // 'Ville read 'Open To Public'. Only when the body has no "$" price at all.
                if (!price) {
                    const box = /eventCost[^>]*>[\s\S]{0,200}?<span[^>]*>\s*(\d{1,3}(?:\.\d{1,2})?)(?:\s*(?:to|-)\s*(\d{1,3}(?:\.\d{1,2})?))?\s*<\/span>/i.exec(evHtml);
                    const boxFmt = s => { const v = parseFloat(s); return '$' + (Number.isInteger(v) ? String(v) : v.toFixed(2)); };
                    if (box && parseFloat(box[1]) > 0) price = boxFmt(box[1]) + (box[2] && parseFloat(box[2]) > parseFloat(box[1]) ? ' - ' + boxFmt(box[2]) : '');
                }

                // Ticket link: Etix URL
                const etixMatch = evHtml.match(/https:\/\/www\.etix\.com\/ticket\/p\/\d+\/[^"\s?&<]+/);
                const ticketLink = etixMatch ? etixMatch[0] : '';

                // Description: look for content between known markers — keep short
                let description = '';
                const descMatch = evHtml.match(/<div[^>]*class="[^"]*event[_-]?description[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
                if (descMatch) description = descMatch[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 500);

                // Dedupe against MU Calendar entries (TZ-aware via buildCampDedupKey)
                const key = buildCampDedupKey(title, eventDate);
                if (existingKeys.has(key)) { artsSkipped++; continue; }

                // Tag: art exhibit events are different from performances
                const tags = ['MU'];
                if (/exhibit|gallery|on display/i.test(title + ' ' + description)) tags.push('Art Exhibit');
                else tags.push('Arts Concert / Performance');

                // Tell School MU-students-free boilerplate lives on the
                // artsmu event page too — and artsmu we CAN fetch (etix is
                // challenge-walled, 2026-08-24). Same stable phrase as
                // parseEtixTicketInfo keys on.
                const muFreeTicket = /free ticket with a valid MU ID/i.test(evHtml);
                // Ware film/First-Friday programs are titled "<Show> – FREE" on artsmu
                // and ticketed at $0 on etix — free admission, but you still claim a
                // ticket. freeTicket is a DISPLAY field (not a tag): it survives the
                // false-Free veto downstream and flips "Buy Tickets" to "Free Tickets"
                // (2026-09-16). A $ amount on the page still wins.
                const freeTicket = !price && /\s[–—-]\s*free\s*$/i.test(title);
                events.push({
                    title, date: eventDate.toISOString(), location: venue,
                    tags, price: price || (freeTicket ? 'Free' : 'Open To Public'),
                    ticketLink, sourceLink: eventUrl, description,
                    ...(muFreeTicket ? { muFreeTicket: true } : {}),
                    ...(freeTicket ? { freeTicket: true } : {})
                });
                existingKeys.add(key);
                artsmuFetched.push(events[events.length - 1]);
                artsCount++;
            } catch (e) {
                artsFailed++;
            }
        }
        console.log(`✅ artsmu.com: ${artsCount} new events (${artsSkipped} skipped, ${artsFailed} failed)`);
    } catch (e) { console.error("❌ artsmu.com error:", e.message); recordMiss('artsmu', 'MU Arts (artsmu.com)', e); }
    feedGuard('artsmu', 'MU Arts (artsmu.com)', { keepRows: true });
    // ===== 3c. ECKERT ART GALLERY (current-season page — receptions + gallery talks) =====
    // The gallery in the Winter Center runs 3–4 exhibitions a year, each with a
    // reception (and usually a gallery talk) announced on its season page, often
    // weeks before Art & Design posts the MU Calendar entry (Field Notes 2026-09 came
    // through the calendar; "Unfolding" 2026-11-12 was on the page first). Rows ride the
    // calendar's own tag triple so filters/subscriptions/iCal treat them as MU arts
    // rows (no Hard Rule 7 exposure) and Pass 2 merges them with the calendar /
    // GetInvolved twin via the Eckert alias tier -- the gallery row always LOSES the
    // merge but hands the winner its sourceLink (Adam's rule, 2026-11-09: the calendar
    // entry only points to this page anyway) and its endTime.
    // Price: receptions are unticketed and every past copy reads "Free and open to the
    // public, no tickets required" -- 'Free' is set as a constant, not read from the page.
    // Failure modes: fetch error or ZERO exhibition blocks parsed (= page layout
    // changed) -> 7-day carry-forward of last good gallery rows; blocks parsed but no
    // receptions = legitimately nothing announced, not a failure.
    const eckertFetched = [];
    try {
        console.log("📡 Fetching Eckert Art Gallery season page...");
        const eckRes = await fetch(ECKERT_URL, { headers: baseHeaders, signal: AbortSignal.timeout(30000) });
        if (!eckRes.ok) throw new Error(`HTTP ${eckRes.status}`);
        const parsed = parseEckertSeason(await eckRes.text(), now);
        if (parsed.exhibitions.length === 0) throw new Error('0 exhibition blocks parsed -- page layout changed?');
        let eckCount = 0, eckSkipped = 0;
        for (const rc of parsed.receptions) {
            const startIso = new Date(parseEventInstant(`${rc.date}T${rc.start}:00`));
            const endIso = new Date(parseEventInstant(`${rc.date}T${rc.end}:00`));
            if (isNaN(startIso.getTime()) || startIso < pastDate || startIso >= futureDate) { eckSkipped++; continue; }
            const talk = rc.talkTime ? (() => { const [h, mi] = rc.talkTime.split(':').map(Number); const h12 = h % 12 || 12; return `${h12}${mi ? ':' + String(mi).padStart(2, '0') : ''} ${h >= 12 ? 'p.m.' : 'a.m.'}`; })() : null;
            const description = [
                `${rc.kind} for the exhibition \u201c${rc.show}\u201d${rc.datesText ? ` (on view ${rc.datesText})` : ''}.`,
                talk ? `Gallery Talk${rc.talkWith ? ` with ${rc.talkWith}` : ''} at ${talk}${talk.endsWith('.') ? '' : '.'}` : '',   // "6 p.m." already ends the sentence (double period seen 11-09)
                'Eckert Art Gallery, Winter Visual & Performing Arts Center, 60 W. Cottage Ave. Free and open to the public.',
                rc.blurb
            ].filter(Boolean).join(' ');
            events.push({
                title: `Eckert Art Gallery ${rc.kind}: \u201c${rc.show}\u201d`,
                date: startIso.toISOString(),
                endTime: endIso > startIso ? endIso.toISOString() : undefined,
                location: 'Eckert Art Gallery, Winter Visual & Performing Arts Center',
                tags: ['MU', 'Arts Concert / Performance', 'Art & Design'],
                price: 'Free', ticketLink: '',
                sourceLink: ECKERT_URL,
                description,
                orgName: 'Eckert Art Gallery', orgShortName: 'Eckert Art Gallery'
            });
            eckertFetched.push(events[events.length - 1]);
            eckCount++;
        }
        pmCarry.ok.eckert = true;
        console.log(`✅ Eckert Art Gallery: ${eckCount} reception(s) from ${parsed.exhibitions.length} exhibition block(s)${eckSkipped ? ` (${eckSkipped} outside window)` : ''}`);
        for (const rc of parsed.receptions) console.log(`  🖼 ${rc.date} ${rc.start}-${rc.end} ${rc.kind}: "${rc.show}"${rc.talkTime ? ` · talk ${rc.talkTime}` : ''}`);
    } catch (e) {
        console.error("❌ Eckert Art Gallery error:", e.message); recordMiss('eckert', 'Eckert Art Gallery', e);
        pmCarryApply('eckert', 'Eckert Art Gallery', 7 * 24 * 60 * 60 * 1000);
    }
    // ===== 3d. HAND-MAINTAINED CAMPS (camps.json) =====
    // For camps where automated scraping fails (e.g., TotalCamps API blocks GHA IPs).
    // Edit /camps.json in the repo root to add/update camps. They'll appear on the site within the hour.
    // Dedup set for the camps.json loader below: keyed off what's already
    // in the events array so a camp that duplicates an existing event
    // (same title, same day) is skipped. The loader mutates it as it adds entries.
    const existingKeys4 = new Set(events.map(e => buildCampDedupKey(e.title, e.date)));
    try {
        const campsPath = path.join(__dirname, '../camps.json');
        if (fs.existsSync(campsPath)) {
            const campsData = JSON.parse(fs.readFileSync(campsPath, 'utf-8'));
            if (Array.isArray(campsData)) {
                let campCount = 0, campSkipped = 0;
                // Same dedup shape as artsmu — shared helper keeps both passes
                // aligned. Critical for camps where existing events from MU
                // Calendar arrive as naive ET strings and the new Date()
                // we build below resolves to a UTC instant.
                for (const camp of campsData) {
                    if (!camp.title || !camp.date) { campSkipped++; recordSkip('camps-skipped', {}, { countOnly: true }); continue; }
                    const campDate = new Date(camp.date);
                    if (isNaN(campDate.getTime())) { campSkipped++; recordSkip('camps-skipped', {}, { countOnly: true }); continue; }
                    if (campDate < pastDate || campDate >= futureDate) { campSkipped++; recordSkip('camps-skipped', {}, { countOnly: true }); continue; }
                    const key = buildCampDedupKey(camp.title, campDate);
                    if (existingKeys4.has(key)) { campSkipped++; recordSkip('camps-skipped', {}, { countOnly: true }); continue; }
                    // Pass through endTime if specified — needed for non-camp events
                    // (like the Summer Fun Series, which are 6-7pm slots, not full-day
                    // camps that fallback durations would handle correctly). Field is
                    // optional; when absent, the same TYPE_DEFAULTS fallback used for
                    // every other source applies.
                    let resolvedEndTime;
                    if (camp.endTime) {
                        const endDate = new Date(camp.endTime);
                        if (!isNaN(endDate.getTime())) resolvedEndTime = endDate.toISOString();
                    }
                    // Alumni-page events (tags 'Alumni Event' / 'Summer Fun
                    // Series') are townie-audience: MU markets them to the
                    // local community, not students. audience 'townie-only'
                    // hides them from confirmed Marauders only (unset viewers
                    // still see them — the site-wide audience convention). An
                    // explicit camp.audience field on the entry wins over the
                    // tag-derived default.
                    const campTags = Array.isArray(camp.tags) ? camp.tags : ['MU', 'Summer Camp'];
                    // Two-tier routing (constants above classifyAudience,
                    // 2026-08-18): only FULLY_EXEMPT titles (Homecoming)
                    // escape the townie-only stamp. DUAL_AUDIENCE titles
                    // (Candlelighting) deliberately KEEP it — this camps copy
                    // is the townie-facing marketing copy; the MU Calendar
                    // twin carries the campus copy as 'mu-only'. Title-keyed
                    // so next year's entries auto-route.
                    const campIsAlumni = (campTags.includes('Alumni Event') || campTags.includes('Summer Fun Series'))
                        && !ALUMNI_FULLY_EXEMPT_RE.test(camp.title || '');
                    events.push({
                        title: camp.title,
                        date: campDate.toISOString(),
                        endTime: resolvedEndTime,
                        location: camp.location || 'Millersville University',
                        tags: campTags,
                        price: camp.price || '',
                        ticketLink: camp.registrationUrl || camp.ticketLink || '',
                        sourceLink: camp.sourceLink || camp.registrationUrl || '',
                        description: camp.description || '',
                        kidFriendly: camp.kidFriendly !== false,
                        ...(camp.audience ? { audience: camp.audience }
                            : campIsAlumni ? { audience: 'townie-only' } : {})
                    });
                    existingKeys4.add(key);
                    campCount++;
                }
                console.log(`✅ Hand-maintained camps: ${campCount} loaded from camps.json (${campSkipped} skipped)`);
            }
        } else {
            console.log(`ℹ️  camps.json not found at ${campsPath} — skipping hand-maintained camps`);
        }
    } catch (e) { console.error("❌ camps.json error:", e.message); }

    feedMark('muGetInvolved');
    // ===== 4. CLUBS/ORGS (ANTHOLOGY / GETINVOLVED API) =====
    try {
        console.log("📡 Fetching Clubs/Orgs...");
        // Fetch future events (from today forward) and past events separately
        const giUrlFuture = `https://getinvolved.millersville.edu/api/discovery/event/search?endsAfter=${today.toISOString().split('T')[0]}T00:00:00-04:00&orderByField=endsOn&orderByDirection=ascending&status=Approved&take=200`;
        const giUrlPast = `https://getinvolved.millersville.edu/api/discovery/event/search?endsAfter=${startDay}T00:00:00-04:00&endsBefore=${today.toISOString().split('T')[0]}T00:00:00-04:00&orderByField=endsOn&orderByDirection=descending&status=Approved&take=100`;

        // Extra fetches purely to discover org names — events from the past 2 years.
        // We don't use these events for the timeline; we only mine org names from them.
        // Split into chunks to work around any per-request row limits.
        const twoYearsAgo = new Date(today.getTime() - 730 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
        const oneYearAgo = new Date(today.getTime() - 365 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
        const giUrlOrgDiscovery1 = `https://getinvolved.millersville.edu/api/discovery/event/search?endsAfter=${twoYearsAgo}T00:00:00-04:00&endsBefore=${oneYearAgo}T00:00:00-04:00&orderByField=endsOn&orderByDirection=descending&status=Approved&take=400`;
        const giUrlOrgDiscovery2 = `https://getinvolved.millersville.edu/api/discovery/event/search?endsAfter=${oneYearAgo}T00:00:00-04:00&endsBefore=${startDay}T00:00:00-04:00&orderByField=endsOn&orderByDirection=descending&status=Approved&take=400`;

        const [giFuture, giPast, giOrgDisc1, giOrgDisc2] = await Promise.allSettled([
            fetch(giUrlFuture, { headers: baseHeaders }).then(r => r.json()),
            fetch(giUrlPast, { headers: baseHeaders }).then(r => r.json()),
            fetch(giUrlOrgDiscovery1, { headers: baseHeaders }).then(r => r.json()),
            fetch(giUrlOrgDiscovery2, { headers: baseHeaders }).then(r => r.json())
        ]);

        const giItems = [
            ...((giFuture.status === 'fulfilled' ? giFuture.value.value : []) || []),
            ...((giPast.status === 'fulfilled' ? giPast.value.value : []) || [])
        ];
        // Items used only for org-name mining (not added to events timeline)
        const giOrgDiscoveryItems = [
            ...((giOrgDisc1.status === 'fulfilled' ? giOrgDisc1.value.value : []) || []),
            ...((giOrgDisc2.status === 'fulfilled' ? giOrgDisc2.value.value : []) || [])
        ];
        let clubCount = 0;

        // Track orgs seen in events so we can build a clubs.json from this dataset
        // (the dedicated /organization/search endpoint returns HTTP 500 for anonymous callers,
        //  so deriving from events is the reliable alternative).
        if (!global._orgsFromEvents) global._orgsFromEvents = new Map();
        const orgsMap = global._orgsFromEvents;
        // Record every org seen in giItems regardless of event date, so orgs with
        // only old events still appear in the directory.
        // Also include the deep-past org-discovery items to catch orgs that host events rarely.
        const orgSourceLists = [giItems, giOrgDiscoveryItems];
        orgSourceLists.forEach(list => {
            list.forEach(item => {
                if (!item.organizationName) return;
                const orgName = item.organizationName.trim();
                if (orgName && !orgsMap.has(orgName)) {
                    orgsMap.set(orgName, {
                        name: orgName,
                        category: (item.categoryNames && item.categoryNames[0]) || '',
                        categories: item.categoryNames || [],
                        shortName: '',
                        id: ''
                    });
                }
            });
        });

        giItems.forEach(item => {
            const eventDate = new Date(item.startsOn);
            if (eventDate < pastDate || eventDate >= futureDate) return;

            // Intramural registration windows duplicate the DSE Rec source --
            // see isIntramuralRegistration() (shared with the MU Calendar
            // "Student Event" relabel path; change there, not here).
            if (isIntramuralRegistration(item.name, item.description, item.organizationName)) {
                console.log(`\u23ed\ufe0f  Skipped intramural registration (GetInvolved dup of DSE Rec): "${(item.name || '').trim()}"`);
                recordSkip('intramural-dup', { source: 'GetInvolved', title: item.name, date: item.startsOn, note: 'DSE Rec carries the registration' });
                return;
            }

            // Display tags start with internal markers (MU/Clubs/Orgs are hidden
            // by frontend) + GetInvolved + the org name. Theme and categoryNames
            // are deliberately NOT pushed to display tags — end users don't
            // benefit from seeing "Educational Program", "ThoughtfulLearning",
            // "Tabling", "GroupBusiness", etc. on cards. Those values still
            // feed the classifyAudience logic via rawTags below, and a small
            // set of derived labels (Fundraising, Greek Life, Residence Halls,
            // Club Sports) are still added when the theme/category patterns
            // match.
            let tags = ["MU", "GetInvolved", "Clubs/Orgs"];
            let orgDisplayName = (item.organizationName || '').trim();
            // Title-pattern override beats upstream organizationName — same
            // reasoning as the MU Calendar path. Allows curated mappings like
            // "Lavender Legacy" → "GSA" to work regardless of which scraper
            // path the event arrives through.
            const titleOverrideGI = resolveOrgFromTitle(item.name || '');
            if (titleOverrideGI) orgDisplayName = titleOverrideGI;
            if (orgDisplayName) tags.push(orgDisplayName);

            // rawTags retained for classifyAudience (greek life, residence hall,
            // service/community/fundraising signals) — not for display.
            let rawTags = [];
            if (orgDisplayName) rawTags.push(orgDisplayName);
            if (item.theme && item.theme !== "Not Applicable") rawTags.push(item.theme.trim());
            (item.categoryNames || []).forEach(c => rawTags.push(c.trim()));

            // Extract student perks/benefits
            const benefits = [];
            (item.benefitNames || []).forEach(b => {
                const bl = b.toLowerCase();
                if (bl.includes('food')) benefits.push('Free Food');
                else if (bl.includes('free stuff') || bl.includes('swag') || bl.includes('giveaway')) benefits.push('Free Stuff');
                else if (bl.includes('credit')) benefits.push('Credit');
            });
            // Also scan description & title for free food / swag signals (some events don't set benefits)
            const descText = (item.description || '').toLowerCase();
            const nameText = (item.name || '').toLowerCase();
            const combined = nameText + ' ' + descText;
            if (!benefits.includes('Free Food') && /\bfree (food|pizza|snacks|refreshments|lunch|dinner|breakfast|coffee|drinks)\b|\bpizza (will be )?provided\b|\bfood (will be )?(served|provided)\b/i.test(combined)) {
                benefits.push('Free Food');
            }
            if (!benefits.includes('Free Stuff') && /\bfree (t.?shirt|shirts|swag|merch|giveaway|prize)\b|\braffle\b|\bprize drawing\b/i.test(combined)) {
                benefits.push('Free Stuff');
            }

            const name = (item.name || "").toLowerCase();
            const orgName = (item.organizationName || "").toLowerCase();
            const greekRegex = /^(alpha|beta|gamma|delta|epsilon|zeta|eta|theta|iota|kappa|lambda|xi|omicron|pi|rho|sigma|tau|upsilon|phi|chi|psi|omega)\b/i;

            rawTags.forEach(t => {
                const lt = t.toLowerCase();
                // Skip athletics/competition noise — Sidearm is the source of truth
                // for those, and GetInvolved often double-tags club sports games.
                if (/athletics|^competition$|^competitions$/.test(lt)) return;
                // Normalize fundraising/greek patterns into clean display tags.
                // Any other rawTag is classification-only and is NOT surfaced.
                if (/fundrais/.test(lt)) { if (!tags.includes('Fundraising')) tags.push('Fundraising'); }
                else if (/fraternity|sorority|greek/.test(lt)) { if (!tags.includes('Greek Life')) tags.push('Greek Life'); }
            });

            if (/housing and residential|residence hall/.test(orgName)) tags.push('Residence Halls');
            if (/greek council/.test(orgName) || greekRegex.test(orgName) || greekRegex.test(name)) tags.push('Greek Life');

            // Use word-boundary matching, NOT String.includes — short tokens
            // like "mma" otherwise false-match inside words like "scriMMAge",
            // pulling Mock Trial Club's "Internal Scrimmage" onto the Sports
            // page. The escaped-and-anchored regex requires the sport name
            // to appear as its own whole word(s).
            const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const sportWordMatch = (haystack, needle) => new RegExp(`\\b${escapeRe(needle)}\\b`, 'i').test(haystack);
            // Club-stripped copies (2026-09-30): Engage names the orgs "Women's Club
            // Soccer" / "Men's Club Soccer" -- the word "club" sits between gender
            // and sport, so hGameClubSports' "women's soccer" never word-matched
            // (only "Ice Hockey Club (D3)" passed: sport words adjacent). Strip
            // "club" + a trailing "(dN)" division marker before matching. Both
            // inputs are already lower-cased above.
            const stripClub = s => s.replace(/\bclub\b/g, ' ').replace(/\(d\d\)/g, ' ').replace(/\s+/g, ' ').trim();
            const nameCS = stripClub(name), orgCS = stripClub(orgName);
            let isPermittedSport = hGameClubSports.some(s => sportWordMatch(nameCS, s) || sportWordMatch(orgCS, s));

            // Only classify as Club Sports if the event looks like an actual game/match
            // Practices, fundraisers, trips, community service etc. stay as regular events
            const isCompetitiveGame = /\bvs\.?\b|\bversus\b|\bgame\b|\bmatch\b|\btournament\b|\binvitational\b|\bchampionship\b|\bscrimmage\b|@\s*[A-Z]/i.test(name);

            if ((isPermittedSport || tags.some(t => t.toLowerCase().includes('club sport'))) && isCompetitiveGame) {
                tags.push("Club Sports");
                // Women-first else-if (2026-09-01): "women's" CONTAINS "men's",
                // so the old unordered substring pair double-tagged women's
                // games with Men's too (dormant -- zero club-sports rows in the
                // feed when fixed -- but it bites the first women's posting).
                // Gender: title first, else the org ("Home game versus Salisbury
                // University" carries none; org = "women's club soccer") -- the
                // cs-soccer-womens pref needs Women's + Soccer to fire.
                const csGenderSrc = /women's|womens|\bmen's|\bmens\b/.test(name) ? name : orgName;
                if (/women's|womens/.test(csGenderSrc)) tags.push("Women's");
                else if (/men's|mens/.test(csGenderSrc)) tags.push("Men's");
                // Same word-boundary safety on the sportsList categorization —
                // without it, "tennis" would match inside e.g. "antennis" (less
                // realistic but still safer to be strict).
                // Sport: title first, else the club-stripped org (same reason).
                const csSportSrc = sportsList.some(s => sportWordMatch(name, s)) ? name : orgCS;
                sportsList.forEach(s => { if (sportWordMatch(csSportSrc, s)) tags.push(s); });

                // Home game detection for club sports
                const loc = (item.location || '').toLowerCase();
                const homeWords = ['pucillo', 'chryst', 'biemesderfer', 'cooper park', 'seaber', 'mccomsey', 'anttonen', 'millersville', 'comet'];
                if (homeWords.some(k => loc.includes(k)) || /\bvs\b|\bhome game\b/.test(name)) tags.push("Home Game Mode");
            }

            // Audience classification: default mu-only (student-only), promote to public if signals match.
            // Logic lives in classifyAudience() helper since MU Calendar Student Events reuse it below.
            const audience = classifyAudience({
                titleText: nameText, descText, orgName,
                rawTags, tags, benefits
            });
            const gateRule = audience === 'mu-only' ? lastGateRule : '';   // gated-rows card (2026-11-24)

            events.push({
                title: decorateGenericTitle(item.name || "Student Event", orgDisplayName),
                date: eventDate.toISOString(),
                location: item.location || "Campus", tags: [...new Set(tags)],
                price: "Free",
                ticketLink: "",
                sourceLink: `https://getinvolved.millersville.edu/event/${item.id}`,
                description: item.description || "",
                // CampusLabs CDN URL. The discovery API returns just a bare
                // filename in `imagePath` (e.g. "62a129db-...PNG"), not a
                // resolvable URL. The canonical CDN path is
                //   https://se-images.campuslabs.com/clink/images/<filename>
                // The `?preset=med-w` query gets the 600×300 medium-width
                // variant — renders inline as an <img> rather than the
                // 1300×780 original which downloads as a file. Empty when
                // imagePath is missing; SLIM_FIELDS strips it downstream.
                image: item.imagePath
                    ? `https://se-images.campuslabs.com/clink/images/${item.imagePath}?preset=med-w`
                    : '',
                benefits: benefits,
                audience: audience,
                ...(gateRule ? { _gate: gateRule } : {}),
                ...(orgDisplayName ? { orgName: orgDisplayName, orgShortName: resolveOrgShortName(orgDisplayName) } : {})
            });
            clubCount++;
        });
        const giEvents = events.filter(e => (e.tags||[]).includes('GetInvolved'));
        const publicCount = giEvents.filter(e => e.audience === 'public').length;
        const muOnlyCount = giEvents.filter(e => e.audience === 'mu-only').length;
        console.log(`✅ Clubs/Orgs: ${clubCount} events (${publicCount} public, ${muOnlyCount} MU-only)`);
    } catch (e) { console.error("❌ Clubs/Orgs error:", e.message); recordMiss('muGetInvolved', 'MU GetInvolved', e); }

    feedGuard('muGetInvolved', 'MU GetInvolved');
    feedMark('phantomPower');
    // ===== 5. PHANTOM POWER (JamBase primary + Eventbrite enrichment) =====
    //
    // Phantom Power's own website only promotes 1-3 featured shows at a time and
    // its Eventbrite organizer page is SPA-rendered (unscrapable). JamBase, a
    // concert aggregator, maintains a server-rendered public venue page with
    // the full upcoming calendar — typically 15-20 shows out 6 months. That's
    // our primary source.
    //
    // Eventbrite still matters because it owns the ticket URL. We do a second,
    // cheap fetch of phantompower.net to harvest its 1-3 featured Eventbrite
    // URLs, then overlay those onto JamBase entries by fuzzy-matching artist
    // name + date. Shows with no Eventbrite match fall back to the JamBase show
    // page URL — users can click through to JamBase which redirects to tickets.
    //
    // Default time: Phantom Power's standard door time is 8pm ET. Some shows
    // start earlier (6pm / 7pm) but JamBase only publishes dates, not times.
    // This is good enough for event cards — the UI shows the date prominently
    // and users are expected to verify time on the ticket page.
    let ppCount = 0;
    try {
        // Phantom Power scrape strategy (as of Apr 2026):
        //
        //   PRIMARY:   Eventbrite organizer page (ID 29187724817) — Phantom
        //              Power's own published calendar, 30+ upcoming shows.
        //              We scrape the organizer listing page HTML for event
        //              URLs, then hit each event page for details.
        //   SECONDARY: phantompower.net homepage — catches 1-3 featured
        //              shows that might be promoted outside Eventbrite.
        //   TERTIARY:  JamBase venue page — used to be primary but started
        //              returning HTTP 403 "Host not in allowlist" on our
        //              scraper IP around Apr 2026. Attempted silently now;
        //              when it comes back online we'll pick up extra dates
        //              automatically without any code change.
        //
        // Each source contributes URLs to a single ebUrls Set (de-duped),
        // then one fetch-per-URL pass extracts event details. Emits events
        // with ticketLink = sourceLink = the Eventbrite event page.

        const allEventbriteUrls = new Set();  // Deduped across all sources

        // ---- SOURCE 1: Eventbrite organizer listing (PRIMARY) ----
        console.log("📡 Fetching Phantom Power events via Eventbrite organizer...");
        try {
            const orgRes = await fetch('https://www.eventbrite.com/o/phantom-power-29187724817', {
                headers: baseHeaders,
                signal: AbortSignal.timeout(15000)
            });
            if (orgRes.ok) {
                const orgHtml = await orgRes.text();
                // Organizer pages render a list of event cards each with an
                // /e/...-<eventId> link. Pull unique event IDs — regex captures
                // both the trailing 11-12 digit ID and the full URL.
                const evRe = /https:\/\/www\.eventbrite\.com\/e\/([^"'\s<>)]+?-(\d{10,13}))/g;
                const seenIds = new Set();
                let em;
                while ((em = evRe.exec(orgHtml)) !== null) {
                    if (seenIds.has(em[2])) continue;
                    seenIds.add(em[2]);
                    allEventbriteUrls.add(em[1] ? `https://www.eventbrite.com/e/${em[1]}` : em[0]);
                }
                console.log(`   Organizer page: ${seenIds.size} Eventbrite URL(s)`);
            } else {
                console.log(`   ⚠️  Eventbrite organizer page returned HTTP ${orgRes.status}`);
                recordMiss('phantomPower', 'Phantom Power', 'Eventbrite organizer page: HTTP ' + orgRes.status, { partial: true });
            }
        } catch (e) {
            console.log(`   ⚠️  Eventbrite organizer fetch failed: ${e.message}`); recordMiss('phantomPower', 'Phantom Power', 'Eventbrite organizer page: ' + e.message, { partial: true });
        }

        // ---- SOURCE 2: phantompower.net homepage (SECONDARY) ----
        try {
            const ppRes = await fetch('https://www.phantompower.net/', {
                headers: baseHeaders,
                signal: AbortSignal.timeout(10000)
            });
            if (ppRes.ok) {
                const ppHtml = await ppRes.text();
                const urlRe = /https:\/\/www\.eventbrite\.com\/e\/[^"'\s<>)]+?-(\d+)/g;
                let prevSize = allEventbriteUrls.size;
                const seenIdsPP = new Set();
                let em;
                while ((em = urlRe.exec(ppHtml)) !== null) {
                    if (seenIdsPP.has(em[1])) continue;
                    seenIdsPP.add(em[1]);
                    allEventbriteUrls.add(em[0]);
                }
                const added = allEventbriteUrls.size - prevSize;
                console.log(`   phantompower.net: ${seenIdsPP.size} URL(s) found, ${added} new`);
            }
        } catch (e) { /* best-effort — homepage down is non-critical */ }

        // ---- SOURCE 3: JamBase venue page (TERTIARY, may be blocked) ----
        const jbSeen = new Map(); // url -> { title, date } — used when JamBase works
        let jbFailed = '';        // 2026-12-16: why JamBase gave nothing this run ('' = it answered)
        try {
            const jbRes = await fetch('https://www.jambase.com/venue/phantom-power', {
                headers: baseHeaders,
                signal: AbortSignal.timeout(15000)
            });
            if (jbRes.ok) {
                const jbHtml = await jbRes.text();
                const showRe = /<a[^>]*href="((?:https:\/\/[^"]+)?\/show\/[^"]*-phantom-power-(\d{4})(\d{2})(\d{2}))"[^>]*>([\s\S]*?)<\/a>/g;
                let m;
                while ((m = showRe.exec(jbHtml)) !== null) {
                    const [, hrefPart, yyyy, mm, dd, rawText] = m;
                    const url = hrefPart.startsWith('http') ? hrefPart : `https://www.jambase.com${hrefPart}`;
                    const text = rawText.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ').trim();
                    if (!text || text.length < 2) continue;
                    if (/^(Tickets & Info|Calendar|Buy Tickets|More Info)$/i.test(text)) continue;
                    if (jbSeen.has(url)) continue;
                    jbSeen.set(url, { title: text, date: new Date(parseEventInstant(`${yyyy}-${mm}-${dd}T20:00:00`)) });
                }
                console.log(`   JamBase: ${jbSeen.size} show(s)`);
            } else {
                // 403 "Host not in allowlist" is the known failure mode as of
                // Apr 2026 — log at debug level, not warning, since it's no
                // longer the primary source.
                console.log(`   JamBase: HTTP ${jbRes.status} (source tertiary, not fatal)`);
                jbFailed = 'HTTP ' + jbRes.status;
            }
        } catch (e) { jbFailed = String((e && e.message) || e || 'no answer').slice(0, 80); }
        // ---- JamBase carry-forward (2026-12-16) ----
        // The 20:13Z 12-16 build: JamBase answered 403 and the six shows only JamBase lists
        // left the site (19 -> 13 events) -- the whole-feed guard below never fires for that,
        // because Eventbrite still answered. When JamBase fails, the JamBase-only rows of the
        // previous build stand in, each for up to 7 days after JamBase last listed it
        // (`jbSeenAt` on the row). They go through the same Eventbrite de-dupe and date window
        // as fresh ones. One partial miss under its own key, so the status page shows it and
        // the feed guard's own verdict is untouched.
        const JB_CARRY_MAX_MS = 7 * 86400 * 1000;
        let jbCarried = 0;
        if (jbFailed) {
            try {
                for (const r of pmPrevLoad().prevEvents) {
                    if (!r || r.location !== 'Phantom Power' || !/^https:\/\/www\.jambase\.com\/show\//.test(String(r.sourceLink || ''))) continue;
                    const seenAt = r.jbSeenAt || new Date().toISOString();   // rows from before this change: the 7 days start now
                    const d = new Date(r.date);
                    if (isNaN(d.getTime()) || Date.now() - Date.parse(seenAt) > JB_CARRY_MAX_MS || jbSeen.has(r.sourceLink)) continue;
                    jbSeen.set(r.sourceLink, { title: r.title, date: d, seenAt });
                    jbCarried++;
                }
            } catch (_) { /* nothing to carry */ }
            console.log(`   ${jbCarried ? '♻️' : '⚠️'} JamBase: ${jbFailed} — ${jbCarried} JamBase-only show(s) kept from the last build (7-day cap)`);
            recordMiss('phantomJamBase', 'Phantom Power (JamBase listing)', jbFailed + (jbCarried ? ` [kept ${jbCarried} show(s)]` : ''), { partial: true });
        }

        // ---- EMIT EVENTS: fetch each Eventbrite URL, extract details ----
        console.log(`   Processing ${allEventbriteUrls.size} unique Eventbrite URL(s)...`);
        const ebEventsEmitted = [];
        for (const ebUrl of allEventbriteUrls) {
            try {
                const res = await fetch(ebUrl, { headers: baseHeaders, signal: AbortSignal.timeout(10000) });
                if (!res.ok) continue;
                const ebHtml = await res.text();
                const before = events.length;
                extractPhantomPowerEventFromHTML(ebHtml, ebUrl, events, today, futureDate);
                if (events.length > before) {
                    ebEventsEmitted.push({ url: ebUrl, title: events[events.length - 1].title, date: new Date(events[events.length - 1].date) });
                    ppCount++;
                }
            } catch (e) { /* individual fetch failures are routine */ }
            // Rate limit: Eventbrite is tolerant but we're still polite.
            await new Promise(r => setTimeout(r, 200));
        }

        // Merge JamBase-only shows (not represented in Eventbrite URLs) as
        // events with JamBase as the source link. Rare — most shows have an
        // Eventbrite URL too — but ensures we don't lose a show just because
        // Phantom Power didn't link its Eventbrite equivalent.
        const norm = s => (s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().replace(/^(?:the|an|a) /, '');
        let jbOnlyCount = 0;
        for (const [jbUrl, jb] of jbSeen.entries()) {
            if (jb.date < today || jb.date >= futureDate) continue;
            // Skip if we already emitted a matching Eventbrite event for this show.
            const jbTitleNorm = norm(jb.title);
            const firstWord = jbTitleNorm.split(' ')[0];
            const dupe = ebEventsEmitted.some(eb => {
                const ebNorm = norm(eb.title);
                const titleMatch = (firstWord.length >= 3 &&
                    (ebNorm.startsWith(firstWord) || jbTitleNorm.startsWith(ebNorm.split(' ')[0]))) ||
                    (jbTitleNorm.length >= 5 && (' ' + ebNorm + ' ').includes(' ' + jbTitleNorm + ' '));
                const dayDiff = Math.abs(eb.date - jb.date) / 86400000;
                return titleMatch && dayDiff <= 2;
            });
            if (dupe) continue;
            events.push({
                title: jb.title,
                date: jb.date.toISOString(),
                location: "Phantom Power",
                tags: ["Other", "Live Music"],
                price: "Ticket Required",
                ticketLink: jbUrl,
                sourceLink: jbUrl,
                jbSeenAt: jb.seenAt || new Date().toISOString()   // 2026-12-16: when JamBase last listed it (carry cap)
            });
            ppCount++;
            jbOnlyCount++;
        }

        console.log(`✅ Phantom Power: ${ppCount} events (${ebEventsEmitted.length} via Eventbrite, ${jbOnlyCount} JamBase-only)`);

        // ---- DATA QUALITY: alert only on TOTAL pipeline failure ----
        // Earlier version pinged /fail whenever JamBase alone was empty. Now
        // that JamBase is optional, ping only when BOTH Eventbrite sources
        // (organizer + phantompower.net) yielded zero usable events. That's
        // the true "we lost our concert feed" state.
        if (ppCount === 0) {
            console.warn(`⚠️  DATA QUALITY: All Phantom Power sources returned 0 events. Eventbrite organizer, phantompower.net, and JamBase all failed or returned empty.`);
            recordMiss('phantomPower', 'Phantom Power', 'all three sources returned 0 events');
            const healthUrl = process.env.HEALTHCHECK_URL;
            if (healthUrl) {
                try {
                    const ctrl = new AbortController();
                    const timer = setTimeout(() => ctrl.abort(), 5000);
                    await fetch(`${healthUrl}/fail`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'text/plain' },
                        body: 'Phantom Power scrape produced 0 events — Eventbrite organizer, phantompower.net, and JamBase all unreachable or empty.',
                        signal: ctrl.signal
                    }).catch(() => {});
                    clearTimeout(timer);
                    console.log("   🚨 Fired /fail ping to healthchecks.io");
                } catch (_) { /* never break the scrape on monitoring failure */ }
            }
        }
    } catch (e) { console.error("❌ Phantom Power error:", e.message); recordMiss('phantomPower', 'Phantom Power', e); }

    feedGuard('phantomPower', 'Phantom Power');
    feedMark('borough');
    // ===== 6. MILLERSVILLE BOROUGH (Google Calendar iCal — with recurring event expansion) =====
    try {
        console.log("📡 Fetching Borough Calendar...");
        const boroughData = await ical.async.fromURL(
            'https://calendar.google.com/calendar/ical/millersvilleborough%40gmail.com/public/basic.ics',
            { headers: baseHeaders }
        );
        let boroughCount = 0;
        let boroughRecurring = 0;
        let boroughCollectionSkipped = 0;
        let boroughSpamSkipped = 0;
        let boroughRecTimed = 0, boroughRecAllDay = 0, boroughRecUtcSeries = 0;   // 2026-12-01 canary (log line below)

        // Recurring municipal collection days (trash/recycling, woody yard waste,
        // appliance/tire) are intentionally NOT surfaced on the app — Adam's
        // call. We drop them here at the source so they never enter events.json
        // (this also keeps them out of the iCal feed, the dashboard counts, and
        // the JSON-LD). Matched narrowly by title so borough MEETINGS, office
        // closings, elections, and park reservations are unaffected. This is
        // anchored on the exact recurring titles from the borough calendar:
        //   "Regular Trash & Recycling Collection"
        //   "Woody Yard Waste Collection"
        //   "Appliance/Tire Collection"
        const BOROUGH_COLLECTION_RE = /\b(trash\s*&?\s*recycling|woody\s*yard\s*waste|appliance\s*\/?\s*tire)\b.*\bcollection\b|\bcollection\b.*\b(trash|recycling|yard waste|appliance|tire)\b/i;

        // Vendor/transaction spam guard. The borough's calendar has an
        // email→event bridge that has twice turned vendor emails into public
        // "events" (an antivirus-renewal notice; a "...Service Bundle Renewed |
        // Payment USD470.77 Processed" receipt). These never describe a real
        // public happening, so we drop them at the source. Three independent
        // signals, ANY of which skips the VEVENT:
        //   1) a money amount WITH cents — "$470.77", "USD470.77", "US$1,200.00".
        //      The required ".dd" is deliberate: a bare "$50" fee is NOT matched,
        //      only formatted transaction totals.
        //   2) payment-status phrasing — "Payment ... Processed/Received/
        //      Confirmed/Declined/..." within a short span.
        //   3) vendor-commerce nouns a community calendar never lists — antivirus,
        //      service bundle, license key, software/subscription renewal,
        //      auto-renew, order/invoice/receipt number.
        // Tuned to spare legitimate municipal items: it matches "software
        // renewal"/"subscription renewal"/"auto-renew" but never bare "renewal",
        // so a "Dog License Renewal" or permit-renewal event survives. Extend the
        // noun list here if a new spam pattern appears. Source-level skip, so it's
        // NOT a Hard-Rule-7 triplicated change (junk never reaches events.json).
        const BOROUGH_SPAM_RE = /(?:USD|EUR|GBP|US\$|\$)\s?\d[\d,]*\.\d{2}\b|\bpayment\b[\s\S]{0,30}\b(?:processed|received|confirmed|successful|completed|declined)\b|\b(?:antivirus|service\s+bundle|license\s+key|software\s+(?:renewal|license)|subscription\s+(?:renewal|renewed)|auto-?renew(?:al|ed)?|(?:order|invoice|receipt)\s+(?:number|#))\b/i;

        for (const ev of Object.values(boroughData)) {
            if (ev.type !== 'VEVENT') continue;

            const title = ev.summary || 'Borough Event';
            const loc = ev.location || 'Millersville Borough';

            // Skip the recurring collection days (see note above). One check
            // here covers BOTH the RRULE-expansion and single-event paths below.
            if (BOROUGH_COLLECTION_RE.test(title)) { boroughCollectionSkipped++; recordSkip('borough-collection', {}, { countOnly: true }); continue; }

            // Drop vendor/transaction spam the borough's email→calendar bridge
            // republishes as public events (see BOROUGH_SPAM_RE). One check here
            // covers BOTH the RRULE and single-event paths, like the collection
            // skip above. Logged WITH the title so any false positive is visible
            // in the Action log.
            if (BOROUGH_SPAM_RE.test(title)) {
                boroughSpamSkipped++;
                console.log(`  🚫 Borough spam filtered: "${title}"`);
                recordSkip('borough-spam', { source: 'Borough', title, date: ev.start, location: loc });
                continue;
            }

            // Handle recurring events (RRULE)
            if (ev.rrule) {
                try {
                    const occurrences = ev.rrule.between(pastDate, futureDate);
                    for (const occ of occurrences) {
                        // The occurrence's UTC calendar date — the key the feed's own exceptions (EXDATE,
                        // edited instances) are filed under. Unchanged.
                        const occYear = occ.getUTCFullYear();
                        const occMonth = occ.getUTCMonth();
                        const occDay = occ.getUTCDate();

                        // TIMED series (2026-12-01): the occurrence node-ical hands back IS the meeting's
                        // true instant — the feed writes DTSTART;TZID=America/New_York and the repeat
                        // rule is expanded in that zone, so 6 PM stays 6 PM on both sides of the clock
                        // change. The old code threw that time away and stamped the SERIES' first UTC
                        // hour on every date, which is an hour late all summer for a series entered in
                        // winter (Borough Council read 7:00 PM Mar–Oct; the Borough meets at 6:00).
                        // ALL-DAY series: noon UTC on the occurrence's date, as before — but decided by
                        // the entry's date type (icalIsAllDay), not by "starts at midnight UTC".
                        const isAllDay = icalIsAllDay(ev);
                        const eventDate = isAllDay
                            ? new Date(Date.UTC(occYear, occMonth, occDay, 12, 0, 0))
                            : icalOccInstant(ev, occ);
                        if (isAllDay) boroughRecAllDay++; else { boroughRecTimed++; if (occ === occurrences[0] && ev.start && ev.start.tz === 'Etc/UTC') boroughRecUtcSeries++; }

                        // Check for exceptions/modifications (EXDATE)
                        const occKey = `${occYear}-${String(occMonth+1).padStart(2,'0')}-${String(occDay).padStart(2,'0')}`;
                        if (ev.exdate) {
                            const exdates = Object.values(ev.exdate).map(d => {
                                const ed = new Date(d);
                                return `${ed.getUTCFullYear()}-${String(ed.getUTCMonth()+1).padStart(2,'0')}-${String(ed.getUTCDate()).padStart(2,'0')}`;
                            });
                            if (exdates.includes(occKey)) continue;
                        }

                        // Check if this occurrence has been modified (RECURRENCE-ID)
                        if (ev.recurrences && ev.recurrences[occKey]) {
                            const mod = ev.recurrences[occKey];
                            const modTitle = mod.summary || title;
                            const boroughStream = /council/i.test(modTitle) ? 'https://www.youtube.com/@MillersvilleBorough/streams' : '';
                            events.push({
                                title: modTitle,
                                // 2026-12-01: an edited instance is judged by ITS OWN date type (an edited
                                // all-day instance used to come out timed at midnight UTC, unflagged).
                                date: (icalIsAllDay(mod) ? icalNoonUTC(mod.start) : new Date(mod.start)).toISOString(),
                                endTime: resolveEndTime({ origStart: mod.start, origEnd: mod.end, instanceStart: icalIsAllDay(mod) ? icalNoonUTC(mod.start) : mod.start, isAllDay: icalIsAllDay(mod) }),
                                ...(icalIsAllDay(mod) ? { allDay: true } : {}),
                                location: mod.location || loc,
                                tags: ['Borough'],
                                price: 'Free', ticketLink: '',
                                sourceLink: 'https://millersvilleborough.org/resident-info/calendar/',
                                gameResult: '', gameScore: '', streamLink: boroughStream, isLive: false
                            });
                        } else {
                            const boroughStream = /council/i.test(title) ? 'https://www.youtube.com/@MillersvilleBorough/streams' : '';
                            events.push({
                                title,
                                date: eventDate.toISOString(),
                                endTime: resolveEndTime({ origStart: ev.start, origEnd: ev.end, instanceStart: eventDate, isAllDay }),
                                location: loc,
                                tags: ['Borough'],
                                price: 'Free', ticketLink: '',
                                sourceLink: 'https://millersvilleborough.org/resident-info/calendar/',
                                gameResult: '', gameScore: '', streamLink: boroughStream, isLive: false,
                                ...(isAllDay ? { allDay: true } : {})
                            });
                        }
                        boroughCount++;
                        boroughRecurring++;
                    }
                } catch (rrErr) {
                    console.log(`  ⚠️ RRULE expansion failed for "${title}": ${rrErr.message}`);
                }
            } else {
                // Single (non-recurring) event
                let eventDate = new Date(ev.start);
                if (isNaN(eventDate.getTime()) || eventDate < pastDate || eventDate >= futureDate) continue;

                // All-day events: midnight UTC → noon UTC so the date stays correct in Eastern.
                // 2026-12-01: decided by the entry's date type (icalIsAllDay) — a single meeting at
                // 7 PM EST / 8 PM EDT is midnight UTC too and used to land here.
                const singleIsAllDay = icalIsAllDay(ev);
                if (singleIsAllDay) {
                    eventDate = new Date(Date.UTC(eventDate.getUTCFullYear(), eventDate.getUTCMonth(), eventDate.getUTCDate(), 12, 0, 0));
                }

                events.push({
                    title,
                    date: eventDate.toISOString(),
                    endTime: resolveEndTime({ origStart: ev.start, origEnd: ev.end, instanceStart: eventDate, isAllDay: singleIsAllDay }),
                    location: loc,
                    tags: ['Borough'],
                    price: 'Free', ticketLink: '',
                    sourceLink: ev.url || 'https://millersvilleborough.org/resident-info/calendar/',
                    gameResult: '', gameScore: '',
                    streamLink: /council/i.test(title) ? 'https://www.youtube.com/@MillersvilleBorough/streams' : '',
                    isLive: false,
                    ...(singleIsAllDay ? { allDay: true } : {})
                });
                boroughCount++;
            }
        }
        console.log(`✅ Borough Calendar: ${boroughCount} events (${boroughRecurring} from recurring)`);
        console.log(`  🕒 Borough recurring: ${boroughRecTimed} timed row(s) at each meeting's own Eastern time, ${boroughRecAllDay} all-day${boroughRecUtcSeries ? ` — ⚠️ ${boroughRecUtcSeries} timed series written in UTC (repeats at a fixed UTC hour; check it across the clock change)` : ''}`);
        if (boroughCollectionSkipped) console.log(`  ⏭️ skipped ${boroughCollectionSkipped} recurring collection day(s) (trash/yard-waste/appliance — intentionally hidden)`);
        if (boroughSpamSkipped) console.log(`  🚫 filtered ${boroughSpamSkipped} vendor/transaction spam event(s) from Borough calendar`);

        // Apply hand-maintained borough-overrides.json. Format:
        //   {"overrides": [{
        //       "date": "2026-06-22T18:00:00-04:00",
        //       "matchTitle": "Reserve Public Meeting Room",
        //       "newTitle": "Conestoga River Community Lecture",
        //       "description": "...",
        //       "sourceLink": "https://millersvilleborough.org/conestoga-river-community-lecture/"
        //   }]}
        //
        // Maintained weekly via Claude Cowork — scan borough's blog/news for
        // upcoming events whose iCal entry uses a generic placeholder title
        // like "Reserve Public Meeting Room", add an override entry to fix
        // the in-app display. Lightweight curation beats the alternative of
        // building a fuzzy-matching enrichment pipeline that we'd only use
        // a handful of times per year.
        //
        // Matching: same calendar-day in ET, time within ±60 minutes, title
        // contains matchTitle (case-insensitive). Two conditions guard
        // against the override accidentally hitting an unrelated event with
        // the same generic title on a different day or time.
        //
        // Stale entries (date >30 days past) are skipped — no need to prune
        // manually, but the file can be cleaned up during the same weekly
        // session if it grows unwieldy.
        try {
            const overridesPath = path.join(__dirname, '../borough-overrides.json');
            let overridesData = null;
            try {
                overridesData = JSON.parse(fs.readFileSync(overridesPath, 'utf8'));
            } catch (_) { /* no overrides file — that's the default state */ }

            if (overridesData && Array.isArray(overridesData.overrides)) {
                const now = new Date();
                const cutoff = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
                let applied = 0, stale = 0, unmatched = 0, created = 0;

                for (const ov of overridesData.overrides) {
                    // Enrichment overrides need date + matchTitle + newTitle.
                    // Create-mode overrides (create:true) don't match anything,
                    // so they only need date + newTitle.
                    if (!ov.date || !ov.newTitle) continue;
                    if (!ov.create && !ov.matchTitle) continue;
                    const ovDate = new Date(ov.date);
                    if (isNaN(ovDate.getTime())) continue;
                    if (ovDate < cutoff) { stale++; continue; }

                    // Find the Borough event(s) in the day's window. We
                    // iterate `events` (the final flat list) rather than a
                    // borough-specific subset because by the time this code
                    // runs the borough events have already been pushed.
                    const matchLower = (ov.matchTitle || '').toLowerCase();
                    let matchedThisOverride = false;
                    // Only attempt enrichment-matching when there's a matchTitle.
                    // Create-mode entries skip straight to the creation branch.
                    if (matchLower) for (const e of events) {
                        if (!e.tags || !e.tags.includes('Borough')) continue;
                        if (!(e.title || '').toLowerCase().includes(matchLower)) continue;
                        const eDate = new Date(e.date);
                        if (isNaN(eDate.getTime())) continue;
                        const minDiff = Math.abs(eDate.getTime() - ovDate.getTime()) / 60000;
                        if (minDiff > 60) continue;  // outside ±60min window

                        // Match found — apply override fields. Preserve
                        // everything else (date, location, tags, etc.) since
                        // those come from the authoritative iCal feed.
                        e.title = ov.newTitle;
                        if (ov.description) e.description = ov.description;
                        if (ov.sourceLink) e.sourceLink = ov.sourceLink;
                        if (ov.image) e.image = ov.image;
                        matchedThisOverride = true;
                        applied++;
                        break;  // one override → one event, even if multiple match
                    }

                    if (!matchedThisOverride) {
                        // Creation mode: an override flagged `create: true` that
                        // matched nothing is treated as a standalone event that
                        // lives ONLY in a borough blog post (never on the iCal) —
                        // e.g. National Night Out. Push it as a real Borough event
                        // from the override's own fields. Requires date + newTitle
                        // (already validated above). Without the explicit flag, an
                        // unmatched override stays a harmless no-op, so a renamed
                        // enrichment entry can never accidentally spawn a phantom.
                        if (ov.create === true) {
                            // Registration deadline gate (2026-09-03, mirrors the PM
                            // consumer): a create-mode signup whose deadline has passed
                            // is hidden rather than dead-ending users at a closed form.
                            if (ov.registrationDeadline) {
                                const rdl = new Date(ov.registrationDeadline);
                                if (!isNaN(rdl.getTime()) && rdl < new Date()) {
                                    console.log(`  ⏰ Borough create skipped — registration closed: "${ov.newTitle}"`);
                                    recordSkip('override-registration-closed', { source: 'Borough', title: ov.newTitle, date: ov.date, note: `deadline ${ov.registrationDeadline}` });
                                    continue;
                                }
                            }
                            const createdDate = new Date(ov.date);
                            events.push({
                                // Internal marker (stripped before write): flags
                                // this as a create-override so the override-
                                // collision dedupe pass lets it absorb a matching
                                // event the borough may LATER add to its iCal.
                                _overrideCreated: true,
                                title: ov.newTitle,
                                date: createdDate.toISOString(),
                                endTime: ov.endTime ? new Date(ov.endTime).toISOString() : '',
                                location: ov.location || 'Millersville Borough',
                                tags: ['Borough'],
                                price: 'Free', ticketLink: '',
                                sourceLink: ov.sourceLink || 'https://millersvilleborough.org/news/',
                                gameResult: '', gameScore: '', streamLink: '', isLive: false,
                                ...(ov.description ? { description: ov.description } : {}),
                                ...(ov.image ? { image: ov.image } : {}),
                                // Curated fields from the candidates sheet (2026-09-03):
                                // kidFriendly was emitted by sync-candidates but dropped
                                // here (Family X on Borough rows did nothing); audience +
                                // registration fields are new with the Type/Audience columns.
                                ...(ov.kidFriendly ? { kidFriendly: true } : {}),
                                ...(ov.audience ? { audience: ov.audience } : {}),
                                ...(ov.registrationRequired ? { registrationRequired: true } : {}),
                                ...(ov.registrationDeadline ? { registrationDeadline: ov.registrationDeadline } : {}),
                                ...(ov.registrationOpens ? { registrationOpens: ov.registrationOpens } : {}),
                                ...eventPerkFields(ov)   // Benefits column (2026-10-13)
                            });
                            created++;
                            console.log(`  ➕ Borough override CREATED standalone event: "${ov.newTitle}" (${ov.date})`);
                        } else {
                            unmatched++;
                        }
                    }
                }

                if (applied > 0 || unmatched > 0 || created > 0) {
                    console.log(`  ✅ Borough overrides: ${applied} applied, ${created} created, ${unmatched} unmatched, ${stale} stale`);
                }
                if (unmatched > 0) {
                    // Detail unmatched entries so the next Cowork session
                    // can see which overrides got out of sync with the iCal.
                    // Common causes: borough renamed the calendar entry,
                    // moved the event to a different date, or the override
                    // typo-ed the date.
                    for (const ov of overridesData.overrides) {
                        if (!ov.date || !ov.matchTitle || !ov.newTitle) continue;
                        const ovDate = new Date(ov.date);
                        if (isNaN(ovDate.getTime()) || ovDate < cutoff) continue;
                        const matchLower = ov.matchTitle.toLowerCase();
                        const found = events.some(e =>
                            (e.tags || []).includes('Borough') &&
                            (e.title || '').toLowerCase().includes(matchLower) &&
                            !isNaN(new Date(e.date).getTime()) &&
                            Math.abs(new Date(e.date).getTime() - ovDate.getTime()) / 60000 <= 60
                        );
                        if (!found) {
                            console.log(`     ⚠️  unmatched override: "${ov.newTitle}" expected on ${ov.date}`);
                        }
                    }
                }
            }
        } catch (e) { console.log(`  ⚠️ Borough overrides error: ${e.message}`); }

        // Post-override noise sweep: drop the borough's bare room-reservation
        // placeholders. "Reserve Public Meeting Room" VEVENTs are bookings of
        // the municipal meeting room, not announcements of public events —
        // they carry no description from the feed and (per months of Borough-
        // blog runs) almost never correspond to a blog post. When one DOES,
        // the enrichment override above has already renamed it (and given it
        // a description) before this sweep runs, so it survives on BOTH
        // conditions — the ordering (overrides first, sweep second) is
        // load-bearing; do not move this above the overrides block. The
        // title match tolerates the restored Gmail-calendar's comma variant
        // ("Reserve, Public Meeting Room"). Source-level like the collection/
        // spam skips above — NOT a Hard-Rule-7 triplicated change; this
        // REPLACES the retired render-time BOROUGH_NOISE_TITLES filter that
        // lived in app.js / lib/eventMatch.js / events.ics.php. Logged with a
        // count canary so a sheet/feed incident surfaces in the Action log.
        const BOROUGH_NOISE_TITLE_RE = /^\s*reserve[\s,]+public\s+meeting\s+room\b/i;
        let boroughNoiseSkipped = 0;
        for (let i = events.length - 1; i >= 0; i--) {
            const e = events[i];
            if (!e.tags || !e.tags.includes('Borough')) continue;
            if (!BOROUGH_NOISE_TITLE_RE.test(e.title || '')) continue;
            if (e.description) continue;  // enriched → real event, keep
            recordSkip('borough-reservation', { source: 'Borough', title: e.title, date: e.date, location: e.location, link: e.sourceLink, note: 'enrich via borough-overrides.json if this is a real event' });
            events.splice(i, 1);
            boroughNoiseSkipped++;
        }
        if (boroughNoiseSkipped) console.log(`  ⏭️ dropped ${boroughNoiseSkipped} unenriched "Reserve Public Meeting Room" reservation(s) (room bookings, not public events)`);
        // ---- Borough agendas (2026-12-23; Adam: "add the borough agenda to its meeting when they
        // post it on their news ... linking to the PDF would be best") --------------------------
        // The news feed is read here as well (the News block reads it later in the run, after
        // events.json is written). What is found is kept in borough-agendas.json, so a link
        // outlives the feed's ten items and a run that cannot read the feed changes nothing.
        // Its own try/catch: a failure here must never count as a Borough calendar miss.
        try {
            const agFile = path.join(__dirname, '../borough-agendas.json');
            let agStore = {};
            try { const j = JSON.parse(fs.readFileSync(agFile, 'utf8')); if (j && j.agendas && typeof j.agendas === 'object' && !Array.isArray(j.agendas)) agStore = j.agendas; } catch (_) {}
            const agWas = JSON.stringify(agStore);
            let agFeed = 'feed read';
            try {
                const res = await fetch('https://millersvilleborough.org/category/news-alerts/feed/', { headers: baseHeaders, signal: AbortSignal.timeout(20000) });
                if (!res.ok) throw new Error('HTTP ' + res.status);
                const xml = await res.text();
                if (!/<item[\s>]/i.test(xml)) throw new Error('no items in the feed');
                boroughAgendaParse(xml).forEach(a => {
                    const old = agStore[a.key];
                    if (!old || old.link !== a.link || old.post !== a.post) agStore[a.key] = { body: a.body, date: a.date, link: a.link, pdf: a.pdf, post: a.post, seen: new Date().toISOString() };
                });
            } catch (e) { agFeed = 'feed NOT read: ' + String(e && e.message || e).slice(0, 80); }
            const agCut = new Date(Date.now() - 45 * 86400000).toISOString().slice(0, 10);
            Object.keys(agStore).forEach(k => { if (!agStore[k] || !agStore[k].date || agStore[k].date < agCut) delete agStore[k]; });
            if (JSON.stringify(agStore) !== agWas) {
                fs.writeFileSync(agFile, JSON.stringify({ _comment: 'SCRAPER-GENERATED (scripts/scrape.js, Borough block). Agenda posts found on the Borough news feed, keyed "<body>|<meeting date>". Do not hand-edit.', updatedAt: new Date().toISOString(), agendas: agStore }, null, 1) + '\n');
            }
            const agRes = boroughAgendaAttach(events, agStore);
            const agDay = d => new Date(d + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
            const agN = Object.keys(agStore).length;
            if (agN || agFeed !== 'feed read') console.log(`  ${agFeed === 'feed read' ? '📄' : '⚠️'} Borough agendas: ${agN} on file (${agFeed}), ${agRes.attached.length} attached to a meeting${agRes.attached.length ? ' — ' + agRes.attached.map(a => `${a.body} ${agDay(a.date)}${a.pdf ? '' : ' (post, no agenda PDF found)'}`).join(' · ') : ''}`);
            if (agRes.orphans.length) console.log(`     ℹ️ agenda posted, no meeting of that name that day: ${agRes.orphans.map(a => `${a.body} ${agDay(a.date)}`).join(' · ')}`);
        } catch (e) { console.log(`  ⚠️ Borough agendas error: ${e.message}`); }
    } catch (e) { console.error("❌ Borough Calendar error:", e.message); recordMiss('borough', 'Borough', e); }


    feedGuard('borough', 'Borough');
    // ===== 6d. MANOR TOWNSHIP (The Events Calendar iCal — municipal meetings) =====
    // Manor Township is the other municipality covering part of the area; its public
    // calendar is government meetings (Supervisors, Planning Commission, Zoning Hearing
    // Board, Traffic Commission) — townie-side civic content. Same Events Calendar
    // platform as Penn Manor, so we reuse the paginated iCal pattern, simplified:
    // upcoming only, single 'Manor' tag (the frontend gates it to townies and renders
    // the "Manor Twp." source pill). NOTE: if recurring meetings only show their next
    // instance, the feed is exporting an RRULE instead of expanded VEVENTs — add
    // recurrence expansion here (mirrors the Borough expansion block above).
    // (2026-10-20) CURATED LANE: manor-overrides.json (sheet Source = Manor via
    // sync-candidates.js) is consumed right after this harvest — see the block
    // following the catch. Community events on this feed arrive bare (empty iCal
    // DESCRIPTION, so no family badge, no benefits, bare title — the Moonlight
    // Ride was the first); the override ENRICHES the same-ET-day title-matched
    // row in place (feed keeps date/url authority) or CREATES the event when the
    // feed lacks it. Tags stay ['Manor'] in both modes: the Manor Twp. pill,
    // the townie-side gate and manor-all in eventMatch.js / events.ics.php all
    // keep working with zero matcher edits (Hard Rule 7 by tag parity).
    // Fetch plan (2026-12-15): rest / wait / fetch - see manorFetchPlan.
    const manorPrev = pmPrevLoad();
    const manorPrevRows = manorPrev.prevEvents.filter(e => (e.tags || []).includes('Manor'));
    const manorPlan = manorFetchPlan(manorPrev.lastGood.manor, manorPrev.lastTry.manor, manorPrevRows.length, Date.now());
    const manorAgo = ms => { const m = Math.round(ms / 60000); return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`; };
    if (manorPlan.mode === 'rest') {
        // Not a failure: the rows of the last good fetch stand until the next 6-hour fetch.
        // `interests` is dropped so the interests pass re-classifies them (as pmCarryApply does).
        for (const row of manorPrevRows) { delete row.interests; events.push(row); }
        pmCarry.manorRested = manorPrevRows.length;
        console.log(`⏸ Manor Township: not fetched this run - ${manorPrevRows.length} row(s) reused from the fetch ${manorAgo(manorPlan.ageMs)} ago (read every 6 h)`);
    } else if (manorPlan.mode === 'wait') {
        // The last try failed under 2 h ago: do not knock again yet. Still a carried source (red).
        console.log(`⏳ Manor Township: last fetch failed ${manorAgo(manorPlan.ageMs)} ago - next try after 2 h`);
        pmCarryApply('manor', 'Manor Township', MANOR_CARRY_MAX_MS);
    } else
    try {
        pmCarry.manorTried = true;
        console.log("📡 Fetching Manor Township iCal...");
        let allManorEvents = {};
        let manorFirstErr = '';   // Manor carry-forward (2026-10-07): a page failure is remembered, not swallowed
        const manorUrl = 'https://manortownship.net/calendar/list/?ical=1&tribe_event_display=list&tribe_paged=';
        const manorMaxPages = 10;
        for (let page = 1; page <= manorMaxPages; page++) {
            try {
                let pageData;
                try {
                    pageData = await ical.async.fromURL(manorUrl + page, { headers: baseHeaders });
                } catch (directErr) {
                    // Relay fallback (2026-12-15): the township's host refuses GitHub's build servers
                    // on and off. score-relay.php (DreamHost) fetches the same page under a fixed key.
                    // A STALE relay copy is refused - it would stamp old data as a fresh fetch.
                    if (page > 3) throw directErr;
                    const rr = await fetch('https://millersville.app/score-relay.php?k=manor-ical-' + page, { headers: baseHeaders, signal: AbortSignal.timeout(60000) })   // 60 s: the export takes ~20 s a page and the relay allows itself 45
                        .catch(e => ({ ok: false, status: 0, headers: { get: () => null }, relayErr: e.name === 'TimeoutError' || e.name === 'AbortError' ? 'timeout after 60s' : e.message }));
                    const relaySrc = rr.headers.get('x-relay-source') || '';
                    const relayTxt = rr.ok ? await rr.text() : '';
                    if (!rr.ok || relaySrc === 'stale' || !/BEGIN:VCALENDAR/.test(relayTxt)) {
                        const up = rr.headers.get('x-relay-upstream');
                        const why = rr.relayErr ? rr.relayErr
                            : !rr.ok ? 'HTTP ' + rr.status + (up ? ' (manortownship.net answered ' + up + ')' : rr.status === 400 || rr.status === 404 ? ' (score-relay.php on the site has no Manor key yet)' : '')
                            : relaySrc === 'stale' ? 'had only a stale copy' : 'returned no calendar';
                        throw new Error(`${directErr.message}; relay ${why}`);
                    }
                    pageData = ical.sync.parseICS(relayTxt);
                    pmCarry.manorViaRelay++;
                    console.log(`  ↪ Manor page ${page}: direct fetch failed (${directErr.message}) - read through the DreamHost relay (${relaySrc || 'ok'})`);
                }
                const pageEvents = Object.values(pageData).filter(e => e.type === 'VEVENT');
                console.log(`  → Manor page ${page}: ${pageEvents.length} VEVENTs`);
                if (pageEvents.length === 0) break;
                let newCount = 0;
                for (const [key, val] of Object.entries(pageData)) {
                    if (val.type === 'VEVENT') {
                        const uid = val.uid || key;
                        if (!allManorEvents[uid]) newCount++;
                        allManorEvents[uid] = val;
                    }
                }
                if (pageEvents.length < 30 || newCount === 0) break;  // partial/last page or all dupes
            } catch (err) {
                console.log(`  → Manor page ${page} failed: ${err.message}`); recordMiss('manor', 'Manor Township', 'page ' + page + ': ' + err.message, { partial: true });
                if (!manorFirstErr) manorFirstErr = `page ${page}: ${err.message}`;
                break;
            }
        }
        // Zero-harvest guard (2026-10-07): the 17:45Z 403 on page 1 fell through
        // here as "✅ Manor Township: 0 events" and 41 rows vanished with Source
        // health still 9/9. An empty harvest is a FAILURE -- throw so the catch
        // below carries the previous run's Manor rows forward (24h cap), exactly
        // like the Penn Manor general loader's zero-record throw.
        // Partial harvest (2026-12-15, -2): page 1 in, a later page failed. That used to pass as a
        // short list (30 of 36 rows) for an hour; on the 6-hour plan it would stand for six. When a
        // full set can still be carried, refuse the short one - the catch carries and the plan retries
        // in 2 h. With nothing to carry, the partial rows are better than none and go through.
        if (manorFirstErr && Object.keys(allManorEvents).length > 0
            && pmCarryForward(manorPrev.prevEvents, manorPrev.lastGood.manor, 'manor', Date.now(), MANOR_CARRY_MAX_MS).rows.length > 0) {
            throw new Error(manorFirstErr + ' - partial harvest refused, last full set kept');
        }
        if (Object.keys(allManorEvents).length === 0) throw new Error(manorFirstErr || 'Manor Township returned no events');

        let manorCount = 0;
        for (const ev of Object.values(allManorEvents)) {
            const eventDate = new Date(ev.start);
            if (isNaN(eventDate.getTime()) || eventDate < pastDate || eventDate >= futureDate) continue;
            const title = (ev.summary || 'Manor Township Event').trim();
            events.push({
                title,
                date: eventDate.toISOString(),
                endTime: resolveEndTime({ origStart: ev.start, origEnd: ev.end, instanceStart: eventDate }),
                location: ev.location || 'Manor Township Municipal Building',
                description: ev.description || '',
                tags: ['Manor'], price: "Free", ticketLink: "",
                sourceLink: ev.url || "https://manortownship.net/calendar/"
            });
            manorCount++;
        }
        console.log(`✅ Manor Township: ${manorCount} events${pmCarry.manorViaRelay ? ` (${pmCarry.manorViaRelay} page(s) through the DreamHost relay)` : ''}`);
        pmCarry.ok.manor = true;
    } catch (e) { console.error("❌ Manor Township error:", e.message); recordMiss('manor', 'Manor Township', e); pmCarryApply('manor', 'Manor Township', MANOR_CARRY_MAX_MS); }

    // ----- 6d-1. MANOR TOWNSHIP curated overrides (2026-10-20) -----
    // Runs AFTER the try/catch so it sees harvested rows AND carry-forward rows.
    // Match = same ET day + title equal after normalization, or one title is a
    // whole-word prefix of the other ("Moonlight Ride" ~ "Manor Township
    // Moonlight Ride" is NOT a prefix match on purpose — the sheet Title should
    // start with the feed's words, or equal them; the curated title then wins).
    // Enrich: curated title/description/location/endTime/sourceLink/kidFriendly/
    // audience/registration/benefits overlay the feed row; date stays the feed's.
    // Create: when nothing matches, push a standalone Manor event carrying
    // _overrideCreated so the override-collision pass absorbs an iCal copy the
    // township adds LATER (same day + exact/prefix title) — Borough precedent.
    try {
        const manorOvPath = path.join(__dirname, '../manor-overrides.json');
        let manorOv = null;
        try { manorOv = JSON.parse(fs.readFileSync(manorOvPath, 'utf8')); } catch (_) { /* no file yet — fine */ }
        if (manorOv && Array.isArray(manorOv.events)) {
            const norm = s => String(s || '').toLowerCase().replace(/&/g, ' and ').replace(/[^\w\s]/g, ' ').replace(/\s+/g, ' ').trim();
            const titlesMatch = (a, b) => {
                const x = norm(a), y = norm(b);
                if (!x || !y) return false;
                if (x === y) return true;
                return x.startsWith(y + ' ') || y.startsWith(x + ' ');
            };
            const dayOf = iso => { const ms = parseEventInstant(iso); return !isNaN(ms) ? deriveDayET(ms) : String(iso || '').slice(0, 10); };
            const now = new Date();
            const cutoff = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
            let enriched = 0, created = 0, stale = 0, skipped = 0;
            for (const ov of manorOv.events) {
                if (!ov || !ov.title || !ov.date) { skipped++; continue; }
                if (ov.status !== 'approved') { skipped++; continue; }
                const ovDate = new Date(ov.date);
                if (isNaN(ovDate.getTime())) { skipped++; continue; }
                if (ovDate < cutoff) { stale++; continue; }
                if (ov.registrationDeadline) {
                    const rdl = new Date(ov.registrationDeadline);
                    if (!isNaN(rdl.getTime()) && rdl < now) { console.log(`  ⏰ Manor override skipped — registration closed: "${ov.title}"`); recordSkip('override-registration-closed', { source: 'Manor', title: ov.title, date: ov.date, note: `deadline ${ov.registrationDeadline}` }); skipped++; continue; }
                }
                const ovDay = dayOf(ov.date);
                const hit = events.find(e => e && Array.isArray(e.tags) && e.tags.includes('Manor') && !e._overrideCreated
                    && dayOf(e.date) === ovDay && titlesMatch(e.title, ov.title));
                const curated = {
                    title: ov.title,
                    ...(ov.description ? { description: ov.description } : {}),
                    ...(ov.location ? { location: ov.location } : {}),
                    ...(ov.endTime ? { endTime: new Date(ov.endTime).toISOString() } : {}),
                    ...(ov.sourceLink ? { sourceLink: ov.sourceLink } : {}),
                    ...(ov.kidFriendly === true ? { kidFriendly: true } : {}),
                    ...(ov.audience ? { audience: ov.audience } : {}),
                    ...(ov.registrationRequired ? { registrationRequired: true } : {}),
                    ...(ov.registrationDeadline ? { registrationDeadline: new Date(ov.registrationDeadline).toISOString() } : {}),
                    ...(ov.registrationOpens ? { registrationOpens: new Date(ov.registrationOpens).toISOString() } : {}),
                    ...eventPerkFields(ov)
                };
                if (hit) {
                    Object.assign(hit, curated);
                    enriched++;
                    console.log(`  ✏️ Manor override ENRICHED: "${ov.title}" (${ovDay})`);
                } else {
                    events.push({
                        _overrideCreated: true,
                        date: ovDate.toISOString(),
                        endTime: '',
                        location: 'Manor Township',
                        tags: ['Manor'], price: 'Free', ticketLink: '',
                        sourceLink: 'https://manortownship.net/calendar/',
                        gameResult: '', gameScore: '', streamLink: '', isLive: false,
                        ...curated
                    });
                    created++;
                    console.log(`  ➕ Manor override CREATED: "${ov.title}" (${ov.date})`);
                }
            }
            if (enriched || created || stale || skipped) {
                console.log(`  ✅ Manor overrides: ${enriched} enriched, ${created} created, ${stale} stale, ${skipped} skipped`);
            }
        }
    } catch (e) { console.log(`  ⚠️ Manor overrides error: ${e.message}`); }


    feedMark('raneyCellars');
    // ===== 6e. RANEY CELLARS BREWING (The Events Calendar iCal) =====
    // Raney Cellars is a local brewery at 11 Manor Ave, Millersville. Their
    // WordPress site runs The Events Calendar plugin (same platform as Penn Manor
    // and Manor Township), exposing a clean iCal feed. Content is food trucks,
    // trivia nights, and live music — townie-side community/entertainment content.
    // Hidden from Marauders by default (feed pref 'raney-cellars-all').
    // iCal URL: https://www.raneycellarsbrewing.com/?ical=1
    // No RRULE expansion needed — feed exports individual VEVENTs only.
    // No price field set: events are community happenings, not free admissions.
    try {
        console.log("📡 Fetching Raney Cellars iCal...");
        let allRaneyEvents = {};
        const raneyUrl = 'https://www.raneycellarsbrewing.com/?ical=1&tribe_event_display=list&tribe_paged=';
        const raneyMaxPages = 5;
        for (let page = 1; page <= raneyMaxPages; page++) {
            try {
                const pageData = await ical.async.fromURL(raneyUrl + page, { headers: baseHeaders });
                const pageEvents = Object.values(pageData).filter(e => e.type === 'VEVENT');
                console.log(`  → Raney page ${page}: ${pageEvents.length} VEVENTs`);
                if (pageEvents.length === 0) break;
                let newCount = 0;
                for (const [key, val] of Object.entries(pageData)) {
                    if (val.type === 'VEVENT') {
                        const uid = val.uid || key;
                        if (!allRaneyEvents[uid]) newCount++;
                        allRaneyEvents[uid] = val;
                    }
                }
                if (pageEvents.length < 30 || newCount === 0) break;
            } catch (err) {
                console.log(`  → Raney page ${page} failed: ${err.message}`); recordMiss('raneyCellars', 'Raney Cellars', 'page ' + page + ': ' + err.message, { partial: true });
                break;
            }
        }

        let raneyCount = 0;
        let raneyAllDayCount = 0;
        for (const ev of Object.values(allRaneyEvents)) {
            let eventDate = new Date(ev.start);
            if (isNaN(eventDate.getTime()) || eventDate < pastDate || eventDate >= futureDate) continue;
            // ALL-DAY entries (2026-11-25 — "Thanksgiving Day CLOSED" showed at 7 PM the night
            // BEFORE): a VALUE=DATE start parses as midnight UTC, which is 7/8 PM the previous
            // evening in Eastern. Flag the row allDay and park it at noon UTC so the calendar
            // day holds in Eastern (the Borough parser's convention). Detection is the iCal
            // DATE TYPE ONLY — never "starts at midnight UTC": a real 7 PM winter show is
            // 00:00Z too and must stay timed. endTime needs no change: a 24h+ all-day span
            // already fails the 12h cap below, so the row is a plain single-day All Day.
            const raneyAllDay = ev.datetype === 'date' || !!(ev.start && ev.start.dateOnly);
            if (raneyAllDay) {
                eventDate = new Date(Date.UTC(eventDate.getUTCFullYear(), eventDate.getUTCMonth(), eventDate.getUTCDate(), 12, 0, 0));
                raneyAllDayCount++;
            }
            const title = (ev.summary || 'Raney Cellars Event').trim();
            events.push({
                title,
                date: eventDate.toISOString(),
                endTime: (() => {
                    const resolved = resolveEndTime({ origStart: ev.start, origEnd: ev.end, instanceStart: eventDate });
                    if (!resolved) return undefined;
                    // Guard against WordPress data-entry errors (e.g. end date accidentally
                    // set to next day). Cap timed Raney events at 12h; anything longer is
                    // treated as no explicit end and falls back to the render-time default.
                    const durMs = new Date(resolved).getTime() - eventDate.getTime();
                    return durMs <= 12 * 60 * 60 * 1000 ? resolved : undefined;
                })(),
                location: ev.location || 'Raney Cellars Brewing',
                description: ev.description || '',
                tags: ['Raney Cellars'], price: '', ticketLink: '',
                sourceLink: ev.url || 'https://www.raneycellarsbrewing.com/events/',
                ...(raneyAllDay ? { allDay: true } : {})
            });
            raneyCount++;
        }
        console.log(`✅ Raney Cellars: ${raneyCount} events${raneyAllDayCount ? ` (${raneyAllDayCount} all-day)` : ''}`);
    } catch (e) { console.error("❌ Raney Cellars error:", e.message); recordMiss('raneyCellars', 'Raney Cellars', e); }

    feedGuard('raneyCellars', 'Raney Cellars');
    feedMark('theBackyard');
    // ===== 6f. THE BACKYARD (Google Calendar iCal — with recurring event expansion) =====
    // On-campus pop-up spot (directory row: audience Marauders) hosting free
    // food for MU students — food trucks, themed food days, and (TBD) bigger
    // happenings. Source: their public Google Calendar ("Montour Backyard
    // Events"). Marauder-native: every event emits audience 'mu-only'
    // (townies: hidden by isHiddenForViewer; marauders/unset: always visible
    // via the mu-only bypass in isEventFromHiddenSource). Feed pref
    // 'backyard-all' — Hard-Rule-7 wired in app.js + lib/eventMatch.js +
    // events.ics.php. The feed carries no LOCATION/DESCRIPTION fields;
    // location defaults to the place NAME ('The Backyard') so
    // linkEventsToPlaces tier-2 attaches events to the card/pin (Today lens,
    // "Here today" box, pin popups) — the map pin is the discovery surface
    // for a spot most students can't find by name.
    // Every event is currently free food, so all carry benefits ['Free Food']
    // (perk badge + the Marauder free-food filter). If a non-food event
    // (e.g. a homecoming party) ever lands on the calendar, add a title-keyed
    // exclusion at the marked spot in backyardEmit.
    // The feed has no RRULEs today, but Google Calendar makes recurring
    // events one click — Borough-style expansion (EXDATE + RECURRENCE-ID
    // aware) ships from day one so a weekly series can't silently emit only
    // its first instance.
    try {
        console.log("📡 Fetching The Backyard calendar...");
        const backyardData = await ical.async.fromURL(
            'https://calendar.google.com/calendar/ical/c_f595c11690e0aa18d6e981a04ec3f904cd00b1c65f378aadbe457a9f14ac6622%40group.calendar.google.com/public/basic.ics',
            { headers: baseHeaders }
        );
        // sourceLink -> their Instagram (Adam's call, 2026-08-21): the modal's
        // "More Info" tap should promote the social page, not the raw Google
        // Calendar embed. MIRRORS the directory row's link cell (services.json
        // slug the-backyard) -- if the handle ever changes at the sheet, update
        // this constant in the same pass. (The iCal fetch URL above is the DATA
        // feed and stays on the calendar regardless.)
        const BACKYARD_LINK = 'https://www.instagram.com/funinthebackyard/';
        const backyardEmit = (o) => {
            events.push({
                title: o.title,
                date: o.date,
                ...(o.endTime ? { endTime: o.endTime } : {}),
                location: o.location || 'The Backyard',
                description: o.description || '',
                tags: ['The Backyard'],
                price: 'Free', ticketLink: '',
                sourceLink: BACKYARD_LINK,
                // All-events-are-free-food assumption (see header note). A
                // future non-food exclusion goes here, e.g.:
                //   ...(/homecoming/i.test(o.title) ? {} : { benefits: ['Free Food'] })
                benefits: ['Free Food'],
                audience: 'mu-only',
                ...(o.allDay ? { allDay: true } : {})
            });
        };
        let backyardCount = 0;
        let backyardRecurring = 0;
        for (const ev of Object.values(backyardData)) {
            if (ev.type !== 'VEVENT') continue;
            const title = (ev.summary || 'The Backyard Event').trim();

            if (ev.rrule) {
                try {
                    const occurrences = ev.rrule.between(pastDate, futureDate);
                    for (const occ of occurrences) {
                        // The occurrence's UTC calendar date = the key EXDATE / edited instances use.
                        const occYear = occ.getUTCFullYear();
                        const occMonth = occ.getUTCMonth();
                        const occDay = occ.getUTCDate();
                        // 2026-12-01 (same fix as the Borough block): a timed occurrence is used AS IS —
                        // icalOccInstant; all-day = date type, parked at noon UTC.
                        const isAllDay = icalIsAllDay(ev);
                        const eventDate = isAllDay
                            ? new Date(Date.UTC(occYear, occMonth, occDay, 12, 0, 0))
                            : icalOccInstant(ev, occ);

                        const occKey = `${occYear}-${String(occMonth+1).padStart(2,'0')}-${String(occDay).padStart(2,'0')}`;
                        if (ev.exdate) {
                            const exdates = Object.values(ev.exdate).map(d => {
                                const ed = new Date(d);
                                return `${ed.getUTCFullYear()}-${String(ed.getUTCMonth()+1).padStart(2,'0')}-${String(ed.getUTCDate()).padStart(2,'0')}`;
                            });
                            if (exdates.includes(occKey)) continue;
                        }
                        if (ev.recurrences && ev.recurrences[occKey]) {
                            const mod = ev.recurrences[occKey];
                            backyardEmit({
                                title: (mod.summary || title).trim(),
                                date: (icalIsAllDay(mod) ? icalNoonUTC(mod.start) : new Date(mod.start)).toISOString(),
                                endTime: resolveEndTime({ origStart: mod.start, origEnd: mod.end, instanceStart: icalIsAllDay(mod) ? icalNoonUTC(mod.start) : mod.start, isAllDay: icalIsAllDay(mod) }),
                                location: mod.location, description: mod.description, allDay: icalIsAllDay(mod)
                            });
                        } else {
                            backyardEmit({
                                title,
                                date: eventDate.toISOString(),
                                endTime: resolveEndTime({ origStart: ev.start, origEnd: ev.end, instanceStart: eventDate, isAllDay }),
                                location: ev.location, description: ev.description, allDay: isAllDay
                            });
                        }
                        backyardCount++;
                        backyardRecurring++;
                    }
                } catch (rrErr) {
                    console.log(`  ⚠️ Backyard RRULE expansion failed for "${title}": ${rrErr.message}`);
                }
            } else {
                let eventDate = new Date(ev.start);
                if (isNaN(eventDate.getTime()) || eventDate < pastDate || eventDate >= futureDate) continue;
                // All-day events: midnight UTC → noon UTC so the date stays correct in ET.
                // 2026-12-01: by date type (icalIsAllDay), not "starts at midnight UTC".
                const singleIsAllDay = icalIsAllDay(ev);
                if (singleIsAllDay) {
                    eventDate = new Date(Date.UTC(eventDate.getUTCFullYear(), eventDate.getUTCMonth(), eventDate.getUTCDate(), 12, 0, 0));
                }
                backyardEmit({
                    title,
                    date: eventDate.toISOString(),
                    endTime: resolveEndTime({ origStart: ev.start, origEnd: ev.end, instanceStart: eventDate, isAllDay: singleIsAllDay }),
                    location: ev.location, description: ev.description, allDay: singleIsAllDay
                });
                backyardCount++;
            }
        }
        console.log(`✅ The Backyard: ${backyardCount} events${backyardRecurring ? ` (${backyardRecurring} from recurring)` : ''}`);
    } catch (e) { console.error("❌ The Backyard error:", e.message); recordMiss('theBackyard', 'The Backyard', e); }



    feedGuard('theBackyard', 'The Backyard');
    // ===== 6b. PENN MANOR COMMUNITY EVENTS — hand-curated overrides =====
    //
    // Penn Manor's community page (https://www.pennmanor.net/community/) lists
    // datebound community events as prose announcements with no machine-readable
    // calendar feed. These are community-aggregated events (Girl Scouts, soccer
    // camps, Bible2School, etc.) — not Penn Manor School District proper — so
    // they tag as "Other" alongside the concerts/trivia bucket, not "PM" which
    // is reserved for school district content (school events, board, athletics).
    //
    // Cowork weekly reads that page, extracts candidate events, and opens a PR
    // adding them to penn-manor-overrides.json with status: "pending". User
    // reviews the PR on GitHub mobile, flips the status to "approved" (or
    // rejects by closing the PR) before merging.
    //
    // ONLY entries with status: "approved" become real events. Anything else —
    // "pending", missing, "rejected", typo'd — is silently skipped. This makes
    // the file safe to have unreviewed candidates sitting in it; merging a PR
    // with status:"pending" still adds nothing to the site.
    //
    // Stale entries (>30 days past) are auto-skipped, same as Borough.
    try {
        const pmPath = path.join(__dirname, '../penn-manor-overrides.json');
        let pmData = null;
        try {
            pmData = JSON.parse(fs.readFileSync(pmPath, 'utf8'));
        } catch (_) { /* file may not exist yet — that's fine */ }

        if (pmData && Array.isArray(pmData.events)) {
            const now = new Date();
            const cutoff = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
            let added = 0, pending = 0, stale = 0, skipped = 0;

            for (const ev of pmData.events) {
                if (!ev.date || !ev.title) { skipped++; continue; }
                const evDate = new Date(ev.date);
                if (isNaN(evDate.getTime())) { skipped++; continue; }
                if (evDate < cutoff) { stale++; continue; }

                // The approval gate.
                if (ev.status !== 'approved') {
                    if (ev.status === 'pending') pending++;
                    else skipped++;
                    continue;
                }

                // Registration deadline gate: if a deadline is set and has
                // passed, hide the event entirely. The whole reason this exists
                // is so users don't see camps/classes after registration closed
                // and click through to a dead end. Use end-of-deadline-day in
                // ET so "register by June 1" doesn't expire at midnight UTC
                // (which is 8pm ET the previous evening).
                if (ev.registrationDeadline) {
                    const deadline = new Date(ev.registrationDeadline);
                    if (!isNaN(deadline.getTime()) && deadline < now) {
                        skipped++;
                        console.log(`     ⏰ skipping "${ev.title}" — registration closed ${ev.registrationDeadline}`);
                        continue;
                    }
                }

                const pushed = {
                    title: ev.title,
                    date: evDate.toISOString(),
                    endTime: ev.endTime ? new Date(ev.endTime).toISOString() : '',
                    location: ev.location || 'Penn Manor',
                    tags: ['Other'],
                    price: ev.price || 'Free',
                    ticketLink: '',
                    sourceLink: ev.sourceLink || 'https://www.pennmanor.net/community/',
                    gameResult: '', gameScore: '', streamLink: '', isLive: false,
                    ...(ev.description ? { description: ev.description } : {}),
                    ...(ev.image ? { image: ev.image } : {})
                };
                // Pass through the registrationRequired flag if set, so the
                // card render layer can display the "Registration required"
                // badge. The field is intentionally a top-level boolean (not
                // hidden in description) so the front-end can style it.
                if (ev.registrationRequired === true) {
                    pushed.registrationRequired = true;
                }
                // Carry the registration close/open dates through so PM Community
                // registrations behave like full signups: they surface in Upcoming
                // Signups with a countdown (and the three-state "Opens <date>" when
                // a future open date is set). The deadline skip-check above already
                // hides the event once registration has closed, so anything pushed
                // here is still open (or has no deadline at all).
                if (ev.registrationDeadline) pushed.registrationDeadline = ev.registrationDeadline;
                if (ev.registrationOpens) pushed.registrationOpens = ev.registrationOpens;
                // kidFriendly was emitted by sync-candidates (Family X) but never passed
                // through here (2026-09-03 fix); audience is new with the Audience column.
                if (ev.kidFriendly === true) pushed.kidFriendly = true;
                if (ev.audience) pushed.audience = ev.audience;
                // Benefits column (2026-10-13): sanitized once, same helper as the
                // place-specials emitters; drives perk badges + the free-food lens.
                Object.assign(pushed, eventPerkFields(ev));
                events.push(pushed);
                added++;
            }

            if (added > 0 || pending > 0 || stale > 0 || skipped > 0) {
                console.log(`  ✅ Penn Manor community: ${added} added, ${pending} pending review, ${stale} stale, ${skipped} skipped`);
            }
        }
    } catch (e) { console.log(`  ⚠️ Penn Manor overrides error: ${e.message}`); }


    // ===== 6b-2. CAMPUS LIFE (INSTAGRAM-DISCOVERED STUDENT EVENTS) =====
    //
    // (2026-09-24) @millersvillecampuslife posts weekend-rundown carousels whose
    // flyer slides list MU student events that GetInvolved holds at PRIVATE
    // visibility — the §4 API never returns them, so nothing upstream self-heals
    // (landing-week audit: Music Bingo, Cider & Choir, Yoga with Gia all absent
    // from a 1,802-event feed). The Tue/Fri Cowork task reads the carousel in
    // Adam's signed-in Chrome, cross-checks the LIVE events.json, and writes
    // ABSENT events to the Event Candidates sheet (Source = Campus Life); Adam
    // X-approves; sync-candidates.js regenerates campus-life-overrides.json.
    //
    // Emits the GetInvolved TAG SET so every existing consumer lights up with
    // zero matcher edits (Hard Rule 7 satisfied by tag parity — the Club Sports
    // Game precedent in §2): app.js Clubs chip/filters, lib/eventMatch.js and
    // events.ics.php both key on Clubs/Orgs. Audience is ALWAYS explicit
    // (sheet default mu-only) so the fail-open default never touches these.
    // (2026-10-19) EXCEPT audience 'townie-only' (sheet Audience = Townies):
    // app.js isEventFromHiddenSource() hides Clubs/Orgs-tagged rows from
    // townies (GetInvolved is townie-hidden by affiliation) and its audience
    // bypass covers 'public' only -- so a townie-only row with the GetInvolved
    // tag set was hidden from Marauders by audience AND from townies by source:
    // visible to NOBODY (ECHO Fall Into Reading, sheet row 29). Those rows now
    // emit ['MU','Campus Life','Public Event'] -- the same shape as an MU
    // Calendar Public Event row, which townies see by default and which feeds
    // mu-public in app.js / eventMatch.js / events.ics.php already (tag parity,
    // zero matcher edits). 'Both' (public) rows keep the GetInvolved set: the
    // townie public bypass already shows them, and Marauders want the Clubs chip.
    // _overrideCreated lets the override-collision pass absorb the feed copy if
    // GetInvolved/MU Calendar later publishes the same event (same ET day +
    // exact/prefix title) — the curated row wins, as for Borough creates.
    // Stale (>30d past) entries skip, same as Borough/PM. No sourceHealth
    // invariant: a sheet-fed lane is legitimately empty most weeks.
    // Hand-maintained etix pid → all-in price for ticketed Campus Life rows
    // (same role as extractPricing's etixEvents table; the build cannot read etix).
    const CAMPUS_LIFE_TICKET_PRICES = {
        '48976436': '$5 - $20'   // 13th Annual Pride Fest: Drag Show / The Monster Ball, 2026-10-15 (MU students $5, non-MU students & faculty/staff $10, community/alumni $20; read 2026-10-06)
    };
    try {
        const clPath = path.join(__dirname, '../campus-life-overrides.json');
        let clData = null;
        try {
            clData = JSON.parse(fs.readFileSync(clPath, 'utf8'));
        } catch (_) { /* file may not exist yet — that's fine */ }

        if (clData && Array.isArray(clData.events)) {
            const now = new Date();
            const cutoff = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
            let added = 0, stale = 0, skipped = 0;

            for (const ev of clData.events) {
                if (!ev.date || !ev.title) { skipped++; continue; }
                const evDate = new Date(ev.date);
                if (isNaN(evDate.getTime())) { skipped++; continue; }
                if (evDate < cutoff) { stale++; continue; }
                if (ev.status !== 'approved') { skipped++; continue; }
                const regDl = ev.registrationDeadline ? new Date(ev.registrationDeadline) : null;
                const regOpen = !(regDl && !isNaN(regDl.getTime()) && regDl < now);
                // Ticketed Campus Life rows (2026-10-06): when the sheet's Link is an
                // etix /ticket/p/ or Eventbrite /e/ page the event is NOT free — the
                // Monster Ball (etix 48976436, $5–$20) landed as "Free / More Info"
                // because this lane hard-coded ticketLink '' + price 'Free'. The link
                // becomes ticketLink (app.js draws 🎟 Buy Tickets off ticketLink only);
                // the price comes from CAMPUS_LIFE_TICKET_PRICES (etix is challenge-
                // walled to the build, so prices are hand-read like the etixEvents
                // table), falling back to 'Tickets Available' so the event is never
                // mis-labelled Free. sourceLink is BLANKED when promoted so the modal
                // doesn't draw Buy Tickets + View Source to a page that never names
                // the event; getRegisterUrl falls through to ticketLink, so signup
                // rows are unaffected.
                const clLink = String(ev.sourceLink || '');
                const clTicketed = /etix\.com\/ticket\/p\/|eventbrite\.com\/e\//i.test(clLink);
                const clPid = (clLink.match(/etix\.com\/ticket\/p\/(\d+)/i) || [])[1] || '';
                const clPrice = ev.price || (clTicketed ? (CAMPUS_LIFE_TICKET_PRICES[clPid] || 'Tickets Available') : 'Free');
                // Tag set by audience (2026-10-19, see header): townie-only rows take
                // the MU Calendar Public Event shape so the townie Clubs/Orgs source
                // gate never sees them; everything else keeps the GetInvolved set.
                const clAudience = ev.audience || 'mu-only';
                const clTownieLane = clAudience === 'townie-only';
                const clTags = clTownieLane
                    ? ['MU', 'Campus Life', 'Public Event']
                    : ['MU', 'Campus Life', 'GetInvolved', 'Clubs/Orgs'];

                events.push({
                    _overrideCreated: true,
                    title: ev.title,
                    date: evDate.toISOString(),
                    endTime: ev.endTime ? new Date(ev.endTime).toISOString() : '',
                    location: ev.location || 'Student Memorial Center',
                    tags: clTags,
                    price: clPrice,
                    ticketLink: clTicketed ? clLink : '',
                    sourceLink: clTicketed ? '' : (clLink || 'https://getinvolved.millersville.edu/events'),
                    gameResult: '', gameScore: '', streamLink: '', isLive: false,
                    audience: clAudience,
                    ...(ev.description ? { description: ev.description } : {}),
                    ...(ev.kidFriendly === true ? { kidFriendly: true } : {}),
                    // Registration pass-through (2026-09-28). A dated workshop whose
                    // sign-up has CLOSED still happens, so unlike the PM consumer the
                    // event stays; only the registration fields are dropped (badge
                    // and Upcoming-Signups row vanish on their own).
                    ...(regOpen && ev.registrationRequired === true ? { registrationRequired: true } : {}),
                    ...(regOpen && ev.registrationDeadline ? { registrationDeadline: new Date(ev.registrationDeadline).toISOString() } : {}),
                    ...(regOpen && ev.registrationOpens ? { registrationOpens: new Date(ev.registrationOpens).toISOString() } : {}),
                    ...eventPerkFields(ev)   // Benefits column (2026-10-13): 🍕 / 🎁 / 📚 badges + free-food lens
                });
                added++;
                console.log(`  ➕ Campus Life (IG) CREATED: "${ev.title}" (${ev.date})${clTownieLane ? ' [townie-only → Public Event tag set]' : ''}${ev.registrationDeadline ? (regOpen ? ' [signup, closes ' + ev.registrationDeadline + ']' : ' [registration closed — event kept]') : ''}`);
            }

            if (added > 0 || stale > 0 || skipped > 0) {
                console.log(`  ✅ Campus Life (Instagram): ${added} added, ${stale} stale, ${skipped} skipped`);
            }
        }
    } catch (e) { console.log(`  ⚠️ Campus Life overrides error: ${e.message}`); }


    // ===== 6c. YOUTH SPORTS REGISTRATION DEADLINES =====
    //
    // Local youth sports orgs (Penn Manor Youth Baseball/Softball, Penn Manor
    // Soccer Club, etc.) have registration windows that townies with kids care
    // about. youth-sports-registration.json holds these; each ACTIVE entry whose
    // deadline hasn't passed becomes an event dated ON the deadline, using the
    // entry's human title (e.g. "Junior Comets Football & Cheerleading"). It's a
    // signup deadline, not an event you attend — the 📝 "Registration required"
    // badge and "Register Now" button make that clear. registrationDeadline auto-hides
    // it the moment the deadline passes. The homepage "Upcoming Signups" section
    // reads the SAME file client-side (see app.js renderHomeUI) to surface these
    // to townies starting 2 weeks out — that part is front-end, not here.
    try {
        const ysrPath = path.join(__dirname, '../youth-sports-registration.json');
        let ysrData = null;
        try { ysrData = JSON.parse(fs.readFileSync(ysrPath, 'utf8')); } catch (_) {}

        if (ysrData && Array.isArray(ysrData.registrations)) {
            const now = new Date();
            let added = 0, closed = 0, skipped = 0;
            for (const reg of ysrData.registrations) {
                if (reg.status !== 'active') { skipped++; continue; }
                if (!reg.deadline || !reg.org) { skipped++; continue; }
                const dl = new Date(reg.deadline);
                if (isNaN(dl.getTime())) { skipped++; continue; }
                if (dl < now) { closed++; continue; }  // deadline passed — don't create

                // Human-readable deadline date (e.g. "Feb 28") for the description.
                const dlLabel = dl.toLocaleDateString('en-US', {
                    month: 'short', day: 'numeric', timeZone: 'America/New_York'
                });
                // Title: prefer an explicit, human-written title from the entry
                // (the sheet's Title column flows into reg.title via
                // sync-candidates.js). Otherwise fall back to the org name plus
                // the sport, appending the sport only when the org doesn't
                // already say it (avoids "Youth Baseball & Softball Baseball &
                // Softball"). We deliberately DON'T prefix "Register by <date>:"
                // anymore — the deadline is already communicated by the 📝
                // "Registration required" badge, the homepage "Upcoming Signups"
                // reminder, and the "Register Now" button — so repeating it in
                // the title just made these titles long.
                const orgLower = (reg.org || '').toLowerCase();
                const sportPart = (reg.sport && !orgLower.includes(reg.sport.toLowerCase()))
                    ? ` ${reg.sport}` : '';
                const eventTitle = (reg.title && reg.title.trim())
                    ? reg.title.trim()
                    : `${reg.org}${sportPart}`;
                events.push({
                    title: eventTitle,
                    date: dl.toISOString(),
                    endTime: '',
                    location: reg.org,
                    tags: ['Other'],
                    price: 'Free',
                    // Registration events carry a dedicated registerLink (NOT a
                    // ticketLink) so the UI renders "📝 Register Now" → signup
                    // page rather than a "🎟 Tickets" affordance. sourceLink
                    // mirrors it as a harmless fallback for older consumers.
                    registerLink: reg.registerLink || '',
                    sourceLink: reg.registerLink || 'https://www.pennmanor.net/community/',
                    gameResult: '', gameScore: '', streamLink: '', isLive: false,
                    registrationRequired: true,
                    registrationDeadline: reg.deadline,
                    ...(reg.opens ? { registrationOpens: reg.opens } : {}),
                    ...(reg.audience ? { audience: reg.audience } : {}),
                    // Provenance stamp (2026-09-16): these rows come from the
                    // candidates sheet's Source=Youth Sports lane and are
                    // otherwise indistinguishable client-side from any other
                    // townie registration (tags ['Other'], no source field).
                    // app.js renderSportsCamps keys on this boolean to list
                    // youth-league signups on the Sports page. A FIELD, not a
                    // tag — feed matching (eventMatch.js / events.ics.php)
                    // never sees it, so no Hard Rule 7 exposure.
                    youthSports: true,
                    kidFriendly: true,
                    description: [
                        reg.season ? `${reg.season} season.` : '',
                        reg.ageRange ? `${reg.ageRange}.` : '',
                        reg.note || '',
                        `Registration closes ${dlLabel}. Sign up via the link.`
                    ].filter(Boolean).join(' ')
                });
                added++;
            }
            if (added > 0 || closed > 0 || skipped > 0) {
                console.log(`  ✅ Youth sports registration: ${added} open, ${closed} closed, ${skipped} skipped`);
            }
        }
    } catch (e) { console.log(`  ⚠️ Youth sports registration error: ${e.message}`); }
	
    feedMark('dseRec');
	// ===== 6c-2. INTRAMURAL SIGNUPS (DSE Rec API) =====
    //
    // MU intramural signups, fetched live from the DSE Rec portal's public
    // JSON API. MU moved intramurals from IMLeagues to
    // millersville.dserec.com for Fall 2026; unlike IMLeagues (which 403'd
    // datacenter IPs and needed a local Playwright routine), DSE's API is a
    // plain anonymous GET that GHA runners can reach (probe-verified
    // 2026-08-19, two runners). The old scripts/scrape-imleagues.js routine
    // and the committed imleagues.json are RETIRED.
    //
    // Same model as youth sports above: ONE event per sport, dated on the
    // deadline, with the 📝 registration badge. Divisions (Men's / Women's /
    // Co-Rec...) are COLLAPSED per sport: deadline = earliest future
    // division deadline (conservative), opens = earliest division
    // registration_start, divisions listed in the description. MU-student
    // events (kidFriendly:false). app.js isIntramural() matches 'dserec' in
    // registerLink to route these to the marauder Upcoming Signups box.
    //
    // API quirks: (1) naive "YYYY-MM-DD HH:MM:SS" timestamps are ET
    // wall-clock — parseEventInstant applies the DST-correct offset; (2)
    // events_groups is an object of arrays ({in_progress, upcoming}) when
    // populated but a bare [] when empty (PHP json_encode) — Object.values
    // + flat covers both shapes; (3) a registration_end of exactly midnight
    // means "closes at the end of the PREVIOUS day", so we back it up one
    // minute ('2026-09-09 00:00:00' → Sep 8 11:59 PM ET) so date labels and
    // countdowns read correctly — matches how IMLeagues rendered the same
    // window. Fail-soft: any fetch/parse error = no intramural events this
    // build; the next hourly run heals it.
    try {
        const dseRes = await fetch('https://millersville.dserec.com/api/intramurals/online/loadDataForHomePage', {
            headers: {
                ...baseHeaders,
                'Accept': 'application/json',
                'X-Requested-With': 'XMLHttpRequest',
                'Referer': 'https://millersville.dserec.com/online/intramurals'
            },
            signal: AbortSignal.timeout(15000)
        });
        if (!dseRes.ok) throw new Error(`HTTP ${dseRes.status}`);
        const dseJson = await dseRes.json();
        // 2026-12-08: sports arrives as a keyed object ({"0":..,"1":..,"2":..,"4":..}) once the
        // feed's list has a gap (PHP json_encode) -- same quirk as events_groups. Accept both.
        const dseSportsRaw = dseJson?.data?.sports;
        const dseSports = Array.isArray(dseSportsRaw) ? dseSportsRaw
            : (dseSportsRaw && typeof dseSportsRaw === 'object') ? Object.values(dseSportsRaw) : null;
        if (dseJson.status !== 'success' || !dseSports) {
            throw new Error('unexpected payload shape');
        }
        const seasonName = dseJson.data.active_season?.name || '';
        const IM_MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
        const nowMs = Date.now();
        let added = 0, closedSports = 0, divisionsSeen = 0;
        for (const sport of dseSports) {
            const divisions = Object.values(sport.events_groups || {}).flat();
            divisionsSeen += divisions.length;
            const open = [];
            for (const div of divisions) {
                if (!div || !div.registration_end) continue;
                let dlMs = parseEventInstant(div.registration_end);
                if (isNaN(dlMs)) continue;
                // Exact-midnight deadline = end of the previous day.
                if (/[T ]00:00(:00)?$/.test(String(div.registration_end).trim())) dlMs -= 60000;
                if (dlMs <= nowMs) continue;
                const opMs = div.registration_start ? parseEventInstant(div.registration_start) : NaN;
                open.push({ div, dlMs, opMs });
            }
            if (!open.length) { if (divisions.length) closedSports++; continue; }
            open.sort((a, b) => a.dlMs - b.dlMs);
            const earliest = open[0];
            const opensList = open.map(o => o.opMs).filter(ms => !isNaN(ms));
            const opensMs = opensList.length ? Math.min(...opensList) : NaN;
            // Division labels from the leading token of each division name
            // ("Co-Rec Thu 6 - 8pm Regular Season" → "Co-Rec"), deduped in
            // deadline order. Unrecognized prefixes are just skipped.
            const labels = [];
            for (const o of open) {
                const m = String(o.div.name || '').match(/^(Co-Rec|Co-ed|Men's|Women's|Open)\b/i);
                if (m && !labels.some(l => l.toLowerCase() === m[1].toLowerCase())) labels.push(m[1]);
            }
            const typeWord = { league: 'League play', tournament: 'Tournament', contest: 'Contest' }[earliest.div.type] || 'Play';
            let startLabel = '';
            const sm = String(earliest.div.event_start || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
            if (sm) startLabel = `${IM_MONTHS[+sm[2] - 1]} ${+sm[3]}`;
            const dlLabel = new Date(earliest.dlMs).toLocaleDateString('en-US', {
                month: 'short', day: 'numeric', timeZone: 'America/New_York'
            });
            events.push({
                title: `Intramural ${sport.name}`,
                date: new Date(earliest.dlMs).toISOString(),
                endTime: '',
                location: 'Millersville University',
                tags: ['Other'],
                price: 'Free',
                registerLink: `https://millersville.dserec.com/online/intramurals/sport/${sport.id}`,
                sourceLink: `https://millersville.dserec.com/online/intramurals/sport/${sport.id}`,
                gameResult: '', gameScore: '', streamLink: '', isLive: false,
                registrationRequired: true,
                registrationDeadline: new Date(earliest.dlMs).toISOString(),
                ...(isNaN(opensMs) ? {} : { registrationOpens: new Date(opensMs).toISOString() }),
                kidFriendly: false,
                description: [
                    `MU intramural ${sport.name}${seasonName ? ` — ${seasonName}` : ''}.`,
                    labels.length ? `Divisions: ${labels.join(', ')}.` : '',
                    startLabel ? `${typeWord} starts ${startLabel}.` : '',
                    `Registration closes ${dlLabel}. Sign up at the MU Campus Rec portal.`
                ].filter(Boolean).join(' ')
            });
            added++;
        }
        console.log(`  ✅ Intramural signups (DSE): ${added} sport(s) open, ${closedSports} closed, ${divisionsSeen} division(s) seen`);
    } catch (e) { console.log(`  ⚠️ Intramural signups (DSE Rec) error: ${e.message}`); recordMiss('dseRec', 'Intramural signups (DSE Rec)', e); }


    feedGuard('dseRec', 'Intramural signups (DSE Rec)');
    // ===== 7. VFW POST 7294 — hand-maintained via vfw.json + Cowork =====
    //
    // The old Vision pipeline (Google Sheet of image URLs → Anthropic Vision
    // API → vfw-cache.json) was disabled when the Cowork task took over, and
    // its dead `if (false)` block was fully removed 2026-07-13. vfw-cache.json
    // is now orphaned (delete the file at leisure), and the VFW_SHEET_ID /
    // GOOGLE_VISION_API_KEY / ANTHROPIC_API_KEY secrets have no remaining
    // scraper consumers — safe to remove from GitHub Actions.
    try {
        let vfwEventCount = 0;
        let vfwWeeklySpecials = [], vfwSpecialsDateRange = '';

        // ===== HAND-MAINTAINED LOADER (active path) =====
        try {
            const vfwPath = path.join(__dirname, '../vfw.json');
            const vfwData = JSON.parse(fs.readFileSync(vfwPath, 'utf8'));

            // Weekly specials: only show if still valid. validThrough is an
            // exclusive end date (the day AFTER the last day specials are
            // good for) so the entry disappears at midnight ET the morning
            // after expiration. If validThrough is missing, treat as
            // permanently expired — better to show nothing than stale data.
            if (vfwData.weeklySpecials && Array.isArray(vfwData.weeklySpecials.items)) {
                const validThrough = vfwData.weeklySpecials.validThrough
                    ? new Date(vfwData.weeklySpecials.validThrough + 'T00:00:00-04:00')
                    : null;
                const isCurrent = validThrough && new Date() < validThrough;
                if (isCurrent) {
                    vfwSpecialsDateRange = vfwData.weeklySpecials.dateRange || '';
                    // Parse "Item Name – $Price (Fri only)" → { name, price, fridayOnly }.
                    // The dash is the en-dash (–), matching what the Vision
                    // pipeline used to produce. Plain hyphen is also accepted.
                    vfwWeeklySpecials = vfwData.weeklySpecials.items.map(line => {
                        const fridayOnly = /\((Fri|Friday)\s+only\)/i.test(line);
                        const cleaned = line.replace(/\((Fri|Friday)\s+only\)/i, '').trim();
                        const m = cleaned.match(/^(.+?)\s*[–-]\s*(\$?[\d.,]+)\s*$/);
                        if (m) return { name: m[1].trim(), price: m[2].trim(), fridayOnly };
                        // Couldn't parse price — keep whole string as name, no price
                        return { name: cleaned, price: '', fridayOnly };
                    });
                    console.log(`  🍽️ VFW specials: ${vfwWeeklySpecials.length} items (${vfwData.weeklySpecials.dateRange})`);
                } else if (validThrough) {
                    console.log(`  ⏭️  VFW specials expired (validThrough ${vfwData.weeklySpecials.validThrough}) — skipping`);
                }
            }

            // Events: each entry becomes a future event in the main feed,
            // filtered by date window. Tags are ['Other', 'VFW'] matching
            // the old Vision pipeline so frontend filtering stays consistent.
            const vfwEventsArr = Array.isArray(vfwData.events) ? vfwData.events : [];
            for (const ev of vfwEventsArr) {
                if (!ev.title || !ev.date) continue;
                const evDate = new Date(ev.date);
                if (isNaN(evDate.getTime())) continue;
                if (evDate < pastDate || evDate >= futureDate) continue;
                const evEnd = ev.endTime && !isNaN(new Date(ev.endTime).getTime())
                    ? new Date(ev.endTime).toISOString()
                    : undefined;
                events.push({
                    title: ev.title,
                    date: evDate.toISOString(),
                    endTime: evEnd,
                    location: 'VFW Post 7294, 219 Walnut Hill Rd',
                    tags: ['Other', 'VFW'],
                    price: ev.price || 'Free',
                    ticketLink: '',
                    sourceLink: 'https://www.vfwpost7294.org/',
                    description: ev.description || '',
                    // Curated badge (2026-10-22): a vfw.json entry may carry
                    // kidFriendly: true; 'Other' is on the family pass's
                    // respect-pre-set allowlist, so it survives re-classification.
                    ...(ev.kidFriendly === true ? { kidFriendly: true } : {}),
                    gameResult: '', gameScore: '', streamLink: '', isLive: false
                });
                vfwEventCount++;
            }
            console.log(`✅ VFW: ${vfwEventCount} events from vfw.json (Cowork-maintained)`);
        } catch (e) {
            console.error(`❌ VFW vfw.json load error: ${e.message}`);
        }

        // ===== JOHN HERR'S WEEKLY GROCERY DEALS =====
        //
        // Hand-maintained grocery.json populated via Cowork (Thursdays ~7:30).
        // ~15 top deals transcribed from the weekly circular; same dateRange +
        // exclusive-validThrough auto-expiry pattern as vfw.json. The old
        // Vision pipeline's dead `if (false)` block AND the grocery-cache.json
        // fallback were removed 2026-07-13 — the cache file is orphaned
        // (delete at leisure), and stale cached prices no longer resurrect
        // when grocery.json expires: an empty rail is the honest state.
        let groceryDeals = [];

        // ===== HAND-MAINTAINED LOADER (active path) =====
        try {
            const groceryPath = path.join(__dirname, '../grocery.json');
            const groceryData = JSON.parse(fs.readFileSync(groceryPath, 'utf8'));

            // Only show deals if still valid. validThrough is the exclusive
            // end date — deals disappear at midnight ET the day after.
            const validThrough = groceryData.validThrough
                ? new Date(groceryData.validThrough + 'T00:00:00-04:00')
                : null;
            const isCurrent = validThrough && new Date() < validThrough;

            if (isCurrent && Array.isArray(groceryData.deals) && groceryData.deals.length > 0) {
                const dateRange = groceryData.dateRange || '';
                // The downstream specials.json writer expects each deal to
                // have a dateRange field on the object itself (not on a
                // parent). Spread + add to match the Vision pipeline shape.
                groceryDeals = groceryData.deals.map(d => ({
                    item: d.item || '',
                    salePrice: d.salePrice || '',
                    regularPrice: d.regularPrice || '',
                    savings: d.savings || '',
                    dateRange
                }));
                console.log(`✅ John Herr's: ${groceryDeals.length} deals from grocery.json (${dateRange})`);
            } else {
                // grocery.json missing, empty, or expired — show nothing.
                // (Legacy grocery-cache.json fallback removed 2026-07-13:
                // stale prices are worse than an empty rail.)
                if (validThrough) {
                    console.log(`  ⏭️  John Herr's deals expired (validThrough ${groceryData.validThrough}) — skipping (Cowork update needed)`);
                } else {
                    console.log(`  ⏭️  John Herr's deals missing validThrough — skipping (Cowork update needed)`);
                }
            }
        } catch (e) {
            console.log(`  ⚠️ John Herr's grocery.json load error: ${e.message}`);
        }

        // ===== PLACE SPECIALS (place-specials.json + live Corn Wagon scrape) =====
        // place-specials.json is the per-place specials registry, keyed by the
        // DIRECTORY PLACE SLUG (same derivation as sync-directory.js slugify /
        // app.js slugifyPlace). Keys are hand-written slugs, so NO slugify
        // implementation lives in this file — Hard Rule 11 stays two-way.
        // Hand-maintained per place: name / note / audience / closedDays /
        // season / activeRanges / until / daily / recurring / events. The Cowork specials task
        // maintains each place's `weekly` block (dateRange + exclusive
        // validThrough + items), vfw.json-style. VFW + John Herr's keep their
        // dedicated pipelines and are assembled below under literal slug keys.
        const specials = {};
        let placeSpecialsPlaces = {};
        try {
            const psRaw = JSON.parse(fs.readFileSync(path.join(__dirname, '../place-specials.json'), 'utf8'));
            placeSpecialsPlaces = (psRaw && psRaw.places) || {};
        } catch (e) { console.log(`  ⚠️ place-specials.json load error: ${e.message}`); }

        let psEventCount = 0;
        for (const [slug, pl] of Object.entries(placeSpecialsPlaces)) {
            const entry = { name: pl.name || slug };
            if (pl.note) entry.note = pl.note;
            if (pl.audience) entry.audience = pl.audience;
            if (Array.isArray(pl.closedDays) && pl.closedDays.length) entry.closedDays = pl.closedDays;
            if (typeof pl.until === 'string' && /^\d{2}:\d{2}$/.test(pl.until)) entry.until = pl.until;   // time-of-day cutoff — enforced client-side in app.js placesSpecialsItemsFor

            // Entry-level activeRanges (optional): calendar windows during
            // which this place's STANDING content is live (parseActiveRanges,
            // top of file). Out of range, the entry still lands in
            // specials.json (name/note/audience) but carries no items and
            // expands no recurring events — the rail tile, card box, Today-
            // lens membership, and pin 🔥 line all go dark together. Dated
            // events[] below are deliberately EXEMPT (dated content carries
            // its own calendar). A written gate that parses to nothing valid
            // fails CLOSED, with the main.yml shape check as the pre-deploy
            // backstop. First user: Jesus Dogs (semester-only Thursdays).
            const arGate = Array.isArray(pl.activeRanges) && pl.activeRanges.length > 0;
            const arClean = parseActiveRanges(pl.activeRanges);
            if (arGate && !arClean.length) console.log(`  ⚠️ ${entry.name}: activeRanges present but no valid {from,to} ranges — standing content treated as inactive`);
            const activeOn = (d) => !arGate || arClean.some(r => d >= r.from && d <= r.to);
            const standingActive = activeOn(deriveDayET(Date.now()));
            if (arGate && arClean.length && !standingActive) console.log(`  ⏭️  ${entry.name}: outside active ranges today — standing specials skipped (in-window + dated events still emit)`);

            if (standingActive) {
                if (pl.daily) entry.daily = pl.daily;
                if (pl.recurring) entry.recurring = pl.recurring;
                // weekly: same exclusive-validThrough expiry as vfw.json — an
                // expired/undated block is dropped (daily/recurring still show).
                if (pl.weekly && Array.isArray(pl.weekly.items) && pl.weekly.items.length) {
                    const vt = pl.weekly.validThrough ? new Date(pl.weekly.validThrough + 'T00:00:00-04:00') : null;
                    if (vt && new Date() < vt) {
                        entry.weekly = pl.weekly.items;
                        entry.weeklyDateRange = pl.weekly.dateRange || '';
                        entry.weeklyValidThrough = pl.weekly.validThrough || '';   // bounds the /food date-strip preview (app.js placesSpecialsItemsFor)
                    } else {
                        console.log(`  ⏭️  ${entry.name}: weekly specials ${vt ? 'expired' : 'undated'} — dropped`);
                    }
                }
            }
            specials[slug] = entry;

            // Optional events[]: emitted as Community events by default, or
            // under the entry's `eventTag` when set (e.g. Jack's Family
            // Tavern → "Jack's Tavern" — a Raney-style source with its own
            // feed pref; the tag/pref pair is Hard-Rule-7 wired in app.js +
            // eventMatch.js + events.ics.php). location = the place NAME so
            // linkEventsToPlaces ties them to the card/pin via the tier-2
            // exact-name match (→ Today lens, "Here today" box, pin popups).
            const evArr = Array.isArray(pl.events) ? pl.events : [];
            for (const ev of evArr) {
                if (!ev.title || !ev.date) continue;
                const evDate = new Date(ev.date);
                if (isNaN(evDate.getTime())) continue;
                if (evDate < pastDate || evDate >= futureDate) continue;
                const evEnd = ev.endTime && !isNaN(new Date(ev.endTime).getTime())
                    ? new Date(ev.endTime).toISOString() : undefined;
                events.push({
                    title: ev.title,
                    date: evDate.toISOString(),
                    ...(evEnd ? { endTime: evEnd } : {}),
                    location: pl.name || slug,
                    tags: [pl.eventTag || 'Community'],
                    price: ev.price || 'Free',
                    ticketLink: '',
                    sourceLink: ev.link || '',
                    description: ev.description || '',
                    ...eventPerkFields(ev),
                    ...(pl.audience === 'locals' ? { audience: 'townie-only' }
                        : pl.audience === 'marauders' ? { audience: 'mu-only' } : {}),
                    ...(ev.kidFriendly === true ? { kidFriendly: true } : {})
                });
                psEventCount++;
            }

            // Optional recurringEvents: standing weekly items (trivia night,
            // open jukebox) with no dated posts anywhere — expanded statelessly
            // into the next 3 dated instances each run (expandRecurringEvents,
            // top of file). Same emission shape + tier-2 attach path as
            // events[] above. If the Cowork task ever writes a real dated
            // duplicate into events[], dedupeEvents() collapses the pair on
            // shared instant + title-head, keeping the richer copy.
            for (const rec of expandRecurringEvents(pl.recurringEvents, Date.now(), 3)) {
                // Per-INSTANCE activeRanges check — near a window edge the
                // next-3 expansion can straddle the boundary, so gating on
                // "today" alone would emit instances past the window's end.
                // Instances appear once they fall inside a window AND the
                // 28-day expansion horizon (≈a month before each semester).
                if (!activeOn(deriveDayET(new Date(rec.date).getTime()))) continue;
                events.push({
                    title: rec.title,
                    date: rec.date,
                    location: pl.name || slug,
                    tags: [pl.eventTag || 'Community'],
                    price: rec.price || 'Free',
                    ticketLink: '',
                    sourceLink: rec.link || '',
                    description: rec.description || '',
                    ...(rec.benefits ? { benefits: rec.benefits } : {}),
                    ...(rec.perkFoodIcon ? { perkFoodIcon: rec.perkFoodIcon } : {}),
                    ...(pl.audience === 'locals' ? { audience: 'townie-only' }
                        : pl.audience === 'marauders' ? { audience: 'mu-only' } : {}),
                    ...(rec.kidFriendly ? { kidFriendly: true } : {})
                });
                psEventCount++;
            }
        }
        if (Object.keys(placeSpecialsPlaces).length) {
            console.log(`✅ Place specials: ${Object.keys(placeSpecialsPlaces).length} place(s) from place-specials.json${psEventCount ? `, ${psEventCount} event(s)` : ''}`);
        }

        // ── The Corn Wagon (live scrape) ───────────────────────────────────────
        // thecornwagon.com/current-info is static server-rendered text with a
        // clean "Item - $price" list (see parseCornWagonItems). Scraped hourly
        // into the corn-wagon entry's weekly items; the entry itself (name /
        // closedDays / season) is hand-maintained in place-specials.json, and
        // the fetch only runs if that entry exists — the file is the on/off
        // switch — and only in season (seasonal stand, July–November).
        if (specials['corn-wagon']) {
            const cwMeta = placeSpecialsPlaces['corn-wagon'] || {};
            const nowMonth = new Date().getMonth() + 1;
            const cws = cwMeta.season;
            const inSeason = !cws || (cws.fromMonth <= cws.toMonth
                ? (nowMonth >= cws.fromMonth && nowMonth <= cws.toMonth)
                : (nowMonth >= cws.fromMonth || nowMonth <= cws.toMonth));
            if (!inSeason) {
                console.log(`  ⏭️  Corn Wagon: out of season (month ${nowMonth}) — skipping scrape`);
            } else {
                // Network-failure fallback: reuse the previous run's committed
                // specials.json if its last GOOD scrape is <24h old — see
                // cornWagonCarryForward (top of file). Appends to the original
                // failure message, so the old "⚠️ Corn Wagon fetch failed" /
                // "⚠️ Corn Wagon error" log prefixes survive for grep/monitor
                // continuity; the carry outcome is the "— carried forward" /
                // "— no carry-forward" suffix.
                const cwCarry = (failMsg) => {
                    recordMiss('cornWagon', 'Corn Wagon specials', failMsg);   // 2026-12-07
                    let cf = null;
                    try {
                        cf = cornWagonCarryForward(
                            JSON.parse(fs.readFileSync(path.join(__dirname, '../specials.json'), 'utf8')),
                            Date.now());
                    } catch (_) { /* no/unreadable previous specials.json — cf stays null */ }
                    if (cf) {
                        specials['corn-wagon'].weekly = cf.weekly;
                        specials['corn-wagon'].weeklyFetchedAt = cf.weeklyFetchedAt;
                        console.log(`  ⚠️ Corn Wagon ${failMsg} — carried forward ${cf.weekly.length} item(s) (last good ${cf.weeklyFetchedAt})`);
                    } else {
                        console.log(`  ⚠️ Corn Wagon ${failMsg} — no carry-forward (last good scrape missing or >24h) — boxless this run`);
                    }
                };
                try {
                    const cwRes = await fetch('https://www.thecornwagon.com/current-info', {
                        headers: baseHeaders, signal: AbortSignal.timeout(15000)
                    });
                    if (cwRes.ok) {
                        const cwItems = parseCornWagonItems(await cwRes.text());
                        if (cwItems.length) {
                            specials['corn-wagon'].weekly = cwItems;
                            specials['corn-wagon'].weeklyFetchedAt = new Date().toISOString();
                            console.log(`✅ Corn Wagon: ${cwItems.length} priced item(s) from current-info`);
                        } else {
                            // Genuine page state (off-crop / frozen) — NOT carried.
                            console.log(`  ⏭️  Corn Wagon: page loaded but no priced items parsed — no specials this run`);
                        }
                    } else {
                        cwCarry(`fetch failed: ${cwRes.status}`);
                    }
                } catch (e) { cwCarry(`error: ${e.message}`); }
            }
        }

        // VFW Post 7294 — dedicated pipeline (vfw.json via the Cowork task).
        // Key = the directory row's slug. If that row is ever renamed, freeze
        // the slug with the sheet's explicit `slug` column rather than editing
        // this constant — that's the whole point of the slug join.
        specials['vfw-post-7294'] = {
            name: 'VFW Post 7294',
            audience: 'locals',                    // members-only — home rail hides from marauders
            closedDays: ['Sunday', 'Monday'],      // kitchen runs Tue–Sat
            note: "Members & Guests · Weekly specials change each week",
            weekly: vfwWeeklySpecials.map(s => {
                let label = s.name;
                if (s.price) label += ` – ${s.price}`;
                if (s.fridayOnly) label += ' (Friday only)';
                return label;
            }),
            weeklyDateRange: vfwSpecialsDateRange,
            recurring: {
                "Tuesday": "Shrimp Night",
                "Wednesday": "Wing Night",
                "Thursday": "Taco Night",
                "Friday": "Special (varies weekly)",
                "Saturday": "Burger Night"
            }
        };

        // John Herr's Village Market — dedicated pipeline (grocery.json via
        // the Thursday Cowork task). Same slug-key rule as VFW above.
        specials['john-herr-s-village-market'] = {
            name: "John Herr's Village Market",
            note: groceryDeals.length > 0 && groceryDeals[0].dateRange ? `Weekly deals: ${groceryDeals[0].dateRange}` : "Weekly deals · Thu–Wed",
            weekly: groceryDeals.slice(0, 5).map(d => {
                let label = `${d.item} – ${d.salePrice}`;
                if (d.savings) label += ` (${d.savings})`;
                return label;
            }),
            weeklyDateRange: groceryDeals.length > 0 ? groceryDeals[0].dateRange : '',
            rawDeals: groceryDeals.map(d => ({
                item: d.item, salePrice: d.salePrice,
                regularPrice: d.regularPrice || '', savings: d.savings || '',
                dateRange: d.dateRange || ''
            }))
        };
        fs.writeFileSync(path.join(__dirname, '../specials.json'), JSON.stringify(specials, null, 2));
        console.log(`✅ Specials saved (${Object.keys(specials).length} places · VFW: ${vfwWeeklySpecials.length}, Grocery: ${groceryDeals.length})`);
    } catch (e) { console.error("❌ VFW/Specials error:", e.message); recordMiss('specials', 'Specials (VFW / grocery / places)', e); }

    // Form-submissions review backlog for the status dashboard (2026-09-03) — the
    // submissions sheet's twin of candidates-status. Set inside §8; null if it didn't run.
    let submissionsQueue = null;

    feedMark('community');
    // ===== 8. COMMUNITY EVENT SUBMISSIONS (Google Sheet) =====
    // Sheet columns (expected order, based on the Google Form):
    //   0: Timestamp  1: Event Name  2: Date  3: Time  4: Location
    //   5: Description  6: Email  7: Link  8: Status (manually added)
    // An event is imported if its Status column is Approved / Yes / Y / ✓ / true.
    try {
        console.log("📡 Fetching community event submissions...");
        const SUBMIT_SHEET_ID = '1VRI55lrSl_MKoWjMPAfaOtJq2HrmU9NGn2R2waDXMCc';
        const submitUrl = `https://docs.google.com/spreadsheets/d/${SUBMIT_SHEET_ID}/gviz/tq?tqx=out:csv`;
        const submitRes = await fetch(submitUrl);
        if (submitRes.ok) {
            const csvText = await submitRes.text();

            // Proper CSV parser: handles quoted cells, escaped quotes (""), and UNQUOTED cells.
            // The previous regex-based approach only matched `"..."` blocks and silently dropped
            // rows where any column (like status = Yes) was exported without quotes.
            function parseCSVLine(line) {
                const result = [];
                let cur = '';
                let inQuotes = false;
                for (let i = 0; i < line.length; i++) {
                    const ch = line[i];
                    if (inQuotes) {
                        if (ch === '"') {
                            if (line[i + 1] === '"') { cur += '"'; i++; } // escaped quote
                            else inQuotes = false;
                        } else { cur += ch; }
                    } else {
                        if (ch === '"') inQuotes = true;
                        else if (ch === ',') { result.push(cur); cur = ''; }
                        else cur += ch;
                    }
                }
                result.push(cur);
                return result.map(s => s.trim());
            }

            // Split on newlines but respect embedded newlines inside quoted cells.
            const allRows = [];
            {
                let cur = '';
                let inQuotes = false;
                for (let i = 0; i < csvText.length; i++) {
                    const ch = csvText[i];
                    if (ch === '"') inQuotes = !inQuotes;
                    if (ch === '\n' && !inQuotes) {
                        allRows.push(cur);
                        cur = '';
                    } else {
                        cur += ch;
                    }
                }
                if (cur) allRows.push(cur);
            }

            // Resolve columns by HEADER NAME, not fixed position. The response
            // sheet's columns track the Google Form's question order, so adding
            // or reordering questions silently shifts fixed indices and makes us
            // read the wrong cells (this happened when the Audience / children /
            // end-date-time questions were added). Matching the header row
            // survives that. Names are normalized (lowercased, whitespace-
            // collapsed), matched exact-first then by substring as a fallback.
            const headerCells = parseCSVLine(allRows[0] || '');
            const norm = s => (s || '').toLowerCase().replace(/\s+/g, ' ').trim();
            const findCol = (...names) => {
                for (const n of names) {
                    const i = headerCells.findIndex(h => norm(h) === norm(n));
                    if (i !== -1) return i;
                }
                for (const n of names) {
                    const i = headerCells.findIndex(h => norm(h).includes(norm(n)));
                    if (i !== -1) return i;
                }
                return -1;
            };
            const COL = {
                name:     findCol('Event Name'),
                desc:     findCol('Description'),
                audience: findCol('Audience'),
                kids:     findCol('Is this an event for children?', 'children'),
                date:     findCol('Start Date', 'Date'),
                time:     findCol('Start Time', 'Time'),
                endDate:  findCol('End Date'),
                endTime:  findCol('End Time'),
                location: findCol('Location'),
                link:     findCol('Website/Link', 'Website', 'Link'),
                status:   findCol('Approved', 'Status', 'Approve', 'Publish'),
                deadline: findCol('Registration Deadline', 'Deadline'),
                opens:    findCol('Registration Opens', 'Opens'),
                type:     findCol('Type'),
            };

            const rows = allRows.slice(1); // skip header
            let communityCount = 0;
            let skippedNoStatus = 0;
            let pendingFutureSubs = 0, pendingPastSubs = 0;   // review-backlog split (2026-09-03)
            let skippedBadDate = 0;
            let skippedOutOfRange = 0;
            for (const row of rows) {
                if (!row.trim()) continue;
                const cols = parseCSVLine(row);
                if (cols.length < 2) continue;
                const get = i => (i >= 0 && i < cols.length ? (cols[i] || '').trim() : '');
                const eventName = get(COL.name);
                const dateStr = get(COL.date);
                const timeStr = get(COL.time);
                const location = get(COL.location);
                const description = get(COL.desc);
                const link = get(COL.link);
                const status = get(COL.status);
                const audienceRaw = get(COL.audience);
                const kidsRaw = get(COL.kids);
                const endDateStr = get(COL.endDate);
                const endTimeStr = get(COL.endTime);
                const deadlineStr = get(COL.deadline);
                const opensStr = get(COL.opens);
                const typeRaw = get(COL.type);
                // The Form's Type answer is "Event" or "Signup or Registration";
                // hand-entered rows may abbreviate — any signup/registration
                // wording counts. Plain "Event" (or blank/missing column) doesn't.
                const isSignupType = /signup|registration/i.test(typeRaw);

                // Accept multiple "approved" signals: Approved, Yes, Y, ✓, true, 1
                const statusApproved = /^(approved|yes|y|true|1|✓|✔)$/i.test(status);
                if (!statusApproved) {
                    if (eventName && dateStr) {
                        skippedNoStatus++;
                        recordSkip('submission-not-approved', { source: 'Community', title: eventName, date: dateStr, location, link, note: status ? `Status: ${status}` : 'Status blank' });
                        // Review-backlog split (2026-09-03): quick M/D/YYYY-or-ISO parse of
                        // the anchor date — an unapproved row still ahead of its date is
                        // the real to-do; a past one is sheet clutter.
                        const qm = dateStr.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
                        const qd = qm ? new Date(Date.UTC(+qm[3], +qm[1] - 1, +qm[2], 23, 59)) : new Date(dateStr);
                        if (!isNaN(qd.getTime()) && qd.getTime() >= Date.now()) pendingFutureSubs++; else pendingPastSubs++;
                    }
                    continue;
                }
                if (!eventName || !dateStr) continue;

                // Parse date (format from Google Forms: MM/DD/YYYY or YYYY-MM-DD).
                // CRITICAL: GitHub Actions runs in UTC, so naive Date construction
                // here would treat the cell value as a UTC moment. When user
                // browsers in Eastern Time then render the ISO string, they'd
                // see times shifted 4-5 hours earlier ("5pm" → "1pm"). This was
                // the production bug. Fix: build an explicit Eastern-offset ISO
                // string so the moment we save is the moment the user intended.
                let yyyy, mm, dd;
                const mdyMatch = dateStr.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
                if (mdyMatch) {
                    yyyy = parseInt(mdyMatch[3]);
                    mm = parseInt(mdyMatch[1]);
                    dd = parseInt(mdyMatch[2]);
                } else {
                    // Fallback for non-MDY (e.g. "2026-04-27"). Take the local
                    // calendar interpretation and pull components.
                    const fallbackD = new Date(dateStr);
                    if (isNaN(fallbackD.getTime())) { skippedBadDate++; recordSkip('submission-bad-date', { source: 'Community', title: eventName, date: dateStr, location, link }); continue; }
                    yyyy = fallbackD.getFullYear();
                    mm = fallbackD.getMonth() + 1;
                    dd = fallbackD.getDate();
                }
                if (!yyyy || !mm || !dd) { skippedBadDate++; recordSkip('submission-bad-date', { source: 'Community', title: eventName, date: dateStr, location, link }); continue; }

                // Eastern Time DST rule: starts 2nd Sunday in March, ends 1st
                // Sunday in November. Compute the boundary dates for this
                // event's year, then pick offset accordingly. Approximate
                // around boundary days (±1 hour drift) but exact for typical
                // events that aren't scheduled at 2am on a DST switch day.
                function isEasternDST(y, monthIdx, dayOfMonth) {
                    // monthIdx is 0-based (Jan=0). Quick rejects:
                    if (monthIdx < 2) return false;       // Jan-Feb: no DST
                    if (monthIdx > 10) return false;      // Dec: no DST
                    if (monthIdx > 2 && monthIdx < 10) return true;  // Apr-Oct: yes
                    // March: DST starts on the 2nd Sunday. Find it.
                    if (monthIdx === 2) {
                        const firstOfMonth = new Date(Date.UTC(y, 2, 1)).getUTCDay(); // 0=Sun
                        const firstSunday = firstOfMonth === 0 ? 1 : (8 - firstOfMonth);
                        const secondSunday = firstSunday + 7;
                        return dayOfMonth >= secondSunday;
                    }
                    // November: DST ends on the 1st Sunday.
                    if (monthIdx === 10) {
                        const firstOfMonth = new Date(Date.UTC(y, 10, 1)).getUTCDay();
                        const firstSunday = firstOfMonth === 0 ? 1 : (8 - firstOfMonth);
                        return dayOfMonth < firstSunday;
                    }
                    return false;
                }

                // Parse time. Same format-detection as before (H:MM[:SS]
                // [AM|PM] / 24h / fraction-of-day / shorthand). Output is
                // {h, m} both 0-23 / 0-59. Falls back to 12:00 noon if
                // unparseable. Track whether a time was provided at all so
                // we can emit an explicit allDay flag on the event — needed
                // because the frontend used to guess "all-day" by checking
                // for noon, which falsely categorized real noon meetings.
                let timeH = 12, timeM = 0;
                let timeProvided = false;
                if (timeStr) {
                    let parsed = null;
                    const timeMatch = timeStr.match(/(\d{1,2}):(\d{2})(?::\d{2})?\s*(AM|PM)?/i);
                    if (timeMatch) {
                        let h = parseInt(timeMatch[1]);
                        const mn = parseInt(timeMatch[2]);
                        const ampm = (timeMatch[3] || '').toUpperCase();
                        if (ampm === 'PM' && h < 12) h += 12;
                        else if (ampm === 'AM' && h === 12) h = 0;
                        else if (!ampm && h >= 1 && h <= 7) h += 12;
                        parsed = { h, m: mn };
                    } else {
                        const shortMatch = timeStr.match(/^(\d{1,2})\s*(am|pm)$/i);
                        if (shortMatch) {
                            let h = parseInt(shortMatch[1]);
                            const ampm = shortMatch[2].toUpperCase();
                            if (ampm === 'PM' && h < 12) h += 12;
                            if (ampm === 'AM' && h === 12) h = 0;
                            parsed = { h, m: 0 };
                        } else {
                            const decMatch = timeStr.match(/^0?\.\d+$/);
                            if (decMatch) {
                                const totalMinutes = Math.round(parseFloat(timeStr) * 24 * 60);
                                parsed = { h: Math.floor(totalMinutes / 60), m: totalMinutes % 60 };
                            }
                        }
                    }
                    if (parsed) {
                        timeH = parsed.h;
                        timeM = parsed.m;
                        timeProvided = true;
                        console.log(`  📅 Submission time: "${timeStr}" → ${timeH}:${String(timeM).padStart(2,'0')} ET`);
                    } else {
                        console.log(`  ⚠️ Submission time unparsed: "${timeStr}" — defaulting to noon ET`);
                    }
                }
                // Build an explicit Eastern-offset ISO string. Bypasses the
                // setHours() trap where the runtime's local TZ contaminates
                // the result. Format: "2026-04-27T17:00:00-04:00".
                const dst = isEasternDST(yyyy, mm - 1, dd);
                const offset = dst ? '-04:00' : '-05:00';
                const isoStr = `${yyyy}-${String(mm).padStart(2,'0')}-${String(dd).padStart(2,'0')}T${String(timeH).padStart(2,'0')}:${String(timeM).padStart(2,'0')}:00${offset}`;
                const eventDate = new Date(isoStr);
                if (isNaN(eventDate.getTime())) { skippedBadDate++; recordSkip('submission-bad-date', { source: 'Community', title: eventName, date: dateStr, location, link }); continue; }

                // Skip events outside our date range. Signup rows (Type =
                // "Signup or Registration") defer to the DEADLINE range check
                // below — their calendar date becomes the deadline day, so the
                // Start Date only anchors the row, it never gates it.
                if (!isSignupType && (eventDate < pastDate || eventDate >= futureDate)) { skippedOutOfRange++; recordSkip('submission-out-of-range', {}, { countOnly: true }); continue; }

                // ── Audience: map the Form answer to the site's event model.
                //   'mu-only'     → students only, hidden from townies.
                //   'townie-only' → community only, hidden from marauders.
                //   'public'      → everyone ("Both").
                let audience = '';
                const audLow = audienceRaw.toLowerCase();
                if (audLow.includes('marauder')) audience = 'mu-only';
                else if (audLow.includes('townie')) audience = 'townie-only';
                else if (audienceRaw) audience = 'public';   // Both (or any other non-empty answer)

                // ── End time: build an ISO end moment when an end TIME is given
                // (end date defaults to the start date if blank). Same Eastern-
                // offset construction as the start, so DST is handled.
                let endTimeIso = '';
                if (endTimeStr) {
                    const etm = endTimeStr.match(/(\d{1,2}):(\d{2})(?::\d{2})?\s*(AM|PM)?/i);
                    if (etm) {
                        let eh = parseInt(etm[1]); const emin = parseInt(etm[2]);
                        const eap = (etm[3] || '').toUpperCase();
                        if (eap === 'PM' && eh < 12) eh += 12;
                        else if (eap === 'AM' && eh === 12) eh = 0;
                        let ey = yyyy, emo = mm, ed = dd;
                        const edm = endDateStr.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
                        if (edm) { ey = parseInt(edm[3]); emo = parseInt(edm[1]); ed = parseInt(edm[2]); }
                        else if (endDateStr) { const fd = new Date(endDateStr); if (!isNaN(fd.getTime())) { ey = fd.getFullYear(); emo = fd.getMonth() + 1; ed = fd.getDate(); } }
                        const eoff = isEasternDST(ey, emo - 1, ed) ? '-04:00' : '-05:00';
                        const cand = `${ey}-${String(emo).padStart(2,'0')}-${String(ed).padStart(2,'0')}T${String(eh).padStart(2,'0')}:${String(emin).padStart(2,'0')}:00${eoff}`;
                        if (!isNaN(new Date(cand).getTime())) endTimeIso = cand;
                    }
                }

                // ── Registration deadline (the Form's "Registration Deadline"
                // column — shown on "Signup or Registration" submissions, and
                // settable on hand-entered rows). When present and parseable
                // the row becomes a REGISTRATION event: 📝 Register Now CTA,
                // and townies see it in the homepage Upcoming Signups box
                // with a countdown (app.js isRegistrationEvent / the signups
                // renderer key on registrationDeadline). Emitted as
                // END-OF-DEADLINE-DAY ET so "register by Sept 12" doesn't
                // expire at midnight UTC — same convention as the §6 deadline
                // gate. Blank/unparseable → plain event, exactly as before
                // this column was wired (it used to be dropped entirely).
                let regDeadlineIso = '';
                if (deadlineStr) {
                    let dy = 0, dmo = 0, ddd = 0;
                    const dm = deadlineStr.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
                    if (dm) { dy = parseInt(dm[3]); dmo = parseInt(dm[1]); ddd = parseInt(dm[2]); }
                    else {
                        const fd = new Date(deadlineStr);
                        if (!isNaN(fd.getTime())) { dy = fd.getFullYear(); dmo = fd.getMonth() + 1; ddd = fd.getDate(); }
                    }
                    if (dy && dmo && ddd) {
                        const doff = isEasternDST(dy, dmo - 1, ddd) ? '-04:00' : '-05:00';
                        const cand = `${dy}-${String(dmo).padStart(2,'0')}-${String(ddd).padStart(2,'0')}T23:59:00${doff}`;
                        if (!isNaN(new Date(cand).getTime())) regDeadlineIso = cand;
                    }
                }

                // ── Signup rows are dated on their DEADLINE day, all-day
                // (2026-08-11, the sync-candidates youth-reg convention): the
                // calendar entry reads as "last day to sign up", not a phantom
                // event on the Start Date. Range-checked against the deadline —
                // a deadline beyond the 365-day window range-skips, same as
                // youth regs. A Signup row without a parseable deadline is a
                // data error: warned + skipped (never guess a deadline).
                let signupDate = null;
                if (isSignupType) {
                    if (!regDeadlineIso) {
                        console.log(`  ⚠️ Signup row "${eventName}" has no parseable Registration Deadline — skipped`);
                        recordSkip('submission-no-deadline', { source: 'Community', title: eventName, date: dateStr, location, link });
                        continue;
                    }
                    signupDate = new Date(regDeadlineIso);
                    if (signupDate < pastDate || signupDate >= futureDate) { skippedOutOfRange++; recordSkip('submission-out-of-range', {}, { countOnly: true }); continue; }
                }

                events.push({
                    title: eventName,
                    date: (signupDate || eventDate).toISOString(),
                    location: location || 'Millersville',
                    tags: ['Community'],
                    price: 'Free',
                    ticketLink: '',
                    sourceLink: link || '',
                    description: description || '',
                    ...(audience ? { audience } : {}),
                    ...(/^yes$/i.test(kidsRaw) ? { kidFriendly: true } : {}),
                    ...((endTimeIso && !signupDate) ? { endTime: endTimeIso } : {}),
                    ...(regDeadlineIso ? { registrationRequired: true, registrationDeadline: regDeadlineIso } : {}),
                    ...(regDeadlineIso && (() => {
                        // Optional Opens column (hand-entered, rightmost). A
                        // parseable date → registrationOpens at START-of-day ET
                        // (T00:00 + DST offset — the deadline's twin, which uses
                        // end-of-day). Only meaningful alongside a deadline;
                        // blank/garbage → field omitted, signup appears
                        // immediately (open-now), exactly as before this column.
                        if (!opensStr) return null;
                        let oy = 0, omo = 0, odd = 0;
                        const om = opensStr.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
                        if (om) { oy = parseInt(om[3]); omo = parseInt(om[1]); odd = parseInt(om[2]); }
                        else {
                            const fo = new Date(opensStr);
                            if (!isNaN(fo.getTime())) { oy = fo.getFullYear(); omo = fo.getMonth() + 1; odd = fo.getDate(); }
                        }
                        if (!(oy && omo && odd)) return null;
                        const ooff = isEasternDST(oy, omo - 1, odd) ? '-04:00' : '-05:00';
                        const cand = `${oy}-${String(omo).padStart(2,'0')}-${String(odd).padStart(2,'0')}T00:00:00${ooff}`;
                        return isNaN(new Date(cand).getTime()) ? null : { registrationOpens: cand };
                    })() || {}),
                    ...((timeProvided && !signupDate) ? {} : { allDay: true })
                });
                communityCount++;
            }
            console.log(`✅ Community submissions: ${communityCount} approved events` +
                (skippedNoStatus || skippedBadDate || skippedOutOfRange
                    ? ` (skipped: ${skippedNoStatus} not-approved, ${skippedBadDate} bad date, ${skippedOutOfRange} out of range)`
                    : ''));
            submissionsQueue = {
                pendingFuture: pendingFutureSubs,
                pendingPast: pendingPastSubs,
                approved: communityCount,
                checkedAt: new Date().toISOString()
            };
        } else {
            console.log(`  ⚠️ Community sheet fetch failed: ${submitRes.status}`); recordMiss('community', 'Community submissions sheet', 'HTTP ' + submitRes.status);
        }
    } catch (e) { console.log(`  ⚠️ Community submissions error: ${e.message}`); recordMiss('community', 'Community submissions sheet', e); }

    feedGuard('community', 'Community submissions sheet', { soft: false });   // hand-edited sheet: a shorter list is a decision, not a failure
    // ===== FAMILY-FRIENDLY TAGGING =====
    const familyKeywords = /\bfamily\b|families|\bkids?\b|\bchild(ren)?\b|\byouth\b|\ball ages\b|\bopen house\b|\bparade\b|\bfestival\b|\bfun run\b|\begg hunt\b|\btrick.or.treat\b|\btrunk.or.treat\b|\bstory ?time\b|\bfun fest\b|\bdoodle\b|\bpuppet\b|\bmagic show\b|\barts smarts\b|\bsalsa\b.*\b5\+/i;
    const familyDescKeywords = /\bfamily[- ]friendly\b|\bfor (kids|children|families)\b|\ball ages\b|\bages?\s*\d+\s*(\+|and up|and older)\b|\byoung audiences?\b|\bkids?\s*(welcome|invited|event)\b|\bnon[- ]verbal show\b|\binteractive\b.*\b(kids|children|animation)\b|\bfamily fun\b/i;
    const notFamilyKeywords = /\brehersal\b|\brehearsal\b|\bpractice\b|\btraining\b|\bsap meeting\b|\bstaff\b|\bfaculty\b|\bin-service\b|\bboard\b|\bpto\b/i;
    // 2026-10-21: admissions (prospective-student open houses were matching the
    // `open house` title keyword) + film festival (a screening/panel was matching
    // `festival`) — the badge means events FOR kids, not events families may attend.
    const notFamilyMUKeywords = /\bjob\b|\binternship\b|\bcareer fair\b|\bemployment\b|\brecruitment\b|\bhiring\b|\bresume\b|\bworkshop\b.*\bprofessional\b|\bgraduate\b|\bthesis\b|\badmissions?\b|\bfilm festival\b/i;
    // 2026-11-12: `performance` + `recital` — "Letort Elementary Chorus Winter
    // Performance" was unbadged. A bare recurring "… Elementary Chorus" row with
    // no time is a rehearsal day, not a concert, and correctly stays unbadged.
    const familyPMKeywords = /\bconcert\b|\bensemble\b|\bshowcase\b|\bspring show\b|\bmusical\b|\bplay\b|\btalent show\b|\bassembly\b|\bbook fair\b|\bfood fair\b|\bpicture\b|\bperformance\b|\brecital\b/i;
    // 2026-11-12: PTO *events* are for families even though they carry Board/PTO —
    // movie/craft/family/game night, bingo, popsicles on the playground, trunk-or-
    // treat, carnival, a dance. PTO and School Board *meetings* still never badge.
    const familyPTOEvents = /\b(movie|craft|family|fun|game)\s+night\b|\bbingo\b|\bpopsicles\b|\btrunk.or.treat\b|\bcarnival\b|\bdance\b/i;
    // MU event types that are almost always family-friendly
    // 2026-10-27: `book fair` — the Scholastic Book Fair (Stayer Hall, Public
    // Event) is a kids' book fair; the keyword only lived in the PM list.
    const familyMUTypes = /family fun fest|arts smarts|kids.?\s*salsa|\bbook fair\b/i;
    // 2026-10-22: on MU a bare `festival` is an academic/arts series (Marimba
    // Festival, a film festival), not a kids' event — those carry `fun fest` /
    // `family` anyway. Derived from familyKeywords so the two lists can't drift;
    // Borough/VFW/Other sources keep honoring `festival`.
    const familyKeywordsMU = new RegExp(familyKeywords.source.replace('|\\bfestival\\b', ''), 'i');
    let famCount = 0;
    events.forEach(e => {
        const tags = e.tags || [];
        const src = tags[0] || '';
        const title = e.title || '';
        const titleLower = title.toLowerCase();
        const desc = (e.description || '').toLowerCase();
        const loc = (e.location || '').toLowerCase();
        const allText = titleLower + ' ' + desc;

        let isFamilyFriendly = false;

        // Respect pre-set kidFriendly for events that already declared themselves (e.g. Summer Camps, Athletic Camps)
        // 2026-09-03: Borough + Other added — the Event Candidates sheet's Family X
        // reaches Borough create-mode rows and PM Community / youth rows (tag 'Other')
        // via sync-candidates + the override consumers, and this allowlist was the
        // SECOND layer that silently discarded it (the first — the consumers dropping
        // it — was fixed the same day). Curated true always wins over keyword guessing.
        // 2026-10-19: Campus Life added — the §6b-2 lane (09-24) post-dated the 09-03
        // widening, so its Family X only survived when the description happened to
        // carry family keywords (ECHO Fall Into Reading did; the next row may not).
        if ((tags.includes('Summer Camp') || tags.includes('Athletic Camp') ||
             tags.includes('Summer Fun Series') || tags.includes('Alumni Event') ||
             tags.includes('Community') || tags.includes('Borough') || tags.includes('Other') ||
             tags.includes('Campus Life') || tags.includes('Manor')) && e.kidFriendly === true) {
            famCount++;
            return;
        }

        // Skip all sporting events (they're on the Sports page, not Events)
        if (tags.includes('Athletic Competitions') || tags.includes('Athletics') || tags.includes('Club Sports')) {
            e.kidFriendly = false;
            return;
        }

        // Clubs/Orgs — almost always for college students, NOT families
        // Only tag as family-friendly if description EXPLICITLY invites families with children
        if (src === 'Clubs/Orgs' || tags.includes('Clubs/Orgs')) {
            if (tags.includes('Club Sports')) { e.kidFriendly = false; return; }
            // 2026-10-22: a club MEETING is for members — "cards for children"
            // in the description (Letters of Love) is the cause, not the audience.
            if (/\bmeeting\b/i.test(titleLower)) { e.kidFriendly = false; return; }
            const clubFamilySignals = /\bfamilies with (children|kids)\b|\binvites?\s+(all\s+)?families\b|\bfor (kids|children)\b|\bbring your (kids|children)\b|\bchildren\s+ages?\s*[2-9]\s*[-–]\s*\d|\bkids?\s*(camp|day|workshop|class|event|welcome|invited|from the area)\b|\bhosting\s+kids\b|\byouth\s+(camp|workshop|event|day)\b/i;
            if (clubFamilySignals.test(desc)) {
                e.kidFriendly = true; famCount++;
            } else {
                e.kidFriendly = false;
            }
            return;
        }

        // Borough events → NOT family friendly (trash collection, meetings, etc.)
        if (src === 'Borough') {
            isFamilyFriendly = false;
        }
        // PM events — selective
        else if (src === 'PM') {
            if (tags.includes('Board/PTO') && !/\bmeeting\b/i.test(titleLower) && familyPTOEvents.test(titleLower)) {
                isFamilyFriendly = true;   // 2026-11-12: PTO Craft Night, PTO Movie Night, Popsicles with the PTO
            }
            else if (tags.includes('Board/PTO') || tags.includes('Meetings') || tags.includes('School Events') || tags.includes('Field Trips')) {
                isFamilyFriendly = false;
            }
            else if (notFamilyKeywords.test(titleLower)) {
                isFamilyFriendly = false;
            }
            else if (familyPMKeywords.test(titleLower)) {
                isFamilyFriendly = true;
            }
            else {
                isFamilyFriendly = false;
            }
        }
        // Phantom Power / bar events → NOT family friendly
        else if (tags.includes('Other') && tags.includes('Live Music')) {
            isFamilyFriendly = false;
        }
        // MU events — check title, description, event type, and venue
        else if (src === 'MU') {
            if (notFamilyMUKeywords.test(titleLower)) {
                isFamilyFriendly = false;
            }
            // Known family event types (Family Fun Fest, Arts Smarts, Kids' Salsa)
            else if (familyMUTypes.test(title)) {
                isFamilyFriendly = true;
            }
            // Check title keywords (MU list — no bare `festival`, 2026-10-22)
            else if (familyKeywordsMU.test(title)) {
                isFamilyFriendly = true;
            }
            // Check description for family-friendly signals
            else if (familyDescKeywords.test(desc)) {
                isFamilyFriendly = true;
            }
            // Ware Center events with playful/kids content in description
            else if (/ware|steinman/i.test(loc) && /\b(playful|imaginati|wonder|interactive|puppet|animation)\b/i.test(desc)) {
                isFamilyFriendly = true;
            }
        }
        // VFW events — check for open-to-public family events
        else if (tags.includes('VFW')) {
            // 2026-10-22: description signals too — Trunk or Treat's copy opens
            // "Family-friendly" and the title-only test missed it. The old
            // `open to the public` title test is gone: public ≠ kid-focused (fish fry).
            if (familyKeywords.test(title) || familyDescKeywords.test(desc)) {
                isFamilyFriendly = true;
            }
        }
        // Other sources — keyword match on title or description
        else if (familyKeywords.test(title) || familyDescKeywords.test(desc)) {
            isFamilyFriendly = true;
        }

        e.kidFriendly = isFamilyFriendly;
        if (isFamilyFriendly) famCount++;
    });
    console.log(`👨‍👩‍👧 Family-friendly tagged: ${famCount} of ${events.length} events`);

    // ===== INTEREST TAGGING (2026-11-12) =====
    // Cross-source interest keys for the /events chip row (step 3 of the
    // interests build): music, arts, crafts, food, causes, active, learn, civic,
    // greek, reshall. Taxonomy + signal tables live in scripts/interests.js.
    // Runs AFTER the family pass (Kids & Family stays on kidFriendly, not an
    // interest key) and BEFORE dedupe, which unions the arrays like benefits.
    // A curated non-empty `interests` on a row (camps.json / vfw.json / a future
    // sheet column) wins outright; athletics are never tagged. The keyword-only
    // samples below are the review surface — a wrong sample is a negative-list
    // fix in interests.js, not a scrape.js change.
    try {
        const ir = tagInterests(events);
        const parts = ir.keys.map(k => `${k} ${ir.counts[k]}`).join(' · ');
        console.log(`🏷️ Interests tagged: ${ir.tagged} of ${events.length} events (${ir.curated} curated) — ${parts}`);
        for (const k of ir.keys) {
            if (ir.samples[k].length) console.log(`   ${k} keyword-only sample: ${ir.samples[k].map(t => `"${t}"`).join(' · ')}`);
        }
    } catch (err) {
        console.log(`⚠️ Interest tagging error (non-fatal): ${err.message}`);
    }

    // ===== THE HUB — RECURRING FREE MEALS — RETIRED 2026-07-28 =====
    // Replaced outright by the place-specials pipeline (replacement
    // precedent, like cupboardHoursObject): the `the-hub` entry in
    // place-specials.json (eventTag "HUB", three recurringEvents items,
    // JD-style activeRanges + expandCount 60/expandDays 365) emits Tue/Thu
    // Free Lunch + French Toast Friday via the specials assembly below.
    // Hard-Rule-7 wiring: hub-all in lib/eventMatch.js + events.ics.php +
    // app.js. Directory row: slug `the-hub` (separate from the Campus
    // Cupboard row — two listings, one building).

    // ===== PENN MANOR SCORES FROM DISTRICT 3 POWER RANKINGS (2026-09-28) =====
    // powerranking.gimpsoftware.com is the PIAA District 3 power-ranking site: one static
    // per-team schedule file per sport (Schedules/Penn_Manor<Sport>.html, spaces → "_")
    // with every game as "YYYY-MM-DD H|A vs Opponent(3) W|L|T n-n", plus the ranking page
    // (<Sport>3Ranking.html) whose Penn Manor row carries the official W-L-T. This is the
    // qualifying record — it carries TIES and posts before MaxPreps (2026-09-28: Girls
    // Soccer feed 2-6 vs District 2-7-1; the 9/23 T 1-1 and 9/26 L 0-3 were absent from
    // MaxPreps). Score-fill ONLY — never creates rows; runs BEFORE MaxPreps/Hudl so the
    // precedence is D3 → MaxPreps → Hudl (both later blocks skip rows that already carry
    // gameResult). No page for Cross Country or Wrestling (MaxPreps stays their source).
    // ---- Penn Manor result carry-forward state (2026-12-08) ----
    // The three score blocks below record what they TRIED and what FAILED; pmResCarryRun()
    // then lends back last run's results for the failed ones (see pmResultCarry). Stamps
    // (resultLastGood in events-snapshot.json) are per District 3 sport / wrestling page /
    // Hudl. First run after the patch has no stamps: the previous snapshot's own time
    // stands in once, and is then written back so the 24h cap stays absolute.
    const pmRes = { d3Tried: new Set(), d3Failed: new Set(), d3All: false, d3NameFor: null,
                    pawTried: false, pawFailed: new Set(), pawAll: false, hudlFailed: false, hudlOk: false,
                    lastGood: {}, boot: null, carried: 0, bySource: {}, byKey: {} };
    try {
        const snap = JSON.parse(fs.readFileSync(path.join(__dirname, '../events-snapshot.json'), 'utf8'));
        if (snap && snap.resultLastGood && typeof snap.resultLastGood === 'object' && Object.keys(snap.resultLastGood).length) pmRes.lastGood = { ...snap.resultLastGood };
        else if (snap && snap.lastSnapshotAt) pmRes.boot = snap.lastSnapshotAt;
    } catch (_) { /* no snapshot yet -- nothing to carry from */ }
    // A row reused whole from the previous file (Penn Manor feed carry-forward) must not keep a stale flag.
    for (const ev of events) { if (ev && ev.resultCarried) delete ev.resultCarried; }
    const pmResFailedKey = (src, ev) => {
        const t = ev.tags || [];
        let key = '';
        if (src === 'D3') {
            const name = pmRes.d3NameFor ? pmRes.d3NameFor(ev) : '';
            if (name && (pmRes.d3All || pmRes.d3Failed.has(name))) key = 'D3:' + name;
        } else if (src === 'PAW') {
            const g = t.includes('Girls') ? 'Girls' : 'Boys';
            if (t.includes('Wrestling') && (pmRes.pawAll || pmRes.pawFailed.has(g))) key = 'PAW:' + g;
        } else if (src === 'Hudl') {
            if (pmRes.hudlFailed) key = 'Hudl';
        }
        if (key && !pmRes.lastGood[key] && pmRes.boot) pmRes.lastGood[key] = pmRes.boot;
        return key;
    };
    const pmResCarryRun = (only) => {
        try {
            const r = pmResultCarry(events, pmPrevLoad().prevEvents, pmResFailedKey, pmRes.lastGood, Date.now(), PM_CARRY_MAX_MS, only);
            pmRes.carried += r.carried;
            for (const [k, n] of Object.entries(r.bySource)) pmRes.bySource[k] = (pmRes.bySource[k] || 0) + n;
            for (const [k, n] of Object.entries(r.byKey)) pmRes.byKey[k] = (pmRes.byKey[k] || 0) + n;
            if (r.carried) console.log(`♻️ PM results: carried forward ${r.carried} result(s) from the last good run — ${Object.entries(r.byKey).map(([k, n]) => `${k} ×${n}`).join(', ')}`);
            if (r.stale) console.log(`♻️ PM results: ${r.stale} result(s) NOT carried — last good fetch is unknown or older than ${Math.round(PM_CARRY_MAX_MS / 3600000)}h (${PM_PAW_CARRY_DAYS} days for PA-Wrestling) for ${r.staleKeys.join(', ')}`);
        } catch (e) { console.log(`  ⚠️ PM result carry-forward error: ${e.message}`); }
    };

    try {
        const D3_BASE = 'https://powerranking.gimpsoftware.com/';
        // PM sport tag + gender tag -> D3 sport name (file & ranking page share it).
        const D3_SPORTS = [
            { sport: 'Football', gender: '', d3: 'Football' },
            { sport: 'Soccer', gender: 'Boys', d3: 'Soccer - Boys' }, { sport: 'Soccer', gender: 'Girls', d3: 'Soccer - Girls' },
            { sport: 'Field Hockey', gender: '', d3: 'Field Hockey' },
            { sport: 'Volleyball', gender: 'Girls', d3: 'Volleyball - Girls' }, { sport: 'Volleyball', gender: 'Boys', d3: 'Volleyball - Boys' },
            { sport: 'Tennis', gender: 'Girls', d3: 'Tennis - Girls' }, { sport: 'Tennis', gender: 'Boys', d3: 'Tennis - Boys' },
            { sport: 'Golf', gender: '', d3: 'Golf - Boys' },
            { sport: 'Basketball', gender: 'Boys', d3: 'Basketball - Boys' }, { sport: 'Basketball', gender: 'Girls', d3: 'Basketball - Girls' },
            { sport: 'Baseball', gender: '', d3: 'Baseball' }, { sport: 'Softball', gender: '', d3: 'Softball' },
            { sport: 'Lacrosse', gender: 'Boys', d3: 'Lacrosse - Boys' }, { sport: 'Lacrosse', gender: 'Girls', d3: 'Lacrosse - Girls' }
        ];
        const nowMs = Date.now();
        const isVarsityRow = ev => { const t = ev.tags || []; return t.includes('PM') && t.includes('Athletics') && !t.includes('JV') && !t.includes('Jr High'); };
        const rowGender = ev => { const t = ev.tags || []; return t.includes('Girls') ? 'Girls' : t.includes('Boys') ? 'Boys' : ''; };
        const rowSport = ev => (ev.tags || []).find(t => sportsList.includes(t)) || '';
        pmRes.d3NameFor = ev => { const s = rowSport(ev), g = rowGender(ev); const d = D3_SPORTS.find(x => x.sport === s && (!x.gender || x.gender === g)); return d ? d.d3 : ''; };   // 2026-12-08 result carry
        const oppNorm = s => String(s || '').toLowerCase().replace(/\(\d+\)/g, '').replace(/\b(high school|senior high school|senior|jr\/sr|junior|area|hs)\b/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim().split(' ')[0] || '';
        const stripHtml = h => String(h || '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ');
        // 2026-12-07: a sport is fetched for as long as it has a PLAYED game on the site (the
        // whole look-back window), or a game within the next 30 days. The old rule was "a game
        // within ±30 days" -- and because results are rebuilt from scratch every run, a sport
        // lost EVERY score 30 days after its last game: 97 scored Penn Manor games on 10-30,
        // 40 on 12-07 (soccer and tennis at zero). District 3 keeps each sport's file up after
        // the season, so the results are still there to read. A sport whose season has not
        // started is still skipped (no fetch, no "last season" line).
        const active = D3_SPORTS.filter(d => events.some(ev => { if (!(isVarsityRow(ev) && rowSport(ev) === d.sport && (!d.gender || rowGender(ev) === d.gender))) return false; const t = new Date(ev.date).getTime(); return t <= nowMs + 30 * 864e5; }));
        // First ET day the site holds a Penn Manor varsity row. District 3 games before it
        // cannot match anything (they slid out of the window), so they are not orphans and
        // that sport's record cannot be compared.
        const d3WindowStart = events.filter(isVarsityRow).reduce((a, ev) => { const day = deriveDayET(new Date(ev.date).getTime()); return !a || day < a ? day : a; }, '');
        if (active.length) {
            console.log(`📡 Fetching Penn Manor results from District 3 power rankings (${active.map(a => a.d3).join(', ')})...`);
            let d3Filled = 0; const d3Orphans = []; const d3Mismatch = [];
            for (const d of active) {
                const fileUrl = D3_BASE + 'Schedules/' + encodeURIComponent('Penn_Manor' + d.d3.replace(/ /g, '_') + '.html');
                const rankUrl = D3_BASE + 'Rankings/' + encodeURIComponent(d.d3 + '3Ranking.html');
                const ctrl = new AbortController(); const timer = setTimeout(() => ctrl.abort(), 10000);
                pmRes.d3Tried.add(d.d3);
                try {
                    const r = await fetch(fileUrl, { headers: baseHeaders, signal: ctrl.signal });
                    if (!r.ok) {
                        console.log(`  ⚠️ D3 ${d.d3}: HTTP ${r.status} on schedule file`);
                        // 2026-12-07: a 404 is the standing "no schedule file" (Golf - Boys); anything else is a miss.
                        if (r.status !== 404) { recordMiss('district3', 'District 3 results', d.d3 + ': HTTP ' + r.status, { partial: true }); pmRes.d3Failed.add(d.d3); }
                        continue;
                    }
                    const text = stripHtml(await r.text());
                    // "2026-09-23 A vs Cedar Crest(3) T 1-1"  (upcoming rows read "0-0" with no letter)
                    const games = [...text.matchAll(/(\d{4}-\d{2}-\d{2})\s+([HAN])\s+(?:vs|at)\s+(.+?)\s+([WLT])\s+(\d+)\s*-\s*(\d+)\b/g)]
                        .map(m => ({ date: m[1], ha: m[2], opp: m[3].trim(), result: m[4], score: `${m[5]}-${m[6]}` }));
                    if (!games.length) {
                        console.log(`  ⚠️ D3 ${d.d3}: 0 played games parsed — first 200 chars: ${text.slice(0, 200)}`);
                        // 2026-12-08: a real schedule file always carries dated rows, played or not ("2026-12-08 A vs
                        // Exeter Township(3) 0-0"). None at all = not the file (the "One moment, please..." wall).
                        if (!/\d{4}-\d{2}-\d{2}\s+[HAN]\s+(?:vs|at)\s/.test(text)) { pmRes.d3Failed.add(d.d3); recordMiss('district3', 'District 3 results', d.d3 + ': no schedule rows in the answer (challenge page?)', { partial: true }); }
                        continue;
                    }
                    // Stale-season guard (2026-11-04): the D3 site keeps LAST season's
                    // schedule file + ranking row until this season's first result
                    // posts (Boys Basketball: 22 games, all 2025-12..2026-03, "rows
                    // 0-0-0 vs District 5-17-0" a month before the Dec 1 opener).
                    // Row matching below is ±30d-gated anyway, so nothing was ever
                    // stamped — this only silences the orphan + mismatch canaries.
                    const d3Newest = games.reduce((a, g) => (g.date > a ? g.date : a), '');
                    if (nowMs - Date.parse(d3Newest + 'T12:00:00Z') > 120 * 864e5) {
                        console.log(`  ℹ️ D3 ${d.d3}: schedule file still shows last season (newest game ${d3Newest}) — skipped until this season's first result posts`);
                        continue;
                    }
                    let sportFilled = 0;
                    for (const g of games) {
                        const rows = events.filter(ev => isVarsityRow(ev) && rowSport(ev) === d.sport && (!d.gender || rowGender(ev) === d.gender) && deriveDayET(new Date(ev.date).getTime()) === g.date);
                        let hit = rows.length === 1 ? rows[0] : rows.find(ev => { const t = (ev.title || '').toLowerCase(); const o = oppNorm(g.opp); return o && t.includes(o); });
                        if (!hit) { if (!d3WindowStart || g.date >= d3WindowStart) d3Orphans.push(`${d.d3} ${g.date} ${g.ha} vs ${g.opp} ${g.result} ${g.score}`); continue; }
                        if (hit.gameResult !== g.result || hit.gameScore !== g.score) { hit.gameResult = g.result; hit.gameScore = g.score; hit.scoreSource = 'D3'; sportFilled++; }
                    }
                    d3Filled += sportFilled;
                    console.log(`  ✅ D3 ${d.d3}: ${games.length} played game(s) on file, ${sportFilled} row(s) set/corrected`);
                    // Record canary from the ranking page (Penn Manor row: W- / L- / T cells).
                    try {
                        const rr = await fetch(rankUrl, { headers: baseHeaders, signal: ctrl.signal });
                        if (rr.ok && !(d3WindowStart && games.some(g => g.date < d3WindowStart))) {
                            const rh = await rr.text();
                            const mm = rh.match(/showPos\(event,'Penn Manor'\)[\s\S]*?<td[^>]*>\s*(\d+)-\s*<\/td><td[^>]*>\s*(\d+)-\s*<\/td><td[^>]*>\s*(\d+)\s*<\/td>/);
                            if (mm) {
                                const pub = { w: +mm[1], l: +mm[2], t: +mm[3] };
                                const tally = { w: 0, l: 0, t: 0 };
                                events.forEach(ev => { if (isVarsityRow(ev) && rowSport(ev) === d.sport && (!d.gender || rowGender(ev) === d.gender) && ev.gameResult) { if (ev.gameResult === 'W') tally.w++; else if (ev.gameResult === 'L') tally.l++; else if (ev.gameResult === 'T') tally.t++; } });
                                if (tally.w !== pub.w || tally.l !== pub.l || tally.t !== pub.t) d3Mismatch.push(`${d.d3}: rows ${tally.w}-${tally.l}-${tally.t} vs District ${pub.w}-${pub.l}-${pub.t}`);
                            }
                        }
                    } catch (_) { /* canary only */ }
                } catch (e) {
                    console.log(`  ⚠️ D3 ${d.d3}: ${e.name === 'AbortError' ? 'timeout after 10s' : e.message}`);
                    recordMiss('district3', 'District 3 results', d.d3 + ': ' + (e.name === 'AbortError' ? 'timeout after 10s' : e.message), { partial: true });
                    pmRes.d3Failed.add(d.d3);
                } finally { clearTimeout(timer); }
            }
            console.log(`🏆 D3 results applied: ${d3Filled} game(s) across ${active.length} sport(s)`);
            if (d3Orphans.length) { console.log(`  ⚠️ D3 game(s) with no matching TEC varsity row (feed gap or opponent spelling):`); d3Orphans.forEach(o => console.log(`     • ${o}`)); }
            if (d3Mismatch.length) { console.log(`  ⚠️ PM record mismatch (rows vs District 3):`); d3Mismatch.forEach(o => console.log(`     • ${o}`)); }
            else if (d3Filled === 0) console.log(`  ⚠️ D3: 0 games parsed across all sports (challenge page or feed change?) — records check skipped; MaxPreps/Hudl fill scores this run`);   // 2026-10-07: the 17:45Z "One moment, please" wall printed a vacuous ✓
            else console.log(`  ✓ PM records match District 3 for every active sport`);
        }
    } catch (e) { console.log(`  ⚠️ District 3 results error: ${e.message}`); recordMiss('district3', 'District 3 results', e); pmRes.d3All = true; }

    // ===== PENN MANOR WRESTLING FROM PA-WRESTLING.COM (2026-12-07) =====
    // District 3 publishes no wrestling file and MaxPreps refuses the build, so wrestling
    // rows had no results at all. pa-wrestling.com keeps one schedule page per team:
    //   https://www.pa-wrestling.com/hs/teams/pennmanor/schedule.htm        (boys)
    //   https://www.pa-wrestling.com/hs-girls/teams/pennmanor/schedule.htm  (girls)
    // Each <tr> of table.listingTable is one event. The third cell is the result:
    //   <a href="tournament_stats.htm?id=7494">6th place</a>   tournament -> PLACEMENT
    //   <a href="dual_meet_stats.htm?id=92910">L 36-29</a>     dual meet  -> W/L + score
    //   7:00 pm / TBA / details                                 not wrestled yet
    // TRAP: the little "L" / "P" / "PS" boxes beside a name are League / Pooled /
    // Post-season tags (div.tagBase), NOT a loss -- they are stripped before reading.
    // A row with an empty date cell is one dual inside a duals tournament and inherits
    // the day(s) of the row above it. Dates carry no year; the page header names the
    // season ("2026-2027 Varsity Schedule"): Aug-Dec = first year, Jan-Jul = second.
    // Score-fill ONLY, never creates rows. Runs before MaxPreps and Hudl (both skip rows
    // that already carry gameResult); the Comets-first score pass below reorders a loss.
    // A tournament sets `placement` / `placementEvent` / `placementLink` and NO
    // gameResult, so it never counts in a W-L record.
    try {
        const pawNowMs = Date.now();
        const pawIsRow = (ev, gender) => { const t = ev.tags || []; return t.includes('PM') && t.includes('Athletics') && t.includes('Wrestling') && t.includes(gender) && !t.includes('JV') && !t.includes('Jr High'); };
        const pawInSeason = events.some(ev => (pawIsRow(ev, 'Boys') || pawIsRow(ev, 'Girls')) && new Date(ev.date).getTime() - pawNowMs <= 45 * 864e5);   // 2026-12-08: was ±45 days -- every placement would have vanished 6 weeks after the season
        if (pawInSeason) {
            console.log('📡 Fetching Penn Manor wrestling results from PA-Wrestling.com...');
            // 2026-12-07: Cloudflare answers 403 to GitHub's build servers, so the page is
            // fetched by score-relay.php on millersville.app (DreamHost gets a 200). `base`
            // stays the real address -- it is only used to build the results links.
            const PAW_RELAY = 'https://millersville.app/score-relay.php?k=';
            const PAW_TEAMS = [
                { gender: 'Boys', key: 'paw-boys', base: 'https://www.pa-wrestling.com/hs/teams/pennmanor/' },
                { gender: 'Girls', key: 'paw-girls', base: 'https://www.pa-wrestling.com/hs-girls/teams/pennmanor/' }
            ];
            const pawFails = [];
            const PAW_MON = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
            const pawTxt = h => String(h || '').replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;|&#160;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
            const pawCompact = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
            const pawHasOpp = ev => /\s(?:vs\.?|@|at)\s/i.test(ev.title || '');
            // Pure parser: page html -> { season, rows[] } or null when the table is gone.
            const pawParse = (html) => {
                const tbl = /<table[^>]*class="listingTable"[\s\S]*?<\/table>/i.exec(html);
                const season = /(\d{4})-(\d{4})\s+Varsity Schedule/i.exec(html);
                if (!tbl || !season) return null;
                const y1 = +season[1], y2 = +season[2];
                const rows = [];
                let prevDays = [];
                for (const tr of tbl[0].split(/<tr\b[^>]*>/i).slice(1)) {
                    const tds = [...tr.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map(m => m[1]);
                    if (tds.length < 3) continue;   // header row (<th>) or stray markup
                    const days = [];
                    for (const part of tds[0].split(/<br\s*\/?>/i)) {
                        const dm = /([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2})\s*$/.exec(pawTxt(part));
                        const mon = dm && PAW_MON[dm[1].toLowerCase()];
                        if (mon) days.push(`${mon >= 8 ? y1 : y2}-${String(mon).padStart(2, '0')}-${String(+dm[2]).padStart(2, '0')}`);
                    }
                    const sub = days.length === 0;          // a dual inside the tournament row above
                    if (!sub) prevDays = days;
                    // Name: drop the mobile duplicate of the result and the L / P / PS tag boxes,
                    // then keep what stands before the first line break or small-print line.
                    const nameHtml = tds[1].replace(/<div class="mobile"[\s\S]*?<\/div>/gi, ' ').replace(/<div class="tagBase[^"]*"[^>]*>[\s\S]*?<\/div>/gi, ' ');
                    const rawName = pawTxt(nameHtml.split(/<br\s*\/?>|<font\b/i)[0]);
                    const name = rawName.replace(/^(?:at|vs\.?)\s+/i, '').trim();
                    const link = /<a\s+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(tds[2]);
                    const cell = pawTxt(tds[2]);
                    const place = /^(\d{1,3}(?:st|nd|rd|th))\s+place$/i.exec(cell);
                    const dual = /^([WLT])\s+(\d{1,3})\s*-\s*(\d{1,3})$/.exec(cell);
                    const pending = !cell || /^details$/i.test(cell) || /^(?:(?:\d{1,2}:\d{2}\s*[ap]m|TBA)\s*)+$/i.test(cell);
                    rows.push({
                        days: sub ? prevDays.slice() : days, sub, name, cell,
                        href: link ? link[1] : '',
                        kind: place ? 'placement' : dual ? 'dual' : pending ? 'pending' : 'unknown',
                        placement: place ? place[1].toLowerCase() + ' place' : '',
                        result: dual ? dual[1] : '', score: dual ? `${dual[2]}-${dual[3]}` : ''
                    });
                }
                return { season: `${y1}-${y2}`, rows };
            };
            // ---- pa-wrestling.json (2026-12-11): the two schedule pages as rows, read in a browser by
            // the weekly Cowork task. Used ONLY when the relay cannot supply a team's page, and only
            // while its "updated" stamp is at most PAW_FILE_MAX_DAYS old. Rows take the same shape
            // pawParse() returns; the result column is classified by the same three patterns.
            const PAW_FILE_MAX_DAYS = 10;
            let pawFileCache;
            const pawFromFile = (gender) => {
                if (pawFileCache === undefined) {
                    pawFileCache = null;
                    try {
                        const j = JSON.parse(fs.readFileSync(path.join(__dirname, '../pa-wrestling.json'), 'utf8').replace(/^\uFEFF/, ''));
                        const age = Date.now() - new Date(j.updated).getTime();
                        if (age >= -864e5 && age <= PAW_FILE_MAX_DAYS * 864e5) pawFileCache = j;
                        else console.log(`  ⚠️ pa-wrestling.json: "updated" (${j.updated}) is missing or more than ${PAW_FILE_MAX_DAYS} days old -- not used`);
                    } catch (e) { if (e.code !== 'ENOENT') console.log('  ⚠️ pa-wrestling.json: not readable -- ' + e.message); }
                }
                const t = pawFileCache && pawFileCache.teams && pawFileCache.teams[gender];
                if (!t || !Array.isArray(t.rows)) return null;
                const rows = [];
                for (const r of t.rows) {
                    const days = (Array.isArray(r && r.days) ? r.days : []).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d));
                    const name = String((r && r.name) || '').replace(/^(?:at|vs\.?)\s+/i, '').trim();
                    if (!days.length || !name) continue;
                    const cell = String(r.cell || '').replace(/\s+/g, ' ').trim();
                    const place = /^(\d{1,3}(?:st|nd|rd|th))\s+place$/i.exec(cell);
                    const dual = /^([WLT])\s+(\d{1,3})\s*-\s*(\d{1,3})$/.exec(cell);
                    const pending = !cell || /^details$/i.test(cell) || /^(?:(?:\d{1,2}:\d{2}\s*[ap]m|TBA)\s*)+$/i.test(cell);
                    rows.push({
                        days, sub: r.sub === true, name, cell,
                        href: /^[a-z_]+\.htm\?id=\d+$/i.test(r.href || '') ? r.href : '',
                        kind: place ? 'placement' : dual ? 'dual' : pending ? 'pending' : 'unknown',
                        placement: place ? place[1].toLowerCase() + ' place' : '',
                        result: dual ? dual[1] : '', score: dual ? `${dual[2]}-${dual[3]}` : ''
                    });
                }
                return rows.length ? { season: String(t.season || 'file'), rows, updated: String(pawFileCache.updated) } : null;
            };
            // 2026-12-11: the district lists some events twice (same title, same start); the
            // exact-duplicate pass only removes the copy later. Count such twins as ONE row here.
            const pawCands = (gender, day) => {
                const seen = new Set();
                return events.filter(ev => {
                    if (!pawIsRow(ev, gender) || deriveDayET(new Date(ev.date).getTime()) !== day) return false;
                    const k = ev.title + '|' + ev.date;
                    if (seen.has(k)) return false;
                    seen.add(k);
                    return true;
                });
            };
            let pawPlaced = 0, pawDuals = 0;
            const pawNotes = [];
            for (const team of PAW_TEAMS) {
                try {
                    // 2026-12-11: a thrown fetch (timeout, DNS) is handled like an HTTP error so the
                    // pa-wrestling.json fallback below covers it too.
                    const res = await fetch(PAW_RELAY + team.key, { headers: baseHeaders, signal: AbortSignal.timeout(30000) })
                        .catch(e => ({ ok: false, status: 0, headers: { get: () => null }, pawErr: e.name === 'TimeoutError' || e.name === 'AbortError' ? 'timeout after 30s' : e.message }));
                    if (!res.ok) {
                        // 404 = score-relay.php is not deployed yet; 502 = the relay could not get the page.
                        const up = res.headers.get('x-relay-upstream');
                        const why = res.pawErr ? 'relay ' + res.pawErr : 'relay HTTP ' + res.status + (up ? ' (pa-wrestling.com answered ' + up + ')' : res.status === 404 ? ' (score-relay.php not on the site yet)' : '');
                        console.log(`  ⚠️ PA-Wrestling ${team.gender}: ${why}`);
                        pawFails.push(team.gender + ': ' + why);
                    }
                    const pawSource = res.headers.get('x-relay-source') || '?';
                    if (pawSource === 'stale') console.log(`  ♻️ PA-Wrestling ${team.gender}: relay served its last good copy (${Math.round((+res.headers.get('x-relay-age') || 0) / 60)} min old)`);
                    let parsed = res.ok ? pawParse(await res.text()) : null;
                    if (!parsed || !parsed.rows.length) {
                        if (res.ok) {
                            console.log(`  ⚠️ PA-Wrestling ${team.gender}: schedule table not found or empty -- page markup changed?`);
                            pawFails.push(team.gender + ': schedule table not found');
                        }
                        // 2026-12-11: the browser-read copy (pa-wrestling.json). The miss stays recorded
                        // above, so a result the file lacks is still carried from the last good run.
                        parsed = pawFromFile(team.gender);
                        if (!parsed) continue;
                        console.log(`  📄 PA-Wrestling ${team.gender}: relay failed - using pa-wrestling.json (updated ${parsed.updated}, ${parsed.rows.length} rows)`);
                    }
                    let tPlaced = 0, tDuals = 0, tNamed = 0;
                    for (const r of parsed.rows) {
                        const label = `${team.gender} ${r.days.join('/') || '?'} ${r.name}`;
                        if (r.kind === 'unknown') { pawNotes.push(`${label}: result cell not understood ("${r.cell.slice(0, 60)}")`); continue; }
                        if (r.kind === 'pending') {
                            // 2026-12-11: an UPCOMING tournament gives the site row its name
                            // (placementEvent) before any placement exists. Only when the site row
                            // is a folded tournament, or the page's entry runs several days or is
                            // named like an event -- and never when the name is just the opponent.
                            if (r.sub || !r.name) continue;
                            const nm = pawCompact(r.name);
                            const eventish = r.days.length > 1 || /\b(?:tournament|classic|duals|invitational|invite|brawl|mayhem|championships?|open|memorial|bash|clash|challenge|showdown|rumble)\b/i.test(r.name);
                            for (const day of r.days) {
                                const cands = pawCands(team.gender, day);
                                const hit = cands.length === 1 ? cands[0] : null;
                                if (!hit || hit.placementEvent || hit.gameResult) continue;
                                if (!hit.tournament && (!eventish || pawCompact(hit.title).includes(nm))) continue;
                                hit.placementEvent = r.name;
                                tNamed++;
                                if (hit.tournament) {
                                    // the JV half of the same home tournament takes the name too
                                    for (const jv of events) {
                                        const jt = jv.tags || [];
                                        if (jv.tournament && !jv.placementEvent && jt.includes('PM') && jt.includes('Wrestling') && jt.includes('JV') && jt.includes(team.gender) && jv.location === hit.location && deriveDayET(new Date(jv.date).getTime()) === day) jv.placementEvent = r.name;
                                    }
                                }
                            }
                            continue;
                        }
                        const link = r.href ? new URL(r.href, team.base).href : '';
                        if (r.kind === 'placement') {
                            // Every day of the tournament gets the placement. A day with several
                            // rows (Penn Manor lists its own tournament once per visiting school)
                            // takes it on the one row that names no opponent.
                            let hitAny = false;
                            for (const day of r.days) {
                                const cands = pawCands(team.gender, day);
                                const generic = cands.filter(ev => !pawHasOpp(ev));
                                const hit = cands.length === 1 ? cands[0] : generic.length === 1 ? generic[0] : null;
                                if (!hit) continue;
                                hitAny = true;
                                hit.placement = r.placement; hit.placementEvent = r.name; if (link) hit.placementLink = link;
                                tPlaced++;
                                // 2026-12-16: the JV half of the same home tournament keeps its NAME once
                                // the tournament has a placement (name only - a JV placement is not known).
                                // Before this the name was set only while the tournament was upcoming, so
                                // afterwards every run borrowed it back and counted it as a carried result.
                                if (hit.tournament) {
                                    for (const jv of events) {
                                        const jt = jv.tags || [];
                                        if (jv.tournament && !jv.placementEvent && jt.includes('PM') && jt.includes('Wrestling') && jt.includes('JV') && jt.includes(team.gender) && jv.location === hit.location && deriveDayET(new Date(jv.date).getTime()) === day) jv.placementEvent = r.name;
                                    }
                                }
                            }
                            if (!hitAny) pawNotes.push(`${label} (${r.placement}): no single site row on those day(s)`);
                        } else {
                            let hit = null;
                            for (const day of r.days) {
                                const cands = pawCands(team.gender, day);
                                const opp = pawCompact(r.name);
                                hit = (opp && cands.find(ev => pawCompact(ev.title).includes(opp))) || (!r.sub && cands.length === 1 ? cands[0] : null);
                                if (hit) break;
                            }
                            if (!hit) { pawNotes.push(`${label} (${r.result} ${r.score}): no matching site row`); continue; }
                            hit.gameResult = r.result; hit.gameScore = r.score; hit.scoreSource = 'PAW';
                            tDuals++;
                        }
                    }
                    // 2026-12-11: copy what was just set onto each identical twin, so it survives
                    // whichever copy the exact-duplicate pass keeps.
                    for (const ev of events) {
                        if (!pawIsRow(ev, team.gender) || !(ev.placementEvent || ev.placement || ev.scoreSource === 'PAW')) continue;
                        for (const tw of events) {
                            if (tw === ev || tw.title !== ev.title || tw.date !== ev.date || !pawIsRow(tw, team.gender)) continue;
                            for (const f of PM_RESULT_FIELDS) { if (ev[f] && !tw[f]) tw[f] = ev[f]; }
                        }
                    }
                    pawPlaced += tPlaced; pawDuals += tDuals;
                    if (tNamed) console.log(`  🏷 PA-Wrestling ${team.gender}: ${tNamed} upcoming tournament day(s) named`);
                    console.log(`  ✅ PA-Wrestling ${team.gender} (${parsed.season}): ${parsed.rows.length} event(s) on page, ${tDuals} dual result(s), ${tPlaced} row(s) given a tournament placement`);
                } catch (e) {
                    const why = e.name === 'TimeoutError' || e.name === 'AbortError' ? 'timeout after 15s' : e.message;
                    console.log(`  ⚠️ PA-Wrestling ${team.gender}: ${why}`);
                    pawFails.push(team.gender + ': ' + why);
                }
            }
            pmRes.pawTried = true; for (const f of pawFails) pmRes.pawFailed.add(String(f).split(':')[0]);   // 2026-12-08 result carry
            // One miss per run: a full miss when BOTH pages failed, partial when one did.
            if (pawFails.length) recordMiss('paWrestling', 'PA-Wrestling (Penn Manor wrestling)', pawFails.join(' | '), { partial: pawFails.length < PAW_TEAMS.length });
            console.log(`🤼 PA-Wrestling applied: ${pawDuals} dual result(s), ${pawPlaced} placement row(s)`);
            if (pawNotes.length) { console.log('  ℹ️ PA-Wrestling rows not applied:'); pawNotes.forEach(n => console.log(`     • ${n}`)); }
        }
    } catch (e) { console.log(`  ⚠️ PA-Wrestling error: ${e.message}`); recordMiss('paWrestling', 'PA-Wrestling (Penn Manor wrestling)', e); pmRes.pawAll = true; }
    // Result carry, pass 1 (2026-12-08): District 3 and wrestling results whose source failed
    // this run. Runs BEFORE Hudl so a carried District 3 score is not replaced by Hudl's.
    pmResCarryRun(['D3', 'PAW']);

    // ===== PENN MANOR SCORES FROM MAXPREPS =====
    // RETIRED 2026-12-07 (Adam's go). MaxPreps answers HTTP 403 to GitHub's build servers
    // AND to DreamHost (relay-probe.php), browser headers or not, so there is no hosted
    // way to read it: 18 refused requests every build and a permanent Source Misses line.
    // District 3 covers the team sports, PA-Wrestling covers wrestling, Hudl fills gaps.
    // The block is kept dormant: set MAXPREPS_ENABLED to true to try it again.
    const MAXPREPS_ENABLED = false;
    if (!MAXPREPS_ENABLED) {
        console.log('⏸ MaxPreps: fetch retired 2026-12-07 (refuses GitHub and DreamHost) -- District 3, PA-Wrestling and Hudl supply Penn Manor scores');
    } else try {
        console.log("📡 Fetching Penn Manor scores from MaxPreps...");
        // Expanded list — MaxPreps URLs that may return 404 (out-of-season or missing team)
        // are handled gracefully by the fetch block below, which logs a warning and skips.
        // We err on the side of over-requesting so that in-season sports are always covered
        // regardless of the time of year.
        const maxPrepsSports = [
            { url: 'https://www.maxpreps.com/pa/millersville/penn-manor-comets/baseball/schedule/', sport: 'Baseball', gender: 'Boys' },
            { url: 'https://www.maxpreps.com/pa/millersville/penn-manor-comets/softball/schedule/', sport: 'Softball', gender: 'Girls' },
            { url: 'https://www.maxpreps.com/pa/millersville/penn-manor-comets/lacrosse/schedule/', sport: 'Lacrosse', gender: 'Boys' },
            { url: 'https://www.maxpreps.com/pa/millersville/penn-manor-comets/lacrosse/girls/schedule/', sport: 'Lacrosse', gender: 'Girls' },
            { url: 'https://www.maxpreps.com/pa/millersville/penn-manor-comets/volleyball/boys/schedule/', sport: 'Volleyball', gender: 'Boys' },
            { url: 'https://www.maxpreps.com/pa/millersville/penn-manor-comets/volleyball/schedule/', sport: 'Volleyball', gender: 'Girls' },
            { url: 'https://www.maxpreps.com/pa/millersville/penn-manor-comets/tennis/schedule/', sport: 'Tennis', gender: 'Boys' },
            { url: 'https://www.maxpreps.com/pa/millersville/penn-manor-comets/tennis/girls/schedule/', sport: 'Tennis', gender: 'Girls' },
            { url: 'https://www.maxpreps.com/pa/millersville/penn-manor-comets/soccer/schedule/', sport: 'Soccer', gender: 'Boys' },
            { url: 'https://www.maxpreps.com/pa/millersville/penn-manor-comets/soccer/girls/schedule/', sport: 'Soccer', gender: 'Girls' },
            { url: 'https://www.maxpreps.com/pa/millersville/penn-manor-comets/football/schedule/', sport: 'Football', gender: 'Boys' },
            { url: 'https://www.maxpreps.com/pa/millersville/penn-manor-comets/basketball/schedule/', sport: 'Basketball', gender: 'Boys' },
            { url: 'https://www.maxpreps.com/pa/millersville/penn-manor-comets/basketball/girls/schedule/', sport: 'Basketball', gender: 'Girls' },
            { url: 'https://www.maxpreps.com/pa/millersville/penn-manor-comets/field-hockey/schedule/', sport: 'Field Hockey', gender: 'Girls' },
            { url: 'https://www.maxpreps.com/pa/millersville/penn-manor-comets/wrestling/schedule/', sport: 'Wrestling', gender: 'Boys' },
            { url: 'https://www.maxpreps.com/pa/millersville/penn-manor-comets/golf/schedule/', sport: 'Golf', gender: 'Boys' },
            // Cross Country and Swimming intentionally OMITTED — Penn Manor
            // doesn't run varsity teams in those sports on MaxPreps. The
            // school's MaxPreps team page lists Baseball, Basketball, Football,
            // Golf, Lacrosse, Soccer, Tennis, Track & Field, Volleyball,
            // Wrestling for boys (and the equivalent girls set). Hitting the
            // CC/Swimming URLs returned HTTP 500 every cron — MaxPreps'
            // misleading way of saying "no team here" — and produced log
            // noise for data that was never going to appear. Dropped 2026-05-06.
            // If Penn Manor adds these teams later, MaxPreps will provide a
            // page at /cross-country/schedule/ and /swimming/schedule/ and
            // we can re-add the entries here.
            { url: 'https://www.maxpreps.com/pa/millersville/penn-manor-comets/track-field/schedule/', sport: 'Track', gender: 'Boys' },
            { url: 'https://www.maxpreps.com/pa/millersville/penn-manor-comets/track-field/girls/schedule/', sport: 'Track', gender: 'Girls' },
        ];

        let pmScoreCount = 0;
        const pmScores = [];
        // 2026-12-07: MaxPreps answered HTTP 403 to all 18 pages from the build while
        // the same URLs served normally elsewhere. The request carried only an old
        // Chrome 120 User-Agent, so send what a current browser sends on a page load
        // (no Sec-Fetch-* here: Node's fetch always sends its own sec-fetch-mode).
        // If the 403s continue the block is on the runner's address, not the headers.
        // Refusals are tallied into ONE summary line (the old code printed 18) that
        // names the wall, and a refused sweep is recorded as a source miss -- the
        // per-page `continue` never reached the catch below, so the status page's
        // Source Misses card could not see it. 404 = no team page / out of season
        // (expected) and is not a miss.
        const mpHeaders = {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
            'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
            'Accept-Language': 'en-US,en;q=0.9',
            'Cache-Control': 'no-cache',
            'Pragma': 'no-cache',
            'Upgrade-Insecure-Requests': '1',
            'sec-ch-ua': '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
            'sec-ch-ua-mobile': '?0',
            'sec-ch-ua-platform': '"Windows"'
        };
        let mpServed = 0; const mpRefused = {}; let mpWall = '';

        for (const mp of maxPrepsSports) {
            try {
                const res = await fetch(mp.url, { headers: mpHeaders, signal: AbortSignal.timeout(10000) });
                if (!res.ok) {
                    const mpCode = 'HTTP ' + res.status;
                    mpRefused[mpCode] = (mpRefused[mpCode] || 0) + 1;
                    if (!mpWall && res.status !== 404) {
                        // Name the wall once: which server answered and how the page opens.
                        const mpBody = await res.text().catch(() => '');
                        const mpBits = ['server=' + (res.headers.get('server') || '?')];
                        if (res.headers.get('cf-mitigated')) mpBits.push('cf-mitigated=' + res.headers.get('cf-mitigated'));
                        if (res.headers.get('cf-ray')) mpBits.push('cf-ray present');
                        if (res.headers.get('x-datadome') || /datadome/i.test(res.headers.get('set-cookie') || '')) mpBits.push('datadome');
                        mpBits.push('body: "' + mpBody.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160) + '"');
                        mpWall = mpBits.join(' · ');
                    }
                    continue;
                }
                mpServed++;
                const html = await res.text();

                // MaxPreps renders schedule as HTML table or markdown-like content
                // Results appear as: "W 3-0" or "L 1-3" near dates like "3/20" or "4/2"
                // Strategy: extract all text, find date+result pairs
                
                // Strip HTML tags to get clean text
                const text = html.replace(/<[^>]+>/g, ' ').replace(/&[a-z]+;/g, ' ').replace(/\s+/g, ' ');
                
                // Find all results: date followed eventually by W/L + score
                // Pattern: "3/20" ... "L 3-0" or "W 3-0"
                const allResults = [...text.matchAll(/(\d{1,2})\/(\d{1,2})\s+[^]*?([WLT])\s+(\d+-\d+)/g)];
                
                // That greedy regex won't work well. Use a different approach:
                // Split text into chunks around W/L results, then look backwards for the date
                const resultMatches = [...text.matchAll(/\b([WLT])\s+(\d{1,2}-\d{1,2})\b/g)];
                
                for (const rm of resultMatches) {
                    const result = rm[1];
                    const score = rm[2];
                    const beforeText = text.substring(Math.max(0, rm.index - 200), rm.index);
                    
                    // Find the closest date before this result
                    const dateMatches = [...beforeText.matchAll(/\b(\d{1,2})\/(\d{1,2})\b/g)];
                    if (dateMatches.length === 0) continue;
                    
                    const lastDate = dateMatches[dateMatches.length - 1];
                    const m = parseInt(lastDate[1]);
                    const d = parseInt(lastDate[2]);
                    if (m < 1 || m > 12 || d < 1 || d > 31) continue;
                    
                    // Determine year
                    let gameYear = today.getFullYear();
                    if (m >= 8 && today.getMonth() < 6) gameYear--;
                    
                    const gameDate = `${gameYear}-${String(m).padStart(2,'0')}-${String(d).padStart(2,'0')}`;
                    
                    // Avoid duplicate entries for same date+sport
                    if (pmScores.some(s => s.date === gameDate && s.sport === mp.sport && s.gender === mp.gender)) continue;
                    
                    pmScores.push({ date: gameDate, sport: mp.sport, gender: mp.gender, result, score });
                }
                
                const sportScores = pmScores.filter(s => s.sport === mp.sport && s.gender === mp.gender);
                if (sportScores.length > 0) {
                    console.log(`  ✅ ${mp.gender} ${mp.sport}: ${sportScores.length} results`);
                    sportScores.forEach(s => console.log(`     ${s.date}: ${s.result} ${s.score}`));
                }
            } catch (e) {
                console.log(`  ⚠️ ${mp.gender} ${mp.sport}: ${e.message}`);
                mpRefused['no response'] = (mpRefused['no response'] || 0) + 1;
            }
        }
        // One line for every page MaxPreps did not serve this run, and a source miss
        // when any of them was a real refusal (anything but a 404).
        const mpRefusedList = Object.entries(mpRefused);
        if (mpRefusedList.length) {
            const mpTally = mpRefusedList.map(([k, n]) => `${k} ×${n}`).join(', ');
            const mpNotServed = mpRefusedList.reduce((a, [, n]) => a + n, 0);
            const mpRealMisses = mpRefusedList.filter(([k]) => k !== 'HTTP 404').reduce((a, [, n]) => a + n, 0);
            console.log(`  ⚠️ MaxPreps: ${mpNotServed} of ${maxPrepsSports.length} page(s) not served (${mpTally}) · ${mpServed} served${mpWall ? ' · ' + mpWall : ''}`);
            if (mpRealMisses) recordMiss('maxPreps', 'MaxPreps scores', `${mpRealMisses} of ${maxPrepsSports.length} pages refused (${mpTally})`, { partial: mpServed > 0 });
        } else {
            console.log(`  ✓ MaxPreps: all ${maxPrepsSports.length} page(s) served`);
        }

        // Match scores to PM events
        if (pmScores.length > 0) {
            console.log(`  📊 Total MaxPreps results found: ${pmScores.length}`);
            for (const ev of events) {
                const tags = ev.tags || [];
                if (!tags.includes('PM') || !tags.includes('Athletics')) continue;
                if (ev.gameResult) continue;
                // MaxPreps only tracks varsity — skip JV and Jr High
                if (tags.includes('JV') || tags.includes('Jr High')) continue;
                
                const evDate = ev.date.substring(0, 10);
                const evTitle = (ev.title || '').toLowerCase();
                
                for (const sc of pmScores) {
                    if (sc.date !== evDate) continue;
                    
                    const sportLower = sc.sport.toLowerCase();
                    const titleHasSport = evTitle.includes(sportLower) || 
                                          (sportLower === 'football' && evTitle.includes('football')) ||
                                          (sportLower === 'field hockey' && (evTitle.includes('field hockey') || evTitle.includes('hockey')));
                    const tagHasSport = tags.some(t => t.toLowerCase() === sportLower);
                    
                    if (titleHasSport || tagHasSport) {
                        const genderMatch = 
                            (sc.gender === 'Boys' && (tags.includes('Boys') || evTitle.includes('boys') || evTitle.includes('men'))) ||
                            (sc.gender === 'Girls' && (tags.includes('Girls') || evTitle.includes('girls') || evTitle.includes('women'))) ||
                            (!tags.includes('Boys') && !tags.includes('Girls') && !tags.includes('Unified'));
                        
                        if (genderMatch) {
                            ev.gameResult = sc.result;
                            ev.gameScore = sc.score;
                            pmScoreCount++;
                            console.log(`     🏆 Matched: ${ev.title} (${evDate}) → ${sc.result} ${sc.score}`);
                            break;
                        }
                    }
                }
            }
            console.log(`🏆 PM scores matched: ${pmScoreCount} games updated`);
        } else {
            console.log(`  ⚠️ No MaxPreps results found`);
        }
    } catch (e) { console.error("❌ MaxPreps scores error:", e.message); recordMiss('maxPreps', 'MaxPreps scores', e); }

    // ===== HUDL SCORES (fill gaps not covered by MaxPreps) =====
    try {
        const hudlPairs = global._hudlPairs;   // 2026-12-11: the score follows the entry's own row (pmHudlPair)
        if (hudlPairs && hudlPairs.size > 0) {
            let hudlScoreMatches = 0;
            for (const [ev, it] of hudlPairs) {
                if (!ev || ev.gameResult) continue; // District 3 / PA-Wrestling already scored it
                // Hudl scores are varsity-level -- skip JV and Jr High
                if (!ev.tags || ev.tags.includes('JV') || ev.tags.includes('Jr High')) continue;
                if (it.score1 === null || it.score1 === undefined || it.score2 === null || it.score2 === undefined) continue;
                const result = it.outcome === 1 ? 'W' : it.outcome === 2 ? 'L' : it.outcome === 3 ? 'T' : '';
                if (!result) continue;
                ev.gameResult = result;
                ev.gameScore = `${it.score1}-${it.score2}`;
                ev.scoreSource = 'Hudl';   // 2026-12-07: named, so the coverage card can say where a score came from
                hudlScoreMatches++;
            }
            console.log(`📺 Hudl scores filled: ${hudlScoreMatches} games (gaps District 3 and PA-Wrestling left)`);
        }
    } catch (e) { console.log(`  ⚠️ Hudl scores error: ${e.message}`); pmRes.hudlFailed = true; }
    // Result carry, pass 2 (2026-12-08): Hudl-supplied scores when the Penn Manor Hudl fetch
    // missed (any pmHudl source miss) or returned no scores at all.
    try {
        const hudlMissed = sourceMisses.some(m => m.key === 'pmHudl');
        const hudlHas = !!(global._hudlScores && global._hudlScores.size > 0);
        if (hudlMissed || !hudlHas) pmRes.hudlFailed = true;
        pmRes.hudlOk = !pmRes.hudlFailed;
    } catch (_) { pmRes.hudlFailed = true; }
    pmResCarryRun(['Hudl']);

    // Score order (2026-11-11): Penn Manor rows read Comets-FIRST everywhere. D3 posts some
    // losses winner-first ("L 7-0" at Lower Dauphin, "L 4-1" vs Manheim Central) while MaxPreps
    // posts team-first; the four render sites print gameScore raw and only the modal
    // normalized. W = high-low, L = low-high, ties untouched; a trailing note like " (OT)" rides.
    try {
        let flipped = 0;
        for (const ev of events) {
            const t = ev.tags || [];
            if (!t.includes('PM') || !t.includes('Athletics') || !ev.gameScore) continue;
            const m = /^(\d+)\s*-\s*(\d+)(.*)$/.exec(String(ev.gameScore));
            if (!m || (ev.gameResult !== 'W' && ev.gameResult !== 'L')) continue;
            const a = +m[1], b = +m[2];
            if ((ev.gameResult === 'W' && a < b) || (ev.gameResult === 'L' && a > b)) { ev.gameScore = `${b}-${a}${m[3] || ''}`; flipped++; }
        }
        if (flipped) console.log(`🔁 Score order: ${flipped} PM score(s) flipped to Comets-first`);
    } catch (e) { console.log(`  ⚠️ Score order error: ${e.message}`); }

    // ===== BOX SCORES (retired) =====
    // Sidearm changed recap-page markup so the inline linescore tables we
    // used to parse no longer exist as static HTML. The feature was retired
    // 2026-05-09 along with the parseLinescoreFromHTML function above. The
    // status dashboard tile that showed "X/Y parsed" was removed earlier.
    // Users still get the recap link via event.sourceLink and can tap it
    // to see the full recap on millersvilleathletics.com.

    // ===== DEDUPLICATION & SAVE =====
    // Two-pass dedupe:
    //   Pass 1: exact match (title + full date + location) — legacy behavior
    //   Pass 2: cross-source match (normalized title + same day). Handles cases where the same event
    //           is posted by MU Calendar AND GetInvolved, or has slight title variations like
    //           "Family Fun Fest – Doodle POP" vs "Doodle POP"
    //
    // Source priority: Clubs/Orgs > MU Calendar > artsmu. GetInvolved events have richer metadata
    // (category tags, org names, benefits, descriptions), so they're preferred when a duplicate
    // exists. The old order favored MU Calendar because it had ticket links, but field-merging
    // (ticketLink inherits from loser) already handles that case — the winner can be the GetInvolved
    // version and still pick up the ticketLink from the MU Calendar duplicate during merge.

    const normalizeTitle = s => (s || '').toLowerCase()
        .replace(/&/g, ' and ')      // treat "&" and "and" the same
        .replace(/[^\w\s]/g, ' ')    // strip remaining punctuation
        .replace(/\s+/g, ' ')
        .trim();

    const sourceRank = e => {
        const tags = e.tags || [];
        // Highest: Clubs/Orgs (GetInvolved) — richest metadata, org context, benefits
        if (tags.includes('Clubs/Orgs')) return 3;
        // MU Calendar proper: tagged MU without Clubs/Orgs or artsmu signals
        if (tags.includes('MU') && !tags.includes('Clubs/Orgs')
            && !tags.includes('Arts Concert / Performance') && !tags.includes('Art Exhibit')) return 2;
        // artsmu — fills in what MU Calendar sometimes misses
        if (tags.includes('Arts Concert / Performance') || tags.includes('Art Exhibit')) return 1;
        return 0;
    };

    const hasBenefits = e => (e.benefits && e.benefits.length > 0);

    // Pass 1: exact-match dedupe. The date component runs through
    // parseEventInstant so that the SAME wall-clock event from the SAME source
    // formatted two different ways (naive ET vs UTC Z) collapses correctly —
    // same root cause as the RUF Bible Study Pass 2 bug, just at the earlier
    // pass. Uses ms-since-epoch as the key fragment instead of the raw string;
    // collisions on the same instant always indicate a true duplicate.
    // Falls back to the raw string for unparseable dates (preserves legacy).
    const seen = new Set();
    const exactDupes = [];
    let pass1 = events.filter(e => {
        const ms = parseEventInstant(e.date);
        const dateKey = !isNaN(ms) ? String(ms) : (e.date || '');
        const key = `${(e.title||'').trim().toLowerCase()}-${dateKey}-${(e.location || '').trim().toLowerCase()}`;
        if (seen.has(key)) {
            exactDupes.push({ title: e.title, date: (e.date || '').substring(0,10), source: (e.tags||[])[0] || 'Unknown' });
            return false;
        }
        seen.add(key);
        return true;
    });

    // PM stale twin (2026-11-24). Penn Manor's calendar sometimes carries one game as two
    // entries -- Boys Varsity Basketball @ Chambersburg 12-04: 6:00 PM at GOV MIFFLIN GMACC
    // and 7:00 PM with location "TBA" (Hudl: 6:00 PM). When the SAME PM Athletics title
    // appears twice on one ET day and one copy has no location while another does, the
    // no-location copy is the stale one: drop it. Two located copies (a real doubleheader
    // or tournament day) and two location-less copies are both left alone.
    {
        const noLoc = l => /^(?:tba|tbd)?$/i.test(String(l || '').trim());
        const pmGroups = new Map();
        pass1.forEach(e => {
            const t = e.tags || [];
            if (t[0] !== 'PM' || !t.includes('Athletics')) return;
            const ms = parseEventInstant(e.date);
            if (isNaN(ms)) return;
            const k = (e.title || '').trim().toLowerCase() + '|' + deriveDayET(ms);
            if (!pmGroups.has(k)) pmGroups.set(k, []);
            pmGroups.get(k).push(e);
        });
        const staleTwins = new Set();
        for (const g of pmGroups.values()) {
            if (g.length < 2) continue;
            const bare = g.filter(e => noLoc(e.location));
            if (!bare.length || bare.length === g.length) continue;
            const kept = g.find(e => !noLoc(e.location));
            bare.forEach(e => { staleTwins.add(e); recordSkip('pm-stale-twin', { source: 'Penn Manor Athletics', title: e.title, date: e.date, location: e.location, link: e.sourceLink, note: `kept the ${kept.location} copy` }); });
        }
        if (staleTwins.size) {
            pass1 = pass1.filter(e => !staleTwins.has(e));
            console.log(`👯 PM stale twin: dropped ${staleTwins.size} no-location cop${staleTwins.size === 1 ? 'y' : 'ies'} of a game listed twice`);
            staleTwins.forEach(e => console.log(`   ✕ ${e.title} (${deriveDayET(parseEventInstant(e.date))}, location "${e.location || ''}")`));
        }
    }

    // ===== MU-CALENDAR ROOM-BOOKING TWIN COLLAPSE (2026-08-24) =====
    // Coursedog now publishes one event as MULTIPLE room-booking rows (same
    // event id, same instant, different rooms — "Winter Vis & Perf Arts
    // Center 101" + "116" + "100"; four Maker's Market rooms; 29 groups / 58
    // extra rows at fix time). They dodge the exact pass above (location
    // differs) AND the cross-source pass below (same bucket — its Fix #1).
    // Two rows with EQUAL non-empty millersville.edu/calendar/events/<id>
    // sourceLinks and EQUAL parsed instants are one event, conclusively: an
    // event-page URL can't belong to two events, and a recurring series
    // shares the id but never the instant. Bare no-id calendar links
    // (…/calendar/events/ with nothing after) are EXCLUDED — they can't
    // prove sameness (the Marauder Mania pair stays split, accepted).
    // Keep-preference: a specific etix /ticket/p/ link > any ticketLink >
    // first-seen — preserves the enrichment-feeding link (the recital case).
    // Runs BEFORE the cross-source pass so artsmu merges land on the single
    // survivor.
    const MU_CAL_EVENT_RE = /millersville\.edu\/calendar\/events\/[A-Za-z0-9]/i;
    const roomTwinGroups = new Map();
    pass1.forEach((e, i) => {
        const src = e.sourceLink || '';
        if (!MU_CAL_EVENT_RE.test(src)) return;
        const ms = parseEventInstant(e.date);
        if (isNaN(ms)) return;
        const key = src + '|' + ms;
        if (!roomTwinGroups.has(key)) roomTwinGroups.set(key, []);
        roomTwinGroups.get(key).push(i);
    });
    const roomTwinDrop = new Set();
    let roomTwinCollapsed = 0;
    for (const idxs of roomTwinGroups.values()) {
        if (idxs.length < 2) continue;
        const twinRank = i => {
            const link = pass1[i].ticketLink || '';
            if (/etix\.com\/ticket\/p\//i.test(link)) return 0;
            if (link) return 1;
            return 2;
        };
        idxs.sort((a, b) => twinRank(a) - twinRank(b) || a - b);
        for (let k = 1; k < idxs.length; k++) { roomTwinDrop.add(idxs[k]); roomTwinCollapsed++; }
    }
    if (roomTwinDrop.size) {
        pass1 = pass1.filter((_, i) => !roomTwinDrop.has(i));
        console.log(`🚪 Collapsed ${roomTwinCollapsed} MU Calendar room-booking twin row(s) (same event id + instant, different rooms)`);
    }

    // ===== CLUB-SPORTS TWIN COLLAPSE (2026-09-30) =====
    // The club orgs post each game on BOTH Engage and the main calendar with
    // the same instant but unrelated titles ("'Ville Women's Club Soccer Game
    // vs University of Maryland (Red)" vs "Home game versus Maryland University
    // Red team"), so the title-keyed passes never pair them. Same orgName +
    // same instant + both Club Sports = one game, conclusively (an org can't
    // play two games at once). Keep the calendar copy (descriptive title,
    // real venue) over Engage; else first-seen. Scoped to Club Sports rows
    // only -- Varsity/JV, Boys/Girls and the Family Weekend two-part evening
    // never carry the tag. Runs BEFORE the cross-source pass.
    const csTwinGroups = new Map();
    pass1.forEach((e, i) => {
        if (!(e.tags || []).includes('Club Sports')) return;
        const org = (e.orgName || '').trim().toLowerCase();
        if (!org) return;
        const ms = parseEventInstant(e.date);
        if (isNaN(ms)) return;
        const key = org + '|' + ms;
        if (!csTwinGroups.has(key)) csTwinGroups.set(key, []);
        csTwinGroups.get(key).push(i);
    });
    const csTwinDrop = new Set();
    for (const idxs of csTwinGroups.values()) {
        if (idxs.length < 2) continue;
        const csRank = i => MU_CAL_EVENT_RE.test(pass1[i].sourceLink || '') ? 0 : 1;
        idxs.sort((a, b) => csRank(a) - csRank(b) || a - b);
        for (let k = 1; k < idxs.length; k++) {
            csTwinDrop.add(idxs[k]);
            console.log(`   ✕ club-sport twin: "${pass1[idxs[k]].title}" (${(pass1[idxs[k]].date || '').substring(0, 10)}) → kept "${pass1[idxs[0]].title}"`);
        }
    }
    if (csTwinDrop.size) {
        pass1 = pass1.filter((_, i) => !csTwinDrop.has(i));
        console.log(`⚽ Collapsed ${csTwinDrop.size} club-sport twin row(s) (same org + instant, Engage + calendar)`);
    }

    // Pass 2: cross-source dedupe — group by (normalized title, same day) and pick the best one.
    // Four safeguards against false positives:
    //   1) Only merge across DIFFERENT sources (same-source events on the same day are real
    //      separate events — doubleheaders, recurring meetings, morning/afternoon sessions).
    //   2) Generic meeting titles ("General Meeting", "PTO Meeting", "Studio Hours", etc.) require
    //      EXACT match — substring matching creates false positives when many groups have meetings
    //      with the same generic name on the same day.
    //   3) Calendar artifact titles starting with "Setup Window for" / "Teardown" never match real
    //      events — these are back-of-house calendar entries, not the real event.
    //   4) Times must be within 30 minutes OR titles must match exactly. This protects morning/afternoon
    //      camp sessions, doubleheader games, and multiple showings on the same day (e.g. Concert
    //      Band 10:30 AM and 2:00 PM are different performances even if they're cross-source).

    // Titles that are too generic to substring-match. Require exact match for these.
    const GENERIC_MEETING_TITLES = /^(general meeting|board meeting|staff meeting|pto meeting|committee meeting|studio hours|game night|meeting|practice|rehearsal|office hours|open house|book club|prayer meeting|tabling)$/i;
    const CALENDAR_ARTIFACT_PATTERNS = /^(setup window|teardown|breakdown|prep for|rehearsal for)\b/i;
    const ONE_HALF_HOUR_MS = 30 * 60 * 1000;

    // One-word typo tier (2026-11-18, the waffle-sale pair): GetInvolved "Music
    // Productiom Club Waffle Sale" vs its MU Calendar relabel "Music Production
    // Club Waffle Sale" (same day, 1 h apart) defeated every title tier. Fires
    // only when the two norms have the same word count (>= 4), differ in EXACTLY
    // one word, both versions of that word are >= 5 letters with no digits
    // ("Session 1"/"Session 2", "2025"/"2026" stay split), and the two spellings
    // are one edit apart. Generalizes the per-word typo alias (magnificient).
    const oneWordTypo = (a, b) => {
        const A = a.split(' '), B = b.split(' ');
        if (A.length !== B.length || A.length < 4) return false;
        let at = -1;
        for (let i = 0; i < A.length; i++) {
            if (A[i] === B[i]) continue;
            if (at !== -1) return false;
            at = i;
        }
        if (at === -1) return false;
        const x = A[at], y = B[at];
        if (x.length < 5 || y.length < 5 || /\d/.test(x + y)) return false;
        if (Math.abs(x.length - y.length) > 1) return false;
        let i = 0;
        while (i < x.length && i < y.length && x[i] === y[i]) i++;
        let j = 0;
        while (j < x.length - i && j < y.length - i && x[x.length - 1 - j] === y[y.length - 1 - j]) j++;
        return (x.length - i - j) <= 1 && (y.length - i - j) <= 1;   // one substitution / insertion / deletion
    };

    // Get a "source bucket" for same-source detection. Within a bucket, don't merge.
    // URL is checked BEFORE tags because the Clubs/Orgs tag is attached to BOTH
    // GetInvolved API events AND MU Calendar "Student Event" relabels (for
    // consistent frontend filtering). Bucketing by tag would treat them as the
    // same source and block their dedupe — but they ARE the duplication we want
    // to collapse, from two genuinely different upstream feeds publishing the
    // same event. The sourceLink URL reliably distinguishes them.
    const sourceBucket = e => {
        const link = (e.sourceLink || '').toLowerCase();
        const tags = e.tags || [];
        if (link.includes('artsmu.com')) return 'artsmu';
        if (link.includes('millersville.edu/eckertartgallery')) return 'eckert';   // 2026-11-09, before the tag fallback (rows carry 'MU')
        if (link.includes('getinvolved.millersville.edu')) return 'clubs';
        if (link.includes('millersville.edu/calendar')) return 'mu';
        // Fall back to tag-based detection for sources without distinctive URLs
        // (PM iCal, Borough iCal, etc.). Clubs/Orgs tag check is kept as a
        // last resort for the rare case where a Clubs/Orgs event lacks a
        // recognizable sourceLink.
        if (tags.includes('PM')) return 'pm';
        if (tags.includes('Borough')) return 'borough';
        if (tags.includes('Clubs/Orgs')) return 'clubs';
        if (tags.includes('MU')) return 'mu';
        return 'other';
    };

    // WINTER CENTER ENSEMBLE ALIAS tier (2026-10-07). Coursedog titles Tell
    // School of Music concerts "Tell School of Music <Ensemble> Concert"; artsmu
    // titles the same concerts by ensemble ("Concert Band & Wind Ensemble",
    // "Fall Choral Concert"). No title tier fires, so 7 pairs rendered twice.
    // Key = the ensemble family, ONLY for rows located in the Winter Center
    // (either spelling: "Winter Visual & Performing Arts Center" / "Winter Vis
    // & Perf Arts Center 101"). Same ET day + same key + different source
    // buckets = the same concert. Extend the key map when a new ensemble pair
    // shows up (jazz / percussion are not split today).
    const winterEnsembleKey = (e) => {
        if (!/winter\s+vis/i.test(e.location || '')) return null;
        const t = (e.title || '').toLowerCase();
        if (/\bwind\b/.test(t)) return 'wind';
        if (/\borchestra\b/.test(t)) return 'orchestra';
        if (/\b(choral|choir)\b/.test(t)) return 'choral';
        return null;
    };

    // ECKERT RECEPTION ALIAS tier (2026-11-09). Three sources can carry one reception
    // with three title shapes -- Coursedog `Opening Reception @ Eckert Art Gallery
    // "Field Notes"`, GetInvolved `"Field Notes" Exhibition Opening Reception`, the
    // gallery page `Eckert Art Gallery Reception: “Unfolding”` -- and no title tier
    // fires (that pair needed CALENDAR_CLUBS_SPLIT_RE). Key = the QUOTED show name
    // (straight or curly quotes) when the title also reads like a gallery event;
    // falls back to the generic 'eckert' when the title names the gallery and a
    // reception/talk but quotes nothing. Same ET day + different buckets = one
    // reception; merges regardless of time gap (talk vs. reception start).
    const eckertShowKey = (e) => {
        const title = e.title || '';
        if (!/reception|gallery talk|exhibition|eckert/i.test(title)) return null;
        const q = /["\u201c\u201d]([^"\u201c\u201d]{3,80})["\u201c\u201d]|(?:^|\s)['\u2018]([^'\u2019]{3,80})['\u2019](?:\s|$|[:,.])/.exec(title);
        // Subtitles are dropped: the page says "Field Notes: Learning to See", the
        // calendar quoted "Field Notes". The tier below also accepts a prefix match.
        const name = q ? (q[1] || q[2]).split(':')[0] : null;
        if (name && normalizeTitle(name).length >= 4) return normalizeTitle(name);
        if (/eckert/i.test(title) && /reception|gallery talk/i.test(title)) return 'eckert';
        return null;
    };

    const normalizedEvents = pass1.map((e, i) => {
        // Resolve the absolute instant first, then derive day from it in ET.
        // Doing both via parseEventInstant keeps naive-vs-Z duplicates aligned
        // (see comment on parseEventInstant for the format mismatch we're
        // accommodating). Falls back to the raw 0-10 slice if parsing fails,
        // which preserves legacy behavior for anything we can't recognize.
        const ms = parseEventInstant(e.date);
        const day = !isNaN(ms) ? deriveDayET(ms) : (e.date || '').slice(0, 10);
        const time = !isNaN(ms) ? ms : new Date(e.date || 0).getTime();
        return {
            idx: i,
            event: e,
            // Trailing marketing-suffix strip (2026-08-24): artsmu titles the
            // Ware film/First-Friday programs "<Show> – FREE" while MU Calendar
            // titles them "…Series: <Show>" — the suffix defeated every match
            // tier (7 live dupe pairs; substring containment fires once it's
            // gone). Dedupe-side only: display titles and titleAbsorbs() keep
            // the full normalizeTitle. Extend the pattern when a new suffix
            // offender appears (none besides FREE in the data at fix time).
            // Designated escalation if a future pair defeats ALL title tiers:
            // same-ET-day + same etix /ticket/p/ pid is conclusive sameness.
            // Dedupe-side typo aliases (2026-11-05): Coursedog's "Milo the
            // Magnificient" defeated every title tier against artsmu's correct
            // spelling (same day, 1h apart, 2 live cards). Display titles keep
            // the source spelling; only the match key is corrected.
            norm: normalizeTitle(e.title).replace(/\s+free$/, '').replace(/\bmagnificient\b/g, 'magnificent'),
            day,
            time,
            bucket: sourceBucket(e)
        };
    }).filter(n => n.norm && !CALENDAR_ARTIFACT_PATTERNS.test(n.norm));

    const groups2 = [];

    for (const ne of normalizedEvents) {
        let matched = null;
        let aliasHit = false;   // set when the ensemble-alias tier made the match (2026-10-07)
        for (const g of groups2) {
            const seed = g[0];
            if (seed.day !== ne.day) continue;

            // Fix #1: require different source buckets — same-source events on the same day
            // are real separate events (doubleheaders, recurring meetings, multiple sessions).
            if (g.some(m => m.bucket === ne.bucket)) continue;

            // Title match logic: generic titles need EXACT match, others allow substring
            const shorter = seed.norm.length < ne.norm.length ? seed.norm : ne.norm;
            const exactMatch = seed.norm === ne.norm;
            const substringMatch = seed.norm.includes(ne.norm) || ne.norm.includes(seed.norm);
            const isGeneric = GENERIC_MEETING_TITLES.test(shorter);

            // Whitespace-insensitive equality. Catches cases like "Teatime"
            // vs "Tea time" — same event, source-side typesetting difference.
            // After collapsing whitespace, both normalize to "teatimeandslime"
            // and match. Cheaper than Levenshtein and more conservative
            // (only fires when the letter sequences are IDENTICAL modulo
            // whitespace).
            const seedNoWs = seed.norm.replace(/\s+/g, '');
            const neNoWs   = ne.norm.replace(/\s+/g, '');
            const noWsMatch = seedNoWs === neNoWs && seedNoWs.length >= 8;

            // Sorted-significant-words equality. Catches word-order reorderings
            // like "Mentorship Recruitment and Recognition Day" vs "Mentorship
            // Recognition and Recruitment Day" — same event, sources just
            // listed components in different order. We compare sets of words
            // with length ≥ 4 (filters stop words and generic short tokens
            // that could collide on unrelated events). Requires ≥3 words to
            // fire — pairs of 1-2 word titles are too fragile to merge this
            // way.
            // Kenderdine fix (2026-10-13): a leading season/year token ("2026
            // Harriet Kenderdine Lecture…") and the 4-letter function words
            // "with"/"from"/"that"/"this"/"your"/"into" are NOT distinctive —
            // they slipped past the length filter and split a word-set-
            // identical MU Calendar / artsmu pair ("… Lecture - Dr. X" vs
            // "2026 … Lecture with Dr. X"; neither substring nor a 4-word run).
            const SORTED_SKIP = /^(?:(?:19|20)\d\d|with|from|that|this|your|into)$/;
            const sortedDistinctive = norm => norm.split(' ').filter(w => w.length >= 4 && !SORTED_SKIP.test(w)).sort().join(' ');
            const seedSorted = sortedDistinctive(seed.norm);
            const neSorted = sortedDistinctive(ne.norm);
            const sortedWordCount = seedSorted.split(' ').filter(Boolean).length;
            const sortedMatch = seedSorted && seedSorted === neSorted && sortedWordCount >= 3;

            // Fuzzy match: find the longest contiguous shared word run between
            // the two normalized titles. Catches cases like
            //   "kenston curtis lafleur the light in the dark"
            //   "the light in the dark by kenston lafleur"
            // where neither is a substring of the other but they share a 6-word
            // distinctive phrase. Threshold: 4+ words AND ≥18 chars AND the
            // shared run is mostly content words (not just stop words). Both
            // conditions together are protective against false positives —
            // two unrelated events on the same day from different sources
            // essentially never share a phrase that distinctive.
            let fuzzyMatch = false;
            if (!exactMatch && !substringMatch && !isGeneric) {
                const stopWords = new Set(['the','a','an','of','and','or','for','to','in','on','at','by','with','from']);
                const seedWords = seed.norm.split(' ');
                const neWords = ne.norm.split(' ');
                let bestRun = '';
                for (let i = 0; i < seedWords.length; i++) {
                    for (let j = 0; j < neWords.length; j++) {
                        let k = 0;
                        while (i + k < seedWords.length && j + k < neWords.length && seedWords[i + k] === neWords[j + k]) k++;
                        if (k >= 4) {
                            const run = seedWords.slice(i, i + k).join(' ');
                            if (run.length > bestRun.length) bestRun = run;
                        }
                    }
                }
                if (bestRun.length >= 18) {
                    const runWords = bestRun.split(' ');
                    const contentWords = runWords.filter(w => !stopWords.has(w));
                    // Require at least 2 content words so "the of in and to a" can't pass
                    if (contentWords.length >= 2) fuzzyMatch = true;
                }
            }

            // Digit exception (2026-09-01, the "988 Day" pair): digit-bearing
            // short titles are high-entropy -- "988 day" (7 chars) substring-
            // matched its MU Calendar twin but died on the >= 8 floor by ONE
            // character. A bare short WORD ("concert") stays blocked: without
            // a digit the length floor is unchanged.
            const digitShort = /\d/.test(shorter);
            let titleMatch;
            if (exactMatch || noWsMatch || sortedMatch) titleMatch = true;
            else if (isGeneric) titleMatch = false;
            else titleMatch = (substringMatch && (shorter.length >= 8 || digitShort)) || fuzzyMatch || oneWordTypo(seed.norm, ne.norm);

            // Ensemble alias tier (2026-10-07): see winterEnsembleKey above.
            let ensembleAlias = false;
            if (!titleMatch) {
                const kA = winterEnsembleKey(seed.event), kB = winterEnsembleKey(ne.event);
                if (kA && kA === kB) { titleMatch = true; ensembleAlias = true; }
            }
            // Eckert reception alias tier (2026-11-09): see eckertShowKey above. A
            // generic 'eckert' key on either side pairs with any show-name key, and
            // a show-name key may be a prefix of the other ("field notes" vs the
            // page's "field notes learning to see" if a source keeps the subtitle).
            let eckertAlias = false;
            if (!titleMatch) {
                const kA = eckertShowKey(seed.event), kB = eckertShowKey(ne.event);
                if (kA && kB && (kA === kB || kA === 'eckert' || kB === 'eckert' || kA.startsWith(kB) || kB.startsWith(kA))) { titleMatch = true; eckertAlias = true; }
            }

            // Same-org-same-time-same-room rule: when two events share
            // orgName + location signature + nearly-identical time, they're
            // the same event regardless of title differences. Catches cases
            // where one org publishes the same event twice with different
            // naming conventions (e.g. "Co-Ed Bible Study" + "RUF Wednesday
            // Night Bible Study", both hosted by RUF in SMC Room 202 at 8pm).
            //
            // Location matching uses a canonical "room signature" (building
            // code + room number) instead of string equality, since upstream
            // sources express the same room differently:
            //   "SMC Meeting Room 202" → "SMC|202"
            //   "Student Memorial Center, Room 202" → "SMC|202"
            //   "SMC, Room 202" → "SMC|202"
            // Risk is low — a single org doesn't host two simultaneous events
            // in the same room.
            if (!titleMatch) {
                const aOrg = (seed.event.orgName || '').toLowerCase().trim();
                const bOrg = (ne.event.orgName || '').toLowerCase().trim();
                const aSig = roomSignature(seed.event.location);
                const bSig = roomSignature(ne.event.location);
                const FIFTEEN_MIN_MS = 15 * 60 * 1000;
                // Leading-token org proxy (2026-09-22, the YDSA pair): MU
                // Calendar rows carry no orgName, so "YDSA General Meeting —
                // SMC 24" (mu) and "YDSA Meetings — SMC, Room 24" (clubs)
                // dodged this rule despite identical room signature + instant.
                // When either side lacks an org, a shared DISTINCTIVE first
                // title word (>= 4 chars, not a generic/weekday word) stands
                // in for it. Same room + same 15-min window + same lead token
                // is conclusive: two orgs can't hold one room at one time.
                const LEAD_GENERIC = /^(general|weekly|monthly|annual|open|free|night|meeting|meetings|student|campus|club|spring|fall|winter|summer|monday|tuesday|wednesday|thursday|friday|saturday|sunday|first|second|third|last|welcome)$/;
                const aLead = seed.norm.split(' ')[0] || '';
                const bLead = ne.norm.split(' ')[0] || '';
                const leadProxy = (!aOrg || !bOrg) && aLead.length >= 4 && aLead === bLead && !LEAD_GENERIC.test(aLead);
                const sameOrg = (aOrg && aOrg === bOrg) || leadProxy;
                if (sameOrg && aSig && aSig === bSig &&
                    Math.abs(seed.time - ne.time) <= FIFTEEN_MIN_MS) {
                    titleMatch = true;
                }
                // One-side-roomless branch (2026-11-18, the Jewelry & Metal Arts
                // sale): MU Calendar "FALL ART SALES!" @ "Breidenstine Hall 205" vs
                // GetInvolved "Fall 2026 Sale" @ "Breidenstine Hall (Lobby)" -- same
                // orgName, same instant, but the GetInvolved side names no room, so
                // no signature. When EXACTLY one side has a room, a REAL shared
                // orgName (never the lead-token proxy) + same building + the same
                // 15-min window stands in. Both-roomless (fields, Quad, Brooks
                // Field) stays split -- keeps the declined SGA Kickball tier closed.
                else if (aOrg && aOrg === bOrg && !aSig !== !bSig &&
                         Math.abs(seed.time - ne.time) <= FIFTEEN_MIN_MS) {
                    const aB = buildingToken(seed.event.location);
                    if (aB && aB === buildingToken(ne.event.location)) titleMatch = true;
                }
            }

            if (!titleMatch) continue;

            // Time-window check for loose (substring) matches. Two cases:
            //   (a) Short substring match (shorter norm < 10 chars): require times within 30 min —
            //       very short phrases could legitimately occur as multiple sessions.
            //   (b) Long substring match (shorter norm >= 10 chars): title overlap is distinctive
            //       enough that same-day match is almost certainly the same event. Sources often
            //       list different times for the same event (doors-open vs performance-start),
            //       so allow merging regardless of time gap.
            //
            // noWsMatch and sortedMatch are skipped entirely — those are
            // letter-identical or word-set-identical, strong enough to
            // cross-source merge regardless of time gap (different sources
            // legitimately publish the same event with different start times).
            if (!exactMatch && !noWsMatch && !sortedMatch && !ensembleAlias && !eckertAlias) {   // alias pairs merge regardless of time gap -- Coursedog's room booking can be hours off (Apr 3)
                const timeDiff = Math.abs(ne.time - seed.time);
                // digitShort rides here too: a digit-bearing short title is
                // distinctive enough to trust same-day sameness even when the
                // two sources publish different wall-clock times (the >= 10
                // branch's own rationale). The 988 pair itself parses to the
                // SAME instant (naive-ET vs Z spellings of 10 AM), so this
                // half is future-proofing, not the live fix.
                if (shorter.length < 10 && !digitShort && timeDiff > ONE_HALF_HOUR_MS) continue;
            }

            matched = g;
            aliasHit = ensembleAlias;
            break;
        }
        if (matched) { matched.push(ne); if (aliasHit) matched.forEach(m => { m.ensembleAlias = true; }); }
        else groups2.push([ne]);
    }

    const kept = new Set();
    const crossDupes = [];
    pass1.forEach((_, i) => kept.add(i)); // start by keeping all

    groups2.forEach((candidates) => {
        if (candidates.length <= 1) return; // no duplicates in this group
        // Rank candidates — best first
        candidates.sort((a, b) => {
            // GetInvolved beats its MU Calendar republication OUTRIGHT
            // (2026-09-01, Adam's rule): the GetInvolved copy carries the
            // benefits badges, org context, and the RSVP-capable sourceLink,
            // so it is the listing users should land on. Bucket-based, NOT
            // rank-based: MU Calendar "Student Event" relabels carry the
            // Clubs/Orgs TAG and tie on sourceRank (the 988 Day pair did),
            // but their bucket is still 'mu'. A 3x-richer MU description no
            // longer flips this pairing -- it rides the merge instead (see
            // the description adoption in the merge loop below).
            if (a.bucket === 'clubs' && b.bucket === 'mu') return -1;
            if (b.bucket === 'clubs' && a.bucket === 'mu') return 1;
            // The Eckert gallery row LOSES to any other bucket (2026-11-09): the
            // calendar/GetInvolved copy has the room, org and RSVP context; the
            // gallery row's job is to exist when nobody else has posted yet, and to
            // hand over its sourceLink + endTime in the merge below.
            if (a.bucket === 'eckert' && b.bucket !== 'eckert') return 1;
            if (b.bucket === 'eckert' && a.bucket !== 'eckert') return -1;

            // Prefer the version with a meaningfully richer description.
            // When two sources have the same event but very different description
            // depth (e.g. artsmu has 200-char gallery blurb, MU Calendar has 20
            // chars), the user-visible value is richer with the longer one.
            // Threshold: longer must be at least 3x the shorter to flip -- small
            // differences shouldn't beat source-priority ordering.
            const aDescLen = (a.event.description || '').length;
            const bDescLen = (b.event.description || '').length;
            if (aDescLen > 50 && aDescLen > bDescLen * 3) return -1;
            if (bDescLen > 50 && bDescLen > aDescLen * 3) return 1;

            // Source priority (Clubs/Orgs > MU Calendar > artsmu -- see sourceRank)
            const rankDiff = sourceRank(b.event) - sourceRank(a.event);
            if (rankDiff !== 0) return rankDiff;
            // Tiebreaker: whichever has a ticketLink wins (more useful for users)
            const aHasTicket = !!a.event.ticketLink;
            const bHasTicket = !!b.event.ticketLink;
            if (aHasTicket && !bHasTicket) return -1;
            if (bHasTicket && !aHasTicket) return 1;
            // Final tiebreaker: whichever has student benefits wins
            const aHasBenefits = hasBenefits(a.event);
            const bHasBenefits = hasBenefits(b.event);
            if (aHasBenefits && !bHasBenefits) return -1;
            if (bHasBenefits && !aHasBenefits) return 1;
            return 0;
        });
        // Merge useful fields from losers into the winner, then drop losers.
        // This preserves context (benefits, kid-friendly flag, ticket links) that
        // would otherwise be lost when the lower-priority duplicate is removed.
        const winner = candidates[0].event;
        for (let i = 1; i < candidates.length; i++) {
            const loser = candidates[i];

            // Eckert gallery loser (2026-11-09, Adam's rule): the winner adopts the
            // gallery page as its sourceLink -- the MU Calendar entry only points
            // there, and GetInvolved's RSVP page adds nothing for a drop-in reception.
            // endTime rides along when the winner has none; 'Free' replaces a
            // placeholder price (the page's receptions are unticketed).
            let eckertMerged = false;
            if (loser.bucket === 'eckert' && candidates[0].bucket !== 'eckert') {
                if (loser.event.sourceLink && winner.sourceLink !== loser.event.sourceLink) { winner.sourceLink = loser.event.sourceLink; eckertMerged = true; }
                if (loser.event.endTime && !winner.endTime) { winner.endTime = loser.event.endTime; eckertMerged = true; }
                if (['', 'Open To Public', 'Ticket Required', 'Tickets Available'].includes((winner.price || '').trim()) && !winner.ticketLink) { winner.price = 'Free'; eckertMerged = true; }
            }

            // Merge benefits (union, no dupes) — preserves 🍕 Free Food / 🎁 Free Stuff / 📚 Credit badges
            if (loser.event.benefits && loser.event.benefits.length > 0) {
                const existingBenefits = new Set(winner.benefits || []);
                loser.event.benefits.forEach(b => existingBenefits.add(b));
                winner.benefits = Array.from(existingBenefits);
            }
            // Propagate kid-friendly signal — if ANY source says it's family-friendly, it is
            if (loser.event.kidFriendly === true && winner.kidFriendly !== true) {
                winner.kidFriendly = true;
            }
            // Merge interests (union, max 3, winner's order first) — 2026-11-12
            if (loser.event.interests && loser.event.interests.length > 0) {
                const merged = Array.from(new Set([...(winner.interests || []), ...loser.event.interests])).slice(0, 3);
                if (merged.length) winner.interests = merged;
            }
            // Inherit ticket link if winner lacks one — and UPGRADE a generic
            // etix /ticket/v/ venue link to the loser's specific /ticket/p/
            // purchase page (2026-08-24: MU Calendar outranks artsmu, so the
            // Redemption Time-class merges kept the fallback venue link and
            // discarded the real ticket page; the /p/ pid also feeds the etix
            // enrichment pass downstream of dedupe).
            // muFreeTicket rides the merge (2026-08-24 evening): artsmu is
            // now the flag's only source, and MU Calendar copies win the
            // merge — without the carry the 🎓 badge never renders on the
            // recitals that started this whole arc.
            let muFreeMerged = false;
            if (loser.event.muFreeTicket && !winner.muFreeTicket) { winner.muFreeTicket = true; muFreeMerged = true; }
            // freeTicket rides the merge too (2026-09-16): the MU Calendar winner
            // carries the Ware-branch 'Tickets Available' placeholder; artsmu's
            // "– FREE" title is the venue's own word. Placeholder-only — a real $
            // string on the winner is a conflicting signal and stays put.
            let freeTicketMerged = false;
            if (loser.event.freeTicket && !winner.freeTicket
                && ['', 'Free', 'Open To Public', 'Ticket Required', 'Tickets Available'].includes((winner.price || '').trim())) {
                winner.price = 'Free'; winner.freeTicket = true; freeTicketMerged = true;
            }
            let ticketMerged = false;
            const loserLink = loser.event.ticketLink || '';
            // A /ticket/v/ venue-page link is a GUESS (extractPricing fallback),
            // never evidence of a paid event — it must not ride onto a winner
            // whose own source says exactly 'Free' (2026-09-09).
            const loserLinkIsVenueGuess = /etix\.com\/ticket\/v\//i.test(loserLink) && (winner.price || '').trim() === 'Free';
            if (!winner.ticketLink && loserLink && !loserLinkIsVenueGuess) {
                winner.ticketLink = loserLink; ticketMerged = true;
            } else if (/etix\.com\/ticket\/v\//i.test(winner.ticketLink || '') && /etix\.com\/ticket\/p\//i.test(loserLink)) {
                winner.ticketLink = loserLink; ticketMerged = true;
            }
            // Merge audience — if any duplicate says the event is public-facing, keep it public.
            // This helps MU Calendar entries (which have no audience field) pick up the 'public'
            // signal from the GetInvolved duplicate that was being merged in.
            if (loser.event.audience === 'public' && winner.audience !== 'public') {
                winner.audience = 'public';
            }
            // Carry a custom perk glyph (perkFoodIcon) -- benefits themselves
            // merge above, but the glyph override didn't, so a losing copy's
            // custom icon silently fell back to the default pizza glyph.
            if (loser.event.perkFoodIcon && !winner.perkFoodIcon) {
                winner.perkFoodIcon = loser.event.perkFoodIcon;
            }
            // Adopt a meaningfully richer description from the loser (same
            // 3x-and->50 test the winner sort used back when description
            // length could flip THIS pairing). GetInvolved now beats MU
            // Calendar outright, so a longer MU description rides the merge
            // onto the GetInvolved winner instead of dying with the loser.
            const winDescLen = (winner.description || '').length;
            const loseDescLen = (loser.event.description || '').length;
            if (loseDescLen > 50 && loseDescLen > winDescLen * 3) {
                winner.description = loser.event.description;
            }
            // Ensemble-alias merges (2026-10-07): the artsmu copy is the box
            // office's own listing -- its showtime is authoritative. Adam
            // verified Apr 3 (artsmu 2:30 PM right; Coursedog's 7:30 PM room
            // booking stale). MU Calendar outranks artsmu on sourceRank, so
            // without this the wrong time survives the merge.
            // Family Fun Fest (2026-11-05, Adam): MU Calendar lists the series at
            // the crafts hour (2 PM); artsmu's "Begins" is the show (3 PM). One
            // listing at showtime, crafts stay in the MU description.
            const familyFunFest = /^family fun fest\b/i.test(winner.title || '');
            let timeMerged = false;
            // AM/PM slip (2026-12-08): MU Calendar listed Rivers & Big Sky Quartet at 7:30 AM,
            // the box office (and the description) at 7:30 PM. An artsmu twin EXACTLY 12 hours
            // later than the MU Calendar winner is that slip -- take the box office time. Any
            // other gap is left alone (a room booking vs a showtime is not this).
            const amPmSlip = isArtsmuEvent(loser.event) && !isArtsmuEvent(winner) && !!loser.event.date
                && parseEventInstant(loser.event.date) - parseEventInstant(winner.date) === 12 * 3600e3;
            if ((candidates[0].ensembleAlias || familyFunFest || amPmSlip) && isArtsmuEvent(loser.event) && !isArtsmuEvent(winner)
                && loser.event.date && parseEventInstant(loser.event.date) !== parseEventInstant(winner.date)) {
                winner.date = loser.event.date;
                delete winner.allDay;   // 2026-12-01: an MU Calendar all-day (12:00 AM) winner that takes artsmu's real showtime is not all-day any more
                if (loser.event.endTime) winner.endTime = loser.event.endTime; else if (winner.endTime) delete winner.endTime;
                timeMerged = true;
            }
            // A loser's REAL "$" price replaces a placeholder on the winner
            // (2026-10-07) -- the etix sweep can't price these (challenge wall),
            // and the artsmu copy already read the box office.
            let priceMerged = false;
            if (/^\$\d/.test((loser.event.price || '').trim())
                && ['', 'Free', 'Open To Public', 'Ticket Required', 'Tickets Available'].includes((winner.price || '').trim())
                && !winner.freeTicket) {
                winner.price = loser.event.price.trim(); priceMerged = true;
            }
            // artsmu's "$A - $B" range replaces a winner's single "$N" when N sits
            // inside it (2026-11-05): MU Calendar prints the kids'/student tier
            // alone ("$10" for Milo, "$25" for Seán Heely); the box-office range
            // is the honest price. A later etix all-in price still overwrites.
            if (!priceMerged && isArtsmuEvent(loser.event)) {
                const rng = /^\$(\d+(?:\.\d+)?)\s*-\s*\$(\d+(?:\.\d+)?)$/.exec((loser.event.price || '').trim());
                const single = /^\$(\d+(?:\.\d+)?)$/.exec((winner.price || '').trim());
                if (rng && single && +single[1] >= +rng[1] && +single[1] <= +rng[2]) {
                    winner.price = loser.event.price.trim(); priceMerged = true;
                }
            }

            kept.delete(loser.idx);
            crossDupes.push({
                artsmuLoser: isArtsmuEvent(loser.event) && !isArtsmuEvent(winner),   // status: "merged w/ MU Calendar" (2026-11-05)
                title: loser.event.title,
                date: (loser.event.date || '').substring(0, 10),
                source: (loser.event.tags || [])[0] || 'Unknown',
                replacedBy: winner.title + ' [' + ((winner.tags || [])[0] || '?') + ']',
                merged: [
                    loser.event.benefits?.length ? `benefits:${loser.event.benefits.join(',')}` : '',
                    loser.event.kidFriendly && !winner.kidFriendly ? 'kidFriendly' : '',
                    ticketMerged ? 'ticketLink' : '',   // (2026-08-24: old condition read winner.ticketLink AFTER mutation — never fired)
                    muFreeMerged ? 'muFreeTicket' : '',
                    freeTicketMerged ? 'freeTicket' : '',
                    timeMerged ? 'time:artsmu' : '',     // ensemble-alias merges only (2026-10-07)
                    priceMerged ? 'price' : '',          // real $ onto a placeholder (2026-10-07)
                    eckertMerged ? 'sourceLink:eckert' : '',   // gallery page link / endTime / Free onto the calendar twin (2026-11-09)
                    loser.event.audience === 'public' && winner.audience === 'public' && candidates[0].event.audience !== 'public' ? 'audience:public' : ''
                ].filter(Boolean).join('+')
            });
        }
    });

    const deduped = pass1.filter((_, i) => kept.has(i));

    // Prefix-title dedup for same-venue + same-datetime events. Some sources
    // (notably Eventbrite) list one show twice — a plain title and a
    // "<title> w. <opener>" variant — with different IDs, so ID-based dedup
    // misses them. When two events share venue+datetime AND one title is a
    // clean prefix of the other (followed by a separator or "w."/"with"/
    // "feat"), they're the same event; keep the longer, more descriptive one.
    // Scoped tightly to the prefix relationship so legitimate same-slot pairs
    // (Varsity/JV, Boys/Girls, trash/yard-waste) are NOT merged.
    const prefixDupeIdx = new Set();
    const isPrefixDupe = (a, b) => {
        const x = (a || '').trim().toLowerCase(), y = (b || '').trim().toLowerCase();
        if (!x || !y) return false;
        if (x === y) return true;
        const short = x.length <= y.length ? x : y;
        const long = x.length <= y.length ? y : x;
        return long.startsWith(short) &&
            /^[\s:\-–(]*(w[.\/]|with\b|feat|ft\.|$)/i.test(long.slice(short.length));
    };
    const venueGroups = {};
    deduped.forEach((ev, i) => {
        if (!ev.location || !ev.date) return;
        const k = ev.location + '|' + ev.date;
        (venueGroups[k] = venueGroups[k] || []).push(i);
    });
    let prefixMerged = 0;
    Object.values(venueGroups).forEach(idxs => {
        for (let a = 0; a < idxs.length; a++) {
            for (let b = a + 1; b < idxs.length; b++) {
                const i = idxs[a], j = idxs[b];
                if (prefixDupeIdx.has(i) || prefixDupeIdx.has(j)) continue;
                if (isPrefixDupe(deduped[i].title, deduped[j].title)) {
                    // Drop the shorter-titled one (less descriptive).
                    const drop = (deduped[i].title || '').length < (deduped[j].title || '').length ? i : j;
                    prefixDupeIdx.add(drop);
                    prefixMerged++;
                    console.log(`   ✕ prefix-dupe: "${deduped[drop].title}" (kept the longer variant)`);
                }
            }
        }
    });
    if (prefixMerged > 0) {
        console.log(`🔗 Removed ${prefixMerged} prefix-title duplicate(s)`);
    }
    // Rebuild deduped without the prefix dupes.
    const dedupedFinal = deduped.filter((_, i) => !prefixDupeIdx.has(i));
    deduped.length = 0;
    Array.prototype.push.apply(deduped, dedupedFinal);

    // Override-collision dedupe. A create-mode borough override is the curated
    // source of truth for an event that originated in a blog post (e.g.
    // National Night Out, created before it was on any calendar). When the
    // borough LATER adds that same event to its Google Calendar, the iCal feed
    // produces a second copy — and because BOTH copies are tagged Borough
    // (same source), neither the exact pass (different time and/or location)
    // nor the cross-source pass (which only merges across DIFFERENT sources)
    // removes it. So we resolve it here: for each create-override event, drop
    // any OTHER event on the same ET day whose title the override "absorbs" —
    // exact normalized match, OR the feed title is the override title followed
    // by a trailing suffix (e.g. "National Night Out" absorbs "National Night
    // Out 6-8pm"). The override wins, so its curated title, time, and location
    // survive (this is also why NNO keeps its correct 6 PM time instead of the
    // iCal copy's all-day-artifact time). Guardrails keep it safe: only
    // create-override events trigger it; only same-ET-day matches are removed;
    // a non-exact (prefix) absorb requires the override title to be multi-word
    // so a short/generic override can't swallow unrelated events; and another
    // create-override is never dropped. Legitimate separate same-day events
    // (trash vs yard-waste collection, back-to-back meetings) are untouched
    // because none of them is a create-override and none shares a title.
    const overrideCollisionIdx = new Set();
    const titleAbsorbs = (ovTitle, otherTitle) => {
        const o = normalizeTitle(ovTitle), x = normalizeTitle(otherTitle);
        if (!o || !x) return false;
        if (o === x) return true;
        // Feed title == override title + trailing suffix. Require the override
        // title to be multi-word so e.g. a "Concert" override can't absorb
        // "Concert Band Showcase".
        return o.includes(' ') && x.startsWith(o + ' ');
    };
    const collisionDay = e => {
        const ms = parseEventInstant(e.date);
        return !isNaN(ms) ? deriveDayET(ms) : (e.date || '').slice(0, 10);
    };
    const overrideCollisions = [];
    deduped.forEach((ovEv, oi) => {
        if (!ovEv._overrideCreated) return;
        const ovDay = collisionDay(ovEv);
        deduped.forEach((other, xi) => {
            if (xi === oi || other._overrideCreated) return;     // skip self + other overrides
            if (overrideCollisionIdx.has(xi)) return;
            if (collisionDay(other) !== ovDay) return;
            if (titleAbsorbs(ovEv.title, other.title)) {
                overrideCollisionIdx.add(xi);
                overrideCollisions.push({ dropped: other.title, kept: ovEv.title, day: ovDay, tag: (other.tags || [])[0] || 'Other' });
            }
        });
    });
    if (overrideCollisions.length > 0) {
        console.log(`🔗 Removed ${overrideCollisions.length} override-collision duplicate(s):`);
        overrideCollisions.forEach(c => console.log(`   ✕ [${c.tag}] "${c.dropped}" (${c.day}) → kept curated "${c.kept}"`));
        const afterCollision = deduped.filter((_, i) => !overrideCollisionIdx.has(i));
        deduped.length = 0;
        Array.prototype.push.apply(deduped, afterCollision);
    }
    // Strip the internal marker so it never lands in events.json.
    deduped.forEach(e => { if (e._overrideCreated) delete e._overrideCreated; });
    // Title capitalization pass (2026-11-09): see tidyTitleCase. Runs after dedupe so the
    // match keys are unaffected; the snapshot key (title|date) changes for the retitled
    // rows, so they read as "new" in Recent Additions ONCE on the landing build.
    { let tidied = 0;
      deduped.forEach(e => { const t2 = tidyTitleCase(e.title, e.orgName); if (t2 !== e.title) { e.title = t2; tidied++; } });
      if (tidied) console.log(`🔤 Title capitalization: ${tidied} title(s) tidied`); }

    // ── Calendar/GetInvolved twin split (2026-09-09) — see
    // CALENDAR_CLUBS_SPLIT_RE. Explicit audience on both copies, so the camps
    // stamp below and the fail-open default never touch them.
    {
        const splitDay = e => { const ms = parseEventInstant(e.date); return !isNaN(ms) ? deriveDayET(ms) : (e.date || '').slice(0, 10); };
        const byDay = new Map();
        deduped.forEach(e => {
            if (!CALENDAR_CLUBS_SPLIT_RE.test(e.title || '')) return;
            const link = (e.sourceLink || '').toLowerCase();
            const side = link.includes('getinvolved.millersville.edu') ? 'clubs' : link.includes('millersville.edu/calendar') ? 'mu' : null;
            if (!side) return;
            const d = splitDay(e);
            if (!byDay.has(d)) byDay.set(d, { mu: [], clubs: [] });
            byDay.get(d)[side].push(e);
        });
        let split = 0;
        for (const [d, g] of byDay) {
            if (!g.mu.length || !g.clubs.length) continue;   // lone copy stays visible to everyone
            g.mu.forEach(e => { e.audience = 'townie-only'; });
            g.clubs.forEach(e => { e.audience = 'mu-only'; });
            split++;
            console.log(`🔀 Split calendar/GetInvolved twins (${d}): "${g.mu[0].title}" → townie-only · "${g.clubs[0].title}" → mu-only`);
        }
        if (split) console.log(`🔀 ${split} calendar/GetInvolved twin pair(s) split by audience`);
    }

    // ── Camps → townie-only (2026-08-11): youth camps + Arts Smarts are
    // advertised to LOCALS only — marauders shouldn't see kids' camps on
    // their timeline. Fills audience ONLY when absent: an explicit audience
    // (including 'public' inherited in the dedupe merge above) always wins.
    // TWIN PREDICATE of app.js isProgramSignup(), minus its deadline /
    // intramural guards (irrelevant at source) — keep the two in lockstep.
    // Runs AFTER dedupe + override cleanup so merged audience signals are
    // already settled (sweep-after-overrides ordering).
    let campsAudienceStamped = 0;
    deduped.forEach(e => {
        if (e.audience) return;
        const tags = e.tags || [];
        const isCampShape = tags.includes('Summer Camp') || tags.includes('Athletic Camp')
            || /arts\s*smarts?/i.test(e.title || '');
        if (isCampShape) { e.audience = 'townie-only'; campsAudienceStamped++; }
    });
    if (campsAudienceStamped > 0) {
        console.log(`🏕️ Stamped ${campsAudienceStamped} camp/Arts Smarts event(s) townie-only`);
    }

    if (exactDupes.length > 0) {
        console.log(`⚠️ Removed ${exactDupes.length} exact duplicates:`);
        exactDupes.forEach(d => console.log(`   ✕ [${d.source}] ${d.title} (${d.date})`));
    }
    if (crossDupes.length > 0) {
        console.log(`🔗 Removed ${crossDupes.length} cross-source duplicates:`);
        crossDupes.forEach(d => {
            const mergedNote = d.merged ? ` [merged: ${d.merged}]` : '';
            console.log(`   ✕ [${d.source}] ${d.title} (${d.date}) → kept ${d.replacedBy}${mergedNote}`);
        });
    }

    deduped.sort((a, b) => new Date(a.date) - new Date(b.date));

    // ===== ETIX TICKET-PAGE ENRICHMENT + FALSE-FREE VETO (2026-08-23) =====
    // Baseline audit: 41 of 55 events carrying specific etix /ticket/p/ links
    // had only placeholder prices, and 11 of those false-advertised a green
    // Free badge on paid events (price 'Free' + ticketLink is exactly the
    // free-badge rule's trigger — the $45 Picasso workshop case). The etix
    // page is authoritative: real price ("Registration: $45") and the MU-
    // students-free-with-ID boilerplate both live there. Cache-backed
    // (etix-cache.json, scraper-owned, repo root — committed hourly by the
    // git add *.json step like every other data file): 7-day refresh, 24h
    // retry backoff on failures with carry-forward of the last good parse
    // (Corn Wagon precedent), sequential fetches with the shared baseHeaders,
    // per-run cap. Steady state ~0-3 fetches/run; cold start ~53. GHA->etix
    // reachability unproven until the landing run — total failure degrades to
    // the veto below, never worse than pre-enrichment behavior. price /
    // ticketLink / muFreeTicket are display fields only — no feed-matching
    // exposure (Hard Rule 7 untouched, events.ics.php untouched).
    const ETIX_PLACEHOLDER_PRICES = new Set(['', 'Free', 'Open To Public', 'Ticket Required', 'Tickets Available']);
    // Hand-verified free-but-ticketed etix pids (etix is challenge-walled, so
    // this is how "$0.00 / Register" pages become truth). Source-agnostic:
    // covers MU Calendar winners AND standalone artsmu rows. Verify the etix
    // page before adding; remove when the show ages out. 2026-09-17.
    const ETIX_KNOWN_FREE_PIDS = new Set([
        // 2026-11-04: five fall pids pruned (Xun Pan 10-03, Kenderdine 10-15,
        // Kauffman 09-27, Strings Faculty 10-24, Octubaween 10-28 -- all past).
        // Brossman/Frisbie 11-05 (p/39204951) deliberately NOT added: the etix
        // page reads "Not On Sale" (registration closed 11-04) -- the veto's
        // `Ticket Required` is the honest floor. Empty set is a valid state.
    ]);
    try {
        const etixCachePath = path.join(__dirname, '../etix-cache.json');
        let etixCache = {};
        try { etixCache = JSON.parse(fs.readFileSync(etixCachePath, 'utf8')) || {}; } catch (_) {}
        const pidOf = link => { const m = /etix\.com\/ticket\/p\/(\d+)/i.exec(link || ''); return m ? m[1] : null; };
        // pid -> a representative full ticketLink (fetch the event's real URL,
        // never a constructed one).
        const pidLinks = new Map();
        for (const ev of deduped) {
            const pid = pidOf(ev.ticketLink);
            if (pid && !pidLinks.has(pid)) pidLinks.set(pid, ev.ticketLink);
        }
        const nowMs = Date.now();
        const ETIX_FRESH_MS = 7 * 24 * 60 * 60 * 1000;  // weekly re-scrape — prices rarely move post-onsale
        const ETIX_RETRY_MS = 24 * 60 * 60 * 1000;      // failures back off a day (don't hammer ~53 URLs hourly when etix is down)
        const ETIX_FETCH_CAP = 60;                      // cold start is ~53 pages; cap guards a runaway
        // Bump when the fetch/parse contract changes — entries stamped with an
        // older pv are treated as stale and re-fetched (v2, 2026-08-24: the
        // 202-challenge finding poisoned 48 entries as ok-but-empty).
        const ETIX_PARSER_VERSION = 2;
        let etixFetched = 0, etixFromCache = 0, etixFailed = 0;
        for (const [pid, link] of pidLinks) {
            const c = etixCache[pid];
            const age = c ? nowMs - (c.fetchedAt || 0) : Infinity;
            // pv mismatch = stale by definition (contract changed under it).
            if (c && c.pv === ETIX_PARSER_VERSION && ((c.ok && age < ETIX_FRESH_MS) || (!c.ok && age < ETIX_RETRY_MS))) { etixFromCache++; continue; }
            if (etixFetched >= ETIX_FETCH_CAP) break;
            etixFetched++;
            try {
                const res = await fetch(link, { headers: baseHeaders, signal: AbortSignal.timeout(15000) });
                // 2026-08-24 landing finding: etix answers non-browser TLS
                // fingerprints with HTTP 202 + EMPTY body (bot challenge).
                // res.ok is true for ANY 2xx, so v1 minted those as 7-day
                // successes. Only a 200 with a real-sized body counts — event
                // pages are tens of KB; anything under 2KB is the challenge
                // shell or an empty answer, and must resolve as FAILURE so
                // the veto (not a fake parse) covers the event.
                if (res.status !== 200) throw new Error('HTTP ' + res.status);
                const body = await res.text();
                if (body.length < 2048) throw new Error('challenge/empty body (' + body.length + 'B)');
                const info = parseEtixTicketInfo(body);
                etixCache[pid] = { price: info.price, muFreeTicket: info.muFreeTicket, ok: true, pv: ETIX_PARSER_VERSION, fetchedAt: nowMs };
            } catch (err) {
                etixFailed++;
                if (c && c.ok && (c.price || c.muFreeTicket)) {
                    // Carry the last good parse forward ONLY when it actually
                    // contains something (v1's ok-but-empty entries carry
                    // nothing worth keeping); date it so the next retry lands
                    // after ETIX_RETRY_MS, not next run.
                    etixCache[pid] = { price: c.price, muFreeTicket: c.muFreeTicket, ok: true, pv: ETIX_PARSER_VERSION, fetchedAt: nowMs - ETIX_FRESH_MS + ETIX_RETRY_MS, carried: true };
                } else {
                    // pv stamped on failures too — otherwise every run treats
                    // them as version-stale and re-fetches HOURLY, defeating
                    // the 24h backoff.
                    etixCache[pid] = { ok: false, pv: ETIX_PARSER_VERSION, fetchedAt: nowMs };
                }
            }
        }
        // Prune pids no longer referenced by any current event (aged-out shows).
        for (const pid of Object.keys(etixCache)) if (!pidLinks.has(pid)) delete etixCache[pid];
        fs.writeFileSync(etixCachePath, JSON.stringify(etixCache, null, 2));
        // Sweep: fill placeholder prices, stamp muFreeTicket, veto false-Frees.
        // A real $ price — including the extractPricing etixEvents table's
        // values — is NEVER overwritten (placeholder-only guard).
        let etixPriced = 0, etixFlagged = 0, etixVetoed = 0;
        for (const ev of deduped) {
            const pid = pidOf(ev.ticketLink);
            if (!pid) continue;
            const c = etixCache[pid];
            // Known-free pid + placeholder price -> venue-confirmed free (same
            // display contract as the artsmu "-- FREE" stamp). A real $ wins.
            if (ETIX_KNOWN_FREE_PIDS.has(pid) && !ev.freeTicket && ETIX_PLACEHOLDER_PRICES.has((ev.price || '').trim())) { ev.price = 'Free'; ev.freeTicket = true; }
            if (c && c.ok) {
                if (c.price && !ev.freeTicket && ETIX_PLACEHOLDER_PRICES.has((ev.price || '').trim())) { ev.price = c.price; etixPriced++; }
                if (c.muFreeTicket) { ev.muFreeTicket = true; etixFlagged++; }
            }
            // False-Free veto: a specific etix purchase link whose price is
            // still exactly 'Free' without the etix page confirming free
            // admission is a paid event we couldn't price — 'Ticket Required'
            // beats a lying green Free badge. (eventIsFree() is exact-match,
            // so this single string flip disarms the badge on every surface.)
            // freeTicket events are venue-confirmed free (artsmu "– FREE" title) — exempt (2026-09-16).
            if (!ev.freeTicket && (ev.price || '').trim() === 'Free' && !(c && c.ok && c.price === 'Free')) { ev.price = 'Ticket Required'; etixVetoed++; }
        }
        console.log(`🎫 Etix enrichment: ${etixPriced} priced, ${etixFlagged} MU-free flagged, ${etixVetoed} false-Free vetoed (cache ${etixFromCache}, fetched ${etixFetched}, failed ${etixFailed})`);
    } catch (e) { console.error('❌ Etix enrichment error:', e.message); recordMiss('etix', 'Etix pricing', e); }
    // Preserve descriptions for the card-detail modal on home/search. Truncate aggressively
    // to keep events.json size manageable — 600 chars is enough for a useful preview.
    deduped.forEach(e => {
        if (e.description && typeof e.description === 'string') {
            // Strip HTML tags, decode entities via the shared decodeEntities
            // helper (2026-08-07 -- the inline 4-entity chain here missed
            // &ndash;/&ldquo;/&rdquo;/&rsquo;, which rendered as raw text in
            // GetInvolved descriptions on cards + the event modal), then
            // collapse whitespace. Decode-before-truncate also stops the 600
            // cut from splitting an entity mid-sequence.
            const plain = decodeEntities(e.description.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
            // Surrogate-safe cut (2026-11-23): slice(0, 600) can land between the two
            // halves of an emoji; the lone half makes events.json unreadable to jq
            // (smoke test) and PHP json_decode (events.ics.php). Drop it.
            e.description = plain.length > 600 ? plain.slice(0, 600).replace(/[\uD800-\uDBFF]$/, '').trim() + '…' : plain;
            if (!e.description) delete e.description;
        } else {
            delete e.description;
        }
        // Title + location get the same decode (2026-08-07): single-line
        // fields that feeds pre-encode too. Raw entities in `location`
        // additionally pollute normVenue tokens on the app's venue-matching
        // side ("&ndash;" survives punctuation-stripping as a literal
        // "ndash" word). Every render site escHtml's these, so decoded
        // <'s and &'s stay inert text.
        if (typeof e.title === 'string')    e.title    = decodeEntities(e.title).replace(/\s+/g, ' ').trim();
        if (typeof e.location === 'string') e.location = decodeEntities(e.location).replace(/\s+/g, ' ').trim();
    });
    // Gated-rows register (2026-11-24): read each row's private _gate (the classifier
    // rule that said mu-only) into the review register and DELETE it, before anything
    // below serializes the rows. Placed after every audience-changing pass (club-sport
    // override, alumni routing, calendar/GetInvolved twin split). See buildGatedRegister.
    let gatedOut = null;
    try { gatedOut = buildGatedRegister(deduped); }
    catch (e) { console.log(`  ⚠️ gated register error: ${e.message}`); deduped.forEach(ev => { if (ev && '_gate' in ev) delete ev._gate; }); }
    // Slim pass before write: events.json gets fetched by every page load and
    // is the largest file the frontend downloads. Strip empty/redundant fields
    // and drop pretty-printing — the file is consumed by code, not humans, so
    // 2-space indent on a 1200-event array adds ~25KB of pure whitespace.
    //
    // Fields removed if empty/falsy: description (already handled above),
    // image, location, ticketLink, streamLink, sourceLink, price,
    // categories (redundant with tags array), benefits (rarely populated),
    // periodScores when no labels, gameScore/gameResult on future games.
    //
    // Don't touch: title, date, tags, audience, _dateMs (added at runtime
    // anyway, but harmless if scraper accidentally emits it).
    const SLIM_FIELDS = ['image', 'location', 'ticketLink', 'streamLink', 'sourceLink', 'price', 'benefits', 'interests', 'org', 'orgName', 'orgShortName', 'category', 'categories', 'kidFriendly', 'isLive', 'periodScores'];
    let beforeBytes = 0, afterBytes = 0;
    try { beforeBytes = JSON.stringify(deduped, null, 2).length; } catch(_) {}
    for (const ev of deduped) {
        for (const field of SLIM_FIELDS) {
            const val = ev[field];
            if (val === '' || val === null || val === undefined) {
                delete ev[field];
            } else if (Array.isArray(val) && val.length === 0) {
                delete ev[field];
            } else if (field === 'kidFriendly' && val === false) {
                // Default-false; only emit when true (saves a key per non-kidFriendly event).
                delete ev[field];
            } else if (field === 'isLive' && val === false) {
                delete ev[field];
            } else if (field === 'periodScores' && (!val.labels || val.labels.length === 0)) {
                delete ev[field];
            }
        }
    }
    // Strip C0/C1 control chars from all event string fields BEFORE
    // serializing. A stray char like U+0002 (a mangled "multi-day") is valid
    // once JSON-escaped, but Google's structured-data parser rejects it
    // ("Incorrect value type"), and it renders as a gap on cards. Keep
    // tab/newline/CR. (2026-08-07 fix: this pass previously ran AFTER
    // JSON.stringify(deduped) and iterated the pre-dedupe `events` array --
    // the serialized file never saw the strip, so the documented
    // sanitization was a no-op on disk. Reordered + retargeted.)
    const CTRL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;
    // Lone-surrogate backstop (2026-11-23): half an emoji anywhere in a string
    // field serializes as a bare \ud83d escape -- valid for browsers, fatal for
    // jq and PHP json_decode (the smoke test failed and every iCal feed 503'd).
    const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
    for (const ev of deduped) for (const k in ev) if (typeof ev[k] === 'string') ev[k] = ev[k].replace(CTRL, ' ').replace(LONE_SURROGATE, '');
    const slimJson = JSON.stringify(deduped);  // No pretty-print — wire format
    afterBytes = slimJson.length;
    fs.writeFileSync(path.join(__dirname, '../events.json'), slimJson);
    if (beforeBytes > 0) {
        const reductionPct = Math.round((1 - afterBytes / beforeBytes) * 100);
        console.log(`💾 events.json: ${(afterBytes/1024).toFixed(1)}KB (${reductionPct}% smaller than pretty-printed)`);
        // skipped.json (2026-11-09): the skipped-by-rule register, for the status page's
        // "Skipped by rule" card. Operator-only; the site never fetches it. Written every
        // run (an empty register still writes, so a missing file means an old scrape.js).
        try {
            const skipTotal = Object.values(skipRegister.counts).reduce((a, b) => a + b, 0);
            const skipListed = Object.values(skipRegister.items).reduce((a, l) => a + l.length, 0);
            const skippedOut = {
                generatedAt: new Date().toISOString(),
                scope: 'content-rule skips only — no date-window drops, no duplicates; gated (mu-only/townie-only) rows are emitted, not listed here',
                itemCap: SKIP_ITEM_CAP,
                labels: SKIP_REASON_LABELS,
                counts: skipRegister.counts,
                items: skipRegister.items
            };
            fs.writeFileSync(path.join(__dirname, '../skipped.json'), JSON.stringify(skippedOut, null, 1));
            console.log(`🗂 Skipped by rule: ${skipTotal} row(s) across ${Object.keys(skipRegister.counts).length} reason(s), ${skipListed} listed in skipped.json`);
        } catch (e) { console.log(`  ⚠️ skipped.json write error: ${e.message}`); }
    }
    // gated.json (2026-11-24): the gated-rows register for the status page's "Gated to
    // Students" card. Operator-only; the site never fetches it. Written every run.
    if (gatedOut) {
        try {
            fs.writeFileSync(path.join(__dirname, '../gated.json'), JSON.stringify(gatedOut, null, 1));
            const perRule = GATE_RULE_ORDER.filter(r => gatedOut.counts[r]).map(r => `${r} ${gatedOut.counts[r].rows}/${gatedOut.counts[r].titles}`).join(' · ');
            console.log(`🔒 Gated to students: ${gatedSummary.rows} upcoming row(s) / ${gatedSummary.titles} title(s) across ${Object.keys(gatedOut.counts).length} rule(s)${perRule ? ' — ' + perRule : ''}; ${gatedSummary.other} other mu-only row(s) not from the classifier${gatedSummary.other ? ' (' + Object.keys(gatedOut.other.bySource).map(k => k + ' ' + gatedOut.other.bySource[k]).join(' · ') + ')' : ''}`);
        } catch (e) { console.log(`  ⚠️ gated.json write error: ${e.message}`); }
    }

    // --- schema.org Event JSON-LD for Google rich results -----------------
    // Generate an ItemList of upcoming events and bake it into index.html
    // between the <!-- JSONLD:START --> / <!-- JSONLD:END --> markers. We do
    // this at build time (not in app.js) because Google needs the structured
    // data present in the served HTML — the client-side render isn't reliably
    // crawled. Marker-bounded string replacement ONLY: we never sed/regex the
    // whole HTML (a prior sed incident truncated tags), and if the markers are
    // missing we log and skip rather than touching the file, so a future
    // index.html edit that drops the markers can't corrupt the page or fail
    // the deploy.
    try {
        const { generateEventJsonLd } = require('../lib/eventJsonLd.js');
        const jsonld = generateEventJsonLd(deduped, { now: Date.now() });
        const idxPath = path.join(__dirname, '../index.html');
        const START = '<!-- JSONLD:START -->';
        const END = '<!-- JSONLD:END -->';
        let html = fs.readFileSync(idxPath, 'utf8');
        const sIdx = html.indexOf(START);
        const eIdx = html.indexOf(END);
        if (sIdx === -1 || eIdx === -1 || eIdx < sIdx) {
            console.warn('⚠ JSON-LD markers not found in index.html — skipped (no events markup injected)');
        } else if (!jsonld) {
            console.warn('⚠ no qualifying events for JSON-LD — leaving markers empty');
            // Clear any stale content between markers.
            const before = html.slice(0, sIdx + START.length);
            const after = html.slice(eIdx);
            const cleared = before + '\n    ' + after;
            if (cleared !== html) fs.writeFileSync(idxPath, cleared);
        } else {
            const before = html.slice(0, sIdx + START.length);
            const after = html.slice(eIdx);
			const injected = before + '\n    <script type="application/ld+json" id="events-jsonld">' + jsonld + '</script>\n    ' + after;
            fs.writeFileSync(idxPath, injected);
            const count = (jsonld.match(/"@type":"Event"/g) || []).length;
            console.log(`🔎 JSON-LD: injected ${count} upcoming events into index.html (${(Buffer.byteLength(jsonld, 'utf8') / 1024).toFixed(1)} KB)`);
        }
    } catch (e) {
        // Never let SEO markup break the scrape/deploy.
        console.warn('⚠ JSON-LD generation/injection failed (continuing):', e.message);
    }
    // Sibling metadata file for the frontend's "last updated" display. Kept separate so we
    // don't have to change the events.json array-shape that tons of code reads from.
    const metaPath = path.join(__dirname, '../events-meta.json');
    fs.writeFileSync(metaPath, JSON.stringify({
        generatedAt: new Date().toISOString(),
        eventCount: deduped.length
    }, null, 2));
    console.log(`📊 Total events saved: ${deduped.length} (${deduped.filter(e=>e.image).length} with images, ${deduped.filter(e=>e.description).length} with descriptions)`);

    // ===== EVENT DIFF TRACKING (operator self-check) =====
    // Track what's new run-over-run. Each cron compares current event keys
    // against the previous run's snapshot; truly new keys get added to a
    // rolling 7-day "recently added" list with the source + start date so the
    // status dashboard can show "the scraper is actively finding new stuff."
    //
    // Storage: events-snapshot.json (gitignored from deploy via excludes —
    // it's runtime state, not source). Schema:
    //   {
    //     lastSnapshotAt: ISO,
    //     currentKeys: [string],
    //     recentlyAdded: [{ key, firstSeenAt, title, source, date }]
    //   }
    //
    // First-run handling: if no snapshot file exists, we record the current
    // snapshot but skip the diff — otherwise the very first deploy would
    // falsely report all ~1000 events as "new." A `firstSeenAt: snapshot
    // creation time` is fine for later runs since at that point everything
    // older than 7 days falls out of the window naturally.
    let recentlyAddedForStatus = [];
    let addedThisRun = 0;
    try {
        const snapshotPath = path.join(__dirname, '../events-snapshot.json');
        const evKey = (e) => (e.title || '') + '|' + (e.date || '');

        let previous = null;
        try {
            previous = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
            if (!previous || !Array.isArray(previous.currentKeys)) previous = null;
        } catch (_) { /* first run or corrupt — fall through */ }

        const currentKeys = deduped.map(evKey);
        const currentKeySet = new Set(currentKeys);

        // Carry forward recentlyAdded entries that are still within the
        // 7-day window AND still present in the current scrape (i.e. haven't
        // been deduped away or rolled past their date). Prune the rest.
        const sevenDaysAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
        const carryForward = (previous?.recentlyAdded || []).filter(entry => {
            if (!entry.firstSeenAt || !entry.key) return false;
            const seenMs = new Date(entry.firstSeenAt).getTime();
            if (isNaN(seenMs) || seenMs < sevenDaysAgo) return false;
            return currentKeySet.has(entry.key);
        });

        // Compute deltas. New keys = current - previous. Skip on first run.
        let newEntries = [];
        if (previous) {
            const previousKeySet = new Set(previous.currentKeys);
            const carriedKeys = new Set(carryForward.map(c => c.key));
            const nowIso = new Date().toISOString();
            for (const ev of deduped) {
                const k = evKey(ev);
                if (previousKeySet.has(k) || carriedKeys.has(k)) continue;
                // Determine source for display. First tag is usually the
                // canonical source (MU/PM/Borough/etc.); fall back to
                // 'Other' if no tags.
                const source = (ev.tags && ev.tags[0]) || 'Other';
                newEntries.push({
                    key: k,
                    firstSeenAt: nowIso,
                    title: ev.title || '(untitled)',
                    source,
                    date: ev.date || null
                });
            }
            addedThisRun = newEntries.length;
            if (newEntries.length > 0) {
                console.log(`📥 ${newEntries.length} new event(s) since last cron`);
            }
        } else {
            console.log(`📥 First run — recording baseline snapshot (no diff)`);
        }

        // Merge carried-forward + new, sorted newest-first.
        const merged = [...newEntries, ...carryForward];
        merged.sort((a, b) => (b.firstSeenAt || '').localeCompare(a.firstSeenAt || ''));

        // Persist for next run. Keep top 200 recently-added entries to
        // bound file size; at ~150 bytes each that's ~30KB.
        // sourceLastGood (2026-09-17): ISO of the last run that harvested each PM feed
        // successfully. Drives the 24h carry-forward cap; a failed feed keeps its old
        // stamp so the cap measures time since real data, not since the last attempt.
        const prevLastGood = (previous && previous.sourceLastGood) || {};
        const nowIsoForLastGood = new Date().toISOString();
        const snapshot = {
            lastSnapshotAt: new Date().toISOString(),
            currentKeys,
            recentlyAdded: merged.slice(0, 200),
            sourceLastGood: {
                general: pmCarry.ok.general ? nowIsoForLastGood : (prevLastGood.general || null),
                athletics: pmCarry.ok.athletics ? nowIsoForLastGood : (prevLastGood.athletics || null),
                manor: pmCarry.ok.manor ? nowIsoForLastGood : (prevLastGood.manor || null),   // 2026-10-07
                eckert: pmCarry.ok.eckert ? nowIsoForLastGood : (prevLastGood.eckert || null)   // 2026-11-09
            },
            // sourceLastTry (2026-12-15): when the Manor calendar was last ASKED for, good or bad.
            // Later than sourceLastGood.manor = the last try failed (manorFetchPlan waits 2 h).
            sourceLastTry: { manor: pmCarry.manorTried ? nowIsoForLastGood : ((previous && previous.sourceLastTry && previous.sourceLastTry.manor) || null) },
            // sideLastGood / feedRows (2026-12-08, phase 3): side-file and link stamps, and the
            // fetched rows of keepRows sources (a failed source keeps its previous stored rows).
            sideLastGood: { ...sideState.last },
            feedRows: { ...feedState.store, ...feedState.rows },
            // feedLastGood (2026-12-08): per event source, the last GOOD run and how many rows it
            // added ({ good, n }). A failed source keeps its old entry, so the 24h cap is absolute.
            feedLastGood: (() => {
                const o = { ...feedState.last };
                for (const [k, n] of Object.entries(feedState.ok)) o[k] = { good: nowIsoForLastGood, n };
                return o;
            })(),
            // resultLastGood (2026-12-08): ISO of the last GOOD fetch per Penn Manor score source
            // (District 3 per sport, wrestling per page, Hudl). A failed source keeps its old stamp.
            resultLastGood: (() => {
                const o = { ...pmRes.lastGood };
                if (!pmRes.d3All) for (const n of pmRes.d3Tried) if (!pmRes.d3Failed.has(n)) o['D3:' + n] = nowIsoForLastGood;
                if (pmRes.pawTried && !pmRes.pawAll) for (const g of ['Boys', 'Girls']) if (!pmRes.pawFailed.has(g)) o['PAW:' + g] = nowIsoForLastGood;
                if (pmRes.hudlOk) o.Hudl = nowIsoForLastGood;
                return o;
            })()
        };
        fs.writeFileSync(snapshotPath, JSON.stringify(snapshot));

        // Pass top 10 to the status writer below for dashboard display.
        recentlyAddedForStatus = merged.slice(0, 10);
    } catch (e) {
        console.log(`  ⚠️ Event diff tracking error: ${e.message}`);
    }

    // ===== STATUS DASHBOARD DATA =====
    // Companion stats file consumed by /status.html. Computed from the final
    // deduped array so it reflects the TRUE state shipped to users, not raw
    // fetch counts (which would inflate totals before cross-source dedupe).
    // Separate from events-meta.json so the frontend's "last updated" code
    // stays stable on a simple schema while this file grows as we add metrics.
    try {
        const bySourceCount = (sourceTag, extraFilter = () => true) =>
            deduped.filter(e => (e.tags || []).includes(sourceTag) && extraFilter(e)).length;
        // Per-source date range. For each source filter, find the earliest and
        // latest event start date and emit ISO date strings. Powers the
        // "what time window does this number cover?" annotation on the status
        // dashboard — "351 events" is opaque, "351 events from Sep 15 → Aug
        // 30" tells you whether a source is providing 11 months of forward
        // visibility or just last week.
        // Returns null when no events match the filter (so the dashboard can
        // skip the line cleanly rather than rendering "—" placeholders).
        // Note: parses e.date here rather than reading a precomputed _dateMs
        // because _dateMs is an app.js runtime annotation, not part of the
        // events.json schema. The N=~1500 events make this trivial.
        const dateRangeFor = (sourceTag, extraFilter = () => true) => {
            const matched = deduped.filter(e => (e.tags || []).includes(sourceTag) && extraFilter(e));
            if (matched.length === 0) return null;
            let minMs = Infinity, maxMs = -Infinity;
            for (const e of matched) {
                const ms = new Date(e.date).getTime();
                if (!Number.isFinite(ms)) continue;
                if (ms < minMs) minMs = ms;
                if (ms > maxMs) maxMs = ms;
            }
            if (!Number.isFinite(minMs)) return null;
            return {
                earliest: new Date(minMs).toISOString(),
                latest: new Date(maxMs).toISOString()
            };
        };
        // Predicate-only variant of dateRangeFor, for feeds identified by
        // sourceLink / tag-set rather than a single tag (artsmu, camps.json).
        // Same return shape and null-on-empty behavior.
        // Same range, over an explicit row list instead of a deduped predicate
        // (artsmu reports the rows it fetched, 2026-11-05).
        const dateRangeForRows = (rows) => dateRangeForPred(e => rows.includes(e), rows);
        const dateRangeForPred = (pred, rows = deduped) => {
            const matched = rows.filter(pred);
            if (matched.length === 0) return null;
            let minMs = Infinity, maxMs = -Infinity;
            for (const e of matched) {
                const ms = new Date(e.date).getTime();
                if (!Number.isFinite(ms)) continue;
                if (ms < minMs) minMs = ms;
                if (ms > maxMs) maxMs = ms;
            }
            if (!Number.isFinite(minMs)) return null;
            return {
                earliest: new Date(minMs).toISOString(),
                latest: new Date(maxMs).toISOString()
            };
        };
        const pastSports = deduped.filter(e =>
            (e.tags || []).includes('Athletics') || (e.tags || []).includes('Athletic Competitions')
        ).filter(e => e.gameResult && e.gameScore);
        const status = {
            generatedAt: new Date().toISOString(),
            totalEvents: deduped.length,
            withDescription: deduped.filter(e => e.description).length,
            withImage: deduped.filter(e => e.image).length,
            familyFriendly: deduped.filter(e => e.kidFriendly).length,
            // 2026-11-12: scrape-time interest counts (scripts/interests.js) — the
            // review surface for the /events chip row. A key that collapses to 0
            // means a source's tags moved; a key that balloons means a keyword
            // needs a negative.
            interests: (() => {
                const c = {};
                for (const e of deduped) for (const k of (e.interests || [])) c[k] = (c[k] || 0) + 1;
                return c;
            })(),
            // Events happening TODAY in Eastern Time. Surfaces what users see
            // when they open the app right now — useful sanity check after a
            // scrape ("did Friday's slate land?") and a more operationally
            // meaningful number than a 1-year forward count for daily ops.
            // Computed via deriveDayET so the cutoff matches user-facing date
            // logic (no UTC drift on late-night runs).
            eventsToday: (() => {
                const todayET = deriveDayET(Date.now());
                return deduped.filter(e => {
                    const ms = parseEventInstant(e.date);
                    if (isNaN(ms)) return false;
                    return deriveDayET(ms) === todayET;
                }).length;
            })(),
            // Per-source counts (after dedupe)
            sources: {
                muAthletics: bySourceCount('MU', e => (e.tags || []).includes('Athletics') || (e.tags || []).includes('Athletic Competitions')),
                muCalendar: bySourceCount('MU', e => !(e.tags || []).includes('Athletics') && !(e.tags || []).includes('Clubs/Orgs') && !isArtsmuEvent(e) && !isCampsAlumniEvent(e) && !isEckertEvent(e)),
                // Un-folded from muCalendar 2026-08-07 (D1/D2b): both feeds
                // previously hid inside the calendar count, so either dying
                // was invisible to the per-source degradation detector.
                // Rows the feed delivered, NOT post-merge survivors (2026-11-05):
                // MU Calendar now lists the Ware season, so survivors fell 20 -> 2
                // with nothing wrong. Merge breakdown lives in `artsmuMerge` below.
                artsmu: artsmuFetched.length,
                // Eckert Art Gallery (2026-11-09): rows the page DELIVERED, like artsmu --
                // a gallery row that merged into its calendar twin still counts as alive.
                // 0–2 is the normal range (receptions, not a calendar); NOISE_FLOOR keeps
                // the dashboard quiet at these counts.
                eckert: eckertFetched.length,
                campsAlumni: deduped.filter(isCampsAlumniEvent).length,
                muGetInvolved: bySourceCount('Clubs/Orgs'),
                pennManor: bySourceCount('PM'),
                borough: bySourceCount('Borough'),
                vfw: bySourceCount('VFW'),
                // Phantom Power events are tagged ['Other', 'Live Music'] — there's
                // no 'Phantom Power' tag. Count by `location === 'Phantom Power'`
                // instead, which is how the scraper actually identifies them
                // (set in both the Eventbrite-LD-JSON and JamBase emit sites).
                // This used to incorrectly read 0 because we were looking for a
                // tag that doesn't exist; the events were always being scraped,
                // just not counted on the dashboard.
                phantomPower: deduped.filter(e => e.location === 'Phantom Power').length,
                community: bySourceCount('Community'),
                manor: bySourceCount('Manor'),
                raneyCellars: bySourceCount('Raney Cellars'),
                theBackyard: bySourceCount('The Backyard'),
                // Enrichment count (not events). Number of MU athletic events
                // that got a Hudl/PSAC streamLink this run. Watched by the
                // status dashboard's per-source degradation detector — the
                // entire Hudl block silently broke once already (returned 0
                // schedule entries for months) and the existing source-count
                // monitors couldn't catch it because Hudl is enrichment, not
                // a source. This metric closes that blind spot.
                muHudlBroadcasts: muHudlMatchCount
            },
            // Per-source date ranges — earliest and latest event start in each
            // source. Keys mirror `sources` above so the status dashboard can
            // join them by key. muHudlBroadcasts is excluded since it's an
            // enrichment count, not a set of events with their own dates.
            sourceDateRanges: {
                muAthletics: dateRangeFor('MU', e => (e.tags || []).includes('Athletics') || (e.tags || []).includes('Athletic Competitions')),
                muCalendar: dateRangeFor('MU', e => !(e.tags || []).includes('Athletics') && !(e.tags || []).includes('Clubs/Orgs') && !isArtsmuEvent(e) && !isCampsAlumniEvent(e) && !isEckertEvent(e)),
                artsmu: dateRangeForRows(artsmuFetched),   // fetched rows, to match the count (2026-11-05)
                eckert: dateRangeForRows(eckertFetched),   // 2026-11-09
                campsAlumni: dateRangeForPred(isCampsAlumniEvent),
                muGetInvolved: dateRangeFor('Clubs/Orgs'),
                pennManor: dateRangeFor('PM'),
                borough: dateRangeFor('Borough'),
                vfw: dateRangeFor('VFW'),
                phantomPower: (() => {
                    const m = deduped.filter(e => e.location === 'Phantom Power');
                    if (m.length === 0) return null;
                    const stamps = m.map(e => new Date(e.date).getTime()).filter(Number.isFinite);
                    if (stamps.length === 0) return null;
                    return {
                        earliest: new Date(Math.min(...stamps)).toISOString(),
                        latest: new Date(Math.max(...stamps)).toISOString()
                    };
                })(),
                community: dateRangeFor('Community'),
                manor: dateRangeFor('Manor'),
                raneyCellars: dateRangeFor('Raney Cellars'),
                theBackyard: dateRangeFor('The Backyard')
            },
            // Stale-source detection. For each source, compute the newest event
            // date currently in the data, then compare against the same source's
            // newest date from prior days in status-history.json. If it hasn't
            // moved in N days, the source has likely stopped publishing — even
            // though count-based monitoring (compareSource above) is still
            // happy because the count itself is steady.
            //
            // This catches the failure mode where Borough's iCal feed stops
            // updating but already had 200+ events in the buffer: count stays
            // at 200, every count-based monitor reads "healthy", but in fact
            // no new events have appeared in weeks and the source is dead.
            //
            // Per-source thresholds tuned to expected publish cadence — sparse
            // sources get longer windows so they don't false-positive during
            // their natural dry spells. Tuning is conservative; better to miss
            // a slow real-world stall than nag about VFW being quiet for a few
            // weeks (it normally is).
            //
            // Returns null entries for sources with no events (avoids divide-by-
            // missing-data edge cases in status.html). status.html renders the
            // value as a hint when daysSinceMoved exceeds the threshold.
            staleness: (() => {
                const out = {};
                const newestPerSource = {
                    muAthletics: dateRangeFor('MU', e => (e.tags || []).includes('Athletics') || (e.tags || []).includes('Athletic Competitions'))?.latest,
                    muCalendar: dateRangeFor('MU', e => !(e.tags || []).includes('Athletics') && !(e.tags || []).includes('Clubs/Orgs') && !isArtsmuEvent(e) && !isCampsAlumniEvent(e) && !isEckertEvent(e))?.latest,
                    artsmu: dateRangeForRows(artsmuFetched)?.latest,
                    eckert: dateRangeForRows(eckertFetched)?.latest,   // 2026-11-09
                    campsAlumni: dateRangeForPred(isCampsAlumniEvent)?.latest,
                    muGetInvolved: dateRangeFor('Clubs/Orgs')?.latest,
                    pennManor: dateRangeFor('PM')?.latest,
                    borough: dateRangeFor('Borough')?.latest,
                    vfw: dateRangeFor('VFW')?.latest,
                    phantomPower: (() => {
                        const m = deduped.filter(e => e.location === 'Phantom Power');
                        if (m.length === 0) return null;
                        const stamps = m.map(e => new Date(e.date).getTime()).filter(Number.isFinite);
                        return stamps.length === 0 ? null : new Date(Math.max(...stamps)).toISOString();
                    })(),
                    community: dateRangeFor('Community')?.latest,
                    manor: dateRangeFor('Manor')?.latest,
                    raneyCellars: dateRangeFor('Raney Cellars')?.latest,
                    theBackyard: dateRangeFor('The Backyard')?.latest
                };
                for (const [key, latestIso] of Object.entries(newestPerSource)) {
                    if (!latestIso) { out[key] = null; continue; }
                    out[key] = { newest: latestIso.slice(0, 10) };
                }
                return out;
            })(),
            sports: {
                total: deduped.filter(e =>
                    (e.tags || []).includes('Athletics') || (e.tags || []).includes('Athletic Competitions')
                ).length,
                scored: pastSports.length,
                wins: pastSports.filter(e => e.gameResult === 'W').length,
                losses: pastSports.filter(e => e.gameResult === 'L').length,
                ties: pastSports.filter(e => e.gameResult === 'T' || e.gameResult === 'N').length
            },
            // Open registrations — youth sports signups + PM community events
            // that carry a registrationDeadline. The scraper has already dropped
            // any whose deadline passed, so every one of these is currently open.
            // `next2Weeks` mirrors exactly what the homepage "Upcoming Signups"
            // section surfaces to townies, so a 0 here when signups are expected
            // is an early warning that the upstream source (the Event Candidates
            // sheet / youth-sports-registration.json) went empty.
            registrations: (() => {
                const now = Date.now();
                const TWO_WEEKS = 14 * 24 * 60 * 60 * 1000;
                const regs = deduped
                    .filter(e => e.registrationDeadline)
                    .map(e => new Date(e.registrationDeadline).getTime())
                    .filter(Number.isFinite);
                const next2Weeks = regs.filter(dl => dl >= now && (dl - now) <= TWO_WEEKS).length;
                const nextClose = regs.length
                    ? new Date(Math.min(...regs)).toISOString().slice(0, 10)
                    : null;
                // Open-ended registrations (closesTBA) aren't events, so they're
                // not in `deduped` — count them straight from the registrations
                // file. These never auto-expire (no deadline), so surfacing the
                // count keeps evergreen entries from being forgotten in the sheet.
                let openNoDeadline = 0;
                try {
                    const ysr = JSON.parse(fs.readFileSync(path.join(__dirname, '../youth-sports-registration.json'), 'utf8'));
                    openNoDeadline = (ysr.registrations || [])
                        .filter(r => r && r.status === 'active' && r.closesTBA === true).length;
                } catch (_) {}
                return { open: regs.length, next2Weeks, nextClose, openNoDeadline };
            })(),
            // Review queue — read from candidates-status.json, which
            // sync-candidates.js writes earlier in this same cron (sync runs
            // before scrape). Lets the dashboard show how many Event Candidates
            // sheet rows await approval and how many past-dated rows are clutter.
            // Reading it here (and folding into status.json) means the dashboard
            // never depends on candidates-status.json being deployed. If the
            // file is missing (sync skipped/failed this run) the field is null
            // and the dashboard hides the card.
            reviewQueue: (() => {
                try {
                    const cs = JSON.parse(fs.readFileSync(path.join(__dirname, '../candidates-status.json'), 'utf8'));
                    return {
                        pendingFuture: cs.pendingFuture ?? null,
                        pendingPast: cs.pendingPast ?? null,
                        pendingBySource: cs.pendingBySource || {},
                        stalePast: cs.stalePast ?? null,
                        lastSyncAt: cs.lastRunAt || null
                    };
                } catch (_) { return null; }
            })(),
            // Form-submissions backlog (2026-09-03) — the submissions sheet's twin of
            // reviewQueue; null when §8 didn't run (fetch failed) so the card omits it.
            submissionsQueue,
            // artsmu merge breakdown (2026-11-05): the dashboard shows "merged w/ MU
            // Calendar" beside the fetched count so a feed that is alive but fully
            // absorbed no longer looks dead. standalone = artsmu rows shipped as-is.
            artsmuMerge: {
                fetched: artsmuFetched.length,
                merged: crossDupes.filter(d => d.artsmuLoser).length,
                standalone: deduped.filter(isArtsmuEvent).length
            },
            // SOURCE HEALTH INVARIANTS (2026-09-05). Absolute floors, NOT median-relative.
            // Why: the dashboard's per-source degradation detector compares against a
            // rolling 7-day median, so a metric that has been wrong long enough becomes
            // its own baseline - muHudlBroadcasts read 0 for weeks unflagged, and Penn
            // Manor athletics quietly shrank to a 6-day horizon. Each check here has a
            // fixed threshold and a plain-English detail; status.json consumers (the
            // weekly monitor, status.html) can read `sourceHealth.failing` directly.
            //   *.horizonDays  - newest event date minus today. A paginated feed whose
            //                    horizon collapses (PM athletics: 365d -> 6d) = pagination
            //                    died upstream, regardless of the count.
            //   *.count        - in-season floor for the two athletics feeds.
            //   muHudl.pairRatio / pmHudl.matched - broadcasts that reached the pairing
            //                    step must mostly attach; 0 attached with many in window =
            //                    title/schema drift (the 2026-09-05 shape).
            // Off-season gating: count floors skip Jun/Jul; horizon floors skip Apr-Jul.
            sourceHealth: (() => {
                const DAY = 86400000, nowMs = Date.now();
                const monthET = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', month: 'numeric' }).format(nowMs));
                const athleticsSeason = monthET !== 6 && monthET !== 7;          // count floors: Aug-May
                const athleticsHorizonSeason = monthET >= 8 || monthET <= 3;      // horizon floors: Aug-Mar (spring schedules end in May, so Apr/May horizons legitimately shrink)
                const isAth = e => (e.tags || []).includes('Athletics') || (e.tags || []).includes('Athletic Competitions');
                const checks = [];
                const add = (key, ok, detail) => checks.push({ key, ok, ...detail });
                const horizon = (range) => range?.latest ? Math.round((new Date(range.latest).getTime() - nowMs) / DAY) : null;
                const horizonCheck = (key, range, minDays, gate = true) => {
                    const h = horizon(range);
                    add(`${key}.horizonDays`, !gate || (h !== null && h >= minDays), { value: h, min: minDays, skipped: !gate });
                };
                horizonCheck('pennManorAthletics', dateRangeFor('PM', isAth), 45, athleticsHorizonSeason);
                horizonCheck('muAthletics', dateRangeFor('MU', isAth), 60, athleticsHorizonSeason);
                horizonCheck('muCalendar', dateRangeFor('MU', e => !isAth(e) && !(e.tags || []).includes('Clubs/Orgs') && !isArtsmuEvent(e) && !isCampsAlumniEvent(e) && !isEckertEvent(e)), 30);
                horizonCheck('borough', dateRangeFor('Borough'), 21);
                const pmAthCount = bySourceCount('PM', isAth);
                // Carried-forward rows populate the display, but the FEED failed -- stay red.
                add('pennManorAthletics.count', !athleticsSeason || (pmAthCount >= 150 && !pmCarry.athletics), { value: pmAthCount, min: 150, skipped: !athleticsSeason, ...(pmCarry.athletics ? { carriedForward: pmCarry.athletics } : {}) });
                const muAthCount = bySourceCount('MU', isAth);
                add('muAthletics.count', !athleticsSeason || muAthCount >= 100, { value: muAthCount, min: 100, skipped: !athleticsSeason });
                // Penn Manor GENERAL calendar (block 2, non-athletic PM rows: board, concerts,
                // ceremonies). Added 2026-09-17 after its iCal export died and 0 rows harvested
                // for 28 hours behind a green "8/8". Floor is low on purpose — the general loop
                // drops most district rows as noise — but zero is never right during the school
                // year. Skipped in July only (the board still meets in June and August).
                const pmGenCount = bySourceCount('PM', e => !isAth(e));
                add('pennManorGeneral.count', monthET === 7 || (pmGenCount >= 10 && !pmCarry.general), { value: pmGenCount, min: 10, skipped: monthET === 7, ...(pmCarry.general ? { carriedForward: pmCarry.general } : {}) });
                // Manor Township (2026-10-07): government meetings run year-round, so zero is
                // never right; the 17:45Z 403 shipped 0 rows behind a green 9/9. Floor is low
                // (typically ~40 rows). Carried-forward rows keep this RED -- the FEED failed.
                const manorCount = bySourceCount('Manor');
                add('manor.count', manorCount >= 10 && !pmCarry.manor, { value: manorCount, min: 10, ...(pmCarry.manor ? { carriedForward: pmCarry.manor } : {}), ...(pmCarry.manorRested ? { reusedBetweenFetches: pmCarry.manorRested } : {}), ...(pmCarry.manorViaRelay ? { pagesViaRelay: pmCarry.manorViaRelay } : {}) });
                const ratio = muHudlInWindow ? muHudlMatchCount / muHudlInWindow : null;
                add('muHudl.pairRatio', muHudlInWindow < 10 || ratio >= 0.5, { matched: muHudlMatchCount, inWindow: muHudlInWindow, value: ratio === null ? null : Number(ratio.toFixed(2)), min: 0.5 });
                add('pmHudl.matched', pmHudlWithBroadcasts === 0 || pmHudlMatched > 0, { matched: pmHudlMatched, withBroadcasts: pmHudlWithBroadcasts });
                // Event sources (2026-12-08): a carried source keeps its rows on the site, but its FEED
                // failed -- stay red, like the Penn Manor / Manor / Eckert carries above.
                add('feeds.carried', Object.keys(feedState.carried).length === 0, { value: Object.keys(feedState.carried).length, ...(Object.keys(feedState.carried).length ? { carriedForward: { ...feedState.carried } } : {}) });
                // Penn Manor results (2026-12-08): carried-forward results keep the display whole, but a
                // score SOURCE failed -- stay red, like the carried feeds above.
                const pmResCarried = deduped.filter(e => e.resultCarried).length;
                add('pmResults.carried', pmResCarried === 0, { value: pmResCarried, ...(pmResCarried ? { carriedForward: pmResCarried, sources: Object.keys(pmRes.byKey) } : {}) });
                const failing = checks.filter(c => !c.ok).map(c => c.key);
                return { ok: failing.length === 0, failing, checks };
            })(),
            // Event diff tracking — operator self-check. recentlyAdded is up
            // to 10 events first seen in the last 7 days (most recent first).
            // addedLastRun is the count of events new since the previous cron
            // run, useful for spotting a stuck scraper (consistently 0 across
            // many runs = something probably broken upstream).
            recentlyAdded: recentlyAddedForStatus,
            addedLastRun: addedThisRun,
            // Skipped-by-rule summary (2026-11-09): counts per reason; rows live in
            // skipped.json. Lets the health monitor see the register without a second file.
            skippedByRule: {
                total: Object.values(skipRegister.counts).reduce((a, b) => a + b, 0),
                reasons: skipRegister.counts
            },
            // Gated-rows summary (2026-11-24): upcoming mu-only rows per classifier rule;
            // the titles live in gated.json. `other` = mu-only rows not from the classifier.
            gatedToStudents: gatedSummary,
            // PM-vs-Hudl schedule cross-check (2026-11-24): log-only disagreements; null when
            // the Hudl fetch failed this run.
            pmHudlCheck,
            // Penn Manor results coverage (2026-12-07): per varsity team, how many PLAYED
            // events on the site carry a result (a W/L score or a tournament placement) and
            // which source supplied it. Exists because 57 results vanished between 10-30 and
            // 12-07 with nothing flagging it. Read by status.html's "Penn Manor Results" card.
            pmResults: (() => {
                try {
                    const cutoff = Date.now() - 3 * 3600e3;   // started at least 3 hours ago
                    const SRC = { D3: 'District 3', PAW: 'PA-Wrestling', Hudl: 'Hudl', postseason: 'Playoff file', fan: 'Fan reports' };
                    const teams = {};
                    for (const ev of deduped) {
                        const t = ev.tags || [];
                        if (!t.includes('PM') || !t.includes('Athletics') || t.includes('JV') || t.includes('Jr High')) continue;
                        if (!(new Date(ev.date).getTime() < cutoff)) continue;
                        const sport = t.find(x => sportsList.includes(x)) || 'Other';
                        const gender = t.includes('Girls') ? 'Girls ' : t.includes('Boys') ? 'Boys ' : '';
                        const name = gender + sport;
                        const row = teams[name] || (teams[name] = { team: name, played: 0, withResult: 0, sources: {}, lastPlayed: '' });
                        row.played++;
                        const day = deriveDayET(new Date(ev.date).getTime());
                        if (day > row.lastPlayed) row.lastPlayed = day;
                        if (ev.gameResult || ev.placement) {
                            row.withResult++;
                            const s = ev.placement && !ev.gameResult ? 'PA-Wrestling' : (SRC[ev.scoreSource] || ev.scoreSource || 'Unlabeled');
                            row.sources[s] = (row.sources[s] || 0) + 1;
                        }
                    }
                    const list = Object.values(teams).sort((a, b) => b.played - a.played || a.team.localeCompare(b.team));
                    const played = list.reduce((a, r) => a + r.played, 0), withResult = list.reduce((a, r) => a + r.withResult, 0);
                    console.log(`🏅 PM results coverage: ${withResult} of ${played} played varsity event(s) carry a result` + (list.filter(r => r.played >= 3 && !r.withResult).length ? ` — none for: ${list.filter(r => r.played >= 3 && !r.withResult).map(r => r.team + ' (' + r.played + ')').join(', ')}` : ''));
                    const carriedRows = deduped.filter(e => e.resultCarried);
                    if (carriedRows.length) console.log(`♻️ PM results: ${carriedRows.length} result(s) on the site this run are carried from the last good run`);
                    return { played, withResult, teams: list, carried: carriedRows.length, carriedFrom: Object.keys(pmRes.byKey) };
                } catch (e) { console.log(`  ⚠️ PM results coverage error: ${e.message}`); return null; }
            })()
        };
        fs.writeFileSync(path.join(__dirname, '../status.json'), JSON.stringify(status, null, 2));
        if (status.sourceHealth.ok) {
            console.log(`✅ Source health: ${status.sourceHealth.checks.length}/${status.sourceHealth.checks.length} invariants OK`);
        } else {
            console.log(`⚠️ SOURCE HEALTH: ${status.sourceHealth.failing.length} invariant(s) FAILING - ${status.sourceHealth.failing.join(', ')}`);
            status.sourceHealth.checks.filter(c => !c.ok).forEach(c => console.log(`     - ${JSON.stringify(c)}`));
        }
        console.log(`📊 Status file written (${status.totalEvents} events across ${Object.values(status.sources).filter(n => n > 0).length} active sources)`);

        // Maintain a 7-day rolling history of per-source counts. Used by
        // status.html to flag sources whose count silently dropped vs typical
        // — a source returning 0 events while the overall scrape succeeds and
        // the hero badge reads "Healthy" would otherwise hide a real upstream
        // failure (auth break, schema change, blocked IP, etc).
        //
        // Schema: { lastUpdated, days: [{ date: 'YYYY-MM-DD', ts, totalEvents, sources }] }
        // - One entry per ET calendar day. Hourly cron means we overwrite
        //   today's entry each run with the latest snapshot.
        // - Ordered chronologically, capped at 7 entries (older drop off).
        // - ET-anchored day grouping via deriveDayET so the runner's UTC clock
        //   doesn't fragment late-night runs into "tomorrow" prematurely.
        try {
            const historyPath = path.join(__dirname, '../status-history.json');
            let history = { days: [] };
            if (fs.existsSync(historyPath)) {
                try {
                    const parsed = JSON.parse(fs.readFileSync(historyPath, 'utf-8'));
                    if (parsed && Array.isArray(parsed.days)) history = parsed;
                } catch { /* corrupt file — start fresh */ }
            }
            const todayET = deriveDayET(Date.now());
            // Capture today's newest-event-date per source for stale-source
            // detection. We persist this alongside counts so future runs can
            // compare and surface "newest event hasn't moved in N days." The
            // value is just the YYYY-MM-DD slice of the latest event per
            // source — exactly what status.staleness already computed.
            const newestDates = {};
            for (const [key, info] of Object.entries(status.staleness || {})) {
                if (info && info.newest) newestDates[key] = info.newest;
            }
            const snapshot = {
                date: todayET,
                ts: status.generatedAt,
                totalEvents: status.totalEvents,
                sources: status.sources,
                newestDates
            };
            const idx = history.days.findIndex(d => d.date === todayET);
            // Source-miss tally (2026-11-24): this hourly snapshot REPLACES today's
            // entry, so carry the day's running totals across; flushSourceMisses()
            // adds this run to them at the end of the scrape.
            if (idx >= 0) {
                const prevDay = history.days[idx];
                if (prevDay.runs) snapshot.runs = prevDay.runs;
                if (prevDay.misses) snapshot.misses = prevDay.misses;
            }
            if (idx >= 0) history.days[idx] = snapshot;
            else history.days.push(snapshot);
            // Sort chronologically and keep only the last 90 days. Cap exists
            // so the file doesn't grow unbounded, but we need enough history
            // for stale-source detection thresholds (up to 90d for sparse
            // sources like Community submissions). At ~600 bytes/day this
            // tops out around 55KB — trivial.
            history.days.sort((a, b) => a.date.localeCompare(b.date));
            if (history.days.length > 90) history.days = history.days.slice(-90);
            history.lastUpdated = status.generatedAt;
            fs.writeFileSync(historyPath, JSON.stringify(history, null, 2));

            // Now that history is updated, compute "days since newest event
            // date moved" for each source. Walks backward through history's
            // days array — each entry stores the newest-event-date as it was
            // ON that day. We find the most recent day where the value
            // differed from today's, then the gap (in days) is how long it's
            // been static. If history has only one day or all days agree, we
            // record null (not enough data to be diagnostic). If a source's
            // newest date matches one observed many days ago, the source is
            // probably stalled.
            //
            // Status.html applies the per-source threshold and renders a hint.
            // We don't apply the threshold here so the threshold can change
            // without re-running the scrape.
            try {
                for (const [key, info] of Object.entries(status.staleness || {})) {
                    if (!info || !info.newest) continue;
                    const todayNewest = info.newest;
                    // Walk history oldest → newest, find the earliest day
                    // whose newestDates[key] is the SAME as today's newest.
                    // Days since that day == days since the source last moved.
                    let earliestSameDay = null;
                    for (const day of history.days) {
                        const dn = day.newestDates && day.newestDates[key];
                        if (dn === todayNewest) { earliestSameDay = day.date; break; }
                    }
                    if (!earliestSameDay) {
                        info.daysSinceMoved = 0;
                        continue;
                    }
                    const earliestMs = new Date(earliestSameDay + 'T00:00:00Z').getTime();
                    const todayMs = new Date(todayET + 'T00:00:00Z').getTime();
                    const days = Math.round((todayMs - earliestMs) / 86400000);
                    info.daysSinceMoved = days;
                }
                // Re-write status.json with daysSinceMoved fields back-filled.
                fs.writeFileSync(path.join(__dirname, '../status.json'), JSON.stringify(status, null, 2));
            } catch (staleErr) {
                console.log(`  ⚠️ Stale-source computation error: ${staleErr.message}`);
            }
        } catch (histErr) {
            // History is informational. Same defensive posture as the status
            // block itself — never break a scrape over a stats failure.
            console.log(`  ⚠️ Status history error: ${histErr.message}`);
        }
    } catch (statsErr) {
        // Stats are informational — don't let a stats error break the scrape.
        console.log(`  ⚠️ Status file error: ${statsErr.message}`);
    }

    // ===== CLUBS DIRECTORY (all MU organizations from GetInvolved) =====
    // Fetches the full org list from the Engage "discovery/search/organizations" endpoint
    // (the same one the GetInvolved web UI uses to render its browse-organizations page).
    // NOTE: The correct path is `/api/discovery/search/organizations` with `top=N`; an earlier
    //       guess of `/api/discovery/organization/search` with `take=N` returned HTTP 500.
    //
    // If the fetch fails entirely, we fall back to org names mined from the event feed
    // (`global._orgsFromEvents`) plus an optional manual seed at v3/clubs-manual.json.
    try {
        console.log("📡 Fetching all MU organizations from GetInvolved...");
        // Try the ordered query first; if that rejects the orderBy param, fall back to
        // the plain top=500, then the facets-only probe that the frontend uses.
        const orgCandidates = [
            'https://getinvolved.millersville.edu/api/discovery/search/organizations?top=500&orderBy%5B0%5D=name%20asc',
            'https://getinvolved.millersville.edu/api/discovery/search/organizations?top=500',
            'https://getinvolved.millersville.edu/api/discovery/search/organizations?top=0&facets%5B0%5D=BranchId%2Ccount%3A100%2Csort%3Avalue&facets%5B1%5D=CategoryIds%2Ccount%3A100%2Csort%3Avalue'
        ];
        let orgData = null;
        for (let i = 0; i < orgCandidates.length; i++) {
            try {
                const res = await fetch(orgCandidates[i], { headers: baseHeaders });
                if (res.ok) {
                    orgData = await res.json();
                    console.log(`  ✓ Candidate ${i + 1} succeeded`);
                    break;
                } else {
                    console.log(`  ⚠️ HTTP ${res.status} for candidate ${i + 1}`);
                }
            } catch (fetchErr) {
                console.log(`  ⚠️ Fetch error on candidate ${i + 1}: ${fetchErr.message}`);
            }
        }

        // Merge sources: API response (primary) + event-derived orgs + manual seed
        const orgsMap = (global._orgsFromEvents instanceof Map) ? new Map(global._orgsFromEvents) : new Map();
        let apiCount = 0;

        if (orgData) {
            // Response shape varies — try common container fields
            const rawItems = orgData.value || orgData.Value || orgData.items || orgData.Items || orgData.results || [];
            if (rawItems.length > 0) {
                console.log(`  ℹ️ First item fields: ${Object.keys(rawItems[0]).slice(0, 10).join(', ')}`);
            }
            rawItems.forEach(o => {
                // Field names vary by API version — handle both casings
                const name = (o.Name || o.name || '').trim();
                if (!name) return;
                if (!orgsMap.has(name)) {
                    orgsMap.set(name, {
                        name,
                        category: (o.CategoryNames && o.CategoryNames[0]) || (o.categoryNames && o.categoryNames[0]) || '',
                        categories: o.CategoryNames || o.categoryNames || [],
                        shortName: (o.ShortName || o.shortName || '').trim(),
                        id: o.WebsiteKey || o.websiteKey || o.Id || o.id || ''
                    });
                    apiCount++;
                }
            });
        }

        // Merge in optional manual seed list (won't override API results)
        const manualPath = path.join(__dirname, '../v3/clubs-manual.json');
        let manualCount = 0;
        try {
            if (fs.existsSync(manualPath)) {
                const manualList = JSON.parse(fs.readFileSync(manualPath, 'utf8'));
                if (Array.isArray(manualList)) {
                    manualList.forEach(entry => {
                        const name = (typeof entry === 'string' ? entry : (entry && entry.name) || '').trim();
                        if (!name) return;
                        if (!orgsMap.has(name)) {
                            orgsMap.set(name, {
                                name,
                                category: (entry && entry.category) || '',
                                categories: (entry && entry.categories) || [],
                                shortName: (entry && entry.shortName) || '',
                                id: (entry && entry.id) || ''
                            });
                            manualCount++;
                        }
                    });
                }
            }
        } catch (manualErr) {
            console.log(`  ⚠️ Couldn't load manual clubs seed: ${manualErr.message}`);
        }

        let orgs = [...orgsMap.values()].sort((a, b) => a.name.localeCompare(b.name));

        // ===== APPLY SHORTNAME OVERLAY =====
        // shortnames-overlay.json maps full org names → curated short names.
        // Applied AFTER orgsMap is populated so all sources (GetInvolved API,
        // event-mined, manual seed) get the same treatment. Existing
        // shortNames from the GetInvolved API are kept unless explicitly
        // overridden in the overlay file. Missing file is not fatal — orgs
        // without a shortName just won't have one (frontend falls back to
        // name truncation or "MU" pill).
        try {
            const overlayPath = path.join(__dirname, '../shortnames-overlay.json');
            if (fs.existsSync(overlayPath)) {
                const overlay = JSON.parse(fs.readFileSync(overlayPath, 'utf8'));
                const map = (overlay && overlay.overrides) || {};
                let applied = 0;
                for (const o of orgs) {
                    if (map[o.name]) {
                        o.shortName = map[o.name];
                        applied++;
                    }
                }
                console.log(`📛 Shortname overlay: applied ${applied} of ${Object.keys(map).length} mappings`);
            }
        } catch (err) {
            console.log(`  ⚠️ Shortname overlay error: ${err.message}`);
        }

        // ===== DEDUPE PASS =====
        // The GetInvolved directory + event-mined org list + manual seed often produce
        // near-duplicates with wording variations:
        //   "ADAPT" vs "ADAPT at Millersville Univeristy"
        //   "American Chemical Society" vs "American Chemical Society - Millersville University Student Chapter"
        //   "All Campus Musical Organization" vs "All-Campus Musical Organization"
        //   "Super Smash Club" vs "Super Smash Club at MU"
        //   "Yoga Club" vs "The Yoga Club At Millersville University"
        // Collapse these to a single canonical entry while PROTECTING legitimate look-alikes:
        //   "Women's Basketball" (varsity) vs "Women's Club Basketball" (club sport) — KEEP BOTH
        //   "Acacia" vs "Acacia Fraternity" — different category signals but same org — merge
        const normalizeClubName = (name) => {
            return (name || '')
                .toLowerCase()
                // Strip common Millersville suffix phrases (expanded to cover "of" and "at"
                // plus variations like "Student Chapter", college radio station, etc.)
                .replace(/\s*[-–]\s*millersville university.*$/i, '')
                .replace(/\s*[-–]\s*mu'?s?\s+college radio station.*$/i, '')
                .replace(/\s+(at|of)\s+millersville(\s+univ(e?rsity|ersity)?)?\b.*$/i, '')
                .replace(/\s+millersville\s+university\s+student\s+chapter\b.*$/i, '')
                .replace(/\s+at\s+mu\b.*$/i, '')
                // Strip leading "Millersville " / "MU " / "The " prefix
                .replace(/^millersville\s+/i, '')
                .replace(/^mu\s+/i, '')
                .replace(/^the\s+/i, '')
                // Normalize hyphens/dashes to spaces
                .replace(/[-–—]/g, ' ')
                // Strip apostrophes so "Women's" and "Womens" collapse
                .replace(/'/g, '')
                // Normalize comma-reversed forms: "Club Soccer, Womens" -> "womens club soccer"
                .replace(/^(.+?),\s*(womens?|mens?)$/i, '$2 $1')
                // Strip trailing "Fraternity"/"Sorority" (Acacia / Acacia Fraternity)
                .replace(/\s+(fraternity|sorority)\s*$/i, '')
                // Collapse whitespace
                .replace(/\s+/g, ' ')
                .trim();
        };

        // Check if two normalized names represent a varsity-vs-club-sport distinction that should NOT merge
        const isVarsityVsClubConflict = (nameA, nameB) => {
            const a = nameA.toLowerCase();
            const b = nameB.toLowerCase();
            const varsitySports = ['baseball','softball','basketball','soccer','volleyball','football','lacrosse','field hockey','tennis','track','golf','swimming','wrestling','rugby','cross country'];
            for (const sport of varsitySports) {
                const aHas = a.includes(sport);
                const bHas = b.includes(sport);
                if (!aHas || !bHas) continue;
                const aIsClub = /\bclub\b/.test(a);
                const bIsClub = /\bclub\b/.test(b);
                // One has "club", the other doesn't → varsity vs club sport, keep separate
                if (aIsClub !== bIsClub) return true;
            }
            return false;
        };

        // Pick the "better" of two entries to keep as canonical
        const nameNoisiness = (name) => {
            // Higher score = noisier (less preferred as display name)
            const lower = (name || '').toLowerCase();
            let score = 0;
            if (/\bat millersville/i.test(lower)) score += 10;
            if (/\bat mu\b/i.test(lower)) score += 10;
            if (/student chapter/i.test(lower)) score += 10;
            if (/college radio station/i.test(lower)) score += 10;
            if (/^the\s+/i.test(name)) score += 1; // mild preference against leading "The"
            return score;
        };
        const pickWinner = (a, b) => {
            // Prefer the one with a non-empty id (authoritative GetInvolved API entry)
            if (a.id && !b.id) return { winner: a, loser: b };
            if (b.id && !a.id) return { winner: b, loser: a };
            // Prefer the cleaner name (lower noisiness score)
            const aNoise = nameNoisiness(a.name);
            const bNoise = nameNoisiness(b.name);
            if (aNoise !== bNoise) return aNoise < bNoise ? { winner: a, loser: b } : { winner: b, loser: a };
            // Tiebreaker: more filled-in categories
            const aCats = (a.categories || []).length;
            const bCats = (b.categories || []).length;
            if (aCats !== bCats) return aCats > bCats ? { winner: a, loser: b } : { winner: b, loser: a };
            // Tiebreaker: shorter name
            return a.name.length <= b.name.length ? { winner: a, loser: b } : { winner: b, loser: a };
        };

        // Build groups by normalized name
        const groups = new Map(); // normalizedName -> [entries]
        for (const org of orgs) {
            const key = normalizeClubName(org.name);
            if (!key) continue;
            if (!groups.has(key)) groups.set(key, []);
            groups.get(key).push(org);
        }

        const dedupedOrgs = [];
        const mergeLog = [];
        for (const [key, entries] of groups) {
            if (entries.length === 1) { dedupedOrgs.push(entries[0]); continue; }

            // Check if any pair in the group is a varsity-vs-club conflict
            // If so, split the group: one bucket has "club" names, the other doesn't
            const anyConflict = entries.some((e1, i) =>
                entries.slice(i + 1).some(e2 => isVarsityVsClubConflict(e1.name, e2.name))
            );
            if (anyConflict) {
                const clubBucket = entries.filter(e => /\bclub\b/i.test(e.name));
                const nonClubBucket = entries.filter(e => !/\bclub\b/i.test(e.name));
                [clubBucket, nonClubBucket].forEach(bucket => {
                    if (bucket.length === 0) return;
                    if (bucket.length === 1) { dedupedOrgs.push(bucket[0]); return; }
                    let merged = bucket[0];
                    for (let i = 1; i < bucket.length; i++) {
                        const { winner, loser } = pickWinner(merged, bucket[i]);
                        merged = mergeTwoOrgs(winner, loser);
                        mergeLog.push(`  • "${loser.name}" → "${merged.name}"`);
                    }
                    dedupedOrgs.push(merged);
                });
                continue;
            }

            // Standard merge: collapse all entries into one
            let merged = entries[0];
            for (let i = 1; i < entries.length; i++) {
                const { winner, loser } = pickWinner(merged, entries[i]);
                merged = mergeTwoOrgs(winner, loser);
                mergeLog.push(`  • "${loser.name}" → "${merged.name}"`);
            }
            dedupedOrgs.push(merged);
        }

        function mergeTwoOrgs(winner, loser) {
            const mergedCategories = [...new Set([...(winner.categories || []), ...(loser.categories || [])])];
            return {
                name: winner.name,
                category: winner.category || loser.category || '',
                categories: mergedCategories,
                shortName: winner.shortName || loser.shortName || '',
                id: winner.id || loser.id || ''
            };
        }

        dedupedOrgs.sort((a, b) => a.name.localeCompare(b.name));
        const dedupedCount = orgs.length - dedupedOrgs.length;
        if (dedupedCount > 0) {
            console.log(`  🔀 Merged ${dedupedCount} near-duplicate org entries:`);
            mergeLog.slice(0, 20).forEach(l => console.log(l));
            if (mergeLog.length > 20) console.log(`  ... and ${mergeLog.length - 20} more`);
        }
        orgs = dedupedOrgs;

        // Directory carry-forward (2026-12-08, phase 3): when GetInvolved returns no organizations
        // the file used to be rewritten from event-mined names only, dropping every API-backed
        // entry. Keep the previous file instead, for up to 7 days from the last good fetch.
        let clubsKeep = false;
        try {
            if (apiCount > 0) sideGood('clubs');
            else {
                let prevClubs = [];
                try { prevClubs = JSON.parse(fs.readFileSync(path.join(__dirname, '../clubs.json'), 'utf8')); } catch (_) { prevClubs = []; }
                const prevApi = (Array.isArray(prevClubs) ? prevClubs : []).filter(o => o && o.id).length;
                if (prevApi > 0) {
                    recordMiss('clubsDirectory', 'Clubs directory', `GetInvolved returned 0 organizations (previous file has ${prevApi})`, { partial: true });
                    if (sideFresh('clubs', 7 * PM_CARRY_MAX_MS)) {
                        clubsKeep = true;
                        sideState.carried.clubsDirectory = prevClubs.length;
                        console.log(`♻️ Clubs directory: GetInvolved returned 0 organizations — kept the previous file (${prevClubs.length} organizations)`);
                    } else console.log('♻️ Clubs directory: GetInvolved returned 0 organizations — no carry-forward (last good fetch unknown or more than 7 days ago)');
                }
            }
        } catch (e) { console.log(`  ⚠️ Clubs directory carry-forward error: ${e.message}`); }
        if (!clubsKeep) fs.writeFileSync(path.join(__dirname, '../clubs.json'), JSON.stringify(orgs, null, 2));
        const eventDerivedCount = orgs.length - apiCount - manualCount;
        if (!clubsKeep) console.log(`✅ Clubs directory: ${orgs.length} organizations saved (${apiCount} from API + ${eventDerivedCount} from events + ${manualCount} manual, ${dedupedCount} merged)`);
    } catch (e) {
        console.error("❌ Clubs directory error:", e.message); recordMiss('clubsDirectory', 'Clubs directory', e);
    }

    // ===== NEWS =====
    try {
        let news = [];

        // Plain-text teaser from an RSS <description> (2026-10-21): CDATA wrapper
        // off, tags off, entities decoded via the shared decodeEntities (amp last),
        // then tags off + decode AGAIN (feeds that escape their HTML — Sidearm —
        // only expose tags, and double-escaped entities, after the first decode), the WordPress "[…]" excerpt tail dropped,
        // whitespace collapsed, cut at a word boundary near 220 chars + ellipsis.
        // Pure function; '' when the feed has no description.
        function newsSummary(raw) {
            let s = String(raw || '').replace(/<!\[CDATA\[/g, '').replace(/\]\]>/g, '');
            s = s.replace(/<[^>]+>/g, ' ');
            s = decodeEntities(s);
            s = s.replace(/<[^>]+>/g, ' ');
            s = decodeEntities(s);   // entities inside escaped HTML arrive double-escaped (&amp;ndash;)
            // WordPress footer ("The post X appeared first on Y.") rides AFTER the
            // excerpt marker, so strip it first (2026-10-22 — 18/80 live teasers had it).
            s = s.replace(/\s*The post\b[\s\S]*?\bappeared first on\b[\s\S]*$/, '');
            // The excerpt marker becomes a real ellipsis instead of vanishing.
            s = s.replace(/\s*\[\s*(?:\u2026|\.\.\.)\s*\]\s*$/, '\u2026').replace(/\s+/g, ' ').trim();
            if (s.length > 220) {
                let cut = s.lastIndexOf(' ', 220);
                if (cut < 160) cut = 220;
                s = s.slice(0, cut).replace(/[\s,;:\u2013\u2014-]+$/, '') + '\u2026';
            }
            // Feeds that pre-truncate with no marker (Penn Manor) end mid-sentence.
            if (s && !/[.!?\u2026"\u201D)\]]$/.test(s)) s += '\u2026';
            return s;
        }

        // Helper to parse RSS items WITH optional category extraction
        function parseRSSItems(xml, sourceCategory, source, maxItems, options = {}) {
            const items = xml.match(/<item>([\s\S]*?)<\/item>/g) || [];
            const results = [];
            const skipCats = options.skipCategories || false;
            for (let i = 0; i < Math.min(maxItems, items.length); i++) {
                const t = items[i].match(/<title>([\s\S]*?)<\/title>/i);
                const l = items[i].match(/<link>([\s\S]*?)<\/link>/i);
                const d = items[i].match(/<pubDate>([\s\S]*?)<\/pubDate>/i);
                const ds = items[i].match(/<description>([\s\S]*?)<\/description>/i);   // teaser (2026-10-21)
                // Extract RSS <category> tags for sub-categories
                let cats = [];
                if (!skipCats) {
                    const catRegex = /<category[^>]*>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/category>/gi;
                    let cm;
                    while ((cm = catRegex.exec(items[i])) !== null) {
                        const cat = cm[1].trim();
                        if (cat && !cats.includes(cat)) cats.push(cat);
                    }
                }
                if (t && l) {
                    const pubDate = d ? new Date(d[1]) : null;
                    results.push({
                        category: sourceCategory, source,
                        subCategory: cats.length > 0 ? cats[0] : '',
                        tags: cats,
                        title: t[1].replace(/<!\[CDATA\[/g, "").replace(/\]\]>/g, "").trim(),
                        link: l[1].replace(/<!\[CDATA\[/g, "").replace(/\]\]>/g, "").trim(),
                        date: pubDate ? pubDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : "",
                        sortDate: pubDate ? pubDate.toISOString() : "1970-01-01T00:00:00.000Z",
                        summary: ds ? newsSummary(ds[1]) : ''
                    });
                }
            }
            return results;
        }

        // MU Official News (all posts — no sub-categories, too granular)
        try {
            const xml = await (await fetch('https://blogs.millersville.edu/news/feed/', { headers: baseHeaders })).text();
            news.push(...parseRSSItems(xml, "MU", "Millersville News", 15, { skipCategories: true }));
            console.log(`  ✅ MU News: ${Math.min(15, (xml.match(/<item>/g)||[]).length)} articles`);
        } catch (e) { console.error("❌ MU News RSS error:", e.message); recordMiss('newsMU', 'News: MU', e); }

        // The Snapper — scrape each section page for proper categorization
        try {
            // Teasers (2026-10-27): the listing cards carry no excerpt, the site has no
            // RSS, and the WP REST API returns empty excerpt/content (ACF body), so each
            // article is fetched once and its lede is the first <p> inside
            // <section class="article-content"> (the photo caption sits OUTSIDE it).
            // Teasers already saved in news.json are reused by link — steady-state
            // cost is ~0 extra fetches per run; a fresh checkout refetches all 25.
            let prevSnapper = {};
            try {
                for (const n of JSON.parse(fs.readFileSync(path.join(__dirname, '../news.json'), 'utf8'))) {
                    if (n && n.source === 'The Snapper' && n.link && n.summary) prevSnapper[n.link] = n.summary;
                }
            } catch (_) { prevSnapper = {}; }
            let snapperFetched = 0, snapperCached = 0, snapperMissed = 0;
            async function snapperLede(url) {
                if (prevSnapper[url]) { snapperCached++; return prevSnapper[url]; }
                try {
                    const html = await (await fetch(url, { headers: baseHeaders, signal: AbortSignal.timeout(10000) })).text();
                    const start = html.indexOf('<section class="article-content"');
                    if (start >= 0) {
                        const end = html.indexOf('</section>', start);
                        const body = html.slice(start, end > start ? end : undefined);
                        const pRe = /<p(?:\s[^>]*)?>([\s\S]*?)<\/p>/g;
                        let m;
                        while ((m = pRe.exec(body)) !== null) {
                            const t = newsSummary(m[1]);
                            if (t.length >= 40 && !/\|\s*photo/i.test(t)) { snapperFetched++; return t; }
                        }
                    }
                } catch (_) { /* no teaser for this one */ }
                snapperMissed++;
                return '';
            }
            const snapperSections = [
                { url: 'https://thesnapper.com/news/', sub: 'News' },
                { url: 'https://thesnapper.com/opinion/', sub: 'Opinion' },
                { url: 'https://thesnapper.com/features/', sub: 'Features' },
                { url: 'https://thesnapper.com/arts-and-culture/', sub: 'Arts & Culture' },
                { url: 'https://thesnapper.com/sports/', sub: 'Sports' }
            ];
            let snapperTotal = 0;
            for (const section of snapperSections) {
                try {
                    const html = await (await fetch(section.url, { headers: baseHeaders })).text();
                    const articleRegex = /<h[23][^>]*>\s*<a\s+class="primary-link"\s+href="(https:\/\/thesnapper\.com\/[^"]+)">([^<]+)<\/a>/g;
                    const dateRegex = /<div[^>]*class="[^"]*publish-info[^"]*"[^>]*>[\s\S]*?<\/p>\s*<span[^>]*>[\s\S]*?<\/span>\s*<p>([^<]+)<\/p>/g;

                    const articles = [];
                    let match;
                    while ((match = articleRegex.exec(html)) !== null) {
                        const url = match[1], title = match[2].trim();
                        if (url.includes('/author/') || url.includes('/tag/') || title === 'View All') continue;
                        articles.push({ url, title });
                    }
                    const dates = [];
                    while ((match = dateRegex.exec(html)) !== null) dates.push(match[1].trim());

                    const max = Math.min(5, articles.length);
                    const ledes = await Promise.all(articles.slice(0, max).map(a => snapperLede(a.url)));
                    for (let i = 0; i < max; i++) {
                        const dateStr = dates[i] || '';
                        const parsed = dateStr ? new Date(dateStr) : null;
                        news.push({
                            category: "MU", source: "The Snapper",
                            subCategory: section.sub,
                            tags: [section.sub],
                            title: articles[i].title,
                            link: articles[i].url,
                            date: dateStr,
                            sortDate: parsed && !isNaN(parsed.getTime()) ? parsed.toISOString() : "1970-01-01T00:00:00.000Z",
                            summary: ledes[i] || ''
                        });
                        snapperTotal++;
                    }
                } catch (e) { /* section failed, continue */ }
            }
            console.log(`  ✅ The Snapper: ${snapperTotal} articles across ${snapperSections.length} sections`);
            console.log(`     Snapper teasers: ${snapperFetched} fetched, ${snapperCached} reused, ${snapperMissed} missing`);
        } catch (e) { console.error("❌ Snapper scrape error:", e.message); recordMiss('newsSnapper', 'News: The Snapper', e); }

        // Millersville Borough News & Alerts
        try {
            const xml = await (await fetch('https://millersvilleborough.org/category/news-alerts/feed/', { headers: baseHeaders })).text();
            news.push(...parseRSSItems(xml, "Borough", "Millersville Borough", 10));
            console.log(`  ✅ Borough News: ${Math.min(10, (xml.match(/<item>/g)||[]).length)} articles`);
        } catch (e) { console.error("❌ Borough News RSS error:", e.message); recordMiss('newsBorough', 'News: Borough', e); }

        // Penn Manor School District News
        try {
            const xml = await (await fetch('https://www.pennmanor.net/blog/feed/', { headers: baseHeaders })).text();
            news.push(...parseRSSItems(xml, "PM", "Penn Manor News", 10));
            console.log(`  ✅ PM News: ${Math.min(10, (xml.match(/<item>/g)||[]).length)} articles`);
        } catch (e) { console.error("❌ PM News RSS error:", e.message); recordMiss('newsPM', 'News: Penn Manor', e); }

        // Manor Township news (2026-12-15). The township has no blog or feed — it posts news to
        // Facebook, which a build cannot read. The weekday Facebook-scan Cowork task (PART 6)
        // reads the page in a browser and keeps manor-news.json; this block only merges that
        // file. No fetch, so nothing to carry forward: the file IS the last good data.
        try {
            const mnPath = path.join(__dirname, '../manor-news.json');
            if (fs.existsSync(mnPath)) {
                const mn = JSON.parse(fs.readFileSync(mnPath, 'utf8'));
                const rows = Array.isArray(mn && mn.items) ? mn.items : [];
                const cutoff = Date.now() - 45 * 86400000;
                let kept = 0, skipped = 0;
                for (const it of rows) {
                    const title = String((it && it.title) || '').replace(/\s+/g, ' ').trim();
                    const link = String((it && it.link) || '').trim();
                    const rawDate = String((it && it.date) || '').trim();
                    // A plain YYYY-MM-DD is read as noon Eastern so the day never slips.
                    const when = new Date(/^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate + 'T12:00:00-05:00' : rawDate);
                    if (!title || isNaN(when.getTime()) || !/^https:\/\/www\.facebook\.com\/ManorTownship\//.test(link)) {
                        skipped++;
                        console.log(`  ⏭️ Manor Twp. News: skipped a row (needs title + date + a facebook.com/ManorTownship link): "${title.slice(0, 60)}"`);
                        continue;
                    }
                    if (when.getTime() < cutoff) { skipped++; continue; }   // older than 45 days
                    if (kept >= 10) { skipped++; continue; }
                    news.push({
                        category: "Manor", source: "Manor Township",
                        subCategory: '', tags: [],
                        title, link,
                        date: when.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'America/New_York' }),
                        sortDate: when.toISOString(),
                        summary: newsSummary(it.summary || '')
                    });
                    kept++;
                }
                console.log(`  ✅ Manor Twp. News: ${kept} item(s) from manor-news.json (file updated ${(mn && mn.updated) || 'unknown'}${skipped ? `, ${skipped} skipped` : ''})`);
            } else {
                console.log('  ⏭️ Manor Twp. News: manor-news.json not found — skipped');
            }
        } catch (e) { console.error("❌ Manor Twp. News error:", e.message); recordMiss('newsManor', 'News: Manor Twp.', e); }

        // MU Athletics News (Sidearm RSS)
        try {
            const xml = await (await fetch('https://millersvilleathletics.com/rss', { headers: baseHeaders })).text();
            news.push(...parseRSSItems(xml, "MU", "MU Athletics", 15));
            console.log(`  ✅ MU Athletics: ${Math.min(15, (xml.match(/<item>/g)||[]).length)} articles`);
        } catch (e) { console.error("❌ MU Athletics News RSS error:", e.message); recordMiss('newsMUAthletics', 'News: MU Athletics', e); }

        // MU The Review (magazine)
        try {
            const xml = await (await fetch('https://blogs.millersville.edu/news/category/the-review/feed/', { headers: baseHeaders })).text();
            news.push(...parseRSSItems(xml, "MU", "MU Review", 10, { skipCategories: true }));
            console.log(`  ✅ MU Review: ${Math.min(10, (xml.match(/<item>/g)||[]).length)} articles`);
        } catch (e) { console.error("❌ The Review RSS error:", e.message); recordMiss('newsReview', 'News: MU Review', e); }

        // Per-feed carry-forward (2026-12-08, phase 3): a feed that returned nothing this run, or
        // fewer than half of what the previous file holds for it, keeps the previous file's
        // articles for that feed (24h cap from its last good run). news.json is written after
        // status.json, so a news carry shows on the Source Misses card, not the health banner.
        try {
            let prevNews = [];
            try { prevNews = JSON.parse(fs.readFileSync(path.join(__dirname, '../news.json'), 'utf8')); } catch (_) { prevNews = []; }
            if (!Array.isArray(prevNews)) prevNews = [];
            const NEWS_FEEDS = [
                ['Millersville News', 'newsMU', 'News: MU'], ['The Snapper', 'newsSnapper', 'News: The Snapper'],
                ['Millersville Borough', 'newsBorough', 'News: Borough'], ['Penn Manor News', 'newsPM', 'News: Penn Manor'],
                ['MU Athletics', 'newsMUAthletics', 'News: MU Athletics'], ['MU Review', 'newsReview', 'News: MU Review']
            ];
            for (const [source, missKey, label] of NEWS_FEEDS) {
                const have = news.filter(n => n && n.source === source).length;
                const prevItems = prevNews.filter(n => n && n.source === source);
                const failed = have === 0 ? prevItems.length > 0 : (prevItems.length >= 6 && have < Math.floor(prevItems.length / 2));
                if (!failed) { if (have) sideGood('news:' + missKey); continue; }
                if (!sourceMisses.some(m => m.key === missKey)) recordMiss(missKey, label, `only ${have} article(s) against ${prevItems.length} in the previous file`, { partial: true });
                if (sideFresh('news:' + missKey)) {
                    news = news.filter(n => !(n && n.source === source)).concat(prevItems);
                    sideState.carried[missKey] = prevItems.length;
                    console.log(`♻️ ${label}: carried forward ${prevItems.length} article(s) from the last good run`);
                } else {
                    console.log(`♻️ ${label}: failed — no carry-forward (last good run unknown or more than 24h ago)`);
                }
            }
        } catch (e) { console.log(`  ⚠️ News carry-forward error: ${e.message}`); }

        // Deduplicate news by link
        const seenLinks = new Set();
        news = news.filter(n => {
            if (seenLinks.has(n.link)) return false;
            seenLinks.add(n.link);
            return true;
        });

        // Sort by date, most recent first
        news.sort((a, b) => new Date(b.sortDate || 0) - new Date(a.sortDate || 0));

        fs.writeFileSync(path.join(__dirname, '../news.json'), JSON.stringify(news, null, 2));
        console.log(`✅ News: ${news.length} total items (${news.filter(n=>n.image).length} with images)`);
    } catch (e) { console.error("❌ News/specials error:", e.message); recordMiss('news', 'News (whole block)', e); }

    // ---- Lancaster-Lebanon League standings -> pm-standings.json (2026-12-16) ----------------
    // Adam 12-16: section standings on each Penn Manor team page (his section only, the league's
    // own short team names, no credit line). The league (ll-league.com, WordPress) embeds ONE
    // published Google Sheet per sport; every sheet has the same grid tab (gid 1751389180):
    // a title cell "<Sport>\n<year>", a row of "Section N" cells, a header row with one
    // "Team,W,L[,T,Points]" group per section, then "rank,,team,w,l" rows side by side.
    // Each fetch: league page -> the sheet's id (ids change with the season) -> that tab as CSV.
    // ~every 6 h (LL_FETCH_EVERY_MS); a run in between leaves the file alone. A sport that fails
    // keeps its last good copy for 7 days. Sheets for another season (title year) are dropped.
    // Nothing here touches events.json, eventMatch.js or events.ics.php.
    try {
        const LL_FETCH_EVERY_MS = 6 * 3600 * 1000, LL_RETRY_AFTER_FAIL_MS = 2 * 3600 * 1000, LL_CARRY_MAX_MS = 7 * 86400 * 1000;
        const LL_GID = '1751389180';
        // [team-page label, group name or '', season, league page slug]
        const LL_PAGES = [
            ['Cross Country', 'Boys', 'fall', 'cross-country-boys'], ['Cross Country', 'Girls', 'fall', 'cross-country-girls'],
            ['Field Hockey', '', 'fall', 'field-hockey'], ['Football', '', 'fall', 'football'], ['Golf', '', 'fall', 'golf'],
            ['Boys Soccer', '', 'fall', 'soccer-boys'], ['Girls Soccer', '', 'fall', 'soccer-girls'],
            ['Girls Tennis', '', 'fall', 'tennis-girls'], ['Girls Volleyball', '', 'fall', 'volleyball-girls'],
            ['Boys Basketball', '', 'winter', 'basketball-boys'], ['Girls Basketball', '', 'winter', 'basketball-girls'],
            ['Bowling', '', 'winter', 'bowling'],
            ['Swimming', 'Boys', 'winter', 'boys-swimming'], ['Swimming', 'Girls', 'winter', 'girls-swimming'],
            ['Boys Wrestling', '', 'winter', 'wrestling'], ['Girls Wrestling', '', 'winter', 'wrestling-girls'],
            ['Baseball', '', 'spring', 'baseball'], ['Boys Lacrosse', '', 'spring', 'lacrosse-boys'], ['Girls Lacrosse', '', 'spring', 'lacrosse-girls'],
            ['Softball', '', 'spring', 'softball'], ['Boys Tennis', '', 'spring', 'tennis-boys'],
            ['Track & Field', 'Boys', 'spring', 'track-field-boys'], ['Track & Field', 'Girls', 'spring', 'track-field-girls'],
            ['Boys Volleyball', '', 'spring', 'volleyball-boys']
        ];
        const llPath = path.join(__dirname, '../pm-standings.json');
        let llPrev = null;
        try { llPrev = JSON.parse(fs.readFileSync(llPath, 'utf8').replace(/^﻿/, '')); } catch (_) { llPrev = null; }
        const llNow = Date.now();
        const llGoodAge = llPrev && llPrev.fetchedAt ? llNow - Date.parse(llPrev.fetchedAt) : Infinity;
        const llTryAge = llPrev && llPrev.triedAt ? llNow - Date.parse(llPrev.triedAt) : Infinity;
        const llLastFailed = !!(llPrev && llPrev.triedAt && (!llPrev.fetchedAt || Date.parse(llPrev.triedAt) > Date.parse(llPrev.fetchedAt)));
        const llHasRows = !!(llPrev && llPrev.groups && llPrev.groups.length);
        if (llHasRows && llGoodAge >= 0 && llGoodAge < LL_FETCH_EVERY_MS) {
            console.log(`⏸ LL League standings: not fetched this run - ${llPrev.groups.length} table(s) kept from the fetch ${Math.floor(llGoodAge / 3600000)} h ${Math.floor(llGoodAge % 3600000 / 60000)} min ago (read every 6 h)`);
        } else if (llLastFailed && llTryAge >= 0 && llTryAge < LL_RETRY_AFTER_FAIL_MS) {
            console.log(`⏳ LL League standings: last fetch failed ${Math.floor(llTryAge / 60000)} min ago - next try after 2 h`);
        } else {
            console.log('📡 Fetching Lancaster-Lebanon League standings...');
            const llGet = async (url) => {
                const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', 'Accept': 'text/html,text/csv,*/*' }, redirect: 'follow', signal: AbortSignal.timeout(20000) });
                if (!r.ok) throw new Error('HTTP ' + r.status);
                return await r.text();
            };
            // CSV with quoted cells (the title cell holds a line break).
            const llCsv = (text) => {
                const rows = []; let row = [], cell = '', q = false;
                for (let i = 0; i < text.length; i++) {
                    const ch = text[i];
                    if (q) { if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch; }
                    else if (ch === '"') q = true;
                    else if (ch === ',') { row.push(cell); cell = ''; }
                    else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
                    else if (ch !== '\r') cell += ch;
                }
                if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
                return rows.map(r => r.map(c => String(c).replace(/\s+/g, ' ').trim()));
            };
            // Penn Manor's section out of the grid. Throws with a reason when the shape is not the known one.
            const llParse = (text) => {
                const g = llCsv(text);
                const titleCell = (g.slice(0, 4).reduce((a, r) => a.concat(r), []).find(c => /\b20\d\d\b/.test(c)) || '');
                const year = +((titleCell.match(/\b(20\d\d)\b/) || [])[1] || 0);
                const hi = g.findIndex(r => r.filter(c => c === 'Team').length >= 1);
                if (hi < 1) throw new Error('no "Team" header row');
                const head = g[hi];
                const teamCols = head.map((c, i) => c === 'Team' ? i : -1).filter(i => i >= 0);
                let hit = null;
                for (const tc of teamCols) {
                    const cols = [];
                    for (let c = tc + 1; c < head.length && head[c]; c++) cols.push(head[c]);
                    const rows = [];
                    for (let r = hi + 1; r < g.length; r++) {
                        const team = g[r][tc];
                        if (!team) break;
                        const vals = cols.map((_, k) => g[r][tc + 1 + k] || '');
                        if (!vals.slice(0, 2).every(v => /^\d+$/.test(v))) throw new Error(`"${team}" has no W/L numbers`);
                        const rk = String(g[r][tc - 2] || g[r][tc - 1] || '').trim();
                        rows.push({ rank: /^\d+$/.test(rk) ? +rk : null, team, vals: vals.map(v => /^\d+$/.test(v) ? +v : v) });
                    }
                    if (rows.some(x => /^penn manor$/i.test(x.team))) {
                        let section = '';
                        for (let r = hi - 1; r >= 0 && !section; r--) for (let c = tc; c >= 0 && c >= tc - 3; c--) if (/^(section|division)\b/i.test(g[r][c] || '')) { section = g[r][c]; break; }
                        hit = { section, cols, rows };
                        break;
                    }
                }
                if (!hit) throw new Error('no Penn Manor row');
                if (hit.cols.indexOf('W') !== 0 || hit.cols.indexOf('L') !== 1) throw new Error('columns are ' + hit.cols.join('/') + ', expected W/L first');
                if (hit.rows.length < 3 || hit.rows.length > 14) throw new Error(hit.rows.length + ' teams in the section');
                hit.rows.forEach((x, i) => { x.i = i; if (/^penn manor$/i.test(x.team)) x.pm = true; });
                hit.rows.sort((a, b) => ((a.rank == null ? 99 : a.rank) - (b.rank == null ? 99 : b.rank)) || (a.i - b.i));
                hit.rows.forEach(x => { delete x.i; });
                hit.empty = hit.rows.every(x => x.vals.every(v => !(+v > 0)));
                hit.year = year; hit.title = titleCell;
                return hit;
            };
            const llEndY = new Date(llNow).getUTCMonth() >= 6 ? new Date(llNow).getUTCFullYear() + 1 : new Date(llNow).getUTCFullYear();   // school year ends in...
            const llWantYear = (season) => season === 'fall' ? llEndY - 1 : llEndY;
            const prevBySlug = {};
            ((llPrev && llPrev.groups) || []).forEach(x => { if (x && x.slug) prevBySlug[x.slug] = x; });
            const groups = [], failed = [], otherSeason = [];
            let okN = 0;
            for (const [label, group, season, slug] of LL_PAGES) {
                const page = `https://ll-league.com/${season}-sports/${slug}/`;
                const old = prevBySlug[slug];
                try {
                    let sheet = '';
                    try {
                        const html = await llGet(page);
                        const m = html.match(new RegExp('docs\\.google\\.com/spreadsheets/d/e/([A-Za-z0-9_-]{20,})/pubhtml[^"\']*gid=' + LL_GID));
                        if (m) sheet = m[1];
                        else if (!old || !old.sheet) throw new Error('no standings sheet on the league page');
                    } catch (pe) { if (!old || !old.sheet) throw pe; }
                    if (!sheet) sheet = old.sheet;   // league page unreachable or changed: last known sheet
                    const t = llParse(await llGet(`https://docs.google.com/spreadsheets/d/e/${sheet}/pub?gid=${LL_GID}&single=true&output=csv`));
                    if (t.year !== llWantYear(season)) { otherSeason.push(`${label}${group ? ' ' + group : ''} (${t.year || 'no year'})`); continue; }
                    groups.push({ label, group, season, slug, page, sheet, year: t.year, section: t.section, cols: t.cols, rows: t.rows, empty: t.empty, asOf: new Date(llNow).toISOString() });
                    okN++;
                } catch (e) {
                    failed.push(`${label}${group ? ' ' + group : ''}: ${String(e.message || e).slice(0, 70)}`);
                    if (old && old.asOf && llNow - Date.parse(old.asOf) < LL_CARRY_MAX_MS) groups.push(Object.assign({}, old, { carried: true }));
                }
                await new Promise(r => setTimeout(r, 250));
            }
            const out = {
                _comment: 'Scraper-generated (scripts/scrape.js) from the Lancaster-Lebanon League standings sheets. Do not hand-edit.',
                fetchedAt: okN ? new Date(llNow).toISOString() : ((llPrev && llPrev.fetchedAt) || null),
                triedAt: new Date(llNow).toISOString(),
                groups
            };
            fs.writeFileSync(llPath, JSON.stringify(out, null, 1));
            const live = groups.filter(x => !x.empty).length;
            console.log(`${okN ? '✅' : '❌'} LL League standings: ${okN} table(s) read, ${live} with results, ${groups.filter(x => x.carried).length} kept from an earlier fetch, ${otherSeason.length} for another season skipped${otherSeason.length ? ' — ' + otherSeason.join(', ') : ''}`);
            if (failed.length) {
                console.log(`  ⚠️ LL League standings: ${failed.length} failed — ${failed.join(' | ')}`);
                recordMiss('llStandings', 'LL League standings', failed.slice(0, 3).join(' | ') + (failed.length > 3 ? ` (+${failed.length - 3} more)` : ''), { partial: okN > 0 });
            }
        }
    } catch (e) { console.error('❌ LL League standings error:', e.message); recordMiss('llStandings', 'LL League standings', e); }

    // ---- District 3 power rankings -> pm-rankings.json, PSAC standings -> mu-standings.json (2026-12-22) ----
    // Adam 12-22: the District 3 playoff race on each Penn Manor team page (the two teams above
    // and below Penn Manor, the cut line, "show all") and the PSAC standings on each MU team
    // page; all sports; no credit line. This block only WRITES the two data files -- app.js
    // reads them in a later change, so until then nothing on the site changes.
    //   District 3: powerranking.gimpsoftware.com/Rankings/<Sport>3Ranking.html -- the page the
    //     results block above already reads for Penn Manor's W-L-T. <h2> "<Sport> as of
    //     YYYY-MM-DD h:mm pm"; <h3> freeze date + qualifiers per class (wording differs by
    //     sport); one inner <table> per class whose first header cell is "A".."AAAAAA"; rows
    //     "<td>rank</td><td>..school link..</td><td>W-</td><td>L-</td><td>T</td><td>rating</td>".
    //   PSAC: psacsports.org/standings.aspx?path=<code> (Sidearm) -- one
    //     table.sidearm-standings-table; <caption> "2026-27 Men's Basketball Standings";
    //     every cell is written twice (the "hide-on-large" copy is the phone layout and is
    //     skipped); a row holding only <th> names a division; after the season a school reads
    //     "Millersville * (4)" (clinched, seed).
    // Both parsers were run in a browser on 12-22 against all 16 District 3 pages and all 13
    // PSAC pages. FETCH PLAN (the LL League pattern): read every 3 h; a run in between leaves
    // the file alone; after a run where something failed, wait 10 min (so the next build tries again); a sport that fails keeps
    // its last good table for 7 days. A sport is read while its team has a game from 45 days
    // back to 30 days ahead; a page still showing another season is skipped.
    // Nothing here touches events.json, eventMatch.js or events.ics.php.
    try {
        const RK_EVERY_MS = 3 * 3600 * 1000, RK_RETRY_MS = 10 * 60 * 1000, RK_CARRY_MS = 7 * 86400 * 1000;
        const RK_BACK_MS = 45 * 86400 * 1000, RK_AHEAD_MS = 30 * 86400 * 1000, RK_STALE_PAGE_MS = 45 * 86400 * 1000;
        const rkNow = Date.now();
        const rkGet = async (url) => {
            const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', 'Accept': 'text/html,*/*' }, redirect: 'follow', signal: AbortSignal.timeout(20000) });
            if (!r.ok) throw new Error('HTTP ' + r.status);
            return await r.text();
        };
        const rkTxt = s => String(s || '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;|&#160;/g, ' ').replace(/&amp;/g, '&').replace(/&#39;|&rsquo;/g, "'").replace(/\s+/g, ' ').trim();
        const rkGames = (pred) => events.filter(ev => { if (!ev || !pred(ev.tags || [])) return false; const t = new Date(ev.date).getTime(); return t >= rkNow - RK_BACK_MS && t <= rkNow + RK_AHEAD_MS; });
        const RK_MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
        // "January 27" / "Apr 28" / "10/10/26" -> "Jan 27" / "Apr 28" / "Oct 10"; '' when unreadable.
        const rkShortDate = (s) => {
            let m = /^(\d{1,2})\/(\d{1,2})/.exec(String(s || '').trim());
            if (m) return (+m[1] >= 1 && +m[1] <= 12) ? RK_MON[+m[1] - 1] + ' ' + (+m[2]) : '';
            m = /^([A-Za-z]{3})[A-Za-z]*\.?\s+(\d{1,2})/.exec(String(s || '').trim());
            if (!m) return '';
            const i = RK_MON.findIndex(x => x.toLowerCase() === m[1].toLowerCase());
            return i < 0 ? '' : RK_MON[i] + ' ' + (+m[2]);
        };
        // District 3 ranking page -> { asOf, asOfMs, freeze, quals: {'6A': 16}, classes: [{ cls, rows }] }
        const d3RankParse = (html) => {
            const head = /<h2[^>]*>([\s\S]*?)<\/h2>/i.exec(html);
            const asOf = /as of\s+(\d{4}-\d{2}-\d{2})\s+(\d{1,2}:\d{2}\s*[ap]m)/i.exec(head ? rkTxt(head[1]) : '');
            const h3 = /<h3[^>]*>([\s\S]*?)<\/h3>/i.exec(html);
            const segs = h3 ? h3[1].split(/<br\s*\/?>/i).map(rkTxt) : [];
            const fz = /Freeze(?:\s+date)?\s*:?\s*([A-Za-z]{3,9}\.?\s+\d{1,2}|\d{1,2}\/\d{1,2}(?:\/\d{2,4})?)/i.exec(segs.join(' | '));
            const quals = {};
            const qi = segs.findIndex(s => /qualif/i.test(s));
            if (qi >= 0) {
                const qt = /\dA/.test(segs[qi]) ? segs[qi] : segs[qi] + ' ' + (segs[qi + 1] || '');
                for (const m of qt.slice(qt.search(/qualif/i)).matchAll(/(\d)A\s*(?:[-:(]\s*)?(\d+)/g)) quals[m[1] + 'A'] = +m[2];
            }
            const classes = [];
            for (const m of html.matchAll(/<table[^>]*>\s*<tr[^>]*>\s*<td[^>]*>\s*(A{1,6})\s*<\/td>([\s\S]*?)<\/table>/gi)) {
                const rows = [];
                for (const r of m[2].matchAll(/<tr[^>]*>\s*<td[^>]*>\s*(\d+)\s*<\/td>\s*<td[^>]*>([\s\S]*?)<\/td>\s*<td[^>]*>\s*(\d+)-?\s*<\/td>\s*<td[^>]*>\s*(\d+)-?\s*<\/td>\s*<td[^>]*>\s*(\d+)\s*<\/td>\s*<td[^>]*>([\s\S]*?)<\/td>/gi)) {
                    const rating = parseFloat(rkTxt(r[6])), team = rkTxt(r[2]);
                    if (!team || !isFinite(rating)) continue;
                    rows.push({ rank: +r[1], team, w: +r[3], l: +r[4], t: +r[5], rating: Math.round(rating * 1e6) / 1e6 });
                }
                if (rows.length) classes.push({ cls: m[1].length + 'A', rows });
            }
            return { asOf: asOf ? asOf[1] + ' ' + asOf[2].replace(/\s+/g, ' ') : '', asOfMs: asOf ? Date.parse(asOf[1] + 'T17:00:00Z') : NaN, freeze: fz ? rkShortDate(fz[1]) : '', quals, classes };
        };
        // PSAC standings page -> { title, cols, divisions: [{ name, rows: [[cell, ...]] }] } or null (no table).
        const psacParse = (html) => {
            const tbl = /<table[^>]*class="[^"]*sidearm-standings-table[^"]*"[\s\S]*?<\/table>/i.exec(html);
            if (!tbl) return null;
            const cap = /<caption[^>]*>([\s\S]*?)<\/caption>/i.exec(tbl[0]);
            const cells = (rowHtml, tag) => [...rowHtml.matchAll(new RegExp('<' + tag + '\\b([^>]*)>([\\s\\S]*?)<\\/' + tag + '>', 'gi'))].filter(m => !/hide-on-large/.test(m[1])).map(m => rkTxt(m[2]));
            const thead = /<thead[\s\S]*?<\/thead>/i.exec(tbl[0]);
            const tbody = /<tbody[\s\S]*?<\/tbody>/i.exec(tbl[0]);
            const divisions = []; let cur = null;
            for (const r of (tbody ? tbody[0] : '').matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
                const th = cells(r[1], 'th'), td = cells(r[1], 'td');
                if (th.length && !td.length) { cur = { name: th[0], rows: [] }; divisions.push(cur); continue; }
                if (!td.length) continue;
                if (!cur) { cur = { name: '', rows: [] }; divisions.push(cur); }
                cur.rows.push(td);
            }
            return { title: cap ? rkTxt(cap[1]) : '', cols: thead ? cells(thead[0], 'th') : [], divisions };
        };
        // One source: decide whether to fetch, fetch each wanted team, carry failures, write the file.
        const rkRun = async ({ file, name, missKey, comment, wanted, fetchOne }) => {
            const fp = path.join(__dirname, '../' + file);
            let prev = null;
            try { prev = JSON.parse(fs.readFileSync(fp, 'utf8').replace(/^\uFEFF/, '')); } catch (_) { prev = null; }
            const prevGroups = (prev && Array.isArray(prev.groups)) ? prev.groups : [];
            const goodAge = prev && prev.fetchedAt ? rkNow - Date.parse(prev.fetchedAt) : Infinity;
            const tryAge = prev && prev.triedAt ? rkNow - Date.parse(prev.triedAt) : Infinity;
            const lastFailed = !!(prev && prev.triedAt && (!prev.fetchedAt || Date.parse(prev.triedAt) > Date.parse(prev.fetchedAt)));
            if (!wanted.length && !prevGroups.length) { console.log(`⏸ ${name}: no team in season - nothing to read`); return; }
            if (!lastFailed && goodAge >= 0 && goodAge < RK_EVERY_MS) {
                console.log(`⏸ ${name}: not fetched this run - ${prevGroups.length} table(s) kept from the fetch ${Math.floor(goodAge / 3600000)} h ${Math.floor(goodAge % 3600000 / 60000)} min ago (read every 3 h)`);
                return;
            }
            if (lastFailed && tryAge >= 0 && tryAge < RK_RETRY_MS) {
                console.log(`⏳ ${name}: last fetch had a failure ${Math.floor(tryAge / 60000)} min ago - next try 10 min after it`);
                return;
            }
            console.log(`📡 Fetching ${name} (${wanted.length} team(s))...`);
            const prevByKey = {};
            prevGroups.forEach(x => { if (x && x.key) prevByKey[x.key] = x; });
            const groups = [], failed = [], skipped = [];
            let okN = 0;
            for (const w of wanted) {
                try {
                    const g = await fetchOne(w);
                    if (g && g.skip) skipped.push(g.skip);
                    else { groups.push(Object.assign({ key: w.key }, g, { asOf: new Date(rkNow).toISOString() })); okN++; }
                } catch (e) {
                    failed.push(`${w.label}: ${String((e && e.message) || e).slice(0, 70)}`);
                    const old = prevByKey[w.key];
                    if (old && old.asOf && rkNow - Date.parse(old.asOf) < RK_CARRY_MS) groups.push(Object.assign({}, old, { carried: true }));
                }
                await new Promise(r => setTimeout(r, 250));
            }
            const out = {
                _comment: comment,
                fetchedAt: failed.length ? ((prev && prev.fetchedAt) || null) : new Date(rkNow).toISOString(),
                triedAt: new Date(rkNow).toISOString(),
                groups
            };
            fs.writeFileSync(fp, JSON.stringify(out, null, 1));
            console.log(`${(okN || !failed.length) ? '✅' : '❌'} ${name}: ${okN} table(s) read, ${groups.filter(x => !x.empty).length} with results, ${groups.filter(x => x.carried).length} kept from an earlier fetch, ${skipped.length} for another season skipped${skipped.length ? ' — ' + skipped.join(', ') : ''}`);
            if (failed.length) {
                console.log(`  ⚠️ ${name}: ${failed.length} failed — ${failed.join(' | ')}`);
                recordMiss(missKey, name, failed.slice(0, 3).join(' | ') + (failed.length > 3 ? ` (+${failed.length - 3} more)` : ''), { partial: okN > 0 });
            }
        };

        // ---- District 3 (Penn Manor) ----
        try {
            // [team-page label, sport tag, gender tag or '', District 3 sport name]
            const D3_RANK_PAGES = [
                ['Football', 'Football', '', 'Football'], ['Boys Soccer', 'Soccer', 'Boys', 'Soccer - Boys'], ['Girls Soccer', 'Soccer', 'Girls', 'Soccer - Girls'],
                ['Field Hockey', 'Field Hockey', '', 'Field Hockey'], ['Girls Volleyball', 'Volleyball', 'Girls', 'Volleyball - Girls'], ['Girls Tennis', 'Tennis', 'Girls', 'Tennis - Girls'],
                ['Boys Basketball', 'Basketball', 'Boys', 'Basketball - Boys'], ['Girls Basketball', 'Basketball', 'Girls', 'Basketball - Girls'], ['Boys Wrestling', 'Wrestling', 'Boys', 'Wrestling - Boys'],
                ['Baseball', 'Baseball', '', 'Baseball'], ['Softball', 'Softball', '', 'Softball'], ['Boys Lacrosse', 'Lacrosse', 'Boys', 'Lacrosse - Boys'], ['Girls Lacrosse', 'Lacrosse', 'Girls', 'Lacrosse - Girls'],
                ['Boys Tennis', 'Tennis', 'Boys', 'Tennis - Boys'], ['Boys Volleyball', 'Volleyball', 'Boys', 'Volleyball - Boys']
            ];
            const pmVarsity = (sport, gender) => (t) => t.includes('PM') && t.includes('Athletics') && t.includes(sport) && (!gender || t.includes(gender)) && !t.includes('JV') && !t.includes('Jr High');
            const wanted = D3_RANK_PAGES.filter(([, sport, gender]) => rkGames(pmVarsity(sport, gender)).length)
                .map(([label, sport, gender, d3]) => ({ key: d3, label, sport, gender, d3 }));
            await rkRun({
                file: 'pm-rankings.json', name: 'District 3 rankings', missKey: 'd3Rankings', wanted,
                comment: 'Scraper-generated (scripts/scrape.js) from the PIAA District 3 power-ranking pages. Do not hand-edit.',
                fetchOne: async (w) => {
                    const page = 'https://powerranking.gimpsoftware.com/Rankings/' + encodeURIComponent(w.d3 + '3Ranking.html');
                    const p = d3RankParse(await rkGet(page));
                    if (!p.classes.length) throw new Error('no ranking tables in the answer (challenge page?)');
                    const c = p.classes.find(x => x.rows.some(r => r.team === 'Penn Manor'));
                    if (!c) throw new Error('Penn Manor is not on the page');
                    if (!isFinite(p.asOfMs) || rkNow - p.asOfMs > RK_STALE_PAGE_MS) return { skip: `${w.label} (page last updated ${p.asOf || 'unknown'})` };
                    const me = c.rows.find(r => r.team === 'Penn Manor');
                    return {
                        label: w.label, sport: w.sport, gender: w.gender, d3: w.d3, page, cls: c.cls,
                        qualifiers: p.quals[c.cls] || null, total: c.rows.length, pmRank: me.rank, freeze: p.freeze, pageAsOf: p.asOf,
                        rows: c.rows.map(r => (r.team === 'Penn Manor' ? Object.assign({}, r, { pm: true }) : r)),
                        empty: me.w + me.l + me.t === 0
                    };
                }
            });
        } catch (e) { console.error('❌ District 3 rankings error:', e.message); recordMiss('d3Rankings', 'District 3 rankings', e); }

        // ---- PSAC (Millersville) ----
        try {
            // [PSAC path code, sport tag, gender tag or '']
            const PSAC_PAGES = [
                ['football', 'Football', ''], ['fhockey', 'Field Hockey', ''], ['msoc', 'Soccer', "Men's"], ['wsoc', 'Soccer', "Women's"], ['wvball', 'Volleyball', "Women's"],
                ['mbball', 'Basketball', "Men's"], ['wbball', 'Basketball', "Women's"], ['wrestling', 'Wrestling', ''],
                ['baseball', 'Baseball', ''], ['softball', 'Softball', ''], ['wlax', 'Lacrosse', "Women's"], ['mten', 'Tennis', "Men's"], ['wten', 'Tennis', "Women's"]
            ];
            const muVarsity = (sport, gender) => (t) => t.includes('MU') && t.includes('Athletics') && !t.includes('Club Sports') && t.includes(sport)
                && (!gender || !t.includes(gender === "Men's" ? "Women's" : "Men's"));
            const wanted = PSAC_PAGES.map(([code, sport, gender]) => ({ key: code, code, sport, gender, label: gender ? gender + ' ' + sport : sport, games: rkGames(muVarsity(sport, gender)) }))
                .filter(w => w.games.length);
            await rkRun({
                file: 'mu-standings.json', name: 'PSAC standings', missKey: 'psacStandings', wanted,
                comment: 'Scraper-generated (scripts/scrape.js) from the PSAC standings pages (psacsports.org). Do not hand-edit.',
                fetchOne: async (w) => {
                    const page = 'https://psacsports.org/standings.aspx?path=' + w.code;
                    const p = psacParse(await rkGet(page));
                    if (!p || !p.divisions.length) throw new Error('no standings table in the answer');
                    const team = (cell) => { const m = /^(.*?)\s*(\*)?\s*(?:\((\d+)\))?$/.exec(String(cell || '')); return { name: m ? m[1].trim() : String(cell || ''), clinched: !!(m && m[2]), seed: m && m[3] ? +m[3] : null }; };
                    const divisions = p.divisions.map(d => ({ name: d.name, rows: d.rows.map(cells => { const t = team(cells[0]); const row = { team: t.name, vals: cells.slice(1) }; if (t.seed != null) row.seed = t.seed; if (t.clinched) row.clinched = true; if (t.name === 'Millersville') row.mu = true; return row; }) }));
                    const mine = divisions.find(d => d.rows.some(r => r.mu));
                    if (!mine) throw new Error('Millersville is not on the page');
                    // "2026-27 ..." covers Aug 2026 - Jul 2027; "2026 ..." covers calendar 2026.
                    const ty = /^(\d{4})(?:-(\d{2}))?\b/.exec(p.title);
                    const inSeason = ty && w.games.some(g => { const d = new Date(g.date), y = d.getUTCFullYear(); return ty[2] ? (d.getUTCMonth() >= 7 ? y === +ty[1] : y === +ty[1] + 1) : y === +ty[1]; });
                    if (!inSeason) return { skip: `${w.label} (${p.title || 'no title'})` };
                    const me = mine.rows.find(r => r.mu);
                    return {
                        label: w.label, sport: w.sport, gender: w.gender, path: w.code, page, title: p.title, season: ty[0],
                        division: mine.name, cols: p.cols.slice(1), divisions,
                        empty: /^0-0/.test(me.vals[0] || '') && /^0-0/.test(me.vals[p.cols.indexOf('Overall') - 1] || '0-0')
                    };
                }
            });
        } catch (e) { console.error('❌ PSAC standings error:', e.message); recordMiss('psacStandings', 'PSAC standings', e); }
    } catch (e) { console.error('❌ Rankings / standings error:', e.message); }

    // ---- Standings / rankings state -> status.json (2026-12-22) ------------------------------
    // Adam 12-22: the status page should show these sources. status.json is written earlier in
    // the run, before the three standings fetches, so their state is added to it here:
    // `standings.sources[]` (one entry per file: tables, with results, carried, last full read,
    // last try) for the status page's "Standings & Rankings" card, and one sourceHealth check,
    // `standings.fetch`, that fails while any of the three had a failed fetch or shows a table
    // kept from an earlier read (his 12-08 rule: carried data keeps the status red).
    try {
        const stPath = path.join(__dirname, '../status.json');
        const st = JSON.parse(fs.readFileSync(stPath, 'utf8'));
        const stOne = (file, label) => {
            let j = null;
            try { j = JSON.parse(fs.readFileSync(path.join(__dirname, '../' + file), 'utf8').replace(/^\uFEFF/, '')); } catch (_) { j = null; }
            if (!j) return { label, file, present: false, tables: 0, withResults: 0, carried: [], fetchedAt: null, triedAt: null, lastFailed: false };
            const g = (Array.isArray(j.groups) ? j.groups : []).filter(Boolean);
            const nm = x => String(x.label || '') + (x.group ? ' ' + x.group : '');
            return { label, file, present: true, tables: g.length, withResults: g.filter(x => !x.empty).length, carried: g.filter(x => x.carried).map(nm),
                fetchedAt: j.fetchedAt || null, triedAt: j.triedAt || null,
                lastFailed: !!(j.triedAt && (!j.fetchedAt || Date.parse(j.triedAt) > Date.parse(j.fetchedAt))) };
        };
        const stSources = [stOne('pm-standings.json', 'LL League standings'), stOne('pm-rankings.json', 'District 3 rankings'), stOne('mu-standings.json', 'PSAC standings')];
        st.standings = { sources: stSources };
        const stBad = stSources.filter(s => s.lastFailed || s.carried.length);
        if (st.sourceHealth && Array.isArray(st.sourceHealth.checks)) {
            st.sourceHealth.checks = st.sourceHealth.checks.filter(c => c && c.key !== 'standings.fetch');
            st.sourceHealth.checks.push({ key: 'standings.fetch', ok: stBad.length === 0, value: stBad.length,
                ...(stBad.length ? { sources: stBad.map(s => s.label + (s.carried.length ? ` (${s.carried.length} carried)` : ' (last fetch failed)')) } : {}) });
            st.sourceHealth.failing = st.sourceHealth.checks.filter(c => !c.ok).map(c => c.key);
            st.sourceHealth.ok = st.sourceHealth.failing.length === 0;
        }
        fs.writeFileSync(stPath, JSON.stringify(st, null, 2));
        console.log(`${stBad.length ? '⚠️' : '✅'} Standings status: ${stSources.map(s => `${s.label} ${s.tables} table(s)${s.carried.length ? ', ' + s.carried.length + ' carried' : ''}${s.lastFailed ? ', last fetch failed' : ''}`).join(' · ')}` + (stBad.length ? ' — sourceHealth standings.fetch FAILING' : ''));
    } catch (e) { console.log(`  ⚠️ Standings status error: ${e.message}`); }

    // (Community Board generator REMOVED 2026-07-28 — the Board page was
    // replaced by the Food page (full excision, replacement precedent). The
    // sheet fetch, per-category TTL policy, and board.json write are gone;
    // board.json is deleted from the repo. The Google Form + response sheet
    // (1FZ-eFzLYFAgNd7aBCrU5uwb5wMQ2x9tBf_KLGa6GJS0) can be closed at leisure.)

    // (Business-review overlay removed 2026-07-13. The review UI was retired
    // 2026-07-07 and nothing renders rating/reviewCount, so the hourly sheet
    // fetch + services.json write-back is gone. services.json is now written
    // ONLY by sync-directory.js — the sync→scrape order in main.yml is plain
    // convention, no longer load-bearing. Review Form/sheet can be closed.)

    // Source-miss tally (2026-11-24): fold this run's recordMiss() calls into today's
    // status-history.json entry. Last thing before the ping so the news feeds count.
    sideSave();   // 2026-12-08 phase 3: clubs + news stamps are set after the snapshot was written
    flushSourceMisses({ pennManorGeneral: pmCarry.general, pennManorAthletics: pmCarry.athletics, manor: pmCarry.manor, eckert: pmCarry.eckert, ...sideState.carried, ...feedState.carried, district3: pmRes.bySource.D3 || 0, paWrestling: pmRes.bySource.PAW || 0, pmHudl: pmRes.bySource.Hudl || 0 });

    // Dead-man switch ping. If the GitHub Action secret HEALTHCHECK_URL is set, ping it
    // when the scrape completes. If the scrape never finishes (hang, crash, GitHub Actions
    // outage, etc.) the healthchecks.io service will email the admin after the configured
    // grace period. Fails silently if the URL isn't configured or the ping fails — we
    // don't want monitoring to ever break the scrape itself.
    const healthUrl = process.env.HEALTHCHECK_URL;
    if (healthUrl) {
        try {
            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(), 5000);
            await fetch(healthUrl, { signal: ctrl.signal }).catch(() => {});
            clearTimeout(timer);
            console.log("🫀 Healthcheck ping sent");
        } catch (_) { /* never break the scrape on monitoring failure */ }
    }

    console.log("✅ All data compilations complete.");
}

runScraper();
