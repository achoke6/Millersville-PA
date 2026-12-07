<?php
// Millersville.APP — iCal subscription endpoint.
//
// Calendar apps (Apple Calendar, Google Calendar, Outlook) poll this URL
// every few hours and refresh their local copy. The user's favorites are
// encoded in the URL as comma-separated feed-pref IDs:
//
//   /events.ics?p=mu-football,clubs-arts,club:RUF,family-events,interest:music
//
// On each request we load the same events.json the static site uses, run
// each event through a PHP port of app.js's eventMatchesFeed(), and emit
// the matching events as RFC 5545 VEVENT entries.
//
// MAINTENANCE NOTE: the filter logic below mirrors eventMatchesFeed() in
// app.js. If you change the filter rules in app.js (new pref category,
// new tag mapping), update this file in lockstep — calendar subscribers
// will silently get the old behavior otherwise.

header('Content-Type: text/calendar; charset=utf-8');
header('Content-Disposition: inline; filename="millersville-favorites.ics"');
// 1 hour matches the scraper's cron cadence — no point serving newer.
// Calendar clients also honor REFRESH-INTERVAL/X-PUBLISHED-TTL inside
// the calendar body, but a Cache-Control header helps any CDN/proxy too.
header('Cache-Control: public, max-age=3600');

// Load events from the same JSON file the static site uses. Resolves to
// /events.json at the document root since this PHP file lives there too.
$eventsPath = __DIR__ . '/events.json';
if (!file_exists($eventsPath)) {
    http_response_code(503);
    echo "Events data unavailable. Try again in a few minutes.";
    exit;
}
$events = json_decode(file_get_contents($eventsPath), true);
if (!is_array($events)) {
    http_response_code(503);
    echo "Events data corrupted.";
    exit;
}

// Parse user's feed prefs from the ?p= query parameter. URL-decoded comma list.
$prefsRaw = isset($_GET['p']) ? (string)$_GET['p'] : '';
$prefs = array_values(array_filter(array_map('trim', explode(',', $prefsRaw)), 'strlen'));

// =====================================================================
// SPORT/TYPE END-TIME DEFAULTS — declared BEFORE the filter/emission code
// below (moved here 2026-07-27; see the note at their old spot in HELPERS:
// `const` executes in file order, and declaring them after the emission
// loop was the source of the HTTP 500 on real pref ids).
//
// MUST stay in lockstep with SPORT_DEFAULTS / TYPE_DEFAULTS / DEFAULT_
// DURATION_HOURS in app.js. Same values, same lookup order. The app uses
// these at render time; this file uses them when emitting the iCal feed.
// If you change the JS map, change this map — calendar subscribers see
// the wrong end times otherwise.
// =====================================================================
const ICS_SPORT_DEFAULTS = [
    'baseball'      => 3,   'softball'      => 3,
    'football'      => 3,   'wrestling'     => 3,   'track' => 6,
    'basketball'    => 2,   'soccer'        => 2,   'tennis' => 2,
    'lacrosse'      => 2,   'field hockey'  => 2,   'cross country' => 2,
    'volleyball'    => 1.5,
    'swimming'      => 3,   'golf'          => 5,
];
const ICS_TYPE_DEFAULTS = [
    'live music'   => 4,
    'concert'      => 2.5,  'performance' => 2.5,
    'theater'      => 2.5,  'theatre'     => 2.5,
    'lecture'      => 2,    'film'        => 2,
];
const ICS_DEFAULT_DURATION_HOURS = 2;

// If no prefs supplied, return an empty-but-valid calendar with a hint
// inside it. Better than a confusing error — most calendar apps will show
// the calendar name regardless and the user can troubleshoot from there.
$emptyHint = empty($prefs);

// Filter the events.
$filtered = $emptyHint ? [] : array_values(array_filter($events, 'eventMatchesFeed'));

// Sort by start date so calendar imports preserve order on first add.
usort($filtered, function($a, $b) {
    $ta = parseInstant($a['date'] ?? '');
    $tb = parseInstant($b['date'] ?? '');
    return ($ta ? $ta->getTimestamp() : 0) <=> ($tb ? $tb->getTimestamp() : 0);
});

