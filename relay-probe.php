<?php
// relay-probe.php  -  millersville.app  (2026-12-07)  -  TEMPORARY, delete after one look.
//
// Question it answers: can DreamHost reach the three score pages that refuse
// GitHub's build servers (HTTP 403)? It fetches three FIXED addresses and prints
// what came back. It takes no input, writes nothing, and changes nothing.
//
// Put it in the repo root, commit, push. After the next deploy open
//   https://millersville.app/relay-probe.php
// then delete the file and push again.

header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store');
header('X-Robots-Tag: noindex');

$targets = [
    'paw-boys'       => ['https://www.pa-wrestling.com/hs/teams/pennmanor/schedule.htm', 'listingTable'],
    'paw-girls'      => ['https://www.pa-wrestling.com/hs-girls/teams/pennmanor/schedule.htm', 'listingTable'],
    'maxpreps-bball' => ['https://www.maxpreps.com/pa/millersville/penn-manor-comets/basketball/schedule/', 'Penn Manor'],
];
$ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

$out = ['generatedAt' => gmdate('c'), 'php' => PHP_VERSION, 'curl' => function_exists('curl_init'), 'results' => []];

foreach ($targets as $key => $t) {
    list($url, $marker) = $t;
    $r = ['url' => $url, 'http' => 0, 'bytes' => 0, 'server' => '', 'hasExpectedContent' => false, 'opens' => '', 'error' => ''];
    if (function_exists('curl_init')) {
        $server = '';
        $ch = curl_init($url);
        curl_setopt_array($ch, [
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_FOLLOWLOCATION => true,
            CURLOPT_MAXREDIRS      => 3,
            CURLOPT_CONNECTTIMEOUT => 8,
            CURLOPT_TIMEOUT        => 15,
            CURLOPT_ENCODING       => '',
            CURLOPT_USERAGENT      => $ua,
            CURLOPT_HTTPHEADER     => ['Accept: text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'Accept-Language: en-US,en;q=0.9'],
            CURLOPT_HEADERFUNCTION => function ($c, $line) use (&$server) {
                if (stripos($line, 'server:') === 0) $server = trim(substr($line, 7));
                return strlen($line);
            },
        ]);
        $body = curl_exec($ch);
        $r['http'] = (int) curl_getinfo($ch, CURLINFO_HTTP_CODE);
        if ($body === false) { $r['error'] = curl_error($ch); $body = ''; }
        $r['server'] = $server;
        curl_close($ch);
    } else {
        $ctx = stream_context_create(['http' => ['timeout' => 15, 'ignore_errors' => true, 'header' => "User-Agent: $ua\r\nAccept: text/html\r\n"]]);
        $body = @file_get_contents($url, false, $ctx);
        if ($body === false) { $r['error'] = 'fetch failed'; $body = ''; }
        if (isset($http_response_header[0]) && preg_match('/\s(\d{3})\s/', $http_response_header[0], $m)) $r['http'] = (int) $m[1];
    }
    $r['bytes'] = strlen($body);
    $r['hasExpectedContent'] = $body !== '' && strpos($body, $marker) !== false;
    $text = preg_replace('/\s+/', ' ', strip_tags(preg_replace('~<(script|style)\b.*?</\1>~is', ' ', $body)));
    $r['opens'] = mb_substr(trim($text), 0, 140);
    $out['results'][$key] = $r;
}

echo json_encode($out, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
