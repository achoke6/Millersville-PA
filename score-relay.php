<?php
/**
 * score-relay.php — fetches two Penn Manor wrestling schedule pages for the build.
 *
 * Why (2026-12-07): pa-wrestling.com sits behind Cloudflare, which answers
 * HTTP 403 to GitHub's build servers. The same pages load normally from
 * DreamHost (relay-probe.php, 2026-12-07: both HTTP 200). So scrape.js asks
 * THIS file for the page and DreamHost fetches it. MaxPreps was tried the same
 * way and refuses DreamHost too, so it is not relayed.
 *
 * 2026-12-15: three more fixed keys, manor-ical-1..3 - the pages of Manor Township's
 * calendar export. manortownship.net's host refuses GitHub's build servers on and off
 * (403 / 503 / timeouts), so scrape.js asks here when its direct fetch fails. Each key
 * has its own content check (RELAY_MUST_CONTAIN_BY_KEY).
 *
 * Request:  score-relay.php?k=paw-boys   |   score-relay.php?k=paw-girls
 *           score-relay.php?k=manor-ical-1  (-2, -3)
 *   The key picks one of the FIXED addresses below. No URL, host or path is
 *   ever taken from the request, so this is not an open proxy (same rule as
 *   livestats.php and wxcam.php).
 *
 * Response:
 *   200  the page's HTML, unchanged.   X-Relay-Source: upstream | cache | stale
 *   400  unknown key (JSON)
 *   502  upstream failed and no usable copy is cached (JSON with the reason;
 *        X-Relay-Upstream carries the upstream HTTP code)
 *   Real status codes on purpose: the only caller is scrape.js, which records a
 *   non-200 as a source miss on the status page.
 *
 * Caching: 20 minutes per key in sys_get_temp_dir() (Hard Rule 9 untouched —
 * nothing is written near the site folder). The build runs hourly, so the
 * upstream sees at most three requests an hour per page however often this
 * file is opened. If the upstream fails, a copy up to 24 hours old is served
 * and marked stale.
 */

const RELAY_TARGETS = [
    'paw-boys'  => 'https://www.pa-wrestling.com/hs/teams/pennmanor/schedule.htm',
    'paw-girls' => 'https://www.pa-wrestling.com/hs-girls/teams/pennmanor/schedule.htm',
    'manor-ical-1' => 'https://manortownship.net/calendar/list/?ical=1&tribe_event_display=list&tribe_paged=1',
    'manor-ical-2' => 'https://manortownship.net/calendar/list/?ical=1&tribe_event_display=list&tribe_paged=2',
    'manor-ical-3' => 'https://manortownship.net/calendar/list/?ical=1&tribe_event_display=list&tribe_paged=3',
];
// Seconds allowed per fetch; keys not listed use FETCH_TIMEOUT_SECONDS. The township's
// calendar export takes about 20 s a page (measured 2026-12-15), so 15 s was too short.
const RELAY_TIMEOUT_BY_KEY = [
    'manor-ical-1' => 45,
    'manor-ical-2' => 45,
    'manor-ical-3' => 45,
];
// What a real copy of each page contains; keys not listed use RELAY_MUST_CONTAIN.
const RELAY_MUST_CONTAIN_BY_KEY = [
    'manor-ical-1' => 'BEGIN:VCALENDAR',
    'manor-ical-2' => 'BEGIN:VCALENDAR',
    'manor-ical-3' => 'BEGIN:VCALENDAR',
];
const RELAY_MUST_CONTAIN    = 'listingTable';   // the schedule table; a challenge page lacks it
const CACHE_TTL_SECONDS     = 1200;
const STALE_MAX_SECONDS     = 86400;
const FETCH_TIMEOUT_SECONDS = 15;
const RELAY_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

header('X-Robots-Tag: noindex');
header('Cache-Control: no-store');

function fail($status, $reason, $upstream = 0) {
    http_response_code($status);
    header('Content-Type: application/json; charset=utf-8');
    if ($upstream) header('X-Relay-Upstream: ' . $upstream);
    echo json_encode(['ok' => false, 'reason' => $reason, 'upstream' => $upstream], JSON_UNESCAPED_SLASHES);
    exit;
}
function serve($html, $source, $ageSeconds) {
    header('Content-Type: text/html; charset=utf-8');
    header('X-Relay-Source: ' . $source);
    header('X-Relay-Age: ' . max(0, (int) $ageSeconds));
    echo $html;
    exit;
}

$key = isset($_GET['k']) ? strtolower(trim((string) $_GET['k'])) : '';
if (!isset(RELAY_TARGETS[$key])) fail(400, 'unknown key');
$must = RELAY_MUST_CONTAIN_BY_KEY[$key] ?? RELAY_MUST_CONTAIN;
$fetchTimeout = RELAY_TIMEOUT_BY_KEY[$key] ?? FETCH_TIMEOUT_SECONDS;
@set_time_limit($fetchTimeout + 15);

$cachePath = sys_get_temp_dir() . '/millersville_score_relay_' . $key . '.html';
$cacheAge  = file_exists($cachePath) ? time() - filemtime($cachePath) : null;

// Fresh copy -> serve it without touching the upstream.
if ($cacheAge !== null && $cacheAge < CACHE_TTL_SECONDS) {
    $cached = @file_get_contents($cachePath);
    if ($cached !== false && strpos($cached, $must) !== false) serve($cached, 'cache', $cacheAge);
}

// Fetch the page.
$body = false; $code = 0; $err = '';
if (function_exists('curl_init')) {
    $ch = curl_init(RELAY_TARGETS[$key]);
    curl_setopt_array($ch, [
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_FOLLOWLOCATION => true,
        CURLOPT_MAXREDIRS      => 3,
        CURLOPT_CONNECTTIMEOUT => 8,
        CURLOPT_TIMEOUT        => $fetchTimeout,
        CURLOPT_ENCODING       => '',
        CURLOPT_USERAGENT      => RELAY_UA,
        CURLOPT_HTTPHEADER     => ['Accept: text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'Accept-Language: en-US,en;q=0.9'],
    ]);
    $body = curl_exec($ch);
    $code = (int) curl_getinfo($ch, CURLINFO_HTTP_CODE);
    if ($body === false) $err = curl_error($ch);
    curl_close($ch);
} else {
    $err = 'curl is not available';
}

$good = $body !== false && $code === 200 && strpos($body, $must) !== false;
if ($good) {
    // Write through a temp file so a half-written page is never served.
    $tmp = $cachePath . '.' . getmypid() . '.tmp';
    if (@file_put_contents($tmp, $body) !== false) { @rename($tmp, $cachePath); }
    serve($body, 'upstream', 0);
}

// Upstream failed -> last good copy, if it is recent enough.
if ($cacheAge !== null && $cacheAge < STALE_MAX_SECONDS) {
    $cached = @file_get_contents($cachePath);
    if ($cached !== false && strpos($cached, $must) !== false) {
        header('X-Relay-Upstream: ' . $code);
        serve($cached, 'stale', $cacheAge);
    }
}

$reason = $err !== '' ? $err : ($code !== 200 ? 'upstream HTTP ' . $code : 'expected content not in the page (challenge page?)');
fail(502, $reason, $code);