// Emit the calendar.
$lines = [];
$lines[] = 'BEGIN:VCALENDAR';
$lines[] = 'VERSION:2.0';
$lines[] = 'PRODID:-//Millersville.APP//Events Subscription//EN';
$lines[] = 'METHOD:PUBLISH';
$lines[] = 'CALSCALE:GREGORIAN';
$lines[] = 'X-WR-CALNAME:Millersville.APP — My Favorites';
$lines[] = 'X-WR-CALDESC:Filtered events from millersville.app, refreshed hourly.';
$lines[] = 'X-WR-TIMEZONE:America/New_York';
// Refresh hints. PT1H = 1 hour. Apple Calendar honors REFRESH-INTERVAL;
// Outlook/Microsoft prefers X-PUBLISHED-TTL. Sending both covers everyone.
$lines[] = 'REFRESH-INTERVAL;VALUE=DURATION:PT1H';
$lines[] = 'X-PUBLISHED-TTL:PT1H';

if ($emptyHint) {
    // Single placeholder VEVENT explaining the empty state. Better UX than
    // a calendar that shows nothing — at least the user knows it loaded.
    $now = gmdate('Ymd\THis\Z');
    $lines[] = 'BEGIN:VEVENT';
    $lines[] = 'UID:no-prefs-' . md5($prefsRaw) . '@millersville.app';
    $lines[] = 'DTSTAMP:' . $now;
    $lines[] = 'DTSTART:' . $now;
    $lines[] = 'DTEND:' . $now;
    $lines[] = 'SUMMARY:' . icsEscape('No favorites in subscription URL');
    $lines[] = 'DESCRIPTION:' . icsEscape("This subscription URL didn't include any favorites. Visit https://millersville.app, set your favorites in the ⭐ menu, then re-generate your subscription URL.");
    $lines[] = 'END:VEVENT';
} else {
    foreach ($filtered as $e) {
        $vevent = buildVevent($e);
        if ($vevent !== null) {
            foreach ($vevent as $line) $lines[] = $line;
        }
    }
}

$lines[] = 'END:VCALENDAR';

// Output with CRLF line endings and 75-octet folding per RFC 5545.
$folded = array_map('icsFold', $lines);
echo implode("\r\n", $folded) . "\r\n";


// =====================================================================
// HELPERS
// =====================================================================

/**
 * Parse an event date string into a DateTime. Mirrors parseEventInstant
 * in scrape.js — naive strings without TZ marker are treated as ET wall
 * clock, ISO-with-Z strings as UTC, ISO-with-offset strings as their
 * declared offset.
 */
function parseInstant($s) {
    if (!$s) return null;
    $s = trim($s);
    try {
        if (preg_match('/(?:Z|[+-]\d{2}:?\d{2})$/i', $s)) {
            return new DateTime($s);
        }
        return new DateTime($s, new DateTimeZone('America/New_York'));
    } catch (Exception $ex) {
        return null;
    }
}

// SPORT/TYPE END-TIME DEFAULTS moved to the top of the file (2026-07-27):
// `const` executes in file order (unlike function declarations, which
// hoist), so declaring them here — below the emission loop that reads
// them — was a fatal "Undefined constant" (HTTP 500) the moment any
// event matched a real pref and lacked a source endTime.

/**
 * Resolve an event's end time. Order:
 *   1. $e['endTime'] (ISO from scraper) — wins always.
 *   2. SPORT_DEFAULTS lookup against tags (case-insensitive), then title.
 *   3. Phantom Power tag → live music default.
 *   4. TYPE_DEFAULTS lookup (concert, lecture, etc.).
 *   5. ICS_DEFAULT_DURATION_HOURS as final fallback.
 * Returns a DateTime in UTC. Fractional hours (volleyball 1.5, concert 2.5)
 * are converted to minutes so DateTime::modify gets an integer.
 */
function resolveEventEndTime($e, DateTime $startUtc) {
    // 1. Real source endTime — winner.
    if (!empty($e['endTime'])) {
        $endDt = parseInstant((string)$e['endTime']);
        if ($endDt) {
            $endDt->setTimezone(new DateTimeZone('UTC'));
            return $endDt;
        }
    }

    $tags = isset($e['tags']) && is_array($e['tags']) ? $e['tags'] : [];
    $lowerTags = array_map(function($t) { return strtolower((string)$t); }, $tags);
    $title = strtolower(isset($e['title']) ? (string)$e['title'] : '');
    $addMinutes = function($hours) use ($startUtc) {
        $m = (int) round($hours * 60);
        return (clone $startUtc)->modify('+' . $m . ' minutes');
    };

    // 2. Sport — tags then title.
    foreach (ICS_SPORT_DEFAULTS as $sport => $hours) {
        if (in_array($sport, $lowerTags, true)) return $addMinutes($hours);
    }
    foreach (ICS_SPORT_DEFAULTS as $sport => $hours) {
        if (strpos($title, $sport) !== false) return $addMinutes($hours);
    }

    // 3. Phantom Power → live music.
    if (in_array('phantom power', $lowerTags, true)) {
        return $addMinutes(ICS_TYPE_DEFAULTS['live music']);
    }

    // 4. Other type defaults — tags then title.
    foreach (ICS_TYPE_DEFAULTS as $type => $hours) {
        if (in_array($type, $lowerTags, true) || strpos($title, $type) !== false) {
            return $addMinutes($hours);
        }
    }

    // 5. Final fallback.
    return $addMinutes(ICS_DEFAULT_DURATION_HOURS);
}

/**
 * Build the VEVENT block for one event. Returns array of lines (unfolded)
 * or null if the event lacks essential data.
 */
function buildVevent($e) {
    $title = isset($e['title']) ? (string)$e['title'] : '';
    $date  = isset($e['date'])  ? (string)$e['date']  : '';
    if (!$title || !$date) return null;

    $dt = parseInstant($date);
    if (!$dt) return null;

    // Convert to UTC for emit. Most calendar clients handle UTC reliably;
    // emitting TZID-prefixed times would require a VTIMEZONE block which
    // is a lot of fiddly RFC 5545 boilerplate for marginal benefit.
    $dt->setTimezone(new DateTimeZone('UTC'));
    $dtstart = $dt->format('Ymd\THis\Z');

    // Resolve end time: real $e['endTime'] from the scraper wins; otherwise
    // sport/type/generic default via resolveEventEndTime. Mirrors getEvent
    // EndTime in app.js so calendar subscribers see the same end time as
    // visitors to millersville.app for any given event.
    $dtEnd = resolveEventEndTime($e, $dt);
    $dtend = $dtEnd->format('Ymd\THis\Z');

    // Stable UID so calendar clients deduplicate across refreshes and update
    // existing entries when our data changes. Source link + date keeps each
    // occurrence distinct (recurring events from the same URL get unique
    // UIDs by date, otherwise calendar clients would dedupe them down to one).
    $uidSource = (isset($e['sourceLink']) && $e['sourceLink'] ? $e['sourceLink'] : $title)
                 . '|' . $date;
    $uid = md5($uidSource) . '@millersville.app';

    // DTSTAMP is the time we generated this entry — required by RFC 5545.
    $dtstamp = gmdate('Ymd\THis\Z');

    $location    = isset($e['location'])    ? (string)$e['location']    : '';
    $description = isset($e['description']) ? (string)$e['description'] : '';
    // FIX 2026-07-27: $tags was never defined in this function, so the
    // CATEGORIES emit below ("if (!empty($tags))") silently never fired.
    $tags        = isset($e['tags']) && is_array($e['tags']) ? $e['tags'] : [];
    $sourceLink  = isset($e['sourceLink'])  ? (string)$e['sourceLink']  : '';

    // Build description with a footer pointing back to the source. Helpful
    // when the user wants to see ticket info, full details, etc.
    $descParts = [];
    if ($description) $descParts[] = $description;
    if ($sourceLink)  $descParts[] = 'Details: ' . $sourceLink;
    $descFinal = implode("\n\n", $descParts);

    $lines = [];
    $lines[] = 'BEGIN:VEVENT';
    $lines[] = 'UID:' . $uid;
    $lines[] = 'DTSTAMP:' . $dtstamp;
    // Time-TBA playoff rows (pm-postseason.json date-only entries, 2026-11-11) go out as
    // ALL-DAY events so subscribers never see the build's noon placeholder as a real time.
    $timeTBA = !empty($e['timeTBA']);
    // ALL-DAY rows (2026-12-01): every row the site prints as "All Day" ($e['allDay']) goes
    // out as an all-day entry as well — MU Calendar holidays / breaks / academic dates, Penn
    // Manor book fairs and chorus days, Borough / Raney / Backyard date entries, multi-day MU
    // meets. Before this they exported with the clock time their stored date happens to carry
    // (12:00 AM – 2:00 AM, 12:00 AM – 11:59 PM, 7:00 AM …). Display only: nothing here touches
    // which events a subscription matches (eventMatchesFeed above is unchanged).
    //   First day = the Eastern date of the stored start (every source's anchor — Eastern
    //   midnight, noon UTC, noon Eastern — falls on the right day).
    //   Last day  = the Eastern date 12 h + 1 s BEFORE the stored end. That lands inside the
    //   true last day for all three end shapes: 11:59:59 PM of the last day (Penn Manor),
    //   10:59 PM of the last day (MU meets), and "start + N×24 h" (Borough-style), and it is
    //   safe across the clock change. No endTime, an end on the first day, or a Time-TBA row
    //   = one day (Time-TBA rows are unchanged: one day + "(time TBA)" in the SUMMARY).
    $allDay = $timeTBA || !empty($e['allDay']);
    if ($allDay) {
        $etZone = new DateTimeZone('America/New_York');
        $etDay = clone $dt; $etDay->setTimezone($etZone);
        $lastYmd = $etDay->format('Y-m-d');
        if (!$timeTBA && !empty($e['endTime'])) {
            $endEt = parseInstant((string)$e['endTime']);
            if ($endEt) {
                $endEt->setTimezone($etZone);
                $endEt->modify('-43201 seconds');
                $endYmd = $endEt->format('Y-m-d');
                // Later than the first day, and sane (a bad end must not paint months).
                $spanDays = (int) round((strtotime($endYmd . ' 12:00:00 UTC') - strtotime($lastYmd . ' 12:00:00 UTC')) / 86400);
                if ($spanDays >= 1 && $spanDays <= 60) $lastYmd = $endYmd;
            }
        }
        $etNext = new DateTime($lastYmd . ' 00:00:00', $etZone);   // DTEND is exclusive: the day AFTER the last day
        $etNext->modify('+1 day');
        $lines[] = 'DTSTART;VALUE=DATE:' . $etDay->format('Ymd');
        $lines[] = 'DTEND;VALUE=DATE:'   . $etNext->format('Ymd');
    } else {
        $lines[] = 'DTSTART:' . $dtstart;
        $lines[] = 'DTEND:'   . $dtend;
    }
    // Postseason round (pm-postseason.json, 2026-11-04) leads the SUMMARY so a
    // subscriber's calendar reads "District 3 Class 6A First Round — Boys Varsity Football vs …".
    $round   = isset($e['round']) && $e['round'] ? (string)$e['round'] : '';
    $lines[] = 'SUMMARY:' . icsEscape(($round ? $round . ' — ' . $title : $title) . ($timeTBA ? ' (time TBA)' : ''));
    if ($location)   $lines[] = 'LOCATION:'    . icsEscape($location);
    if ($descFinal)  $lines[] = 'DESCRIPTION:' . icsEscape($descFinal);
    if ($sourceLink) $lines[] = 'URL:'         . $sourceLink; // URLs aren't text-escaped per RFC
    if (!empty($tags)) {
        // CATEGORIES uses comma as the LIST separator (RFC 5545 §3.8.1.2),
        // so escape each tag individually for the rare case where a tag
        // contains a comma, then join with unescaped commas as separators.
        $escapedTags = array_map('icsEscape', $tags);
        $lines[] = 'CATEGORIES:' . implode(',', $escapedTags);
    }
    $lines[] = 'END:VEVENT';
    return $lines;
}

/**
 * Escape a value for use in an iCal text field. Per RFC 5545 §3.3.11:
 *   backslash → \\
 *   semicolon → \;
 *   comma     → \,
 *   newline   → \n
 *   carriage return is dropped (most clients can't handle it)
 */
function icsEscape($s) {
    $s = str_replace("\r\n", "\n", $s);
    return str_replace(
        ['\\',  ';',  ',',  "\n"],
        ['\\\\', '\\;', '\\,', '\\n'],
        $s
    );
}

/**
 * Fold a long content line per RFC 5545: max 75 octets, then CRLF + space
 * for continuation. Most parsers tolerate longer, but we follow spec to
 * be safe with strict importers (corporate Exchange, etc).
 */
function icsFold($line) {
    if (strlen($line) <= 75) return $line;
    $folded = '';
    $remaining = $line;
    // First physical line: 75 octets. Continuation lines start with a
    // space that counts toward the 75, so they carry 74 octets of text.
    $limit = 75;
    while (strlen($remaining) > $limit) {
        $cut = $limit;
        // Never cut inside a UTF-8 character (emoji, curly quote, en dash):
        // a byte of the form 10xxxxxx is the middle of one, so back up to
        // the byte that starts it. (2026-12-07)
        while ($cut > 1 && (ord($remaining[$cut]) & 0xC0) === 0x80) $cut--;
        $folded .= substr($remaining, 0, $cut) . "\r\n ";
        $remaining = substr($remaining, $cut);
        $limit = 74;
    }
    return $folded . $remaining;
}

/**
 * Filter predicate. Mirrors eventMatchesFeed() in app.js — keep in sync
 * if either is edited.
 */
function eventMatchesFeed($e) {
    global $prefs;
    if (empty($prefs)) return false;

    $tags  = isset($e['tags']) && is_array($e['tags']) ? $e['tags'] : [];
    $title = isset($e['title']) ? strtolower((string)$e['title']) : '';

    // (Borough "Reserve Public Meeting Room" noise is dropped at SCRAPE time as
    // of 2026-07-28 — the render-time noise check that lived here was retired,
    // matching lib/eventMatch.js; unenriched placeholders never reach events.json.)

    // Family Friendly — matches any event with the kidFriendly flag.
    if (in_array('family-events', $prefs, true) && !empty($e['kidFriendly'])) return true;

    // Interests (2026-11-12) — `interest:<key>` prefs match events.interests[] (scrape-time,
    // scripts/interests.js). HARD RULE 7 twin of the same check in lib/eventMatch.js.
    if (!empty($e['interests']) && is_array($e['interests'])) {
        foreach ($prefs as $fp) {
            if (is_string($fp) && strpos($fp, 'interest:') === 0 && in_array(substr($fp, 9), $e['interests'], true)) return true;
        }
    }

    $tagsLower = array_map('strtolower', $tags);

    // Per-level sport config: lowercased sport tag => [feed-id suffix, [genders]].
    // Mirrors SPORT_GENDERS in app.js / SPORT_CFG in lib/eventMatch.js — KEEP IN
    // LOCKSTEP. [] genders = single (match base pref, any gender); 2 genders =
    // split (match <level>-<sport>-<gender> using the event's gender tag).
    $sportCfg = [
        'pm' => [
            'baseball' => ['baseball', []], 'softball' => ['softball', []], 'football' => ['football', []],
            'field hockey' => ['fieldhockey', []], 'golf' => ['golf', []], 'cross country' => ['crosscountry', []],
            'swimming' => ['swimming', []], 'track' => ['track', []], 'bowling' => ['bowling', []],
            'soccer' => ['soccer', ['boys', 'girls']], 'tennis' => ['tennis', ['boys', 'girls']],
            'volleyball' => ['volleyball', ['boys', 'girls']], 'basketball' => ['basketball', ['boys', 'girls']],
            'wrestling' => ['wrestling', ['boys', 'girls']], 'lacrosse' => ['lacrosse', ['boys', 'girls']],
            'unified track & field' => ['unified-track', []], 'unified bocce' => ['unified-bocce', []],
        ],
        'mu' => [
            'baseball' => ['baseball', []], 'football' => ['football', []], 'wrestling' => ['wrestling', []],
            'cross country' => ['crosscountry', []], 'field hockey' => ['fieldhockey', []], 'lacrosse' => ['lacrosse', []],
            'softball' => ['softball', []], 'swimming' => ['swimming', []], 'volleyball' => ['volleyball', []], 'track' => ['track', []],
            'basketball' => ['basketball', ['mens', 'womens']], 'golf' => ['golf', ['mens', 'womens']],
            'soccer' => ['soccer', ['mens', 'womens']], 'tennis' => ['tennis', ['mens', 'womens']],
        ],
    ];
    $genderTagSuffix = ['boys' => 'boys', 'girls' => 'girls', "men's" => 'mens', "women's" => 'womens'];
    // Single sports match the base pref; split sports require the event's gender tag.
    $matchSportPref = function($tagsLower, $prefs, $level) use ($sportCfg, $genderTagSuffix) {
        $cfg = $sportCfg[$level];
        $gsuf = null;
        foreach ($tagsLower as $tl) { if (isset($genderTagSuffix[$tl])) { $gsuf = $genderTagSuffix[$tl]; break; } }
        foreach ($cfg as $sport => $info) {
            if (!in_array($sport, $tagsLower, true)) continue;
            $base = $level . '-' . $info[0];
            if (count($info[1]) >= 2) {
                if ($gsuf !== null && in_array($base . '-' . $gsuf, $prefs, true)) return true;
            } elseif (in_array($base, $prefs, true)) {
                return true;
            }
        }
        return false;
    };

    // PM athletics
    if (in_array('PM', $tags, true) && (in_array('Athletics', $tags, true) || in_array('Athletic Competitions', $tags, true))) {
        return $matchSportPref($tagsLower, $prefs, 'pm');
    }
    // PM non-athletic
    if (in_array('PM', $tags, true)) {
        if (in_array('Music/Arts', $tags, true) && in_array('pm-music', $prefs, true)) return true;
        if (in_array('Board/PTO', $tags, true) && in_array('pm-board', $prefs, true)) return true;
        if ((in_array('School Events', $tags, true) || in_array('Health/Wellness', $tags, true) || in_array('Meetings', $tags, true)) && in_array('pm-board', $prefs, true)) return true;
        return false;
    }

    // MU athletics
    if (in_array('MU', $tags, true) && (in_array('Athletics', $tags, true) || in_array('Athletic Competitions', $tags, true))) {
        return $matchSportPref($tagsLower, $prefs, 'mu');
    }

    // Clubs/Orgs (BEFORE generic MU because GetInvolved events carry both 'MU' and 'Clubs/Orgs')
    if (in_array('Clubs/Orgs', $tags, true)) {
        if (in_array('clubs-all', $prefs, true)) return true;
        if (in_array('clubs-social', $prefs, true)   && in_array('Social', $tags, true))   return true;
        if (in_array('clubs-arts', $prefs, true)     && in_array('Arts', $tags, true))     return true;
        if (in_array('clubs-sports', $prefs, true)   && in_array('Club Sports', $tags, true)) return true;
        if (in_array('clubs-greek', $prefs, true)    && in_array('Greek Life', $tags, true)) return true;
        if (in_array('clubs-service', $prefs, true)  && (in_array('Service', $tags, true) || in_array('Cultural', $tags, true))) return true;

        // Club-sports per-sport prefs (cs-*). Require Club Sports umbrella tag
        // to avoid matching varsity events that share the sport tag.
        if (in_array('Club Sports', $tags, true)) {
            if (in_array('cs-baseball', $prefs, true) && in_array('Baseball', $tags, true)) return true;
            if (in_array('cs-bowling', $prefs, true)  && preg_match('/bowling/i', $title)) return true;
            if (in_array('cs-equestrian', $prefs, true) && preg_match('/equestrian/i', $title)) return true;
            if (in_array('cs-fencing', $prefs, true)  && in_array('Fencing', $tags, true)) return true;
            if (in_array('cs-icehockey', $prefs, true) && preg_match('/ice hockey/i', $title)) return true;
            if (in_array('cs-mma', $prefs, true) && preg_match('/\bmma\b/i', $title)) return true;
            if (in_array('cs-basketball-mens', $prefs, true) && in_array('Basketball', $tags, true) && in_array("Men's", $tags, true)) return true;
            if (in_array('cs-basketball-womens', $prefs, true) && in_array('Basketball', $tags, true) && in_array("Women's", $tags, true)) return true;
            if (in_array('cs-lacrosse', $prefs, true) && in_array('Lacrosse', $tags, true)) return true;
            if (in_array('cs-rugby-mens', $prefs, true) && in_array('Rugby', $tags, true) && in_array("Men's", $tags, true)) return true;
            if (in_array('cs-rugby-womens', $prefs, true) && in_array('Rugby', $tags, true) && in_array("Women's", $tags, true)) return true;
            if (in_array('cs-soccer-mens', $prefs, true) && in_array('Soccer', $tags, true) && in_array("Men's", $tags, true)) return true;
            if (in_array('cs-soccer-womens', $prefs, true) && in_array('Soccer', $tags, true) && in_array("Women's", $tags, true)) return true;
            if (in_array('cs-volleyball-mens', $prefs, true) && in_array('Volleyball', $tags, true) && in_array("Men's", $tags, true)) return true;
            if (in_array('cs-volleyball-womens', $prefs, true) && in_array('Volleyball', $tags, true) && in_array("Women's", $tags, true)) return true;
            if (in_array('cs-dance', $prefs, true) && preg_match('/dance team/i', $title)) return true;
            if (in_array('cs-running', $prefs, true) && preg_match('/\brunning\b/i', $title)) return true;
            if (in_array('cs-softball', $prefs, true) && in_array('Softball', $tags, true)) return true;
            if (in_array('cs-tennis', $prefs, true)   && in_array('Tennis', $tags, true)) return true;
            if (in_array('cs-frisbee', $prefs, true)  && preg_match('/ultimate frisbee/i', $title)) return true;
        }

        // Individual club: prefs (e.g. "club:RUF" matches a tag named "RUF").
        foreach ($prefs as $pref) {
            if (strpos($pref, 'club:') === 0 && in_array(substr($pref, 5), $tags, true)) return true;
        }
        return false;
    }

    // MU non-sport (MU Calendar — Clubs/Orgs already handled above)
    if (in_array('MU', $tags, true)) {
        // mu-alumni — KEEP IN LOCKSTEP with lib/eventMatch.js (three tag spellings).
        if ((in_array('Alumni Event', $tags, true) || in_array('Alumni Engagement', $tags, true) ||
             in_array('Summer Fun Series', $tags, true)) && in_array('mu-alumni', $prefs, true)) return true;
        if (in_array('Arts Concert / Performance', $tags, true) && in_array('mu-arts', $prefs, true)) return true;
        if (in_array('Public Event', $tags, true) && in_array('mu-public', $prefs, true)) return true;
        return false;
    }

    if (in_array('Borough', $tags, true)       && in_array('borough-all', $prefs, true))          return true;
    if (in_array('Manor', $tags, true)         && in_array('manor-all', $prefs, true))             return true;
    if (in_array('Raney Cellars', $tags, true) && in_array('raney-cellars-all', $prefs, true))     return true;
    if (in_array("Jack's Tavern", $tags, true) && in_array('jacks-tavern-all', $prefs, true))     return true;
    if (in_array('Jesus Dogs', $tags, true)    && in_array('jesus-dogs-all', $prefs, true))       return true;
    if (in_array('The Backyard', $tags, true)  && in_array('backyard-all', $prefs, true))         return true;
    if (in_array('HUB', $tags, true)           && in_array('hub-all', $prefs, true))              return true;
    if (in_array('VFW', $tags, true)           && in_array('other-vfw', $prefs, true))             return true;
    if (in_array('Live Music', $tags, true)    && in_array('other-phantom', $prefs, true))         return true;
    if ((in_array('Community', $tags, true) || (in_array('Other', $tags, true) && !in_array('Live Music', $tags, true))) && in_array('other-community', $prefs, true)) return true;

    return false;
}
