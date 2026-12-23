// Escape a value before it goes into innerHTML. Required for any field that
// can be user-submitted: community event
// submissions (Google Sheet → events with tag 'Community'), business form
// submissions, and reviews. Also defensive for RSS-scraped fields where a
// compromised upstream feed could inject markup. Coerces to string and
// replaces the five HTML-significant characters; anything else (numbers,
// booleans, null) becomes its safe string form.
const escHtml = s => String(s ?? '').replace(/[&<>"']/g, c =>
    ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

// Some feeds pre-encode characters as HTML entities (e.g. an en-dash arrives as
// "&#8211;"). Decode those back to real characters BEFORE escHtml, so titles
// render correctly instead of showing the literal entity text. Handles numeric
// (&#8211; / &#x2013;) and the common named entities feeds emit.
const NAMED_ENTITIES = {
    amp:'&', lt:'<', gt:'>', quot:'"', apos:"'", nbsp:'\u00A0',
    ndash:'\u2013', mdash:'\u2014', lsquo:'\u2018', rsquo:'\u2019',
    ldquo:'\u201C', rdquo:'\u201D', hellip:'\u2026', amp38:'&'
};
const decodeEntities = s => String(s ?? '')
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&([a-zA-Z]+);/g, (m, name) => (name in NAMED_ENTITIES ? NAMED_ENTITIES[name] : m));

let allEvents=[], currentNews=[], allRestaurants=[];

// Date the home timeline is currently showing. Defaults to today (midnight),
// can be moved ±1 day via shiftHomeDay() and reset via resetHomeDay(). Not
// persisted — every fresh load lands on today, matching the "Today's news"
// expectation for a home page. The Specials & Deals card stays anchored to
// today regardless of this value.
let homeViewDate = null;
let evOn = new Set();   // 2026-11-12: active Events-page chips — see EVENTS PAGE — ONE-ROW FILTER (replaces evActiveSources/evAllMode/evTags/evKidMode/evFreeFoodMode/evFreeStuffMode/evFavOnlyMode)
let evPagePref = null;   // 2026-11-25: Events PAGE mode (/events?f=<pref id>) — see EVENTS: PAGES; null = the normal list

// ==================== MY FEED SYSTEM ====================
const FEED_KEY = 'mapp_feed_prefs';
const AFFILIATION_KEY = 'mapp_mu_affiliation'; // 'student' | 'townie' | null (unset)
const SHOW21_KEY = 'mapp_show_21plus'; // '1' = opted in to see 🍺-flagged drink specials (default off, site-wide)
const SHOWN_SOURCES_KEY = 'mapp_shown_sources'; // JSON array of Show opt-ins from the Uncommon picker — source keys (1:1 chips) AND per-item pref ids (PM sports / PM events chips; see UNCOMMON_SUB_SOURCES); survives Clear Favs
let feedPrefs = null; // null = not configured
let muAffiliation = null; // null = not yet asked; 'student' or 'townie' once set. Unset RENDERS as Marauder site-wide (default-marauder policy, 2026-08-24) — the identity banner still asks; nothing is stored until the user picks.
let show21Plus = false;   // 21+ drink-specials opt-in — display setting, loaded in loadFeedPrefs
let shownSources = new Set(); // "Show events" source opt-ins — display setting, loaded in loadFeedPrefs

function setFeedDotVisible(visible) {
    const d1 = document.getElementById('feed-dot');
    const d2 = document.getElementById('feed-dot-desktop');
    if (d1) d1.style.display = visible ? 'block' : 'none';
    if (d2) d2.style.display = visible ? 'block' : 'none';
}

function loadFeedPrefs() {
    try { feedPrefs = JSON.parse(localStorage.getItem(FEED_KEY)); } catch(e) { feedPrefs = null; }
    setFeedDotVisible(!!feedPrefs);
    try { muAffiliation = localStorage.getItem(AFFILIATION_KEY); } catch(e) { muAffiliation = null; }
    try { show21Plus = localStorage.getItem(SHOW21_KEY) === '1'; } catch(e) { show21Plus = false; }
    try { shownSources = new Set(JSON.parse(localStorage.getItem(SHOWN_SOURCES_KEY)) || []); } catch(e) { shownSources = new Set(); }
    if (typeof evLoadOn === 'function') evLoadOn();   // 2026-11-12: active Events-page chips (mapp_interests)
    if (muAffiliation !== 'student' && muAffiliation !== 'townie') muAffiliation = null;
    // Shareable affiliation link: ?aud=townie (aliases: local/locals) or ?aud=mu
    // (aliases: student/marauder). ONLY sets affiliation when none is set yet, so a
    // launch link drops new locals into the local view but never overrides — or
    // silently wipes the favorites of — a returning user who already chose. Strips
    // the param either way so it can't re-fire on later loads.
    try {
        const _u = new URL(window.location.href);
        const _aud = (_u.searchParams.get('aud') || '').toLowerCase();
        if (_aud) {
            const mapped = (_aud === 'townie' || _aud === 'local' || _aud === 'locals') ? 'townie'
                : (_aud === 'mu' || _aud === 'student' || _aud === 'marauder' || _aud === 'marauders') ? 'student'
                : null;
            if (mapped && !muAffiliation) { muAffiliation = mapped; localStorage.setItem(AFFILIATION_KEY, mapped); }
            _u.searchParams.delete('aud');
            history.replaceState(null, '', _u.pathname + _u.search + _u.hash);
        }
    } catch(e) {}
}
// Persist the "Show events" source opt-ins. Own key — deliberately NOT wiped
// by Clear Favs (mirrors SHOW21_KEY): visibility opt-ins are identity-adjacent
// display settings, not favorites.
function saveShownSources() {
    try { localStorage.setItem(SHOWN_SOURCES_KEY, JSON.stringify([...shownSources])); } catch(e) {}
}
function saveFeedPrefs(prefs) {
    feedPrefs = prefs;
    localStorage.setItem(FEED_KEY, JSON.stringify(prefs));
    setFeedDotVisible(!!prefs);
    // If the user has push notifications enabled, the server has a stale
    // copy of their feedPrefs. Re-POST so tomorrow's morning push uses
    // the new prefs. Fire-and-forget — we don't surface failures to the
    // user since prefs already saved locally and the resend will retry
    // on next save anyway.
    if (typeof window.resendNotificationPrefs === 'function') {
        window.resendNotificationPrefs().catch(() => {});
    }
}

// ============================================================================
// PUSH NOTIFICATIONS
// ============================================================================
// Daily 7am ET digest of events matching the user's feedPrefs.
//
// Architecture: subscribe.php and unsubscribe.php on DreamHost persist the
// browser's PushSubscription object + the user's current feedPrefs.
// scripts/send-notifications.js runs on GitHub Actions cron, FTP-pulls the
// subscriptions list, sends pushes via web-push library. SW handlers in
// sw.js receive the push and show the OS notification.
//
// Public VAPID key — the private one only ever exists in GitHub secrets.
// This key authenticates that pushes are coming from us. Generated once
// per project; if rotated, all existing subscriptions become dead and
// users would need to resubscribe.
const VAPID_PUBLIC_KEY = 'BMS4BleklCKi4xhaBiH33Hszdp9YzBqewQWxgsl9LF5T8tLXT7Bojm8kMfk-jgTu66UYMhWqHuB7xgsxAxjWGJU';
const NOTIF_KEY = 'mvapp_notif_endpoint';  // localStorage marker for the active subscription

// Convert URL-safe base64 (the VAPID format) to the Uint8Array that
// PushManager.subscribe wants. Standard incantation lifted from MDN.
function urlBase64ToUint8Array(base64) {
    const padding = '='.repeat((4 - base64.length % 4) % 4);
    const b64 = (base64 + padding).replace(/-/g, '+').replace(/_/g, '/');
    const raw = atob(b64);
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
}

// Capability detection. Notifications need: SW support, PushManager, and
// Notification API. iOS Safari has all three but ONLY when running as an
// installed PWA (display-mode: standalone) — in a regular Safari tab the
// PushManager.subscribe() call silently fails. We detect that case
// separately so we can surface the install nudge instead of an error.
function notificationsSupported() {
    return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
}
function isIOS() {
    // Includes iPadOS which (since 13) reports as Mac in UA but has
    // touch capability. Worth-detecting because iOS-PWA flow is unique.
    const ua = navigator.userAgent;
    return /iPad|iPhone|iPod/.test(ua)
        || (ua.includes('Macintosh') && 'ontouchend' in document);
}
function isStandalonePWA() {
    return window.matchMedia('(display-mode: standalone)').matches
        || window.navigator.standalone === true;  // older iOS Safari quirk
}

// Show the iOS-install instructional modal. Triggered when an iOS user
// tries to enable notifications from a non-PWA Safari tab — Apple doesn't
// expose beforeinstallprompt, so the only way for them to get pushes is
// to manually Add to Home Screen via the share sheet.
window.showIOSInstallNudge = function() {
    const overlay = document.createElement('div');
    overlay.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;background:rgba(0,0,0,0.6);z-index:10001;display:flex;align-items:center;justify-content:center;padding:16px;';
    overlay.onclick = (ev) => { if (ev.target === overlay) overlay.remove(); };
    const modal = document.createElement('div');
    modal.style.cssText = 'background:var(--surface);border-radius:var(--radius);max-width:420px;width:100%;padding:24px;position:relative;';
    modal.innerHTML = `
        <button onclick="this.closest('div[style*=fixed]').remove()" style="position:absolute;top:12px;right:12px;background:none;border:none;font-size:1.2rem;cursor:pointer;color:var(--text-muted);">✕</button>
        <h3 style="margin:0 0 10px;">📱 Install Millersville.APP first</h3>
        <p style="font-size:0.9rem;line-height:1.5;margin:0 0 14px;color:var(--text-muted);">
            iPhone and iPad need the app installed to your home screen before they can receive notifications.
            It's quick:
        </p>
        <ol style="padding-left:20px;margin:0 0 16px;font-size:0.92rem;line-height:1.7;">
            <li>Tap the <strong>Share</strong> button <span style="display:inline-block;border:1px solid var(--border);border-radius:4px;padding:0 5px;font-size:0.85rem;">⬆︎</span> at the bottom of Safari.</li>
            <li>Scroll down and tap <strong>Add to Home Screen</strong>.</li>
            <li>Tap <strong>Add</strong> in the top-right.</li>
            <li>Open the app from your home screen and come back here to enable notifications.</li>
        </ol>
        <p style="font-size:0.78rem;color:var(--text-muted);margin:0;font-style:italic;">
            (This only works in Safari. If you're in Chrome or another browser, switch to Safari first.)
        </p>
    `;
    overlay.appendChild(modal);
    document.body.appendChild(overlay);
};

// ==================== INSTALL PROMPT (Add to Home Screen) ====================
// A custom A2HS nudge that beats the browser default. On Android/Chrome we
// capture beforeinstallprompt (which suppresses the tiny native mini-infobar)
// and fire our own button on the user's terms; on iOS Safari — which has no
// install API at all — we reuse showIOSInstallNudge()'s share-sheet steps.
// Engagement-gated (2nd+ visit), dismissible with a multi-week snooze, and
// never shown to someone already running the installed app.
const INSTALL_SNOOZE_KEY = 'mapp_install_snooze_until'; // epoch ms
const VISIT_KEY = 'mapp_visit_count';
let deferredInstallPrompt = null; // the captured beforeinstallprompt event (Android/Chrome)

// Chrome/Edge/Android fire this before showing their own banner.
// preventDefault() suppresses the native mini-infobar so we can prompt our way.
window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredInstallPrompt = e;
    try { maybeShowInstallBanner(); } catch (_) {}
});
// If they install (our button OR the browser menu), tear down our UI.
window.addEventListener('appinstalled', () => {
    deferredInstallPrompt = null;
    const b = document.getElementById('mapp-install-banner');
    if (b) b.remove();
});

function installSnoozed() {
    const until = parseInt(localStorage.getItem(INSTALL_SNOOZE_KEY) || '0', 10);
    return !isNaN(until) && Date.now() < until;
}
function snoozeInstall(days) {
    try { localStorage.setItem(INSTALL_SNOOZE_KEY, String(Date.now() + days * 864e5)); } catch (_) {}
}
// Count app loads; used to hold the prompt back until someone returns.
function bumpVisitCount() {
    let n = parseInt(localStorage.getItem(VISIT_KEY) || '0', 10);
    n = isNaN(n) ? 1 : n + 1;
    try { localStorage.setItem(VISIT_KEY, String(n)); } catch (_) {}
    return n;
}

// Decide whether to surface the custom install banner on this load.
function maybeShowInstallBanner() {
    if (isStandalonePWA()) return;                               // already installed
    if (installSnoozed()) return;                                // recently dismissed
    if (document.getElementById('mapp-install-banner')) return;  // already showing
    // Don't compete with the first-run identity gate — an undecided returning
    // visitor (visit ≥2, affiliation still unset) picks first, installs later.
    // The gate is created inside initApp() (after loadFeedPrefs), so the
    // DOMContentLoaded install check runs AFTER initApp() for this guard to see it.
    if (document.getElementById('mapp-welcome-gate')) return;

    const visits = parseInt(localStorage.getItem(VISIT_KEY) || '0', 10);
    if (isNaN(visits) || visits < 2) return;                     // wait for a return visit

    const ios = isIOS();
    // Android/Chrome need the captured event; iOS Safari can always show steps.
    // Any other browser without the event (e.g. desktop Firefox) → skip silently.
    if (!ios && !deferredInstallPrompt) return;

    showInstallBanner(ios);
}

function showInstallBanner(ios) {
    const bar = document.createElement('div');
    bar.id = 'mapp-install-banner';
    bar.style.cssText = 'position:fixed;left:50%;bottom:16px;transform:translateX(-50%);z-index:10000;background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);box-shadow:0 6px 28px rgba(0,0,0,0.22);padding:14px 16px;display:flex;align-items:center;gap:12px;max-width:calc(100% - 24px);width:380px;';
    bar.innerHTML = `
        <img src="/Mapp.png" alt="" width="40" height="40" style="border-radius:9px;flex:0 0 auto;">
        <div style="flex:1;min-width:0;">
            <div style="font-weight:700;font-size:0.92rem;color:var(--navy);">Install Millersville.APP</div>
            <div style="font-size:0.8rem;color:var(--text-muted);line-height:1.35;">Add it to your home screen for one-tap access and game-day alerts.</div>
        </div>
        <div style="display:flex;flex-direction:column;gap:6px;flex:0 0 auto;">
            <button id="mapp-install-go" style="background:var(--gold);color:var(--navy);border:none;border-radius:999px;padding:7px 14px;font-weight:700;font-size:0.82rem;cursor:pointer;white-space:nowrap;">Install</button>
            <button id="mapp-install-dismiss" style="background:none;border:none;color:var(--text-muted);font-size:0.74rem;cursor:pointer;">Not now</button>
        </div>
    `;
    document.body.appendChild(bar);

    document.getElementById('mapp-install-dismiss').onclick = () => {
        snoozeInstall(21); // ~3 weeks before we ask again
        bar.remove();
    };
    document.getElementById('mapp-install-go').onclick = async () => {
        bar.remove();
        if (ios) { showIOSInstallNudge(); return; }   // share-sheet instructions
        if (!deferredInstallPrompt) return;
        deferredInstallPrompt.prompt();
        try {
            const choice = await deferredInstallPrompt.userChoice;
            if (choice && choice.outcome === 'dismissed') snoozeInstall(21);
        } catch (_) {}
        deferredInstallPrompt = null;
    };
}

/**
 * Subscribe the current browser to push notifications.
 * Walks: SW ready → permission prompt → PushManager.subscribe →
 * POST /subscribe.php with the subscription + current feedPrefs.
 * Returns { ok: bool, reason?: string } so the UI can surface failures.
 */
window.enableNotifications = async function() {
    if (!notificationsSupported()) {
        return { ok: false, reason: 'unsupported' };
    }
    // iOS-Safari-not-installed: skip the permission prompt (it would
    // succeed but PushManager.subscribe would silently fail) and surface
    // the install nudge instead.
    if (isIOS() && !isStandalonePWA()) {
        showIOSInstallNudge();
        return { ok: false, reason: 'ios-needs-install' };
    }

    // Permission flow. requestPermission resolves to 'granted' / 'denied' /
    // 'default' (closed without choosing). Browsers may auto-deny if the
    // user has previously dismissed the prompt several times.
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') {
        return { ok: false, reason: 'permission-' + perm };
    }

    // SW must be registered. We register it on app load (see initApp), but
    // if for some reason it isn't ready, .ready waits indefinitely — bound
    // it with a timeout so the UI doesn't hang forever.
    const reg = await Promise.race([
        navigator.serviceWorker.ready,
        new Promise((_, rej) => setTimeout(() => rej(new Error('sw-timeout')), 8000))
    ]);

    // Subscribe. userVisibleOnly is required by every browser — silent
    // pushes aren't allowed for web. applicationServerKey is the VAPID
    // public key in raw bytes form.
    let sub;
    try {
        sub = await reg.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: urlBase64ToUint8Array(VAPID_PUBLIC_KEY)
        });
    } catch (err) {
        console.error('PushManager.subscribe failed:', err);
        return { ok: false, reason: 'subscribe-failed' };
    }

    // POST to subscribe.php with the subscription object and current prefs.
    // Server file is the source of truth — localStorage just remembers the
    // endpoint URL so we can unsubscribe later from this same browser.
    const subJSON = sub.toJSON();
    try {
        const res = await fetch('/subscribe.php', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                subscription: subJSON,
                feedPrefs: feedPrefs || []
            })
        });
        if (!res.ok) throw new Error('HTTP ' + res.status);
    } catch (err) {
        // If server registration fails, undo the browser subscribe so we
        // don't end up with a "subscribed locally but server doesn't know"
        // ghost state.
        await sub.unsubscribe().catch(() => {});
        console.error('subscribe.php POST failed:', err);
        return { ok: false, reason: 'server-failed' };
    }

    localStorage.setItem(NOTIF_KEY, subJSON.endpoint);
    // Show the user a confirmation notification immediately. This is
    // a nice UX touch (proves it's working) and saves us from needing
    // a separate test endpoint.
    try {
        await reg.showNotification('🔔 Notifications enabled', {
            body: "You'll get a daily 7am summary of events from your favorites.",
            icon: '/Mapp.png',
            badge: '/Mapp.png',
            tag: 'mvapp-welcome'
        });
    } catch (_) { /* non-fatal */ }

    return { ok: true };
};

/**
 * Unsubscribe this browser from push notifications. Walks the inverse:
 * PushManager unsubscribe + POST /unsubscribe.php to remove the server entry.
 * Returns { ok } — failures are non-fatal (worst case: stale entry on the
 * server that the cron will reap on next 410 Gone).
 */
window.disableNotifications = async function() {
    const endpoint = localStorage.getItem(NOTIF_KEY);
    localStorage.removeItem(NOTIF_KEY);
    if (!notificationsSupported()) return { ok: true };  // nothing to do
    try {
        const reg = await navigator.serviceWorker.ready;
        const sub = await reg.pushManager.getSubscription();
        if (sub) {
            await sub.unsubscribe();
            // Notify the server. Best-effort — if this fails, the cron's
            // 410-Gone handler will clean up automatically next morning.
            await fetch('/unsubscribe.php', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ endpoint: sub.endpoint })
            }).catch(() => {});
        }
    } catch (err) {
        console.error('disableNotifications:', err);
    }
    return { ok: true };
};

/**
 * Resend the user's current feedPrefs to subscribe.php so the cron uses
 * fresh prefs for tomorrow's push. Called from saveFeedPrefs whenever the
 * user changes their selections. No-op if the user isn't subscribed.
 */
window.resendNotificationPrefs = async function() {
    const endpoint = localStorage.getItem(NOTIF_KEY);
    if (!endpoint) return;
    if (!notificationsSupported()) return;
    try {
        const reg = await navigator.serviceWorker.ready;
        const sub = await reg.pushManager.getSubscription();
        if (!sub) {
            // Browser dropped the subscription out from under us. Drop our
            // local marker too so we don't keep retrying.
            localStorage.removeItem(NOTIF_KEY);
            return;
        }
        await fetch('/subscribe.php', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                subscription: sub.toJSON(),
                feedPrefs: feedPrefs || []
            })
        });
    } catch (err) {
        console.error('resendNotificationPrefs:', err);
    }
};

/**
 * Snapshot of current notification state, used to render the toggle UI
 * with the right initial state. Returns:
 *   'unsupported' — browser doesn't support push (older Safari, etc)
 *   'ios-blocked' — iOS Safari not installed as PWA
 *   'denied'      — user previously denied permission
 *   'enabled'     — actively subscribed
 *   'disabled'    — supported but not subscribed
 */
window.notificationStatus = function() {
    if (!notificationsSupported()) return 'unsupported';
    if (isIOS() && !isStandalonePWA()) return 'ios-blocked';
    if (Notification.permission === 'denied') return 'denied';
    if (localStorage.getItem(NOTIF_KEY)) return 'enabled';
    return 'disabled';
};

// ============================================================================
// END PUSH NOTIFICATIONS
// ============================================================================
// Advertise page is hidden from MU students — explicit 'student' only; unset
// and townie viewers both keep it (the page doubles as the pitch for visitors
// who haven't picked an identity yet). One gate covers the nav button and, if
// the viewer flips to student while ON the page (Feed settings), bounces them
// home. Wired into all three switch paths (new-surface rule: applyAffiliation /
// setMuAffiliation / toggle21Plus — no-op on the 21+ path), resetEverything
// (identity back to unset → button reappears), and initApp boot. The
// companion choke-point guard at the top of switchView() catches nav clicks,
// /advertise deep links, and popstate in one place.
function applyAdvertiseGate() {
    const btn = document.getElementById('nav-advertise');
    // Default-marauder (2026-08-24): hidden for unset too — the page is now
    // townie-only (it had doubled as the pitch for undecided visitors; page
    // currently unused per Adam). resetEverything → unset keeps it hidden.
    if (btn) btn.style.display = viewerIsMarauder() ? 'none' : '';
    if (viewerIsMarauder()) {
        const v = document.getElementById('view-advertise');
        if (v && v.classList.contains('active') && typeof window.switchView === 'function') window.switchView('home');
    }
}
window.setMuAffiliation = function(value) {
    if (value !== 'student' && value !== 'townie') return;
    muAffiliation = value;
    localStorage.setItem(AFFILIATION_KEY, value);
    // Re-render everything so the filter takes immediate effect
    if (typeof renderHomeFeed === 'function') renderHomeFeed();
    if (typeof loadHomeSpecials === 'function') loadHomeSpecials(); // home specials rail — separate render, reads muAffiliation
    if (typeof renderEvents === 'function') renderEvents();
    if (typeof renderFoodPage === 'function') renderFoodPage(); // Food page reads muAffiliation (groups + event gate) at build time
    applyAdvertiseGate(); // Advertise nav/page is Marauder-hidden — new-surface rule
};
// Whether an event is hidden from the current viewer's feed, based on the
// event's audience and the viewer's affiliation. Symmetric:
//   • Townies don't see MU-student-only events or intramural signups.
//   • Marauders don't see townie/community-only events (audience 'townie-only').
// Unset affiliation = Marauder default: see everything (users opt into townie
// behavior, or stay default, via the Feed-settings mode band — the gear).
// ===== DEFAULT-MARAUDER POLICY (2026-08-24) =====
// Unset affiliation renders as Marauder EVERYWHERE — townie content requires
// an explicit Local pick (semester-start call: most visitors are MU students).
// Soft default: identity is asked only in the Feed-settings mode band (the
// welcome banner retired 2026-08-26); nothing is written to storage until
// the user chooses, and resetEverything() returns to unset-rendering-
// as-Marauder. ONE predicate, all call sites (placeTodayContent no-drift
// pattern). The former exceptions — advertise page, directory/MBA audience,
// gold perk toggles, Marauder Gold — are all flipped; remaining raw
// muAffiliation === 'student' checks are identity-UX only (modal mode-band
// highlight, pickAffiliation onboarding), never content gates.
function viewerIsMarauder() { return muAffiliation !== 'townie'; }
function isHiddenForViewer(e) {
    if (muAffiliation === 'townie') return !!(e && (e.audience === 'mu-only' || isIntramural(e)));
    // Marauder OR unset (default-marauder): townie-only content hides.
    return !!(e && e.audience === 'townie-only');
}
// Intramural signups (fetched from the DSE Rec portal into events.json; was
// IMLeagues before Fall 2026) are a MARAUDER-only thing — townies can't join
// MU intramural leagues. We identify them by their DSE Rec / legacy IMLeagues
// registration/source link (or an explicit 'Intramural' tag, if the scraper
// ever adds one). Used to (a) hide them from townies everywhere and (b) route
// them into the marauder "Upcoming Signups" box instead of the townie one.
// Signup-only rows (2026-09-21): deadline-anchored registration windows —
// intramurals (DSE Rec) and youth-sports programs — whose `date` IS the
// deadline. They belong to the Upcoming Signups boxes (home + Sports page,
// which filter on registrationDeadline themselves), NOT the event feeds: a
// "Kickball · 12:00 PM" line on the Today strip reads as a game that isn't
// happening. Dated events that merely carry a deadline (season-ticket promo,
// PM community rows with a cutoff) keep their place in the feed. Search still
// finds them (the modal's Register Now is the useful landing).
function isSignupOnly(e) {
    if (!e || !e.registrationDeadline) return false;
    return e.date === e.registrationDeadline || e.youthSports === true || isIntramural(e);
}
function isIntramural(e) {
    if (!e) return false;
    if ((e.tags || []).includes('Intramural')) return true;
    const s = ((e.sourceLink || '') + ' ' + (e.registerLink || '')).toLowerCase();
    return s.includes('imleagues') || s.includes('dserec');
}

// Feed subscription tokens and their display config
// Organized into sections for the settings popup
// ============================================================================
// Sport gender model — single source of truth for which genders field each
// sport at each level (Penn Manor high school vs Millersville college). A sport
// with 2 genders is "split" (separate Boys/Girls or Men's/Women's follows,
// pills, labels); [] means "single" (no gender shown, matches any gender).
// Drives the favorites picker, SOURCE_UNLOCK_IDS, suggestFeedIdForEvent, the
// Sports-page pills, and the title/badge cleanup — change a sport here and
// everything downstream follows. PM tags genders Boys/Girls; MU tags Men's/Women's.
// Mirrored (lockstep) in lib/eventMatch.js SPORT_CFG and events.ics.php $sportCfg.
// ============================================================================
const SPORT_GENDERS = {
    pm: {
        'Baseball': [], 'Softball': [], 'Football': [], 'Field Hockey': [], 'Golf': [],
        'Cross Country': [], 'Swimming': [], 'Track': [], 'Bowling': [],
        'Soccer': ['Boys','Girls'], 'Tennis': ['Boys','Girls'], 'Volleyball': ['Boys','Girls'],
        'Basketball': ['Boys','Girls'], 'Wrestling': ['Boys','Girls'], 'Lacrosse': ['Boys','Girls'],
        'Unified Track & Field': [], 'Unified Bocce': []
    },
    mu: {
        'Baseball': [], 'Football': [], 'Wrestling': [], 'Cross Country': [], 'Field Hockey': [],
        'Lacrosse': [], 'Softball': [], 'Swimming': [], 'Volleyball': [], 'Track': [],
        'Basketball': ["Men's","Women's"], 'Golf': ["Men's","Women's"],
        'Soccer': ["Men's","Women's"], 'Tennis': ["Men's","Women's"]
    }
};
const PM_SPORT_ORDER = ['Baseball','Softball','Lacrosse','Volleyball','Football','Basketball',
    'Soccer','Field Hockey','Tennis','Track','Golf','Swimming','Cross Country','Wrestling','Bowling',
    'Unified Track & Field','Unified Bocce'];
const MU_SPORT_ORDER = ['Baseball','Softball','Lacrosse','Volleyball','Football','Basketball',
    'Soccer','Field Hockey','Tennis','Track','Golf','Swimming','Cross Country','Wrestling'];
const SPORT_ICON = {
    'Baseball':'⚾','Softball':'🥎','Lacrosse':'🥍','Volleyball':'🏐',
    'Football':'🏈','Basketball':'🏀','Soccer':'⚽','Field Hockey':'🏑',
    'Tennis':'🎾','Track':'🏃','Golf':'⛳','Swimming':'🏊',
    'Cross Country':'🏃','Wrestling':'🤼','Bowling':'🎳',
    'Unified Track & Field':'🤝','Unified Bocce':'🤝'
};
// Gender display word -> feed-id suffix (PM=boys/girls, MU=mens/womens).
const GENDER_SUFFIX = { "Boys":'boys', "Girls":'girls', "Men's":'mens', "Women's":'womens' };
function sportSuffix(tag) {
    return ({ 'Field Hockey':'fieldhockey', 'Cross Country':'crosscountry', 'Track':'track',
              'Unified Track & Field':'unified-track', 'Unified Bocce':'unified-bocce' })[tag]
           || tag.toLowerCase().replace(/[^a-z0-9]+/g, '');
}
function sportDisplayName(tag) { return tag === 'Track' ? 'Track & Field' : tag; }
function sportLevelFromTags(tags) { return tags.indexOf('PM') !== -1 ? 'pm' : tags.indexOf('MU') !== -1 ? 'mu' : null; }
function sportGendersFor(level, tag) { return (SPORT_GENDERS[level] && SPORT_GENDERS[level][tag]) || []; }
function isSplitSport(level, tag) { return sportGendersFor(level, tag).length >= 2; }
function allSportFeedIds(level) {
    const order = level === 'pm' ? PM_SPORT_ORDER : MU_SPORT_ORDER;
    const ids = [];
    order.forEach(function(tag) {
        const g = sportGendersFor(level, tag), base = level + '-' + sportSuffix(tag);
        if (g.length >= 2) g.forEach(function(x){ ids.push(base + '-' + GENDER_SUFFIX[x]); });
        else ids.push(base);
    });
    return ids;
}
function buildSportSubs(level) {
    const order = level === 'pm' ? PM_SPORT_ORDER : MU_SPORT_ORDER;
    const subs = [];
    order.forEach(function(tag) {
        const g = sportGendersFor(level, tag), base = level + '-' + sportSuffix(tag), icon = SPORT_ICON[tag] || '🏅';
        if (g.length >= 2) g.forEach(function(x){ subs.push({ id: base + '-' + GENDER_SUFFIX[x], label: x + ' ' + sportDisplayName(tag), icon: icon }); });
        else subs.push({ id: base, label: sportDisplayName(tag), icon: icon });
    });
    return subs;
}

// --- Display helpers (read the same SPORT_GENDERS model) -------------------
// A sport's gender is "redundant" only when one gender plays it at that level —
// then the gender word is stripped from titles/badges. Split sports keep gender
// (it's the only place it shows once badges are hidden). PM Cross Country /
// Swimming / Track / Golf / Bowling are single-pill but BOTH-gender (separate
// boys/girls events at the same meet) so they keep gender too — stripping would
// collapse boys & girls cards into identical rows.
const PM_KEEP_GENDER_SINGLE_PILL = ['Cross Country', 'Swimming', 'Track', 'Golf', 'Bowling'];
function sportGenderIsRedundant(level, sportTag) {
    if (isSplitSport(level, sportTag)) return false;
    if (level === 'pm' && PM_KEEP_GENDER_SINGLE_PILL.indexOf(sportTag) !== -1) return false;
    return true;
}
const GENDER_TAGS = ['Boys', 'Girls', "Men's", "Women's"];
// Strip a leading gender word from a sport title only when that gender is redundant.
function cleanSportTitle(title, tags) {
    const level = sportLevelFromTags(tags);
    if (!level) return title;
    const sportTag = sportsList.find(s => tags.indexOf(s) !== -1);
    if (!sportTag || !sportGenderIsRedundant(level, sportTag)) return title;
    return title.replace(/^(Boys|Girls|Men['\u2019]s|Women['\u2019]s)\s+/, '');
}
// Match an event against a Sports-page pill label ("Boys Soccer", "Field Hockey",
// "Track & Field", "Unified Track & Field"). A gendered label requires the sport
// tag AND that gender tag; a plain label matches the sport tag (any gender).
function eventMatchesSportLabel(tags, label) {
    if (!label) return true;
    const m = label.match(/^(Boys|Girls|Men's|Women's)\s+(.+)$/);
    const gender = m ? m[1] : null;
    const sportName = m ? m[2] : label;
    const sportTag = sportName === 'Track & Field' ? 'Track' : sportName;
    if (tags.indexOf(sportTag) === -1) return false;
    if (gender && tags.indexOf(gender) === -1) return false;
    return true;
}

const feedSections = {
    sports: {
        title: '🏆 Sports Favorites',
        groups: {
            pm: { label: 'Penn Manor Sports', icon: '🏫', headingStyle: true, audience: 'townie', subs: buildSportSubs('pm')},
            musports: { label: 'MU Sports', icon: '🏴‍☠️', headingStyle: true, audience: 'student', subs: buildSportSubs('mu')}
        }
    },
    events: {
        title: '📅 Event Favorites',
        groups: {
            pmev: { label: 'Penn Manor Events', icon: '🏫', headingStyle: true, audience: 'townie', subs: [
                {id:'pm-music',label:'Music/Arts',icon:'🎵'},{id:'pm-board',label:'Board Meetings',icon:'📋'}
            ]},
            mu: { label: 'MU Events', icon: '🏴‍☠️', headingStyle: true, audience: 'student', subs: [
                {id:'mu-arts',label:'Arts & Performances',icon:'🎭'},{id:'mu-public',label:'Public Events',icon:'📢'}
            ]},
            clubs: {
                label: 'MU GetInvolved',      // marauder-facing default
                townieLabel: 'MU Community Events', // shown to townies (GetInvolved is MU-internal jargon)
                icon: '🎓',
                headingStyle: true,
                audience: 'student',
                subs: [
                    {id:'clubs-all',label:'All Events',townieLabel:'All Community Events',icon:'🎓'},
                    {id:'clubs-social',label:'Social Clubs',icon:'🎉'},
                    {id:'clubs-arts',label:'Arts & Performance',icon:'🎭'},
                    {id:'clubs-service',label:'Service & Community',icon:'🤝'}
                ],
                // Collapsible nested subgroups — each renders as a click-to-
                // expand row inside the GetInvolved heading group. The
                // subgroup's master ID (e.g. clubs-sports) toggles the
                // umbrella, while individual children (cs-*, chapter names)
                // can be picked granularly. Default state is collapsed since
                // each subgroup has 19-21 chips that would overwhelm the
                // accordion if always-open.
                subgroups: [
                    {
                        key: 'clubsports',
                        label: 'Club Sports',
                        icon: '⚽',
                        masterId: 'clubs-sports',
                        children: [
                            {id:'cs-baseball',label:'Baseball',icon:'⚾'},
                            {id:'cs-softball',label:'Softball',icon:'🥎'},
                            {id:'cs-basketball-mens',label:"Men's Basketball",icon:'🏀'},
                            {id:'cs-basketball-womens',label:"Women's Basketball",icon:'🏀'},
                            {id:'cs-soccer-mens',label:"Men's Soccer",icon:'⚽'},
                            {id:'cs-soccer-womens',label:"Women's Soccer",icon:'⚽'},
                            {id:'cs-lacrosse',label:'Lacrosse',icon:'🥍'},
                            {id:'cs-volleyball-mens',label:"Men's Volleyball",icon:'🏐'},
                            {id:'cs-volleyball-womens',label:"Women's Volleyball",icon:'🏐'},
                            {id:'cs-rugby-mens',label:"Men's Rugby",icon:'🏉'},
                            {id:'cs-rugby-womens',label:"Women's Rugby",icon:'🏉'},
                            {id:'cs-icehockey',label:'Ice Hockey',icon:'🏒'},
                            {id:'cs-tennis',label:'Tennis',icon:'🎾'},
                            {id:'cs-frisbee',label:'Ultimate Frisbee',icon:'🥏'},
                            {id:'cs-fencing',label:'Fencing',icon:'🤺'},
                            {id:'cs-equestrian',label:'Equestrian',icon:'🐴'},
                            {id:'cs-dance',label:'Dance Team',icon:'💃'},
                            {id:'cs-bowling',label:'Bowling',icon:'🎳'},
                            {id:'cs-running',label:'Running',icon:'🏃'},
                            {id:'cs-mma',label:'MMA',icon:'🥋'}
                        ]
                    },
                    {
                        key: 'greeklife',
                        label: 'Greek Life',
                        icon: '🏛️',
                        masterId: 'clubs-greek',
                        // Per-chapter children. The id uses the `club:<Name>`
                        // pattern matching the existing club-tag matcher, so
                        // events tagged with the chapter name (e.g. 'Delta
                        // Zeta') get matched without any new logic. Names
                        // taken verbatim from millersville.edu/campuslife/
                        // fraternity-and-sorority-life — case-sensitive
                        // because the scraper preserves casing. The 19 active
                        // chapters; suspended (Sigma Tau Gamma) and
                        // unrecognized (Alpha Gamma Theta) are excluded.
                        children: [
                            // Sororities (10)
                            {id:'club:Alpha Xi Delta',label:'Alpha Xi Delta',icon:'♀'},
                            {id:'club:Alpha Sigma Alpha',label:'Alpha Sigma Alpha',icon:'♀'},
                            {id:'club:Alpha Sigma Tau',label:'Alpha Sigma Tau',icon:'♀'},
                            {id:'club:Chi Upsilon Sigma Latin Sorority Inc.',label:'Chi Upsilon Sigma',icon:'♀'},
                            {id:'club:Delta Zeta',label:'Delta Zeta',icon:'♀'},
                            {id:'club:Delta Sigma Theta Sorority Inc.',label:'Delta Sigma Theta',icon:'♀'},
                            {id:'club:Zeta Phi Beta Sorority Inc.',label:'Zeta Phi Beta',icon:'♀'},
                            {id:'club:Mu Sigma Upsilon Sorority Inc.',label:'Mu Sigma Upsilon',icon:'♀'},
                            {id:'club:Sigma Alpha Iota International Music Fraternity Inc.',label:'Sigma Alpha Iota',icon:'♀'},
                            {id:'club:Sigma Gamma Rho Sorority Inc.',label:'Sigma Gamma Rho',icon:'♀'},
                            // Fraternities (9)
                            {id:'club:Acacia Fraternity',label:'Acacia',icon:'♂'},
                            {id:'club:Alpha Phi Alpha Fraternity Inc.',label:'Alpha Phi Alpha',icon:'♂'},
                            {id:'club:Kappa Alpha Psi Fraternity Inc.',label:'Kappa Alpha Psi',icon:'♂'},
                            {id:'club:Lambda Sigma Upsilon',label:'Lambda Sigma Upsilon',icon:'♂'},
                            {id:'club:Tau Kappa Epsilon',label:'Tau Kappa Epsilon',icon:'♂'},
                            {id:'club:Phi Beta Sigma Fraternity Inc.',label:'Phi Beta Sigma',icon:'♂'},
                            {id:'club:Phi Delta Theta',label:'Phi Delta Theta',icon:'♂'},
                            {id:'club:Phi Mu Alpha Sinfonia',label:'Phi Mu Alpha Sinfonia',icon:'♂'},
                            {id:'club:Omega Psi Phi Fraternity Inc.',label:'Omega Psi Phi',icon:'♂'}
                        ]
                    }
                ]
            },
            // Other Events — marauder-native heading group below MU
            // GetInvolved (audience student: never extracted to Uncommon;
            // absent from the townie picker since these events are mu-only
            // anyway). Holds the small student-facing sources: Jesus Dogs
            // (first-class 2026-07-27, was Community-tag fallback) and The
            // Backyard (Google Calendar source, 2026-07-28). Chips are pure
            // follow (push/iCal/⭐) — both sources' events stay visible to
            // every marauder/unset viewer by default regardless (mu-only
            // audience bypass in isEventFromHiddenSource).
            otherevents: { label: 'Other Events', icon: '🎯', headingStyle: true, audience: 'student', subs: [
                {id:'jesus-dogs-all',label:'Free Hot Dog Thursdays',icon:'🌭'},
                {id:'backyard-all',label:'The Backyard',icon:'😊'},
                {id:'hub-all',label:'HUB Free Meals',icon:'🥪'}
            ] },
            borough: { label: 'Borough', icon: '🌳', headingStyle: true, audience: 'townie', subs: [{id:'borough-all',label:'All Borough Events',icon:'🌳'}] },
            manor: { label: 'Manor Twp.', icon: '🪶', headingStyle: true, audience: 'townie', subs: [{id:'manor-all',label:'All Manor Twp. Events',icon:'🪶'}] },
            other: { label: 'Other', icon: '🎯', headingStyle: true, audience: 'townie', subs: [
                {id:'other-vfw',label:'VFW Events',icon:'🎖️'},{id:'other-phantom',label:'Phantom Power',icon:'🎵'},
                {id:'other-community',label:'Community Events',icon:'📝'},
                {id:'raney-cellars-all',label:'Raney Cellars Events',icon:'🍺'},
                {id:'jacks-tavern-all',label:"Jack's Tavern Events",icon:'🍻'}
            ]},
            // Interests (2026-11-12): followable cross-source interests — `interest:<key>`
            // matches events.interests[] (scripts/interests.js) in all three matchers. The
            // Local picker (townieGroups.interests) carries Kids & Family + civic instead
            // of Greek Life / Res Halls.
            interests: { label: 'Interests', icon: '🎯', headingStyle: true, audience: 'both', subs: [
                {id:'interest:music',   label:'Music',              icon:'🎵'},
                {id:'interest:arts',    label:'Arts & Theatre',     icon:'🎭'},
                {id:'interest:crafts',  label:'Crafts & Making',    icon:'🧶'},
                {id:'interest:food',    label:'Food & Drink',       icon:'🍴'},
                {id:'interest:causes',  label:'Volunteer & Causes', icon:'🤝'},
                {id:'interest:active',  label:'Outdoors & Fitness', icon:'🏃'},
                {id:'interest:learn',   label:'Talks & Learning',   icon:'📚'},
                {id:'interest:greek',   label:'Greek Life',         icon:'🏺'},
                {id:'interest:reshall', label:'Res Halls',          icon:'🏠'}
            ]}
        },
        // Townie picker shape — heading-style throughout, same uniform look.
        // Borough and Family Friendly are now heading-style groups (matching
        // Penn Manor / MU / Other) instead of standalone pills. Club Sports
        // removed from MU University composites — it lives in the Sports
        // section now. Composites remain inside MU University to collapse
        // mu-arts + clubs-arts into "Arts & Performance" (etc.) since townies
        // don't experience those as distinct.
        townieGroups: {
            pmev: {
                label: 'Penn Manor', icon: '🏫', headingStyle: true,
                subs: [
                    {id:'pm-music',label:'Music/Arts',icon:'🎵'},
                    {id:'pm-board',label:'Board Meetings',icon:'📋'}
                ]
            },
            mu: {
                label: 'Millersville University', icon: '🏴‍☠️', headingStyle: true,
                composites: [
                    { label: 'Arts & Performance', icon: '🎭', linkedIds: ['mu-arts', 'clubs-arts'] },
                    { label: 'Public Events',      icon: '📢', linkedIds: ['mu-public'] },
                    { label: 'Alumni Events',      icon: '🎓', linkedIds: ['mu-alumni'] },
                    { label: 'Community Fundraisers', icon: '🤝', linkedIds: ['clubs-service'] }
                ]
            },
            borough: {
                label: 'Millersville Borough', icon: '🌳', headingStyle: true,
                subs: [{id:'borough-all',label:'All Borough Events',icon:'🌳'}]
            },
            manor: {
                label: 'Manor Twp.', icon: '🪶', headingStyle: true,
                subs: [{id:'manor-all',label:'All Manor Twp. Events',icon:'🪶'}]
            },
            other: {
                label: 'Other', icon: '🎯', headingStyle: true,
                subs: [
                    {id:'other-vfw',label:'VFW Events',icon:'🎖️'},
                    {id:'other-phantom',label:'Phantom Power',icon:'🎵'},
                    {id:'other-community',label:'Community Events',icon:'📝'},
                    {id:'raney-cellars-all',label:'Raney Cellars Events',icon:'🍺'},
                    {id:'jacks-tavern-all',label:"Jack's Tavern Events",icon:'🍻'}
                ]
            },
            interests: {
                label: 'Interests', icon: '🎯', headingStyle: true,
                subs: [
                    {id:'family-events',    label:'Kids & Family',      icon:'👨‍👩‍👧'},
                    {id:'interest:music',   label:'Music',              icon:'🎵'},
                    {id:'interest:arts',    label:'Arts & Theatre',     icon:'🎭'},
                    {id:'interest:food',    label:'Food & Drink',       icon:'🍴'},
                    {id:'interest:civic',   label:'Meetings & Civic',   icon:'🏛️'},
                    {id:'interest:crafts',  label:'Crafts & Making',    icon:'🧶'},
                    {id:'interest:causes',  label:'Volunteer & Causes', icon:'🤝'},
                    {id:'interest:active',  label:'Outdoors & Fitness', icon:'🏃'},
                    {id:'interest:learn',   label:'Talks & Learning',   icon:'📚'}
                ]
            }
        }
    },
    news: {
        title: '📰 News Favorites',
        groups: {
            // MU-side news — visible to both affiliations at full opacity.
            // Townies may legitimately want to follow MU news (e.g. alumni, parents),
            // and marauders obviously want it.
            news: { label: 'MU News Sources', icon: '📰', headingStyle: true, audience: 'both', subs: [
                {id:'news-mu',label:'MU News',icon:'📰'},{id:'news-snapper',label:'The Snapper',icon:'📰'},
                {id:'news-athletics',label:'MU Athletics',icon:'🏅'},{id:'news-review',label:'MU Review',icon:'📖'}
            ]},
            // Community news (Penn Manor, Borough) — tagged townie-audience so the
            // existing "dim for marauders" modal infrastructure (see groupDimmed
            // logic in openFeedSettings) kicks in. Marauders see these dimmed with
            // the "not typical for marauders — enable if interested" nag; favoriting
            // a sub here unlocks the source via SOURCE_UNLOCK_IDS below.
            newsCommunity: { label: 'Community News Sources', icon: '🌳', headingStyle: true, audience: 'townie', subs: [
                {id:'news-pm',label:'Penn Manor',icon:'📰'},{id:'news-borough',label:'Borough',icon:'🌳'},
                {id:'news-manor',label:'Manor Twp.',icon:'🪶'}
            ]}
        }
    }
};
// Build flat feedOptions for backward compat
const feedOptions = {};
for (const sec of Object.values(feedSections)) {
    for (const [k,v] of Object.entries(sec.groups)) feedOptions[k] = v;
}
// Classify IDs by context
const sportFeedIds = new Set();
for (const g of Object.values(feedSections.sports.groups)) g.subs.forEach(s => sportFeedIds.add(s.id));
const eventFeedIds = new Set();
for (const g of Object.values(feedSections.events.groups)) g.subs.forEach(s => eventFeedIds.add(s.id));
// mu-alumni lives ONLY in the townie picker's MU composites (deliberately no
// Marauder chip — the events are townie-only), so the groups walk above never
// sees it. Register it by hand or hasEventPrefs misses alumni-only favorites.
eventFeedIds.add('mu-alumni');
// family-events + interest:civic live only in the Local picker (townieGroups.interests)
// — register by hand like mu-alumni (2026-11-12).
eventFeedIds.add('family-events');
eventFeedIds.add('interest:civic');

// ========== Affiliation-based source hiding ==========
// When a user picks Marauder (or is unset), ALL community-side sources are
// hidden by default: PM/Borough/Manor events, the whole Other family (VFW,
// Phantom Power, Community, Raney Cellars, Jack's Tavern), PM sports, and
// PM/Borough news. When a user picks Townie, MU GetInvolved events + MU Club
// Sports are hidden by default.
// Two opt-in paths (2026-07-27): favoriting an item "unlocks" its source
// (SOURCE_UNLOCK_IDS — also subscribes push/iCal), OR the Uncommon picker's
// "Show events" middle state (shownSources) reveals it WITHOUT subscribing.
// Either path brings the source's pill back and its events into the lists.

// Map of source-pill → set of feed-pref IDs that "unlock" it. If user's feedPrefs contains
// any of these IDs, the source is considered user-opted-in and treated normally.
const SOURCE_UNLOCK_IDS = {
    // Events page source pills
    // 2026-08-03 granular pass: PM sports favorites no longer unlock the PM
    // EVENTS pill — a sport fav reveals only its own sport (see
    // pmSportsEventHidden); the events-page PM source is unlocked by its
    // own two items alone.
    'PM':      ['pm-music', 'pm-board'],
    'Borough': ['borough-all'],
    'Manor':   ['manor-all'],
    'VFW':     ['other-vfw'],
    // Other-family sources gated for marauders 2026-07-27 (were always-visible).
    // Phantom Power was un-gated again 2026-12-08 (isSourceHiddenByAffiliation);
    // its entry stays so the key keeps resolving, but it no longer hides anything:
    'Phantom':   ['other-phantom'],
    'Community': ['other-community'],
    'Raney':     ['raney-cellars-all'],
    'Jacks':     ['jacks-tavern-all'],
    // MU-side sources for townies
    'MU':         [], // MU itself always shown — only GetInvolved sub-content is gated
    'GetInvolved':['clubs-all', 'clubs-social', 'clubs-arts', 'clubs-sports', 'clubs-greek', 'clubs-service',
        'cs-baseball','cs-bowling','cs-equestrian','cs-fencing','cs-icehockey','cs-mma',
        'cs-basketball-mens','cs-basketball-womens','cs-lacrosse','cs-rugby-mens','cs-rugby-womens',
        'cs-soccer-mens','cs-soccer-womens','cs-volleyball-mens','cs-volleyball-womens',
        'cs-dance','cs-running','cs-softball','cs-tennis','cs-frisbee'],
    // Sports page source pills
    'SP_PM':      allSportFeedIds('pm'),
    'SP_MU':      allSportFeedIds('mu'),   // townie-side MU varsity gate (2026-09-30)
    'SP_Clubs':   ['clubs-sports'],
    // News page — Penn Manor and Borough news are community-side; hidden from
    // marauders by default. Each "unlocks" only via its matching news-* fav.
    'PM_NEWS':      ['news-pm'],
    'BOROUGH_NEWS': ['news-borough'],
    'MANOR_NEWS':   ['news-manor']    // Manor Twp. news (2026-12-15)
};

// Uncommon-picker group key → the source keys its three-state selector
// (Hidden / Show / ★ Faves) controls. Groups absent here (family — a
// cross-cutting pref, not a source) keep the plain master checkbox.
// Per-item since 2026-08-03: the group selector is a bulk set-all over each
// chip's own 👁 Show bit (see UNCOMMON_SUB_SOURCES below).
// The News page's "＋ Local news" pill flips these Show bits together (Manor added 2026-12-15).
const LOCAL_NEWS_KEYS = ['PM_NEWS', 'BOROUGH_NEWS', 'MANOR_NEWS'];
const UNCOMMON_GROUP_SOURCES = {
    pmev:    ['PM'],
    borough: ['Borough'],
    manor:   ['Manor'],
    other:   ['VFW','Phantom','Community','Raney','Jacks'],
    pm:      ['SP_PM'],
    newsCommunity: ['PM_NEWS','BOROUGH_NEWS','MANOR_NEWS']
};
// 2026-11-12: the Events page row (EV_CHIPS, Where group) is the one place a Marauder
// turns these sources on — its chips write the same shownSources keys. The ⚙️ modal
// renders these groups as plain follow groups (no 👁, no Hidden/Show/★ segment), and
// Save leaves their keys alone. PM sports (`pm`) and community news keep their 👁.
const EV_ROW_OWNED_SHOW = new Set(['pmev', 'borough', 'manor', 'other']);

// --- Per-item Show plumbing (2026-08-03) ------------------------------------
// Each Uncommon picker chip carries its own 👁 Show bit. The bit writes ONE
// shownSources key: the chip's source key where chips map 1:1 to sources
// (Other family, community news, Borough, Manor), or the pref id itself where
// chips are finer than their source (PM sports under SP_PM; pm-music/pm-board
// under PM). Legacy whole-source keys written by the old group-level Show
// ('SP_PM' / 'PM') are still honored by the event gates and migrate to
// per-item bits on the next modal Save.
const UNCOMMON_SUB_SOURCES = {
    'other-vfw': 'VFW', 'other-phantom': 'Phantom', 'other-community': 'Community',
    'raney-cellars-all': 'Raney', 'jacks-tavern-all': 'Jacks',
    'news-pm': 'PM_NEWS', 'news-borough': 'BOROUGH_NEWS', 'news-manor': 'MANOR_NEWS',
    'borough-all': 'Borough', 'manor-all': 'Manor'
};
function shownKeyForItem(id) { return UNCOMMON_SUB_SOURCES[id] || id; }
// Sources whose Show state can also live in per-item pref ids.
const SOURCE_SHOW_ITEM_IDS = {
    'SP_PM': allSportFeedIds('pm'),
    'SP_MU': allSportFeedIds('mu'),   // 2026-09-30
    'PM':    ['pm-music', 'pm-board']
};
// Render-time init for a chip's 👁 bit: its own key, plus the group's legacy
// whole-source key for finer-than-source groups (lights every chip so a
// pre-existing group-level Show migrates losslessly on Save).
function uncommonItemShown(groupKey, id) {
    if (shownSources.has(shownKeyForItem(id))) return true;
    return (UNCOMMON_GROUP_SOURCES[groupKey] || []).some(k => SOURCE_SHOW_ITEM_IDS[k] && shownSources.has(k));
}
// Shown OR faved, per item id — the per-event visibility test used by the
// granular gates below.
function isItemShownOrFaved(id) {
    if (!id) return false;
    if (shownSources.has(id)) return true;
    return !!(feedPrefs && feedPrefs.length && feedPrefs.indexOf(id) !== -1);
}

// Does the user's affiliation hide this source by default?
// Default (unset) affiliation behaves as Marauder — most users of the site are MU students,
// so that's the majority-optimal default. Townies explicitly opt in.
function isSourceHiddenByAffiliation(source) {
    if (muAffiliation === 'townie') {
        // Townies hide GetInvolved + MU Club Sports + (2026-09-30) MU VARSITY sports
        // ('SP_MU'): PM families largely don't follow MU athletics. Revealed by the
        // Sports-page "+ MU" strip chip (blanket) or by starring an MU team (that team
        // only -- muSportsEventHidden). Reverses the 09-18 "Option 2" mixed list.
        return source === 'GetInvolved' || source === 'SP_Clubs' || source === 'SP_MU';
    }
    // Marauder OR unset/default: hide PM, Borough, Manor Twp., the Other family
    // EXCEPT Phantom Power (VFW, Community, Raney Cellars, Jack's Tavern),
    // PM sports, and PM/Borough news. Phantom Power was gated 2026-07-27 and
    // UN-gated 2026-12-08 (Adam: list its shows for Marauders) -- it is shown
    // to both audiences by default, so its Events-page chip is a plain filter.
    return source === 'PM' || source === 'Borough' || source === 'Manor' || source === 'VFW' || source === 'SP_PM'
        || source === 'Community' || source === 'Raney' || source === 'Jacks'
        || source === 'PM_NEWS' || source === 'BOROUGH_NEWS' || source === 'MANOR_NEWS';
}
// Does the user have a favorite that "unlocks" this hidden source?
function hasFavInSource(source) {
    if (!feedPrefs || feedPrefs.length === 0) return false;
    const ids = SOURCE_UNLOCK_IDS[source] || [];
    // Individual club favorites (club:*) also count as unlocking GetInvolved
    if (source === 'GetInvolved' && feedPrefs.some(p => typeof p === 'string' && p.startsWith('club:'))) return true;
    return feedPrefs.some(p => ids.includes(p));
}
// Does a per-item Show bit exist for this source? (Sources whose Uncommon
// chips are finer than the source key — PM sports, PM events.)
function hasShownItemInSource(source) {
    const ids = SOURCE_SHOW_ITEM_IDS[source];
    return !!ids && ids.some(id => shownSources.has(id));
}
// Should this source be hidden from the user? Hidden by affiliation AND no
// favorite unlock AND not opted-in via the Uncommon picker's "Show events"
// state — whole-source key OR any per-item 👁 bit (2026-08-03).
function isSourceHidden(source) {
    return isSourceHiddenByAffiliation(source) && !hasFavInSource(source)
        && !shownSources.has(source) && !hasShownItemInSource(source);
}
// --- Granular per-event gates (2026-08-03) ----------------------------------
// PM sports: for marauder/unset viewers an event is visible only when ITS OWN
// sport is shown (👁) or faved — faving one sport no longer reveals the whole
// PM sports source. Legacy whole-group Show ('SP_PM') still honored. A bare
// split-sport id (gender tag missing on the event) matches either gender
// variant; an unidentifiable sport rides along whenever ANY PM sport is
// shown/faved (never silently stranded).
// Generalized 2026-09-30 so the same per-sport gate serves SP_PM (students) and
// SP_MU (townies). Body is the 08-03 pmSportsEventHidden verbatim, keyed by srcKey.
function schoolSportsEventHidden(e, srcKey) {
    if (!isSourceHiddenByAffiliation(srcKey)) return false;
    if (shownSources.has(srcKey)) return false;
    const ids = SOURCE_SHOW_ITEM_IDS[srcKey];
    const id = suggestFeedIdForEvent(e, true);
    if (id) {
        if (ids.indexOf(id) !== -1) return !isItemShownOrFaved(id);
        const variants = ids.filter(x => x.indexOf(id + '-') === 0);
        if (variants.length) return !variants.some(isItemShownOrFaved);
    }
    return !ids.some(isItemShownOrFaved);
}
function pmSportsEventHidden(e) { return schoolSportsEventHidden(e, 'SP_PM'); }
// MU varsity for TOWNIES (2026-09-30): the Sports-page "+ MU" strip chip
// (mapp_sports_strip_other, a display setting -- survives Clear Favs) is a
// blanket reveal; otherwise per-team via ★ / 👁 exactly like PM sports for
// students. Marauder/unset: never hidden (isSourceHiddenByAffiliation is false).
// Consulted ONLY by renderSports' filterSport -- the home timeline keeps MU
// games for townies on purpose (a local who sees the football game may go).
function muSportsEventHidden(e) {
    if (!isSourceHiddenByAffiliation('SP_MU')) return false;
    if (spStripOtherOn()) return false;
    return schoolSportsEventHidden(e, 'SP_MU');
}
// MU CLUB SPORTS for MARAUDER/UNSET viewers (2026-09-30, second sitting) -- the
// mirror of muSportsEventHidden: the Sports list shows varsity by default; the
// "+ 🎓 Clubs" strip chip (same mapp_sports_strip_other switch) is a blanket
// reveal; otherwise per-club via the team-view ★ (`club:<orgName>` pref) or the
// whole-lane `clubs-sports` fav/👁. Townies never reach this (their club rows
// are governed by SP_Clubs). Sports LIST only -- the home timeline keeps club
// games, and the team view pools from allEvents.
function clubSportsEventHidden(e) {
    if (spPrimaryLevel() !== 'mu') return false;
    if (spStripOtherOn()) return false;
    const org = (e.orgName || '').trim();
    if (org && isItemShownOrFaved('club:' + org)) return false;
    return !isItemShownOrFaved('clubs-sports');
}
// PM general events, parallel: pm-music / pm-board are individually
// shown/faved; PM events matching neither item (no Music/Arts or Board/PTO
// tag) ride along when either item is shown/faved. Legacy 'PM' Show honored.
function pmGeneralEventHidden(e) {
    if (!isSourceHiddenByAffiliation('PM')) return false;
    if (shownSources.has('PM')) return false;
    const id = suggestFeedIdForEvent(e, false);
    if (id === 'pm-music' || id === 'pm-board') return !isItemShownOrFaved(id);
    return !SOURCE_SHOW_ITEM_IDS['PM'].some(isItemShownOrFaved);
}
// DORMANT (2026-07-27 same-day revision — zero call sites): the Other pill
// went back to always-visible when Jesus Dogs became a first-class source
// under it, so nothing consults this anymore. Kept per the dormant-not-
// deleted convention; still correctly reads true only when every Other-
// family source is hidden.
function otherSourcesAllHidden() {
    return ['VFW','Phantom','Community','Raney','Jacks'].every(isSourceHidden);
}
// For a given event, is it from a hidden source?
function isEventFromHiddenSource(e) {
    if (!e) return false;
    const tags = e.tags || [];

    // Townie + public-audience: never source-hidden. The townie hide on
    // GetInvolved exists to filter out student-internal content (club
    // meetings, Greek Life, Residence Halls, etc.); events classified
    // audience:public during scrape are explicitly NOT student-internal —
    // they're community service, fundraisers, public-facing performances,
    // etc. Hiding them from townies defeats the audience classification.
    // Without this bypass, a townie has to set an unrelated favorite that
    // incidentally unlocks GetInvolved before they can see e.g. a Bake
    // Sale or Dance Team Showcase. The audience signal is the truth here,
    // not the source-pill default.
    //
    // Marauder side intentionally unchanged: their PM/Borough/VFW hide is
    // venue-focus-based, not audience-based ("I want MU campus content"),
    // so the existing default stands.
    if (muAffiliation === 'townie' && e.audience === 'public') return false;

    // Marauder-side audience bypass (2026-07-27): an event explicitly targeted
    // at MU students (audience 'mu-only') is never source-hidden from marauder
    // or unset viewers — mirrors the townie 'public' bypass above; the
    // audience signal is the truth here too. (Protects e.g. a community-sheet
    // row targeted at Marauders.) Townie hiding of mu-only events lives in
    // isHiddenForViewer and is untouched.
    if (muAffiliation !== 'townie' && e.audience === 'mu-only') return false;

    if (tags.includes('VFW') && isSourceHidden('VFW')) return true;
    if (tags.includes('PM')) {
        // PM sports events carry the PM tag too (the timeline runs this gate
        // on everything) — route them to the per-sport gate; everything else
        // gets the per-item PM-events gate (2026-08-03).
        const pmSport = tags.includes('Athletics') || tags.includes('Athletic Competitions');
        if (pmSport ? pmSportsEventHidden(e) : pmGeneralEventHidden(e)) return true;
    }
    if (tags.includes('Borough') && isSourceHidden('Borough')) return true;
    if (tags.includes('Manor') && isSourceHidden('Manor')) return true;
    if (tags.includes('Clubs/Orgs') && isSourceHidden('GetInvolved')) return true;
    // Other-family sources (gated for marauders 2026-07-27). Phantom Power
    // events carry 'Phantom Power' and/or 'Other'+'Live Music' — match either
    // form; the Other&&LiveMusic conjunction keeps MU concerts (Live Music
    // without Other) unaffected. NOTE: no audience bypass here — a Community-
    // sheet row targeted at Marauders/Both is still source-hidden for default
    // marauders until they Show/favorite Community (flagged in manifest §6).
    if ((tags.includes('Phantom Power') || (tags.includes('Other') && tags.includes('Live Music'))) && isSourceHidden('Phantom')) return true;
    // Bare 'Other' tag = Community family too (community-form submissions and
    // candidates-sheet creates emit it; suggestFeedIdForEvent has always
    // ★-mapped it to other-community). Missing here 2026-07-27a→d — townie
    // events leaked into the Marauder Other pill. !Live Music keeps Phantom
    // ('Other'+'Live Music') governed solely by its own line above.
    if ((tags.includes('Community') || (tags.includes('Other') && !tags.includes('Live Music'))) && isSourceHidden('Community')) return true;
    if (tags.includes('Raney Cellars') && isSourceHidden('Raney')) return true;
    if (tags.includes("Jack's Tavern") && isSourceHidden('Jacks')) return true;
    return false;
}
// For sports events, check against the sports-specific hidden sources
function isSportsEventFromHiddenSource(e) {
    const tags = e.tags || [];
    const isPM = tags.includes('PM') && (tags.includes('Athletics') || tags.includes('Athletic Competitions'));
    const isMUClubSport = tags.includes('Clubs/Orgs') && tags.includes('Club Sports');
    if (isPM && pmSportsEventHidden(e)) return true;
    if (isMUClubSport && isSourceHidden('SP_Clubs')) return true;
    return false;
}
// For news items, is it from a hidden source? Parallel to isEventFromHiddenSource.
// Marauders (default) hide Penn Manor + Borough news unless they've favorited one.
// Townies see everything (no townie-side news hiding rules exist).
function isNewsFromHiddenSource(n) {
    if (!n || !n.source) return false;
    if (n.source === 'Penn Manor News' && isSourceHidden('PM_NEWS')) return true;
    if (n.source === 'Millersville Borough' && isSourceHidden('BOROUGH_NEWS')) return true;
    if (n.source === 'Manor Township' && isSourceHidden('MANOR_NEWS')) return true;
    return false;
}

// Returns true ONLY when the user has favorites set AND this event matches them.
// Unlike eventMatchesFeed, this returns FALSE when no favorites exist — which is what
// the favorite ★ marks need (no prefs = no star). eventMatchesFeed
// returns true in the no-prefs case to mean "show everything", which is correct for its
// filter/pinning callers but wrong for the highlight check.
function isEventFavorited(e) {
    if (!feedPrefs || feedPrefs.length === 0) return false;
    return eventMatchesFeed(e);
}

// Pick the best pref ID to toggle when the user taps the ☆ button on a card.
// Logic is "most specific first" — for an MU sports game tagged Baseball we'd rather
// toggle `mu-baseball` (specific) than `musports` (everything). For a club event we
// toggle `club:<orgName>` so only that club's events get the star treatment.
// Returns null for events where there's no sensible single-tag target (e.g. non-tagged
// VFW or Phantom Power events fall back to 'other-vfw' / 'other-phantom' group IDs).
function suggestFeedIdForEvent(e, isSportsPage) {
    const tags = e.tags || [];
    // Sports page: match the sport to the affiliation's sport pref
    if (isSportsPage) {
        const level = sportLevelFromTags(tags);
        if (level) {
            const sportTag = (level === 'pm' ? PM_SPORT_ORDER : MU_SPORT_ORDER).find(s => tags.includes(s));
            if (sportTag) {
                const base = level + '-' + sportSuffix(sportTag);
                if (isSplitSport(level, sportTag)) {
                    const g = sportGendersFor(level, sportTag).find(x => tags.includes(x));
                    return g ? base + '-' + GENDER_SUFFIX[g] : base;
                }
                return base;
            }
        }
        if (tags.includes('Clubs/Orgs')) return 'clubs-sports';
        return null;
    }
    // Events page: individual club for GetInvolved events — org name is a non-meta tag
    if (tags.includes('Clubs/Orgs')) {
        const metaTags = new Set(['MU', 'Clubs/Orgs', 'GetInvolved', 'Student Event', 'Public Event',
            'Arts Concert / Performance', 'Art Exhibit', 'Social', 'Arts', 'Fundraising',
            'Service', 'Cultural', 'Club Sports', 'Greek Life', 'Residence Halls',
            'Home Game Mode', 'Family Friendly']);
        const orgTag = tags.find(t => !metaTags.has(t));
        if (orgTag) return 'club:' + orgTag;
        // Fallback: broad GetInvolved sub-category
        if (tags.includes('Social')) return 'clubs-social';
        if (tags.includes('Arts')) return 'clubs-arts';
        if (tags.includes('Club Sports')) return 'clubs-sports';
        if (tags.includes('Greek Life')) return 'clubs-greek';
        if (tags.includes('Service') || tags.includes('Cultural')) return 'clubs-service';
        return 'clubs-all';
    }
    // MU Calendar proper
    if (tags.includes('MU')) {
        // Alumni-page events (camps.json tags + the MU Calendar's 'Alumni
        // Engagement' customerName tag). Checked BEFORE Public Event so the
        // calendar twins (tagged both) star-suggest mu-alumni.
        if (tags.includes('Alumni Event') || tags.includes('Alumni Engagement') ||
            tags.includes('Summer Fun Series')) return 'mu-alumni';
        if (tags.includes('Arts Concert / Performance') || tags.includes('Art Exhibit')) return 'mu-arts';
        if (tags.includes('Public Event')) return 'mu-public';
        return null;
    }
    // Penn Manor events
    if (tags.includes('PM')) {
        if (tags.includes('Music/Arts')) return 'pm-music';
        if (tags.includes('Board/PTO')) return 'pm-board';
        return null;
    }
    // Borough
    if (tags.includes('Borough')) return 'borough-all';
    // Manor Twp.
    if (tags.includes('Manor')) return 'manor-all';
    if (tags.includes('Raney Cellars')) return 'raney-cellars-all';
    if (tags.includes("Jack's Tavern")) return 'jacks-tavern-all';
    if (tags.includes('Jesus Dogs')) return 'jesus-dogs-all';
    if (tags.includes('The Backyard')) return 'backyard-all';
    if (tags.includes('HUB')) return 'hub-all';
    // Other
    if (tags.includes('VFW')) return 'other-vfw';
    if (tags.includes('Phantom Power') || tags.includes('Live Music')) return 'other-phantom';
    // Community-submitted events
    if (tags.includes('Other')) return 'other-community';
    return null;
}

// Toggle a feed preference from a card-level ☆ button. Updates feedPrefs, persists,
// and re-renders the current view so gold borders/stars reflect the change.
// Resolve a prefId (e.g. "baseball-mu" or "club:Chess Club") back to the
// human-readable label users see in the favorites modal. Used by the toast
// message so the user knows exactly which category got toggled. Returns the
// prefId unchanged if no match found, which is a reasonable fallback (the
// user at least sees the raw identifier rather than a silent action).
function resolvePrefLabel(prefId) {
    if (!prefId) return '';
    if (prefId.startsWith('club:')) return prefId.slice(5);
    if (typeof feedSections === 'undefined' || !feedSections) return prefId;
    for (const section of Object.values(feedSections)) {
        if (!section || !section.groups) continue;
        for (const group of Object.values(section.groups)) {
            if (!group.subs) continue;
            const match = group.subs.find(s => s.id === prefId);
            if (match) {
                // Strip leading emoji(s) from the label for a cleaner toast.
                return (match.icon ? match.icon + ' ' : '') + match.label;
            }
        }
    }
    return prefId;
}

// Lightweight toast notifier. Reuses a single fixed element so repeated
// clicks don't stack multiple notifications. Auto-dismisses after 2s.
function showToast(message) {
    let toast = document.getElementById('mapp-toast');
    if (!toast) {
        toast = document.createElement('div');
        toast.id = 'mapp-toast';
        toast.style.cssText = 'position:fixed;bottom:24px;left:50%;transform:translateX(-50%) translateY(20px);background:var(--navy);color:white;padding:10px 18px;border-radius:999px;font-size:0.9rem;font-weight:600;box-shadow:0 4px 20px rgba(0,0,0,0.25);z-index:9999;opacity:0;transition:opacity 0.25s,transform 0.25s;pointer-events:none;max-width:calc(100% - 40px);text-align:center;';
        document.body.appendChild(toast);
    }
    toast.textContent = message;
    // Force reflow so the transition kicks in on first show
    // (otherwise the element goes straight to visible without animating).
    void toast.offsetWidth;
    toast.style.opacity = '1';
    toast.style.transform = 'translateX(-50%) translateY(0)';
    clearTimeout(toast._t);
    toast._t = setTimeout(() => {
        toast.style.opacity = '0';
        toast.style.transform = 'translateX(-50%) translateY(20px)';
    }, 2000);
}

window.toggleCardFavorite = function(prefId, btnEl) {
    if (!prefId) return;
    if (!feedPrefs) feedPrefs = [];
    const idx = feedPrefs.indexOf(prefId);
    const wasActive = idx >= 0;
    const label = resolvePrefLabel(prefId);
    if (wasActive) {
        feedPrefs.splice(idx, 1);
        if (btnEl) {
            btnEl.classList.remove('active');
            btnEl.textContent = '☆';
            btnEl.setAttribute('title', 'Add to favorites');
            btnEl.setAttribute('aria-label', 'Add to favorites');
        }
        showToast(`Removed: ${label}`);
    } else {
        feedPrefs.push(prefId);
        if (btnEl) {
            btnEl.classList.add('active');
            btnEl.textContent = '★';
            btnEl.setAttribute('title', 'Remove from favorites');
            btnEl.setAttribute('aria-label', 'Remove from favorites');
            // Gold-pulse the card's secondary tag row so the user sees
            // which category bucket they just bookmarked. Animation runs
            // for ~1.2s and self-clears when it ends.
            const card = btnEl.closest('.app-card');
            if (card) {
                const tagsRow = card.querySelector('.card-tags');
                if (tagsRow) {
                    tagsRow.classList.remove('tags-flash');  // reset if mid-animation
                    void tagsRow.offsetWidth;                 // force reflow
                    tagsRow.classList.add('tags-flash');
                    setTimeout(() => tagsRow.classList.remove('tags-flash'), 1400);
                }
            }
        }
        showToast(`★ Added: ${label}`);
    }
    // Persist
    if (feedPrefs.length === 0) {
        localStorage.removeItem(FEED_KEY);
        feedPrefs = null;
    } else {
        localStorage.setItem(FEED_KEY, JSON.stringify(feedPrefs));
    }
    if (typeof setFeedDotVisible === 'function') setFeedDotVisible(!!(feedPrefs && feedPrefs.length > 0));

    // Surgical update: previously this triggered renderEvents() + renderSports()
    // + renderHomeUI() to refresh gold borders on OTHER cards matching the same
    // pref (e.g. starring "Baseball" should gold-border every Baseball card on
    // screen). Three full timeline rebuilds for a star click was costing
    // 100-200ms on slow phones. Now we walk only the visible card/tl-item
    // elements that have data-event-key, look each event up by key, and
    // toggle the visual state where it actually changed. ~5x faster, no
    // GC churn, no scroll position loss.
    if (typeof allEvents === 'undefined' || !allEvents) return;
    // Build a quick lookup map from eventKey → event so each card-update is O(1)
    // rather than scanning the whole array per card. Built once per toggle call.
    const eventByKey = new Map();
    for (const ev of allEvents) {
        const k = getEventKey(ev);
        eventByKey.set(k, ev);
    }
    document.querySelectorAll('[data-event-key]').forEach(el => {
        const key = el.getAttribute('data-event-key');
        const ev = eventByKey.get(key);
        if (!ev) return;
        const isFav = isEventFavorited(ev);
        // Card surfaces (.app-card): the inline ★ button is the only favorite mark
        // (2026-11-12 — the gold .card-fav border/tint was retired).
        if (el.classList.contains('app-card')) {
            // Update the inline star button if present (skip the one we already
            // updated explicitly above — it's already correct).
            const star = el.querySelector('.card-fav-inline');
            if (star && star !== btnEl) {
                star.classList.toggle('active', isFav);
                star.textContent = isFav ? '★' : '☆';
                star.setAttribute('title', isFav ? 'Remove from favorites' : 'Add to favorites');
                star.setAttribute('aria-label', isFav ? 'Remove from favorites' : 'Add to favorites');
            }
        }
        // Timeline items (tl-item on home + /events) show the favorited state as
        // a ★ before the title (2026-11-12 — replaces the gold .tl-fav tint).
        if (el.classList.contains('tl-item')) {
            const ttl = el.querySelector('.tl-title');
            if (ttl) {
                const s = ttl.querySelector('.tl-fav-star');
                if (isFav && !s) ttl.insertAdjacentHTML('afterbegin', '<span class="tl-fav-star" title="Favorite">★</span>');
                else if (!isFav && s) s.remove();
            }
        }
    });
};

// 1-arg wrapper around the shared lib (lib/eventMatch.js). The lib is
// loaded by a <script> tag in index.html before app.js, so window.event-
// MatchModule is available here. We close over the module-scope feedPrefs
// so existing call sites in this file stay as eventMatchesFeed(e).
//
// Source of truth lives in lib/eventMatch.js — edit there for both this
// caller AND scripts/send-notifications.js. The PHP port in events.ics.php
// has its own copy that must be hand-synced (different language).
const eventMatchesFeed = (e) => window.eventMatchModule.eventMatchesFeed(e, feedPrefs);

// Stable, unique-per-event key for use in click handlers, DOM data-attrs,
// favorite lookups, and iCal UIDs. Previously was `sourceLink || title+date`
// which broke for Borough events — every Borough event ships with the same
// shared sourceLink (millersvilleborough.org/resident-info/calendar/), so
// the array find would always return the FIRST Borough event in the list
// regardless of which card the user clicked.
//
// title+date is reliable because (a) the same event always has the same
// title and start time across scrape runs, (b) two real events never share
// BOTH exact title AND exact start time. The `|` separator is unlikely to
// appear inside an event title; even if it did, false-collisions would be
// extraordinarily rare.
function getEventKey(e) {
    return (e.title || '') + '|' + (e.date || '');
}
// 2026-12-08: an event key written into the page. Escaping & first keeps the browser from
// decoding entity text in a title ("JIMMIE&#x27;S") before the click handler reads it --
// that mismatch left the row unopenable. evKeyAttr = plain attribute value; evKeyJs = a
// quoted script value for use inside a double-quoted on* attribute.
function evKeyAttr(key) { return String(key ?? '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
function evKeyJs(key) { return evKeyAttr(JSON.stringify(String(key ?? ''))); }

// A registration event (youth sports signups; PM community events that carry a
// deadline) asks people to REGISTER, not buy a ticket — so the UI shows a
// "📝 Register Now" button pointing at the signup page instead of a ticket
// link. The register URL lives on registerLink (set by the scraper), with
// sourceLink/ticketLink as fallbacks for older cached events.
function isRegistrationEvent(e) {
    return !!(e && (e.registrationRequired === true || e.registrationDeadline));
}
function getRegisterUrl(e) {
    return (e && (e.registerLink || e.sourceLink || e.ticketLink)) || '';
}

// A "program signup" is an open-registration program that lives in the events
// array as a normal dated event (no registrationDeadline) but that townies
// should be reminded to sign up for: youth/community camps (camps.json, tagged
// "Summer Camp"/"Athletic Camp") and Arts Smarts (artsmu.com; matched by title
// because its tag is the generic "Arts Concert / Performance"). TOWNIE-only in
// the Upcoming Signups box: the renderer gates the list on isTownie, and we
// exclude intramurals defensively. No deadline, so it's anchored on the start
// date; the register link is getRegisterUrl(e) — ticketLink for camps, sourceLink
// for Arts Smarts. TWIN PREDICATE: scripts/scrape.js stamps these same
// events (tags Summer Camp/Athletic Camp, or an Arts Smarts title)
// audience 'townie-only' at source (2026-08-11) — if this predicate
// changes, change the scraper's copy in the same push.
function isProgramSignup(e) {
    if (!e || e.registrationDeadline || isIntramural(e)) return false;
    const tags = e.tags || [];
    if (tags.includes('Summer Camp') || tags.includes('Athletic Camp')) return true;
    if (/arts\s*smarts?/i.test(e.title || '')) return true;
    return false;
}

// A "ticket package" is a hand-entered season-ticket / ticket-package promo —
// a community-submissions sheet row carrying a Registration Deadline (e.g. MU
// Football season tickets). Identified by TITLE, like Arts Smarts above: the
// sheet row's Title must contain "season ticket(s)" or "ticket package(s)" to
// be picked up. Surfaced on the Sports page's top signups block for townies,
// alongside the athletic camps; the home Upcoming Signups box already shows
// it via registrationDeadline, so this predicate is Sports-page-only.
function isTicketPackage(e) {
    if (!e || !isRegistrationEvent(e) || isIntramural(e)) return false;
    return /season\s*tickets?|ticket\s*packages?/i.test(e.title || '');
}

// Expand/collapse the overflow rows in the homepage Upcoming Signups box. The box
// renders SIGNUPS_COLLAPSED_COUNT rows on load and hides the rest so Today's
// Specials peeks above the fold and invites a scroll; this reveals them on tap.
// Display flip + label swap, mirroring the clubs-browser toggle.
window.toggleSignupsMore = function(btn) {
    // Target comes from aria-controls so the same toggle serves the home box
    // (#home-signups-more), the Sports page block (#sp-signups-more), and the
    // specials 5-then-expand folds (#sp-more-<slug> cards, #home-special-more popup).
    const more = btn && document.getElementById(btn.getAttribute('aria-controls') || 'home-signups-more');
    if (!more || !btn) return;
    const expand = more.style.display === 'none';
    more.style.display = expand ? 'block' : 'none';
    btn.setAttribute('aria-expanded', expand ? 'true' : 'false');
    btn.textContent = expand ? '▴ Show less' : (btn.dataset.moreLabel || 'Show more');
};

// ===== SHARED SIGNUP ROW BUILDERS (2026-09-16) =====
// One set of row renderers + timing helpers for BOTH signup surfaces: the
// homepage "📝 Upcoming Signups" box (renderHomeUI) and the Sports page's
// "⚾ Sports Signups & Tickets" block (renderSportsCamps). Extracted from
// renderHomeUI verbatim so the two surfaces can never drift on label math
// (Opens vs. by-date, 30-day countdown gate, urgent styling, 🎟 prefix,
// "Opens X / closes TBA"). Rows use the existing .home-signup-* classes —
// no style.css touch (Hard Rule 2).
//
// How close a DEADLINE must be before a row shows countdown pressure
// ("N days left" + urgency styling). Farther out, the row reads "Open Now"
// (invitational, no urgency yet). This does NOT gate visibility — the sheet's
// Opens date / deadline do (2026-08-11 visibility model).
const SIGNUP_LEAD_MS = 30 * 24 * 60 * 60 * 1000;
// How far ahead of its OPEN date we start showing a not-yet-open signup,
// as an "Opens <date>" heads-up (no countdown). ~1 week of "mark your
// calendar" lead before registration actually opens.
const OPEN_LEAD_MS = 7 * 24 * 60 * 60 * 1000;
// How far ahead of a program's START date the HOME box surfaces its (open)
// signup. Programs (camps, Arts Smarts) carry no deadline, so we anchor on
// the start and show them within this window. 60d gives seasonal summer
// camps real lead time. The Sports page block is deliberately UN-windowed
// (all upcoming athletic camps) — it's the fuller list.
const PROGRAM_LEAD_MS = 60 * 24 * 60 * 60 * 1000;

// Attach parsed deadline / opens timestamps to a deadline-based signup event.
// _dl = deadline ms; _op = registrationOpens ms or null when absent/unparseable.
function signupTiming(e) {
    const _dl = new Date(e.registrationDeadline).getTime();
    const _opRaw = e.registrationOpens ? new Date(e.registrationOpens).getTime() : NaN;
    return { ...e, _dl, _op: isNaN(_opRaw) ? null : _opRaw };
}
// Visibility model (2026-08-11): the sheet's Opens date controls when a
// signup appears; the deadline controls when it expires. An open-now signup
// shows for its whole run; a not-yet-open one shows inside OPEN_LEAD_MS.
function signupVisibleNow(e, nowMs) {
    if (isNaN(e._dl) || e._dl < nowMs) return false;            // invalid or closed
    const notYetOpen = e._op !== null && e._op > nowMs;
    return notYetOpen ? (e._op - nowMs) <= OPEN_LEAD_MS : true;
}
// Order by the most relevant upcoming moment: a not-yet-open signup by when
// it opens, an open one by when it closes.
function signupSortKey(e, nowMs) {
    return (e._op !== null && e._op > nowMs) ? e._op : e._dl;
}

// Deadline-based row (events carrying registrationDeadline; e = signupTiming(event)).
// Not-yet-open signups show an "Opens <date>" heads-up counting up to the open
// date (no urgency styling — nothing's closing). Open signups keep the deadline
// + closing countdown. Opens the event detail modal (its "Register Now" /
// "🎟 Buy Tickets" button is the path to the signup page).
function signupDeadlineRow(e, nowMs) {
    const notYetOpen = e._op !== null && e._op > nowMs;
    let byLabel, daysText, urgency = '';
    if (notYetOpen) {
        const opLabel = new Date(e._op).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
        const daysToOpen = Math.ceil((e._op - nowMs) / (24 * 60 * 60 * 1000));
        byLabel = `Opens ${opLabel}`;
        daysText = daysToOpen <= 0 ? 'opens today' : daysToOpen === 1 ? 'opens tomorrow' : `in ${daysToOpen} days`;
    } else {
        const dlDate = new Date(e._dl);
        const sameYear = dlDate.getFullYear() === new Date(nowMs).getFullYear();
        const dlLabel = dlDate.toLocaleDateString('en-US', sameYear ? { month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric', year: 'numeric' });
        const daysLeft = Math.ceil((e._dl - nowMs) / (24 * 60 * 60 * 1000));
        // Countdown pressure only inside SIGNUP_LEAD_MS — a far deadline reads
        // "Open Now", flipping to the countdown inside the last 30 days.
        const closingSoon = (e._dl - nowMs) <= SIGNUP_LEAD_MS;
        urgency = closingSoon && daysLeft <= 3 ? ' home-signup-urgent' : '';
        byLabel = `by ${dlLabel}`;
        daysText = !closingSoon ? 'Open Now' : daysLeft <= 0 ? 'closes today' : daysLeft === 1 ? '1 day left' : `${daysLeft} days left`;
    }
    // The scraper no longer prefixes youth titles with "Register by <date>: ",
    // but keep this strip as a defensive no-op for any older cached event.
    const cleanTitle = (e.title || '').replace(/^Register by [^:]+:\s*/i, '');
    const sub = e.location && !cleanTitle.toLowerCase().includes(e.location.toLowerCase())
        ? e.location : '';
    const signupKey = getEventKey(e);
    // Ticket packages get a 🎟 marker so the row reads as a purchase, not a
    // registration (2026-08-06); the popup's CTA is the matching "🎟 Buy Tickets".
    const rowIcon = isTicketPackage(e) ? '🎟 ' : '';
    return `<a href="#" class="home-signup-item${urgency}" onclick="event.preventDefault();window.openEventDetails(${evKeyJs(signupKey)})">
        <div class="home-signup-main">
            <span class="home-signup-org">${rowIcon}${escHtml(cleanTitle)}</span>
            ${sub ? `<span class="home-signup-sub">${escHtml(sub)}</span>` : ''}
        </div>
        <div class="home-signup-deadline">
            <span class="home-signup-by">${byLabel}</span>
            ${daysText ? `<span class="home-signup-days">${daysText}</span>` : ''}
        </div>
    </a>`;
}

// Open-ended row (allSignups entry flagged closesTBA): no calendar event exists
// to open a modal for, so it links straight to the registration page. Honors
// an Opens date — "Opens <date> / closes TBA" before it, "Open now" after.
function signupTbaRow(r, nowMs) {
    const titleText = (r.title && r.title.trim()) ? r.title.trim() : (r.org || 'Registration');
    const sub = r.org && !titleText.toLowerCase().includes(r.org.toLowerCase()) ? r.org : '';
    const opMs = r.opens ? new Date(r.opens).getTime() : NaN;
    const tbaByLabel = (!isNaN(opMs) && opMs > nowMs)
        ? `Opens ${new Date(opMs).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}`
        : 'Open now';
    return `<a href="${escHtml(r.registerLink)}" target="_blank" rel="noopener" class="home-signup-item">
        <div class="home-signup-main">
            <span class="home-signup-org">${escHtml(titleText)}</span>
            ${sub ? `<span class="home-signup-sub">${escHtml(sub)}</span>` : ''}
        </div>
        <div class="home-signup-deadline">
            <span class="home-signup-by">${tbaByLabel}</span>
            <span class="home-signup-days">closes TBA</span>
        </div>
    </a>`;
}

// Program row (camps / Arts Smarts; e carries _start ms): dated by START.
// Real program events open the same popup card as the timeline (its CTA is
// "Register Now"). The synthetic Tech-Camps rollup (e._synthetic) has no
// backing event, so it links straight to the catalog.
function signupProgramRow(e, nowMs) {
    const startLabel = new Date(e._start).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    const daysToStart = Math.ceil((e._start - nowMs) / (24 * 60 * 60 * 1000));
    const startsText = daysToStart <= 0 ? 'starts today' : daysToStart === 1 ? 'starts tomorrow' : `starts in ${daysToStart} days`;
    const cleanTitle = (e.title || '');
    const sub = e.location && !cleanTitle.toLowerCase().includes(e.location.toLowerCase()) ? e.location : '';
    const url = getRegisterUrl(e);
    const openTag = e._synthetic
        ? `<a href="${escHtml(url)}" target="_blank" rel="noopener" class="home-signup-item">`
        : `<a href="#" class="home-signup-item" onclick="event.preventDefault();window.openEventDetails(${evKeyJs(getEventKey(e))})">`;
    return `${openTag}
        <div class="home-signup-main">
            <span class="home-signup-org">${escHtml(cleanTitle)}</span>
            ${sub ? `<span class="home-signup-sub">${escHtml(sub)}</span>` : ''}
        </div>
        <div class="home-signup-deadline">
            <span class="home-signup-by">Starts ${startLabel}</span>
            <span class="home-signup-days">${startsText}</span>
        </div>
    </a>`;
}

// Render rows into a container with a "▾ Show N more" collapse past
// collapsedCount. moreId must be unique per surface (aria-controls target
// of the toggle). Toggle semantics live in window.toggleSignupsMore.
function renderSignupRows(container, rows, collapsedCount, moreId) {
    if (!container) return;
    if (rows.length <= collapsedCount) { container.innerHTML = rows.join(''); return; }
    const moreCount = rows.length - collapsedCount;
    const moreLabel = `▾ Show ${moreCount} more`;
    container.innerHTML =
        rows.slice(0, collapsedCount).join('')
        + `<div id="${moreId}" style="display:none;">${rows.slice(collapsedCount).join('')}</div>`
        + `<button type="button" class="btn btn-sm btn-outline" aria-expanded="false" aria-controls="${moreId}" data-more-label="${moreLabel}" style="width:100%;margin-top:8px;font-size:0.8rem;" onclick="window.toggleSignupsMore(this)">${moreLabel}</button>`;
}


function newsMatchesFeed(n) {
    if (!feedPrefs || feedPrefs.length === 0) return true;
    const sourceMap = {
        'Millersville News':'news-mu','The Snapper':'news-snapper','MU Athletics':'news-athletics',
        'MU Review':'news-review','Penn Manor News':'news-pm','Millersville Borough':'news-borough',
        'Manor Township':'news-manor'
    };
    return feedPrefs.includes(sourceMap[n.source] || '');
}

// Lightweight styled confirm/choice dialog — replaces native confirm() so the
// prompts match the app and can offer more than two options. Renders above the
// settings modal (z-index 10000). Each button: {label, cls, style, onClick}.
// Clicking the backdrop dismisses with no action.
window.mappDialog = function(opts) {
    const ov = document.createElement('div');
    ov.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.6);z-index:10000;display:flex;align-items:center;justify-content:center;padding:24px;';
    const box = document.createElement('div');
    box.style.cssText = 'background:var(--surface);border-radius:var(--radius);max-width:380px;width:100%;padding:22px;box-shadow:0 12px 44px rgba(0,0,0,0.28);';
    const btns = (opts.buttons || []).map((b, i) =>
        `<button data-i="${i}" class="btn btn-sm ${b.cls || 'btn-outline'}" style="width:100%;padding:11px;font-size:0.88rem;${b.style || ''}">${b.label}</button>`
    ).join('');
    box.innerHTML = `<div style="font-weight:700;font-size:1.02rem;margin-bottom:6px;color:var(--navy);">${opts.title || ''}</div>
        <div style="font-size:0.85rem;color:var(--text-muted);line-height:1.45;margin-bottom:16px;">${opts.message || ''}</div>
        <div style="display:flex;flex-direction:column;gap:8px;">${btns}</div>`;
    ov.appendChild(box);
    document.body.appendChild(ov);
    box.querySelectorAll('button[data-i]').forEach(btn => {
        btn.onclick = () => { const i = +btn.dataset.i; ov.remove(); const cb = (opts.buttons[i] || {}).onClick; if (typeof cb === 'function') cb(); };
    });
    ov.onclick = e => { if (e.target === ov) ov.remove(); };
};

// Close the favorites/settings modal if open (overlay carries a stable id).
window.closeFeedModal = function() {
    const o = document.getElementById('feed-settings-overlay');
    if (o) o.remove();
};

// Clear Favs button → styled confirm (it's a total wipe; easy to hit by accident).
// Keeps the Local / MU Student setting intact. Reopens the modal so the pickers
// reflect the now-empty state.
window.confirmClearFavs = function() {
    if (!feedPrefs || feedPrefs.length === 0) return; // nothing to clear
    window.mappDialog({
        title: 'Clear all favorites?',
        message: "This removes every event, sport, and news favorite you've picked. Your Local / MU Student setting stays the same.",
        buttons: [
            { label: 'Clear favorites', cls: 'btn-outline', style: 'color:#dc2626;border-color:#dc2626;', onClick: () => {
                window.clearFavoritesOnly();
                if (document.getElementById('feed-settings-overlay')) { window.closeFeedModal(); window.openFeedSettings(); }
            }},
            { label: 'Cancel', cls: 'btn-outline', style: 'color:var(--text-muted);', onClick: () => {} }
        ]
    });
};

window.openFeedSettings = function() {
    loadFeedPrefs();
    const current = feedPrefs || [];
    const overlay = document.createElement('div');
    overlay.id = 'feed-settings-overlay';
    overlay.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;background:rgba(0,0,0,0.6);z-index:9999;display:flex;align-items:center;justify-content:center;padding:16px;overflow-y:auto;';
    overlay.onclick = function(ev){ if(ev.target===overlay) overlay.remove(); };
    const modal = document.createElement('div');
    modal.style.cssText = 'background:var(--surface);border-radius:var(--radius);max-width:520px;width:100%;max-height:90vh;overflow-y:auto;padding:28px;position:relative;';

    // Affiliation / dimming setup — shared state for all rendering helpers below.
    // Derived from the global viewerIsMarauder() predicate (default-marauder
    // policy, 2026-08-24) — local const kept because nested helpers below
    // (audienceRank, line ~1632 sub-audience test) read it as a string value.
    const effectiveAffiliation = viewerIsMarauder() ? 'student' : 'townie';
    const isTownie = effectiveAffiliation === 'townie';
    const isMarauder = !isTownie;
    // Rank a group (or sub) by relevance to the current user — relevant first,
    // 'both' next, non-relevant last. Used to order sub-chips within a group.
    const audienceRank = aud => {
        // Default-marauder (2026-08-24): unset ranks like a Marauder
        // (was: unset → everything ties at 1, no relevance ordering).
        if (aud === 'both') return 1;
        if (aud === effectiveAffiliation) return 0;
        return 2;
    };
    // A group is "dimmed" for marauders when its audience is explicitly townie-
    // leaning (PM Events, Borough, etc.). Townies never dim. Now used to extract
    // dimmed groups into the Uncommon accordion, not to visually fade them
    // inside their natural section.
    const isGroupDimmed = (group) => {
        if (!isMarauder) return false;
        return !!(group && group.audience && group.audience !== 'both' && group.audience !== 'student');
    };
    // Use townie-specific label if user is townie and one is defined.
    const labelFor = (item) => (isTownie && item.townieLabel) ? item.townieLabel : item.label;
    // Display order: Events first (matches the nav), then Sports, then News.
    const sectionOrder = ['events', 'sports', 'news'];
    const orderedSections = sectionOrder
        .map(k => [k, feedSections[k]])
        .filter(([, v]) => v)
        .concat(Object.entries(feedSections).filter(([k]) => !sectionOrder.includes(k)));

    // Accordion + group rendering helpers — closure-scoped so they share
    // access to `current`, `effectiveAffiliation`, `isMarauder`, `labelFor`.
    const groupHasFavs = (g) => {
        if (g.linkedIds && Array.isArray(g.linkedIds)) {
            return g.linkedIds.some(id => current.includes(id));
        }
        if (g.headingStyle) {
            const allIds = [
                ...((g.subs || []).map(s => s.id)),
                ...((g.composites || []).flatMap(c => [
                    ...(c.linkedIds || []),
                    ...((c.subSports || []).map(s => s.id))
                ])),
                ...((g.subgroups || []).flatMap(sg => [
                    sg.masterId,
                    ...((sg.children || []).map(c => c.id))
                ]))
            ];
            return allIds.some(id => current.includes(id));
        }
        return (g.subs || []).some(s => current.includes(s.id));
    };
    const anyFavsIn = (groupEntries) => groupEntries.some(([, g]) => groupHasFavs(g));

    // Render one group block (label + checkboxes + sub-chips). Extracted so
    // both the per-section render AND the Uncommon bucket can reuse it.
    const renderGroupBlock = (key, group) => {
        // Composite group: a single togglable checkbox that maps to multiple
        // underlying pref IDs. Used by the townie picker to collapse e.g.
        // mu-arts + clubs-arts into one "MU Arts & Performance" item.
        // Checked state = "any linked ID is currently in feedPrefs".
        if (group.linkedIds && Array.isArray(group.linkedIds)) {
            const linkedIds = group.linkedIds;
            const isChecked = linkedIds.some(id => current.includes(id));
            return `<div style="margin-bottom:8px;">
                <label class="feed-pill${isChecked?' is-checked':''}">
                    <input type="checkbox" class="feed-sub" data-linked-ids="${linkedIds.join(',')}" ${isChecked?'checked':''} onchange="updateCompositeSub(this)">
                    <span>${group.icon} ${labelFor(group)}</span>
                </label>
            </div>`;
        }

        // Heading-style group: renders as an institutional cluster header
        // ("Penn Manor", "Millersville University", "Other") with its own
        // master checkbox attached. Children below can be either traditional
        // subs (granular pref-id chips) or composites (linkedIds aggregated
        // into chips). Master checkbox toggles every underlying pref ID
        // across both child types.
        if (group.headingStyle) {
            const subs = group.subs || [];
            const composites = group.composites || [];
            const subgroups = group.subgroups || [];
            // Marauder-only Uncommon groups get the three-state selector and
            // per-chip 👁 Show toggles (2026-08-03).
            // 2026-11-13 (Follow vs See): ⚙️ is follow-only — no 👁, no Hidden/Show/★ selector.
            // Seeing without following lives on each page (Events bar ＋, Sports "+ Comets",
            // News "＋ Local news"); Save writes no Show bits, so stored choices stand.
            const segGroup = false;
            // Collect ALL underlying IDs (subs + every composite's linkedIds
            // + subgroup masters + subgroup children) to determine master
            // state. Master is checked when every underlying ID is in current.
            const allIds = [
                ...subs.map(s => s.id),
                ...composites.flatMap(c => [
                    ...(c.linkedIds || []),
                    ...((c.subSports || []).map(s => s.id))
                ]),
                ...subgroups.flatMap(sg => [
                    sg.masterId,
                    ...((sg.children || []).map(c => c.id))
                ])
            ];
            const allChecked = allIds.length > 0 && allIds.every(id => current.includes(id));

            // Render subs and composites alike as chips (same shape as the
            // marauder picker) so heading-style groups look uniform.
            const subsHtml = subs.length ? `<div style="display:flex;flex-wrap:wrap;gap:6px;padding-left:14px;margin-top:6px;">
                ${subs.map(s => {
                    const eyeOn = segGroup && uncommonItemShown(key, s.id);
                    const eye = segGroup ? `<button type="button" class="uncommon-eye" data-group="${key}" data-pref-id="${s.id.replace(/"/g,'&quot;')}" data-shown="${eyeOn?'1':'0'}" aria-pressed="${eyeOn?'true':'false'}" onclick="toggleUncommonEye(event, this)" title="Show these events without following" style="border:1px solid ${eyeOn?'var(--navy)':'var(--border)'};background:${eyeOn?'var(--navy)':'transparent'};color:${eyeOn?'#fff':'var(--text-muted)'};border-radius:999px;font-size:0.68rem;line-height:1;padding:2px 6px;margin-left:4px;cursor:pointer;font-family:inherit;">👁</button>` : '';
                    return `<label class="feed-chip${current.includes(s.id)?' is-checked':''}"><input type="checkbox" class="feed-sub" data-group="${key}" value="${s.id}" ${current.includes(s.id)?'checked':''} onchange="updateFeedGroup('${key}')"> ${s.icon} ${labelFor(s)}${eye}</label>`;
                }).join('')}
            </div>` : '';

            const compositesHtml = composites.length ? `<div style="display:flex;flex-wrap:wrap;gap:6px;padding-left:14px;margin-top:6px;">
                ${composites.map(c => {
                    const cChecked = (c.linkedIds || []).some(id => current.includes(id));
                    // Optional sub-sports chips inside a composite (used for
                    // Club Sports). Rendered as chips right after the composite.
                    const subSports = c.subSports || [];
                    const subSportsHtml = subSports.map(s => `<label class="feed-chip-tiny${current.includes(s.id)?' is-checked':''}"><input type="checkbox" class="feed-sub" data-group="${key}" value="${s.id}" ${current.includes(s.id)?'checked':''} onchange="updateFeedGroup('${key}')"> ${s.icon} ${s.label}</label>`).join('');
                    return `<label class="feed-chip${cChecked?' is-checked':''}"><input type="checkbox" class="feed-sub" data-group="${key}" data-linked-ids="${(c.linkedIds||[]).join(',')}" ${cChecked?'checked':''} onchange="updateCompositeSub(this)"> ${c.icon} ${c.label}</label>${subSportsHtml}`;
                }).join('')}
            </div>` : '';

            // Subgroups: collapsible nested sections with their own master +
            // children. Used by MU GetInvolved for Club Sports and Greek Life
            // — each carries 19-21 chips that would overwhelm the picker if
            // always-expanded. Default collapsed; click row to expand. The
            // subgroup master toggles all children at once via toggleFeedSubgroup.
            const subgroupsHtml = subgroups.length ? `<div style="padding-left:14px;margin-top:10px;">
                ${subgroups.map(sg => {
                    const childIds = (sg.children || []).map(c => c.id);
                    const masterChecked = current.includes(sg.masterId);
                    const anyChildChecked = childIds.some(id => current.includes(id));
                    // Auto-expand if user has any sub-pref selected — they're
                    // working in this subgroup, so don't make them re-find it.
                    const startExpanded = anyChildChecked;
                    const sgKey = key + '__' + sg.key;
                    const chipsHtml = (sg.children || []).map(c =>
                        `<label style="display:flex;align-items:center;gap:4px;font-size:0.78rem;padding:4px 9px;border:1px solid var(--border);border-radius:var(--radius-sm);cursor:pointer;background:${current.includes(c.id)?'var(--gold-soft)':'var(--bg)'};"><input type="checkbox" class="feed-sub" data-group="${key}" data-subgroup="${sgKey}" value="${c.id.replace(/"/g,'&quot;')}" ${current.includes(c.id)?'checked':''} onchange="updateFeedSubgroup('${sgKey}')" style="accent-color:var(--gold);"> ${c.icon||''} ${c.label}</label>`
                    ).join('');
                    return `<div class="feed-subgroup" data-subgroup-key="${sgKey}" style="margin-bottom:8px;border:1px solid var(--border);border-radius:var(--radius-sm);overflow:hidden;">
                        <div class="feed-subgroup-header" style="display:flex;align-items:center;gap:8px;padding:8px 12px;background:${masterChecked||anyChildChecked?'var(--gold-soft)':'var(--bg)'};cursor:pointer;" onclick="toggleSubgroupCollapse(event, '${sgKey}')">
                            <input type="checkbox" class="feed-subgroup-master feed-sub" data-group="${key}" data-subgroup="${sgKey}" value="${sg.masterId}" ${masterChecked?'checked':''} onclick="event.stopPropagation()" onchange="toggleFeedSubgroup(this)" style="accent-color:var(--gold);">
                            <span style="flex:1;font-size:0.85rem;font-weight:700;">${sg.icon} ${sg.label}</span>
                            <span class="feed-subgroup-chevron" style="font-size:0.85rem;color:var(--text-muted);transition:transform 0.15s;${startExpanded?'transform:rotate(90deg);':''}">▸</span>
                        </div>
                        <div class="feed-subgroup-children" style="display:${startExpanded?'flex':'none'};flex-wrap:wrap;gap:6px;padding:10px 12px;background:var(--surface);border-top:1px solid var(--border);">${chipsHtml}</div>
                    </div>`;
                }).join('')}
            </div>` : '';

            // Club browser button — only on the GetInvolved (clubs) group.
            // Lives below the subgroups so it sits beneath Greek Life / Club
            // Sports as a "go deeper" affordance. The heading-style render
            // path lost this button when GetInvolved became heading-style;
            // restore it here.
            const clubBrowserHtml = key === 'clubs'
                ? '<div id="clubs-individual-wrap" style="padding-left:14px;margin-top:10px;"><button onclick="toggleClubBrowser()" class="btn btn-sm btn-outline" style="font-size:0.75rem;">📋 Browse Individual Clubs ▸</button><div id="clubs-individual-list" style="display:none;max-height:200px;overflow-y:auto;margin-top:8px;flex-wrap:wrap;gap:4px;"></div></div>'
                : '';

            // Uncommon three-state selector (marauder-only, source-mapped
            // groups): replaces the master checkbox with Hidden / Show /
            // ★ Faves. "Show" = see events without subscribing (push/iCal
            // untouched). Per-item since 2026-08-03: each chip carries its
            // own 👁 Show bit (pending in the chip's data-shown until Save);
            // the group control is a bulk set-all whose position is DERIVED —
            // ★ Faves when any chip is checked, Show when any 👁 is on, else
            // Hidden. Checking a chip while Hidden auto-moves the control
            // (the old unlock behavior, preserved). Initial styles baked at
            // render; refreshUncommonSeg re-derives on every interaction.
            const segSources = segGroup ? UNCOMMON_GROUP_SOURCES[key] : null;
            let headerHtml;
            if (segSources) {
                const pendingShown = subs.some(s => uncommonItemShown(key, s.id));
                const segState = groupHasFavs(group) ? 'fav' : (pendingShown ? 'show' : 'hidden');
                const segBtn = (state, text) => {
                    const on = segState === state;
                    return `<button type="button" data-state="${state}" onclick="setUncommonState('${key}','${state}')" style="font-size:0.7rem;padding:4px 9px;border:1px solid ${on?'var(--navy)':'var(--border)'};border-radius:999px;cursor:pointer;background:${on?'var(--navy)':'transparent'};color:${on?'#fff':'var(--text-muted)'};font-weight:${on?'700':'400'};font-family:inherit;white-space:nowrap;">${text}</button>`;
                };
                headerHtml = `<div class="feed-heading-label" style="display:flex;align-items:center;gap:8px;padding-bottom:6px;border-bottom:1px solid var(--border);">
                    <span class="feed-heading-text">${group.icon} ${labelFor(group)}</span>
                    <span class="uncommon-seg" data-uncommon-group="${key}" style="display:flex;gap:4px;margin-left:auto;">
                        ${segBtn('hidden','Hidden')}${segBtn('show','Show')}${segBtn('fav','★ Faves')}
                    </span>
                </div>`;
            } else {
                headerHtml = `<label class="feed-heading-label" style="display:flex;align-items:center;gap:8px;cursor:pointer;padding-bottom:6px;border-bottom:1px solid var(--border);">
                    <input type="checkbox" class="feed-group" data-group="${key}" ${allChecked?'checked':''} onchange="toggleFeedGroup(this)" style="accent-color:var(--gold);width:16px;height:16px;">
                    <span class="feed-heading-text">${group.icon} ${labelFor(group)}</span>
                </label>`;
            }
            return `<div class="feed-heading-group" style="margin-bottom:14px;">
                ${headerHtml}
                ${subsHtml}
                ${compositesHtml}
                ${subgroupsHtml}
                ${clubBrowserHtml}
            </div>`;
        }

        const visibleSubs = group.subs.filter(s => {
            if (!s.audience || s.audience === 'both') return true;
            return s.audience === effectiveAffiliation;
        });
        if (visibleSubs.length === 0) return '';

        const allIds = visibleSubs.map(s => s.id);
        const allChecked = allIds.every(id => current.includes(id));
        const groupDimmed = isMarauder && group.audience && group.audience !== 'both' && group.audience !== 'student';
        const groupClass = groupDimmed ? 'feed-group-dimmed' : '';
        const subs = visibleSubs.slice().sort((a, b) => audienceRank(a.audience || group.audience || 'both') - audienceRank(b.audience || group.audience || 'both'));

        return `<div class="${groupClass}" style="margin-bottom:12px;">
            <div style="display:flex;align-items:center;gap:8px;margin-bottom:6px;">
                <label style="font-size:0.88rem;font-weight:700;display:flex;align-items:center;gap:6px;cursor:pointer;">
                    <input type="checkbox" class="feed-group" data-group="${key}" ${allChecked?'checked':''} onchange="toggleFeedGroup(this)" style="accent-color:var(--gold);width:16px;height:16px;">
                    ${group.icon} ${labelFor(group)}
                </label>
            </div>
            <div style="display:flex;flex-wrap:wrap;gap:6px;padding-left:8px;">
                ${subs.map(s => {
                    const subAud = s.audience || group.audience || 'both';
                    const subDimmed = isMarauder && subAud !== 'both' && subAud !== 'student';
                    const subClass = subDimmed && !groupDimmed ? 'feed-group-dimmed' : '';
                    return `<label class="feed-chip${current.includes(s.id)?' is-checked':''}${subClass?' '+subClass:''}"><input type="checkbox" class="feed-sub" data-group="${key}" value="${s.id}" ${current.includes(s.id)?'checked':''} onchange="updateFeedGroup('${key}')"> ${s.icon} ${labelFor(s)}</label>`;
                }).join('')}
            </div>
            ${key === 'clubs' ? '<div id="clubs-individual-wrap" style="padding-left:8px;margin-top:8px;"><button onclick="toggleClubBrowser()" class="btn btn-sm btn-outline" style="font-size:0.75rem;">📋 Browse Individual Clubs ▸</button><div id="clubs-individual-list" style="display:none;max-height:200px;overflow-y:auto;margin-top:8px;display:none;flex-wrap:wrap;gap:4px;"></div></div>' : ''}
        </div>`;
    };

    // Render one accordion wrapper. `accent` is a left-border color preserving
    // the section color coding (navy/amber/border) from the old design.
    // `defaultOpen` controls initial expanded/collapsed state — we auto-expand
    // sections where the user already has favorites.
    const renderAccordion = (title, contentHtml, defaultOpen, subtitle, accent) => {
        const chevronStyle = defaultOpen ? 'transform:rotate(90deg);' : '';
        const contentStyle = defaultOpen ? '' : 'display:none;';
        const accentStyle = accent ? `border-left:4px solid ${accent};` : '';
        return `<div class="feed-accordion" data-open="${defaultOpen}" style="margin-bottom:10px;border:1px solid var(--border);${accentStyle}border-radius:var(--radius-sm);overflow:hidden;background:var(--surface);">
            <button type="button" onclick="toggleFeedAccordion(this)" style="width:100%;display:flex;justify-content:space-between;align-items:center;gap:12px;padding:12px 14px;background:var(--bg);border:none;cursor:pointer;font-family:inherit;text-align:left;">
                <span style="flex:1;font-size:0.95rem;font-weight:800;color:var(--text);">
                    ${title}
                    ${subtitle ? `<span style="display:block;font-size:0.72rem;font-weight:400;color:var(--text-muted);margin-top:2px;">${subtitle}</span>` : ''}
                </span>
                <span class="feed-accordion-chevron" style="font-size:0.85rem;color:var(--text-muted);transition:transform 0.2s;${chevronStyle}">▶</span>
            </button>
            <div class="feed-accordion-content" style="${contentStyle}padding:14px;border-top:1px solid var(--border);">
                ${contentHtml}
            </div>
        </div>`;
    };

    // Main sections render. For marauders, dimmed (townie-audience) groups
    // are extracted out of their sections into a single "Uncommon" bucket at
    // the bottom — much cleaner than the old "dimmed at bottom of each section"
    // approach, since now sections show ONLY marauder-relevant picks.
    let sectionsHtml = '';
    const uncommonGroups = []; // [[key, group]] gathered for marauders
    let offCampusBlock = '';   // 2026-11-13: Off-campus places → the Around Millersville accordion
    // Club sports (2026-11-13): for Marauders the GetInvolved "Club Sports" subgroup renders as
    // its own group under 🏆 Sports Favorites (same pref ids: clubs-sports + cs-*).
    const clubsDef = feedSections.events.groups.clubs || {};
    const clubSportsSg = (clubsDef.subgroups || []).find(sg => sg.key === 'clubsports');
    const clubSportsGroup = clubSportsSg ? {
        label: 'MU Club Sports', icon: '⚽', headingStyle: true, audience: 'student',
        subs: [{ id: clubSportsSg.masterId, label: 'All club sports', icon: '⚽' }].concat(clubSportsSg.children || [])
    } : null;

    for (const [secKey, section] of orderedSections) {
        // Townies use townieGroups when defined — a restructured shape with
        // composite groups and subgroup headings tailored to their UX needs.
        // Marauders always use the granular groups field.
        const sourceGroups = (isTownie && section.townieGroups) ? section.townieGroups : section.groups;
        const rawEntries = Object.entries(sourceGroups);

        let commonEntries;
        // (offCampusBlock is declared above the loop since 2026-11-13 — it renders in Around Millersville.)
        if (isMarauder) {
            commonEntries = [];
            for (const [gk, g] of rawEntries) {
                if (secKey === 'events' && gk === 'other') {
                    // OFF CAMPUS FAVORITES (2026-08-10): the Other family
                    // (VFW/Phantom/Community/Raney/Jack's) moves OUT of the
                    // Uncommon accordion into a collapsed subset row under the
                    // Other Events heading — Club Sports subgroup chrome, same
                    // toggleSubgroupCollapse. Same group key 'other' + same
                    // renderGroupBlock output, so the Hidden/Show/★ selector,
                    // per-chip 👁 bits (mapp_shown_sources), SOURCE_UNLOCK_IDS,
                    // and the event gate are all byte-identical — placement +
                    // label only. Auto-expands when any pref/👁 is already set.
                    // Townie picker untouched (townieGroups has its own 'other').
                    offCampusBlock = renderGroupBlock('other', Object.assign({}, g, { label: 'Off-campus places', icon: '🛣️' }));
                    continue;
                }
                if (secKey === 'events' && gk === 'otherevents') { commonEntries.push([gk, Object.assign({}, g, { label: 'Campus Spots', icon: '📍' })]); continue; }
                if (secKey === 'events' && gk === 'clubs' && clubSportsGroup) {
                    commonEntries.push([gk, Object.assign({}, g, { subgroups: (g.subgroups || []).filter(sg => sg.key !== 'clubsports') })]);
                    continue;
                }
                if (isGroupDimmed(g)) uncommonGroups.push([gk, g]);
                else commonEntries.push([gk, g]);
            }
        } else {
            commonEntries = rawEntries; // townies see everything in natural order
        }

        if (commonEntries.length === 0) continue;
        let groupHtml = commonEntries.map(([k, g]) => renderGroupBlock(k, g)
            + (isMarauder && k === 'clubs' && clubSportsGroup ? '<p style="margin:2px 0 12px 14px;font-size:0.74rem;color:var(--text-muted);">Looking for a club team — Club Volleyball, Ice Hockey, Rugby? Club sports live under 🏆 Sports Favorites.</p>' : '')
        ).filter(Boolean).join('');
        // 2026-11-13: MU club sports ride in Sports Favorites for Marauders.
        if (isMarauder && secKey === 'sports' && clubSportsGroup) {
            groupHtml += '<div id="feed-clubsports-anchor"></div>' + renderGroupBlock('clubsports', clubSportsGroup)
                + '<p style="margin:2px 0 6px 14px;font-size:0.74rem;color:var(--text-muted);">Every MU club team is here — Club Volleyball, Ice Hockey, Rugby and the rest. Following one also puts its games on the Sports page under 🎓 Clubs.</p>';
            commonEntries.push(['clubsports', clubSportsGroup]);   // so the accordion opens when a club team is followed
        }
        if (!groupHtml.trim()) continue;

        const defaultOpen = anyFavsIn(commonEntries);
        const accent = secKey === 'sports' ? 'var(--navy)' : secKey === 'events' ? '#b45309' : 'var(--border)';
        sectionsHtml += renderAccordion(section.title, groupHtml, defaultOpen, null, accent);
    }

    // Bottom "Uncommon for Marauders" accordion — consolidates all the
    // townie-audience groups (PM Sports, PM Events, Borough, VFW, Phantom
    // Power, Community News) that used to appear individually dimmed within
    // each section. One collapsible bucket keeps the modal compact while
    // still making these options discoverable for marauders who want to
    // opt into community content. The "enable if interested" nag that used
    // to sit next to each dimmed group label now lives in the bucket's
    // subtitle, so we drop the per-group repetition.
    // 🗺️ AROUND MILLERSVILLE (2026-11-13, Follow vs See): the Marauder's neighbors, folded at
    // the bottom — Off-campus places, Penn Manor events + sports, Borough, Manor, community
    // news. Follow-only; seeing without following lives on each page.
    if (isMarauder && (uncommonGroups.length > 0 || offCampusBlock)) {
        const uncommonHtml = offCampusBlock + uncommonGroups.map(([k, g]) => renderGroupBlock(k, g)).filter(Boolean).join('');
        const ocGroup = feedSections.events.groups.other;
        const defaultOpen = anyFavsIn(uncommonGroups) || (!!ocGroup && groupHasFavs(ocGroup));
        sectionsHtml += renderAccordion(
            '🗺️ Around Millersville',
            uncommonHtml,
            defaultOpen,
            'Off-campus places · Penn Manor · Borough · Manor Twp. Following puts them on your home page — to just look, use the Events bar ＋ or “+ Comets” on Sports.',
            '#9ca3af'  // muted gray accent to de-emphasize vs. the themed sections
        );
    }

    // Build individual clubs list from events data
    const clubCategoryTags = new Set(['Clubs/Orgs','MU','GetInvolved','Social','Service','Academic','Cultural','Club Sports','Religious','Professional','Arts','Media','Governance','Recreation','Activism','Greek Life','Honor Society','Meeting','Performance','Lecture or Speaker','Movie or Film','Sporting','Fundraising','GroupBusiness','CommunityService','Tabling','Spirituality','ThoughtfulLearning','Educational Program',"Men's","Women's"]);
    const clubNames = new Map();
    allEvents.forEach(e => {
        const tags = e.tags || [];
        if (!tags.includes('Clubs/Orgs')) return;
        tags.forEach(t => {
            if (!clubCategoryTags.has(t) && t.length > 2) clubNames.set(t, (clubNames.get(t)||0) + 1);
        });
    });
    const sortedClubs = [...clubNames.entries()].filter(([,c]) => c >= 2).sort((a,b) => a[0].localeCompare(b[0]));
    window._individualClubs = sortedClubs.map(([name]) => name);

    modal.innerHTML = `
        <button onclick="window.closeFeedModal()" style="position:absolute;top:12px;right:12px;background:none;border:none;font-size:1.2rem;cursor:pointer;color:var(--text-muted);z-index:2;">✕</button>
        <div style="margin-bottom:14px;">
            <h3 style="margin-bottom:4px;">⭐ Favorites</h3>
            <p style="font-size:0.8rem;color:var(--text-muted);">Follow teams, clubs and places. They get a ★, come first on the home page, and feed your calendar and daily push. To pick what the Events page shows, use the icon bar there.</p>
        </div>
        <!-- Mode selector band: plain Local / MU Student labels (with flavor) showing
             the current mode and letting users switch. Doubles as the first-run prompt
             for unset users (gold highlight + nudge copy). Switching while favorites
             exist pops a keep / start-fresh / cancel choice via pickAffiliation. -->
        <div style="margin-bottom:16px;padding:14px;border-radius:var(--radius-sm);border:${muAffiliation ? '1px solid var(--border)' : '2px solid var(--gold)'};background:${muAffiliation ? 'var(--bg)' : 'var(--gold-soft)'};">
            <div style="font-weight:700;font-size:0.9rem;margin-bottom:8px;">${muAffiliation ? "You're viewing as" : '👋 First — who are you?'}</div>
            <div style="display:flex;gap:8px;">
                <button onclick="window.pickAffiliation('townie')" class="btn btn-sm" style="flex:1;padding:11px 8px;font-size:0.88rem;font-weight:700;${muAffiliation === 'townie' ? 'background:var(--navy);color:#fff;border:1px solid var(--navy);' : 'background:transparent;color:var(--navy);border:1px solid var(--border);'}">🌳 Local</button>
                <button onclick="window.pickAffiliation('student')" class="btn btn-sm" style="flex:1;padding:11px 8px;font-size:0.88rem;font-weight:700;${muAffiliation === 'student' ? 'background:var(--navy);color:#fff;border:1px solid var(--navy);' : 'background:transparent;color:var(--navy);border:1px solid var(--border);'}">🏴‍☠️ MU Student</button>
            </div>
            <div style="font-size:0.76rem;color:var(--text-muted);margin-top:8px;">${muAffiliation ? 'Local shows community events & deals; MU Student adds campus life.' : 'Pick one to tailor your events, sports, and local listings — change it anytime.'}</div>
        </div>
        <!-- 2026-11-12: the 21+ drink-specials toggle moved to the Food page (renderFoodPage). -->
        <!-- You follow (2026-11-12): every current follow as a chip; ✕ is STAGED — it unchecks
             the matching box below and Save persists, exactly like unticking it by hand. -->
        <div id="feed-following" style="margin-bottom:16px;padding:12px 14px;border-radius:var(--radius-sm);border:1px solid var(--border);background:var(--bg);">
            <div style="font-weight:700;font-size:0.9rem;margin-bottom:6px;">You follow</div>
            <div id="feed-following-list"></div>
        </div>
        <div id="feed-options">${sectionsHtml}</div>
        <!-- Calendar subscription card. Lets the user grab a personalized iCal
             feed URL containing their current favorites. Sits between the
             favorites picker and the affiliation footer because subscribing
             is the natural next step after picking what they care about.
             The button saves prefs first via saveAndOpenCalendar() so users
             never get a calendar feed with stale prefs. -->
        <div style="margin-top:14px;padding:14px;border:1px solid var(--border);border-radius:var(--radius-sm);background:var(--bg);">
            <div style="font-size:0.92rem;font-weight:700;margin-bottom:4px;">📅 Add to Your Calendar</div>
            <div style="font-size:0.78rem;color:var(--text-muted);margin-bottom:10px;">Subscribe to a calendar feed of just your favorites. Auto-updates with new events.</div>
            <button onclick="window.saveAndOpenCalendar()" class="btn btn-sm btn-outline" style="width:100%;font-size:0.85rem;">🔗 Get my subscription URL</button>
        </div>
        <!-- Push notifications card. Daily 7am digest of events matching the
             user's feedPrefs. Same save-first guard as calendar — toggle handler
             persists current prefs before subscribing so the server stores
             accurate prefs from the start. Initial label/style is set from
             notificationStatus() because state varies (unsupported, denied,
             enabled, etc) and we want the toggle to reflect reality on open. -->
        <div id="notif-card" style="margin-top:10px;padding:14px;border:1px solid var(--border);border-radius:var(--radius-sm);background:var(--bg);">
            <div style="font-size:0.92rem;font-weight:700;margin-bottom:4px;">🔔 Daily Notifications</div>
            <div id="notif-card-desc" style="font-size:0.78rem;color:var(--text-muted);margin-bottom:10px;">Get a 7am morning summary of today's events from your favorites.</div>
            <button id="notif-card-btn" onclick="window.toggleNotifications(this)" class="btn btn-sm btn-outline" style="width:100%;font-size:0.85rem;"></button>
        </div>
        <!-- Sticky footer: Clear Favs (left, secondary) + Save (right, primary).
             Pinned so Save stays reachable without scrolling this tall modal on
             mobile. Negative margins bleed it to the modal edges. -->
        <div style="position:sticky;bottom:0;background:var(--surface);border-top:1px solid var(--border);margin:16px -28px -28px;padding:14px 28px;display:flex;gap:10px;z-index:1;">
            <button onclick="window.confirmClearFavs()" class="btn btn-sm btn-outline" style="flex:1;padding:11px 8px;font-size:0.82rem;white-space:nowrap;">Clear Favs</button>
            <button onclick="window.saveFeedFromModal();window.closeFeedModal();" class="btn btn-sm btn-ticket" style="flex:2;padding:11px 8px;font-size:0.9rem;white-space:nowrap;">💾 Save</button>
        </div>`;
    overlay.appendChild(modal);
    document.body.appendChild(overlay);
    // Live "You follow" strip (2026-11-13): built from the modal's own checkboxes and
    // rebuilt on every change inside the pickers, so it always shows what Save would write.
    if (typeof window.feedRefreshFollowing === 'function') {
        window.feedRefreshFollowing();
        const opts = document.getElementById('feed-options');
        if (opts) opts.addEventListener('change', () => window.feedRefreshFollowing());
    }
    // Render the notifications button with the right initial label/state.
    // Done after appendChild so the element is in the DOM and queryable.
    if (typeof window.refreshNotifButton === 'function') window.refreshNotifButton();
};

// Save current modal selections, then open the calendar subscription dialog.
// Wrapper for the "Get my subscription URL" button — without this, clicking
// the button before hitting Save uses stale localStorage prefs and the
// resulting iCal feed is wrong. Closing the modal here is intentional too;
// the calendar dialog opens its own modal on top.
window.saveAndOpenCalendar = function() {
    if (typeof saveFeedFromModal === 'function') saveFeedFromModal();
    const settingsModal = document.querySelector('div[style*="z-index:9999"]');
    if (settingsModal) settingsModal.remove();
    window.openCalendarSubscribe();
};

// Notification card button: state-aware. Reads notificationStatus(), wires
// the right action and label. Save-first guard inside the enable branch
// ensures the user's CURRENT modal selections are persisted before we
// hand them to the server, even if they haven't hit Save yet.
window.refreshNotifButton = function() {
    const btn = document.getElementById('notif-card-btn');
    const desc = document.getElementById('notif-card-desc');
    if (!btn || !desc) return;
    const status = window.notificationStatus();
    btn.disabled = false;
    btn.style.opacity = '1';
    btn.style.cursor = 'pointer';
    switch (status) {
        case 'enabled':
            btn.textContent = '🔕 Turn off notifications';
            desc.textContent = "You'll get a 7am morning summary of today's favorited events.";
            break;
        case 'disabled':
            btn.textContent = '🔔 Enable daily notifications';
            desc.textContent = "Get a 7am morning summary of today's events from your favorites.";
            break;
        case 'denied':
            btn.textContent = '🚫 Notifications blocked in browser';
            btn.disabled = true;
            btn.style.opacity = '0.6';
            btn.style.cursor = 'not-allowed';
            desc.innerHTML = "You blocked notifications. To re-enable, find Millersville.APP in your browser's site settings and allow notifications.";
            break;
        case 'ios-blocked':
            btn.textContent = '📱 Install app to enable notifications';
            desc.textContent = 'Notifications need the app installed to your home screen on iPhone/iPad.';
            break;
        case 'unsupported':
            btn.textContent = '⚠️ Not supported in this browser';
            btn.disabled = true;
            btn.style.opacity = '0.6';
            btn.style.cursor = 'not-allowed';
            desc.textContent = 'This browser doesn\'t support push notifications. Try Chrome, Firefox, or Safari.';
            break;
    }
};

// Click handler for the notification card button. Branches on the current
// status. Save-first happens here for the enable case so the user's modal
// selections (which may differ from saved feedPrefs if they haven't hit
// Save) get sent to the server with the new subscription.
window.toggleNotifications = async function(btn) {
    const status = window.notificationStatus();
    if (status === 'enabled') {
        btn.textContent = 'Turning off…';
        btn.disabled = true;
        await window.disableNotifications();
        window.refreshNotifButton();
        return;
    }
    if (status === 'disabled') {
        // Save current modal selections first — the user may have changed
        // checkboxes without hitting "Save" yet, and we want those reflected
        // in what we send to the server. saveFeedFromModal updates feedPrefs
        // in-place; enableNotifications then reads the fresh value.
        if (typeof saveFeedFromModal === 'function') saveFeedFromModal();
        btn.textContent = 'Enabling…';
        btn.disabled = true;
        const result = await window.enableNotifications();
        if (!result.ok) {
            // Restore the button and surface the failure inline.
            window.refreshNotifButton();
            const desc = document.getElementById('notif-card-desc');
            if (desc) {
                if (result.reason === 'permission-denied') {
                    desc.innerHTML = '<span style="color:var(--danger);">You denied permission. Re-enable in your browser site settings.</span>';
                } else if (result.reason === 'permission-default') {
                    desc.innerHTML = '<span style="color:var(--danger);">You closed the permission dialog. Click the button to try again.</span>';
                } else if (result.reason === 'ios-needs-install') {
                    // Already shown the install nudge modal; nothing more to say.
                } else {
                    desc.innerHTML = '<span style="color:var(--danger);">Couldn\'t enable notifications (' + (result.reason || 'unknown') + '). Try again later.</span>';
                }
            }
            return;
        }
        window.refreshNotifButton();
        return;
    }
    if (status === 'ios-blocked') {
        window.showIOSInstallNudge();
        return;
    }
    // 'denied' and 'unsupported' have disabled buttons already, shouldn't reach here.
};

// Calendar subscription modal — opened from the "Get my subscription URL"
// button inside the favorites settings modal. Builds a /events.ics URL
// containing the user's current favorites in the ?p= query string and
// shows three paths to subscribe:
//   1. webcal:// link — Apple Calendar / iOS / macOS / Outlook desktop
//      tap-to-subscribe. Strip https:// → webcal:// since calendar apps
//      treat that scheme as "subscribe to read-only calendar".
//   2. Google Calendar deep-link — pre-fills Google's "Add by URL" form.
//   3. Copy URL — universal fallback for any other client.
//
// Calendar apps re-fetch on their own schedule (typically every few hours),
// so subscribers get fresh events automatically once added.
//
// Note: the URL is stateless — favorites travel in the URL itself. If the
// user changes their favorites later, the existing subscription keeps the
// OLD favorites until they re-subscribe with a fresh URL. We surface this
// in the modal so it's not a surprise.
window.openCalendarSubscribe = function() {
    const favs = (feedPrefs && feedPrefs.length > 0) ? feedPrefs : [];

    const origin = window.location.origin;
    // Comma-joined CSV in ?p=. encodeURIComponent handles the colons in
    // "club:RUF" style prefs and any spaces in club tag names.
    const httpsUrl = favs.length > 0
        ? `${origin}/events.ics?p=${encodeURIComponent(favs.join(','))}`
        : `${origin}/events.ics`;
    // webcal:// triggers the OS-level "subscribe to calendar" handler on
    // Apple platforms and Outlook. Same URL path as https — the protocol
    // swap is what calendar apps key off of.
    const webcalUrl = httpsUrl.replace(/^https?:\/\//, 'webcal://');
    // Google Calendar's add-by-URL deep link. The cid parameter MUST use the
    // webcal:// scheme — passing https:// makes Google interpret it as a
    // one-shot import and fail with "unable to add calendar." webcal:// is
    // what triggers the actual subscription flow. (Counter-intuitively,
    // Google still fetches the feed over HTTPS internally; webcal:// is just
    // the cue to subscribe rather than import.) See Simon Willison's TIL on
    // ICS subscription URLs for the canonical reference.
    const gcalUrl = `https://calendar.google.com/calendar/u/0/r?cid=${encodeURIComponent(webcalUrl)}`;

    // Estimate how many events will appear in the subscription. Useful so
    // users can sanity-check before adding ("0 matches" → they probably
    // need to set more favorites first). Uses the same eventMatchesFeed
    // function the rendering uses, so the count matches reality.
    let countLabel;
    if (favs.length === 0) {
        countLabel = '<strong>No favorites set</strong> — your subscription will be empty. Pick some favorites above first.';
    } else if (Array.isArray(allEvents) && allEvents.length > 0) {
        const matches = allEvents.filter(e => eventMatchesFeed(e)).length;
        countLabel = matches > 0
            ? `<strong>${matches}</strong> upcoming event${matches === 1 ? '' : 's'} match your favorites.`
            : '0 events currently match your favorites — try adding more selections.';
    } else {
        countLabel = `Subscription will include events matching your ${favs.length} favorite${favs.length === 1 ? '' : 's'}.`;
    }

    const overlay = document.createElement('div');
    overlay.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;background:rgba(0,0,0,0.6);z-index:10000;display:flex;align-items:center;justify-content:center;padding:16px;';
    overlay.onclick = function(ev) { if (ev.target === overlay) overlay.remove(); };

    const modal = document.createElement('div');
    modal.style.cssText = 'background:var(--surface);border-radius:var(--radius);max-width:480px;width:100%;max-height:90vh;overflow-y:auto;padding:24px;position:relative;';
    modal.innerHTML = `
        <button onclick="this.closest('div[style*=fixed]').remove()" style="position:absolute;top:12px;right:12px;background:none;border:none;font-size:1.2rem;cursor:pointer;color:var(--text-muted);">✕</button>
        <h3 style="margin:0 0 4px;">📅 Subscribe to Your Calendar</h3>
        <p style="font-size:0.82rem;color:var(--text-muted);margin:0 0 14px;">${countLabel}</p>

        <div style="display:grid;gap:10px;margin-bottom:14px;">
            <a href="${escHtml(webcalUrl)}" class="btn btn-ticket" style="text-align:center;font-size:0.9rem;text-decoration:none;padding:12px;">
                📱 Apple Calendar / iOS / Outlook
            </a>
            <a href="${escHtml(gcalUrl)}" target="_blank" rel="noopener" class="btn btn-outline" style="text-align:center;font-size:0.9rem;text-decoration:none;padding:12px;">
                🟢 Google Calendar
            </a>
        </div>

        <div style="font-size:0.78rem;font-weight:700;margin-bottom:4px;">Or copy URL for any other app:</div>
        <div style="display:flex;gap:6px;margin-bottom:14px;">
            <input id="cal-url-input" type="text" readonly value="${escHtml(httpsUrl)}" onclick="this.select()" style="flex:1;padding:8px 10px;border:1px solid var(--border);border-radius:var(--radius-sm);font-family:monospace;font-size:0.72rem;background:var(--bg);color:var(--text);overflow:hidden;text-overflow:ellipsis;">
            <button onclick="window.copyCalendarUrl(this)" class="btn btn-sm btn-outline" style="font-size:0.78rem;white-space:nowrap;">Copy</button>
        </div>

        <p style="font-size:0.72rem;color:var(--text-muted);margin:0;line-height:1.5;">
            <strong>Note:</strong> If you change your favorites later, you'll need to re-subscribe with a new URL.
            Calendar apps refresh in the background every few hours.
        </p>
    `;
    overlay.appendChild(modal);
    document.body.appendChild(overlay);
};

// Clipboard copy helper for the calendar subscription URL. Tries the
// modern Clipboard API first (HTTPS, modern browsers), falls back to
// the legacy execCommand path (older browsers, non-secure contexts).
// The button's textContent flips to "✓ Copied" briefly as feedback.
window.copyCalendarUrl = function(btn) {
    const input = document.getElementById('cal-url-input');
    if (!input) return;
    const url = input.value;
    const done = () => {
        const orig = btn.textContent;
        btn.textContent = '✓ Copied';
        setTimeout(() => { btn.textContent = orig; }, 1500);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(url).then(done).catch(() => {
            input.select(); document.execCommand('copy'); done();
        });
    } else {
        input.select(); document.execCommand('copy'); done();
    }
};

// === Uncommon-source three-state selector (Hidden / Show / ★ Faves) ========
// Marauder-only control on source-mapped Uncommon groups (UNCOMMON_GROUP_SOURCES).
// "Show" = see events without subscribing — the middle ground between
// hidden-by-default and favoriting (which also drives push/iCal).
// Per-item since 2026-08-03: each chip carries its own 👁 Show toggle
// (pending in the chip's data-shown until Save); the group control is a bulk
// set-all over those bits. saveFeedFromModal persists per-item bits into
// shownSources / mapp_shown_sources on Save.
window.setUncommonState = function(key, state) {
    const seg = document.querySelector(`.uncommon-seg[data-uncommon-group="${key}"]`);
    if (!seg) return;
    if (state === 'fav') {
        // ★ Faves = the old master-checkbox check-all behavior.
        document.querySelectorAll(`.feed-sub[data-group="${key}"]`).forEach(cb => {
            cb.checked = true;
            const label = cb.closest('label');
            if (label) label.classList.add('is-checked');
        });
    } else {
        // Hidden and Show both clear the group's favorites (moving OFF
        // ★ Faves must uncheck chips — otherwise the derived state would
        // snap right back to fav); they differ in the per-item 👁 bits,
        // set-all here and then adjustable chip by chip.
        const on = state === 'show';
        document.querySelectorAll(`.uncommon-eye[data-group="${key}"]`).forEach(eye => {
            eye.dataset.shown = on ? '1' : '0';
            styleUncommonEye(eye);
        });
        document.querySelectorAll(`.feed-sub[data-group="${key}"]`).forEach(cb => {
            cb.checked = false;
            const label = cb.closest('label');
            if (label) label.classList.remove('is-checked');
        });
    }
    refreshUncommonSeg(key);
};
// Restyle a chip's 👁 toggle from its data-shown bit.
function styleUncommonEye(btn) {
    const on = btn.dataset.shown === '1';
    btn.style.background = on ? 'var(--navy)' : 'transparent';
    btn.style.color = on ? '#fff' : 'var(--text-muted)';
    btn.style.borderColor = on ? 'var(--navy)' : 'var(--border)';
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
}
// Per-chip 👁 Show toggle. Lives INSIDE the chip's <label> — preventDefault
// stops the label from also toggling its checkbox. Pending until Save.
window.toggleUncommonEye = function(ev, btn) {
    if (ev) { ev.preventDefault(); ev.stopPropagation(); }
    btn.dataset.shown = btn.dataset.shown === '1' ? '0' : '1';
    styleUncommonEye(btn);
    refreshUncommonSeg(btn.dataset.group);
};
// Re-derive a selector's active position: any checked chip = ★ Faves
// (derived, matching the SOURCE_UNLOCK_IDS unlock rule), else any lit 👁
// picks Show, else Hidden. No-ops for non-Uncommon groups.
function refreshUncommonSeg(key) {
    const seg = document.querySelector(`.uncommon-seg[data-uncommon-group="${key}"]`);
    if (!seg) return;
    const anyFav = [...document.querySelectorAll(`.feed-sub[data-group="${key}"]`)].some(cb => cb.checked);
    const anyShown = [...document.querySelectorAll(`.uncommon-eye[data-group="${key}"]`)].some(b => b.dataset.shown === '1');
    const state = anyFav ? 'fav' : (anyShown ? 'show' : 'hidden');
    seg.querySelectorAll('button').forEach(b => {
        if (b.classList.contains('uncommon-eye')) return;
        const on = b.dataset.state === state;
        b.style.background = on ? 'var(--navy)' : 'transparent';
        b.style.color = on ? '#fff' : 'var(--text-muted)';
        b.style.borderColor = on ? 'var(--navy)' : 'var(--border)';
        b.style.fontWeight = on ? '700' : '400';
    });
}

window.toggleFeedGroup = function(groupCb) {
    const group = groupCb.dataset.group;
    const checked = groupCb.checked;
    document.querySelectorAll(`.feed-sub[data-group="${group}"]`).forEach(cb => {
        cb.checked = checked;
        const label = cb.closest('label');
        if (label) label.classList.toggle('is-checked', checked);
    });
};

// Expand/collapse a feed-settings accordion. data-open is the source of truth
// for the state — we mirror it into inline display + chevron rotation on each
// toggle so CSS is simple and no animation library is needed.
window.toggleFeedAccordion = function(btn) {
    const accordion = btn.closest('.feed-accordion');
    if (!accordion) return;
    const content = accordion.querySelector('.feed-accordion-content');
    const chevron = accordion.querySelector('.feed-accordion-chevron');
    const isOpen = accordion.dataset.open === 'true';
    if (isOpen) {
        content.style.display = 'none';
        if (chevron) chevron.style.transform = '';
        accordion.dataset.open = 'false';
    } else {
        content.style.display = '';
        if (chevron) chevron.style.transform = 'rotate(90deg)';
        accordion.dataset.open = 'true';
    }
};

// Open 🏆 Sports Favorites and scroll to the MU Club Sports group (club-browser pointer, 2026-11-13).
window.feedJumpToClubSports = function() {
    const anchor = document.getElementById('feed-clubsports-anchor');
    if (!anchor) return;
    const acc = anchor.closest('.feed-accordion');
    if (acc && acc.getAttribute('data-open') !== 'true') {
        const btn = acc.querySelector('button');
        if (btn && typeof window.toggleFeedAccordion === 'function') window.toggleFeedAccordion(btn);
    }
    anchor.scrollIntoView({ behavior: 'smooth', block: 'start' });
};
window.toggleClubBrowser = function() {
    const list = document.getElementById('clubs-individual-list');
    if (!list) return;
    const isHidden = list.style.display === 'none';
    if (!isHidden) { list.style.display = 'none'; return; }

    // Prefer the full directory from clubs.json; fall back to events-derived list if unavailable
    const directory = (allClubsDirectory && allClubsDirectory.length > 0)
        ? allClubsDirectory
        : (window._individualClubs || []).map(n => ({ name: n, category: '', categories: [] }));

    // Render search input + major dropdown + scrollable list. The major
    // dropdown is populated once the mapping JSON loads (lazy fetch); the
    // search input is always available even if the mapping fails.
    list.style.display = 'block';
    list.style.flexWrap = 'initial';
    list.style.maxHeight = '380px';
    list.innerHTML = `
        <div id="major-filter-row" style="margin-bottom:8px;display:none;">
            <select id="major-filter-select" style="width:100%;padding:8px 10px;border:1px solid var(--border);border-radius:var(--radius-sm);font-family:inherit;font-size:0.85rem;background:var(--surface);box-sizing:border-box;cursor:pointer;">
                <option value="">— Show all majors —</option>
            </select>
        </div>
        <input id="club-search-input" type="text" placeholder="Search ${directory.length} MU organizations..." style="width:100%;padding:8px 10px;border:1px solid var(--border);border-radius:var(--radius-sm);font-family:inherit;font-size:0.85rem;margin-bottom:8px;box-sizing:border-box;">
        <div id="club-search-results" style="display:flex;flex-wrap:wrap;gap:4px;max-height:260px;overflow-y:auto;"></div>`;

    const input = document.getElementById('club-search-input');
    const results = document.getElementById('club-search-results');
    const majorRow = document.getElementById('major-filter-row');
    const majorSelect = document.getElementById('major-filter-select');

    // Currently selected major spec (object from mapping JSON), or null for "all".
    let selectedMajor = null;

    function renderList(query) {
        const q = (query || '').trim().toLowerCase();
        const current = feedPrefs || [];
        // Filter pipeline: major filter narrows first (if active), then text
        // search refines. This is the most user-intuitive ordering — picking
        // a major sets a context, typing within it narrows further.
        let orgs = directory;
        if (selectedMajor) {
            orgs = orgs.filter(o => clubMatchesMajor(o, selectedMajor));
        }
        if (q) {
            orgs = orgs.filter(o => o.name.toLowerCase().includes(q) || (o.category || '').toLowerCase().includes(q));
        }
        if (!q && !selectedMajor) {
            // Default sort: favorited first, then alphabetical. Top 60 only.
            orgs = orgs.slice().sort((a, b) => {
                const af = current.includes('club:' + a.name) ? 0 : 1;
                const bf = current.includes('club:' + b.name) ? 0 : 1;
                if (af !== bf) return af - bf;
                return a.name.localeCompare(b.name);
            });
            if (orgs.length > 60) orgs = orgs.slice(0, 60);
        } else if (selectedMajor) {
            // When filtering by major, sort favorited first then alphabetical.
            // No 60-cap since major filtering naturally narrows the list.
            orgs = orgs.slice().sort((a, b) => {
                const af = current.includes('club:' + a.name) ? 0 : 1;
                const bf = current.includes('club:' + b.name) ? 0 : 1;
                if (af !== bf) return af - bf;
                return a.name.localeCompare(b.name);
            });
        }
        const totalInDir = directory.length;
        // Status row at top of results — communicates filter state to user.
        let showingInfo = '';
        // 2026-11-13: club SPORTS live in Sports Favorites — point a sports search there.
        const sportWord = q && (q.match(/volleyball|soccer|basketball|rugby|lacrosse|hockey|baseball|softball|ultimate|frisbee|tennis|wrestling|swim|track|cheer|club sport/) || [])[0];
        const sportHint = sportWord && document.getElementById('feed-clubsports-anchor')
            ? `<div style="font-size:0.78rem;background:var(--gold-soft);border:1px solid var(--gold);border-radius:var(--radius-sm);padding:7px 10px;margin-bottom:8px;">Club ${escHtml(sportWord.charAt(0).toUpperCase() + sportWord.slice(1))} is a club team — <a href="#" onclick="event.preventDefault();feedJumpToClubSports()" style="color:var(--navy);font-weight:700;">find it under 🏆 Sports Favorites →</a></div>`
            : '';
        if (selectedMajor && q) {
            showingInfo = `<div style="font-size:0.72rem;color:var(--text-muted);margin-bottom:6px;">${orgs.length} clubs for ${selectedMajor.displayName || selectedMajor.name} matching "${q}"</div>`;
        } else if (selectedMajor) {
            showingInfo = `<div style="font-size:0.72rem;color:var(--text-muted);margin-bottom:6px;">${orgs.length} clubs related to ${selectedMajor.displayName || selectedMajor.name}</div>`;
        } else if (q) {
            showingInfo = `<div style="font-size:0.72rem;color:var(--text-muted);margin-bottom:6px;">${orgs.length} of ${totalInDir} match "${q}"</div>`;
        } else if (totalInDir > 60) {
            showingInfo = `<div style="font-size:0.72rem;color:var(--text-muted);margin-bottom:6px;">Showing 60 of ${totalInDir} — type to search or pick your major above</div>`;
        }
        showingInfo = sportHint + showingInfo;
        if (orgs.length === 0) {
            // Different empty-state message depending on what filters are active.
            const reason = selectedMajor
                ? `No clubs in our directory matched "${selectedMajor.displayName || selectedMajor.name}". <a href="#" onclick="event.preventDefault();document.getElementById('major-filter-select').value='';document.getElementById('major-filter-select').dispatchEvent(new Event('change'));" style="color:var(--navy);">Show all clubs</a>`
                : 'No organizations match.';
            results.innerHTML = showingInfo + `<div style="padding:16px;text-align:center;color:var(--text-muted);font-size:0.85rem;">${reason}</div>`;
            return;
        }
        results.innerHTML = showingInfo + orgs.map(o => {
            const val = 'club:' + o.name;
            const checked = current.includes(val);
            const escapedName = o.name.replace(/"/g, '&quot;');
            return `<label class="feed-chip-tiny feed-chip-club${checked?' is-checked':''}"><input type="checkbox" class="feed-club" value="${val}" ${checked?'checked':''} onchange="this.closest('label').classList.toggle('is-checked', this.checked)"> ${escapedName}</label>`;
        }).join('');
    }

    input.addEventListener('input', () => renderList(input.value));
    majorSelect.addEventListener('change', () => {
        const idx = majorSelect.value;
        selectedMajor = (idx === '' || !majorClubsMapping) ? null : majorClubsMapping.majors[parseInt(idx)];
        renderList(input.value);
    });

    // Populate the major dropdown asynchronously. If load fails or returns
    // empty, the row stays hidden and the rest of the UI works unaffected.
    loadMajorClubsMapping().then(mapping => {
        if (!mapping || !mapping.majors || mapping.majors.length === 0) return;
        // Append major options. Use index as value so we can reference the
        // full spec object (with keywords + categories) on selection.
        const opts = mapping.majors.map((m, i) =>
            `<option value="${i}">${m.displayName || m.name}</option>`
        ).join('');
        majorSelect.insertAdjacentHTML('beforeend', opts);
        majorRow.style.display = 'block';

        // Diagnostic: log any mapping that produces 0 matches against the
        // current directory. Helps us spot dead/misaligned mappings without
        // needing a separate eval pass. Logs once per session.
        if (!window._majorMappingDiagnosticLogged) {
            window._majorMappingDiagnosticLogged = true;
            const empties = mapping.majors
                .filter(m => directory.filter(c => clubMatchesMajor(c, m)).length === 0)
                .map(m => m.displayName || m.name);
            if (empties.length > 0) {
                console.log(`[major-mapping] ${empties.length} of ${mapping.majors.length} majors produced 0 matches against ${directory.length}-club directory:`, empties);
            } else {
                console.log(`[major-mapping] all ${mapping.majors.length} majors produced ≥1 match against ${directory.length}-club directory.`);
            }
        }
    });

    renderList('');
};

window.updateFeedGroup = function(group) {
    const subs = document.querySelectorAll(`.feed-sub[data-group="${group}"]`);
    const groupCb = document.querySelector(`.feed-group[data-group="${group}"]`);
    if (groupCb) groupCb.checked = [...subs].every(s => s.checked);
    subs.forEach(cb => {
        const label = cb.closest('label');
        if (label) label.classList.toggle('is-checked', cb.checked);
    });
    // Uncommon groups render a three-state selector instead of a master
    // checkbox — re-derive its position (a checked chip = ★ Faves).
    if (typeof refreshUncommonSeg === 'function') refreshUncommonSeg(group);
};

// Subgroup toggle handlers. Subgroups are collapsible nested sections inside
// heading-style groups (Club Sports, Greek Life under MU GetInvolved). Each
// has: a master checkbox (toggles all children), a row that expands/collapses
// to reveal child chips, and a parent-state ripple back up to the group's
// master.

// Click on the subgroup row (anywhere except the master checkbox) toggles
// the chips panel. Stop propagation on the master so checking it doesn't also
// collapse/expand the panel.
window.toggleSubgroupCollapse = function(evt, sgKey) {
    // If the click originated on the master checkbox, ignore (its onclick
    // already stopped propagation). Belt and suspenders.
    if (evt && evt.target && evt.target.classList && evt.target.classList.contains('feed-subgroup-master')) return;
    const sg = document.querySelector(`.feed-subgroup[data-subgroup-key="${sgKey}"]`);
    if (!sg) return;
    const panel = sg.querySelector('.feed-subgroup-children');
    const chevron = sg.querySelector('.feed-subgroup-chevron');
    if (!panel) return;
    const isOpen = panel.style.display !== 'none';
    panel.style.display = isOpen ? 'none' : 'flex';
    if (chevron) chevron.style.transform = isOpen ? '' : 'rotate(90deg)';
};

// Master checkbox toggled — set ALL children to match. Also flip the row
// background (gold-soft when any state is "on", default otherwise) and
// re-sync the parent group's master state via updateFeedGroup.
window.toggleFeedSubgroup = function(masterCb) {
    const sgKey = masterCb.dataset.subgroup;
    const groupKey = masterCb.dataset.group;
    const checked = masterCb.checked;
    const sg = document.querySelector(`.feed-subgroup[data-subgroup-key="${sgKey}"]`);
    if (!sg) return;
    sg.querySelectorAll(`.feed-sub[data-subgroup="${sgKey}"]:not(.feed-subgroup-master)`).forEach(cb => {
        cb.checked = checked;
        const label = cb.closest('label');
        if (label) label.classList.toggle('is-checked', checked);
    });
    const header = sg.querySelector('.feed-subgroup-header');
    if (header) header.classList.toggle('is-active', checked);
    if (groupKey && typeof updateFeedGroup === 'function') updateFeedGroup(groupKey);
};

// Individual child toggled — re-sync the subgroup master (checked when every
// child is checked, unchecked otherwise) and the parent group's master.
window.updateFeedSubgroup = function(sgKey) {
    const sg = document.querySelector(`.feed-subgroup[data-subgroup-key="${sgKey}"]`);
    if (!sg) return;
    const children = [...sg.querySelectorAll(`.feed-sub[data-subgroup="${sgKey}"]:not(.feed-subgroup-master)`)];
    const master = sg.querySelector('.feed-subgroup-master');
    const allChecked = children.length > 0 && children.every(c => c.checked);
    const anyChecked = children.some(c => c.checked);
    if (master) master.checked = allChecked;
    // Update each child's own check state class — updateFeedGroup won't reach them
    children.forEach(c => {
        const label = c.closest('label');
        if (label) label.classList.toggle('is-checked', c.checked);
    });
    const header = sg.querySelector('.feed-subgroup-header');
    if (header) header.classList.toggle('is-active', allChecked || anyChecked);
    // Cascade up to parent group master via the data-group attribute
    const groupKey = master && master.dataset.group;
    if (groupKey && typeof updateFeedGroup === 'function') updateFeedGroup(groupKey);
};

// You-follow ✕ (2026-11-12): staged removal — uncheck the box that carries this pref id
// (a sub, a composite that links it, or a club), refresh its group master, drop the chip.
// Save then persists the modal as it stands; Cancel/✕ leaves everything untouched.
// Rebuild the "You follow" strip from the modal's checkboxes (staged state, not feedPrefs):
// checked .feed-sub values, each checked composite's data-linked-ids, checked .feed-club
// values — the same reading saveFeedFromModal does — deduped in DOM order (2026-11-13).
window.feedRefreshFollowing = function() {
    const list = document.getElementById('feed-following-list');
    if (!list) return;
    const ids = [];
    const push = id => { if (id && ids.indexOf(id) === -1) ids.push(id); };
    document.querySelectorAll('#feed-options .feed-sub:checked, #feed-options .feed-club:checked').forEach(cb => {
        if (cb.dataset && cb.dataset.linkedIds) cb.dataset.linkedIds.split(',').map(s => s.trim()).filter(Boolean).forEach(push);
        else if (cb.value) push(cb.value);
    });
    const label = id => resolvePrefLabel(id).replace(/^\S+\s+/, m => /^[A-Za-z0-9]/.test(m) ? m : '');
    list.innerHTML = ids.length
        ? `<div style="display:flex;flex-wrap:wrap;gap:6px;">${ids.map(id => `<span class="feed-following-chip" data-pref="${id.replace(/"/g, '&quot;')}" style="display:inline-flex;align-items:center;gap:4px;background:var(--surface);border:1px solid var(--border);border-radius:999px;padding:3px 6px 3px 9px;font-size:0.78rem;font-weight:600;">★ ${label(id)}<button type="button" onclick="window.feedUnstage(this)" aria-label="Unfollow" style="border:0;background:transparent;color:var(--text-muted);font:inherit;font-size:0.7rem;padding:0 2px;cursor:pointer;">✕</button></span>`).join('')}</div>`
        : `<div style="font-size:0.78rem;color:var(--text-muted);">Nothing yet — tick something below, or tap ☆ on a team, place or club page. 💾 Save keeps it.</div>`;
};
window.feedUnstage = function(btn) {
    const chip = btn && btn.closest('.feed-following-chip');
    const id = chip && chip.getAttribute('data-pref');
    if (!id) return;
    const esc = (typeof CSS !== 'undefined' && CSS.escape) ? CSS.escape(id) : id.replace(/["\\]/g, '\\$&');
    let hit = false;
    document.querySelectorAll(`.feed-sub[value="${esc}"]:checked, .feed-club[value="${esc}"]:checked`).forEach(cb => {
        cb.checked = false; hit = true;
        const lbl = cb.closest('label'); if (lbl) lbl.classList.remove('is-checked');
        if (cb.dataset.group && typeof updateFeedGroup === 'function') updateFeedGroup(cb.dataset.group);
    });
    if (!hit) {
        document.querySelectorAll('.feed-sub[data-linked-ids]:checked').forEach(cb => {
            if ((cb.dataset.linkedIds || '').split(',').map(s => s.trim()).includes(id)) {
                cb.checked = false; hit = true;
                const lbl = cb.closest('label'); if (lbl) lbl.classList.remove('is-checked');
                if (cb.dataset.group && typeof updateFeedGroup === 'function') updateFeedGroup(cb.dataset.group);
            }
        });
    }
    window.feedRefreshFollowing();   // the strip re-reads the checkboxes (2026-11-13)
};
window.saveFeedFromModal = function() {
    // Persist the Uncommon "Show events" selections first (their own key, not
    // part of feedPrefs — survives Clear Favs). Per-item since 2026-08-03:
    // each chip's 👁 bit writes its own shownSources key — the mapped source
    // key for 1:1 chips, the pref id itself for finer-than-source chips (PM
    // sports, PM events). Runs before the empty-prefs early return below so
    // Show survives a fav wipe. Townie modals render no 👁s and leave
    // shownSources untouched (same as before).
    document.querySelectorAll('.uncommon-eye').forEach(eye => {
        const k = shownKeyForItem(eye.dataset.prefId);
        if (eye.dataset.shown === '1') shownSources.add(k); else shownSources.delete(k);
    });
    // Legacy whole-source Show keys migrate to per-item bits: render seeded
    // them into every chip's 👁 (uncommonItemShown), so once a group's 👁s
    // were present in this modal the group key itself is dropped.
    if (document.querySelector('.uncommon-eye[data-group="pm"]')) shownSources.delete('SP_PM');
    if (document.querySelector('.uncommon-eye[data-group="pmev"]')) shownSources.delete('PM');
    saveShownSources();
    // Composite subs (data-linked-ids) expand to multiple pref IDs; standard
    // subs use their single .value. De-duplicate via a Set since composites
    // could overlap with each other's linked IDs in theory.
    const seen = new Set();
    const selected = [];
    [...document.querySelectorAll('.feed-sub:checked')].forEach(cb => {
        if (cb.dataset.linkedIds) {
            cb.dataset.linkedIds.split(',').forEach(id => {
                const trimmed = id.trim();
                if (trimmed && !seen.has(trimmed)) {
                    seen.add(trimmed);
                    selected.push(trimmed);
                }
            });
        } else if (cb.value) {
            if (!seen.has(cb.value)) {
                seen.add(cb.value);
                selected.push(cb.value);
            }
        }
    });
    // Also capture individual club selections
    const clubSelections = [...document.querySelectorAll('.feed-club:checked')].map(cb => cb.value);
    const allPrefs = [...selected, ...clubSelections];
    if (allPrefs.length === 0) { clearFeedPrefs(); return; }
    saveFeedPrefs(allPrefs);
    renderHomeFeed();
    renderEvents(); renderSports(); renderNewsUI();
    // Pill visibility can change on save (Show/favorite reveals a source's
    // pill; clearing hides it) — the render fns don't touch pill display.
    updateEventsUI(); updateSportsUI();
};

// Visual feedback when a composite sub (linkedIds checkbox) is toggled.
// Reflects the same gold-border/soft-background pattern used by other
// favorited UI elements so the state is unmistakable.
window.updateCompositeSub = function(cb) {
    const label = cb.closest('label');
    if (!label) return;
    label.classList.toggle('is-checked', cb.checked);
    // If this composite belongs to a heading-style group (data-group present),
    // re-sync the master checkbox state — checked when every sibling sub
    // (chips + composites) is checked.
    if (cb.dataset.group) {
        const groupKey = cb.dataset.group;
        const siblingSubs = document.querySelectorAll(`.feed-sub[data-group="${groupKey}"]`);
        const masterCb = document.querySelector(`.feed-group[data-group="${groupKey}"]`);
        if (masterCb && siblingSubs.length > 0) {
            masterCb.checked = [...siblingSubs].every(s => s.checked);
        }
    }
};

window.clearFeedPrefs = function() {
    localStorage.removeItem(FEED_KEY);
    feedPrefs = null;
    setFeedDotVisible(false);
    if (typeof window.resendNotificationPrefs === 'function') window.resendNotificationPrefs().catch(() => {});
    renderHomeFeed();
    renderEvents(); renderSports(); renderNewsUI();
    // Unfavoriting can hide source pills — refresh them (latent staleness
    // fixed alongside the 2026-07-27 Show-events work). shownSources is
    // deliberately untouched: Show opt-ins survive Clear Favs.
    updateEventsUI(); updateSportsUI();
};

// Clear just the favorites list but keep the Marauder/Townie affiliation
window.clearFavoritesOnly = function() {
    localStorage.removeItem(FEED_KEY);
    feedPrefs = null;
    setFeedDotVisible(false);
    if (typeof window.resendNotificationPrefs === 'function') window.resendNotificationPrefs().catch(() => {});
    renderHomeFeed();
    renderEvents(); renderSports(); renderNewsUI();
};

// Reset everything: favorites AND affiliation (back to unset — renders as
// Marauder under the default-marauder policy). The first-run identity gate
// re-fires immediately (2026-09-16) — identity is mandatory, so "unset" is
// never a resting state the user sits in. Also the demo path for the gate
// (the old URL demo param is retired).
window.resetEverything = function() {
    localStorage.removeItem(FEED_KEY);
    localStorage.removeItem(AFFILIATION_KEY);
    feedPrefs = null;
    muAffiliation = null;
    setFeedDotVisible(false);
    renderHomeFeed();
    renderEvents(); renderSports(); renderNewsUI();
    applyAdvertiseGate(); // affiliation back to unset — nav-advertise reappears
    try { maybeShowWelcomeGate(); } catch (_) {}
};

function renderHomeFeed() {
    const hasFeed = feedPrefs && feedPrefs.length > 0;
    const feedCta = document.getElementById('home-feed-cta');
    if (feedCta) feedCta.style.display = hasFeed ? 'none' : 'block';
    // (Welcome banner retired 2026-08-26 — the #home-feed-cta box above is
    // now the sole no-feed CTA; identity lives in the gear's mode band.)
    renderHomeUI();
}
// Day navigator on the home page. Selected day persists only for the current
// view session — refresh always lands on today.
// Tracks whether a slide animation is in progress so we can skip animating
// when the user fires off rapid-fire arrow presses or swipes — without this
// guard, multiple in-flight animations stack and produce visible jitter.
let homeSlideAnimating = false;

window.shiftHomeDay = function(direction) {
    if (!homeViewDate) homeViewDate = todayMidnight();
    const d = new Date(homeViewDate);
    d.setDate(d.getDate() + direction);
    // Bound the navigator: 30 days back (older events have rolled off the
    // scrape window), 60 days forward (matches scrape horizon). Beyond those,
    // every day would be empty and that's just confusing UX.
    const today = todayMidnight();
    const minDate = new Date(today); minDate.setDate(minDate.getDate() - 30);
    const maxDate = new Date(today); maxDate.setDate(maxDate.getDate() + 60);
    if (d < minDate || d > maxDate) return;

    const timeline = document.getElementById('home-timeline');
    const reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    // Skip animation if (a) user prefers reduced motion, (b) we're already
    // animating (rapid-fire arrow press), or (c) timeline element is missing.
    // In any of those cases, fall back to instant re-render.
    if (reduceMotion || homeSlideAnimating || !timeline) {
        homeViewDate = d;
        renderHomeUI();
        return;
    }

    // Capture outgoing HTML, then advance state and produce incoming HTML.
    // We render the new HTML by temporarily setting homeViewDate, calling
    // renderHomeUI which writes to the live timeline element, capturing the
    // result, then orchestrating the slide. This means there's a brief moment
    // where the live timeline holds the NEW content before we wrap it — but
    // the wrapper happens synchronously in the same JS frame, so the user
    // doesn't see that intermediate state.
    const outgoingHTML = timeline.innerHTML;
    const outgoingHeight = timeline.offsetHeight;

    homeViewDate = d;
    renderHomeUI();
    const incomingHTML = timeline.innerHTML;

    runHomeSlide(timeline, outgoingHTML, incomingHTML, outgoingHeight, direction);
};

function runHomeSlide(timeline, outgoingHTML, incomingHTML, outgoingHeight, direction) {
    homeSlideAnimating = true;
    // Build a slide track: a flex row containing two panels side by side.
    // The track is wider than the timeline (each panel = 100% of timeline
    // width), and we translate it to reveal the incoming panel.
    // direction > 0 (forward): incoming on the right, slide left to reveal
    // direction < 0 (backward): incoming on the left, slide right to reveal
    const forward = direction > 0;
    const trackInitialOffset = forward ? '0' : '-50%';
    const trackFinalOffset = forward ? '-50%' : '0';
    const leftPanelHTML = forward ? outgoingHTML : incomingHTML;
    const rightPanelHTML = forward ? incomingHTML : outgoingHTML;

    timeline.innerHTML = `
        <div class="home-slide-track" style="transform: translateX(${trackInitialOffset});">
            <div class="home-slide-panel">${leftPanelHTML}</div>
            <div class="home-slide-panel">${rightPanelHTML}</div>
        </div>
    `;
    // Lock height during animation so the page doesn't jump if outgoing
    // and incoming panels have very different content heights.
    timeline.style.minHeight = outgoingHeight + 'px';
    timeline.style.overflow = 'hidden';

    // Force a reflow so the browser commits the initial transform before
    // we apply the transition + final transform. Without this, the browser
    // can collapse both transforms into a single instant jump.
    const track = timeline.querySelector('.home-slide-track');
    void track.offsetWidth;
    track.style.transition = 'transform 250ms ease-out';
    track.style.transform = `translateX(${trackFinalOffset})`;

    // After the slide finishes, settle on just the incoming content.
    // Using transitionend is more accurate than a setTimeout but we add
    // a fallback timeout in case the transitionend event doesn't fire
    // (page hidden during animation, etc.).
    let settled = false;
    const settle = () => {
        if (settled) return;
        settled = true;
        timeline.style.minHeight = '';
        timeline.style.overflow = '';
        timeline.innerHTML = incomingHTML;
        homeSlideAnimating = false;
    };
    track.addEventListener('transitionend', settle, { once: true });
    setTimeout(settle, 350);
}

window.resetHomeDay = function() {
    homeViewDate = todayMidnight();
    renderHomeUI();
};

// Swipe navigation for the home timeline. Listens on the timeline container
// only — not the whole page — so vertical scroll inside other sections isn't
// affected. Threshold logic is conservative on purpose:
//   - X-delta must be >60px (a real swipe, not a tap-jitter)
//   - X-delta must exceed Y-delta by 1.5× (ensures HORIZONTAL intent)
//   - Total gesture must complete in <600ms (filters slow drags)
// These together mean an accidental vertical-scroll-with-tilt won't trigger
// day nav, but a deliberate sideways flick will.
let swipeStartX = 0, swipeStartY = 0, swipeStartTime = 0;
// Mouse drag-to-scroll for the Directory category strip (touch scrolls
// natively via overflow-x). Tracks drag distance and suppresses the click on
// a pill if the user was actually dragging, so a drag doesn't fire a filter.
function attachCatStripDrag() {
    const row = document.getElementById('places-strip-group');
    if (!row || row._dragAttached) return;
    row._dragAttached = true;
    let isDown = false, startX = 0, startScroll = 0, moved = 0;
    row.addEventListener('mousedown', (e) => {
        isDown = true; moved = 0;
        startX = e.pageX; startScroll = row.scrollLeft;
        row.classList.add('dragging');
    });
    window.addEventListener('mouseup', () => {
        if (!isDown) return;
        isDown = false;
        row.classList.remove('dragging');
    });
    row.addEventListener('mousemove', (e) => {
        if (!isDown) return;
        const dx = e.pageX - startX;
        moved += Math.abs(dx);
        row.scrollLeft = startScroll - dx;
    });
    // If the pointer moved more than a few px, treat it as a drag and cancel
    // the click so we don't accidentally select a category.
    row.addEventListener('click', (e) => {
        if (moved > 6) { e.preventDefault(); e.stopPropagation(); }
    }, true);
}

function attachHomeSwipeHandlers() {
    const timeline = document.getElementById('home-timeline');
    if (!timeline || timeline._swipeAttached) return;
    timeline._swipeAttached = true;
    timeline.addEventListener('touchstart', (e) => {
        if (e.touches.length !== 1) return;
        swipeStartX = e.touches[0].clientX;
        swipeStartY = e.touches[0].clientY;
        swipeStartTime = Date.now();
    }, { passive: true });
    timeline.addEventListener('touchend', (e) => {
        if (!swipeStartTime) return;
        const t = e.changedTouches[0];
        const dx = t.clientX - swipeStartX;
        const dy = t.clientY - swipeStartY;
        const duration = Date.now() - swipeStartTime;
        swipeStartTime = 0;
        if (duration > 600) return;
        if (Math.abs(dx) < 60) return;
        if (Math.abs(dx) < Math.abs(dy) * 1.5) return;
        // Left swipe (dx < 0) advances forward → next day
        // Right swipe (dx > 0) goes back → previous day
        if (dx < 0) shiftHomeDay(1);
        else shiftHomeDay(-1);
    }, { passive: true });
}
// ===== First-run identity gate (2026-09-16) =====
// The site renders materially differently for MU Students and Locals, and
// under the default-marauder policy an undecided visitor silently gets the
// student view — so Locals who never open ⚙️ never see youth sports, borough
// news or local deals. This gate makes the pick MANDATORY: a modal with two
// equal-weight buttons, no skip, no scrim-tap/Escape dismissal, shown on
// EVERY load while affiliation is unset, on every device and every landing
// view (a Local arriving on desktop at /sports is exactly who was being
// missed). Never shown once an identity is stored; resetEverything() brings
// it straight back (identity, not gesture education). `?aud=` links bypass it
// (loadFeedPrefs stores the identity before the check) — the parade-QR path.
// It REPLACES the 2026-08-26 one-time swipe hint (its key, three functions
// and the URL demo param are RETIRED — see manifest §6): the swipe
// education lives on as a small animated footer line inside the gate, shown
// only on touch + home-destination loads (same tests the hint used).
// Picking calls pickAffiliation — the same setter the gear uses — so favorites
// / onboarding plumbing is untouched; with affiliation unset it applies
// immediately (no keep-favorites dialog). Inline styles only (Hard Rule 2);
// z-index 10002 sits above the feed-settings modal and mappDialog (10000/10001)
// so Reset everything from inside ⚙️ surfaces the gate on top.
function maybeShowWelcomeGate() {
    if (muAffiliation === 'student' || muAffiliation === 'townie') return;
    if (document.getElementById('mapp-welcome-gate')) return; // already up
    try { localStorage.setItem('mapp_probe', '1'); localStorage.removeItem('mapp_probe'); }
    catch (_) { return; } // storage blocked → the pick couldn't persist; don't wall the site
    showWelcomeGate();
}
function showWelcomeGate() {
    // Swipe-education footer: touch devices, home-destination loads only.
    // Destination via the URL, NOT the .active class — initApp()'s router only
    // switches views after the data fetches settle, so #view-home wears
    // .active on every deep link at this moment. Mirrors the router's path
    // logic (incl. the 404.html ?p= redirect and the /housing special case).
    let showSwipe = false;
    try {
        const coarse = window.matchMedia && window.matchMedia('(pointer: coarse)').matches;
        if (coarse || ('ontouchstart' in window)) {
            let p = window.location.pathname.replace(/\/$/, '');
            const params = new URLSearchParams(window.location.search);
            if (params.has('p')) p = params.get('p').replace(/\/$/, '');
            let dest = pathToView[p] || 'home';
            if (p === '/housing') dest = 'places';
            showSwipe = dest === 'home';
        }
    } catch (_) { showSwipe = false; }

    const scrim = document.createElement('div');
    scrim.id = 'mapp-welcome-gate';
    scrim.setAttribute('role', 'dialog');
    scrim.setAttribute('aria-modal', 'true');
    scrim.setAttribute('aria-labelledby', 'mapp-welcome-title');
    scrim.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;background:rgba(0,0,0,0.55);z-index:10002;display:flex;align-items:center;justify-content:center;padding:24px;';
    const optBtn = (value, icon, label, sub) =>
        `<button type="button" class="btn btn-outline" data-aff="${value}" style="display:flex;align-items:center;gap:12px;width:100%;padding:12px 14px;text-align:left;border-radius:12px;">`
            + `<span style="font-size:1.6rem;line-height:1;">${icon}</span>`
            + `<span style="display:flex;flex-direction:column;min-width:0;">`
                + `<span style="font-weight:700;font-size:0.98rem;color:var(--text);">${label}</span>`
                + `<span style="font-size:0.78rem;color:var(--text-muted);">${sub}</span>`
            + `</span>`
        + `</button>`;
    scrim.innerHTML = `
        <div style="background:var(--surface);border-radius:var(--radius);max-width:360px;width:100%;padding:24px 22px 18px;text-align:center;box-shadow:0 10px 40px rgba(0,0,0,0.35);">
            <div style="font-size:2rem;line-height:1;">👋</div>
            <p id="mapp-welcome-title" style="font-weight:800;font-size:1.05rem;color:var(--navy);margin:10px 0 4px;">Welcome to Millersville.APP</p>
            <p style="font-size:0.85rem;color:var(--text-muted);margin:0 0 16px;line-height:1.45;">The app shows different things to students and locals — who are you?</p>
            <div style="display:flex;flex-direction:column;gap:10px;">
                ${optBtn('student', '🏴‍☠️', 'MU Student', 'campus events, dining, clubs & intramurals')}
                ${optBtn('townie', '🌳', 'Local', 'youth sports, borough news, local deals')}
            </div>
            <p style="font-size:0.74rem;color:var(--text-muted);margin:14px 0 0;">You can change this anytime in ⚙️ settings.</p>
            ${showSwipe ? `<div id="mapp-welcome-swipe" style="display:flex;align-items:center;justify-content:center;gap:8px;margin-top:14px;padding-top:12px;border-top:1px solid var(--border);font-size:0.78rem;color:var(--text-muted);"><span id="mapp-welcome-swipe-glyph" style="font-size:1.1rem;line-height:1;">👆</span><span>Tip: swipe the events list to change days</span></div>` : ''}
        </div>`;
    // The ONLY way out is a pick. No scrim-tap handler, no Escape handler.
    scrim.querySelectorAll('button[data-aff]').forEach(btn => {
        btn.addEventListener('click', () => {
            const v = btn.getAttribute('data-aff');
            scrim.remove();
            if (typeof window.pickAffiliation === 'function') window.pickAffiliation(v);
            // Parked event deep link (2026-11-09, see initApp): a first-run visitor
            // who arrived via /?e=… gets the popup once the gate is out of the way.
            if (window.__pendingEventKey) {
                const k = window.__pendingEventKey; window.__pendingEventKey = null;
                setTimeout(() => { try { window.openEventDetails(k); } catch (_) {} }, 0);
            }
        });
    });
    document.body.appendChild(scrim);
    const first = scrim.querySelector('button[data-aff]');
    if (first) { try { first.focus(); } catch (_) {} }
    // Glyph nudge — Web Animations API, no keyframes, no style.css (Hard Rule 2);
    // skipped under prefers-reduced-motion.
    const reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const glyph = document.getElementById('mapp-welcome-swipe-glyph');
    if (glyph && !reduceMotion && typeof glyph.animate === 'function') {
        glyph.animate(
            [{ transform: 'translateX(8px)' }, { transform: 'translateX(-8px)' }],
            { duration: 900, iterations: Infinity, direction: 'alternate', easing: 'ease-in-out' }
        );
    }
}
window.pickAffiliation = function(value) {
    if (value !== 'student' && value !== 'townie') return;
    if (value === muAffiliation) return; // tapping the current mode is a no-op
    // Unset, or switching with no favorites to lose → just apply it.
    if (!muAffiliation || !feedPrefs || feedPrefs.length === 0) { applyAffiliation(value, false); return; }
    // Switching an established identity that HAS favorites → offer a real choice:
    // keep them, start fresh, or cancel the switch entirely.
    const label = value === 'student' ? '🏴‍☠️ MU Student' : '🌳 Local';
    window.mappDialog({
        title: `Switch to ${label}?`,
        message: `Your saved favorites were picked for your current view. Keep them, or start fresh with ${label} defaults?`,
        buttons: [
            { label: 'Keep my favorites', cls: 'btn-ticket', onClick: () => applyAffiliation(value, false) },
            { label: 'Start fresh', cls: 'btn-outline', onClick: () => applyAffiliation(value, true) },
            { label: 'Cancel', cls: 'btn-outline', style: 'color:var(--text-muted);', onClick: () => {} }
        ]
    });
};

// Apply an affiliation change (optionally wiping favorites), prune now-invalid
// state, re-render, and — if the settings modal is open — reopen it so the mode
// band and pickers reflect the new identity. Used by the first-run prompt and
// in-app switches alike.
function applyAffiliation(value, clearFavs) {
    muAffiliation = value;
    localStorage.setItem(AFFILIATION_KEY, value);
    if (clearFavs) {
        localStorage.removeItem(FEED_KEY);
        feedPrefs = null;
        setFeedDotVisible(false);
        // Keep the 7am digest / calendar feed in sync with the now-empty favorites.
        if (typeof window.resendNotificationPrefs === 'function') window.resendNotificationPrefs().catch(() => {});
    }
    pruneStaleStateForAffiliation();
    renderHomeFeed();
    if (typeof loadHomeSpecials === 'function') loadHomeSpecials(); // home specials rail is a separate render (reads muAffiliation at build time) — renderHomeFeed does NOT rebuild it
    if (typeof renderEvents === 'function') renderEvents();
    if (typeof renderSports === 'function') renderSports();
    if (typeof renderNewsUI === 'function') renderNewsUI();
    if (typeof renderPlaces === 'function') renderPlaces();
    if (typeof renderFoodPage === 'function') renderFoodPage(); // Food page reads muAffiliation + audience gates at build time
    if (typeof pruneEmptyPlaceCategories === 'function') pruneEmptyPlaceCategories(); // audience-aware menu prune — re-run on affiliation change
    applyAdvertiseGate(); // Advertise nav/page is Marauder-hidden — new-surface rule
    if (document.getElementById('feed-settings-overlay')) {
        window.closeFeedModal();
        if (typeof window.openFeedSettings === 'function') window.openFeedSettings();
    }
}

// 21+ drink-specials opt-in. A display setting, not a favorite — persists on
// its own key (survives Clear Favs), applies immediately (no Save needed),
// and re-renders the specials surfaces: home rail (loadHomeSpecials — NOT
// renderHomeFeed, which is the timeline), directory cards / Today lens /
// pins (renderPlaces), and the home timeline (renderHomeFeed).
window.toggle21Plus = function(on) {
    show21Plus = !!on;
    try { localStorage.setItem(SHOW21_KEY, show21Plus ? '1' : '0'); } catch (e) {}
    if (typeof renderHomeFeed === 'function') renderHomeFeed();
    if (typeof loadHomeSpecials === 'function') loadHomeSpecials(); // rail cards gate 🍺 items via placesSpecialsItemsFor — rebuild so the toggle shows without reload
    if (typeof renderPlaces === 'function') renderPlaces();
    if (typeof renderFoodPage === 'function') renderFoodPage(); // food-card specials boxes gate 🍺 items too
    applyAdvertiseGate(); // no-op for 21+ — called per the new-surface rule
};

// Called after affiliation changes. Cleans up state that may be invalid under the new
// affiliation. Specifically:
//   - Events-page chips (2026-11-12): drop any active chip the new identity can't see.
//   - feedPrefs: drop any pref tied to a sub-chip that the new affiliation can't see
//     in the modal (e.g. clubs-greek when switching to Townie). Protects against the
//     user not being able to uncheck favorites they no longer see.
function pruneStaleStateForAffiliation() {
    // 2026-11-12: drop Events-page chips the new identity can't see (replaces the evTags prune)
    if (typeof evPruneForAffiliation === 'function') evPruneForAffiliation();
    // Prune feedPrefs: drop IDs tied to subs the user can't see anymore
    if (feedPrefs && feedPrefs.length > 0 && typeof feedSections !== 'undefined') {
        const effectiveAff = viewerIsMarauder() ? 'student' : 'townie';   // shared no-drift predicate (default-marauder, 2026-08-24)
        const visibleIds = new Set();
        for (const section of Object.values(feedSections)) {
            for (const group of Object.values(section.groups)) {
                for (const sub of group.subs) {
                    // A sub is visible if it has no audience OR its audience matches effective
                    if (!sub.audience || sub.audience === 'both' || sub.audience === effectiveAff) {
                        visibleIds.add(sub.id);
                    }
                }
            }
        }
        // Keep `club:*` favorites (individual clubs are always visible in the browser)
        const pruned = feedPrefs.filter(p => {
            if (typeof p !== 'string') return false;
            if (p.startsWith('club:')) return true;
            return visibleIds.has(p);
        });
        if (pruned.length !== feedPrefs.length) {
            feedPrefs = pruned;
            if (feedPrefs.length === 0) {
                localStorage.removeItem(FEED_KEY);
                feedPrefs = null;
            } else {
                localStorage.setItem(FEED_KEY, JSON.stringify(feedPrefs));
            }
        }
    }
    // Marauder Gold is a student-only directory filter — drop it on any change
    // (renderPlaces re-syncs the button visibility for the new affiliation).
    placesMGMode = false;
}
// ==================== END MY FEED ====================

// View mode state for Events page
// Infinite-scroll state: how many days of future events are currently rendered.
// Each "Load more" click adds LOAD_MORE_INCREMENT days for future, or
// LOAD_MORE_INCREMENT_PAST days for past. Past uses a smaller step because users
// typically want "last week's games" not "last 2 months" — 60-day jumps there are
// an awkward amount.
const INITIAL_DAYS = 60;
const INITIAL_DAYS_PAST = 14;
const LOAD_MORE_INCREMENT = 60;
const LOAD_MORE_INCREMENT_PAST = 14;
let evDaysVisible = INITIAL_DAYS;
// Favorites-only filter mode — when on, only favorited events show (still day-grouped).
// Replaces the old "pin at top" behavior since pinning all future favorites under the
// Today header was confusing when the first pinned card was weeks away.
// evFavOnlyMode RETIRED 2026-11-12 — ⭐ is a chip in the Events row (evOn has 'fav').
// spFavOnlyMode + the ⭐ Favs toolbar button RETIRED 2026-09-18 (Patch E): favorites are marked inline on rows (spGameRow) instead.
// Events page retains mode/anchor only for back-compat with older functions that
// reference them; actively ignored by the new render pipeline.
let evMode='upcoming', evAnchorDate=new Date();

// Sports page state
let spActiveSources=new Set(['PM','MU','Clubs']), spSportTag=null, spHomeOnly=false;
let spStripOpen={};        // team strip: per-row "Off season" line expanded (level -> bool), session-only (Patch G)
let spTeamLevel=null;      // team view: 'pm' | 'mu' — the school the chosen spSportTag belongs to (2026-09-18)
let spTeamShowJV=false;    // team view: the Varsity | JV switch is on JV (session-only; back to Varsity on every team change)
let spTeamJVView=false;    // set by renderTeamView: the page on screen is the JV view (labels say JV, rows drop the "JV · " prefix)
let spTeamAllResults=false; // team view: earlier results expanded — default shows only the latest (2026-09-18 Patch C)
let spTeamShowNext=false;   // team view: next season's rows expanded past the season gap (2026-11-04)
const SP_STRIP_OTHER_KEY='mapp_sports_strip_other'; // '1' = team strip also shows the OTHER school's row (display setting; survives Clear Favs)
// Sports view state: 'upcoming' (infinite-scroll forward) or 'past' (infinite-scroll backward)
let spTimeView = 'upcoming';
let spDaysVisible = INITIAL_DAYS;
let spPastDaysVisible = INITIAL_DAYS_PAST;
let spMode='week', spAnchorDate=new Date();

const sportsList=['Baseball','Softball','Track','Soccer','Lacrosse','Tennis','Volleyball','Wrestling','Basketball','Football','Field Hockey','Golf','Cross Country','Cheerleading','Swimming','Bowling','Rugby','Fencing','Esports','Archery','Unified Track & Field','Unified Bocce'];
const topSources=['MU','PM','Borough','Manor','Other'];
const sportMetaTags=['Athletic Competitions','Athletics','Club Sports','Home Game Mode','H Games'];

// Per-source sub-filter chips (getEvSubMap / evSubMap) RETIRED 2026-11-12: the cross-source
// interest chips in the Events row (EV_CHIPS) replace them.

// Date helpers
function toDateStr(d){const y=d.getFullYear(),m=String(d.getMonth()+1).padStart(2,'0'),day=String(d.getDate()).padStart(2,'0');return `${y}-${m}-${day}`;}
function localDateStr(iso){return toDateStr(new Date(iso));}
function todayMidnight(){const d=new Date();return new Date(d.getFullYear(),d.getMonth(),d.getDate());}
function getMonday(d){const day=d.getDay(),diff=d.getDate()-day+(day===0?-6:1);return new Date(d.getFullYear(),d.getMonth(),diff);}
function addDays(d,n){const r=new Date(d);r.setDate(r.getDate()+n);return r;}
function fmtDateLabel(d){const t=todayMidnight();if(toDateStr(d)===toDateStr(t))return 'Today, '+d.toLocaleDateString('en-US',{month:'short',day:'numeric'});return d.toLocaleDateString('en-US',{weekday:'short',month:'short',day:'numeric'});}
function fmtWeekLabel(start){const end=addDays(start,6);return start.toLocaleDateString('en-US',{month:'short',day:'numeric'})+' – '+end.toLocaleDateString('en-US',{month:'short',day:'numeric'});}

function getDateRange(mode,anchor){
    const today=todayMidnight();
    if(mode==='upcoming') return {start:toDateStr(today),end:'9999-12-31'};
    if(mode==='past') return {start:'0000-01-01',end:toDateStr(addDays(today,-1))};
    if(mode==='day') return {start:toDateStr(anchor),end:toDateStr(anchor)};
    if(mode==='week'){return {start:toDateStr(anchor),end:toDateStr(addDays(anchor,6))};}
    return {start:'0000-01-01',end:'9999-12-31'};
}

function getVisibleDateRange(events){
    if(events.length===0) return null;
    const first=localDateStr(events[0].date);
    const last=localDateStr(events[events.length-1].date);
    const fd=new Date(first+'T12:00:00'), ld=new Date(last+'T12:00:00');
    return fd.toLocaleDateString('en-US',{month:'short',day:'numeric'})+' – '+ld.toLocaleDateString('en-US',{month:'short',day:'numeric'});
}

function updateModeUI(prefix,mode,anchor,filteredEvents){
    ['past','day','week'].forEach(m=>{
        const btn=document.getElementById(prefix+'-mode-'+m);
        if(btn) btn.classList.toggle('active',m===mode);
    });
    const prevBtn=document.getElementById(prefix+'-prev');
    const nextBtn=document.getElementById(prefix+'-next');
    const label=document.getElementById(prefix+'-date-label');
    const showArrows=(mode==='day'||mode==='week');
    if(prevBtn) prevBtn.style.display=showArrows?'flex':'none';
    if(nextBtn) nextBtn.style.display=showArrows?'flex':'none';
    if(label){
        if(mode==='day') label.textContent=fmtDateLabel(anchor);
        else if(mode==='week') label.textContent=fmtWeekLabel(anchor);
        else if((mode==='upcoming'||mode==='past')&&filteredEvents&&filteredEvents.length>0) label.textContent=getVisibleDateRange(filteredEvents);
        else label.textContent='';
    }
}

function isSportEvent(e){
    const t=e.tags||[];
    // Athletic Camps are kids events (not competitive games) — keep on Events page
    if(t.includes('Athletic Camp')) return false;
    return t.includes('Athletic Competitions')||t.includes('Athletics')||t.includes('Club Sports')||sportsList.some(s=>t.includes(s))||(t.includes('PM')&&t.includes('Athletics'));
}
function isPMSportByTitle(e){
    const t=e.tags||[];
    if(!t.includes('PM')) return false;
    const title=(e.title||'').toLowerCase();
    return title.includes('sport:')||sportsList.some(s=>title.includes(s.toLowerCase()))||(/\b(varsity|jv|j\.v\.)\b/i.test(title));
}
function matchesSource(tags,src){
    if(src==='All') return true;
    // MU now includes GetInvolved (MU Clubs) since those events are tagged MU + GetInvolved + Clubs/Orgs
    if(src==='MU') return tags.includes('MU');
    if(src==='PM') return tags.includes('PM');
    if(src==='Borough') return tags.includes('Borough');
    if(src==='Manor') return tags.includes('Manor');
    if(src==='Other') return tags.includes('Other') || tags.includes('Community') || tags.includes('Raney Cellars') || tags.includes("Jack's Tavern") || tags.includes('Jesus Dogs') || tags.includes('The Backyard') || tags.includes('HUB');
    // Sports page still uses 'Clubs' as a separate filter (Club Sports games)
    if(src==='Clubs') return tags.includes('Clubs/Orgs')&&(tags.includes('Club Sports')||sportsList.some(s=>tags.includes(s)));
    return false;
}
function formatDate(d){return d.toLocaleDateString('en-US',{weekday:'short',month:'short',day:'numeric'});}
function formatTime(d){return d.toLocaleTimeString('en-US',{hour:'numeric',minute:'2-digit'});}

// ==================== EVENT DURATION / END-TIME RESOLUTION ====================
// Sport-specific default duration in hours. Used at render time when an event
// has no explicit endTime from the source (Borough/PM iCal DTEND, Hudl
// durationSeconds, VFW Vision JSON, user submission). The scraper never
// persists these defaults to events.json — that keeps the "scraped value
// always wins" invariant honest and lets us hot-tune defaults without
// re-scraping. Mirrored (with the same numbers) in events.ics.php for the
// iCal subscription feed.
const SPORT_DEFAULTS = {
    'baseball': 3, 'softball': 3,
    'football': 3, 'wrestling': 3, 'track': 6,
    'basketball': 2, 'soccer': 2, 'tennis': 2, 'lacrosse': 2,
    'field hockey': 2, 'cross country': 2,
    'volleyball': 1.5,
    'swimming': 3, 'golf': 5
};
// Non-sport type defaults — Phantom Power live music, Etix concerts/lectures,
// generic performances. Keys match against tags AND title substrings (case-
// insensitive) so we catch both "Live Music" tagged events and "An Evening
// with X" titles. 'live music' is the catch-all for Phantom Power.
const TYPE_DEFAULTS = {
    'live music': 4, 'concert': 2.5, 'performance': 2.5,
    'theater': 2.5, 'theatre': 2.5,
    'lecture': 2, 'film': 2
};
const DEFAULT_DURATION_HOURS = 2;

// Resolve an event's end time. Order:
//   1. e.endTime (ISO string from scraper) wins always
//   2. SPORT_DEFAULTS lookup (tag match, then title keyword)
//   3. TYPE_DEFAULTS lookup (Phantom Power, Etix, etc.)
//   4. DEFAULT_DURATION_HOURS as final fallback
// Pure function — safe to call repeatedly during render.
function getEventEndTime(e) {
    if (!e) return null;
    if (e.endTime) {
        const parsed = new Date(e.endTime);
        if (!isNaN(parsed.getTime())) return parsed;
    }
    const start = new Date(e.date);
    if (isNaN(start.getTime())) return null;

    const lowerTags = (e.tags || []).map(t => String(t).toLowerCase());
    const title = (e.title || '').toLowerCase();
    const addHours = h => new Date(start.getTime() + h * 3600 * 1000);

    // Sport defaults — tag match first (cheaper, more reliable), then title.
    for (const [sport, hours] of Object.entries(SPORT_DEFAULTS)) {
        if (lowerTags.includes(sport)) return addHours(hours);
    }
    for (const [sport, hours] of Object.entries(SPORT_DEFAULTS)) {
        if (title.includes(sport)) return addHours(hours);
    }
    // Phantom Power → live music default. Tag-based detection.
    if (lowerTags.includes('phantom power')) return addHours(TYPE_DEFAULTS['live music']);
    // Other type defaults — tag match, then title keyword.
    for (const [type, hours] of Object.entries(TYPE_DEFAULTS)) {
        if (lowerTags.includes(type) || title.includes(type)) return addHours(hours);
    }
    return addHours(DEFAULT_DURATION_HOURS);
}

// True once an event is over (2026-11-25): a result is posted, or its end time has
// passed (getEventEndTime -- so a multi-day event concludes at the end of its LAST
// day, and a Time TBA row at the end of its day). Drives "no ticket link on a
// concluded event" (Adam: a FINAL game was still offering Buy Tickets) on the popup,
// the cards, the timeline icon and the sports schedule chips. Registration /
// ticket-package buttons do NOT use it.
function eventHasConcluded(e, nowMs) {
    if (!e) return false;
    if (e.gameResult) return true;
    const end = getEventEndTime(e);
    const endMs = end ? end.getTime() : NaN;
    return !isNaN(endMs) && (nowMs || Date.now()) > endMs;
}

// True if event spans more than one daytime period — drives (a) date-range
// display in the popup ("Apr 28 – Apr 30") and (b) the "never live" rule for
// live badges. Uses a 12-hour duration threshold rather than "different
// calendar day" so a Phantom Power show running 8pm–midnight (which crosses
// a calendar boundary but is one continuous event) is correctly NOT flagged.
// Festivals, multi-day track meets, art shows reliably exceed 12h.
function isMultiDay(e) {
    if (!e) return false;
    const start = new Date(e.date);
    const end = getEventEndTime(e);
    if (!start || !end || isNaN(start.getTime()) || isNaN(end.getTime())) return false;
    // 2026-12-01: ...AND the end must fall on a LATER calendar day. A one-day all-day entry
    // (Penn Manor sends 12:00 AM → 11:59:59 PM = 24 h) passed the duration test alone and the
    // popup printed "Dec 4 – Dec 4"; it now reads as one day ("Friday, December 4, 2026 · All
    // Day"). The 8pm–midnight show above is still short of 12 h, and a real multi-day row
    // still ends on a later day, so neither changes.
    return (end.getTime() - start.getTime()) > 12 * 3600 * 1000 && toDateStr(end) !== toDateStr(start);
}
// ==============================================================================


function matchesSportSource(tags, src) {
    if(src==='MU') return tags.includes('MU')&&(tags.includes('Athletic Competitions')||tags.includes('Athletics'));
    if(src==='Clubs') return tags.includes('Clubs/Orgs')&&(tags.includes('Club Sports')||sportsList.some(s=>tags.includes(s)));
    if(src==='PM') return tags.includes('PM')&&tags.includes('Athletics');
    return false;
}

const viewPaths={home:'/',news:'/news',events:'/events',sports:'/sports',places:'/map',food:'/food',weather:'/weather',store:'/store',advertise:'/advertise',analytics:'/analytics'};   // places: /map canonical as of 2026-07-10 — legacy aliases below; food: /food canonical as of 2026-07-28 (took Board's nav slot; /board falls through to home)
const pathToView=Object.fromEntries(Object.entries(viewPaths).map(([k,v])=>[v,k]));

// ==================== URL STATE (shareable filter URLs) ====================
// Persists Events and Sports filter state to URL query params so views can be
// linked, bookmarked, and indexed. v1 scope: events + sports views only.
//
// Param contract — keep stable for backward compat with any shared links:
//
// Events (/events?...):
//   i=PM,music          Comma-separated chip keys (EV_CHIPS) — the one-row filter,
//                       2026-11-12. Absent → the persisted set stands.
//   src= tag= kid= food= stuff=   Legacy (pre-11-12) params, read as aliases into
//                       chip keys so old shared links still land; never written.
//   f=raney-cellars-all Page mode (2026-11-25): ONE pref id — a place, club:<name>, a feed or
//                       interest:<key>. Owns the URL while open (i= is not written);
//                       unknown ids are ignored. Never changes the persisted chip set.
//                       (f for "feed id" — NOT p: ?p=/path is the 404.html redirect the
//                       router consumes on load, and it would eat a pref id.)
//
// Sports (/sports?...):
//   src=MU              Comma-separated subset of MU/PM/Clubs.
//                       Absent or all-listed → "All sources" (spAllMode = true).
//   sport=Baseball      Single sport name (case-insensitive match against
//                       sportsList; canonical form preserved on write).
//                       Absent → no sport-tag filter.
//   home=1              Home Games only toggle.
//   past=1              Past games view (vs upcoming).
//
// Design calls (locked):
//   - URL wins over localStorage on initial load. A shared link should produce
//     the same view for everyone clicking it.
//   - replaceState (not pushState) on filter clicks — back button shouldn't
//     have to undo individual filter taps.
//   - View changes still pushState (handled by switchView) so back button
//     navigates between views, not within them.
//   - On view change, query params drop (switchView builds path-only URLs).

const URL_STATE_VIEWS = new Set(['events', 'sports']);

// Apply URL params to the relevant filter state. Idempotent — calling with
// the same URL twice produces the same state. Missing params resolve to
// "default off" so going from /events?kid=1 to /events fully clears the filter.
function applyURLStateToView(view) {
    if (!URL_STATE_VIEWS.has(view)) return;
    const params = new URLSearchParams(window.location.search);

    if (view === 'events') {
        // 2026-11-12: ?i=a,b is the chip set. Legacy ?kid / ?food / ?stuff / ?src / ?tag from
        // older shared links are read as aliases (never written back). No params at all
        // leaves the persisted set alone — the page remembers what the visitor turned on.
        const keys = [];
        const iParam = params.get('i');
        if (iParam) iParam.split(',').map(s => s.trim()).filter(Boolean).forEach(k => keys.push(k));
        if (params.get('kid') === '1') keys.push('family');
        if (params.get('food') === '1') keys.push('freefood');
        if (params.get('stuff') === '1') keys.push('freestuff');
        const srcParam = params.get('src');
        if (srcParam) srcParam.split(',').map(s => s.trim()).forEach(s => { if (s === 'MU') keys.push(viewerIsMarauder() ? 'campus' : 'MU'); else if (s === 'PM' || s === 'Borough' || s === 'Manor') keys.push(s); });
        const tagParam = params.get('tag');
        if (tagParam) tagParam.split(',').map(t => t.trim()).forEach(t => { if (EV_LEGACY_TAG_KEYS[t]) keys.push(EV_LEGACY_TAG_KEYS[t]); });
        const hasAny = ['i', 'kid', 'food', 'stuff', 'src', 'tag'].some(p => params.has(p));
        if (hasAny) {
            evOn = new Set(keys.filter(k => EV_CHIP_BY[k] && EV_CHIP_BY[k].kind !== 'link' && evChipVisible(EV_CHIP_BY[k])));
            evSaveOn();
        }
        // Page mode (2026-11-25): ?f=<pref id> — one place / club / feed / interest.
        // Absent or unknown → the normal list. Never touches evOn.
        const pParam = params.get('f');
        evPagePref = (pParam && evPageValid(pParam)) ? pParam : null;
    } else if (view === 'sports') {
        const validSpSrc = ['PM', 'MU', 'Clubs'];
        const srcParam = params.get('src');
        const requested = srcParam ? srcParam.split(',').map(s => s.trim()).filter(Boolean) : [];
        const valid = requested.filter(s => validSpSrc.includes(s));
        if (valid.length > 0 && valid.length < validSpSrc.length) {
            spActiveSources = new Set(valid);
            spAllMode = false;
        } else {
            spActiveSources = new Set(validSpSrc);
            spAllMode = true;
        }
        // Sport name: case-insensitive match → canonical form from sportsList.
        // Unknown sport → null (treated as "no sport filter").
        const sportParam = params.get('sport');
        // 2026-09-18: gender-aware — pills are "Boys Soccer", not "Soccer"; the old
        // sportsList-only match silently dropped every split-sport deep link.
        spSportTag = sportParam ? spCanonicalSportLabel(sportParam) : null;
        const lvlParam = (params.get('lvl') || '').toLowerCase();
        spTeamLevel = (spSportTag && (lvlParam === 'pm' || lvlParam === 'mu')) ? lvlParam : null;   // null → resolved in renderSports
        spHomeOnly = params.get('home') === '1';
        spTimeView = params.get('past') === '1' ? 'past' : 'upcoming';
    }
    updatePageTitleForView(view);
}

// Serialize current filter state to URL query string. Uses replaceState so
// each filter click doesn't add a history entry — only view changes do.
function writeURLStateForView(view) {
    if (!URL_STATE_VIEWS.has(view)) return;
    const params = new URLSearchParams();

    if (view === 'events') {
        // Emit in EV_CHIPS order so the same chip combo always yields the same URL.
        if (evPagePref) params.set('f', evPagePref);   // page mode (2026-11-25) owns the URL while it is open
        else if (evOn.size) params.set('i', EV_CHIPS.filter(d => evOn.has(d.k)).map(d => d.k).join(','));
    } else if (view === 'sports') {
        const canonicalSpSrc = ['PM', 'MU', 'Clubs'];
        if (!spAllMode && spActiveSources.size > 0 && spActiveSources.size < canonicalSpSrc.length) {
            const ordered = canonicalSpSrc.filter(s => spActiveSources.has(s));
            params.set('src', ordered.join(','));
        }
        if (spSportTag && spTeamLevel !== 'clubs') {   // club team views are org-keyed, not deep-linkable (Patch G)
            params.set('sport', spSportTag);
            if (spTeamLevel) params.set('lvl', spTeamLevel);
        }
        if (spHomeOnly) params.set('home', '1');
        if (spTimeView === 'past') params.set('past', '1');
    }

    const path = viewPaths[view] || '/';
    const qs = params.toString();
    const newUrl = path + (qs ? '?' + qs : '');
    if (window.location.pathname + window.location.search !== newUrl) {
        history.replaceState({ view }, '', newUrl);
    }
    updatePageTitleForView(view);
}

// Set <title> based on view + active filters. Helps with browser tabs,
// social previews, and SEO snippets when shared links get indexed.
function updatePageTitleForView(view) {
    const base = 'Millersville.APP';
    let prefix = '';

    if (view === 'events') {
        const pageInfo = evPagePref ? evPageInfo(evPagePref) : null;   // page mode (2026-11-25)
        const parts = pageInfo ? [pageInfo.name] : EV_CHIPS.filter(d => evOn.has(d.k)).map(d => d.l);
        if (!pageInfo || !/events$/i.test(pageInfo.name)) parts.push('Events');
        prefix = parts.join(' ');
    } else if (view === 'sports') {
        const parts = [];
        if (spTimeView === 'past') parts.push('Past');
        if (!spAllMode && spActiveSources.size > 0 && spActiveSources.size < 3) {
            const canonical = ['PM', 'MU', 'Clubs'];
            parts.push(canonical.filter(s => spActiveSources.has(s)).join('/'));
        }
        if (spSportTag) parts.push(spSportTag);
        if (spHomeOnly) parts.push('Home Games');
        if (parts.length === 0) parts.push('Sports');
        else if (!spSportTag) parts.push('Sports');
        prefix = parts.join(' ');
    } else {
        // Other views — restore default site title.
        document.title = base + ' — Events, Sports, Weather & Community for Millersville, PA';
        return;
    }

    document.title = prefix + ' · ' + base;
}
// ==========================================================================
// Legacy URL redirects
pathToView['/services'] = 'places';
pathToView['/directory'] = 'places';   // pre-2026-07-10 canonical — bookmarks, shares, and indexed links keep working
pathToView['/places'] = 'places';   // legacy alias — old links keep working

// Runtime header-height measurement. The secondary sticky nav bar (events/
// sports pages) uses --header-h to position flush below the main header. A
// hardcoded CSS value drifts any time the header's content changes size —
// new nav item, bigger gear icon, Ecwid cart widget loading async, font
// metrics shifting across platforms. Measuring once on load and again
// whenever the header's bounding box changes keeps everything aligned
// without guess-work. Falls back to the CSS fallback values (60px desktop /
// 50px mobile) if the header element isn't found.
function updateHeaderHeightVar() {
    const header = document.querySelector('header');
    if (!header) return;
    const h = Math.round(header.getBoundingClientRect().height);
    if (h > 0) {
        document.documentElement.style.setProperty('--header-h', h + 'px');
    }
}
// rAF coalesce so rapid fire resize events don't thrash layout.
let _headerMeasurePending = false;
function scheduleHeaderMeasure() {
    if (_headerMeasurePending) return;
    _headerMeasurePending = true;
    requestAnimationFrame(() => {
        _headerMeasurePending = false;
        updateHeaderHeightVar();
    });
}

document.addEventListener("DOMContentLoaded",()=>{
    updateHeaderHeightVar();

    // (The one-time swipe hint and its URL demo param were RETIRED
    // 2026-09-16 — first-run chrome is now the identity gate, created inside
    // initApp() right after loadFeedPrefs(). Demo: ⚙️ → Reset everything.)

    initApp();

    // Install prompt (Add to Home Screen). Bump the visit counter, then decide
    // whether to surface our custom install banner. Engagement-gated so it never
    // fires on a first visit; Android/Chrome also re-trigger this via the
    // captured beforeinstallprompt event, while iOS relies on this call. Runs
    // AFTER initApp() so the identity gate (created in initApp's synchronous
    // prelude) is in the DOM for maybeShowInstallBanner's defer check.
    try {
        bumpVisitCount();
        maybeShowInstallBanner();
    } catch (_) { /* localStorage blocked / unsupported → no install nudge */ }

    // Re-measure on viewport resize (covers mobile→desktop breakpoint flips
    // where the header's content swaps between hamburger and nav buttons).
    window.addEventListener('resize', scheduleHeaderMeasure);

    // Re-measure when web fonts finish loading — text-driven heights can
    // shift a pixel or two after font swap.
    if (document.fonts && document.fonts.ready) {
        document.fonts.ready.then(updateHeaderHeightVar);
    }

    // Re-measure whenever the header's own size changes. Catches async
    // widget loads (e.g., the Ecwid cart widget initializing after script
    // download) that would otherwise silently break the sticky offset.
    if (typeof ResizeObserver !== 'undefined') {
        const header = document.querySelector('header');
        if (header) new ResizeObserver(scheduleHeaderMeasure).observe(header);
    }
});

// Keyboard shortcuts: Left/Right arrows navigate weeks when on Events or Sports pages
document.addEventListener('keydown', (e) => {
    // Ignore if user is typing in an input/textarea/contenteditable
    const tag = (e.target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || e.target.isContentEditable) return;
    // Ignore if any modifier keys are held (don't hijack browser shortcuts)
    if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
    // Ignore if a modal/overlay is open
    if (document.getElementById('search-overlay') || document.getElementById('feed-settings-overlay')) return;

    // Home view: arrow keys step through days on the timeline
    const homeView = document.getElementById('view-home');
    if (homeView && homeView.classList.contains('active')) {
        if (e.key === 'ArrowLeft') {
            e.preventDefault();
            if (typeof shiftHomeDay === 'function') shiftHomeDay(-1);
        } else if (e.key === 'ArrowRight') {
            e.preventDefault();
            if (typeof shiftHomeDay === 'function') shiftHomeDay(1);
        }
        return;
    }

    const eventsView = document.getElementById('view-events');
    const sportsView = document.getElementById('view-sports');
    const onEvents = eventsView && eventsView.classList.contains('active');
    const onSports = sportsView && sportsView.classList.contains('active');
    if (!onEvents && !onSports) return;

    // Arrow-key navigation used to step through weeks. With day-grouped infinite scroll
    // that concept is gone, so arrows are no longer bound. Left as a hook for future use.
});

async function initApp(){
    loadFeedPrefs();
    // First-run identity gate — AFTER loadFeedPrefs (stored identity + ?aud=
    // links are known), BEFORE the data awaits (up before anything paints).
    try { maybeShowWelcomeGate(); } catch (_) { /* never let the gate abort boot */ }
    applyAdvertiseGate();   // nav-advertise visibility depends on affiliation — set before first paint
    await Promise.allSettled([loadWeather(),loadWeatherMU(),loadSpecials(),loadEvents(),loadPlaces(),loadHousing(),loadNews(),loadSignups(),loadClubsDirectory(),loadVenueAliases()]);
    linkEventsToPlaces();   // event↔place venue matching (Today lens, card/popup event lines)
    pruneEmptyPlaceCategories();   // directory + housing are loaded now — drop empty category chips
    if (typeof renderFoodPage === 'function') renderFoodPage();   // /food deep-link cold load: containers exist before data — re-render now that allPlaces/allEvents are in
    renderHomeFeed();
    attachHomeSwipeHandlers();
    syncFilterArrows();
    // Close the Directory filter dropdown when tapping outside it.
    document.addEventListener('click', (e) => {
        const menu = document.getElementById('places-filter-menu');
        const btn = document.getElementById('places-filter-toggle');
        if (!menu || menu.style.display === 'none') return;
        if (menu.contains(e.target) || (btn && btn.contains(e.target))) return;
        menu.style.display = 'none';
        const arrow = document.getElementById('places-filter-arrow');
        if (arrow) arrow.textContent = '▾';
    });
    // Ecwid is now loaded lazily — first time the user visits /store, or
    // clicks the cart widget. Eager loading saved one round-trip when a
    // visitor went to the store, but cost EVERY visitor ~200KB of Ecwid
    // bundle + Stripe.js + Datadog RUM (Ecwid's vendor analytics) on
    // initial page load, plus the resulting third-party cookies. The vast
    // majority of millersville.app visitors never click into the store.
    setInterval(refreshCam,60000); refreshCam();
    // Route to correct view based on URL
    let p=window.location.pathname.replace(/\/$/,'');
    // Handle 404.html redirect: ?p=/sports → /sports
    const params=new URLSearchParams(window.location.search);
    if(params.has('p')){
        p=params.get('p').replace(/\/$/,'');
        history.replaceState(null,'',p);
    }
    let view=pathToView[p]||'home';
    // Redirect old /housing URL to services with Housing filter
    if(p==='/housing'){ view='places'; }
    // Normalize every legacy Map-page path (/directory, /places, /food,
    // /services, /housing) in the address bar — the aliases above keep them
    // routable; this keeps the visible URL canonical.
    if(view==='places' && p!=='/map'){ history.replaceState(null,'','/map'); }
    switchView(view,true);
    // Event deep link (2026-11-09): /?e=<title|date> opens the event's details
    // popup on top of whatever view the path routed to. The key is getEventKey()
    // -- the same `title|date` string the scraper writes to status.json's
    // recentlyAdded, which is where these links come from (status page →
    // popup). The param is stripped from the address bar first so refresh,
    // back/forward and copy-link don't reopen it. Unknown key (event aged out,
    // retitled upstream, or collapsed by dedupeEvents) = no popup, no error --
    // the visitor just lands on the page. If the first-run identity gate is up,
    // the key is parked and fired by the gate's pick handler (showWelcomeGate).
    const eDeepKey = params.get('e');
    if (eDeepKey) {
        params.delete('e');
        const eQs = params.toString();
        history.replaceState(null, '', window.location.pathname + (eQs ? '?' + eQs : '') + window.location.hash);
        if (document.getElementById('mapp-welcome-gate')) window.__pendingEventKey = eDeepKey;
        else setTimeout(() => { try { window.openEventDetails(eDeepKey); } catch (_) {} }, 0);
    }
    // Deep link: /map?today=1 lands with the Today lens already on (shareable;
    // the home rail's "View all →" moved to /food 2026-08-27 — the Food page
    // presents specials better, while this link keeps map+Today reachable).
    if(view==='places' && params.get('today')==='1'){ history.replaceState(null,'','/map'); }   // Today lens retired 2026-10-16 — old links just land on /map
    if(p==='/housing'){ setTimeout(()=>{ const btn=document.querySelector('#svc-filter-group .src-btn:nth-child(2)'); if(btn) btn.click(); },500); }
}

// Handle browser back/forward
window.addEventListener('popstate',function(){
    const p=window.location.pathname.replace(/\/$/,'');
    const view=pathToView[p]||'home';
    switchView(view,true);
    // Re-apply URL filter state for events/sports views — covers the case of
    // navigating back to a filtered URL after switching views, or forward to
    // a previously-filtered state. applyURLStateToView is idempotent and
    // resets defaults when params are absent, so it's safe to call regardless.
    if (view === 'events' || view === 'sports') {
        applyURLStateToView(view);
        if (view === 'events') {
            if (typeof renderEvents === 'function') renderEvents();
        } else {
            if (typeof updateSportsUI === 'function') updateSportsUI();
            if (typeof renderSports === 'function') renderSports();
        }
    } else {
        // Other views — restore default page title.
        updatePageTitleForView(view);
    }
});

window.toggleMobileMenu=function(){
    if(window.innerWidth>1000) return;
    const nav=document.getElementById('top-nav'), overlay=document.getElementById('menu-overlay');
    if(nav.classList.contains('open')){nav.classList.remove('open');overlay.classList.remove('open');setTimeout(()=>{if(!nav.classList.contains('open'))nav.style.display='';},300);}
    else{nav.style.display='flex';void nav.offsetWidth;nav.classList.add('open');overlay.classList.add('open');}
};
const viewLabels={home:'',news:'/ News',events:'/ Events',sports:'/ Sports',places:'/ Map',food:'/ Food',weather:'/ Weather',store:'/ Store',advertise:'/ Advertise'};

let ecwidLoaded = false;
window.loadEcwidStore = function(){
    if(ecwidLoaded) return;
    ecwidLoaded = true;
    const s = document.createElement('script');
    s.setAttribute('data-cfasync','false');
    s.src = 'https://app.shopsettings.com/script.js?128927005&data_platform=code&data_date=2026-04-08';
    s.charset = 'utf-8';
    s.onload = function(){
        if(typeof xProductBrowser === 'function'){
            xProductBrowser("categoriesPerRow=3","views=grid(20,3) list(60) table(60)","categoryView=grid","searchView=list","id=my-store-128927005");
        }
        if(typeof Ecwid !== 'undefined'){
            Ecwid.init();
            Ecwid.OnPageLoaded.add(function(){
                injectEcwidCSS();
                // Kill Mailchimp/newsletter popups (they use Shadow DOM so we must remove the wrapper)
                function killPopups(){
                    document.querySelectorAll('.mcforms-wrapper, [id^="mcforms-"], [id*="PopupSignup"], [class*="mailchimp"], [class*="mc-banner"], [class*="mc-modal"]').forEach(el => el.remove());
                }
                killPopups();
                setTimeout(killPopups, 500);
                setTimeout(killPopups, 1500);
                setTimeout(killPopups, 3000);
                setTimeout(killPopups, 6000);
                setTimeout(killPopups, 10000);
                // Persistent watcher in case they inject late
                new MutationObserver(function(mutations){
                    for(const m of mutations){
                        for(const n of m.addedNodes){
                            if(n.nodeType===1 && (n.classList?.contains('mcforms-wrapper') || n.id?.startsWith('mcforms-'))){
                                n.remove();
                            }
                        }
                    }
                }).observe(document.body, { childList: true, subtree: true });
            });
            // Make cart widgets navigate to store page when clicked outside store
            document.querySelectorAll('.ec-cart-widget').forEach(function(w){
                w.addEventListener('click', function(){
                    const currentView = document.querySelector('.app-view.active');
                    if(currentView && currentView.id !== 'view-store'){
                        switchView('store');
                    }
                });
            });
        }
    };
    document.body.appendChild(s);
};

function injectEcwidCSS(){
    function resizeCategoryCards(){
        document.querySelectorAll('.grid-category').forEach(el => {
            el.style.maxWidth = '90px';
            el.style.flexBasis = '90px';
        });
        // Let images fill naturally inside the constrained card (matches source site)
        document.querySelectorAll('.grid-category__image-spacer').forEach(el => {
            el.style.paddingBottom = '0';
            el.style.height = '60px';
        });
        document.querySelectorAll('.grid-category__image-spacer-inner').forEach(el => {
            el.style.paddingBottom = '0';
        });
        document.querySelectorAll('.grid-category__shadow-inner').forEach(el => {
            el.style.fontSize = '0.7rem';
        });
    }
    resizeCategoryCards();
    setTimeout(resizeCategoryCards, 1000);
    setTimeout(resizeCategoryCards, 3000);
    setTimeout(resizeCategoryCards, 5000);

    const storeEl = document.getElementById('my-store-128927005');
    if(storeEl){
        const observer = new MutationObserver(function(){ resizeCategoryCards(); });
        observer.observe(storeEl, { childList: true, subtree: true });
    }
}

window.switchView=function(view,skipPush){
    if(view==='advertise' && viewerIsMarauder()) view='home';   // Advertise is Marauder-AND-unset-hidden (default-marauder 2026-08-24) — nav click, /advertise deep link, and popstate all funnel here (URL left as typed on skipPush loads, same as the /board fallthrough)
    if(view==='places') initPlacesMap();   // lazy map init; invalidateSize on return visits
    if(view==='food' && typeof renderFoodPage==='function'){ foodShowClosedOn=false; foodShowClosedOff=false; foodSelIso=null; renderFoodPage(); }   // Food page rebuilds on every entry; BOTH per-group closed toggles reset for the quick-look default
    document.querySelectorAll('.app-view').forEach(v=>v.classList.remove('active'));
    document.getElementById(`view-${view}`).classList.add('active');
    document.querySelectorAll('.nav-link').forEach(b=>b.classList.remove('active'));
    const btn=document.getElementById(`nav-${view}`); if(btn) btn.classList.add('active');
    const titleEl=document.getElementById('header-page-title');
    if(titleEl) titleEl.textContent=viewLabels[view]||'';
    window.scrollTo(0,0);
    const path=viewPaths[view]||'/';
    if(!skipPush && window.location.pathname.replace(/\/$/,'')!==path){
        history.pushState({view},'',path);
    }
    // Leaving an Events PAGE (2026-11-25): a nav tap to Events always lands on the full list.
    // (evGoPage and the router/popstate pass skipPush, so they never trip this.)
    if(view==='events' && !skipPush && evPagePref){ evPagePref=null; renderEvents(); writeURLStateForView('events'); }
    // Sync document.title with the new view (filter-aware for events/sports,
    // default site title elsewhere). Called after the pushState so the URL is
    // already correct when the title resolves.
    updatePageTitleForView(view);
    // Lazy-load Ecwid when store is first visited
    if(view==='store') loadEcwidStore();
};

// Cross-feed event de-duplication. getEventKey() is title+date, which assumes
// one event keeps one title across scrape runs. That breaks when a second feed
// (e.g. the MU calendar) publishes its own copy of an event we already carry:
// the two titles differ, so both render as duplicates. We collapse events that
// share the SAME start instant AND the SAME title "head" — the part before the
// first separator (— – : | ·), normalized — which is a tight match (two genuinely
// distinct events almost never share both). On a collision we keep the richer
// copy (ticket/register link, benefits, description, longer title) so a well-
// formed, Free-badged listing wins over a bare calendar duplicate. Events with
// no usable start time or too-short a head pass through untouched (never dropped).
function dedupeEvents(list) {
    if (!Array.isArray(list)) return list;
    const sigOf = e => ((e && e.title) || '').split(/[—–:|·]/)[0].toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    const richness = e => {
        let s = 0;
        if (e.ticketLink) s += 4;
        if (e.registerLink) s += 2;
        if (Array.isArray(e.benefits) && e.benefits.length) s += 2;
        if (e.description) s += 1;
        return s + Math.min((e.title || '').length, 120) / 120;
    };
    const byKey = new Map();
    const passthrough = [];
    for (const e of list) {
        const start = new Date(e && e.date).getTime();
        const sig = sigOf(e);
        if (isNaN(start) || sig.length < 3) { passthrough.push(e); continue; }
        const key = start + '|' + sig;
        const prev = byKey.get(key);
        if (!prev || richness(e) > richness(prev)) byKey.set(key, e);
    }
    return passthrough.concat(Array.from(byKey.values()));
}

async function loadEvents(){
    try{const res=await fetch('events.json'); if(!res.ok) return;
    allEvents=await res.json();
    // Collapse cross-feed duplicates (e.g. the MU calendar adding its own copy
    // of an event we already carry under a different title) before anything else
    // touches the array — see dedupeEvents.
    allEvents = dedupeEvents(allEvents);
    // Borough "Reserve Public Meeting Room" noise is now dropped at SCRAPE time
    // (scrape.js post-override sweep, 2026-07-28) — the render-time
    // BOROUGH_NOISE_TITLES filter that lived here was retired; unenriched
    // placeholders never reach events.json.
    // Pre-parse date strings to millisecond timestamps once, attached as
    // _dateMs. Filter and sort hot paths reference _dateMs instead of
    // calling `new Date(e.date)` (which allocates a Date and reparses the
    // string each time). With ~1200 events, a single render's filter+sort
    // would otherwise allocate 2000+ Date objects; this caches them once at
    // load. NaN/invalid dates fall to 0 — safer than throwing in a sort
    // comparator. Display code still uses `new Date(e.date)` since locale
    // formatting needs the Date object, not just a timestamp.
    for (const ev of allEvents) {
        const t = new Date(ev.date).getTime();
        ev._dateMs = isNaN(t) ? 0 : t;
    }
    allEvents.sort((a, b) => a._dateMs - b._dateMs);
    // Apply URL filter params if the user landed on /events or /sports with
    // a query string (deep link, bookmark, shared link). Done BEFORE the first
    // render so the result reflects the URL on initial paint — no flash of
    // unfiltered content.
    const _initialPath = window.location.pathname.replace(/\/$/, '');
    const _initialView = pathToView[_initialPath];
    if (_initialView === 'events' || _initialView === 'sports') {
        applyURLStateToView(_initialView);
    }
    renderEvents(); renderSports();
    loadFeatured();   // featured slider (2026-11-11) — gated + rendered once events are in
    // Fan-reported scores (2026-11-11): overlay after first paint; re-render only if any applied.
    loadFanScores().then(n => { if (n) renderSports(); });
    if (currentNews.length > 0) renderNewsUI();
    // Load sibling meta for the "last updated" indicator. Failing quietly is fine —
    // the file may not exist on first deploy before the scraper has run.
    try {
        const metaRes = await fetch('events-meta.json', { cache: 'no-store' });
        if (metaRes.ok) {
            const meta = await metaRes.json();
            renderLastUpdated(meta.generatedAt);
        }
    } catch (_) { /* silent */ }
    }catch(e){console.error('Events load error:',e);}
}

// Render the homepage's "updated X ago" line. Reads from the scraper-written
// events-meta.json. The threshold for calling it "stale" is 3 hours — our cron runs
// hourly, so anything past 3 hours means 2+ consecutive runs failed.
function renderLastUpdated(iso) {
    if (!iso) return;
    const then = new Date(iso);
    if (isNaN(then)) return;
    const now = new Date();
    const diffMin = Math.max(0, Math.round((now - then) / 60000));
    let label;
    if (diffMin < 2) label = 'Just updated';
    else if (diffMin < 60) label = `Updated ${diffMin} min ago`;
    else if (diffMin < 120) label = 'Updated 1 hour ago';
    else if (diffMin < 24 * 60) label = `Updated ${Math.floor(diffMin / 60)} hours ago`;
    else label = `Updated ${Math.floor(diffMin / (24 * 60))} days ago`;
    const stale = diffMin > 180;
    const suffix = stale ? ' ⚠️' : '';
    // Footer indicator — visible across all views. (Previously also written
    // to a #home-last-updated pill on the home view, but that duplicated the
    // footer message in close visual proximity. Footer is the canonical
    // location now since it's seen on every page.)
    const footerEl = document.getElementById('footer-last-updated');
    if (footerEl) {
        footerEl.textContent = label + suffix;
        footerEl.classList.toggle('stale', stale);
    }
}

/* ==================== EVENTS PAGE — ONE-ROW FILTER (2026-11-12) ====================
   One icon row under the Events toolbar replaces the source pills, the per-source
   sub-category chips, the 👨‍👩‍👧 / 🍕 / 🎁 toolbar toggles, the ⭐ Favs toolbar button and
   the Filter ▾ panel. Every chip is a lens with OR semantics ("show me any of these");
   nothing is filtered until a chip is on. The row is identity-aware (defaults differ
   for Locals and Marauders), empty chips hide themselves (counted against ALL future
   rows, not the loaded window), and the ＋ chip opens the full list grouped
   Where / What — tapping an item there turns it on right away.

   State: evOn (Set of chip keys) — persisted in mapp_interests, a display setting
   that survives Clear Favs (like mapp_shown_sources). For a Marauder, a Where chip
   for a hidden-by-affiliation source (PM, Borough, Manor, the Other family) is the
   relocated Uncommon-picker 👁 Show bit: turning it on writes the shownSources key
   (visible site-wide, lens here), turning it off removes it. Locals never have hidden
   places, so for them Where chips are pure lenses.

   Kids & Family reads kidFriendly; Free Food / Free Stuff read benefits; the rest
   read events.interests[] (scripts/interests.js). ⭐ reads isEventFavorited.
   URL state: ?i=a,b (legacy ?kid=1 / ?food=1 / ?stuff=1 / ?src= / ?tag= are read as
   aliases, never written). No Hard Rule 7 exposure: this is display only.
   ================================================================================= */
const INT_KEY = 'mapp_interests';     // JSON array of active chip keys — display setting, survives Clear Favs
const INT_HINT_KEY = 'mapp_int_hint'; // '1' once a chip has been tapped — retires the first-visit hint line
const INT_BADGE_PM = '<span class="int-badge int-badge-pm">PM</span>';
const INT_BADGE_MU = '<span class="int-badge int-badge-mu">MU</span>';
const INT_LINK_HTML = '<span class="int-arr">›</span>';

// kind: fav | where | link | what.  aud: both | townie | student (who can see the chip at all).
// def: both | townie | student | none (on the bar by default).  hidden: the shownSources key when the
// source is hidden by affiliation (student view) — the chip doubles as the Show bit.
const EV_CHIPS = [
    { k: 'fav',       kind: 'fav',   ic: '⭐', l: 'My favorites',       hint: 'Teams, clubs and places you follow',          aud: 'both',    def: 'both',    test: e => isEventFavorited(e) },
    { k: 'PM',        kind: 'where', ic: INT_BADGE_PM, l: 'Penn Manor', hint: 'School district events',                       aud: 'both',    def: 'townie',  hidden: 'PM',        test: e => (e.tags || []).includes('PM') },
    { k: 'Borough',   kind: 'where', ic: '🌳', l: 'Borough',            hint: 'Millersville Borough',                         aud: 'both',    def: 'townie',  hidden: 'Borough',   test: e => (e.tags || []).includes('Borough') },
    { k: 'Manor',     kind: 'where', ic: '🪶', l: 'Manor Twp.',         hint: 'Manor Township',                               aud: 'both',    def: 'townie',  hidden: 'Manor',     test: e => (e.tags || []).includes('Manor') },
    { k: 'MU',        kind: 'where', ic: INT_BADGE_MU, l: 'MU',         hint: 'Millersville University public events',       aud: 'townie',  def: 'townie',  test: e => (e.tags || []).includes('MU') },
    { k: 'campus',    kind: 'where', ic: '🎓', l: 'Campus Life',        hint: 'Everything happening on campus',               aud: 'student', def: 'student', test: e => (e.tags || []).includes('MU') },
    { k: 'Raney',     kind: 'where', ic: '🍷', l: 'Raney Cellars',      hint: 'Food trucks, trivia, live music',             aud: 'both',    def: 'none',    hidden: 'Raney',     test: e => (e.tags || []).includes('Raney Cellars') },
    { k: 'Phantom',   kind: 'where', ic: '🎸', l: 'Phantom Power',      hint: 'Shows at Phantom Power',                      aud: 'both',    def: 'none',    hidden: 'Phantom',   test: e => { const t = e.tags || []; return t.includes('Phantom Power') || (t.includes('Other') && t.includes('Live Music')); } },
    { k: 'VFW',       kind: 'where', ic: '🎖️', l: 'VFW',               hint: 'Fish fries and events at the VFW',            aud: 'both',    def: 'none',    hidden: 'VFW',       test: e => (e.tags || []).includes('VFW') },
    { k: 'Jacks',     kind: 'where', ic: '🍻', l: 'Jack’s Tavern',      hint: 'Events at Jack’s',                            aud: 'both',    def: 'none',    hidden: 'Jacks',     test: e => (e.tags || []).includes("Jack's Tavern") },
    { k: 'Community', kind: 'where', ic: '🎉', l: 'Community',          hint: 'Community-submitted events',                  aud: 'both',    def: 'none',    hidden: 'Community', test: e => { const t = e.tags || []; return t.includes('Community') || (t.includes('Other') && !t.includes('Live Music')); } },
    { k: 'sports',    kind: 'link',  ic: '🏆', l: 'Sports',             hint: 'MU athletics, club sports and Penn Manor games', aud: 'both',  def: 'both' },
    { k: 'family',    kind: 'what',  ic: '👨‍👩‍👧', l: 'Kids & Family',   hint: 'Events that are for kids',                    aud: 'townie',  def: 'townie',  test: e => !!e.kidFriendly },
    { k: 'music',     kind: 'what',  ic: '🎵', l: 'Music',              hint: 'Concerts, live music, school ensembles',      aud: 'both',    def: 'both' },
    { k: 'arts',      kind: 'what',  ic: '🎭', l: 'Arts & Theatre',     hint: 'Plays, dance, galleries, film',               aud: 'both',    def: 'both' },
    { k: 'food',      kind: 'what',  ic: '🍴', l: 'Food & Drink',       hint: 'Food trucks, fish fries, trivia, tastings',   aud: 'both',    def: 'townie' },
    { k: 'civic',     kind: 'what',  ic: '🏛️', l: 'Meetings & Civic',  hint: 'Council, supervisors, school board, PTO',     aud: 'townie',  def: 'none' },
    { k: 'crafts',    kind: 'what',  ic: '🧶', l: 'Crafts & Making',    hint: 'Workshops and craft nights',                  aud: 'both',    def: 'none' },
    { k: 'causes',    kind: 'what',  ic: '🤝', l: 'Volunteer & Causes', hint: 'Drives, fundraisers, cleanups',               aud: 'both',    def: 'none' },
    { k: 'active',    kind: 'what',  ic: '🏃', l: 'Outdoors & Fitness', hint: '5Ks, hikes, rides, wellness',                 aud: 'both',    def: 'none' },
    { k: 'learn',     kind: 'what',  ic: '📚', l: 'Talks & Learning',   hint: 'Lectures, author talks, info sessions',       aud: 'both',    def: 'none' },
    { k: 'freefood',  kind: 'what',  ic: '🍕', l: 'Free Food',          hint: 'Campus events with free food',                aud: 'student', def: 'student', test: e => (e.benefits || []).includes('Free Food') },
    { k: 'freestuff', kind: 'what',  ic: '🎁', l: 'Free Stuff',         hint: 'Giveaways and swag',                          aud: 'student', def: 'student', test: e => (e.benefits || []).includes('Free Stuff') },
    { k: 'greek',     kind: 'what',  ic: '🏺', l: 'Greek Life',         hint: 'Fraternity and sorority events',              aud: 'student', def: 'none' },
    { k: 'reshall',   kind: 'what',  ic: '🏠', l: 'Res Halls',          hint: 'Residence hall events',                       aud: 'student', def: 'none' }
];
EV_CHIPS.forEach(d => { if (!d.test && d.kind === 'what') d.test = e => Array.isArray(e.interests) && e.interests.includes(d.k); });
const EV_CHIP_BY = Object.fromEntries(EV_CHIPS.map(d => [d.k, d]));
// Legacy ?tag= values (the retired per-source sub-chips) → chip keys, for old shared links.
const EV_LEGACY_TAG_KEYS = { 'Music/Arts': 'music', 'Board/PTO': 'civic', 'Greek Life': 'greek', 'Residence Halls': 'reshall', 'Fundraising': 'causes', 'Health/Wellness': 'active', 'Arts Concert / Performance': 'arts', 'Meetings': 'civic' };

function evIdentity() { return viewerIsMarauder() ? 'student' : 'townie'; }
function evChipVisible(d) { return d.aud === 'both' || d.aud === evIdentity(); }
function evChipDefault(d) { return d.def === 'both' || d.def === evIdentity(); }
// A Where chip whose source the viewer's affiliation hides (Marauder view). For Locals this is never true.
function evChipIsHiddenPlace(d) { return !!(d.hidden && typeof isSourceHiddenByAffiliation === 'function' && isSourceHiddenByAffiliation(d.hidden)); }
function evChipShown(d) { return evChipIsHiddenPlace(d) && typeof isSourceHidden === 'function' && !isSourceHidden(d.hidden); }
// A chip the viewer follows, by ANY feed pref that maps to it (2026-11-13): interest:* and
// family-events for the What chips, the source / place prefs for the Where chips, and the
// MU category prefs folded onto the matching What chip (mu-arts → arts, pm-music → music …).
const EV_CHIP_FOLLOW_PREFS = {
    PM: p => p.indexOf('pm-') === 0,
    Borough: p => p === 'borough-all',
    Manor: p => p === 'manor-all',
    MU: p => p.indexOf('mu-') === 0 || p.indexOf('clubs-') === 0,
    campus: p => p.indexOf('mu-') === 0 || p.indexOf('clubs-') === 0,
    Raney: p => p === 'raney-cellars-all',
    Phantom: p => p === 'other-phantom',
    VFW: p => p === 'other-vfw',
    Jacks: p => p === 'jacks-tavern-all',
    Community: p => p === 'other-community',
    family: p => p === 'family-events',
    music: p => p === 'interest:music' || p === 'pm-music',
    arts: p => p === 'interest:arts' || p === 'mu-arts' || p === 'clubs-arts',
    causes: p => p === 'interest:causes' || p === 'clubs-service',
    freefood: p => p === 'hub-all' || p === 'jesus-dogs-all' || p === 'backyard-all'
};
function evChipFollowed(d) {
    if (!feedPrefs || !feedPrefs.length) return false;
    const test = EV_CHIP_FOLLOW_PREFS[d.k] || (p => p === 'interest:' + d.k);
    for (let i = 0; i < feedPrefs.length; i++) { const p = feedPrefs[i]; if (typeof p === 'string' && test(p)) return true; }
    return false;
}
function evSaveOn() { try { localStorage.setItem(INT_KEY, JSON.stringify([...evOn])); } catch (e) {} }
function evLoadOn() {
    try { const arr = JSON.parse(localStorage.getItem(INT_KEY)); evOn = new Set(Array.isArray(arr) ? arr.filter(k => EV_CHIP_BY[k]) : []); }
    catch (e) { evOn = new Set(); }
}
// Drop chips the new identity can't see (called from pruneStaleStateForAffiliation).
function evPruneForAffiliation() {
    let changed = false;
    for (const k of Array.from(evOn)) { const d = EV_CHIP_BY[k]; if (!d || !evChipVisible(d) || d.kind === 'link') { evOn.delete(k); changed = true; } }
    if (changed) evSaveOn();
}
// Rows a chip is counted against: every FUTURE non-sport, non-signup event the viewer may see,
// ignoring the hidden-source gate (so a hidden place still earns its chip in the picker).
let _evBaseCache = { at: 0, len: 0, rows: [] };
function evBaseRows() {
    if (!allEvents || !allEvents.length) return [];
    const today = toDateStr(todayMidnight());
    if (_evBaseCache.len === allEvents.length && _evBaseCache.day === today && _evBaseCache.aff === muAffiliation) return _evBaseCache.rows;
    const rows = allEvents.filter(e => !isSportEvent(e) && !isPMSportByTitle(e) && !isSignupOnly(e) && !isHiddenForViewer(e) && localDateStr(e.date) >= today);
    _evBaseCache = { len: allEvents.length, day: today, aff: muAffiliation, rows };
    return rows;
}
function evChipCounts() {
    const rows = evBaseRows(); const c = {};
    for (const d of EV_CHIPS) { if (!d.test) continue; let n = 0; for (const e of rows) if (d.test(e)) n++; c[d.k] = n; }
    return c;
}
function evHasEventPrefs() { return !!(feedPrefs && feedPrefs.length && feedPrefs.some(p => eventFeedIds.has(p) || (typeof p === 'string' && p.startsWith('club:')))); }
function evChipHTML(d, on) {
    if (d.kind === 'link') return `<button type="button" class="int-chip int-link" onclick="evToggleChip('${d.k}')" title="${escHtml(d.l)}" aria-label="${escHtml(d.l)}">${d.ic}${INT_LINK_HTML}</button>`;
    return `<button type="button" class="int-chip${on ? ' active' : ''}" data-k="${d.k}" onclick="evToggleChip('${d.k}')" aria-pressed="${on ? 'true' : 'false'}" title="${escHtml(d.l)}" aria-label="${escHtml(d.l)}">${d.ic}</button>`;
}
// The bar: defaults for this identity ∪ anything on ∪ hidden places currently Shown — minus empties
// (an active chip is never hidden). ⭐ only once the viewer follows something that has events.
function renderEvRow() {
    const row = document.getElementById('ev-int-row');
    if (!row) return;
    const counts = evChipCounts();
    const hasPrefs = evHasEventPrefs();
    let html = '', lastKind = null;
    for (const d of EV_CHIPS) {
        if (!evChipVisible(d)) continue;
        const on = evOn.has(d.k);
        let show;
        if (d.kind === 'link') show = true;
        else if (d.kind === 'fav') show = on || (hasPrefs && (counts.fav || 0) > 0);
        else show = on || ((evChipDefault(d) || evChipShown(d) || evChipFollowed(d)) && (counts[d.k] || 0) > 0);   // 2026-11-13: followed interests ride the bar
        if (!show) continue;
        if (lastKind && d.kind !== lastKind && !(lastKind === 'where' && d.kind === 'link')) html += '<span class="int-sep" aria-hidden="true"></span>';
        lastKind = d.kind;
        html += evChipFollowed(d) ? evChipHTML(d, on).replace('class="int-chip', 'class="int-chip int-followed') : evChipHTML(d, on);
    }
    html += '<button type="button" class="int-chip int-more" onclick="openInterestPicker()" title="More" aria-label="More filters">＋</button>';
    row.innerHTML = html;
    // ✕ clear: visible whenever a chip is on or the window grew
    const clearBtn = document.getElementById('ev-clear-btn');
    if (clearBtn) clearBtn.style.visibility = (evOn.size || evDaysVisible !== INITIAL_DAYS) ? 'visible' : 'hidden';
    renderEvNote();
}
// The line under the row: "Showing … · Show everything" (+ the "You follow" strip when ⭐ is on),
// or the one-time first-visit hint.
function renderEvNote() {
    const note = document.getElementById('ev-int-note');
    if (!note) return;
    if (!evOn.size) {
        let hintSeen = false; try { hintSeen = localStorage.getItem(INT_HINT_KEY) === '1'; } catch (e) {}
        note.innerHTML = hintSeen ? '' : '<p class="int-hint">Tap an icon to see just those events. Pick more than one to mix them.</p>';
        return;
    }
    const labels = Array.from(evOn).map(k => EV_CHIP_BY[k]).filter(Boolean).map(d => `${d.ic} ${escHtml(d.l)}`).join(' + ');
    let html = `<div class="int-blurb"><span>Showing ${labels}</span><a href="#" onclick="event.preventDefault();clearEventFilters();">Show everything</a></div>`;
    if (evOn.has('fav')) {
        const prefs = (feedPrefs || []).filter(p => typeof p === 'string' && (eventFeedIds.has(p) || p.startsWith('club:')));
        html += '<div class="int-fav-strip"><span class="int-fav-lbl">You follow</span>'
            + prefs.map(p => `<span class="int-fav-chip">★ ${escHtml(resolvePrefLabel(p))}<button type="button" onclick="evUnfollow(${JSON.stringify(p).replace(/"/g, '&quot;')})" aria-label="Unfollow ${escHtml(resolvePrefLabel(p))}">✕</button></span>`).join('')
            + '<button type="button" class="int-fav-add" onclick="openFeedSettings()">＋ Add</button></div>';
    }
    note.innerHTML = html;
}
window.evToggleChip = function(k) {
    const d = EV_CHIP_BY[k];
    if (!d || !evChipVisible(d)) return;
    if (d.kind === 'link') { if (typeof switchView === 'function') switchView('sports'); return; }
    const turningOn = !evOn.has(k);
    if (turningOn) evOn.add(k); else evOn.delete(k);
    // Hidden place (Marauder view): the chip IS the Show bit.
    if (evChipIsHiddenPlace(d)) {
        if (turningOn) shownSources.add(d.hidden);
        else { shownSources.delete(d.hidden); if (d.hidden === 'PM') { shownSources.delete('pm-music'); shownSources.delete('pm-board'); } }
        saveShownSources();
        if (typeof renderHomeFeed === 'function') renderHomeFeed();   // the home timeline runs the same gate
    }
    evSaveOn();
    try { localStorage.setItem(INT_HINT_KEY, '1'); } catch (e) {}
    try { if (typeof gtag === 'function') gtag('event', 'interest_chip', { chip: k, state: turningOn ? 'on' : 'off', audience: evIdentity() === 'townie' ? 'townies' : 'marauders' }); } catch (e) {}
    renderEvents();
    writeURLStateForView('events');
};
window.evUnfollow = function(prefId) {
    if (!feedPrefs || !prefId) return;
    const idx = feedPrefs.indexOf(prefId);
    if (idx < 0) return;
    feedPrefs.splice(idx, 1);
    if (feedPrefs.length === 0) { localStorage.removeItem(FEED_KEY); feedPrefs = null; evOn.delete('fav'); evSaveOn(); }
    else localStorage.setItem(FEED_KEY, JSON.stringify(feedPrefs));
    if (typeof setFeedDotVisible === 'function') setFeedDotVisible(!!(feedPrefs && feedPrefs.length > 0));
    if (typeof resendNotificationPrefs === 'function') resendNotificationPrefs();
    showToast(`Removed: ${resolvePrefLabel(prefId)}`);
    renderEvents();
    writeURLStateForView('events');
};
// ☆ Follow on the event sheet RETIRED 2026-11-25 (Adam: ⚙️ and the ＋ sheet cover it) —
// evFollowButtonHTML / evFollowFromSheet are gone (retire-don't-dorm). The sheet's bottom bar
// opens the event's PAGE instead, and the page head carries the ☆ (team-page precedent).
/* ==================== EVENTS: PAGES (/events?f=<pref id>) — 2026-11-25 ====================
   A page is the Events list narrowed to ONE followable thing: a place (raney-cellars-all),
   a club (club:<name>), a feed (mu-arts, pm-music …) or an interest (interest:music). Its
   rows are whatever lib/eventMatch.js says belongs to that pref id — eventMatchesFeed(e,
   [prefId]) — so a page always lists exactly what following it would star. That is a
   READ-ONLY use of the matcher: no Hard Rule 7 exposure, nothing to mirror in PHP.
   The param is f ("feed id"), not p — the router consumes ?p=/path (404.html redirect).

   Transient, like the Sports team view: evOn / mapp_interests are never touched, the
   sticky toolbar + chip row hide, and "‹ All events" (or a nav tap) exits. Sport pref ids
   are NOT pages (teams have the Sports team view) — evPageInfo returns null for them.

   Gates: the AUDIENCE gate (isHiddenForViewer) always applies. The hidden-source gate
   does NOT (Adam, 2026-11-25: "if they can find it they should be able to visit the
   page" — same as the team view's "a team implies its source").
   ========================================================================================== */
// Pref ids whose page borrows an Events-row chip's icon / name / hint.
const EV_PAGE_CHIP = { 'raney-cellars-all': 'Raney', 'other-phantom': 'Phantom', 'other-vfw': 'VFW', 'jacks-tavern-all': 'Jacks', 'other-community': 'Community', 'borough-all': 'Borough', 'manor-all': 'Manor', 'family-events': 'family' };
// Pref ids whose ⚙️ label needs its school / place spelled out to stand alone on a page.
const EV_PAGE_NAMES = {
    'pm-music': ['🎵', 'Penn Manor Music & Arts'], 'pm-board': ['📋', 'Penn Manor Board & PTO'],
    'mu-arts': ['🎭', 'MU Arts & Performances'], 'mu-public': ['📢', 'MU Public Events'], 'mu-alumni': ['🎓', 'MU Alumni Events'],
    'clubs-all': ['🎓', 'MU GetInvolved'], 'clubs-social': ['🎉', 'MU Social Clubs'], 'clubs-arts': ['🎭', 'MU Club Arts & Performance'], 'clubs-service': ['🤝', 'MU Service & Community'],
    'hub-all': ['🥪', 'The HUB'], 'jesus-dogs-all': ['🌭', 'Free Hot Dog Thursdays'], 'backyard-all': ['😊', 'The Backyard']
};
// The tag pill a page's bar makes redundant on the event sheet (clubs: the org tag itself).
const EV_PAGE_TAG = { 'raney-cellars-all': 'Raney Cellars', 'jacks-tavern-all': "Jack's Tavern", 'jesus-dogs-all': 'Jesus Dogs', 'backyard-all': 'The Backyard', 'hub-all': 'HUB', 'other-community': 'Community', 'mu-public': 'Public Event' };

// prefId → { icon, name, hint } or null when the id is not a page (unknown ids, sport prefs).
function evPageInfo(prefId) {
    if (!prefId || typeof prefId !== 'string') return null;
    if (prefId.indexOf('club:') === 0) return prefId.length > 5 ? { icon: '🎓', name: prefId.slice(5), hint: '' } : null;
    // interest:<key> only for the registered interest feeds (eventFeedIds) — never a chip
    // that merely shares a key (family-events is its own id; Free Food / Free Stuff have none).
    const chipKey = EV_PAGE_CHIP[prefId] || (prefId.indexOf('interest:') === 0 && eventFeedIds.has(prefId) ? prefId.slice(9) : null);
    const d = chipKey ? EV_CHIP_BY[chipKey] : null;
    if (d && (d.kind === 'where' || d.kind === 'what')) return { icon: d.ic, name: d.l, hint: d.hint || '' };
    if (EV_PAGE_NAMES[prefId]) return { icon: EV_PAGE_NAMES[prefId][0], name: EV_PAGE_NAMES[prefId][1], hint: '' };
    if (!eventFeedIds.has(prefId)) return null;
    for (const g of Object.values(feedSections.events.groups)) {
        const s = (g.subs || []).find(x => x.id === prefId);
        if (s) return { icon: s.icon || '📅', name: s.label, hint: '' };
    }
    return null;
}
function evPageMatches(e, prefId) { return !!(window.eventMatchModule && window.eventMatchModule.eventMatchesFeed(e, [prefId])); }
// Club ids are free text, so a club page must be backed by at least one event in the feed —
// a hand-typed ?f=club:anything cannot mint a page. (Before events.json lands the id is
// accepted provisionally; renderEvents re-checks once the data is in.)
function evPageValid(prefId) {
    if (!evPageInfo(prefId)) return false;
    if (prefId.indexOf('club:') !== 0 || !allEvents || !allEvents.length) return true;
    return allEvents.some(e => evPageMatches(e, prefId));
}
// The page's rows: every event from today on that the matcher gives this pref id, minus
// signup-only rows and anything the viewer's AUDIENCE may not see. Games included (a club's
// page lists its games too). Deliberately NOT run through isEventFromHiddenSource.
function evPageRows(prefId) {
    const today = toDateStr(todayMidnight());
    return (allEvents || []).filter(e => !isSignupOnly(e) && !isHiddenForViewer(e) && localDateStr(e.date) >= today && evPageMatches(e, prefId));
}
// Event sheet bottom bar for a non-team event → { html, tag } or null. Target = the same
// "best pref id" the retired ☆ used (suggestFeedIdForEvent). Fail-closed: no target, no
// page name, or an event its own page would not list ⇒ no bar.
function evPageBarFor(e) {
    if (typeof suggestFeedIdForEvent !== 'function') return null;
    const prefId = suggestFeedIdForEvent(e, false);
    const info = prefId ? evPageInfo(prefId) : null;
    if (!info || !evPageMatches(e, prefId)) return null;
    const n = evPageRows(prefId).length;
    const html = `<a href="${viewPaths.events}?f=${encodeURIComponent(prefId)}" class="ev-team-bar" data-pref="${escHtml(prefId)}" aria-label="See all ${escHtml(info.name)} events" onclick="event.preventDefault();window.destroyEventDetailsMiniMap();this.closest('.event-details-overlay').remove();evGoPage(this.getAttribute('data-pref'))">`
        + `<span class="ev-team-glyph" aria-hidden="true">${info.icon}</span>`
        + `<span class="ev-team-txt"><span class="ev-team-name">${escHtml(info.name)}</span>`
        + (info.hint ? `<span class="ev-team-sub">${escHtml(info.hint)}</span>` : '')
        + `<span class="ev-team-sub">${n ? n + ' coming up' : 'Nothing coming up right now'}</span>`
        + `</span><span class="ev-team-cta">All events ›</span></a>`;
    return { html, tag: prefId.indexOf('club:') === 0 ? prefId.slice(5) : (EV_PAGE_TAG[prefId] || null) };
}
// Hide / show the list chrome (sticky toolbar, chip row, note) — a page has its own head.
function evSetPageChrome(on) {
    const sticky = document.querySelector('#view-events .sticky-nav-bar');
    if (sticky) sticky.style.display = on ? 'none' : '';
}
function renderEvPage() {
    const container = document.getElementById('ev-events-container');
    if (!container) return;
    if (!allEvents || allEvents.length === 0) { container.innerHTML = renderSkeletonRows(6); return; }
    const prefId = evPagePref, info = evPageInfo(prefId);
    if (!info) return;
    const rows = evPageRows(prefId);
    const isFav = !!(feedPrefs && feedPrefs.indexOf(prefId) !== -1);
    const sub = [info.hint, rows.length ? rows.length + ' coming up' : ''].filter(Boolean).join(' · ');
    // Head = the Sports team view's head (same classes): icon · name · sub-line · ☆.
    let html = `<a href="${viewPaths.events}" class="ev-page-back" onclick="event.preventDefault();evExitPage()">‹ All events</a>`
        + `<div class="sp-team-head"><div class="sp-team-title"><span class="sp-team-icon">${info.icon}</span>`
        + `<span class="sp-team-name"><span>${escHtml(info.name)}</span>${sub ? `<span class="sp-team-sub">${escHtml(sub)}</span>` : ''}</span>`
        + `<button type="button" class="sp-team-star${isFav ? ' active' : ''}" onclick="evPageStar(this)" title="${isFav ? 'Remove from favorites' : 'Add to favorites'}" aria-label="${isFav ? 'Remove from favorites' : 'Add to favorites'}">${isFav ? '★' : '☆'}</button>`
        + `</div></div>`;
    if (!rows.length) {
        html += `<div class="empty-state"><p>Nothing scheduled for ${escHtml(info.name)} right now.</p><p style="font-size:0.82rem;color:var(--text-muted);margin-top:4px;">New events come in hourly. Tap ☆ to follow and they will show up starred when they do.</p></div>`;
    } else {
        const rowNow = new Date();
        // isFirst=false on every group: the toolbar that names the first day is hidden here.
        html += groupEventsByDay(rows).map(g => buildDayGroupHTML(g, e => buildTimelineItem(e, rowNow, { showLocation: true }), false, null, 'ev-day-sheet')).join('');
        html += `<div class="load-more-note">That's everything scheduled for ${escHtml(info.name)}.</div>`;
    }
    container.innerHTML = html;
    if (typeof refreshDayLabels === 'function') refreshDayLabels();
}
// Enter a page from anywhere (the event sheet's bottom bar). The page URL is PUSHED, so Back
// returns the visitor to wherever they opened the event.
window.evGoPage = function(prefId) {
    if (!evPageValid(prefId)) return;
    evPagePref = prefId;
    switchView('events', true);   // skipPush — the push below carries ?f=
    history.pushState({ view: 'events' }, '', viewPaths.events + '?f=' + encodeURIComponent(prefId));
    renderEvents();
    updatePageTitleForView('events');
    window.scrollTo(0, 0);
    try { if (typeof gtag === 'function') gtag('event', 'event_page', { pref: prefId, audience: evIdentity() === 'townie' ? 'townies' : 'marauders' }); } catch (err) {}
};
window.evExitPage = function() {
    evPagePref = null;
    renderEvents();
    writeURLStateForView('events');
    window.scrollTo(0, 0);
};
// ☆ in the page head — the one Follow control outside ⚙️ / the ＋ sheet for a place or club.
window.evPageStar = function(btn) {
    if (!evPagePref) return;
    toggleCardFavorite(evPagePref, btn);
    if (typeof resendNotificationPrefs === 'function') resendNotificationPrefs();
    if ((!feedPrefs || !feedPrefs.length) && evOn.has('fav')) { evOn.delete('fav'); evSaveOn(); }   // last follow gone: retire the ⭐ lens with it
};
// Row glyphs (Events page only): up to two interest icons the viewer's row can act on.
function evRowGlyphs(e) {
    if (!Array.isArray(e.interests) || !e.interests.length) return '';
    const out = [];
    for (const k of e.interests) {
        const d = EV_CHIP_BY[k];
        if (!d || d.kind !== 'what' || !evChipVisible(d)) continue;
        out.push(`<span class="tl-int" title="${escHtml(d.l)}">${d.ic}</span>`);
        if (out.length === 2) break;
    }
    return out.join('');
}
// ＋ sheet: every chip the viewer can see, grouped Where / What. Tapping turns it on immediately
// (the list updates behind the sheet) and the chip joins the bar.
window.openInterestPicker = function() {
    const counts = evChipCounts();
    const overlay = document.createElement('div');
    overlay.id = 'interest-picker-overlay';
    overlay.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;background:rgba(0,0,0,0.55);z-index:9999;display:flex;align-items:flex-end;justify-content:center;';
    overlay.onclick = function(ev) { if (ev.target === overlay) overlay.remove(); };
    const sheet = document.createElement('div');
    sheet.className = 'int-sheet';
    const item = d => {
        const on = evOn.has(d.k);
        // ☆ Follow (2026-11-12, step 5): interests are feed prefs now — `interest:<key>`,
        // or `family-events` for Kids & Family. Perks (Free Food / Free Stuff) have none.
        const prefId = evInterestPrefId(d.k);
        const fol = prefId && feedPrefs && feedPrefs.indexOf(prefId) !== -1;
        const star = prefId ? `<span role="button" tabindex="0" class="int-pick-star${fol ? ' on' : ''}" data-k="${d.k}" title="${fol ? 'Following — in your ★, push and calendar' : 'Follow: ★ on rows, daily push, calendar'}" onclick="event.stopPropagation();evPickerFollow('${d.k}', this)">${fol ? '★' : '☆'}</span>` : '';
        return `<button type="button" class="int-pick${on ? ' on' : ''}" data-k="${d.k}" onclick="evPickerToggle('${d.k}', this)"><span class="int-pick-ic">${d.ic}</span><span class="int-pick-lbl"><b>${escHtml(d.l)}</b><small>${escHtml(d.hint)} · ${counts[d.k] || 0} coming up</small></span>${star}<span class="int-pick-chk" aria-hidden="true">${on ? '✓' : ''}</span></button>`;
    };
    const where = EV_CHIPS.filter(d => d.kind === 'where' && evChipVisible(d));
    const what = EV_CHIPS.filter(d => d.kind === 'what' && evChipVisible(d));
    sheet.innerHTML = `<h3 style="margin:0 0 4px;font-size:1.05rem;">What do you want to see?</h3>`
        + `<p class="int-pick-sub">Tap to turn something on — it shows on your bar and the list updates behind this.</p>`
        + (where.length ? '<h4 class="int-pick-h">Where</h4>' + where.map(item).join('') : '')
        + '<h4 class="int-pick-h">What</h4>' + what.map(item).join('')
        + `<div class="int-pick-foot"><a href="#" onclick="event.preventDefault();document.getElementById('interest-picker-overlay').remove();openFeedSettings();">⭐ Teams, clubs and places you follow live in Favorites →</a><button type="button" class="btn btn-sm" style="background:var(--navy);color:#fff;" onclick="document.getElementById('interest-picker-overlay').remove()">Done</button></div>`;
    overlay.appendChild(sheet);
    document.body.appendChild(overlay);
};
// Pref id behind an interest chip (2026-11-12, step 5): family → the existing family-events
// pref; the classifier keys → interest:<key>; perks and Where chips → none.
function evInterestPrefId(k) {
    if (k === 'family') return 'family-events';
    const d = EV_CHIP_BY[k];
    if (!d || d.kind !== 'what' || k === 'freefood' || k === 'freestuff') return null;
    return 'interest:' + k;
}
window.evPickerFollow = function(k, el) {
    const prefId = evInterestPrefId(k);
    if (!prefId) return;
    toggleCardFavorite(prefId, null);   // persists + surgical ★ refresh on visible rows
    const on = !!(feedPrefs && feedPrefs.indexOf(prefId) !== -1);
    if (el) { el.classList.toggle('on', on); el.textContent = on ? '★' : '☆'; }
    if (typeof resendNotificationPrefs === 'function') resendNotificationPrefs();
    if (!on && (!feedPrefs || !feedPrefs.length)) { evOn.delete('fav'); evSaveOn(); }
    renderEvRow();
};
window.evPickerToggle = function(k, btn) {
    evToggleChip(k);
    const on = evOn.has(k);
    if (btn) { btn.classList.toggle('on', on); const chk = btn.querySelector('.int-pick-chk'); if (chk) chk.textContent = on ? '✓' : ''; }
};
window.setEvMode = function(){};
// Legacy no-op stubs — the Events/Sports toolbars no longer have prev/next nav
// since the day-grouped infinite-scroll replaces week-paging. Kept so any stale
// onclick handlers or external callers don't throw.
window.evNavPrev = function(){};
window.evNavNext = function(){};
window.clearEventFilters = function() {
    // Hidden places that were on go back to hidden (Marauder view).
    for (const k of Array.from(evOn)) {
        const d = EV_CHIP_BY[k];
        if (d && evChipIsHiddenPlace(d)) { shownSources.delete(d.hidden); if (d.hidden === 'PM') { shownSources.delete('pm-music'); shownSources.delete('pm-board'); } }
    }
    saveShownSources();
    evOn.clear(); evSaveOn();
    evDaysVisible = INITIAL_DAYS;
    if (typeof renderHomeFeed === 'function') renderHomeFeed();
    renderEvents();
    writeURLStateForView('events');
    window.scrollTo({ top: 0, behavior: 'smooth' });
};
window.togglePlacesFilters=function(){
    const menu = document.getElementById('places-filter-menu');
    const arrow = document.getElementById('places-filter-arrow');
    const open = menu.style.display === 'none';
    menu.style.display = open ? 'block' : 'none'; if (open){ const r = menu.getBoundingClientRect(); menu.style.maxHeight = Math.max(160, window.innerHeight - r.top - 12) + 'px'; }
    if (arrow) arrow.textContent = open ? '▴' : '▾';
};
// Sync filter arrows on load (mobile defaults to collapsed via CSS)
function syncFilterArrows(){
    ['ev','sp'].forEach(p => {
        const wrap = document.getElementById(p+'-filters-wrap');
        const arrow = document.getElementById(p+'-filter-arrow');
        if(wrap && arrow) arrow.textContent = getComputedStyle(wrap).display === 'none' ? '▸' : '▾';
    });
}

// ===== Day grouping helpers =====
// Format a Date as a friendly header label: "Today" / "Tomorrow" / "Thu, Apr 23"
function formatDayHeader(d) {
    const today = todayMidnight();
    const target = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    const diff = Math.round((target - today) / (1000 * 60 * 60 * 24));
    if (diff === 0) return 'Today';
    if (diff === 1) return 'Tomorrow';
    if (diff === -1) return 'Yesterday';
    return d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
}

// Group a flat sorted list of events into [{dateKey, dateObj, events: [...]}, ...]
// Preserves the caller's sort order within each day.
//
// Multi-day handling: events that span >12h get added to EVERY day they cover,
// not just their start day. A 3-day track meet appears on Day 1, Day 2, and
// Day 3. Each repeat references the SAME underlying event object — favoriting
// from any day stars the original; clicking opens the same modal. To let card
// builders show "Day 2 of 3"-style badges, we annotate each group's events
// with `_dayNumber` and `_totalDays`. Single-day events get no annotation.
//
// The annotation lives on a shallow clone (Object.assign) so we don't mutate
// the source event — important because the same event may appear in multiple
// groups with different day numbers, and we don't want the last-written
// value to leak across groups.
function groupEventsByDay(events) {
    const groups = new Map();
    const getOrCreate = (key, dateObj) => {
        if (!groups.has(key)) {
            groups.set(key, { dateKey: key, dateObj, events: [] });
        }
        return groups.get(key);
    };

    for (const e of events) {
        const start = new Date(e.date);
        if (isNaN(start.getTime())) continue;
        const isMulti = isMultiDay(e);

        if (!isMulti) {
            const key = toDateStr(start);
            const grp = getOrCreate(key, new Date(start.getFullYear(), start.getMonth(), start.getDate()));
            grp.events.push(e);
            continue;
        }

        // Multi-day: enumerate every calendar day from start through end,
        // inclusive. Cap at 14 days defensively in case a bad endTime gives
        // us a 6-month span (e.g. an open-ended exhibit) — repeating a card
        // every day for half a year would clobber the UI.
        const end = getEventEndTime(e) || start;
        const startDay = new Date(start.getFullYear(), start.getMonth(), start.getDate());
        const endDay = new Date(end.getFullYear(), end.getMonth(), end.getDate());
        const dayCount = Math.min(14, Math.round((endDay - startDay) / 86400000) + 1);
        for (let i = 0; i < dayCount; i++) {
            const d = new Date(startDay.getFullYear(), startDay.getMonth(), startDay.getDate() + i);
            const key = toDateStr(d);
            const grp = getOrCreate(key, d);
            // Shallow-clone so the annotation doesn't leak between groups.
            // The clone shares references for sourceLink, image, etc., so
            // memory cost is minimal — just one new wrapper object per day.
            grp.events.push(Object.assign({}, e, {
                _dayNumber: i + 1,
                _totalDays: dayCount
            }));
        }
    }
    return [...groups.values()].sort((a, b) => a.dateKey.localeCompare(b.dateKey));
}

// Build HTML for a single day group: a header + its card list.
// Every header carries data-label="<date>" — that is what the sticky toolbar's
// #ev-/#sp-current-day-label mirrors (updateCurrentDayLabel), NOT the visible
// text. The FIRST header in a list renders count-only ("4 events"): the toolbar
// label directly above it already names that day, so repeating the date read as
// a double listing. Later headers keep their date because it differs from the
// toolbar's until they scroll under it.
function buildDayGroupHTML(group, buildCard, isFirst, countText, wrapClass) {   // countText: optional override of "N events" (Sports rows pass per-school counts, 2026-09-18); wrapClass: optional wrapper around the day's items (Events-page row sheet, 2026-10-21)
    const todayStr = toDateStr(todayMidnight());
    const isToday = group.dateKey === todayStr;
    const label = formatDayHeader(group.dateObj);
    const count = group.events.length;
    const plural = count === 1 ? 'event' : 'events';
    const cnt = countText || `${count} ${plural}`;
    const inner = isFirst
        ? cnt
        : `${label}<span class="day-count">${cnt}</span>`;
    const items = group.events.map(e => buildCard(e)).join('');
    return `<div class="day-group-header${isToday ? ' today' : ''}" data-label="${label}">${inner}</div>`
        + (wrapClass ? `<div class="${wrapClass}">${items}</div>` : items);
}

// Render N skeleton cards as a loading placeholder. Layout mimics the real
// .app-card so the visual shift on data arrival is minimal. Each card has
// a title bar, two metadata rows, and a tag row — the shimmer animation
// is pure CSS (.skel-bar class), no JS animation loops.
function renderSkeletonCards(n) {
    const card = `<div class="app-card card-skeleton" aria-hidden="true">
        <div class="card-body">
            <div class="card-heading"><span class="skel-bar" style="width:30px;height:30px;border-radius:50%;flex-shrink:0;"></span><span class="skel-bar" style="height:18px;flex:1;"></span></div>
            <span class="skel-bar" style="display:block;width:60%;height:14px;margin:6px 0;"></span>
            <span class="skel-bar" style="display:block;width:75%;height:14px;margin:6px 0 10px;"></span>
            <div style="display:flex;gap:6px;"><span class="skel-bar" style="width:50px;height:18px;border-radius:10px;"></span><span class="skel-bar" style="width:80px;height:18px;border-radius:10px;"></span></div>
        </div>
    </div>`;
    return card.repeat(n);
}

// Row skeletons for the Events page (2026-10-21) — the compact-row cousin of
// renderSkeletonCards, same markup as the home timeline's HTML skeletons, on
// the same white sheet the real rows render on.
function renderSkeletonRows(n) {
    const widths = [[60,80],[75,65],[50,70],[68,55],[55,72],[70,60]];
    const row = (i) => `<div class="tl-item tl-event tl-skeleton" aria-hidden="true"><span class="tl-time skel-bar" style="width:54px;height:14px;"></span><div class="tl-content"><span class="skel-bar" style="width:${widths[i % widths.length][0]}%;height:14px;display:block;margin-bottom:6px;"></span><span class="skel-bar" style="width:${widths[i % widths.length][1]}%;height:12px;display:block;"></span></div></div>`;
    return `<div class="ev-day-sheet">${Array.from({ length: n }, (_, i) => row(i)).join('')}</div>`;
}

function updateEventsUI(){ renderEvRow(); }   // kept as the name older callers use; the row is the whole toolbar state now
function renderEvents(){
    // PAGE mode (2026-11-25): one place / club / feed / interest — see EVENTS: PAGES.
    if (evPagePref && allEvents && allEvents.length && !evPageValid(evPagePref)) evPagePref = null;   // data is in and nothing backs the id
    evSetPageChrome(!!evPagePref);
    if (evPagePref) { renderEvPage(); return; }
    updateEventsUI();
    const container = document.getElementById('ev-events-container');
    // Loading state: events.json hasn't returned yet. Render 4 skeleton cards
    // so the page doesn't flash empty before content arrives. Once allEvents
    // populates, loadEvents triggers another renderEvents() which replaces
    // these. Empty allEvents after load is a different state (no events at
    // all) — we can't distinguish here, but realistically allEvents.length
    // is always >0 in production, so skeletons only show during fetch.
    if (!allEvents || allEvents.length === 0) {
        container.innerHTML = renderSkeletonRows(6);
        return;
    }

    // Infinite-scroll window: today through today+evDaysVisible
    const today = todayMidnight();
    const rangeStart = toDateStr(today);
    const rangeEnd = toDateStr(addDays(today, evDaysVisible));

    // Active chips (2026-11-12): OR semantics — an event shows when ANY active chip
    // claims it. With nothing on, everything the viewer may see shows.
    const activeDefs = Array.from(evOn).map(k => EV_CHIP_BY[k]).filter(d => d && d.test && evChipVisible(d));
    const filterEvent = (e) => {
        if (isSportEvent(e)) return false;
        if (isPMSportByTitle(e)) return false;
        if (isSignupOnly(e)) return false;   // signups live in the Upcoming Signups boxes (2026-09-21)
        if (isHiddenForViewer(e)) return false;
        if (isEventFromHiddenSource(e)) return false;
        if (activeDefs.length && !activeDefs.some(d => d.test(e))) return false;
        return true;
    };

    const allMatching = allEvents.filter(filterEvent);
    // Visible window (today + next N days)
    const filtered = allMatching.filter(e => {
        const d = localDateStr(e.date);
        return d >= rangeStart && d <= rangeEnd;
    });
    // Count of events beyond the window (to decide whether to show "Load more")
    const beyondCount = allMatching.filter(e => localDateStr(e.date) > rangeEnd).length;

    if (filtered.length === 0) {
        const windowText = 'next ' + evDaysVisible + ' days';
        let msg, hint = '';
        if (activeDefs.length) {
            const what = activeDefs.map(d => d.ic + ' ' + escHtml(d.l)).join(' or ');
            msg = 'Nothing coming up for ' + what + ' in the ' + windowText + '.';
            hint = beyondCount > 0 ? 'There are more further out — load more days.' : 'Try another chip, or show everything.';
        } else {
            msg = 'Nothing scheduled in the ' + windowText + '.';
            hint = beyondCount > 0 ? 'There are more events further out.' : 'Check back later — new events come in hourly.';
        }
        let html = '<div class="empty-state"><p>' + msg + '</p><p style="font-size:0.82rem;color:var(--text-muted);margin-top:4px;">' + hint + '</p>';
        if (activeDefs.length) {
            html += '<button class="btn btn-sm btn-outline" onclick="clearEventFilters()" style="margin-top:10px;">Show everything</button>';
        }
        html += '</div>';
        if (beyondCount > 0) html += '<button class="load-more-btn" onclick="evLoadMore()">Load more events (' + beyondCount + ' more available)</button>';
        container.innerHTML = html;
        return;
    }

    let html = '';
    // Day-grouped render
    // Compact rows (2026-10-21): the Events page renders the homepage timeline
    // row (buildTimelineItem) with a venue line instead of the full .app-card,
    // so a week fits on one screen. Details live in the openEventDetails popup,
    // which every row opens. Favorites: a ★ before the title (.tl-fav-star);
    // Follow lives in ⚙️, the ＋ sheet and a page head (2026-11-25). buildEventCard stays — the
    // Sports page still renders it.
    const groups = groupEventsByDay(filtered);
    const rowNow = new Date();
    html += groups.map((g, i) => buildDayGroupHTML(g, e => buildTimelineItem(e, rowNow, { showLocation: true }), i === 0, null, 'ev-day-sheet')).join('');

    // Load more / footer note
    if (beyondCount > 0) {
        html += '<button class="load-more-btn" onclick="evLoadMore()">Load more events (' + beyondCount + ' more available)</button>';
    } else {
        html += '<div class="load-more-note">That\'s all scheduled events 👋</div>';
    }

    container.innerHTML = html;
    if (typeof refreshDayLabels === 'function') refreshDayLabels();
}

// Load the next batch of future days on the Events page
window.evLoadMore = function() {
    evDaysVisible += LOAD_MORE_INCREMENT;
    renderEvents();
};

// evToggleFavOnly RETIRED 2026-11-12 — ⭐ is a chip in the Events row (evToggleChip('fav')).

// Scroll-to-today helper (clicking the toolbar date label jumps back to Today)
window.evScrollToToday = function() {
    const container = document.getElementById('ev-events-container');
    if (!container) return;
    const todayHeader = container.querySelector('.day-group-header.today') || container.querySelector('.day-group-header');
    if (todayHeader) {
        const stickyOffset = 140; // site header + sticky toolbar combined
        const top = todayHeader.getBoundingClientRect().top + window.scrollY - stickyOffset;
        window.scrollTo({ top, behavior: 'smooth' });
    } else {
        window.scrollTo({ top: 0, behavior: 'smooth' });
    }
};
window.spScrollToToday = function() {
    const container = document.getElementById('sp-events-container');
    if (!container) return;
    const todayHeader = container.querySelector('.day-group-header.today') || container.querySelector('.day-group-header');
    if (todayHeader) {
        const stickyOffset = 140;
        const top = todayHeader.getBoundingClientRect().top + window.scrollY - stickyOffset;
        window.scrollTo({ top, behavior: 'smooth' });
    } else {
        window.scrollTo({ top: 0, behavior: 'smooth' });
    }
};

// ===== Toolbar date label — updates as the user scrolls through day groups =====
// Tracks which day-group-header is nearest the top of the viewport and mirrors its
// label into the toolbar's #ev-current-day-label / #sp-current-day-label span.
// Uses a simple scroll listener rather than IntersectionObserver because the
// day groups are added/removed as "Load more" extends the list.
function updateCurrentDayLabel(pageKey) {
    const prefix = pageKey; // 'ev' or 'sp'
    const labelEl = document.getElementById(prefix + '-current-day-label');
    const container = document.getElementById(prefix + '-events-container');
    if (!labelEl || !container) return;
    const headers = container.querySelectorAll('.day-group-header');
    // Header text is NOT the source of truth (the first header is count-only);
    // every header carries its date in data-label — read that.
    const dayLabelOf = (h) => (h.dataset && h.dataset.label) || (h.childNodes[0] ? h.childNodes[0].textContent.trim() : h.textContent.trim());
    if (headers.length === 0) {
        labelEl.textContent = 'Today';
        return;
    }
    // Defensive bail-out: when called immediately after innerHTML assignment,
    // the browser hasn't laid out the new DOM yet and getBoundingClientRect()
    // returns top: 0 for every header. The loop below would then mark every
    // header as "above threshold" and `active` would advance to the LAST one,
    // showing e.g. "Wed, Jun 24" on the toolbar at first paint instead of
    // "Today". If we detect this state, default to the today-marked header
    // (or the first if no today-marked exists) and skip the scroll math.
    const firstRect = headers[0].getBoundingClientRect();
    const lastRect = headers[headers.length - 1].getBoundingClientRect();
    if (firstRect.top === 0 && lastRect.top === 0) {
        const todayHeader = container.querySelector('.day-group-header.today');
        const fallback = todayHeader || headers[0];
        labelEl.textContent = dayLabelOf(fallback) || 'Today';
        return;
    }
    // "Active" header = the last one whose top has scrolled above the toolbar offset
    const offsetTop = 120; // ~ site header (50) + toolbar height (70)
    let active = headers[0];
    for (const h of headers) {
        const rect = h.getBoundingClientRect();
        if (rect.top <= offsetTop + 8) active = h;
        else break;
    }
    const labelText = dayLabelOf(active);
    if (labelEl.textContent !== labelText) labelEl.textContent = labelText;
}
// Throttle to once-per-animation-frame to avoid jank on scroll
let _dayLabelScrollPending = false;
window.addEventListener('scroll', () => {
    if (_dayLabelScrollPending) return;
    _dayLabelScrollPending = true;
    requestAnimationFrame(() => {
        _dayLabelScrollPending = false;
        // Only update for whichever view is active
        const eventsView = document.getElementById('view-events');
        const sportsView = document.getElementById('view-sports');
        if (eventsView && eventsView.classList.contains('active')) updateCurrentDayLabel('ev');
        else if (sportsView && sportsView.classList.contains('active')) updateCurrentDayLabel('sp');
    });
}, { passive: true });
// Also update after renders in case a filter changes what's at the top.
// Defer to next animation frame so the browser has a chance to lay out the
// freshly-rendered DOM — calling immediately after innerHTML returns
// getBoundingClientRect tops of 0 for everything (no layout yet), which
// makes the active-header loop pick the last header instead of the first.
function refreshDayLabels() {
    requestAnimationFrame(() => {
        updateCurrentDayLabel('ev');
        updateCurrentDayLabel('sp');
    });
}

/* ==================== SPORTS PAGE ==================== */

let spAllMode = true; // true unless a ?src= deep link narrowed the sources (the source pills are retired — Patch G; ?src= is parse-only)

function updateSportsUI(){
    document.getElementById('hgame-toggle').classList.toggle('active', spHomeOnly);
    // Past button active state — highlighted when viewing past games
    const pastBtn = document.getElementById('sp-past-toggle');
    if (pastBtn) pastBtn.classList.toggle('active', spTimeView === 'past');
    document.getElementById('sp-no-source').style.display = spActiveSources.size===0 ? 'block' : 'none';
    // "Clean state" for the clear-filters button: all sources on, no tag filter, no home-only,
    // viewing the default Upcoming tab. (Day/week paging no longer exists.)
    const isClean = spAllMode && !spHomeOnly && !spSportTag && spTimeView === 'upcoming';
    document.getElementById('sp-clear-btn').style.visibility = isClean ? 'hidden' : 'visible';
}

// Legacy no-op stubs — Sports page uses Upcoming/Past tabs now, not week nav
window.setSpMode = function(){};
window.spNavPrev = function(){};
window.spNavNext = function(){};

window.toggleHomeGameMode=function(){
    spHomeOnly=!spHomeOnly;
    updateSportsUI();
    renderSports();
    writeURLStateForView('sports');
};
window.clearSportsFilters=function(){
    spSportTag=null; spHomeOnly=false; spAllMode=true; spStripOpen={};
    spTeamLevel=null; spTeamShowJV=false; spTeamAllResults=false; spTeamShowNext=false;
    spActiveSources=new Set(['PM','MU','Clubs']);
    spTimeView='upcoming';
    spDaysVisible = INITIAL_DAYS;
    spPastDaysVisible = INITIAL_DAYS_PAST;
    // Past-toggle button's active class is refreshed by updateSportsUI below
    updateSportsUI();
    renderSports();
    writeURLStateForView('sports');
    window.scrollTo({ top: 0, behavior: 'smooth' });
};

// ── Sports-page camps block — RETIRED 2026-11-13 ──────────────────
// The townie-only "⚾ Sports Signups & Tickets" block (renderSportsCamps) is gone: the
// home page's Upcoming Signups box carries the same youth-league regs, ticket packages
// and camps (Adam: "it's on the homepage"). The shared signup row builders stay — the
// home box uses them.

/* ==================== SPORTS: TEAM STRIP + COMPACT LIST + TEAM VIEW (2026-09-18) ==================== */
// The Sports page renders GAMES AS ROWS (one line per game, grouped by day) instead
// of .app-card tiles, and a tapped team (strip tile OR filter pill) opens the TEAM
// VIEW: header (icon, name, ⭐, record), optional JV toggle, and the team's whole
// schedule as one chronological list with a "Next game" divider. Team mode hides the
// sticky toolbar + the Signups block; "✕ All sports" in the strip header returns.
// app.js-only. Pref ids for the team ⭐ are the SAME buildSportSubs ids the favorites
// modal + card stars use (mu-football / pm-soccer-boys …) — no new keys, no matcher
// edits, no Hard Rule 7/10 exposure. New localStorage key: SP_STRIP_OTHER_KEY (the
// "+ MU" / "+ PM" strip chip; deliberately outside the favorites keys so Clear Favs
// leaves it alone — a display setting, SHOW21_KEY precedent).

// Meets/tournaments with no W-L record concept — no record strip for these teams.
const SP_NO_RECORD_SPORTS = ['Cross Country', 'Golf', 'Track', 'Swimming', 'Bowling', 'Unified Track & Field', 'Unified Bocce'];

function spStripOtherOn() { try { return localStorage.getItem(SP_STRIP_OTHER_KEY) === '1'; } catch (e) { return false; } }
// Comets Show bit for Marauders (2026-11-13). ON = SP_PM or any per-sport PM bit left by the old
// ⚙️ 👁; OFF clears them all. Display-only (shownSources never subscribes).
function spCometsShown() {
    if (typeof shownSources === 'undefined') return false;
    if (shownSources.has('SP_PM')) return true;
    const ids = new Set(typeof allSportFeedIds === 'function' ? allSportFeedIds('pm') : []);
    return [...shownSources].some(k => ids.has(k));
}
window.spToggleComets = function() {
    if (spCometsShown()) {
        shownSources.delete('SP_PM');
        (typeof allSportFeedIds === 'function' ? allSportFeedIds('pm') : []).forEach(k => shownSources.delete(k));
    } else {
        shownSources.add('SP_PM');
    }
    saveShownSources();
    renderSports();
};
window.spToggleStripOther = function() {
    try { localStorage.setItem(SP_STRIP_OTHER_KEY, spStripOtherOn() ? '0' : '1'); } catch (e) {}
    // 2026-09-30: for townies the chip also governs the LIST (muSportsEventHidden),
    // so re-render the rows too; renderSports() re-renders the strip itself.
    renderSports();
};
// Primary school for the strip: locals → Penn Manor, everyone else (Marauder or
// unset — default-marauder rule) → MU.
function spPrimaryLevel() { return muAffiliation === 'townie' ? 'pm' : 'mu'; }
function spSchoolOf(e) {
    const t = e.tags || [];
    if (matchesSportSource(t, 'PM')) return 'PM';
    if (matchesSportSource(t, 'MU')) return 'MU';
    if (matchesSportSource(t, 'Clubs')) return 'Clubs';
    return '';
}
// Team label for an event: the SAME shape the pill row + eventMatchesSportLabel use
// ("Boys Soccer" for split sports, "Field Hockey" for single). Also returns level,
// sport tag, gender and the favorites pref id. null = not a PM/MU varsity game.
function spTeamInfo(e) {
    const tags = e.tags || [];
    const level = sportLevelFromTags(tags);
    if (!level) return null;
    if (!matchesSportSource(tags, level === 'pm' ? 'PM' : 'MU')) return null;
    const sportTag = sportsList.find(s => tags.indexOf(s) !== -1);
    if (!sportTag) return null;
    const display = sportDisplayName(sportTag);
    let gender = null;
    if (isSplitSport(level, sportTag)) {
        gender = sportGendersFor(level, sportTag).find(x => tags.indexOf(x) !== -1) || null;
        if (!gender) return null;
    }
    const label = gender ? gender + ' ' + display : display;
    const prefId = level + '-' + sportSuffix(sportTag) + (gender ? '-' + GENDER_SUFFIX[gender] : '');
    return { level, sportTag, display, gender, label, prefId, icon: SPORT_ICON[sportTag] || '🏅' };
}
// Which level does a bare pill label belong to? Pills carry no level; resolve from
// the active source buttons, then from the data, then from affiliation.
function spResolveTeamLevel(label) {
    if (!label) return null;
    const pmOn = spActiveSources.has('PM'), muOn = spActiveSources.has('MU');
    if (pmOn && !muOn) return 'pm';
    if (muOn && !pmOn) return 'mu';
    const levels = new Set();
    (allEvents || []).forEach(e => {
        if (!isSportEvent(e)) return;
        const info = spTeamInfo(e);
        if (info && info.label === label) levels.add(info.level);
    });
    if (levels.size === 1) return Array.from(levels)[0];
    return spPrimaryLevel();
}
function spTeamModeActive() { return !!(spSportTag && spTeamLevel); }
// Hide/show the mixed-view chrome (sticky toolbar + filter drawer, signups block).
function spSetTeamChrome(on) {
    // 2026-12-23 (Adam: "stop anchoring them at the top when scrolling any sports page"): the team
    // strip is no longer inside the sticky bar, so a team view hides the whole bar (it would be an
    // empty strip of background); the slim #sp-team-bar names the team once the strip is out of view.
    const sticky = document.querySelector('#view-sports .sticky-nav-bar');
    if (sticky) sticky.style.display = on ? 'none' : '';
    const tb = sticky && sticky.querySelector('.toolbar-compact');
    if (tb) tb.style.display = '';
    if (!on) { spSetTeamBar(null); spTeamJVView = false; }
    const noSrc = document.getElementById('sp-no-source');
    if (noSrc && on) noSrc.style.display = 'none';
}

// ---- Short school names (2026-12-10) --------------------------------------
// Display-only: "Lampeter Strasburg High School" -> "Lampeter-Strasburg",
// "Ephrata Area High School" -> "Ephrata", "Wilson High School (West Lawn)" ->
// "Wilson". Only trims when a school word is present, so MU's college opponents
// pass through unchanged. Never used for keys or matching.
// 2026-12-16 (Adam): the Lancaster-Lebanon League's own short names, site-wide: McCaskey, Elco.
const SCHOOL_SHORT_ALIASES = { 'lampeter strasburg': 'Lampeter-Strasburg', 'kennard dale': 'Kennard-Dale', 'j p mccaskey': 'McCaskey', 'j. p. mccaskey': 'McCaskey', 'jp mccaskey': 'McCaskey', 'eastern lebanon county': 'Elco' };
function shortSchoolName(name) {
    const orig = String(name || '').trim();
    let s = orig
        .replace(/(School(?:\s+District)?)\s+[\u2013\u2014-]\s+.*$/i, '$1')   // "... High School \u2013 Varsity Unified Bocce"
        .replace(/(School)\s+\([^)]*\)$/i, '$1');                           // "... High School (West Lawn)"
    const cut = s
        .replace(/\s+School District$/i, '')
        .replace(/\s+(?:Senior|Junior\/Senior|Jr\.?\/Sr\.?|Jr\.?|Sr\.?)\s+High School$/i, '')
        .replace(/\s+High\/Middle School$/i, '')
        .replace(/\s+High School$/i, '')
        .replace(/\s+School$/i, '');
    if (cut !== s) s = cut.replace(/\s+Area$/i, '');
    s = s.trim();
    if (!s) return orig;
    return SCHOOL_SHORT_ALIASES[s.toLowerCase()] || s;
}

// ---- Matchup parsing -------------------------------------------------------
// "Millersville University Football at Glenville State" → { opp: "Glenville State" }
// "Boys Varsity Soccer vs J P McCaskey High School"    → { opp: "J P McCaskey" }
// Home/away comes from the Home Game Mode tag (location-authoritative), never the
// vs/at word. No matchup word (tournaments, invitationals) → opp null.
function spParseMatchup(e) {
    const title = (e.title || '').replace(/^Millersville University\s+/i, '');
    const m = title.match(/\s(?:vs\.?|at|@)\s+(.+)$/i);
    if (!m) return { opp: null, rest: title };
    let opp = shortSchoolName(m[1].trim().replace(/\s+\((?:Game\s*\d+|DH)\)$/i, ''));
    return { opp, rest: title.slice(0, m.index).trim() };
}
function spIsHome(e) { const t = e.tags || []; return t.includes('Home Game Mode') || t.includes('H Games'); }
function spLevelWord(e) { const t = e.tags || []; return t.includes('JV') ? 'JV' : t.includes('Jr High') ? 'Jr High' : ''; }
// A 0-0 is a REAL tie when D3 (the qualifying record) or MU Athletics posted it — only a
// MaxPreps-sourced PM 0-0 is the scrimmage artifact (Football vs Octorara, Aug 22). 2026-11-11.
function spIsScrimmageZero(e) { return e.gameScore === '0-0' && e.scoreSource !== 'D3' && !(e.tags || []).includes('MU'); }
function spIsScored(e) { return !!(e.gameResult && e.gameScore && !spIsScrimmageZero(e)); }
function spGameEnded(e) {
    const start = new Date(e.date).getTime();
    if (isNaN(start)) return false;
    const end = e.endTime ? new Date(e.endTime).getTime() : start + 3 * 60 * 60 * 1000;
    return Date.now() > (isNaN(end) ? start + 3 * 60 * 60 * 1000 : end);
}
function spIsLiveNow(e) {
    const d = new Date(e.date); if (isNaN(d.getTime())) return false;
    const end = e.endTime ? new Date(e.endTime) : new Date(d.getTime() + 3 * 60 * 60 * 1000);
    const now = new Date();
    return !!e.streamLink && d <= now && now <= end && !e.gameResult && !isMultiDay(e);
}
// Live-team set for the strip tiles' red dot: "level|label" for every PM/MU varsity
// game that spIsLiveNow says is on right now (stream-gated, same rule as the rows).
function spLiveTeamKeys() {
    const keys = new Set();
    (allEvents || []).forEach(e => {
        if (!isSportEvent(e) || !spIsLiveNow(e)) return;
        const info = spTeamInfo(e);
        if (info) keys.add(info.level + '|' + info.label);
    });
    return keys;
}
// Sorted signature of what is live right now; the 60s tick compares it run-to-run
// and re-renders ONLY on a change (a game window opening or closing).
function spLiveSignature() {
    return (allEvents || []).filter(e => isSportEvent(e) && spIsLiveNow(e)).map(e => getEventKey(e)).sort().join('\n');
}
let spLastLiveSig = null;
// ---- Live scores via livestats.php (2026-09-20, Step 2) --------------------
// Sidearm's live-stats snapshot, proxied + cached 30s server-side. Polled every
// tick for MU games that are live (stream-gated) OR ended <=3h ago and still
// unscored (post-game bridge until the hourly iCal lands the W/L). The snapshot
// is "the sport's CURRENT game", so every reader gates on its M/D/YYYY `date`
// matching the game's ET day — Saturday's FINAL never dresses Sunday's row.
const spLiveScores = {};                       // code -> normalized proxy JSON
const SP_LIVE_BRIDGE_MS = 3 * 60 * 60 * 1000;
function spLiveCode(e) { const m = /\/sidearmstats\/([a-z0-9_-]+)\//i.exec(e.liveStatsLink || ''); return m ? m[1].toLowerCase() : null; }
function spLivePollWanted(e) {
    if (!isSportEvent(e) || !e.liveStatsLink || e.gameResult) return false;
    if (spIsLiveNow(e)) return true;
    const start = new Date(e.date).getTime(); if (isNaN(start)) return false;
    const end = e.endTime ? new Date(e.endTime).getTime() : start + 3 * 60 * 60 * 1000;
    return Date.now() > end && Date.now() - end < SP_LIVE_BRIDGE_MS;
}
function spEventEtDay(e) { const d = new Date(e.date); return isNaN(d.getTime()) ? '' : d.toLocaleDateString('en-US', { timeZone: 'America/New_York' }); }   // "9/19/2026" — Sidearm's `Date` shape
// The proxy snapshot for this game, or null when absent / wrong day / not started.
function spLiveScoreFor(e) {
    const code = spLiveCode(e); if (!code) return null;
    const s = spLiveScores[code]; if (!s || !s.ok || s.state === 'pre') return null;
    if (!s.date || s.date !== spEventEtDay(e)) return null;
    if (e.gameResult && e.gameScore) return null;   // the iCal has landed; it wins
    return s;
}
// Text pieces for the surfaces: {score:'2-1', letter:'W'|'L'|'T'|'', status:'3rd 12:03'|'OT'|'Final', live:bool}
function spLiveScoreText(e) {
    const s = spLiveScoreFor(e); if (!s) return null;
    const muSide = s.mu === 'home' ? s.home : s.mu === 'away' ? s.away : null;
    const opp = s.mu === 'home' ? s.away : s.mu === 'away' ? s.home : null;
    const score = muSide ? `${muSide.score}-${opp.score}` : `${s.away.score}-${s.home.score}`;
    let letter = '';
    if (s.state === 'post' && muSide) letter = muSide.score > opp.score ? 'W' : muSide.score < opp.score ? 'L' : 'T';
    let status;
    if (s.state === 'post') status = 'Final';
    else {
        const secs = Math.max(0, s.clockSeconds | 0), mm = Math.floor(secs / 60), ss = String(secs % 60).padStart(2, '0');
        status = [s.period, s.showClock ? `${mm}:${ss}` : ''].filter(Boolean).join(' ');
    }
    return { score, letter, status, live: s.state === 'mid', s };
}
let spLivePolling = false;
async function spLiveScoresPoll() {
    if (spLivePolling) return false;
    const codes = Array.from(new Set((allEvents || []).filter(spLivePollWanted).map(spLiveCode).filter(Boolean)));
    Object.keys(spLiveScores).forEach(c => { if (!codes.includes(c)) delete spLiveScores[c]; });
    if (!codes.length) return false;
    spLivePolling = true;
    let changed = false;
    await Promise.all(codes.map(async code => {
        try {
            const r = await fetch(`/livestats.php?sport=${encodeURIComponent(code)}`, { cache: 'no-store' });
            if (!r.ok) return;
            const j = await r.json();
            const before = JSON.stringify(spLiveScores[code] || null);
            spLiveScores[code] = j;
            if (JSON.stringify(j) !== before) changed = true;
        } catch (err) { /* fail soft: row keeps its last state */ }
    }));
    spLivePolling = false;
    return changed;
}
function spLiveRerender() {
    const active = document.querySelector('.app-view.active');
    const id = active ? active.id : '';
    if (id === 'view-sports' && typeof renderSports === 'function') renderSports();
    else if (id === 'view-home' && typeof renderHomeUI === 'function') renderHomeUI();
}
async function spLiveTick() {
    if (!allEvents || allEvents.length === 0) return;
    const scoresChanged = await spLiveScoresPoll();
    const sig = spLiveSignature();
    if (spLastLiveSig === null) { spLastLiveSig = sig; if (scoresChanged) spLiveRerender(); return; }   // first run: baseline (+ paint any score that arrived)
    if (sig === spLastLiveSig && !scoresChanged) return;
    spLastLiveSig = sig;
    spLiveRerender();
}
setInterval(spLiveTick, 60000);   // live-state tick (2026-09-20); no-op until data loads
setTimeout(spLiveTick, 4000);     // first poll shortly after load so a live score paints without waiting 60s
function spScoreCell(e) {
    const r = e.gameResult;
    const cls = r === 'W' ? 'sp-res-w' : r === 'L' ? 'sp-res-l' : 'sp-res-t';
    const fan = e.scoreSource === 'fan' ? `<span class="sp-fan" title="${e.fanStatus === 'verified' ? 'Verified by the site admin' : 'Fan-reported score'}">${e.fanStatus === 'verified' ? '✓' : '👥'}</span>` : '';
    return `<span class="sp-row-score"><span class="sp-res ${cls}">${escHtml(r)}</span><span class="sp-score">${escHtml(e.gameScore)}</span>${fan}</span>`;
}
// Tournament placement (2026-12-07): wrestling tournaments have no W/L, the team places.
// scrape.js stamps `placement` ("6th place"), `placementEvent` and `placementLink` from
// pa-wrestling.com. Never a gameResult, so it stays out of every W-L record.
function spPlaceCell(e) {
    return `<span class="sp-row-score"><span class="sp-score">${escHtml(e.placement)}</span></span>`;
}
function spTimeCell(e) {
    const d = new Date(e.date);
    return e.timeTBA ? 'Time TBA' : e.allDay || isNaN(d.getTime()) ? 'All day' : formatTime(d);
}
// Availability hints under the title — tells the reader a tap is worth it.
function spRowHints(e) {
    const h = [];
    if (e.round) h.push('🏆 ' + e.round);   // postseason round from pm-postseason.json (2026-11-04)
    if (e.placementEvent) h.push(e.placementEvent);   // tournament name (2026-12-07; since 12-11 also before a placement exists)
    if (e.tournament && Array.isArray(e.participants) && e.participants.length) h.push(e.participants.length + ' visiting schools');   // 2026-12-11
    if (spIsLiveNow(e)) { h.push('🔴 Live'); if (e.liveStatsLink) h.push('📊 Stats'); }
    else if (e.streamLink && (spIsScored(e) || spGameEnded(e))) h.push('📺 Replay');
    else if (e.streamLink) h.push('📺 Stream');
    if (spIsHudlUrl(e.highlightLink)) h.push('▶ Highlights');   // 2026-12-11 (no-break space: the arrow never wraps alone)
    if (spIsScored(e) && /millersvilleathletics\.com\/news\//i.test(e.sourceLink || '')) h.push('📊 Recap');
    if (e.ticketLink && !spIsScored(e) && !eventHasConcluded(e)) h.push(e.ticketStatus ? '🎟 ' + e.ticketStatus : '🎟 Tickets');
    return h;
}

// ---- Row builders ----------------------------------------------------------
// mode 'mixed': left = time + school + glyph, title carries the team name.
// mode 'team' : left = date, title is just the matchup; home rows tinted.
// ===== FAN SCORE REPORTS (2026-11-11) =====
// Finished, unscored Penn Manor varsity and MU club-sport games get a "Report score"
// control (team-view row, mixed-list row, event popup). report-score.php tallies reports
// per game and publishes a score to fan-scores.json once SP_FAN_THRESHOLD different
// people (hashed IPs) agree; those scores overlay the feed here as scoreSource 'fan'
// (fanStatus 'fan' | 'verified') ONLY where no official score exists — D3/MaxPreps/Hudl
// always win at build. Eligibility mirrors ineligible_reason() in report-score.php.
const SP_FAN_THRESHOLD = 3;   // 2026-12-23 (Adam): 3, was 5 -- keep equal to THRESHOLD in report-score.php
const SP_FAN_CAPS = { 'Football': 90, 'Basketball': 150, 'Soccer': 15, 'Field Hockey': 15, 'Lacrosse': 30, 'Baseball': 30, 'Softball': 30, 'Ice Hockey': 20, 'Hockey': 20, 'Rugby': 120, 'Ultimate': 20, 'Volleyball': 3, 'Wrestling': 84, 'Tennis': 9, 'Water Polo': 30 };
let spFanScores = null;   // fan-scores.json payload once loaded
function spFanSport(e) { const t = e.tags || []; return Object.keys(SP_FAN_CAPS).find(s => t.includes(s)) || null; }
function spCanReport(e) {
    if (!e || spIsScored(e) || !spGameEnded(e)) return false;
    if (e.placement || e.placementEvent || e.tournament) return false;   // a tournament has a placement, never a score (2026-12-07; 12-11)
    const t = e.tags || [];
    // 2026-12-23 (Adam: "lets add report score for JV games as well"): JV rows qualify; Jr High still does not.
    const pmVarsity = t.includes('PM') && t.includes('Athletics') && !t.includes('Jr High');
    const club = t.includes('Club Sports');
    if (!pmVarsity && !club) return false;
    if (!spFanSport(e)) return false;
    const title = e.title || '';
    if (club && (!/\b(vs\.?|@|at|game|match)\b/i.test(title) || /\b(practice|tryout|clinic|meeting|alumni)\b/i.test(title))) return false;
    const start = new Date(e.date).getTime();
    const end = e.endTime ? new Date(e.endTime).getTime() : start + 3 * 3600e3;
    return Date.now() - (isNaN(end) ? start + 3 * 3600e3 : end) < 72 * 3600e3;
}
function spReporterId() {
    let id = '';
    try { id = localStorage.getItem('mapp_reporter') || ''; } catch (_) {}
    if (!/^[a-z0-9]{8,40}$/i.test(id)) {
        id = (Math.random().toString(36).slice(2) + Date.now().toString(36)).replace(/[^a-z0-9]/gi, '').slice(0, 32);
        try { localStorage.setItem('mapp_reporter', id); } catch (_) {}
    }
    return id;
}
function spReportedScore(key) { try { return (JSON.parse(localStorage.getItem('mapp_reported') || '{}'))[key] || null; } catch (_) { return null; } }
function spRememberReport(key, score) { try { const m = JSON.parse(localStorage.getItem('mapp_reported') || '{}'); m[key] = score; localStorage.setItem('mapp_reported', JSON.stringify(m)); } catch (_) {} }
function spKeyAttr(key) { return evKeyJs(key); }
// The row's right-hand cell for an ended, unscored game: "Final", or the Report control
// when the game can take reports (stopPropagation keeps the row's own popup closed).
function spFinalCell(e) {
    if (!spCanReport(e)) return '<span class="sp-pill">Final</span>';
    const key = getEventKey(e), mine = spReportedScore(key);
    return `<button type="button" class="sp-pill sp-report-btn" onclick="event.preventDefault();event.stopPropagation();spOpenScoreReport(${spKeyAttr(key)})" title="Know the final score? Report it">${mine ? '✓ ' + escHtml(mine) + ' · ' : ''}Report score</button>`;
}
window.spOpenScoreReport = function(key) {
    const e = allEvents.find(ev => getEventKey(ev) === key);
    if (!e || !spCanReport(e)) { showToast('This game can’t take score reports right now'); return; }
    const sport = spFanSport(e), cap = SP_FAN_CAPS[sport], sets = sport === 'Volleyball';
    const t = e.tags || [];
    const us = t.includes('PM') ? 'Comets' : (spClubLabel(e) || 'Marauders');
    const m = /\s(?:vs\.?|@|at)\s+(.+?)(?:\s+(?:-|·|–).*)?$/i.exec(e.title || '');
    const them = m ? m[1].trim().replace(/\s+(high school|hs)$/i, '') : 'Opponent';
    const prev = spReportedScore(key);
    const pv = prev ? prev.split('-').map(Number) : [0, 0];
    const old = document.getElementById('sp-report-overlay'); if (old) old.remove();
    const ov = document.createElement('div'); ov.id = 'sp-report-overlay';
    ov.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.5);z-index:10000;display:flex;align-items:flex-end;justify-content:center;padding:16px;';
    ov.addEventListener('click', ev => { if (ev.target === ov) ov.remove(); });
    const when = new Date(e.date).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
    const stepper = (id, label, val) => `<div style="flex:1;text-align:center;min-width:0;"><div style="font-size:0.78rem;font-weight:700;color:var(--text-muted);margin-bottom:6px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escHtml(label)}</div><div style="display:flex;align-items:center;justify-content:center;gap:8px;"><button type="button" class="btn btn-sm btn-outline" onclick="spStepScore('${id}',-1,${cap})" aria-label="minus">−</button><input id="${id}" type="number" inputmode="numeric" min="0" max="${cap}" value="${val}" style="width:64px;height:40px;text-align:center;font-size:1.3rem;font-weight:800;border:1px solid var(--border);border-radius:8px;background:var(--surface);color:var(--text);"><button type="button" class="btn btn-sm btn-outline" onclick="spStepScore('${id}',1,${cap})" aria-label="plus">+</button></div></div>`;
    ov.innerHTML = `<div style="background:var(--surface);border-radius:16px;max-width:420px;width:100%;padding:20px;box-shadow:0 10px 40px rgba(0,0,0,0.3);">
        <div style="font-size:1.05rem;font-weight:800;color:var(--navy);">Report the final score</div>
        <div style="font-size:0.85rem;color:var(--text-muted);margin:4px 0 14px;">${escHtml(e.title)} · ${escHtml(when)}${sets ? ' · enter SETS won' : ''}</div>
        <div id="sp-report-form"><div style="display:flex;gap:12px;">${stepper('sp-rep-us', us, pv[0])}${stepper('sp-rep-them', them, pv[1])}</div>
        <div id="sp-report-err" style="color:#b91c1c;font-size:0.82rem;min-height:1.2em;margin-top:8px;"></div>
        <div style="display:flex;gap:8px;margin-top:10px;"><button type="button" class="btn btn-sm btn-outline" style="flex:1;" onclick="document.getElementById('sp-report-overlay').remove()">Cancel</button><button type="button" id="sp-report-submit" class="btn btn-sm" style="flex:2;background:var(--navy);color:#fff;" onclick="spSubmitScoreReport(${spKeyAttr(key)})">${prev ? 'Update my report' : 'Submit score'}</button></div>
        <div style="font-size:0.72rem;color:var(--text-muted);margin-top:10px;">A score goes live once ${SP_FAN_THRESHOLD} different people report the same final. Official scores replace it when posted.</div></div>
        <div id="sp-report-done" style="display:none;"></div>
    </div>`;
    document.body.appendChild(ov);
};
window.spStepScore = function(id, d, cap) { const el = document.getElementById(id); if (!el) return; el.value = Math.max(0, Math.min(cap, (parseInt(el.value, 10) || 0) + d)); };
window.spSubmitScoreReport = async function(key) {
    const e = allEvents.find(ev => getEventKey(ev) === key); if (!e) return;
    const sport = spFanSport(e), cap = SP_FAN_CAPS[sport];
    const us = parseInt((document.getElementById('sp-rep-us') || {}).value, 10), them = parseInt((document.getElementById('sp-rep-them') || {}).value, 10);
    const err = document.getElementById('sp-report-err'), btn = document.getElementById('sp-report-submit');
    if (!err) return;
    if (isNaN(us) || isNaN(them) || us < 0 || them < 0 || us > cap || them > cap) { err.textContent = `Scores run 0–${cap} for ${sport.toLowerCase()}.`; return; }
    if (sport === 'Volleyball' && (Math.max(us, them) < 2 || us === them)) { err.textContent = 'Enter sets won — the winner has 2 or 3.'; return; }
    err.textContent = ''; if (btn) btn.disabled = true;
    try {
        const r = await fetch('report-score.php', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key, us, them, dev: spReporterId() }) });
        const data = await r.json().catch(() => ({}));
        if (!r.ok || !data.ok) { err.textContent = data.error || 'Couldn’t send that — try again in a minute.'; if (btn) btn.disabled = false; return; }
        spRememberReport(key, `${us}-${them}`);
        spRenderReportDone(key, data);
        loadFanScores().then(n => { if (n || data.published) renderSports(); });
    } catch (_) { err.textContent = 'Couldn’t reach the site — check your connection.'; if (btn) btn.disabled = false; }
};
function spRenderReportDone(key, data) {
    const form = document.getElementById('sp-report-form'), done = document.getElementById('sp-report-done');
    if (!form || !done) return;
    form.style.display = 'none'; done.style.display = 'block';
    const n = data.count || 1, need = data.needed || SP_FAN_THRESHOLD, left = Math.max(0, need - n);
    const line = data.published ? 'That score is live — thanks for reporting it.' : `${n} of ${need} fans have reported this game. ${left} more and it goes live.`;
    done.innerHTML = `<div style="font-size:1rem;font-weight:800;color:#15803d;">Thanks!</div><div style="font-size:0.9rem;margin:6px 0 14px;">${line}</div>
      <button type="button" class="btn btn-sm" style="width:100%;background:var(--navy);color:#fff;" onclick="spShareTeam(${spKeyAttr(key)})">📣 Tell your team about Millersville.APP</button>
      <button type="button" class="btn btn-sm btn-outline" style="width:100%;margin-top:8px;" onclick="document.getElementById('sp-report-overlay').remove()">Done</button>`;
}
window.spShareTeam = async function(key) {
    const e = allEvents.find(ev => getEventKey(ev) === key);
    const info = e && typeof spTeamInfo === 'function' ? spTeamInfo(e) : null;
    const url = location.origin + '/sports' + (info && info.level !== 'clubs' && info.label ? `?sport=${encodeURIComponent(info.label)}&lvl=${encodeURIComponent(info.level)}` : '');
    const text = 'Scores, schedules and more for our team — report tonight’s final here:';
    if (navigator.share) { try { await navigator.share({ title: 'Millersville.APP', text, url }); } catch (_) {} return; }
    try { await navigator.clipboard.writeText(url); showToast('Link copied — paste it to your team'); } catch (_) { showToast(url); }
};
async function loadFanScores() {
    try {
        const r = await fetch('fan-scores.json', { cache: 'no-store' });
        if (!r.ok) return 0;   // 404 until the first score ever publishes — normal
        spFanScores = await r.json();
    } catch (_) { return 0; }
    return applyFanScores();
}
function applyFanScores() {
    if (!spFanScores || !spFanScores.scores) return 0;
    let n = 0;
    for (const ev of allEvents) {
        const fs = spFanScores.scores[getEventKey(ev)];
        if (fs && !ev.gameResult && fs.score && fs.result) { ev.gameResult = fs.result; ev.gameScore = fs.score; ev.scoreSource = 'fan'; ev.fanStatus = fs.status || 'fan'; n++; }
    }
    return n;
}

function spGameRow(e, mode) {
    const info = spTeamInfo(e);
    const school = spSchoolOf(e);
    const mu = spParseMatchup(e);
    const home = spIsHome(e);
    const lvl = spLevelWord(e);
    const icon = info ? info.icon : (SPORT_ICON[sportsList.find(s => (e.tags || []).includes(s))] || '🏅');
    const key = evKeyJs(getEventKey(e));
    const venue = (e.location && e.location !== 'TBD') ? e.location : '';
    const hints = spRowHints(e);

    let left, title, sub, right;
    if (mode === 'team') {
        const d = new Date(e.date);
        left = `<span class="sp-row-dow">${escHtml(d.toLocaleDateString('en-US', { weekday: 'short' }))}</span><span class="sp-row-date">${escHtml(d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }))}</span>`;
        // Neutral-site games (neutralSite from the Sidearm payload, 2026-09-28) read "vs X",
        // never "@ X" — the opponent isn't hosting either.
        const neutral = !home && e.neutralSite === true;
        title = mu.opp ? ((home || neutral) ? 'vs ' : '@ ') + mu.opp : e.tournament ? (e.placementEvent || 'Tournament') : mu.rest;   // 2026-12-11: a folded tournament day
        if (lvl && !(spTeamJVView && lvl === 'JV')) title = lvl + ' · ' + title;   // 2026-12-23: every row of the JV view is JV
        // Single-pill both-gender PM sports (Bowling, XC, Swimming, Track, Golf)
        // pool boys and girls into ONE team view, so paired rows read as
        // duplicates ("vs Warwick" twice, 2026-10-13). Name the gender on the
        // row unless the view label already carries it.
        if (school === 'PM' && info && PM_KEEP_GENDER_SINGLE_PILL.indexOf(info.sportTag) !== -1 && !/^(Boys|Girls)\s/.test(spSportTag || '')) {
            const gw = (e.tags || []).find(t => t === 'Boys' || t === 'Girls');
            if (gw) title = gw + ' · ' + title;
        }
        const subBits = [];
        const venueShort = venue.replace(/^Millersville,\s*PA,?\s*/i, '');   // 🏡 already says it (Patch D)
        if (home) subBits.push('🏡 ' + (venueShort || 'Home'));
        else if (neutral) subBits.push('Neutral' + (venue ? ' · ' + venue : ''));
        else if (venue) subBits.push(venue);
        sub = subBits.concat(hints.filter(x => x !== title)).join(' · ');
        const ltT = spLiveScoreText(e);   // Step 2 bridge/live inside a team view
        right = spIsScored(e) ? spScoreCell(e)
            : e.placement ? spPlaceCell(e)
            : ltT && ltT.live ? `<span class="sp-pill sp-pill-live">🔴 ${escHtml(ltT.score)}${ltT.status ? ' · ' + escHtml(ltT.status) : ''}</span>`
            : ltT ? `<span class="sp-row-score">${ltT.letter ? `<span class="sp-res ${ltT.letter === 'W' ? 'sp-res-w' : ltT.letter === 'L' ? 'sp-res-l' : 'sp-res-t'}">${ltT.letter}</span>` : ''}<span class="sp-score">${escHtml(ltT.score)}</span></span>`
            : spGameEnded(e) ? spFinalCell(e) : `<span class="sp-row-time">${escHtml(spTimeCell(e))}</span>`;
    } else {
        const schoolCls = school === 'PM' ? 'sp-school-pm' : school === 'MU' ? 'sp-school-mu' : 'sp-school-clubs';
        const schoolTxt = school === 'Clubs' ? 'Club' : school;
        left = `<span class="sp-row-time">${escHtml(spTimeCell(e))}</span><span class="sp-row-tag"><span class="sp-school ${schoolCls}">${escHtml(schoolTxt)}</span> ${icon}${lvl ? ' <span class="sp-lvl">' + escHtml(lvl) + '</span>' : ''}</span>`;
        const team = info ? info.label : (mu.rest || '');
        title = mu.opp ? `${team} ${home ? 'vs' : '@'} ${mu.opp}` : (e.title || '').replace(/^Millersville University\s+/i, '');
        sub = [venue].concat(hints).filter(Boolean).join(' · ');
        const lt = spLiveScoreText(e);   // Step 2: proxy score while live / post-game bridge
        if (spIsScored(e)) right = spScoreCell(e);
        else if (e.placement) right = spPlaceCell(e);
        else if (lt && lt.live) right = `<span class="sp-pill sp-pill-live">🔴 ${escHtml(lt.score)}${lt.status ? ' · ' + escHtml(lt.status) : ''}</span>`;
        else if (lt) right = `<span class="sp-row-score">${lt.letter ? `<span class="sp-res ${lt.letter === 'W' ? 'sp-res-w' : lt.letter === 'L' ? 'sp-res-l' : 'sp-res-t'}">${lt.letter}</span>` : ''}<span class="sp-score">${escHtml(lt.score)}</span></span>`;
        else if (spGameEnded(e)) right = spFinalCell(e);
        else if (spIsLiveNow(e)) right = '<span class="sp-pill sp-pill-live">🔴 Live</span>';
        else right = home ? '<span class="sp-pill sp-pill-home">🏡 Home</span>' : '<span class="sp-pill">Away</span>';
    }
    const isFavRow = mode !== 'team' && typeof isEventFavorited === 'function' && isEventFavorited(e);   // mixed list only — a team view's rows are all that team (Patch F)
    const favCls = '';   // 2026-11-12: .sp-row-fav tint retired — the ★ below is the only favorite mark
    const favStar = isFavRow ? '<span class="sp-row-star" title="Favorite team">★</span>' : '';   // Patch E: inline favorite marker
    return `<a href="#" class="sp-row${favCls}" data-event-key="${key}" onclick="event.preventDefault();window.openEventDetails(${key})">`
        + `<span class="sp-row-left">${left}</span>`
        + `<span class="sp-row-main"><span class="sp-row-title">${favStar}${escHtml(title)}</span>${sub ? `<span class="sp-row-sub">${escHtml(sub)}</span>` : ''}</span>`
        + `<span class="sp-row-right">${right}</span>`
        + `</a>`;
}
// Day-header count for the mixed list: "4 games · 3 PM · 1 MU".
function spDayCountText(events) {
    const n = events.length;
    let txt = n + (n === 1 ? ' game' : ' games');
    const c = { PM: 0, MU: 0, Clubs: 0 };
    events.forEach(e => { const s = spSchoolOf(e); if (c[s] !== undefined) c[s]++; });
    const parts = [];
    if (c.PM) parts.push(c.PM + ' PM');
    if (c.MU) parts.push(c.MU + ' MU');
    if (c.Clubs) parts.push(c.Clubs + ' Club');
    if (parts.length > 1) txt += '<span class="sp-day-schools"> · ' + parts.join(' · ') + '</span>';
    return txt;
}

// ---- Team strip (Patch G) --------------------------------------------------
// The Sports page's ONLY team navigation (Patch G, 2026-09-18 — the Filter drawer
// and the sport-pill row are retired). One row per shown school: EVERY in-season
// team as a tile (favorites first, ★ badge; the old cap-6 is gone), then an
// "Off season (N) ▸" tile that expands an inline second line holding the
// off-season teams (next game date), season-complete teams, and not-yet-published
// teams ("Schedule TBA"). The roster is STATIC — SPORT_GENDERS × *_SPORT_ORDER —
// so MU Baseball has a tile in September even though Sidearm hasn't posted 2027;
// the feed only decides each team's STATE. In/off season = the two-sided 7/21-day
// rule (SP_IN_SEASON_DAYS / SP_NEAR_DAYS / SP_SEASON_MIN, defined below
// renderSports). Marauders + unset: MU row, chip "+ 🎓 Clubs" adds the MU club
// row; townies: PM row, chip "+ 🏴‍☠️ MU". The chip is remembered per device
// (SP_STRIP_OTHER_KEY). Club rows are ORG-keyed (Club Softball, Men's Ice Hockey
// (D2)…): GetInvolved club posts carry an org, rarely a clean sport tag, and have
// no static roster — only orgs with a game in the 13-month window appear.
function spClubLabel(e) { return String(e.orgShortName || e.orgName || '').trim(); }
function spRosterTeams(level) {
    const out = [];
    const order = level === 'pm' ? PM_SPORT_ORDER : MU_SPORT_ORDER;
    const table = SPORT_GENDERS[level] || {};
    order.forEach(sportTag => {
        if (!(sportTag in table)) return;
        const display = sportDisplayName(sportTag);
        const genders = sportGendersFor(level, sportTag);
        (genders.length >= 2 ? genders : [null]).forEach(gender => {
            const label = gender ? gender + ' ' + display : display;
            const prefId = level + '-' + sportSuffix(sportTag) + (gender ? '-' + GENDER_SUFFIX[gender] : '');
            out.push({ level, sportTag, display, gender, label, prefId, icon: SPORT_ICON[sportTag] || '🏅' });
        });
    });
    return out;
}
// ---- Hudl highlight clips on a team page (2026-12-11) ------------------------
// Rows the build stamped with highlightLink / highlightThumb / highlightDur. Every card
// OPENS HUDL in a new tab (Adam, 2026-12-11) -- nothing plays here. Inline styles only:
// style.css and index.html are untouched. No clips for the team = no strip.
const SP_HL_MAX = 8;
const SP_HL_ALL = 'https://fan.hudl.com/usa/pa/millersville/organization/6727/penn-manor-high-school/video';
function spIsHudlUrl(u) { return /^https:\/\/([a-z0-9-]+\.)*hudl\.com\//i.test(String(u || '')); }
function spFmtClipLen(s) { s = Math.round(+s || 0); return s > 0 ? Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0') : ''; }
// ---- Team page, 2026-12-16 layout ------------------------------------------
// Adam 12-16: "I want people to easily see recent results, highlights, and next games."
// Order: title -> record chips -> NEXT GAME card (tap = the game's popup) -> latest result
// with its Hudl clip -> recent results (clip link per game) -> section standings (Penn Manor
// only, pm-standings.json from the Lancaster-Lebanon League sheets; league short names, no
// credit line) -> the rest of the schedule -> JV / Instagram. The separate highlights strip
// is gone: clips sit on their games. Inline styles only: style.css / index.html untouched.
let spStandings = null, spStandingsAsked = false;
function spLoadStandings() {
    if (spStandingsAsked) return;
    spStandingsAsked = true;
    fetch('pm-standings.json', { cache: 'no-store' })
        .then(r => (r.ok ? r.json() : null))
        .then(j => { spStandings = (j && Array.isArray(j.groups)) ? j.groups : []; }, () => { spStandings = []; })
        .then(() => { if (spSportTag && document.querySelector('#sp-events-container .sp-team-head')) renderSports(); });
}
function spTeamStandings(level, label) {
    if (level !== 'pm' || !Array.isArray(spStandings)) return [];
    return spStandings.filter(g => g && g.label === label && !g.empty && Array.isArray(g.rows) && Array.isArray(g.cols) && g.rows.some(r => r && r.pm));
}
// ---- District 3 playoff race (Penn Manor) + PSAC standings (MU), 2026-12-22 ----------------
// Adam 12-22: two more cards on the team page, under the section standings. Penn Manor: the
// District 3 power ranking for Penn Manor's class -- the two teams above and below, a dashed
// line where the playoff field ends, "show all". MU: the PSAC table for the team's division
// (conference record, overall, streak), "show" for the other division. No credit line, no
// link out; the header row gets jump links down to the cards. Data: pm-rankings.json and
// mu-standings.json, both written by scripts/scrape.js; a missing or bad file = no card.
let spRankData = null, spPsacData = null, spRankAsked = false, spRankAll = false, spPsacAll = false;
function spLoadRankings() {
    if (spRankAsked) return;
    spRankAsked = true;
    const get = f => fetch(f, { cache: 'no-store' }).then(r => (r.ok ? r.json() : null)).then(j => ((j && Array.isArray(j.groups)) ? j.groups : []), () => []);
    Promise.all([get('pm-rankings.json'), get('mu-standings.json')])
        .then(a => { spRankData = a[0]; spPsacData = a[1]; })
        .then(() => { if ((spRankData.length || spPsacData.length) && spSportTag && document.querySelector('#sp-events-container .sp-team-head')) renderSports(); });
}
function spTeamRanking(level, label) {
    if (level !== 'pm' || !Array.isArray(spRankData)) return null;
    return spRankData.find(g => g && g.label === label && !g.empty && Array.isArray(g.rows) && g.rows.some(r => r && r.pm)) || null;
}
function spTeamPsac(level, label, isClub) {
    if (level !== 'mu' || isClub || !Array.isArray(spPsacData)) return null;
    return spPsacData.find(g => g && (g.label === label || g.sport === label) && !g.empty && Array.isArray(g.cols) && Array.isArray(g.divisions)
        && g.divisions.some(d => d && Array.isArray(d.rows) && d.rows.some(r => r && r.mu))) || null;
}
window.spToggleRankAll = function() { spRankAll = !spRankAll; renderSports(); };
window.spTogglePsacAll = function() { spPsacAll = !spPsacAll; renderSports(); };
window.spJumpTo = function(id) {
    const el = document.getElementById(id);
    if (!el) return;
    let calm = false;
    try { calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (_) {}
    el.scrollIntoView({ behavior: calm ? 'auto' : 'smooth', block: 'start' });
};
function spOrdinal(n) { n = +n || 0; const t = n % 100; return n + (t >= 11 && t <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] || 'th'); }
const SP_CARD_BOX = 'background:var(--surface);border:1px solid var(--border);border-radius:12px;padding:14px;margin-bottom:12px;scroll-margin-top:calc(var(--header-h, 56px) + 52px);';
const SP_CARD_HEAD = 'font-size:0.72rem;font-weight:800;letter-spacing:0.08em;color:var(--text-muted);margin-bottom:8px;';
function spRankCard(g) {
    const all = g.rows, i = all.findIndex(r => r.pm), me = all[i], q = +g.qualifiers || 0;
    let rows = all;
    if (!spRankAll && all.length > 5) { const b = Math.min(all.length, Math.max(0, i - 2) + 5), a = Math.max(0, b - 5); rows = all.slice(a, b); }
    const ties = all.some(r => +r.t > 0);
    const grid = 'display:grid;grid-template-columns:26px minmax(0,1fr) ' + (ties ? '62px' : '46px') + ' 50px;align-items:center;gap:2px;';
    const head = `<div style="${grid}padding:0 8px;font-size:0.72rem;font-weight:800;color:var(--text-muted);"><span></span><span>Team</span><span style="text-align:right;">${ties ? 'W-L-T' : 'W-L'}</span><span style="text-align:right;">Rating</span></div>`;
    let cutShown = false;
    const body = rows.map((r, k) => {
        const cut = q > 0 && r.rank === q + 1 && k > 0, out = q > 0 && r.rank > q && !r.pm;
        if (cut) cutShown = true;
        const name = SCHOOL_SHORT_ALIASES[String(r.team).toLowerCase()] || r.team;
        return (cut ? '<div aria-hidden="true" style="border-top:2px dashed #b45309;margin:3px 8px;"></div>' : '')
            + `<div style="${grid}padding:7px 8px;border-radius:8px;font-size:0.88rem;${r.pm ? 'background:var(--navy-soft);font-weight:800;' : out ? 'color:var(--text-muted);' : ''}">`
            + `<span style="color:var(--text-muted);font-weight:400;">${escHtml(String(r.rank))}</span><span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escHtml(String(name))}</span>`
            + `<span style="text-align:right;">${escHtml(spFmtRec(+r.w || 0, +r.l || 0, ties ? (+r.t || 0) : 0))}</span>`
            + `<span style="text-align:right;">${escHtml((+r.rating || 0).toFixed(3).replace(/^0\./, '.'))}</span></div>`;
    }).join('');
    const line = `<b>Penn Manor is ${escHtml(spOrdinal(me.rank))}.</b>` + (q ? ` The top ${q} teams make the playoffs.` : '');
    const up = /^(\d{4})-(\d{2})-(\d{2})\s+(\d{1,2}:\d{2})\s*([ap])m$/i.exec(String(g.pageAsOf || ''));
    const when = up ? ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][+up[2] - 1] + ' ' + (+up[3]) + ', ' + up[4] + ' ' + up[5].toUpperCase() + 'M' : '';
    const foot = [g.freeze ? 'Rankings lock ' + g.freeze : '', when ? 'updated ' + when : ''].filter(Boolean).join(' · ');
    return `<div id="sp-card-districts" class="sp-standings" style="${SP_CARD_BOX}">`
        + `<div style="${SP_CARD_HEAD}">${escHtml('DISTRICT 3 PLAYOFF RACE · CLASS ' + (g.cls || ''))}</div>`
        + `<div style="font-size:0.9rem;line-height:1.4;margin-bottom:8px;">${line}</div>` + head + body
        + (cutShown ? '<div style="display:flex;align-items:center;gap:8px;font-size:0.76rem;font-weight:700;color:#92400e;margin:6px 8px 0;"><span aria-hidden="true" style="width:22px;border-top:2px dashed #b45309;"></span>Playoff cut line</div>' : '')
        + (all.length > 5 ? `<button type="button" class="sp-jv-toggle" style="margin-top:10px;" onclick="spToggleRankAll()" aria-expanded="${spRankAll ? 'true' : 'false'}">${spRankAll ? '▾ Show fewer teams' : '▸ Show all of Class ' + escHtml(g.cls || '') + ' (' + all.length + ' teams)'}</button>` : '')
        + (foot ? `<div style="font-size:0.76rem;color:var(--text-muted);margin-top:8px;">${escHtml(foot)}</div>` : '') + `</div>`;
}
function spPsacCard(g) {
    const mine = g.divisions.find(d => d.rows.some(r => r.mu)), others = g.divisions.filter(d => d !== mine && d.rows.length);
    const keep = g.cols.map((c, i) => (/pct/i.test(c) ? -1 : i)).filter(i => i >= 0);   // Conf / PSAC, Pts, Overall, Streak -- the percentage columns are left out
    const wide = c => (/overall/i.test(c) ? '58px' : /streak/i.test(c) ? '48px' : /pts/i.test(c) ? '34px' : '50px');
    const grid = 'display:grid;grid-template-columns:minmax(0,1fr) ' + keep.map(i => wide(g.cols[i])).join(' ') + ';align-items:center;gap:2px;';
    const head = `<div style="${grid}padding:0 8px;font-size:0.72rem;font-weight:800;color:var(--text-muted);"><span>Team</span>${keep.map(i => `<span style="text-align:right;">${escHtml(String(g.cols[i]))}</span>`).join('')}</div>`;
    const rowsOf = d => d.rows.map(r => `<div style="${grid}padding:7px 8px;border-radius:8px;font-size:0.88rem;${r.mu ? 'background:var(--navy-soft);font-weight:800;' : ''}">`
        + `<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escHtml(String(r.team))}</span>`
        + keep.map(i => `<span style="text-align:right;">${escHtml(String((r.vals || [])[i] ?? ''))}</span>`).join('') + `</div>`).join('');
    // "Tied for 2nd, 1 game behind Shepherd." -- from the conference record as listed; left out when it cannot be read.
    let line = '';
    try {
        const k = mine.rows.findIndex(r => r.mu), me = mine.rows[k], same = r => (r.vals || [])[0] === me.vals[0] && (keep.length < 2 || !/pts/i.test(g.cols[1]) || r.vals[1] === me.vals[1]);
        const first = mine.rows.findIndex(same), tied = mine.rows.filter(same).length > 1, where = mine.name ? 'the ' + mine.name : 'the PSAC';
        const wl = s => { const m = /^(\d+)-(\d+)$/.exec(String(s || '')); return m ? [+m[1], +m[2]] : null; };
        const a = wl(mine.rows[0].vals[0]), b = wl(me.vals[0]);
        if (first === 0) line = `<b>${tied ? 'Tied for 1st' : 'First'}</b> in ${escHtml(where)}.`;
        else {
            const gb = a && b ? ((a[0] - b[0]) + (b[1] - a[1])) / 2 : 0;
            const gbTxt = gb > 0 ? ', ' + (gb === 0.5 ? '½ game' : (Math.floor(gb) + (gb % 1 ? '½' : '')) + (gb === 1 ? ' game' : ' games')) + ' behind ' + escHtml(String(mine.rows[0].team)) : ' in ' + escHtml(where);
            line = `<b>${tied ? 'Tied for ' : ''}${escHtml(spOrdinal(first + 1))}</b>${gbTxt}.`;
        }
    } catch (_) { line = ''; }
    const asOf = new Date(g.asOf);
    const when = isNaN(asOf.getTime()) ? '' : ' · updated ' + asOf.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    const sub = t => `<div style="${SP_CARD_HEAD}margin-top:14px;">${escHtml(t)}</div>`;
    return `<div id="sp-card-psac" class="sp-standings" style="${SP_CARD_BOX}">`
        + `<div style="${SP_CARD_HEAD}">${escHtml(('PSAC ' + (mine.name ? mine.name + ' ' : '') + 'standings').toUpperCase())}</div>`
        + (line ? `<div style="font-size:0.9rem;line-height:1.4;margin-bottom:8px;">${line}</div>` : '') + head + rowsOf(mine)
        + (spPsacAll ? others.map(d => sub(('PSAC ' + (d.name || '') + ' standings').toUpperCase()) + head + rowsOf(d)).join('') : '')
        + (others.length ? `<button type="button" class="sp-jv-toggle" style="margin-top:10px;" onclick="spTogglePsacAll()" aria-expanded="${spPsacAll ? 'true' : 'false'}">${spPsacAll ? '▾ Hide PSAC ' + escHtml(others.map(d => d.name).join(' / ')) : '▸ Show PSAC ' + escHtml(others.map(d => d.name).join(' / '))}</button>` : '')
        + `<div style="font-size:0.76rem;color:var(--text-muted);margin-top:8px;">Order as the conference lists it${escHtml(when)}</div></div>`;
}
function spStandingsCard(g) {
    const cols = g.cols.map(c => (c === 'Points' ? 'Pts' : c === 'Tie' ? 'T' : String(c)));
    const grid = `display:grid;grid-template-columns:26px minmax(0,1fr) ${cols.map(() => '34px').join(' ')};align-items:center;gap:2px;`;
    const head = `<div style="${grid}padding:0 8px;font-size:0.72rem;font-weight:800;color:var(--text-muted);"><span></span><span>Team</span>${cols.map(c => `<span style="text-align:right;">${escHtml(c)}</span>`).join('')}</div>`;
    const rows = g.rows.map(r => `<div style="${grid}padding:7px 8px;border-radius:8px;font-size:0.88rem;${r.pm ? 'background:var(--navy-soft);font-weight:800;' : ''}">`
        + `<span style="color:var(--text-muted);font-weight:400;">${r.rank == null ? '' : escHtml(String(r.rank))}</span><span>${escHtml(String(r.team))}</span>`
        + cols.map((_, i) => `<span style="text-align:right;">${escHtml(String((r.vals || [])[i] ?? ''))}</span>`).join('') + `</div>`).join('');
    const asOf = new Date(g.asOf);
    const when = isNaN(asOf.getTime()) ? '' : ' · updated ' + asOf.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    const name = ((g.group ? g.group + ' · ' : '') + (g.section || 'Section') + ' standings').toUpperCase();
    return `<div class="sp-standings" style="background:var(--surface);border:1px solid var(--border);border-radius:12px;padding:14px;margin-bottom:12px;">`
        + `<div style="font-size:0.72rem;font-weight:800;letter-spacing:0.08em;color:var(--text-muted);margin-bottom:8px;">${escHtml(name)}</div>`
        + head + rows + `<div style="font-size:0.76rem;color:var(--text-muted);margin-top:8px;">League games only${escHtml(when)}</div></div>`;
}
// One game's short label for the cards: "vs Lebanon", "@ Hempfield", a tournament's name.
function spTeamGameLabel(e) {
    const mu = spParseMatchup(e), home = spIsHome(e), neutral = !home && e.neutralSite === true, lvl = spLevelWord(e), info = spTeamInfo(e);
    let t = mu.opp ? ((home || neutral) ? 'vs ' : '@ ') + mu.opp : e.tournament ? (e.placementEvent || 'Tournament') : (e.placementEvent || mu.rest);
    if (spSchoolOf(e) === 'PM' && info && PM_KEEP_GENDER_SINGLE_PILL.indexOf(info.sportTag) !== -1 && !/^(Boys|Girls)\s/.test(spSportTag || '')) {
        const gw = (e.tags || []).find(x => x === 'Boys' || x === 'Girls');
        if (gw) t = gw + ' · ' + t;
    }
    return (lvl && !(spTeamJVView && lvl === 'JV') ? lvl + ' · ' : '') + t;
}
function spTeamWhen(e) {
    const d = new Date(e.date);
    return d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
}
function spResPill(e) {
    const r = spIsScored(e) ? e.gameResult : '';
    const bg = r === 'W' ? '#047857' : r === 'L' ? '#b91c1c' : '#475569';
    return `<span aria-hidden="true" style="display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;border-radius:8px;background:${bg};color:#fff;font-weight:800;font-size:0.8rem;flex:none;">${escHtml(r || '–')}</span>`;
}
function spResText(e) { return spIsScored(e) ? e.gameScore : e.placement ? e.placement : ''; }   // '' = a meet or an unreported game: the label stands alone
function spNextGameCard(upcoming) {
    const e = upcoming[0], key = evKeyJs(getEventKey(e)), d = new Date(e.date);
    const started = d.getTime() <= Date.now();
    const liveNow = spIsLiveNow(e);   // stream-gated, the same rule as the rows and the popup
    const lt = spLiveScoreText(e);
    const venue = (e.location && e.location !== 'TBD') ? e.location.replace(/^Millersville,\s*PA,?\s*/i, '') : '';
    const line = [spTeamWhen(e), spTimeCell(e), venue].filter(Boolean).join(' · ');
    const live = lt ? `<span style="display:block;font-size:0.9rem;font-weight:800;margin-top:2px;">${lt.live ? '🔴 ' : ''}${escHtml(lt.score)}${lt.status ? ' · ' + escHtml(lt.status) : ''}</span>` : '';
    // 2026-12-17 (Adam): the stream must be visible without opening the popup, and one tap
    // from here. Its own pill under the game line, straight to the stream; red "Watch live"
    // while the game is on. The rest of the box still opens the popup.
    const pill = 'display:inline-flex;align-items:center;gap:6px;min-height:40px;padding:0 14px;border-radius:50px;font-size:0.86rem;font-weight:800;text-decoration:none;';
    const acts = [];
    if (/^https?:\/\//i.test(e.streamLink || '')) acts.push(liveNow
        ? `<a href="${escHtml(e.streamLink)}" target="_blank" rel="noopener" class="sp-next-stream" style="${pill}background:#b91c1c;color:#fff;border:1px solid #b91c1c;">🔴 Watch live ↗</a>`
        : `<a href="${escHtml(e.streamLink)}" target="_blank" rel="noopener" class="sp-next-stream" style="${pill}background:transparent;color:#fff;border:1px solid rgba(255,255,255,0.7);">📺 Live stream ↗</a>`);
    if (liveNow && /^https?:\/\//i.test(e.liveStatsLink || '')) acts.push(`<a href="${escHtml(e.liveStatsLink)}" target="_blank" rel="noopener" style="${pill}background:transparent;color:#fff;border:1px solid rgba(255,255,255,0.7);">📊 Live stats ↗</a>`);
    const more = upcoming.slice(1, 3).map(x => `<a href="#" data-event-key="${evKeyJs(getEventKey(x))}" onclick="event.preventDefault();window.openEventDetails(${evKeyJs(getEventKey(x))})" style="display:block;color:#fff;text-decoration:none;font-size:0.82rem;padding:5px 0;"><b>${escHtml(spTeamWhen(x))}</b> · ${escHtml(spTimeCell(x))} · ${escHtml(spTeamGameLabel(x))}${x.streamLink ? ' · 📺\u00a0Stream' : ''}</a>`).join('');
    return `<div class="sp-next-card" id="sp-next-divider" style="background:var(--navy);color:#fff;border-radius:12px;padding:16px;margin-bottom:12px;">`
        + `<a href="#" data-event-key="${key}" onclick="event.preventDefault();window.openEventDetails(${key})" style="display:block;color:#fff;text-decoration:none;">`
        + `<span class="sp-next-label" style="display:block;color:#fcd34d;">${liveNow ? '🔴 LIVE NOW' : started ? 'IN PROGRESS' : (spTeamJVView ? 'NEXT JV GAME · ' : 'NEXT GAME · ') + escHtml(spNextGameLabel(d))}</span>`
        + `<span style="display:block;font-size:1.45rem;font-weight:800;line-height:1.2;margin:6px 0 4px;">${escHtml(spTeamGameLabel(e))}</span>`
        + `<span style="display:block;font-size:0.88rem;">${escHtml(line)}</span>${live}</a>`
        + (acts.length ? `<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:12px;">${acts.join('')}</div>` : '')
        + (more ? `<div style="border-top:1px solid rgba(255,255,255,0.25);margin-top:12px;padding-top:7px;">${more}</div>` : '')
        + `</div>`;
}
function spClipThumb(e, w) {
    const len = spFmtClipLen(e.highlightDur);
    const img = spIsHudlUrl(e.highlightThumb) ? `<img src="${escHtml(e.highlightThumb)}" alt="" loading="lazy" decoding="async" onerror="this.style.display='none'" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover;">` : '';
    return `<a href="${escHtml(e.highlightLink)}" target="_blank" rel="noopener" aria-label="${escHtml('Highlights: ' + spTeamGameLabel(e) + ', ' + spTeamWhen(e) + ' (opens Hudl)')}" style="flex:0 0 ${w}px;display:block;position:relative;aspect-ratio:16/9;border-radius:10px;overflow:hidden;background:var(--navy);border:1px solid var(--border);">${img}`
        + `<span aria-hidden="true" style="position:absolute;left:8px;bottom:6px;font-size:0.75rem;font-weight:800;color:#fff;background:rgba(0,0,0,0.72);border-radius:6px;padding:2px 7px;">▶${len ? ' ' + escHtml(len) : ''}</span></a>`;
}
function spLatestResultCard(e) {
    const key = evKeyJs(getEventKey(e)), clip = spIsHudlUrl(e.highlightLink);
    const where = spIsHome(e) ? 'Home' : e.neutralSite === true ? 'Neutral' : 'Away';
    const report = (!spIsScored(e) && !e.placement && spCanReport(e)) ? `<div style="margin-top:10px;">${spFinalCell(e)}</div>` : '';
    return `<div class="sp-latest" style="background:var(--surface);border:1px solid var(--border);border-radius:12px;padding:14px;margin-bottom:12px;">`
        + `<div style="font-size:0.72rem;font-weight:800;letter-spacing:0.08em;color:var(--text-muted);margin-bottom:10px;">${spTeamJVView ? 'LATEST JV RESULT' : 'LATEST RESULT'}</div>`
        + `<div style="display:flex;gap:12px;align-items:center;">${clip ? spClipThumb(e, 132) : ''}`
        + `<a href="#" data-event-key="${key}" onclick="event.preventDefault();window.openEventDetails(${key})" style="flex:1;min-width:0;text-decoration:none;color:var(--text);">`
        + (spResText(e) ? `<span style="display:flex;align-items:center;gap:8px;">${spResPill(e)}<span style="font-size:1.3rem;font-weight:800;">${escHtml(spResText(e))}</span></span>`
            + `<span style="display:block;font-size:0.9rem;font-weight:700;margin-top:4px;">${escHtml(spTeamGameLabel(e))}</span>`
            : `<span style="display:block;font-size:1.1rem;font-weight:800;">${escHtml(spTeamGameLabel(e))}</span>`)
        + `<span style="display:block;font-size:0.76rem;color:var(--text-muted);">${escHtml(spTeamWhen(e) + ' · ' + where)}</span></a></div>`
        + (clip ? `<a href="${escHtml(e.highlightLink)}" target="_blank" rel="noopener" class="sp-team-link" style="display:inline-block;margin:10px 0 0;">▶ Watch highlights on Hudl ↗</a>` : '') + report
        + `</div>`;
}
function spResultRow(e) {
    const key = evKeyJs(getEventKey(e)), clip = spIsHudlUrl(e.highlightLink);
    const right = clip ? `<a href="${escHtml(e.highlightLink)}" target="_blank" rel="noopener" class="sp-team-link" style="margin-left:0;white-space:nowrap;" aria-label="${escHtml('Highlights: ' + spTeamGameLabel(e) + ' (opens Hudl)')}">▶ Highlights</a>`
        : (!spIsScored(e) && !e.placement && spCanReport(e)) ? spFinalCell(e) : '';
    return `<div class="sp-result-row" style="display:flex;align-items:center;gap:10px;min-height:44px;padding:4px 0;">${spResText(e) ? spResPill(e) : ''}`
        + `<a href="#" data-event-key="${key}" onclick="event.preventDefault();window.openEventDetails(${key})" style="flex:1;min-width:0;text-decoration:none;color:var(--text);">`
        + `<span style="display:block;font-size:0.9rem;">${spResText(e) ? '<b>' + escHtml(spResText(e)) + '</b> ' + escHtml(spTeamGameLabel(e)) : '<b>' + escHtml(spTeamGameLabel(e)) + '</b>'}</span>`
        + `<span style="display:block;font-size:0.76rem;color:var(--text-muted);">${escHtml(spTeamWhen(e) + ' · ' + (spIsHome(e) ? 'Home' : e.neutralSite === true ? 'Neutral' : 'Away'))}</span></a>${right}</div>`;
}
let spTeamAllSched = false;   // team view: the whole remaining schedule shown (session-only)
window.spToggleTeamSched = function() { spTeamAllSched = !spTeamAllSched; renderSports(); };
const SP_TEAM_RECENT = 4, SP_TEAM_SCHED = 4;
function spStripTeamsFor(level) {
    const today = todayMidnight(), todayStr = toDateStr(today);
    const seasonStart = toDateStr(addDays(today, -SP_IN_SEASON_DAYS)), seasonEnd = toDateStr(addDays(today, SP_IN_SEASON_DAYS));
    const nearStart = toDateStr(addDays(today, -SP_NEAR_DAYS)), nearEnd = toDateStr(addDays(today, SP_NEAR_DAYS));
    const isClub = level === 'clubs';
    const teams = new Map(); // label -> {info, near, win, total, next, last}
    const touch = info => {
        let t = teams.get(info.label);
        if (!t) { t = { info, near: 0, win: 0, total: 0, next: null, last: null }; teams.set(info.label, t); }
        return t;
    };
    if (!isClub) spRosterTeams(level).forEach(touch);
    (allEvents || []).forEach(e => {
        if (!isSportEvent(e)) return;
        const tags = e.tags || [];
        let info;
        if (isClub) {
            if (!matchesSportSource(tags, 'Clubs')) return;
            const label = spClubLabel(e);
            if (!label) return;
            const sportTag = sportsList.find(s => tags.indexOf(s) !== -1) || null;
            info = { level: 'clubs', sportTag, display: label, gender: null, label, prefId: null, icon: (sportTag && SPORT_ICON[sportTag]) || '🎓' };
        } else {
            info = spTeamInfo(e);
            if (!info || info.level !== level) return;
        }
        const t = touch(info);
        if (isClub && !t.info.sportTag && info.sportTag) t.info = info;   // first sport-tagged game names the club's icon
        t.total++;
        const d = localDateStr(e.date);
        if (d >= todayStr && (!t.next || d < t.next)) t.next = d;
        if (d < todayStr && (!t.last || d > t.last)) t.last = d;
        if (d < seasonStart || d > seasonEnd) return;
        t.win++;
        if (d >= nearStart && d <= nearEnd) t.near++;
    });
    const all = Array.from(teams.values());
    const isIn = t => t.near >= 1 || t.win >= SP_SEASON_MIN;
    const isFav = t => !!(t.info.prefId && feedPrefs && feedPrefs.indexOf(t.info.prefId) !== -1);
    const order = level === 'pm' ? PM_SPORT_ORDER : MU_SPORT_ORDER;
    const cmp = (a, b) => {
        const fa = isFav(a) ? 0 : 1, fb = isFav(b) ? 0 : 1;
        if (fa !== fb) return fa - fb;
        const oa = order.indexOf(a.info.sportTag), ob = order.indexOf(b.info.sportTag);
        if (oa !== ob) return (oa === -1 ? 99 : oa) - (ob === -1 ? 99 : ob);
        return a.info.label.localeCompare(b.info.label);
    };
    let inSeason = all.filter(isIn), off = all.filter(t => !isIn(t));
    if (inSeason.length === 0) { inSeason = all; off = []; }   // dead period: everything on the main line
    // Off-season order: published next game first (soonest), then season complete,
    // then Schedule TBA; favorites/sport order break ties.
    const offKey = t => t.next ? '0' + t.next : t.total ? '1' + (t.last || '') : '2';
    off.sort((a, b) => { const ka = offKey(a), kb = offKey(b); return ka < kb ? -1 : ka > kb ? 1 : cmp(a, b); });
    const dec = (t, isOff) => ({ ...t, fav: isFav(t), off: isOff });
    return { inSeason: inSeason.sort(cmp).map(t => dec(t, false)), off: off.map(t => dec(t, true)) };
}
function spStripDate(d) { return new Date(d + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' }); }
function spTile(t, level) {
    const active = spTeamModeActive() && spTeamLevel === level && spSportTag === t.info.label;
    const esc = t.info.label.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/"/g, '&quot;');
    const tba = t.off && t.total === 0;
    const sub = !t.off ? '' : t.next ? 'Next ' + spStripDate(t.next) : t.total ? 'Season over' : 'Schedule TBA';
    const live = spTileLiveKeys.has(level + '|' + t.info.label);   // red dot while a game is live (2026-09-20)
    return `<button type="button" class="sp-tile${active ? ' active' : ''}${t.fav ? ' sp-tile-fav' : ''}${tba ? ' sp-tile-tba' : ''}${live ? ' sp-tile-live' : ''}" onclick="setSportType('${esc}','${level}')" title="${escHtml(t.info.label)}${t.fav ? ' (favorite)' : ''}${live ? ' — LIVE now' : ''}${sub ? ' — ' + escHtml(sub) : ''}">`
        + (t.fav ? '<span class="sp-tile-star" aria-hidden="true">★</span>' : '')
        + (live ? '<span class="sp-tile-livedot" aria-label="Live now"></span>' : '')
        + `<span class="sp-tile-icon">${t.info.icon}</span><span class="sp-tile-label">${escHtml(t.info.label)}</span>`
        + (sub ? `<span class="sp-tile-sub">${escHtml(sub)}</span>` : '')
        + `</button>`;
}
let spTileLiveKeys = new Set();   // refreshed by spStripRow; read by spTile
function spStripRow(level, heading, chipHtml) {
    spTileLiveKeys = spLiveTeamKeys();
    const { inSeason, off } = spStripTeamsFor(level);
    let html = `<div class="sp-strip-head"><span class="sp-strip-title">${heading}</span>${chipHtml || ''}</div>`;
    if (inSeason.length === 0 && off.length === 0) {
        return html + `<div class="sp-strip-empty">No ${level === 'clubs' ? 'club' : ''} games posted yet.</div>`;
    }
    // Auto-open the off-season line when the active team lives in it (deep link).
    const open = !!spStripOpen[level] || off.some(t => spTeamModeActive() && spTeamLevel === level && spSportTag === t.info.label);
    const tiles = inSeason.map(t => spTile(t, level)).join('');
    const offTile = off.length
        ? `<button type="button" class="sp-tile sp-tile-more" onclick="spStripToggle('${level}')" aria-expanded="${open ? 'true' : 'false'}" title="${open ? 'Hide' : 'Show'} off-season teams"><span class="sp-tile-icon">${off.length}</span><span class="sp-tile-label">off season ${open ? '▾' : '▸'}</span></button>`
        : '';
    html += `<div class="sp-strip-row" data-lv="${level === 'pm' ? 'PM' : level === 'mu' ? 'MU' : 'Clubs'}">${tiles}${offTile}</div>`;   // data-lv: compact-view lead-in (2026-11-13)
    if (open && off.length) html += `<div class="sp-strip-row sp-strip-off">${off.map(t => spTile(t, level)).join('')}</div>`;
    return html;
}
function renderTeamStrip() {
    const sticky = document.querySelector('#view-sports .sticky-nav-bar');
    if (!sticky || !sticky.parentNode) return;
    let strip = document.getElementById('sp-team-strip');
    if (!strip) {
        strip = document.createElement('div');
        strip.id = 'sp-team-strip';
    }
    // 2026-12-23 (Adam): the strip sits BEFORE the sticky bar and scrolls away with the page.
    // (11-13 had it inside the bar, shrinking to icon chips: icons alone could not tell boys
    // from girls, and the shrink moved the page under a jump link.)
    if (strip.parentNode !== sticky.parentNode || strip.nextElementSibling !== sticky) sticky.parentNode.insertBefore(strip, sticky);
    if (!allEvents || allEvents.length === 0) { strip.innerHTML = ''; return; }
    const primary = spPrimaryLevel(), other = primary === 'pm' ? 'mu' : 'clubs';
    const name = l => l === 'pm' ? 'Penn Manor Comets' : l === 'mu' ? '🏴‍☠️ Marauders' : '🎓 MU Clubs';
    const otherShort = other === 'mu' ? '🏴‍☠️ MU' : '🎓 Clubs';
    const on = spStripOtherOn();
    let chip;
    if (spTeamModeActive()) {
        chip = `<a href="#" class="sp-strip-chip sp-strip-exit" onclick="event.preventDefault();setSportType(null)">✕ All sports</a>`;
    } else {
        chip = `<button type="button" class="sp-strip-chip${on ? ' active' : ''}" onclick="spToggleStripOther()" aria-pressed="${on ? 'true' : 'false'}">${on ? '✓ ' : '+ '}${otherShort}${on ? ' shown' : ''}</button>`;
    }
    // "+ ☄️ Comets" (2026-11-13, Follow vs See): Marauders SEE Penn Manor games from here —
    // the SP_PM Show bit, replacing the PM-sports 👁 that used to live in ⚙️.
    const cometsOn = primary === 'mu' && spCometsShown();
    if (primary === 'mu' && !spTeamModeActive()) {
        chip = `<span style="display:inline-flex;gap:6px;flex-wrap:wrap;justify-content:flex-end;">${chip}<button type="button" class="sp-strip-chip${cometsOn ? ' active' : ''}" onclick="spToggleComets()" aria-pressed="${cometsOn ? 'true' : 'false'}">${cometsOn ? '✓ ' : '+ '}☄️ Comets</button></span>`;
    }
    let html = spStripRow(primary, name(primary), chip);
    if (on) html += spStripRow(other, name(other), '');
    if (cometsOn) html += spStripRow('pm', '☄️ Penn Manor Comets', '');
    // 2026-12-23: the open team's tile is the page's title now (the header card no longer repeats
    // the name), so its row is always on the page and the tile is scrolled into sight.
    const shownLv = [primary].concat(on ? [other] : [], cometsOn ? ['pm'] : []);
    if (spTeamModeActive() && shownLv.indexOf(spTeamLevel) === -1) html += spStripRow(spTeamLevel, name(spTeamLevel), '');
    strip.innerHTML = html;
    strip.style.display = html ? '' : 'none';
    const actTile = strip.querySelector('.sp-tile.active');
    if (actTile && actTile.parentNode) {
        const row = actTile.parentNode, a = actTile.getBoundingClientRect(), r = row.getBoundingClientRect();
        if (r.width > 0 && (a.left < r.left || a.right > r.right)) row.scrollLeft += a.left - r.left - (r.width - a.width) / 2;
    }
    spUpdateTeamBar();
}
// Slim team bar (2026-12-23; replaces the pinned icon strip of 11-13). In a team view, once the
// strip has scrolled out from under the site header, a one-line bar names the open team and
// offers "Show teams" (back to the top, where the strip is). position:fixed, so showing or
// hiding it never moves the page -- the old strip changed height mid-scroll and a jump link
// landed about 65 px low. CSS in index.html (#sp-team-bar).
let spBarOn = false, spBarRaf = 0;
function spSetTeamBar(html) {
    let bar = document.getElementById('sp-team-bar');
    if (!bar) {
        const view = document.getElementById('view-sports');
        if (!view || !html) return;
        bar = document.createElement('div');
        bar.id = 'sp-team-bar';
        view.appendChild(bar);
    }
    bar.innerHTML = html ? `<div class="sp-team-bar-in">${html}</div>` : '';
    spUpdateTeamBar();
}
function spUpdateTeamBar() {
    spBarRaf = 0;
    const bar = document.getElementById('sp-team-bar');
    if (!bar) return;
    const view = document.getElementById('view-sports'), strip = document.getElementById('sp-team-strip'), hdr = document.querySelector('header');
    let want = false;
    if (bar.firstChild && view && view.classList.contains('active') && spTeamModeActive() && strip && strip.offsetHeight > 0) {
        want = strip.getBoundingClientRect().bottom < (hdr ? hdr.getBoundingClientRect().bottom : 0) + 2;
    }
    if (want !== spBarOn) { spBarOn = want; bar.classList.toggle('show', want); }
}
window.addEventListener('scroll', () => { if (!spBarRaf) spBarRaf = requestAnimationFrame(spUpdateTeamBar); }, { passive: true });
window.spShowTeams = function() {
    let calm = false;
    try { calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (_) {}
    window.scrollTo({ top: 0, behavior: calm ? 'auto' : 'smooth' });
};
// "2026-27" for a season that crosses New Year, "2026" otherwise -- from the run of games around
// today (no gap over 60 days), so next year's early-posted schedule does not stretch it.
function spSeasonLabel(games) {
    const ms = (games || []).map(e => new Date(e.date).getTime()).filter(t => isFinite(t)).sort((a, b) => a - b);
    const now = Date.now(), GAP = 60 * 86400000;
    if (!ms.length) return String(new Date().getFullYear());
    let k = 0;
    ms.forEach((t, i) => { if (Math.abs(t - now) < Math.abs(ms[k] - now)) k = i; });
    let a = k, b = k;
    while (a > 0 && ms[a] - ms[a - 1] <= GAP) a--;
    while (b < ms.length - 1 && ms[b + 1] - ms[b] <= GAP) b++;
    const y1 = new Date(ms[a]).getFullYear(), y2 = new Date(ms[b]).getFullYear();
    return y1 === y2 ? String(y1) : y1 + '-' + String(y2).slice(2);
}
window.spStripToggle = function(level) {
    spStripOpen[level] = !spStripOpen[level];
    renderTeamStrip();
};

// ---- Team view -------------------------------------------------------------
// Record from SCORED games only (0-0 = unplayed/scrimmage artifact, excluded);
// Varsity only for PM. `unreported` = games that have ended with no score, so the
// header can say "4-1 · 3 unreported" instead of lying.
// A team's VARSITY games (no JV / Jr High rows) — the team view's pool filter,
// factored out for the event-modal team bar (2026-09-21).
function spTeamGamesFor(label, level) {
    const src = level === 'pm' ? 'PM' : 'MU';
    return (allEvents || []).filter(e => {
        const t = e.tags || [];
        return isSportEvent(e) && matchesSportSource(t, src) && eventMatchesSportLabel(t, label) && !spLevelWord(e);
    }).sort((a, b) => new Date(a.date) - new Date(b.date));
}
function spTeamRecord(games) {
    const rec = { w: 0, l: 0, t: 0, hw: 0, hl: 0, aw: 0, al: 0, nw: 0, nl: 0, neutralGames: 0, streak: '', unreported: 0, played: 0 };
    const scored = games.filter(spIsScored).sort((a, b) => new Date(a.date) - new Date(b.date));
    scored.forEach(e => {
        // Three-way split (2026-09-28): neutral-site games are their own column, matching
        // Sidearm's own Home/Away/Neutral record — they were counted as Away before.
        const r = e.gameResult, h = spIsHome(e), n = !h && e.neutralSite === true;
        if (n) rec.neutralGames++;
        if (r === 'W') { rec.w++; h ? rec.hw++ : n ? rec.nw++ : rec.aw++; }
        else if (r === 'L') { rec.l++; h ? rec.hl++ : n ? rec.nl++ : rec.al++; }
        else rec.t++;
    });
    rec.played = scored.length;
    if (scored.length) {
        const last = scored[scored.length - 1].gameResult;
        let n = 0;
        for (let i = scored.length - 1; i >= 0 && scored[i].gameResult === last; i--) n++;
        rec.streak = (last === 'W' || last === 'L') ? last + n : '';
    }
    // Unreported = ended with NO result at all; a 0-0 'T' (scrimmage artifact) was reported, just not counted.
    rec.unreported = games.filter(e => !e.gameResult && !e.placement && !e.placementEvent && !e.tournament && spGameEnded(e)).length;   // 2026-12-11: a tournament is not an unreported game
    return rec;
}
function spFmtRec(w, l, t) { return w + '-' + l + (t ? '-' + t : ''); }
// Season gap (2026-11-04): Penn Manor posts next fall's schedule a year out, so a
// finished team's NEXT GAME read "Aug 27, 2027" and the modal bar said
// "Next: Aug 27 @ Red Lion". A hole of more than 45 days after the last completed
// game, or between two upcoming games, is the season boundary: rows past it are
// next season — collapsed behind a toggle on the team page, dropped from the
// modal's Next: line. A team with NO completed games keeps its "Season opener"
// path untouched (nothing to measure a gap from). MU teams get the same rule.
const SP_SEASON_GAP_MS = 45 * 864e5;
function spSplitSeasonGap(past, upcoming) {
    let prev = past.length ? Math.max(...past.map(e => new Date(e.date).getTime())) : null;
    for (let i = 0; i < upcoming.length; i++) {
        const t = new Date(upcoming[i].date).getTime();
        if (prev !== null && t - prev > SP_SEASON_GAP_MS) return { current: upcoming.slice(0, i), next: upcoming.slice(i) };
        prev = t;
    }
    return { current: upcoming, next: [] };
}
window.spToggleTeamNext = function() { spTeamShowNext = !spTeamShowNext; renderSports(); };
function spNextGameLabel(d) {
    const today = todayMidnight();
    const target = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    const diff = Math.round((target - today) / 86400000);
    if (diff === 0) return d.getHours() >= 17 ? 'TONIGHT' : 'TODAY';
    if (diff === 1) return 'TOMORROW';
    if (diff > 1 && diff < 7) return d.toLocaleDateString('en-US', { weekday: 'long' }).toUpperCase();
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }).toUpperCase();
}
// 2026-12-23 (Adam: "lets do the switch"): Varsity | JV is a two-way switch, not a toggle that mixed JV rows into the varsity page.
window.spSetTeamJV = function(on) {
    on = !!on;
    if (spTeamShowJV === on) return;
    spTeamShowJV = on; spTeamAllResults = false; spTeamAllSched = false; spTeamShowNext = false;
    renderSports();
};
window.spToggleTeamResults = function() { spTeamAllResults = !spTeamAllResults; renderSports(); };
window.spTeamStar = function(prefId, btn) {
    toggleCardFavorite(prefId, btn);
    renderTeamStrip();
};
// ---- Team Instagram links (2026-12-15) -----------------------------------------
// team-links.json (hand-edited): { instagram: { pm: { "<team label>": ["handle", ...] }, mu: {...} } }.
// Loaded once, the first time a team page opens; the page re-renders when it arrives. Only a
// plain handle (letters, digits, dot, underscore) ever becomes a link. No file = no links.
let spTeamLinks = null, spTeamLinksAsked = false;
function spLoadTeamLinks() {
    if (spTeamLinksAsked) return;
    spTeamLinksAsked = true;
    fetch('team-links.json', { cache: 'no-store' })
        .then(r => (r.ok ? r.json() : null))
        .then(j => { spTeamLinks = (j && j.instagram) || {}; }, () => { spTeamLinks = {}; })
        .then(() => { if (spSportTag && document.querySelector('#sp-events-container .sp-team-head')) renderSports(); });
}
function spTeamInstagram(level, label) {
    const list = spTeamLinks && spTeamLinks[level] && spTeamLinks[level][label];
    return (Array.isArray(list) ? list : []).filter(h => typeof h === 'string' && /^[A-Za-z0-9._]{1,30}$/.test(h));
}
function renderTeamView() {
    const container = document.getElementById('sp-events-container');
    if (!container) return;
    spSetTeamChrome(true);
    container.className = 'sp-list';
    const level = spTeamLevel, label = spSportTag;
    const isClub = level === 'clubs';   // Patch G: org-keyed club team view
    const src = level === 'pm' ? 'PM' : isClub ? 'Clubs' : 'MU';
    const pool = (allEvents || []).filter(e => {
        const t = e.tags || [];
        if (!isSportEvent(e) || !matchesSportSource(t, src)) return false;
        return isClub ? spClubLabel(e) === label : eventMatchesSportLabel(t, label);
    });
    // No games yet (Schedule TBA) → the static roster still names the team's icon,
    // favorites id and sport tag (Patch G).
    const info = pool.map(spTeamInfo).find(Boolean) || (isClub ? null : spRosterTeams(level).find(t => t.label === label) || null);
    const clubSport = isClub ? sportsList.find(s => pool.some(e => (e.tags || []).indexOf(s) !== -1)) : null;
    const icon = info ? info.icon : (clubSport && SPORT_ICON[clubSport]) || (isClub ? '🎓' : '🏅');
    const prefId = info ? info.prefId : null;
    const sportTag = info ? info.sportTag : null;
    const isFav = !!(prefId && feedPrefs && feedPrefs.indexOf(prefId) !== -1);

    const isSub = e => !!spLevelWord(e);
    const varsity = pool.filter(e => !isSub(e));
    const subs = level === 'pm' ? pool.filter(isSub) : [];
    // 2026-12-23 (Adam): JV is its OWN view -- JV games only, no standings or rankings (those are
    // varsity's), no win-loss record (JV scores are mostly unreported). It used to add the JV rows
    // to a page whose record, standings and rankings were all varsity.
    const jv = spTeamShowJV && subs.length > 0;
    spTeamJVView = jv;
    let games = jv ? subs : varsity;
    games = games.slice().sort((a, b) => new Date(a.date) - new Date(b.date));

    const school = level === 'pm' ? 'Comets' : isClub ? '' : 'Marauders';
    const teamName = (school ? school + ' ' : '') + label;
    const hasRecord = sportTag && SP_NO_RECORD_SPORTS.indexOf(sportTag) === -1;
    const rec = spTeamRecord(varsity);
    const nowMs = Date.now();
    const nextUp = games.find(e => new Date(e.date).getTime() >= nowMs && !spIsScored(e));

    spLoadTeamLinks();
    spLoadStandings();
    spLoadRankings();
    const spTeamKeyNow = level + '|' + label;
    if (window.__spTeamSchedFor !== spTeamKeyNow) { window.__spTeamSchedFor = spTeamKeyNow; spTeamAllSched = false; spRankAll = false; spPsacAll = false; }
    const vTables = spTeamStandings(level, label), vRankG = spTeamRanking(level, label);
    const tables = jv ? [] : vTables;
    const rankG = jv ? null : vRankG, psacG = spTeamPsac(level, label, isClub);   // 2026-12-22

    // ---- title + record chips ----
    // 2026-12-17 (Adam: the record block took too much room, "weird on mobile"): one line of text, not a row of pills.
    const chip = (html, extra) => `<span style="white-space:nowrap;${extra || ''}">${extra ? html : html.replace(/<b>/g, '<b style="color:var(--text);">')}</span>`;
    const chips = [];
    if (hasRecord && rec.played > 0) chips.push(chip(`<b>${spFmtRec(rec.w, rec.l, rec.t)}</b> overall`));
    tables.forEach(g => {
        const me = g.rows.find(r => r.pm), ti = g.cols.findIndex(c => c === 'T' || c === 'Tie');
        if (me) chips.push(chip(`<b>${escHtml(spFmtRec(+me.vals[0] || 0, +me.vals[1] || 0, ti > 1 ? +me.vals[ti] || 0 : 0))}</b> ${escHtml((g.group ? g.group + ' ' : '') + (g.section || 'league'))}`));
    });
    if (hasRecord && rec.played > 0) {
        // 2026-12-17 (Adam: "drop home and away"): no Home / Away / Neutral splits on the record line -- overall, section, streak only.
        if (rec.streak) chips.push(chip(`<b>${escHtml(rec.streak)}</b>`, rec.streak.charAt(0) === 'W' ? 'color:#047857;' : 'color:#b91c1c;'));
    }
    if (jv) {   // the JV view counts what was played and what was reported -- never a record
        const jvPlayed = subs.filter(e => new Date(e.date).getTime() < nowMs && (spIsScored(e) || spGameEnded(e)));
        const jvKnown = jvPlayed.filter(e => !!spResText(e)).length;
        chips.length = 0;
        if (jvPlayed.length) {
            if (jvKnown) chips.push(chip(`<b>${jvKnown} of ${jvPlayed.length}</b> result${jvPlayed.length === 1 ? '' : 's'} reported`));
            else chips.push(chip(`<b>${jvPlayed.length} played</b>`), chip('no results reported yet'));
        }
    }
    // 2026-12-23 (Adam: "We already have the name listed twice"): the strip's active tile is the
    // title, so the card drops the icon and the team name and leads with level, season and record.
    const seasonTxt = escHtml(spSeasonLabel(games)) + ' season';
    const subLine = subs.length
        ? `<span class="sp-team-sub" style="display:flex;align-items:center;gap:8px;margin-bottom:4px;"><span class="sp-lvl-switch" role="group" aria-label="Team level">`
            + `<button type="button"${jv ? '' : ' class="on"'} aria-pressed="${jv ? 'false' : 'true'}" onclick="spSetTeamJV(false)">Varsity</button>`
            + `<button type="button"${jv ? ' class="on"' : ''} aria-pressed="${jv ? 'true' : 'false'}" onclick="spSetTeamJV(true)">JV</button></span><span>${seasonTxt}</span></span>`
        : `<span class="sp-team-sub">${level === 'pm' ? 'Varsity' : isClub ? 'MU club sport' : 'MU varsity'} · ${seasonTxt}</span>`;
    let head = `<div class="sp-team-head">`
        + `<div class="sp-team-title"><span class="sp-team-name">${subLine}`
        + (chips.length ? `<span class="sp-record-chips" style="font-size:0.98rem;font-weight:500;line-height:1.4;color:var(--text);">${chips.join(' <span aria-hidden="true">·</span> ')}</span>` : '')
        + `</span>`
        + (prefId ? `<button type="button" class="sp-team-star${isFav ? ' active' : ''}" onclick="spTeamStar('${prefId}', this)" title="${isFav ? 'Remove from favorites' : 'Add to favorites'}" aria-label="${isFav ? 'Remove from favorites' : 'Add to favorites'}">${isFav ? '★' : '☆'}</button>` : '')
        + `</div>`;
    spSetTeamBar(`<span class="sp-team-bar-icon" aria-hidden="true">${icon}</span><span class="sp-team-bar-name"><b>${escHtml(label)}${jv ? ' JV' : ''}</b>${isClub ? '' : ' · ' + (level === 'pm' ? 'Penn Manor' : 'Millersville')}</span>`
        + `<button type="button" class="sp-team-bar-up" onclick="spShowTeams()">Show teams ▴</button>`);
    // 2026-12-17 (Adam): the "N games unreported" line is gone -- the record block was too tall.
    if (!jv && hasRecord && rec.played === 0 && nextUp) head += `<div class="sp-team-note">Season opener ${escHtml(new Date(nextUp.date).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' }))}</div>`;
    // 2026-12-17 (Adam): JV toggle + Instagram sit in the header card, under the record line -- not at the page's foot.
    const foot = [];
    // 2026-12-22 (Adam): jump links down to the standings / rankings cards -- ONE row with JV and Instagram.
    // 2026-12-23 (Adam: "I thought they would be buttons and not small text links"): every item is a button.
    const jumps = [];
    const jump = (id, text) => `<a href="#${id}" class="sp-team-btn" style="flex-shrink:0;" onclick="event.preventDefault();spJumpTo('${id}')">${text} ↓</a>`;
    if (tables.length) jumps.push(jump('sp-card-league', 'League'));
    if (rankG) jumps.push(jump('sp-card-districts', 'Districts'));
    if (psacG) jumps.push(jump('sp-card-psac', 'PSAC standings'));
    jumps.forEach(j => foot.push(j));
    const igHandles = spTeamInstagram(level, label);
    igHandles.forEach(h => foot.push(`<a href="https://www.instagram.com/${h}/" target="_blank" rel="noopener" class="sp-team-btn" title="${escHtml(teamName)} on Instagram (@${escHtml(h)})">${jumps.length && igHandles.length === 1 ? 'Instagram' : '📷 @' + escHtml(h)} ↗</a>`));
    head += (foot.length ? `<div class="sp-team-foot" style="margin:0;padding:0;border:0;min-height:0;flex-wrap:nowrap;justify-content:flex-start;gap:6px;">${foot.join('')}</div>` : '')
        + (jv && (vTables.length || vRankG) ? `<div class="sp-team-note">${vTables.length && vRankG ? 'Standings and rankings are' : vTables.length ? 'Standings are' : 'Rankings are'} varsity only.</div>` : '')
        + `</div>`;
    const footHtml = '';   // the row moved into the header (above)
    const standingsHtml = (tables.length ? '<div id="sp-card-league" style="scroll-margin-top:calc(var(--header-h, 56px) + 52px);">' + tables.map(spStandingsCard).join('') + '</div>' : '')
        + (rankG ? spRankCard(rankG) : '') + (psacG ? spPsacCard(psacG) : '');   // 2026-12-22: District 3 / PSAC cards follow the section standings
    const cardLabel = t => `<div style="font-size:0.72rem;font-weight:800;letter-spacing:0.08em;color:var(--text-muted);margin:0 2px 8px;">${t}</div>`;

    let body = '';
    if (games.length === 0) {
        body = `<div class="empty-state"><p>No ${escHtml(label.toLowerCase())} games on the schedule yet.</p><p style="font-size:0.82rem;color:var(--text-muted);margin-top:4px;">Schedules arrive as ${level === 'pm' ? 'Penn Manor' : 'MU Athletics'} publishes them.</p></div>` + standingsHtml + footHtml;
    } else {
        const past = games.filter(e => new Date(e.date).getTime() < nowMs && (spIsScored(e) || spGameEnded(e)));
        const split = spSplitSeasonGap(past, games.filter(e => past.indexOf(e) === -1));   // 2026-11-04
        const upcoming = split.current, nextSeason = split.next;
        // 1. next game
        if (upcoming.length) body += spNextGameCard(upcoming);
        else body += `<div class="sp-next-divider"><span></span><span class="sp-next-label">SEASON COMPLETE</span><span></span></div>`;
        // 2. latest result, 3. the ones before it (newest first)
        if (past.length) {
            const latest = past[past.length - 1], older = past.slice(0, -1).reverse();
            body += spLatestResultCard(latest);
            if (older.length) {
                const shown = spTeamAllResults ? older : older.filter((e, i) => i < SP_TEAM_RECENT || e.postseason);
                const hiddenN = older.length - shown.length;
                body += `<div class="sp-recent" style="background:var(--surface);border:1px solid var(--border);border-radius:12px;padding:14px;margin-bottom:12px;">`
                    + cardLabel((spTeamAllResults ? 'ALL ' : 'RECENT ') + (jv ? 'JV ' : '') + 'RESULTS') + shown.map(spResultRow).join('')
                    + `<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-top:6px;">`
                    + ((hiddenN || spTeamAllResults) && older.length > SP_TEAM_RECENT ? `<button type="button" class="sp-jv-toggle" onclick="spToggleTeamResults()" aria-expanded="${spTeamAllResults ? 'true' : 'false'}">${spTeamAllResults ? '▾ Show fewer results' : '▸ Show all ' + (older.length + 1) + ' results'}</button>` : '<span></span>')
                    + (level === 'pm' && pool.some(e => spIsHudlUrl(e.highlightLink)) ? `<a href="${SP_HL_ALL}" target="_blank" rel="noopener" class="sp-team-link" style="margin-left:auto;">All highlights on Hudl ↗</a>` : '')
                    + `</div></div>`;
            }
        }
        // 4. standings
        body += standingsHtml;
        // 5. the rest of the schedule
        const rest = upcoming.slice(1);
        if (rest.length) {
            const shownRest = spTeamAllSched ? rest : rest.slice(0, SP_TEAM_SCHED);
            body += cardLabel(`${jv ? 'JV ' : ''}SCHEDULE · ${upcoming.length} GAME${upcoming.length === 1 ? '' : 'S'} LEFT`) + '<div class="sp-team-list" style="margin-bottom:8px;">' + shownRest.map(e => spGameRow(e, 'team')).join('') + '</div>';
            if (rest.length > SP_TEAM_SCHED) body += `<button type="button" class="sp-results-toggle" onclick="spToggleTeamSched()" aria-expanded="${spTeamAllSched ? 'true' : 'false'}">${spTeamAllSched ? '▾ Show fewer games' : '▸ Show full schedule (' + rest.length + ' games)'}</button>`;
        }
        if (nextSeason.length) {   // next season's posted schedule, collapsed (2026-11-04)
            const yr = new Date(nextSeason[0].date).getFullYear();
            body += `<button type="button" class="sp-results-toggle" onclick="spToggleTeamNext()" aria-expanded="${spTeamShowNext ? 'true' : 'false'}">${spTeamShowNext ? '▾ Hide' : '▸ Show'} ${yr} schedule (${nextSeason.length} game${nextSeason.length === 1 ? '' : 's'})</button>`;
            if (spTeamShowNext) body += '<div class="sp-team-list">' + nextSeason.map(e => spGameRow(e, 'team')).join('') + '</div>';
        }
        body += footHtml;
        if (level === 'pm' && hasRecord && !jv) body += `<div class="load-more-note">Scores from District 3, PA-Wrestling &amp; Hudl${pool.some(spIsScrimmageZero) ? ' · scrimmages not counted' : ''}</div>`;
    }
    container.innerHTML = head + body;   // 2026-12-16: clips sit on their games; the strip is gone
}

// Canonical team label from a URL/pill string: "boys soccer" → "Boys Soccer",
// "field hockey" → "Field Hockey", "Track" → "Track & Field". null = unknown.
function spCanonicalSportLabel(raw) {
    const s = String(raw || '').trim().toLowerCase().replace(/\s+/g, ' ');
    if (!s) return null;
    const genders = { "boys": 'Boys', "girls": 'Girls', "men's": "Men's", "mens": "Men's", "women's": "Women's", "womens": "Women's" };
    let gender = null, rest = s;
    const first = s.split(' ')[0];
    if (genders[first]) { gender = genders[first]; rest = s.slice(first.length).trim(); }
    const tag = sportsList.find(t => t.toLowerCase() === rest || sportDisplayName(t).toLowerCase() === rest);
    if (!tag) return null;
    return (gender ? gender + ' ' : '') + sportDisplayName(tag);
}

function renderSports(){
    renderTeamStrip();
    // Loading state: events.json hasn't returned yet. Show skeletons in the
    // sports container so the page doesn't flash empty.
    if (!allEvents || allEvents.length === 0) {
        document.getElementById('sp-events-container').innerHTML = renderSkeletonCards(4);
        updateSportsUI();
        return;
    }
    if(spActiveSources.size===0){
        document.getElementById('sp-events-container').innerHTML='';
        updateSportsUI();
        return;
    }

    updateSportsUI();

    // Team mode (2026-09-18): a chosen team renders its own view; nothing below applies.
    if (spSportTag && !spTeamLevel) spTeamLevel = spResolveTeamLevel(spSportTag);
    if (spTeamModeActive()) { renderTeamView(); renderTeamStrip(); return; }
    spSetTeamChrome(false);
    document.getElementById('sp-events-container').className = 'sp-list';   // rows, not the card grid (2026-09-18)

    const today = todayMidnight();
    const todayStr = toDateStr(today);
    const isPast = spTimeView === 'past';
    // Date window:
    //   upcoming: today through today+spDaysVisible
    //   past:     today-spPastDaysVisible through yesterday
    const daysN = isPast ? spPastDaysVisible : spDaysVisible;
    const rangeStart = isPast ? toDateStr(addDays(today, -daysN)) : todayStr;
    const rangeEnd   = isPast ? toDateStr(addDays(today, -1))     : toDateStr(addDays(today, daysN));

    // Base filter (source + hidden-affiliation + home-game toggle) — applied to BOTH counts & visible
    const filterSport = (e) => {
        if (!isSportEvent(e)) return false;
        if (isSportsEventFromHiddenSource(e)) return false;
        const tags = e.tags || [];
        // 2026-09-30: townie MU-varsity gate -- SPORTS LIST ONLY (not the shared
        // isSportsEventFromHiddenSource, which also feeds the home timeline, where
        // MU games stay for locals). matchesSportSource 'MU' = MU + Athletics, so
        // the line below never touches club rows; the Clubs line (second sitting)
        // is the Marauder/unset mirror -- varsity by default, "+ Clubs" chip or a
        // club ★ reveals. Both chips share one switch (mapp_sports_strip_other).
        if (matchesSportSource(tags, 'MU') && muSportsEventHidden(e)) return false;
        if (matchesSportSource(tags, 'Clubs') && clubSportsEventHidden(e)) return false;
        if (!Array.from(spActiveSources).some(src => matchesSportSource(tags, src))) return false;
        if (spHomeOnly && !tags.includes('Home Game Mode') && !tags.includes('H Games')) return false;
        return true;
    };
    const allMatching = allEvents.filter(filterSport);

    // Visible window (the mixed list); directionMatching = every game in this
    // direction (a chosen team's whole schedule, and the Load-more count).
    const windowMatching = allMatching.filter(e => {
        const d = localDateStr(e.date);
        return d >= rangeStart && d <= rangeEnd;
    });
    const directionMatching = allMatching.filter(e => {
        const d = localDateStr(e.date);
        return isPast ? d < todayStr : d >= todayStr;
    });

    // Apply sport-type filter after the tag bar is rendered. A selected team shows
    // ALL its games in this direction — a season is ~20–60 rows; the window exists to
    // cap the mixed all-teams list, not one team's schedule. Tapping a spring pill
    // in September therefore lists the spring schedule rather than "Nothing scheduled".
    let filtered = spSportTag ? directionMatching.filter(e => eventMatchesSportLabel(e.tags || [], spSportTag)) : windowMatching;

    // Sort: past view newest-first (so "most recent" is at top); upcoming oldest-first
    filtered.sort((a, b) => isPast ? (b._dateMs - a._dateMs) : (a._dateMs - b._dateMs));

    // Count of events beyond the current window (for "Load more" label)
    let beyondCount = 0;
    if (spSportTag) {
        // whole schedule already shown — nothing beyond, no Load more
    } else if (isPast) {
        beyondCount = allMatching.filter(e => localDateStr(e.date) < rangeStart).length;
    } else {
        beyondCount = allMatching.filter(e => localDateStr(e.date) > rangeEnd).length;
    }

    const container = document.getElementById('sp-events-container');
    if (filtered.length === 0) {
        const sourceList = Array.from(spActiveSources);
        const sourceLabel = sourceList.length <= 2 ? sourceList.join(', ') : sourceList.length + ' sources';
        const windowText = isPast ? 'past ' + daysN + ' days' : 'next ' + daysN + ' days';
        let msg, hint = '';
        if (spHomeOnly && spSportTag) {
            msg = '🏠 No home ' + spSportTag.toLowerCase() + ' games ' + (isPast ? 'recently' : 'coming up') + '.';
            hint = 'Try turning off the home-only filter or picking a different sport.';
        } else if (spHomeOnly) {
            msg = '🏠 No home games in the ' + windowText + '.';
            hint = 'Try turning off the home-only filter.';
        } else if (spSportTag) {
            msg = 'No ' + spSportTag.toLowerCase() + ' games ' + (isPast ? 'recently' : 'coming up') + '.';
            hint = 'Try selecting a different sport, or clear the sport filter.';
        } else if (!spAllMode) {
            msg = 'No games from ' + sourceLabel + (isPast ? ' recently' : ' coming up') + '.';
            hint = 'Try adding more sources.';
        } else {
            msg = isPast ? 'No past games in the ' + windowText + '.' : 'Nothing scheduled in the ' + windowText + '.';
            hint = beyondCount > 0 ? 'There are more games further out.' : (isPast ? 'Past games stream in after they finish.' : 'Check back later — new games come in hourly.');
        }
        let html = '<div class="empty-state"><p>' + msg + '</p><p style="font-size:0.82rem;color:var(--text-muted);margin-top:4px;">' + hint + '</p>';
        const anyFilterActive = spHomeOnly || spSportTag || !spAllMode || spTimeView === 'past';
        if (anyFilterActive) {
            html += '<button class="btn btn-sm btn-outline" onclick="clearSportsFilters()" style="margin-top:10px;">Clear all filters</button>';
        }
        html += '</div>';
        if (beyondCount > 0) html += '<button class="load-more-btn" onclick="spLoadMore()">Load more games (' + beyondCount + ' more available)</button>';
        container.innerHTML = html;
        return;
    }

    // Favorites: rows mark favorited teams inline (★ + gold edge, spGameRow). The
    // toolbar ⭐ Favs button + favorites-only mode were retired 2026-09-18 (Patch E).
    const hasAnyPrefs = feedPrefs && feedPrefs.length > 0;
    const hasSportPrefs = hasAnyPrefs && feedPrefs.some(p => sportFeedIds.has(p));

    let html = '';
    let dayItems = filtered;

    // Setup hints — shown in upcoming view only, since past view is more of a "check results"
    // mode where a fresh user wouldn't be configuring favorites.
    if (!isPast) {
        if (!hasAnyPrefs) {
            html += '<div class="feed-setup-hint">⚙️ <a href="#" onclick="event.preventDefault();openFeedSettings();">Set up your favorites</a> to star your preferred games</div>';
        } else if (hasAnyPrefs && !hasSportPrefs) {
            html += '<div class="feed-setup-hint">No sport favorites set — <a href="#" onclick="event.preventDefault();openFeedSettings();">add some</a> to star them here</div>';
        }
    }

    // Day-grouped render. groupEventsByDay() sorts days ascending regardless of the
    // event sort above, so Results (past view) is reversed here to put the most
    // recent day on top — a results list reads newest-first.
    const groups = groupEventsByDay(dayItems);
    if (isPast) groups.reverse();
    // Rows, not cards (2026-09-18): one line per game; day header counts by school.
    html += groups.map((g, i) => buildDayGroupHTML(g, e => spGameRow(e, 'mixed'), i === 0, spDayCountText(g.events))).join('');
    const scopeNote = document.getElementById('sp-scope-note');
    if (scopeNote) {
        const s = new Set(dayItems.map(spSchoolOf)), parts = [];
        if (s.has('PM')) parts.push('Penn Manor'); if (s.has('MU')) parts.push('MU'); if (s.has('Clubs')) parts.push('MU Clubs');
        scopeNote.textContent = parts.length ? parts.join(' & ') + ' games' : '';
    }

    if (beyondCount > 0) {
        html += '<button class="load-more-btn" onclick="spLoadMore()">Load more games (' + beyondCount + ' more available)</button>';
    } else {
        html += '<div class="load-more-note">That\'s all ' + (isPast ? 'past' : 'scheduled') + ' games 👋</div>';
    }
    container.innerHTML = html;
    if (typeof refreshDayLabels === 'function') refreshDayLabels();
}

// Load the next batch in the active view (upcoming extends forward, past extends backward)
window.spLoadMore = function() {
    if (spTimeView === 'past') spPastDaysVisible += LOAD_MORE_INCREMENT_PAST;
    else spDaysVisible += LOAD_MORE_INCREMENT;
    renderSports();
};

// Toggle Past mode on the Sports page. Replaces the old two-tab Upcoming/Past switcher.
// When Past is on, the list shows completed games newest-first. When off, it shows
// scheduled games chronologically. The Clear ✕ button lights up when Past is on so
// users have an obvious way out (alongside tapping the Past button itself again).
// Favorites-only filter stays available in both modes so users can jump to past games
// of their favorite teams.
window.toggleSportsPast = function() {
    const newView = spTimeView === 'past' ? 'upcoming' : 'past';
    spTimeView = newView;
    spMode = newView; // keep legacy variable in sync
    // Reset the other view's day window so switching feels fresh
    if (newView === 'upcoming') spPastDaysVisible = INITIAL_DAYS_PAST;
    else spDaysVisible = INITIAL_DAYS;
    renderSports();
    writeURLStateForView('sports');
    window.scrollTo({ top: 0, behavior: 'smooth' });
};

// Back-compat: callers that still expect setSportsTimeView (e.g. memoryEdits or tests)
window.setSportsTimeView = function(view) {
    if (view !== 'upcoming' && view !== 'past') return;
    if (spTimeView !== view) toggleSportsPast();
};

// Pills split into IN-SEASON and OFF-SEASON. A team is in season if it has a
// game within ±SP_NEAR_DAYS of today OR at least SP_SEASON_MIN games within
// ±SP_IN_SEASON_DAYS. Two-sided on purpose: counting only forward demoted MU
// swimming and tennis to "off season" over winter break. The 7-day clause keeps a
// team whose season is ending (PM golf's last match) in season; the 2-in-21
// clause filters one-off exhibitions (MU swimming's September Black & Gold
// intrasquad meet). Off-season pills hide behind an "Off season (N) ▸" toggle so
// the team strip's "Off season (N)" line holds the rest (spStripTeamsFor).
// If NOTHING is in season (dead period) every team sits on the main line.
const SP_IN_SEASON_DAYS = 21;
const SP_NEAR_DAYS = 7;
const SP_SEASON_MIN = 2;
// (sport, level) — strip tiles pass the school; pills pass none and renderSports
// resolves it. Tapping the active team again clears it. A chosen team opens the
// TEAM VIEW (2026-09-18) — the old "pill = whole schedule as cards" is retired.
// Force-enter a team view from another page (event modal button, 2026-09-20).
// Unlike setSportType this never toggles OFF when the team is already active.
window.spGoTeam=function(sport, level){
    spSportTag = sport;
    spTeamLevel = level || null;
    spTeamShowJV = false;
    spTeamAllResults = false;
    spTeamShowNext = false;
    switchView('sports');
    renderSports();
    writeURLStateForView('sports');
    window.scrollTo({ top: 0, behavior: 'smooth' });
};
window.setSportType=function(sport, level){
    const same = spSportTag===sport && (!level || spTeamLevel===level);
    spSportTag = same ? null : sport;
    spTeamLevel = spSportTag ? (level || null) : null;
    spTeamShowJV = false;
    spTeamAllResults = false;
    spTeamShowNext = false;
    renderSports();
    writeURLStateForView('sports');
    window.scrollTo({ top: 0, behavior: 'smooth' });
};

/* ==================== CARD BUILDER ==================== */
// Generate a minimal .ics (iCalendar) file and trigger a browser download.
// The file is the universal "add to calendar" format accepted by Apple Calendar,
// Google Calendar (as import), Outlook, Thunderbird, and mobile OS calendars.
// We keep the ICS body minimal — Anthropic spec compliance:
//   - DTSTART/DTEND use floating time (no TZID) since event.date strings vary in
//     how they encode timezone; most are America/New_York local time from scrapers.
//     Floating time means "the calendar treats this as local time wherever imported"
//     which is the sensible default for a local-community aggregator.
//   - DTEND defaults to DTSTART + 1 hour since most event sources don't include
//     end times. Users can adjust after import.
//   - UID uses the sourceLink (or title+date as fallback) so re-importing the same
//     event updates rather than duplicates in calendars that respect UID.
function buildICS(e) {
    const start = new Date(e.date);
    if (isNaN(start)) return null;
    const end = new Date(start.getTime() + 60 * 60 * 1000); // +1 hour default
    // ICS wants YYYYMMDDTHHMMSS (no punctuation) in floating local time
    const pad = n => String(n).padStart(2, '0');
    const fmt = (d) => d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate())
        + 'T' + pad(d.getHours()) + pad(d.getMinutes()) + '00';
    const now = new Date();
    const dtStamp = now.getUTCFullYear() + pad(now.getUTCMonth() + 1) + pad(now.getUTCDate())
        + 'T' + pad(now.getUTCHours()) + pad(now.getUTCMinutes()) + pad(now.getUTCSeconds()) + 'Z';
    // ICS requires \-escape of commas, semicolons, backslashes; newlines become \n literal
    const esc = (s) => (s || '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
    // Long lines should be folded at 75 octets per RFC 5545, but most clients accept
    // unfolded lines. Skipping fold logic for minimalism.
    // UID format: <title>-<date>@millersville.app, sanitized to allowed chars.
    // Previously was sourceLink-based, which collided for Borough events
    // (all sharing the same calendar-page URL) — calendar clients dedupe by
    // UID, so multiple Borough events would overwrite each other in
    // subscriber calendars. title+date is unique per event.
    const uid = (e.title + '-' + e.date).replace(/[^\w@.-]/g, '').substring(0, 200) + '@millersville.app';
    const summary = esc((e.title || 'Event').substring(0, 250));
    const location = esc((e.location || '').substring(0, 250));
    const description = esc(((e.description || '') + (e.sourceLink ? '\n\n' + e.sourceLink : '')).substring(0, 1500));
    const lines = [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'PRODID:-//Millersville.APP//Event//EN',
        'CALSCALE:GREGORIAN',
        'METHOD:PUBLISH',
        'BEGIN:VEVENT',
        'UID:' + uid,
        'DTSTAMP:' + dtStamp,
        'DTSTART:' + fmt(start),
        'DTEND:' + fmt(end),
        'SUMMARY:' + summary
    ];
    if (location) lines.push('LOCATION:' + location);
    if (description) lines.push('DESCRIPTION:' + description);
    if (e.sourceLink) lines.push('URL:' + e.sourceLink);
    lines.push('END:VEVENT', 'END:VCALENDAR');
    return lines.join('\r\n');
}

// Click handler for card 📅 buttons. Builds the ICS, triggers a download.
// Filename uses a slugged version of the event title for easy recognition in
// the user's Downloads folder.
// Build a Google Calendar web URL for a given event. Opens the GCal "create event"
// form pre-filled with details. Universal fallback for platforms where .ics downloads
// don't trigger an "Add to Calendar" prompt — notably iOS Safari, which drops the file
// into the Files app instead of offering the calendar sheet.
function buildGoogleCalendarURL(e) {
    const start = new Date(e.date);
    if (isNaN(start)) return null;
    const end = new Date(start.getTime() + 60 * 60 * 1000);
    const pad = n => String(n).padStart(2, '0');
    const fmt = d => d.getUTCFullYear() + pad(d.getUTCMonth() + 1) + pad(d.getUTCDate())
        + 'T' + pad(d.getUTCHours()) + pad(d.getUTCMinutes()) + '00Z';
    const params = new URLSearchParams({
        action: 'TEMPLATE',
        text: (e.title || 'Event').substring(0, 200),
        dates: fmt(start) + '/' + fmt(end),
        details: ((e.description || '') + (e.sourceLink ? '\n\n' + e.sourceLink : '')).substring(0, 1500),
        location: (e.location || '').substring(0, 250)
    });
    return 'https://calendar.google.com/calendar/render?' + params.toString();
}

// Mobile detection: .ics file downloads are a poor UX on both iOS (Safari drops
// the file in the Files app) and Android (Chrome drops it in Downloads and the
// user has to tap through the notification to reach Calendar). On mobile we
// offer a chooser modal with Google Calendar as primary (works one-tap on
// every platform via a pre-filled web URL) and .ics as secondary fallback.
// Desktop keeps the simple .ics download — OS-level .ics handlers (macOS
// Calendar, Outlook, Thunderbird) are reliable there.
function isIOS() {
    const ua = navigator.userAgent || '';
    // iPad on iOS 13+ reports as "MacIntel" so also check for touch
    return /iPad|iPhone|iPod/.test(ua) || (ua.includes('Mac') && 'ontouchend' in document);
}
function isAndroid() {
    return /Android/i.test(navigator.userAgent || '');
}
function isMobile() {
    return isIOS() || isAndroid();
}

window.addToCalendar = function(btn) {
    const key = btn.dataset.cardkey;
    if (!key) return;
    const e = (allEvents || []).find(ev => getEventKey(ev) === key);
    if (!e) return;
    if (isMobile()) {
        showCalendarChooser(e);
    } else {
        downloadICS(e);
    }
};

// Share action — Web Share API on mobile (native share sheet: iMessage,
// AirDrop, WhatsApp, etc.), clipboard copy fallback on desktop. Share text
// includes title, formatted date/time, location, and a link back to the
// event's source or millersville.app if no source URL exists.
window.shareEvent = function(btn) {
    const key = btn.dataset.cardkey;
    if (!key) return;
    const e = (allEvents || []).find(ev => getEventKey(ev) === key);
    if (!e) return;

    const d = new Date(e.date);
    const dateStr = d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
    const isAllDay = e.allDay === true;
    const timeStr = isAllDay ? '' : ` @ ${formatTime(d)}`;
    // Prefer the event's own source URL (recap page, MU Calendar entry, etc.)
    // as the share link since it's the most specific landing page. Fall back
    // to the site root for events without a source — the user landing there
    // can at least find the same item via Today's list.
    const link = e.sourceLink || 'https://millersville.app';
    const location = (e.location || '').trim();

    const title = e.title || 'Millersville event';
    // Body includes all essentials so a shared SMS/iMessage is self-contained
    // without relying on link previews (which don't always render).
    const body = `${title}\n📅 ${dateStr}${timeStr}${location ? '\n📍 ' + location : ''}\n\n${link}`;

    // Visual success feedback — flips the icon to a green check for 1.5s
    // so the user knows the action fired. Used on both the native-share
    // success path AND the clipboard fallback.
    const flashSuccess = () => {
        const originalText = btn.innerHTML;
        const originalColor = btn.style.color;
        btn.innerHTML = '✓';
        btn.style.color = '#16a34a';
        btn.style.borderColor = '#16a34a';
        setTimeout(() => {
            btn.innerHTML = originalText;
            btn.style.color = originalColor;
            btn.style.borderColor = '';
        }, 1500);
    };

    if (navigator.share) {
        navigator.share({ title, text: body, url: link })
            .then(flashSuccess)
            .catch(err => {
                // AbortError = user dismissed the share sheet; don't treat as failure.
                if (err && err.name === 'AbortError') return;
                // Other errors (permission denied, etc.) — fall back to clipboard.
                copyToClipboardFallback();
            });
    } else {
        copyToClipboardFallback();
    }

    function copyToClipboardFallback() {
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(body)
                .then(flashSuccess)
                .catch(() => {
                    // Clipboard API unavailable or blocked. Last resort:
                    // prompt() the text so user can manually copy. Rare path
                    // on modern browsers with HTTPS.
                    window.prompt('Copy this text to share:', body);
                });
        } else {
            window.prompt('Copy this text to share:', body);
        }
    }
};

// Trigger .ics download (desktop / Android primary path)
function downloadICS(e) {
    const ics = buildICS(e);
    if (!ics) return;
    const blob = new Blob([ics], { type: 'text/calendar;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const slug = (e.title || 'event').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').substring(0, 60) || 'event';
    const a = document.createElement('a');
    a.href = url;
    a.download = slug + '.ics';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 100);
}

// Mobile chooser modal. Google Calendar is the primary action — a pre-filled web
// URL works one-tap on both iOS (opens in browser / Google Calendar app) and
// Android (hands off to the GCal app if installed, otherwise web). The .ics
// download remains as a secondary option for users on Apple Calendar, Outlook,
// Samsung Calendar, etc. — the label is device-neutral since .ics isn't
// Apple-specific.
function showCalendarChooser(e) {
    const overlay = document.createElement('div');
    overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.5);z-index:10000;display:flex;align-items:center;justify-content:center;padding:16px;';
    overlay.onclick = ev => { if (ev.target === overlay) overlay.remove(); };
    const gcalUrl = buildGoogleCalendarURL(e);
    const modal = document.createElement('div');
    modal.style.cssText = 'background:var(--surface);border-radius:var(--radius);max-width:360px;width:100%;padding:20px;text-align:center;';
    modal.innerHTML = `
        <h3 style="margin:0 0 8px;font-size:1rem;">Add to Calendar</h3>
        <p style="font-size:0.82rem;color:var(--text-muted);margin:0 0 16px;">Which calendar do you use?</p>
        <div style="display:flex;flex-direction:column;gap:8px;">
            ${gcalUrl ? `<a href="${gcalUrl}" target="_blank" onclick="this.closest('div[style*=fixed]').remove();" class="btn btn-sm btn-ticket" style="padding:10px;text-decoration:none;">📆 Google Calendar</a>` : ''}
            <button onclick="this.closest('div[style*=fixed]').remove();downloadICS(window.__calEvent);" class="btn btn-sm btn-outline" style="padding:10px;">📥 Apple Calendar / Other (.ics)</button>
            <button onclick="this.closest('div[style*=fixed]').remove();" style="background:none;border:none;color:var(--text-muted);font-size:0.82rem;cursor:pointer;padding:6px;margin-top:4px;">Cancel</button>
        </div>
    `;
    overlay.appendChild(modal);
    document.body.appendChild(overlay);
    // Stash the event on window so the inline handler can reach it after the closure
    window.__calEvent = e;
}
window.downloadICS = downloadICS;

function cleanLocation(loc) {
    if (!loc) return '';
    let cleaned = loc;
    // "ACampus Campuswide ALL" (and close variants) is a scraper artifact where
    // MU's audience/location codes get concatenated for events with no real
    // venue — campus-wide markers like holidays, evaluation periods, and
    // fiscal-year dates. Normalize the whole thing to a clean "Campus Wide".
    if (/campus\s*wide/i.test(cleaned)) {
        return 'Campus Wide';
    }
    // Strip the AcCALEN building code — MU uses it as a placeholder for
    // campus-wide calendar markers without a real venue. Match anywhere in
    // the string since the API returns variations: "AcCALEN", "AcCalen Spring".
    if (/\bAccalen\b/i.test(cleaned)) {
        cleaned = cleaned.replace(/\bAccalen\b\s*/gi, '').trim();
        if (!cleaned) cleaned = 'Millersville University';
    }

    // Building-name abbreviations. Apply BEFORE the duplicate-prefix dedup so
    // "Student Memorial Center" reduces to "SMC" first, then dedup catches
    // any "SMC SMC Commons" that survives. Same for the Reighard room name —
    // the long "Reighard Multi Purpose Room" wastes screen space on a phone
    // when "Reighard MPR" is universally understood on campus.
    cleaned = cleaned.replace(/\bStudent Memorial Center\b/gi, 'SMC')
                     .replace(/\bReighard Multi Purpose Room\b/gi, 'Reighard MPR');

    // Strip duplicated building-code prefixes from MU calendar data. The
    // raw API returns strings like "SMC SMC Commons" or "WARE Ware Center"
    // where the building code is prepended even though the venue name
    // already contains it.
    const dupRepeat = /^([A-Z]{2,6})\s+\1\b/;
    if (dupRepeat.test(cleaned)) {
        cleaned = cleaned.replace(dupRepeat, '$1');
    } else {
        const codePrefix = /^([A-Z]{2,6})\s+([A-Z][a-z]+)/;
        const m = cleaned.match(codePrefix);
        if (m && m[2].toLowerCase().startsWith(m[1].toLowerCase())) {
            cleaned = cleaned.slice(m[1].length + 1);
        }
    }

    // Fix upstream typo. MU Athletics' Sidearm calendar consistently misspells
    // Shippensburg as "Shippingsburg" (with extra 'i'). The town and the
    // university are both Shippensburg. Normalize on output since we can't
    // fix MU's data at the source.
    cleaned = cleaned.replace(/\bShippingsburg\b/g, 'Shippensburg');

    // Specific cleanups kept as a safety net.
    cleaned = cleaned.replace(/^Ware Center\s+(?!,)/, 'Ware Center, ');
    return cleaned;
}
// Whether an event is free admission. Lets us tell a real purchase link
// ("Buy Tickets") apart from an info/RSVP page that a free event happens to
// carry in ticketLink. Free community events (price "Free") were wrongly showing
// a ticket icon + "Buy Tickets" just because they had an info link.
function eventIsFree(e){
    const p = String((e && e.price) || '').trim().toLowerCase();
    return p === 'free' || p === 'free entry' || p === 'free admission' || p === 'free!' || /^\$?0(\.0+)?$/.test(p);
}
// MU students enter home varsity games free with their ID at the gate — a
// "Buy Tickets" CTA is misleading for a confirmed Marauder (2026-09-09,
// football case). Sidearm home games only (Athletics + Home Game Mode, never
// Club Sports); unset viewers and townies still get the ticket button. ONE
// predicate, both call sites (card + modal) — placeTodayContent no-drift.
function isStudentFreeGateGame(e){
    if (muAffiliation !== 'student') return false;
    const t = (e && e.tags) || [];
    return t.includes('Athletics') && t.includes('Home Game Mode') && !t.includes('Club Sports')
        && /millersvilleathletics\.com/i.test((e && e.sourceLink) || '');
}

function buildEventCard(e,isSportsPage){
    const d=new Date(e.date), tags=e.tags||[];
    const priceText=e.price?e.price.toString():"Free";
    const isFree=!e.price||eventIsFree(e);
    const hasLink=e.ticketLink&&e.ticketLink.trim()!=="";
    const isHome=tags.includes('Home Game Mode')||tags.includes('H Games');

    // Determine main source label
    let sourceLabel='';
    if(tags.includes('VFW')) sourceLabel='VFW';
    else if(tags.includes('Other')&&tags.includes('Live Music')) sourceLabel='Phantom Power';
    else if(tags.includes('Borough')) sourceLabel='Borough';
    else if(tags.includes('Manor')) sourceLabel='Manor Twp.';
    else if(tags.includes('PM')) sourceLabel='PM';
    else if(tags.includes('MU')) sourceLabel='MU';

    const hiddenTags=[...topSources,...sportMetaTags,'MU Calendar','Penn Manor','Clubs/Orgs','Phantom Power','VFW','Live Music','Other','Human Resources','Office of the Provost','Office of VP for Finance and Administration','Advancement Department'];
    // Townie-friendly label swap: "GetInvolved" is MU-internal jargon. Only actual townies
    // see it as "Community" — unset/Marauder users see the original label since the default
    // is now Marauder mode.
    const relabelForTownie = (tag) => (muAffiliation === 'townie' && tag === 'GetInvolved') ? 'Community' : tag;
    // Collapse specific residence halls to the generic category (see source-pill
    // note): if "Residence Halls" is present, drop any specific-hall tag.
    const hideResHall = (t) => tags.includes('Residence Halls') && t !== 'Residence Halls' && /residence hall/i.test(t);
    const displayTags=tags.filter(t=>!hiddenTags.includes(t) && !hideResHall(t) && GENDER_TAGS.indexOf(t)===-1).map(relabelForTownie);
    let tagHtml=sourceLabel?`<span class="card-tag">${sourceLabel}</span>`:'';
    // Multi-day pill — annotated by groupEventsByDay when an event appears on
    // a day other than its start (or on Day 1 of a multi-day span). Helps
    // users distinguish "this event continues" from "this is a fresh event".
    // Only the day in question varies — the card otherwise renders identically
    // across all days the event covers.
    if (e._dayNumber && e._totalDays > 1) {
        tagHtml += `<span class="card-tag card-tag-multiday">Day ${e._dayNumber} of ${e._totalDays}</span>`;
    }
    tagHtml+=displayTags.map(t=>`<span class="card-tag">${t}</span>`).join('');

    // Score badge for completed games — large, top-right corner
    let scoreBadge='';
    let cardResultClass='';
    if(isSportsPage && e.gameResult && e.gameScore){
        const isWin = e.gameResult==='W';
        const isLoss = e.gameResult==='L';
        cardResultClass = isWin ? 'card-win' : isLoss ? 'card-loss' : 'card-tie';
        scoreBadge=`<div class="score-corner ${isWin?'score-win':isLoss?'score-loss':'score-tie'}"><span class="score-result">${e.gameResult}</span><span class="score-value">${e.gameScore}</span></div>`;
    }

    // Dynamic live check (doesn't rely on scraper's hourly isLive flag).
    // Multi-day events (festivals, multi-day track meets) are never "live" —
    // displaying a 72-hour LIVE badge is misleading. v1: per-day windows
    // would require day-by-day scrapes; for now, multi-day = never live.
    const now = new Date();
    const eventEnd = getEventEndTime(e) || new Date(d.getTime() + 3*60*60*1000);
    const isCurrentlyLive = isSportsPage && e.streamLink && d <= now && now <= eventEnd && !e.gameResult && !isMultiDay(e);
    const isPast = isSportsPage && d < now && !isCurrentlyLive;

    // Live badge
    let liveBadge='';
    if(isCurrentlyLive){
        liveBadge=`<a href="${e.streamLink}" target="_blank" class="badge badge-live">🔴 LIVE</a>`;
    }

    // Action buttons
    let actionHtml='';
    const isFuture = isSportsPage && d > now;
    if(isCurrentlyLive && e.streamLink){
        actionHtml=`<a href="${e.streamLink}" target="_blank" class="btn btn-sm btn-live">📺 Watch</a>`;
    } else if(isFuture && e.streamLink){
        actionHtml=`<a href="${e.streamLink}" target="_blank" class="btn btn-sm btn-outline" style="border-color:var(--gold);color:var(--gold-text);">📺 Live Stream</a>`;
    } else if(isPast && e.streamLink){
        actionHtml=`<a href="${e.streamLink}" target="_blank" class="btn btn-sm btn-outline">📺 Replay</a>`;
    } else if(!isSportsPage && e.streamLink){
        actionHtml=`<a href="${e.streamLink}" target="_blank" class="btn btn-sm btn-outline">📺 Stream</a>`;
    } else if(isRegistrationEvent(e) && getRegisterUrl(e)){
        // Registration event → "Register Now" (signup page), not a ticket link.
        // Reuses .btn-ticket styling (green CTA); stopPropagation so the click
        // opens the signup page instead of the card's detail modal.
        // TICKET PACKAGES (isTicketPackage, 2026-08-06): a purchase, not a
        // signup — same green CTA, label "🎟 Buy Tickets"; the link is
        // unchanged (getRegisterUrl falls back to sourceLink, the packages page).
        const regCtaLabel = isTicketPackage(e) ? '🎟 Buy Tickets' : '📝 Register Now';
        actionHtml=`<a href="${escHtml(getRegisterUrl(e))}" target="_blank" rel="noopener" class="btn btn-sm btn-ticket" onclick="event.stopPropagation();">${regCtaLabel}</a>`;
    } else if(hasLink && eventHasConcluded(e)){
        // Concluded (2026-11-25): no ticket chip, gate badge or price badge after the event.
        actionHtml='';
    } else if(hasLink && !isFree && isStudentFreeGateGame(e)){
        // Confirmed Marauder + home varsity game → no purchase CTA; twin of the modal branch.
        actionHtml=`<span class="badge badge-door">🎓 Free w/ MU ID</span>`;
    } else if(hasLink && !isFree){
        // Chip shows the real price when it's a clean single amount ('$45');
        // ranges and placeholders keep the generic label (width + honesty —
        // '$0 - $20' on a chip misreads as a slider). Full string is on the
        // modal's 💵 line either way. (Etix enrichment arc, 2026-08-23.)
        const chipPrice = /^\$\d+(?:\.\d{2})?$/.test((e.price || '').trim()) ? (e.price || '').trim() : '';
        actionHtml = e.ticketStatus
            ? `<a href="${e.ticketLink}" target="_blank" rel="noopener" class="btn btn-sm btn-outline" onclick="event.stopPropagation();">🎟 ${escHtml(e.ticketStatus)}</a>`   // sold out (2026-09-21)
            : `<a href="${e.ticketLink}" target="_blank" class="btn btn-sm btn-ticket">${chipPrice ? `🎟 ${chipPrice}` : '🎟 Tickets'}</a>`;
    } else if(!isFree){
        actionHtml=`<span class="badge badge-door">${priceText}</span>`;
    } else if(!isSportsPage && eventIsFree(e) && hasLink){
        // Free non-sports events that ALSO have a ticket/info link — events that
        // otherwise look ticketed (Summer Fun Series et al.). Keying on price alone
        // floods it (~600/677 default to "Free"), so the link is the signal that
        // this is a real event worth flagging as no-cost rather than a routine
        // meeting/lecture. Sports skip it (default free admission).
        // freeTicket (2026-09-16): free admission but a ticket must still be
        // claimed (Ware film series on etix) — link the chip so the card CTA
        // mirrors the modal's "Free Tickets" button instead of a dead badge.
        actionHtml = e.freeTicket
            ? `<a href="${e.ticketLink}" target="_blank" rel="noopener" class="btn btn-sm btn-ticket" onclick="event.stopPropagation();">🎟 Free Tickets</a>`
            : `<span class="badge badge-free" style="background:var(--green);color:#fff;">Free</span>`;
    }

    // Game location badge (lower-left corner for sports) / Family badge for events
    let locBadge = '';
    if (isSportsPage) {
        if (isHome) locBadge = '<span class="game-loc-badge game-loc-home">🏠 Home</span>';
        else locBadge = '<span class="game-loc-badge game-loc-away">📍 Away</span>';
    } else if (e.kidFriendly) {
        locBadge = '<span class="game-loc-badge tag-family">👨‍👩‍👧 Family</span>';
    }

    // Hide time if event is explicitly all-day. Trusts the scraper's allDay
    // flag rather than guessing from "exactly 12:00". The old noon heuristic
    // misidentified real noon meetings (e.g. lunchtime club meetings) as
    // all-day.
    const isAllDay = e.allDay === true;
    const timeStr = isAllDay ? '' : ` @ ${formatTime(d)}`;

    // Student perks
    const benefits = e.benefits || [];
    let perkBadges = '';
    if (benefits.includes('Free Food')) perkBadges += '<span class="perk-badge perk-food">' + (e.perkFoodIcon || '🍕') + ' Free Food</span>';   // perkFoodIcon: per-event glyph override (Jesus Dogs 🌭)
    if (benefits.includes('Free Stuff')) perkBadges += '<span class="perk-badge perk-stuff">🎁 Free Stuff</span>';
    if (benefits.includes('Credit')) perkBadges += '<span class="perk-badge perk-credit">📚 Credit</span>';
    // MU-students-free-with-ID flag (etix enrichment, 2026-08-23). Un-gated to
    // all audiences (gold-borders precedent) — factual, useful to townies too.
    // Reuses .perk-credit so style.css stays untouched (mixed-EOL hazard).
    if (e.muFreeTicket) perkBadges += '<span class="perk-badge perk-credit">🎓 Free w/ MU ID</span>';
    // Registration-required warning. Distinct from perks — this tells the user
    // "you can't just show up; check the linked source first." Shown on events
    // where Cowork flagged registrationRequired but no firm deadline was known.
    // (When a deadline IS known, scrape.js auto-hides the event past it.)
    // Ticket packages skip the registration pill — "Buy Tickets" says it
    // all, and "Registration required" misreads a purchase (2026-08-06).
    if (e.registrationRequired === true && !isTicketPackage(e)) perkBadges += '<span class="perk-badge perk-registration">📝 Registration required</span>';

    // Clean title
    const displayTitle = cleanSportTitle((e.title || '').replace(/^Millersville University\s+/i, '').replace(/ - (Girls|Boys)\s+(vs |@ )/i, ' $2'), e.tags || []);

    // Favorited cards: the inline ★ button is the mark (2026-11-12 — the gold
    // .card-fav border/tint was retired). Uses isEventFavorited (not eventMatchesFeed)
    // because the latter returns true for all events when user has no prefs set.
    const isFav = (typeof isEventFavorited === 'function') && isEventFavorited(e);
    const favClass = '';
    // One-tap favorite button — inline with title. Toggles the best-matching pref ID for
    // this event so the user doesn't have to open the settings modal for a simple pick.
    // For club events the ID is `club:<orgName>`; for MU sports it's the sport-specific ID;
    // everything else falls back to the broad source ID (e.g. `borough-all`). See
    // suggestFeedIdForEvent() for the mapping logic.
    const favId = (typeof suggestFeedIdForEvent === 'function') ? suggestFeedIdForEvent(e, isSportsPage) : null;

    // Description block — shown on event cards (not sports cards, where descriptions are
    // usually empty or boilerplate). Short descriptions render plain; longer ones get a
    // "more" link that toggles a `.expanded` class on the parent <div> via inline handler.
    // Kept inline rather than routed to the modal so users can scan multiple descriptions
    // at once without opening modals. Descriptions over 400 chars are truncated in the
    // scraper already (600 cap), so our 180-char preview is always smaller than the full.
    let descBlock = '';
    const desc = (e.description || '').trim();
    const PREVIEW_LEN = 180;
    if (desc && !isSportsPage) {
        // Escape via the central escHtml helper. Same protection as before
        // (the 5 HTML-significant chars), just one source of truth now.
        const escaped = escHtml(desc);
        if (desc.length <= PREVIEW_LEN) {
            descBlock = `<div class="card-desc"><p class="card-desc-text">${escaped}</p></div>`;
        } else {
            // Cut at a word boundary near PREVIEW_LEN so we don't truncate mid-word.
            let cut = desc.lastIndexOf(' ', PREVIEW_LEN);
            if (cut < PREVIEW_LEN - 30) cut = PREVIEW_LEN; // no word break nearby, use hard cut
            const preview = escHtml(desc.substring(0, cut));
            descBlock = `<div class="card-desc">
                <p class="card-desc-text card-desc-preview">${preview}… <a href="#" class="card-desc-more" onclick="event.preventDefault();event.stopPropagation();this.closest('.card-desc').classList.add('expanded');">more</a></p>
                <p class="card-desc-text card-desc-full">${escaped} <a href="#" class="card-desc-less" onclick="event.preventDefault();event.stopPropagation();this.closest('.card-desc').classList.remove('expanded');">less</a></p>
            </div>`;
        }
    }

    // Card-level identifier that addToCalendar uses to find the event in allEvents.
    // Uses sourceLink when available; otherwise title+date as a fallback (matches the
    // composite key strategy used by openEventDetails and search hit-handling).
    const cardKey = evKeyAttr(getEventKey(e));
    const calBtn = '';   // 📥 RETIRED 2026-08-07 (declutter).
    // Share button — uses Web Share API on mobile (native share sheet with
    // iMessage/AirDrop/Slack/etc.) and falls back to clipboard copy on
    // desktop browsers where navigator.share is undefined. Visual feedback
    // (✓) on the button itself confirms the copy worked on the fallback path.
    const shareBtn = '';   // 🔗 RETIRED 2026-08-07 (declutter).

    // Whole-card click opens the detail modal — the same one used by homepage
    // timeline and search results. All interactive children (star, calendar,
    // tickets, stream, description more/less) call stopPropagation so their
    // action wins over the card-level click.
    const modalKey = cardKey; // same composite key as cardKey
    const cardOnclick = `onclick="window.openEventDetails(${evKeyJs(getEventKey(e))})" style="cursor:pointer;"`;

    // Star renders inline before the title so it's visually anchored to the
    // event name rather than floating in the corner. Older layout used
    // position:absolute which forced ad-hoc left/right padding on the tags
    // row and title to avoid overlap — now the star is part of the title
    // flow line and those padding hacks are unnecessary.
    const inlineFavBtn = favId
        ? `<button class="card-fav-inline${isFav ? ' active' : ''}" onclick="event.stopPropagation();toggleCardFavorite('${favId.replace(/'/g, "\\'")}', this)" title="${isFav ? 'Remove from favorites' : 'Add to favorites'}" aria-label="${isFav ? 'Remove from favorites' : 'Add to favorites'}">${isFav ? '★' : '☆'}</button>`
        : '';

    return `<div class="app-card${isCurrentlyLive?' card-live':''} ${cardResultClass}${favClass}" data-event-key="${cardKey}" style="position:relative;" ${cardOnclick}>${scoreBadge}<div class="card-body">
        <div class="card-heading">${inlineFavBtn}<h3 class="card-title">${escHtml(displayTitle)}</h3></div>
        <p class="card-meta">📅 ${formatDate(d)}${timeStr}</p>
        <p class="card-meta">📍 ${escHtml(cleanLocation(e.location))}</p>
        ${tagHtml || liveBadge ? `<div class="card-tags card-tags-secondary">${tagHtml}${liveBadge}</div>` : ''}
        ${descBlock}
        ${perkBadges?`<div class="perk-row">${perkBadges}</div>`:''}
    </div><div class="card-footer"><div class="card-actions">${locBadge}${calBtn}${shareBtn}${actionHtml}</div></div></div>`;
}

/* ==================== HOME ==================== */
// ===== FEATURED EVENTS SLIDER (2026-11-11; next-button + marquee 2026-11-11 pm) =====
// featured.json (hand-curated, vfw.json lineage) names shoutouts: {match, date, blurb?, from?}.
// Each is matched to a LIVE event on that ET day whose title contains `match` (several match →
// the SHORTEST title wins, so a sheet row "Girls on the Run 5K" beats MU's "ROAD CLOSURES:
// Girls on the Run 5K Race"); the viewer's audience/source gates apply exactly as on the
// timeline; the shoutout shows from `from` (default: 14 days before the event) until the
// event ends. Items keep the FILE's order (Adam decides what leads). One line shows at a time
// above the weather tile; with more than one item a small › button advances (no swipe, no
// dots), and the line also advances by itself every 7 s (longer while a marquee is running;
// paused 20 s after a tap; off under prefers-reduced-motion). Text wider than the line
// scrolls back and forth (marquee) to draw the eye instead of being cut off. Hidden entirely
// when nothing applies. Tapping the line opens the event popup.
let featuredItems = [];
let featuredList = [], featuredIdx = 0, featuredTimer = null, featuredPausedUntil = 0;
async function loadFeatured() {
    try {
        const r = await fetch('featured.json', { cache: 'no-store' });
        if (!r.ok) return;
        const j = await r.json();
        featuredItems = Array.isArray(j) ? j : (Array.isArray(j.items) ? j.items : []);
    } catch (_) { featuredItems = []; }
    renderHomeFeatured();
}
function featuredVisible(e, everyone) {
    // everyone (2026-11-13): the item's `"everyone": true` skips the SOURCE gates (a
    // Community-source Turkey Trot reaches Marauders too); the audience gate always applies.
    if (isHiddenForViewer(e)) return false;
    if (!everyone && (isEventFromHiddenSource(e) || isSportsEventFromHiddenSource(e))) return false;
    if ((e.tags || []).includes('Clubs/Orgs') && e.audience !== 'public' && muAffiliation === 'townie') return false;
    return true;
}
function featuredEvents() {
    const now = Date.now(), today = toDateStr(todayMidnight());
    const isDay = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));
    const out = [], seen = new Set();
    for (const it of featuredItems) {
        if (!it || !it.match || !isDay(it.date)) continue;
        let from = it.from;
        if (!isDay(from)) { const d = new Date(it.date + 'T12:00:00'); d.setDate(d.getDate() - 14); from = toDateStr(d); }
        if (today < from) continue;
        const m = String(it.match).toLowerCase();
        const cands = allEvents.filter(e => localDateStr(e.date) === it.date && (e.title || '').toLowerCase().includes(m) && featuredVisible(e, it.everyone === true));
        if (!cands.length) continue;
        cands.sort((a, b) => (a.title || '').length - (b.title || '').length);
        const e = cands[0], key = getEventKey(e);
        if (seen.has(key)) continue;
        const end = getEventEndTime(e), endMs = end ? end.getTime() : e._dateMs + 3 * 3600e3;
        if (now > endMs) continue;
        seen.add(key);
        out.push({ e, blurb: it.blurb ? String(it.blurb) : '' });
    }
    return out;   // file order, not date order
}
function featuredDayLabel(e) {
    const d = new Date(e.date), today = todayMidnight();
    const diff = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()) - today) / 864e5);
    if (diff === 0) return 'Today';
    if (diff === 1) return 'Tomorrow';
    return d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
}
function renderHomeFeatured() {
    const box = document.getElementById('home-featured');
    if (!box) return;
    if (featuredTimer) { clearTimeout(featuredTimer); featuredTimer = null; }
    featuredList = featuredEvents();
    if (!featuredList.length) { box.style.display = 'none'; box.innerHTML = ''; return; }
    if (featuredIdx >= featuredList.length) featuredIdx = 0;
    box.innerHTML = `<div class="home-featured-line"><a href="#" class="home-featured-item" id="home-featured-item"><span class="home-featured-star">⭐</span><span class="home-featured-text" id="home-featured-text"><span class="home-featured-run" id="home-featured-run"></span></span></a>`
        + (featuredList.length > 1 ? `<button type="button" class="home-featured-next" id="home-featured-next" aria-label="Next featured event" title="Next featured event">›</button>` : '') + `</div>`;
    box.style.display = '';
    const next = document.getElementById('home-featured-next');
    if (next) next.addEventListener('click', ev => { ev.preventDefault(); featuredPausedUntil = Date.now() + 20000; featuredShow((featuredIdx + 1) % featuredList.length); });
    featuredShow(featuredIdx);
}
function featuredShow(i) {
    const item = document.getElementById('home-featured-item'), text = document.getElementById('home-featured-text'), run = document.getElementById('home-featured-run');
    if (!item || !text || !run || !featuredList.length) return;
    featuredIdx = i;
    const { e, blurb } = featuredList[i];
    const key = getEventKey(e);
    item.onclick = ev => { ev.preventDefault(); window.openEventDetails(key); };
    item.classList.remove('is-in'); void item.offsetWidth;   // restart the fade
    run.innerHTML = `<b>${escHtml(featuredDayLabel(e))}</b> · ${escHtml(e.title)}${blurb ? ' — ' + escHtml(blurb) : ''}`;
    item.classList.add('is-in');
    // Marquee when the line overflows: scroll the overflow back and forth, ~30 px/s, min 6 s.
    const reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    text.classList.remove('is-marquee'); run.style.removeProperty('--mq'); run.style.removeProperty('--mq-dur');
    let holdMs = 7000;
    const overflow = run.scrollWidth - text.clientWidth;
    if (overflow > 4 && !reduceMotion) {
        const dur = Math.max(6, Math.round(overflow / 30));
        run.style.setProperty('--mq', `-${overflow + 8}px`); run.style.setProperty('--mq-dur', `${dur}s`);
        text.classList.add('is-marquee');
        holdMs = Math.max(7000, dur * 2 * 1000 + 500);   // let it scroll out and back once
    }
    if (featuredTimer) clearTimeout(featuredTimer);
    if (featuredList.length > 1 && !reduceMotion) {
        const tick = () => {
            if (!document.body.contains(item)) return;
            if (document.hidden || Date.now() < featuredPausedUntil) { featuredTimer = setTimeout(tick, 1000); return; }
            featuredShow((featuredIdx + 1) % featuredList.length);
        };
        featuredTimer = setTimeout(tick, holdMs);
    }
}

function renderHomeUI(){
    const now = new Date();
    if (!homeViewDate) homeViewDate = todayMidnight();
    const todayD = todayMidnight();
    const isToday = toDateStr(homeViewDate) === toDateStr(todayD);
    const viewDateStr = toDateStr(homeViewDate);
    const hasFeed = feedPrefs && feedPrefs.length > 0;
    renderHomeFeatured();   // featured slider (2026-11-11): re-gate on identity / source changes

    // Update the day-navigator label and Today-snap-back visibility. The
    // label uses fmtDateLabel for consistent formatting ("Today, Apr 28" vs
    // "Tue, Apr 29"). Today button hidden when already on today since it
    // would be a no-op. When on today we show "Today – Fri, May 21" — the date
    // moved here from the weather bar (whose right slot now holds the MBA
    // spotlight rotation).
    const dayLabelEl = document.getElementById('home-day-label');
    if (dayLabelEl) {
        const todayDateStr = homeViewDate.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
        const labelText = isToday ? ('Today – ' + todayDateStr) : fmtDateLabel(homeViewDate);
        dayLabelEl.textContent = labelText;
    }
    const todayBtn = document.getElementById('home-day-today');
    if (todayBtn) todayBtn.style.display = isToday ? 'none' : '';

    // ===== COMBINED TIMELINE: games + events sorted by time =====
    // Filter against the currently-selected home view date. Same audience and
    // source filtering as before — date is the only thing that changes.
    const dayEvents = allEvents.filter(e => {
        if(localDateStr(e.date) !== viewDateStr) return false;
        if(isSignupOnly(e)) return false;   // signups live in the Upcoming Signups box below (2026-09-21)
        if(isHiddenForViewer(e)) return false;
        if(isEventFromHiddenSource(e)) return false;
        if(isSportsEventFromHiddenSource(e)) return false;
        if((e.tags||[]).includes('Clubs/Orgs') && e.audience !== 'public' && muAffiliation === 'townie') return false;
        return true;
    }).sort((a,b) => a._dateMs - b._dateMs);

    const timeline = document.getElementById('home-timeline');
    if(dayEvents.length === 0){
        // Show next upcoming items relative to viewed day. Slightly different
        // copy depending on whether user is on today or another day.
        const upcoming = allEvents.filter(e => {
            const d = localDateStr(e.date);
            if (d <= viewDateStr) return false;
            if (isSignupOnly(e)) return false;
            if (isHiddenForViewer(e)) return false;
            if (isEventFromHiddenSource(e)) return false;
            if (isSportsEventFromHiddenSource(e)) return false;
            if ((e.tags||[]).includes('Clubs/Orgs') && e.audience !== 'public' && muAffiliation === 'townie') return false;
            return true;
        }).sort((a,b) => a._dateMs - b._dateMs).slice(0, 5);
        const noneCopy = isToday
            ? 'Nothing scheduled today.'
            : 'Nothing scheduled on ' + fmtDateLabel(homeViewDate) + '.';
        if (upcoming.length > 0) {
            // Build the "Coming up next" list with day-of-week subheadings.
            // Each event already has its time displayed, but without date
            // context, a list of "1:00 PM, 4:00 PM, 4:30 PM" looks like
            // a single day's schedule when it's actually events scattered
            // across the next several days/weeks. Inserting a small day
            // header whenever the date changes between consecutive events
            // gives users the temporal context to scan the list.
            let html = '<p class="home-empty">' + noneCopy + ' Coming up next:</p>';
            let lastDateStr = null;
            for (const e of upcoming) {
                const evDate = new Date(e._dateMs);
                const dStr = toDateStr(evDate);
                if (dStr !== lastDateStr) {
                    html += '<div class="tl-day-divider">' + fmtDateLabel(evDate) + '</div>';
                    lastDateStr = dStr;
                }
                html += buildTimelineItem(e, now, { showLocation: true, noGlyphs: true });
            }
            timeline.innerHTML = html;
        } else {
            timeline.innerHTML = '<p class="home-empty">' + noneCopy + '</p>';
        }
    } else if (hasFeed) {
        const favs = dayEvents.filter(e => eventMatchesFeed(e));
        const others = dayEvents.filter(e => !eventMatchesFeed(e));
        const allLabel = isToday ? 'All Today' : 'All ' + fmtDateLabel(homeViewDate);
        let html = '';
        if (favs.length > 0) {
            html += '<div class="feed-pinned-header"><span>⚡ My Favorites</span></div>';
            html += favs.map(e => buildTimelineItem(e, now, { showLocation: true, noGlyphs: true })).join('');
            if (others.length > 0) html += '<div class="feed-divider"><span>' + allLabel + '</span></div>';
        }
        // 2026-11-12: no favorites on this day → no "No favorites scheduled" line and no
        // All-day divider; the list just starts (same look as a viewer with no favorites).
        html += others.map(e => buildTimelineItem(e, now, { showLocation: true, noGlyphs: true })).join('');
        timeline.innerHTML = html;
    } else {
        timeline.innerHTML = dayEvents.map(e => buildTimelineItem(e, now, { showLocation: true, noGlyphs: true })).join('');
    }

    // ===== LATEST NEWS (compact text links) =====
    const newsContainer = document.getElementById('home-news-list');
    // Filter PM/Borough news out for marauders (unless favorited) so the home
    // feed matches the main News page's marauder-default behavior.
    let latestNews = (currentNews || []).filter(n => !isNewsFromHiddenSource(n)).slice(0, 12);
    if (hasFeed) {
        const favNews = latestNews.filter(n => newsMatchesFeed(n));
        const otherNews = latestNews.filter(n => !newsMatchesFeed(n));
        latestNews = [...favNews, ...otherNews];
    }
    latestNews = latestNews.slice(0, 5);
    if(latestNews.length === 0){
        newsContainer.innerHTML = '<p class="home-empty">No news available</p>';
    } else {
        const sourceDisplay = {'Millersville News':'MU','The Snapper':'Snapper','MU Athletics':'MU Athletics','MU Review':'MU Review','Penn Manor News':'PM','Millersville Borough':'Borough','Manor Township':'Manor Twp.'};
        newsContainer.innerHTML = latestNews.map(n => {
            const src = sourceDisplay[n.source] || n.source;
            return `<a href="${escHtml(n.link)}" target="_blank" class="home-news-item"><span class="home-news-src">${escHtml(src)}</span><span class="home-news-title">${escHtml(decodeEntities(n.title))}</span></a>`;
        }).join('');
    }

    // Upcoming Signups — surfaced to TOWNIES as a standing reminder regardless
    // of which day they're viewing. Two sources: (1) events with a
    // registrationDeadline within ~1 month (youth sports + PM community
    // events with deadlines), shown with a countdown and also present on the
    // calendar; (2) open-ended youth registrations flagged closesTBA (open now,
    // no announced close date), shown without a countdown and reminder-only.
    // Marauder/unset viewers see intramurals + explicit-audience registrations
    // (audience 'mu-only'/'public'); townies see the rest. Hidden when empty.
    const signupsSection = document.getElementById('home-signups-section');
    const signupsList = document.getElementById('home-signups-list');
    if (signupsSection && signupsList) {
        const nowMs = Date.now();
        // SIGNUP_LEAD_MS / OPEN_LEAD_MS / PROGRAM_LEAD_MS and the row builders
        // are module-level (SHARED SIGNUP ROW BUILDERS, beside isTicketPackage)
        // since 2026-09-16 — the Sports page block uses the same ones.
        // How many signup rows to show before a "Show N more" toggle. Keeps the
        // box short on load so Today's Specials peeks above the fold and invites a
        // scroll; the toggle reveals the rest. Counts across all row types.
        const SIGNUPS_COLLAPSED_COUNT = 2;
        const isTownie = muAffiliation === 'townie';
        // (1) Deadline-based signups — events carrying registrationDeadline.
        // AUDIENCE SPLIT: intramural signups go to marauders (and unset, which
        // defaults to marauder behavior); explicit-audience rows (submissions
        // sheet) follow their audience — 'mu-only'/'public' join the marauder
        // box, 'mu-only' is excluded from the townie box; audience-less
        // youth / community signups stay townie-only.
        // Three states via the optional registrationOpens field: not-yet-open
        // (shown up to OPEN_LEAD_MS early as "Opens <date>"), open-now (shown
        // within SIGNUP_LEAD_MS of the deadline with a countdown), and closed
        // (deadline passed → hidden). Missing registrationOpens = treat as open
        // now (prior behavior). Since 2026-09-21 these rows are ONLY here (and on the
        // Sports-page block / in search) — isSignupOnly() keeps them out of the event
        // list and the Today strip.
        const upcoming = (allEvents || [])
            .filter(e => e && e.registrationDeadline)
            .filter(e => isTownie ? (!isIntramural(e) && e.audience !== 'mu-only') : (isIntramural(e) || e.audience === 'mu-only' || e.audience === 'public'))
            .map(signupTiming)
            .filter(e => signupVisibleNow(e, nowMs))
            .sort((a, b) => signupSortKey(a, nowMs) - signupSortKey(b, nowMs));
        // (2) Open-ended signups — youth registrations flagged closesTBA (open
        // now, no announced close date). Townie-only: these are community youth
        // registrations with no intramural equivalent. Sourced from the raw
        // registrations (allSignups), NOT the events array: with no deadline
        // there's no calendar date to place them on, so they're reminder-only
        // here. The closesTBA filter also means deadline-based youth regs (which
        // lack the flag) never double-render in this section.
        const tbaSignups = (isTownie ? (allSignups || []) : [])
            .filter(r => r && r.status === 'active' && r.closesTBA === true && r.registerLink)
            .sort((a, b) => (a.title || a.org || '').localeCompare(b.title || b.org || ''));

        // (3) Program signups — open-registration programs that live in the
        // events array with no deadline (camps + Arts Smarts; see isProgramSignup).
        // TOWNIE-only: not intramural, no MU-student equivalent. Anchored on the
        // START date and shown when upcoming within PROGRAM_LEAD_MS. Linked straight
        // to the register page (getRegisterUrl) like the closesTBA rows — their
        // event-detail modal CTA is a ticket/price badge, not a signup path.
        const programSignups = (isTownie ? (allEvents || []) : [])
            .filter(isProgramSignup)
            .map(e => ({ ...e, _start: new Date(e.date).getTime() }))
            .filter(e => !isNaN(e._start) && e._start >= nowMs && (e._start - nowMs) <= PROGRAM_LEAD_MS)
            .sort((a, b) => a._start - b._start);

        // Collapse the Millersville Tech & Engineering catalog (20+ weekly camps,
        // one provider: millersvilletechcamps.com) into a single row so it doesn't
        // bury the rest of the box. Grouped only at 2+; a lone tech camp renders
        // individually. The synthetic row flows through the same map below
        // (title / location / _start, with a registerLink to the catalog root).
        const isTechCamp = e => {
            const u = getRegisterUrl(e);
            return u.includes('millersvilletechcamps.com') || (e.location || '').includes('Tech & Engineering');
        };
        const techCamps = programSignups.filter(isTechCamp);
        let programRender = programSignups;
        if (techCamps.length >= 2) {
            let catalog = getRegisterUrl(techCamps[0]);          // earliest; list is start-sorted
            try { catalog = new URL(catalog).origin + '/'; } catch (_) {}
            programRender = programSignups
                .filter(e => !isTechCamp(e))
                .concat([{ _synthetic: true, _start: techCamps[0]._start, title: 'MU Tech & Engineering Camps', location: `${techCamps.length} summer camps`, registerLink: catalog }])
                .sort((a, b) => a._start - b._start);
        }

        if (upcoming.length > 0 || programSignups.length > 0 || tbaSignups.length > 0) {
            signupsSection.style.display = '';
            const deadlineRows = upcoming.map(e => signupDeadlineRow(e, nowMs));
            // Open-ended rows: no calendar event exists to open a modal for, so
            // these link straight to the registration page. "Open now / closes
            // TBA" replaces the date/countdown.
            const tbaRows = tbaSignups.map(r => signupTbaRow(r, nowMs));
            // Program rows: dated by START, linked straight to the register page.
            const programRows = programRender.map(e => signupProgramRow(e, nowMs));
            // Render order matches the prior concat: deadline, program, tba.
            const rows = [...deadlineRows, ...programRows, ...tbaRows];
            renderSignupRows(signupsList, rows, SIGNUPS_COLLAPSED_COUNT, 'home-signups-more');
        } else {
            signupsSection.style.display = 'none';
        }
    }

    // ===== FEED CTA =====
    const feedCta = document.getElementById('home-feed-cta');
    if (feedCta) feedCta.style.display = hasFeed ? 'none' : 'block';
}

// opts (2026-10-21): { showLocation: true } — Events-page rows. Moves the venue
// out of the title suffix onto its own .tl-loc line (wrapped in .tl-stack).
// With opts absent the output is byte-identical to before (home timeline).
function buildTimelineItem(e, now, opts = {}) {
    const d = new Date(e.date);
    const tags = e.tags || [];
    const isSport = isSportEvent(e) || isPMSportByTitle(e);
    const isHome = tags.includes('Home Game Mode') || tags.includes('H Games');

    // Source label / org pill. For Marauder-rendering viewers (viewerIsMarauder() — incl. unset, default-marauder 2026-08-24)
    // and when the event has an orgShortName, use that as the pill instead of
    // the generic "MU" — most marauder home items are MU events, so the "MU"
    // label conveys nothing. The org short name (e.g. "IAEM", "SGA", "Acacia")
    // tells them which group is hosting at a glance. Falls back to standard
    // logic when no orgShortName, or when townie (townies see PM/MU/Borough
    // distinction as meaningful, so keep generic).
    // Administrative/department org names that should NOT be used as the pill —
    // they're not student-facing host orgs (unlike "SGA" or "IAEM"). Events like
    // holidays, breaks, and fiscal-year markers carry these as orgName, and
    // showing "Human Resources" as a pill is wrong; these should read "MU".
    const ADMIN_ORGS = /^(Human Resources|Office of the Provost|Office of VP|Registrar|Office of Grants|Advancement Department|Advancement|SMC Operations|Cultural Affairs)/i;
    const orgIsAdmin = ADMIN_ORGS.test(e.orgShortName || e.orgName || '');

    // Residence-hall events: the specific hall (e.g. "Shenks Residence Hall")
    // is often the wrong org — staff pick a building/wing org by mistake when
    // creating the event. When the generic "Residence Halls" category tag is
    // present, prefer that vaguer-but-accurate label over the specific hall.
    const isResHall = tags.includes('Residence Halls');

    let src = '';
    if (viewerIsMarauder() && isResHall) {   // default-marauder (2026-08-24): org flavor for unset too
        src = 'Residence Halls';
    } else if (viewerIsMarauder() && e.orgShortName && !isSport && !orgIsAdmin) {
        src = e.orgShortName;
    } else if ((e.location||'').trim() === 'Phantom Power' || tags.includes('Phantom Power')) src = 'Phantom Power';
    else if(tags.includes('VFW')) src = 'VFW';
    else if(tags.includes('Borough')) src = 'Borough';
    else if(tags.includes('Manor')) src = 'Manor';
    else if(tags.includes('Raney Cellars')) src = 'Raney Cellars';
    else if(tags.includes("Jack's Tavern")) src = "Jack's Tavern";
    else if(tags.includes('Jesus Dogs')) src = 'Jesus Dogs';
    else if(tags.includes('The Backyard')) src = 'The Backyard';
    else if(tags.includes('HUB')) src = 'The HUB';
    else if(tags.includes('PM') && isSport) src = 'PM';
    else if(tags.includes('PM')) src = 'PM';
    else if(tags.includes('MU') && isSport) src = 'MU';
    else if(tags.includes('MU')) src = 'MU';
    else if(tags.includes('Community')) src = 'Community';
    else src = 'Event';

    // Clean title — strip "Millersville University" prefix and redundant gender
    let title = e.title || '';
    title = cleanSportTitle(title.replace(/^Millersville University\s+/i, '').replace(/ - (Girls|Boys)\s+(vs |@ )/i, ' $2'), e.tags || []);
    // 2026-12-10: Penn Manor game rows name the opponent by its short school name (display only).
    if (isSport && tags.includes('PM')) title = title.replace(/(\s(?:vs\.?|@)\s+)(.+)$/i, (m0, sep, opp) => sep + shortSchoolName(opp));
    // 2026-12-11: a tournament row reads "<team> · <event name>" once the name is known.
    if (isSport && e.tournament && e.placementEvent) title = title.replace(/\s+Tournament$/i, '') + ' · ' + e.placementEvent;

    // For marauders: when the org pill already shows the org name, strip the
    // org name out of the title to avoid redundant display. The scraper's
    // decorateGenericTitle prepends org names to bare titles like "Practice"
    // or "Meeting" so they read sensibly when no pill is present — but on
    // the marauder home view the pill IS the org, so showing the name twice
    // is noise. Townies don't have org pills so they keep the full title.
    if (viewerIsMarauder() && e.orgName && e.orgShortName) {
        const orgPattern = e.orgName
            .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')  // escape regex chars
            .replace(/[''']/g, "[''']?")              // tolerate curly/straight quote variants
            .replace(/\s+/g, '\\s+');                  // tolerate whitespace variants
        const re = new RegExp(`(^|\\s)${orgPattern}(\\s|$)`, 'i');
        const stripped = title.replace(re, ' ').replace(/\s{2,}/g, ' ').trim();
        // Sanity guard — only use the stripped version if it's still
        // meaningful (≥ 4 chars). Otherwise the title was probably JUST
        // the org name and stripping would leave nothing useful.
        if (stripped.length >= 4 && stripped !== title) {
            title = stripped;
        }
    }

    // Append location to title in timeline view. Helps users at-a-glance
    // know where to go without opening the modal. Skipped for: empty/generic
    // locations, locations already mentioned in the title, very long
    // locations (full street addresses), and cases where the location
    // matches the org name (the pill already conveys it — avoids "Free
    // Lunch — The HUB" with [The HUB] pill, which is double display).
    const rawLoc = cleanLocation(e.location || '').trim();
    const genericLoc = /^(millersville university|millersville borough|phantom power|raney cellars brewing|jack'?s family tavern|campus|tba|tbd|online|virtual|zoom|n\/a|pa)$/i;
    const orgEqualsLoc = e.orgShortName && rawLoc.toLowerCase() === e.orgShortName.toLowerCase();
    if (!opts.showLocation && rawLoc && rawLoc.length <= 35 && !genericLoc.test(rawLoc) && !orgEqualsLoc && !title.toLowerCase().includes(rawLoc.toLowerCase())) {
        title = `${title} — ${rawLoc}`;
    }
    // Events-page rows carry the venue on a second line instead (no 35-char
    // cap — CSS ellipsizes); generic and org-duplicate venues still drop.
    const locLine = (opts.showLocation && rawLoc && !genericLoc.test(rawLoc) && !orgEqualsLoc)
        ? `<span class="tl-loc">📍 ${escHtml(rawLoc)}</span>` : '';

    // Time — uses the scraper's allDay flag. Real noon meetings now show
    // their actual time instead of being heuristic-guessed as "All Day".
    const isAllDay = e.allDay === true;
    const timeStr = e.timeTBA ? 'Time TBA' : isAllDay ? 'All Day' : formatTime(d);

    // Badges
    let badges = '';
    if (isSport && isHome) badges += '<span class="tl-badge tl-home">🏠</span>';
    if (e.kidFriendly) badges += '<span class="tl-badge tl-family">👨‍👩‍👧</span>';
    const benefits = e.benefits || [];
    if (benefits.includes('Free Food')) badges += '<span class="tl-badge tl-perk">' + (e.perkFoodIcon || '🍕') + '</span>';   // perkFoodIcon: per-event glyph override (Jesus Dogs 🌭)
    if (benefits.includes('Free Stuff')) badges += '<span class="tl-badge tl-perk">🎁</span>';
    if (e.registrationRequired === true) badges += isTicketPackage(e)
        ? '<span class="tl-badge tl-registration" title="Ticket packages">🎟</span>'
        : '<span class="tl-badge tl-registration" title="Registration required">📝</span>';
    // Multi-day annotation (Day 2 of 3, etc.) — set by groupEventsByDay when
    // an event spans multiple calendar days. Renders before LIVE/score so the
    // user sees "this is part of a multi-day event" first.
    if (e._dayNumber && e._totalDays > 1) {
        badges += `<span class="tl-badge tl-multiday">Day ${e._dayNumber}/${e._totalDays}</span>`;
    }

    // Live / Score — same end-time + multi-day rules as card render.
    const _end = getEventEndTime(e) || new Date(d.getTime() + 3*60*60*1000);
    const _live = isSport && e.streamLink && d <= now && now <= _end && !e.gameResult && !isMultiDay(e);
    const _lt = isSport && typeof spLiveScoreText === 'function' ? spLiveScoreText(e) : null;   // Step 2 (2026-09-20)
    if (_live) badges += `<span class="badge badge-live" style="font-size:0.6rem;padding:1px 6px;">LIVE${_lt && _lt.live ? ' ' + escHtml(_lt.score) + (_lt.status ? ' · ' + escHtml(_lt.status) : '') : ''}</span>`;
    else if (_lt && !_lt.live && !(e.gameResult && e.gameScore)) badges += `<span class="tl-badge ${_lt.letter === 'W' ? 'tl-win' : _lt.letter === 'L' ? 'tl-loss' : 'tl-tie'}">${_lt.letter ? _lt.letter + ' ' : ''}${escHtml(_lt.score)}</span>`;
    if (e.gameResult && e.gameScore) {
        const cls = e.gameResult==='W' ? 'tl-win' : e.gameResult==='L' ? 'tl-loss' : 'tl-tie';
        badges += `<span class="tl-badge ${cls}">${e.gameResult} ${e.gameScore}</span>`;
    } else if (isSport && e.placement) {
        badges += `<span class="tl-badge tl-tie">${escHtml(e.placement)}</span>`;   // tournament placement (2026-12-07)
    }

    // Stream icon for games with Hudl broadcast data. Three states:
    //   - Future game + not yet started → "Stream scheduled" (Hudl has
    //     planned broadcast but it's not live yet — tooltip makes this
    //     clear rather than misleading users into thinking it's active).
    //   - Currently in game window → no separate icon; the LIVE badge
    //     above already announces the active stream with higher prominence.
    //   - Past game → "Replay available" (Hudl archives post-game).
    let streamBtn = '';
    if (isSport && e.streamLink && !_live) {
        if (d > now) {
            streamBtn = `<span class="tl-stream" title="Stream scheduled">📺</span>`;
        } else if (e.gameResult) {
            streamBtn = `<span class="tl-stream" title="Replay available">📺</span>`;
        }
    }

    // Ticket icon ONLY for genuinely ticketed events: a ticket link AND a non-free
    // price. For sports, MU's iCal only attaches a "Tickets:" URL to paid games, so
    // the link alone is a reliable signal there. But free non-sport events (e.g. the
    // Summer Fun Series) carry an info-page link in ticketLink and must NOT look like
    // a paid event — hence the eventIsFree() gate. Click opens the link and stops
    // propagation so the card's modal doesn't also fire.
    const hasTicket = !!(e.ticketLink && e.ticketLink.trim());
    let ticketBtn = '';
    const tixOpen = hasTicket && !eventHasConcluded(e);   // 2026-11-25: no ticket icon once the event is over
    if (tixOpen && !eventIsFree(e)) {
        const safeUrl = e.ticketLink.replace(/"/g, '&quot;');
        ticketBtn = `<a href="${safeUrl}" target="_blank" rel="noopener" class="tl-ticket" title="Buy tickets" onclick="event.stopPropagation();">🎟️</a>`;
    } else if (tixOpen && e.freeTicket) {
        // Free-but-ticketed (2026-09-16): keep the icon, retitle it.
        const safeUrl = e.ticketLink.replace(/"/g, '&quot;');
        ticketBtn = `<a href="${safeUrl}" target="_blank" rel="noopener" class="tl-ticket" title="Free tickets" onclick="event.stopPropagation();">🎟️</a>`;
    }
    // "Free" badge ONLY for free non-sport events that ALSO carry a ticket/info
    // link — i.e. events that otherwise look ticketed (Summer Fun Series, Candle
    // Lighting, Wreaths Across America) and are worth flagging as no-cost. Keying
    // on price alone floods it: ~600 of 677 events default to price "Free", most
    // of them routine meetings/lectures with no link that shouldn't be badged.
    let freeBadge = '';
    if (!isSport && eventIsFree(e) && hasTicket) {
        freeBadge = `<span class="tl-free" title="Free event" style="background:var(--green);color:#fff;font-size:0.62rem;font-weight:700;padding:1px 6px;border-radius:8px;">Free</span>`;
    }

    // Use event's sourceLink as unique identifier for the detail modal lookup.
    // Falls back to title+date composite for events without sourceLink.
    const eventKey = getEventKey(e);
    const typeClass = isSport ? ' tl-sport' : ' tl-event';
    // Favorited events get a ★ before the title at render time (2026-11-12 —
    // replaces the gold .tl-fav tint). The surgical updater in toggleCardFavorite
    // inserts/removes the same span without rebuilding the timeline. Empty when
    // not favorited, so the no-favorites output stays byte-identical.
    const tlFavClass = '';
    const tlFavStar = (typeof isEventFavorited === 'function' && isEventFavorited(e)) ? '<span class="tl-fav-star" title="Favorite">★</span>' : '';
    // Interest glyphs (2026-11-12): Events-page rows only — up to two, beside 🎟️. Empty on the home timeline.
    const tlInt = (opts.showLocation && !opts.noGlyphs && typeof evRowGlyphs === 'function') ? evRowGlyphs(e) : '';   // noGlyphs: Home rows (2026-12-10)

    // The row body; hoisted so the Events-page variant can stack a venue line
    // under it. Indentation kept so the no-opts output stays byte-identical.
    const content = `<div class="tl-content">
            <span class="tl-src${isSport?'':' tl-src-event'}">${src}</span>
            <span class="tl-title">${tlFavStar}${title}</span>
            <span class="tl-badges">${badges}${freeBadge}${tlInt}${streamBtn}${ticketBtn}</span>
        </div>`;

    // Wrap badges + stream icon in a single flex cluster so they stay
    // right-anchored and never wrap to a new line below the title.
    // Empty cluster is hidden via `.tl-badges:empty { display: none; }` in CSS.
    return `<div class="tl-item${typeClass}${tlFavClass}" data-event-key="${evKeyAttr(eventKey)}" onclick="window.openEventDetails(${evKeyJs(eventKey)})">
        <span class="tl-time">${timeStr}</span>
        ${locLine ? `<div class="tl-stack">${content}${locLine}</div>` : content}
    </div>`;
}

// Event detail modal — shown when a user clicks a timeline card (home) or search result.
// Looks up event by key (sourceLink or title|date composite), renders title/time/location/
// description/tags/benefits, and provides buttons to open source link or tickets.
// ---- Event-modal mini locator map (2026-08-07) ------------------------------
// Same lifecycle contract as the home-rail popup's map: its OWN Leaflet
// instance over the shared self-hosted PMTiles stack (placesMapAssetsLoad is
// idempotent -- vendor assets load once whichever surface asks first),
// created per open and .remove()'d on EVERY close path: the ✕ button, the
// backdrop click, and a reopen while one is somehow live. Exposed on window
// for the ✕ button's inline handler; a bare call when no map exists is a
// harmless no-op.
let eventDetailsMiniMap = null;
window.destroyEventDetailsMiniMap = function(){
    if (eventDetailsMiniMap){ try { eventDetailsMiniMap.remove(); } catch(e){} eventDetailsMiniMap = null; }
};

window.openEventDetails = function(key) {
    if (!key) return;
    const e = allEvents.find(ev => getEventKey(ev) === key);
    if (!e) return;
    window.destroyEventDetailsMiniMap();   // reopen belt -- never two live map instances

    const d = new Date(e.date);
    const tags = e.tags || [];
    const isSport = isSportEvent(e) || isPMSportByTitle(e);
    const isHome = tags.includes('Home Game Mode') || tags.includes('H Games');
    const isAllDay = e.allDay === true;
    // Build the time/date display. Three shapes:
    //   - Multi-day: "Apr 28 – Apr 30" (no clock times — dates only).
    //   - Same-day with end time: "Friday, May 1, 2026 · 5:00 PM – 7:00 PM"
    //   - All-day: "Friday, May 1, 2026 · All Day"
    // End time may come from the scraper (real DTEND/durationSeconds) or fall
    // back to a sport/type default; consumer doesn't care which.
    const endD = getEventEndTime(e);
    const multiDay = isMultiDay(e);
    let timeStr, dateStr;
    if (multiDay && endD) {
        // Date range only — clock times rarely meaningful for festivals/meets.
        const startDateLabel = d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
        const endDateLabel = endD.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
        dateStr = `${startDateLabel} – ${endDateLabel}`;
        timeStr = '';
    } else {
        dateStr = d.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
        if (isAllDay) {
            timeStr = e.timeTBA ? 'Time TBA' : 'All Day';
        } else if (endD && endD.getTime() > d.getTime() && !isSport) {   // games show the start only (2026-11-25): their end time is an estimate
            timeStr = `${formatTime(d)} – ${formatTime(endD)}`;
        } else {
            timeStr = formatTime(d);
        }
    }

    // Source label (reuse logic from buildTimelineItem)
    let src = '';
    if(tags.includes('VFW')) src = 'VFW';
    else if(tags.includes('Borough')) src = 'Borough';
    else if(tags.includes('Manor')) src = 'Manor';
    else if(tags.includes('Raney Cellars')) src = 'Raney Cellars';
    else if(tags.includes("Jack's Tavern")) src = "Jack's Tavern";
    else if(tags.includes('Jesus Dogs')) src = 'Jesus Dogs';
    else if(tags.includes('The Backyard')) src = 'The Backyard';
    else if(tags.includes('HUB')) src = 'The HUB';
    else if(tags.includes('PM')) src = 'PM';
    else if(tags.includes('MU')) src = 'MU';
    else if(tags.includes('Community')) src = 'Community';
    else src = 'Event';

    // Badges row — home/family only. Score is shown in the dedicated scoreSummary
    // block below (more readable: "Millersville 4, Holy Family 2 – Final (W)"
    // beats a plain "W 4-2" pill). Perks get their own high-visibility strip.
    let badges = '';
    // 🏠 Home moved onto the WHERE line 2026-11-25 (locText below); this row is Family-only now.
    if (e.kidFriendly) badges += '<span class="tl-badge tl-family">👨‍👩‍👧 Family</span>';

    // Perk badges — prominent colored pills, own row, bigger sizing via
    // .event-details-overlay .perk-badge rules in CSS.
    const benefits = e.benefits || [];
    let perks = '';
    if (benefits.includes('Free Food'))  perks += '<span class="perk-badge perk-food">' + (e.perkFoodIcon || '🍕') + ' Free Food</span>';   // perkFoodIcon: per-event glyph override (Jesus Dogs 🌭)
    if (benefits.includes('Free Stuff')) perks += '<span class="perk-badge perk-stuff">🎁 Free Stuff</span>';
    if (benefits.includes('Credit'))     perks += '<span class="perk-badge perk-credit">📚 Credit</span>';
    if (e.muFreeTicket)                  perks += '<span class="perk-badge perk-credit">🎓 Free w/ MU ID</span>';   // etix enrichment flag — see buildEventCard's twin

    // Tag chips (exclude noisy internal markers). Only townies get the Community relabel
    // (unset/Marauder users see "GetInvolved" since default is now Marauder mode).
    const hiddenTags = new Set(['MU','PM','Borough','Manor','Other','VFW','Clubs/Orgs','Live Music','H Games','Home Game Mode','Athletic Competitions','Athletics','Phantom Power','Human Resources','Office of the Provost','Office of VP for Finance and Administration','Advancement Department']);
    const relabelForTownie = (tag) => (muAffiliation === 'townie' && tag === 'GetInvolved') ? 'Community' : tag;
    const hideResHall = (t) => tags.includes('Residence Halls') && t !== 'Residence Halls' && /residence hall/i.test(t);
    const displayTags = tags.filter(t => !hiddenTags.has(t) && !hideResHall(t) && GENDER_TAGS.indexOf(t) === -1).map(relabelForTownie).slice(0, 6);

    // 2026-12-11: a folded Penn Manor tournament day -- the event's name (until a placement
    // box shows it) and the schools the district listed. Match times are not published.
    let tournBlock = '';
    if (e.tournament) {
        const schools = (Array.isArray(e.participants) ? e.participants : []).map(s => shortSchoolName(s));
        tournBlock = `<div style="margin-top:12px;padding:10px 12px;background:var(--bg);border:1px solid var(--border);border-radius:10px;font-size:0.9rem;line-height:1.5;color:var(--text);">`
            + ((e.placementEvent && !e.placement) ? `<div style="font-weight:800;">${escHtml(e.placementEvent)}</div>` : '')
            + (schools.length ? `<div><span style="font-weight:700;">Participating schools:</span> ${escHtml(schools.join(', '))}</div>` : '')
            + `<div style="font-size:0.8rem;color:var(--text-muted);">Multi-team event. Individual match times are set at the event.</div>`
            + `</div>`;
    }
    const description = (e.description || '').trim();
    const descBlock = description
        ? `<div style="margin-top:12px;font-size:0.9rem;line-height:1.5;color:var(--text);">${escHtml(description)}</div>`
        : '';

    const location = (e.location || '').trim();
    // WHERE line (2026-11-25): a home game reads "🏠 Home · <venue>" — the old bottom badge
    // lives here — with Sidearm's redundant "Millersville, PA," prefix dropped; when the mini
    // map renders, Directions joins this line as a link (hasVenueCoords block below). An
    // event that is neither keeps the old 📍 line byte-for-byte.
    const homeGame = isSport && isHome;
    const locShown = homeGame ? (location.replace(/^Millersville,\s*PA\s*[,-]\s*/i, '') || location) : location;
    const locText = (homeGame ? '🏠 Home' + (locShown ? ' · ' : '') : (locShown ? '📍 ' : '')) + escHtml(locShown);
    let locBlock = locText
        ? `<div style="margin-top:10px;font-size:0.88rem;color:var(--text-muted);">${locText}</div>`
        : '';

    // Ticket-info block (2026-08-23): the modal previously showed NO price at
    // all — the door badge only renders on linkless cards, so ticketed events'
    // prices were invisible everywhere. Real $ prices only; placeholders
    // ('Open To Public', 'Ticket Required', …) stay off the modal as before.
    // The 🎓 wording mirrors the Tell School of Music boilerplate — the
    // discount is in-person/phone ONLY, so it must not read like an online
    // checkout tip. Un-gated to all audiences (gold-borders precedent), and
    // modal renders at open time, so no applyAffiliation()/setMuAffiliation()/
    // toggle21Plus switch-path wiring is needed.
    const realPrice = /^\$\d/.test((e.price || '').trim()) ? (e.price || '').trim() : '';
    // Postseason round (pm-postseason.json, 2026-11-04) — under the date line; District 3 /
    // PIAA tickets are online-only, so say so when a ticket link is present.
    const roundBlock = e.round ? `<div style="margin-top:6px;font-size:0.88rem;font-weight:700;color:var(--navy);">🏆 ${escHtml(e.round)}${e.ticketLink && !spIsScored(e) && !eventHasConcluded(e) ? ' <span style="font-weight:500;color:var(--text-muted);">· online tickets only</span>' : ''}</div>` : '';
    let ticketInfoBlock = '';
    if (e.ticketStatus) ticketInfoBlock += `<div style="margin-top:10px;font-size:0.88rem;font-weight:700;color:#b91c1c;">🎟 ${escHtml(e.ticketStatus)}${realPrice ? ` <span style="color:var(--text-muted);font-weight:500;text-decoration:line-through;">${escHtml(realPrice)}</span>` : ''}</div>`;   // sold out (2026-09-21)
    else if (realPrice) ticketInfoBlock += `<div style="margin-top:10px;font-size:0.88rem;font-weight:600;color:var(--text);">💵 ${escHtml(realPrice)}</div>`;
    if (e.muFreeTicket) ticketInfoBlock += `<div style="margin-top:6px;font-size:0.82rem;color:var(--text-muted);">🎓 MU students: one free ticket with valid MU ID — box office or phone only, not online</div>`;

    // Game score summary for past sports events. We store the score as "4-2"
    // (our-team first when home, their-team first when away — inherited from
    // the scraper's parse). Pair that with the opponent extracted from the
    // title to build a human-readable summary line. Inning-by-inning box
    // scores aren't in our data pipeline; the recap URL points at MaxPreps
    // (PM) or MU Athletics (MU) where the full box score is published.
    let scoreSummary = '';
    let scoreBox = null;   // (url, cta) => html, set with a posted final; re-run WITH the recap url at the source-link site (2026-11-25)
    if (isSport && e.gameResult && e.gameScore) {
        const ourTeam = tags.includes('MU') ? 'Millersville' : tags.includes('PM') ? 'Penn Manor' : 'Home';
        // Extract opponent from title: "Softball vs Holy Family" → "Holy Family"
        const oppMatch = (e.title || '').match(/\s(?:vs\.?|@|at)\s+(.+?)(?:\s+(?:-|·|–).*)?$/i);
        const opponent = oppMatch ? oppMatch[1].trim() : '';
        const [n1, n2] = e.gameScore.split('-').map(s => s.trim());
        // When we won, our score is the higher number; when we lost, ours is lower.
        // Tie: either order works — use home-first convention.
        let ourScore, theirScore;
        if (e.gameResult === 'W') {
            ourScore = Math.max(+n1, +n2); theirScore = Math.min(+n1, +n2);
        } else if (e.gameResult === 'L') {
            ourScore = Math.min(+n1, +n2); theirScore = Math.max(+n1, +n2);
        } else {
            ourScore = n1; theirScore = n2;
        }
        const resultLabel = 'Final'
            + (e.scoreSource === 'fan' ? (e.fanStatus === 'verified' ? ' · verified' : ' · fan-reported') : '');   // fan scores (2026-11-11)
        const resultWord = e.gameResult === 'W' ? 'Win' : e.gameResult === 'L' ? 'Loss' : e.gameResult === 'T' ? 'Tie' : '';
        const resultColor = e.gameResult === 'W' ? '#15803d' : e.gameResult === 'L' ? '#b91c1c' : '#6b7280';
        // SCORE BLOCK (2026-11-25): a two-row scoreboard, the winner in bold. When the game has
        // a recap / details link the WHOLE block is that link and says so ("Recap & box score ›")
        // — the separate Game Recap button is gone. Built as a closure because the url is only
        // known further down (infoUrl); the left-edge result stripe is retired with it.
        const usTop = +ourScore >= +theirScore, themTop = +theirScore >= +ourScore;
        const rowCss = top => 'display:flex;justify-content:space-between;gap:12px;font-size:1rem;' + (top ? 'font-weight:800;color:var(--text);' : 'font-weight:500;color:var(--text-muted);');
        scoreBox = (url, cta) => {
            const tag = url ? 'a' : 'div';
            return `<${tag}${url ? ` href="${escHtml(url)}" target="_blank" rel="noopener"` : ''} class="ev-score-box" style="margin-top:12px;display:flex;flex-direction:column;gap:4px;padding:10px 12px;background:var(--bg);border:1px solid var(--border);border-radius:10px;text-decoration:none;color:inherit;">`
                + `<span style="display:flex;justify-content:space-between;align-items:center;gap:12px;"><span style="font-size:0.72rem;text-transform:uppercase;letter-spacing:0.04em;color:var(--text-muted);font-weight:700;">${resultLabel}</span>${resultWord ? `<span style="font-size:0.76rem;font-weight:800;color:${resultColor};">${resultWord}</span>` : ''}</span>`
                + (opponent
                    ? `<span style="${rowCss(usTop)}"><span>${ourTeam}</span><span>${escHtml(ourScore)}</span></span><span style="${rowCss(themTop)}"><span>${escHtml(opponent)}</span><span>${escHtml(theirScore)}</span></span>`
                    : `<span style="${rowCss(true)}"><span>${ourTeam}</span><span>${escHtml(ourScore)} – ${escHtml(theirScore)}</span></span>`)
                + (url ? `<span style="align-self:flex-end;margin-top:2px;font-size:0.8rem;font-weight:700;color:var(--navy);">${cta} ›</span>` : '')
                + `</${tag}>`;
        };
        scoreSummary = scoreBox('', '');
    } else if (isSport && e.placement) {
        // Tournament placement (2026-12-07): same box as a final score, one line, and the
        // whole box links to the tournament's team results when the source gives a link.
        const plUrl = /^https:\/\//.test(e.placementLink || '') ? e.placementLink : '';
        const plTag = plUrl ? 'a' : 'div';
        scoreSummary = `<${plTag}${plUrl ? ` href="${escHtml(plUrl)}" target="_blank" rel="noopener"` : ''} class="ev-score-box" style="margin-top:12px;display:flex;flex-direction:column;gap:4px;padding:10px 12px;background:var(--bg);border:1px solid var(--border);border-radius:10px;text-decoration:none;color:inherit;">`
            + `<span style="font-size:0.72rem;text-transform:uppercase;letter-spacing:0.04em;color:var(--text-muted);font-weight:700;">Team finish</span>`
            + `<span style="display:flex;justify-content:space-between;gap:12px;font-size:1rem;font-weight:800;color:var(--text);"><span>${escHtml(e.placementEvent || 'Tournament')}</span><span style="white-space:nowrap;">${escHtml(e.placement)}</span></span>`
            + (plUrl ? `<span style="align-self:flex-end;margin-top:2px;font-size:0.8rem;font-weight:700;color:var(--navy);">Team results ›</span>` : '')
            + `</${plTag}>`;
    }

    // Inline linescore (box score). Rendered only when the scraper populated
    // event.periodScores. Structure: { labels: [...], home: {team, values},
    // away: {team, values}, ourTeamSide: 'home'|'away' }. ourTeamSide tells us
    // which row to visually emphasize (the "home team" in box-score parlance
    // is the school hosting, not necessarily the MU/PM team we're tracking).
    let linescoreBlock = '';
    if (isSport && e.periodScores && Array.isArray(e.periodScores.labels) && e.periodScores.home && e.periodScores.away) {
        const ps = e.periodScores;
        const rowHtml = (side, data) => {
            const isOur = side === ps.ourTeamSide;
            const rowStyle = isOur
                ? 'background:var(--gold-soft);font-weight:700;'
                : '';
            const teamName = (data.team || '').replace(/</g, '&lt;');
            const cells = (data.values || []).map((v, i) => {
                // Last three columns (R/H/E for baseball, or total for other
                // sports) get bold emphasis as summary values.
                const isTotal = i >= ps.labels.length - 3;
                const cellStyle = isTotal ? 'font-weight:700;border-left:1px solid var(--border);' : '';
                return `<td style="padding:4px 8px;text-align:center;${cellStyle}">${v}</td>`;
            }).join('');
            return `<tr style="${rowStyle}"><td style="padding:4px 8px;font-weight:600;">${teamName}</td>${cells}</tr>`;
        };
        const headerCells = ps.labels.map((lbl, i) => {
            const isTotal = i >= ps.labels.length - 3;
            const cellStyle = isTotal ? 'font-weight:800;border-left:1px solid var(--border);' : '';
            return `<th style="padding:4px 8px;text-align:center;font-size:0.72rem;color:var(--text-muted);${cellStyle}">${lbl}</th>`;
        }).join('');
        linescoreBlock = `<div style="margin-top:12px;overflow-x:auto;">
            <div style="font-size:0.72rem;text-transform:uppercase;letter-spacing:0.04em;color:var(--text-muted);font-weight:700;margin-bottom:4px;">Box Score</div>
            <table style="border-collapse:collapse;font-size:0.85rem;min-width:100%;border:1px solid var(--border);border-radius:var(--radius-sm);overflow:hidden;">
                <thead style="background:var(--bg);">
                    <tr><th style="padding:4px 8px;text-align:left;"></th>${headerCells}</tr>
                </thead>
                <tbody>
                    ${rowHtml('away', ps.away)}
                    ${rowHtml('home', ps.home)}
                </tbody>
            </table>
        </div>`;
    }

    // Action buttons
    let actions = '';
    if ((isRegistrationEvent(e) || isProgramSignup(e)) && getRegisterUrl(e)) {
        // Registration event → "Register Now" (signup page), not "Buy Tickets"
        // — EXCEPT ticket packages (2026-08-06), where a purchase is exactly
        // what it is: the label flips to "🎟 Buy Tickets", link unchanged.
        actions += `<a href="${escHtml(getRegisterUrl(e))}" target="_blank" rel="noopener" class="btn btn-sm btn-ticket" style="text-decoration:none;">${isTicketPackage(e) ? '🎟 Buy Tickets' : '📝 Register Now'}</a>`;
    } else if (e.ticketLink && eventHasConcluded(e)) {
        // Concluded (2026-11-25, Adam): no Buy / Guest / Free Tickets or sold-out button
        // on an event that is over. Replay, Recap, Directions and the source link below
        // are unaffected.
    } else if (e.ticketLink && e.ticketStatus) {
        // Sold out / at capacity (2026-09-21): honest label, STILL LINKS — the etix
        // page is the proof and lists the venue's other events.
        actions += `<a href="${e.ticketLink}" target="_blank" rel="noopener" class="btn btn-sm btn-outline" style="text-decoration:none;">🎟️ ${escHtml(e.ticketStatus)} ↗</a>`;
    } else if (e.ticketLink && !eventIsFree(e) && isStudentFreeGateGame(e)) {
        // Confirmed Marauder + home varsity game (twin of the card branch):
        // the gate is free with an ID, so the purchase link is demoted to a
        // guest-ticket link rather than the headline CTA.
        actions += `<span class="btn btn-sm btn-outline" style="cursor:default;">🎓 Free w/ MU ID at gate</span>`;
        actions += `<a href="${e.ticketLink}" target="_blank" class="btn btn-sm btn-outline" style="text-decoration:none;">🎟️ Guest Tickets</a>`;
    } else if (e.ticketLink && !eventIsFree(e)) {
        // Paid/ticketed only. A free event never shows "Buy Tickets" — its link is
        // an info page, surfaced as "More Info" via the source button below.
        actions += `<a href="${e.ticketLink}" target="_blank" class="btn btn-sm btn-ticket" style="text-decoration:none;">🎟️ Buy Tickets</a>`;
    } else if (e.ticketLink && e.freeTicket) {
        // Free admission, ticket still required (Ware film series, 2026-09-16):
        // same green CTA, honest label — "Buy" was scaring people off a $0 show.
        actions += `<a href="${e.ticketLink}" target="_blank" class="btn btn-sm btn-ticket" style="text-decoration:none;">🎟️ Free Tickets</a>`;
    }
    // Live state hoisted out of the stream block (2026-09-20) so the Live Stats
    // button below can share it. Same stream-gated rule as spIsLiveNow.
    const streamD = new Date(e.date);
    const streamEnd = getEventEndTime(e) || new Date(streamD.getTime() + 3*60*60*1000);
    const streamNow = new Date();
    const isLiveNow = isSport && !!e.streamLink && streamD <= streamNow && streamNow <= streamEnd && !e.gameResult && !multiDay;
    if (e.streamLink) {
        // State-aware label — same three cases as the card buttons. Clarifies
        // that a future streamLink is a scheduled broadcast, not something
        // you can tune into right now.
        let streamLabel;
        if (isLiveNow) streamLabel = '🔴 Watch Live';
        else if (e.gameResult) streamLabel = '📺 Replay';
        else streamLabel = '📺 Live Stream';
        actions += `<a href="${e.streamLink}" target="_blank" class="btn btn-sm btn-outline" style="text-decoration:none;">${streamLabel}</a>`;
    }
    // Hudl highlight clip (2026-12-11): opens Hudl.
    if (isSport && spIsHudlUrl(e.highlightLink)) {
        const clipLen = spFmtClipLen(e.highlightDur);
        actions += `<a href="${escHtml(e.highlightLink)}" target="_blank" rel="noopener" class="btn btn-sm btn-outline" style="text-decoration:none;">▶ Highlights${clipLen ? ' (' + clipLen + ')' : ''}</a>`;
    }
    // Live scoreboard line (2026-09-20, Step 2): proxy snapshot, day-gated, MU games only.
    // 2026-11-25: rendered in the SCORE slot under the where line (was atop the action row),
    // and dropped once the posted final (scoreSummary) is there to say it instead.
    const liveTxt = isSport && typeof spLiveScoreText === 'function' ? spLiveScoreText(e) : null;
    let liveBlock = '';
    if (liveTxt && !scoreSummary) {
        const s = liveTxt.s;
        const teamLine = `${escHtml(s.away.name.toUpperCase())} ${s.away.score} — ${escHtml(s.home.name.toUpperCase())} ${s.home.score}`;
        const stateTxt = liveTxt.live ? `🔴 LIVE · ${escHtml(liveTxt.status)}` : `Final${liveTxt.letter ? ' (' + liveTxt.letter + ')' : ''}`;
        liveBlock = `<div style="margin-top:12px;display:flex;justify-content:space-between;align-items:center;gap:8px;padding:8px 12px;border:1px solid var(--border);border-radius:10px;background:var(--bg);font-size:0.85rem;font-weight:700;"><span>${teamLine}</span><span style="color:${liveTxt.live ? '#dc2626' : 'var(--text-muted)'};white-space:nowrap;">${stateTxt}</span></div>`;
    }
    // Sidearm Live Stats (2026-09-20, #3 step 1): liveStatsLink is a display field
    // stamped by scrape.js on unscored MU games; shown ONLY while the game is live.
    if (isLiveNow && e.liveStatsLink) {
        actions += `<a href="${escHtml(e.liveStatsLink)}" target="_blank" rel="noopener" class="btn btn-sm btn-outline" style="text-decoration:none;">📊 Live Stats</a>`;
    }
    // Fan score reports (2026-11-11): a finished, unscored PM-varsity / MU-club game offers the
    // picker sheet (sports block). Same key fan-scores.json is written under.
    if (typeof spCanReport === 'function' && spCanReport(e)) {
        actions += `<button type="button" class="btn btn-sm btn-outline" onclick="spOpenScoreReport(${spKeyAttr(getEventKey(e))})">📝 Report the score</button>`;
    }
    // TEAM BAR (2026-09-21; replaces the 2026-09-20 team BUTTON): any PM/MU varsity
    // game gets a tappable bar under the location line — glyph, "Marauders <Team>",
    // record strip, next game, › — that closes the modal and force-enters the
    // team view (spGoTeam). Rendered into the header below, not the action row.
    const teamInfo = isSport && typeof spTeamInfo === 'function' ? spTeamInfo(e) : null;
    let teamBar = '';
    if (teamInfo && teamInfo.level !== 'clubs') {
        const school = teamInfo.level === 'pm' ? 'Comets' : 'Marauders';
        const lblJs = teamInfo.label.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/"/g, '&quot;');
        const pool = spTeamGamesFor(teamInfo.label, teamInfo.level);
        const rec = spTeamRecord(pool);
        const hasRecord = teamInfo.sportTag && SP_NO_RECORD_SPORTS.indexOf(teamInfo.sportTag) === -1 && rec.played > 0;
        const thisKey = getEventKey(e), nowMs = Date.now();
        let next = pool.find(g => new Date(g.date).getTime() >= nowMs && !spIsScored(g) && getEventKey(g) !== thisKey);
        if (next) {   // season gap (2026-11-04): same 45-day rule as spSplitSeasonGap
            const played = pool.filter(g => new Date(g.date).getTime() < nowMs && (spIsScored(g) || spGameEnded(g))).map(g => new Date(g.date).getTime());
            if (played.length && new Date(next.date).getTime() - Math.max(...played) > SP_SEASON_GAP_MS) next = null;
        }
        const recTxt = hasRecord ? `${spFmtRec(rec.w, rec.l, rec.t)}${rec.streak ? ' · ' + rec.streak : ''}` : '';   // 2026-11-25: the Home / Away split lives on the team page
        let nextTxt = '';
        if (next) {
            const m = spParseMatchup(next), d = new Date(next.date);
            nextTxt = `Next: ${d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })}${m.opp ? ` ${spIsHome(next) ? 'vs' : '@'} ${m.opp}` : ''}`;
        }
        teamBar = `<a href="#" class="ev-team-bar" aria-label="Open ${escHtml(school + ' ' + teamInfo.label)} team page" onclick="event.preventDefault();window.destroyEventDetailsMiniMap();this.closest('.event-details-overlay').remove();spGoTeam('${lblJs}','${teamInfo.level}')">`
            + `<span class="ev-team-glyph" aria-hidden="true">${teamInfo.icon}</span>`
            + `<span class="ev-team-txt"><span class="ev-team-name">${escHtml(school + ' ' + teamInfo.label)}</span>`
            + (recTxt ? `<span class="ev-team-sub">${escHtml(recTxt)}</span>` : '')
            + (nextTxt ? `<span class="ev-team-sub">${escHtml(nextTxt)}</span>` : '')
            + `</span><span class="ev-team-cta">Team page ›</span></a>`;
    }
    // 2026-11-25: the bar renders at the BOTTOM edge of the sheet (was under the location
    // line) and says where it goes. Everything that is not a varsity game gets the same bar
    // for its place / club / feed → /events?f=… (evPageBarFor; fail-closed). ctx.tag is the
    // tag pill that bar makes redundant, dropped from the chips like the sport tag is.
    const ctx = (!teamBar && typeof evPageBarFor === 'function') ? evPageBarFor(e) : null;
    const bottomBar = teamBar || (ctx ? ctx.html : '');
    const shownTags = teamBar ? displayTags.filter(t => t !== relabelForTownie(teamInfo.sportTag))
        : (ctx && ctx.tag) ? displayTags.filter(t => t !== relabelForTownie(ctx.tag))
        : displayTags;
    // Modal title: sport games use the row's short form ("Volleyball vs Felician") —
    // the team bar carries the school, so the long feed title is redundant.
    const modalTitle = teamBar
        ? cleanSportTitle((e.title || '').replace(/^Millersville University\s+/i, '').replace(/ - (Girls|Boys)\s+(vs |@ )/i, ' $2'), tags)
        : (e.title || 'Event');
    // Add to Calendar / Share / Directions RETIRED from the event modal
    // 2026-08-07 (declutter, Adam); the owed mini locator map SHIPPED in the
    // same arc -- see the miniMapSlot/closeBtn block below, keyed off the
    // linkEventsToPlaces ev._venuePlace stamp. Core CTA + View Source remain.
    // (The dead modalCardKey const -- the retired calendar button's key
    // plumbing -- was removed with the map patch.)
    // 🧭 Directions RESTORED same-day (2026-08-07) in coords-anchored form --
    // see the hasVenueCoords append in the mini-map block below. It renders
    // exactly when the map does, so it can never target a text-query guess
    // the way the retired button could. Calendar/Share stay retired.
    // Source link labeling: for past sports games, promote it to "Game Recap
    // & Box Score" since the target URL is the MaxPreps/MU Athletics recap
    // page where inning/quarter box scores and recap articles live. Other
    // contexts keep the generic "View Source" label. Skip it entirely for a
    // registration event whose source IS the signup page — "Register Now"
    // already links there, so a second button to the same URL is just noise.
    // Info/source link. For a free event, fall back to its ticketLink (an info
    // page, not a purchase) so the link still surfaces, and label it "More Info"
    // rather than the generic "View Source".
    // 2026-12-23 (Adam): a Borough meeting whose agenda the Borough has posted carries agendaLink
    // (scripts/scrape.js, Borough block) -- the agenda PDF itself, or the Borough's post when no PDF was found.
    if (e.agendaLink && /^https:\/\/millersvilleborough\.org\//i.test(e.agendaLink)) actions += `<a href="${escHtml(e.agendaLink)}" target="_blank" rel="noopener" class="btn btn-sm btn-outline" style="text-decoration:none;">📄 Agenda${/\.pdf$/i.test(e.agendaLink) ? ' (PDF)' : ''}</a>`;
    const infoUrl = e.sourceLink || (eventIsFree(e) && !e.freeTicket ? e.ticketLink : '');   // freeTicket: the link is already the CTA above
    const regDupesSource = (isRegistrationEvent(e) || isProgramSignup(e)) && infoUrl && infoUrl === getRegisterUrl(e);
    if (infoUrl && !regDupesSource) {
        const isPastGame = isSport && e.gameResult && e.gameScore;
        const isMUSport = isSport && tags.includes('MU');
        let srcLabel;
        // (Past-game labels moved onto the score block 2026-11-25 — scoreBox.)
        if (eventIsFree(e) && !isSport) srcLabel = 'ℹ️ More Info';
		else if (isMUSport && !e.ticketLink && /millersvilleathletics\.com/i.test(infoUrl)) srcLabel = '🎟️ View on MU Athletics';
        else srcLabel = '🔗 View Source';
        // Past game (2026-11-25): the score block IS the link — no second button.
        if (isPastGame && scoreBox) scoreSummary = scoreBox(infoUrl, /millersvilleathletics\.com\/news\//i.test(infoUrl) ? 'Recap &amp; box score' : 'Game details');
        else actions += `<a href="${infoUrl}" target="_blank" class="btn btn-sm btn-outline" style="text-decoration:none;">${srcLabel}</a>`;
    }

    // Mini locator map (the 2026-08-07 declutter's owed follow-up): the
    // rail-popup pattern atop the modal, keyed off the linkEventsToPlaces
    // ev._venuePlace stamp (tier-agnostic, stamped pre-gate, so PAST events'
    // modals resolve too). Strictly fail-closed: no stamp / no allPlaces
    // match / non-numeric coords => empty slot + the original ✕, and the
    // modal renders byte-identical to the pre-map version. Number.isFinite
    // (no coercion) is deliberately stricter than the rail's isFinite --
    // "numeric lat/lng" means numbers, not numeric strings.
    const venuePlace = e._venuePlace ? (allPlaces || []).find(p => placeSlug(p) === e._venuePlace) : null;
    const hasVenueCoords = !!(venuePlace && Number.isFinite(venuePlace.lat) && Number.isFinite(venuePlace.lng));

    // 🧭 Directions (2026-08-07, same-day follow-up to the declutter): appended
    // to the actions row ONLY when the mini map renders -- coords-anchored, so
    // unlike the retired button it never falls back to a text-query guess.
    // Destination is raw "lat,lng" ALWAYS (2026-08-25: the "name, address"
    // form let Google bait to same-named listings elsewhere -- The Backyard
    // report; unlisted/generic names lose the address fight). placesMapPopup
    // and the home popup flipped the same day. Appended AFTER the
    // source/info button (contextual affordances sit last), and it alone can
    // materialize the actions row for an otherwise-linkless event.
    if (hasVenueCoords){
        const destQ = encodeURIComponent(venuePlace.lat + ',' + venuePlace.lng);
        // 2026-11-25: Directions rides the WHERE line (right end) instead of the action row —
        // map, place and the way there read as one group. Still rendered ONLY with the map,
        // still raw "lat,lng" (the comment above stands).
        locBlock = `<div style="margin-top:10px;display:flex;justify-content:space-between;align-items:baseline;gap:12px;font-size:0.88rem;color:var(--text-muted);"><span>${locText}</span><a href="https://www.google.com/maps/dir/?api=1&destination=${destQ}" target="_blank" rel="noopener" style="flex-shrink:0;padding:2px 0 2px 8px;font-weight:700;color:var(--navy);text-decoration:none;white-space:nowrap;">Directions ›</a></div>`;
    }

    // Slot bleeds edge-to-edge past the modal's 24px padding (negative
    // margins -- inline styles only, Hard Rule 2) with top corners matching
    // the modal radius; gold-soft "Loading map…" placeholder until tiles
    // land, exactly like the rail popup's slot.
    const miniMapSlot = hasVenueCoords
        ? `<div id="event-details-mini-map" style="height:180px;margin:-24px -24px 14px;border-radius:var(--radius) var(--radius) 0 0;background:var(--gold-soft);display:flex;align-items:center;justify-content:center;color:var(--text-muted);font-size:0.8rem;">Loading map…</div>`
        : '';
    // ✕ over map tiles needs the rail popup's treatment (translucent navy
    // circle, z-index above Leaflet's panes -- they'd otherwise paint over a
    // z-index:auto button). No map => the original button, byte-identical.
    const closeBtn = hasVenueCoords
        ? `<button onclick="window.destroyEventDetailsMiniMap();this.closest('.event-details-overlay').remove()" aria-label="Close" style="position:absolute;top:8px;right:8px;z-index:1001;width:32px;height:32px;border-radius:50%;border:none;background:rgba(20,32,58,0.75);color:#fff;font-size:1.05rem;line-height:1;cursor:pointer;">×</button>`
        : `<button onclick="this.closest('.event-details-overlay').remove()" style="position:absolute;top:12px;right:12px;background:none;border:none;font-size:1.2rem;cursor:pointer;color:var(--text-muted);padding:4px 8px;">✕</button>`;

    // Build modal
    const overlay = document.createElement('div');
    overlay.className = 'event-details-overlay';
    overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.5);z-index:9998;display:flex;align-items:flex-start;justify-content:center;padding:40px 16px 16px;overflow-y:auto;';
    overlay.onclick = ev => { if (ev.target === overlay) { window.destroyEventDetailsMiniMap(); overlay.remove(); } };

    const modal = document.createElement('div');
    modal.style.cssText = 'background:var(--surface);border-radius:var(--radius);max-width:540px;width:100%;padding:24px;position:relative;box-shadow:0 10px 40px rgba(0,0,0,0.2);';
    modal.innerHTML = `
        ${miniMapSlot}
        ${closeBtn}
        <h2 style="margin:0 0 8px;font-size:1.25rem;color:var(--navy);line-height:1.3;padding-right:24px;">${escHtml(modalTitle)}</h2>
        <div style="font-size:0.92rem;color:var(--text);font-weight:600;">📅 ${dateStr}${timeStr ? ' · ' + timeStr : ''}</div>
        ${roundBlock}
        ${locBlock}
        ${ticketInfoBlock}
        ${scoreSummary || liveBlock}
        ${tournBlock}
        ${linescoreBlock}
        ${perks ? `<div class="modal-perks">${perks}</div>` : ''}
        ${badges ? `<div style="margin-top:10px;display:flex;flex-wrap:wrap;gap:4px;">${badges}</div>` : ''}
        ${shownTags.length ? `<div style="margin-top:8px;display:flex;flex-wrap:wrap;gap:4px;">${shownTags.map(t => `<span class="card-tag">${t}</span>`).join('')}</div>` : ''}
        ${descBlock}
        ${actions ? `<div style="margin-top:16px;display:flex;flex-wrap:wrap;gap:8px;">${actions}</div>` : ''}
        ${bottomBar}
    `;
    overlay.appendChild(modal);
    document.body.appendChild(overlay);

    if (hasVenueCoords){
        // Closure-captured node, NOT getElementById: if a second modal opens
        // before this one's vendor assets resolve, an id lookup could grab
        // the NEW modal's slot and double-init it -- the captured node can
        // only ever be this modal's own.
        const mapEl = modal.querySelector('#event-details-mini-map');
        placesMapAssetsLoad().then(() => {
            if (!mapEl || !document.body.contains(mapEl)) return;   // modal closed before assets resolved
            mapEl.textContent = '';
            // Static locator map: every interaction off. NB config key is
            // PLACES_MAP_CFG.bounds; maxBounds is only the Leaflet OPTION
            // name (the 2026-07-09 lesson).
            eventDetailsMiniMap = L.map(mapEl, {
                center: [venuePlace.lat, venuePlace.lng], zoom: 16,
                minZoom: PLACES_MAP_CFG.minZoom, maxZoom: PLACES_MAP_CFG.maxZoom,
                maxBounds: PLACES_MAP_CFG.bounds,
                zoomControl: false, attributionControl: true,
                dragging: false, scrollWheelZoom: false, touchZoom: false,
                doubleClickZoom: false, boxZoom: false, keyboard: false
            });
            eventDetailsMiniMap.attributionControl.setPrefix(false);
            protomapsL.leafletLayer({
                url: PLACES_MAP_CFG.pmtiles, flavor: 'light', lang: 'en',
                attribution: '© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>'
            }).addTo(eventDetailsMiniMap);
            // Glyph/color mirror BOTH existing pin sites: slug override ->
            // category default -> 📍; campus rows ride services.json
            // (placeType 'service') so they get the main map's service green.
            const glyph = PLACE_PIN_OVERRIDES[placeSlug(venuePlace)] || MAP_PIN_ICONS[venuePlace.category] || '📍';
            const color = MAP_PIN_COLORS[(venuePlace.placeType==='food') ? 'food' : (venuePlace.category==='Cupboard' ? 'cupboard' : 'service')] || '#14203a';
            L.marker([venuePlace.lat, venuePlace.lng], { interactive: false, icon: L.divIcon({ className: '', html: `<div class="map-pin" style="border-color:${color}">${glyph}</div>`, iconSize: [30,30], iconAnchor: [15,15] }) }).addTo(eventDetailsMiniMap);
            setTimeout(()=>{ if (eventDetailsMiniMap) eventDetailsMiniMap.invalidateSize(); }, 60);   // size after modal layout settles; bump if a slow phone shows blank tiles
        }).catch(err => {
            if (mapEl) mapEl.style.display = 'none';   // vendor assets unavailable -- details still show
            console.warn('Event mini map unavailable:', err && err.message);
        });
    }
};

/* ==================== HOME SPECIALS ==================== */
async function loadHomeSpecials(){
    try {
        const specials = await fetch('specials.json').then(r=>r.json());
        // specials.json is keyed by DIRECTORY PLACE SLUG (see scrape.js
        // assembly); each entry carries its display `name`. VFW is overridden
        // from vfw.json (the single source maintained by the Cowork task) via
        // the same helper the Map page uses, so the two can never disagree.
        try {
            const vfw = await fetch('vfw.json').then(r=>r.json());
            const vfwEntry = vfwSpecialsEntryFromJson(vfw);
            if (vfwEntry) specials['vfw-post-7294'] = vfwEntry;
        } catch(e){ /* vfw.json optional — fall back to specials.json if present */ }
        const dayName = new Date().toLocaleDateString('en-US',{weekday:'long'});
        const container = document.getElementById('home-specials');
        let cards = [];

        // Campus Cupboard — marauder-only resource (free grocery store inside
        // the HUB for MU students). Year-round, with auto-switching hours
        // between academic-year (M-F 8am-8pm) and summer (M-F 9am-1pm).
        // Summer pause is approximate — May 11 to Aug 24 — same window as
        // HUB meal events. Card always shown to marauders, never to townies.
        if (viewerIsMarauder()) {   // default-marauder (2026-08-24): undecided viewers see the Cupboard — trio-flip with the modal guard + cupboardTodayVisible (the guards can't disagree)
            const cupboardItems = buildCampusCupboardItems(dayName);
            if (cupboardItems) {
                cards.push(`<div class="home-special-card" data-spslug="campus-cupboard" role="button" tabindex="0" aria-label="Details for Campus Cupboard" style="cursor:pointer;"><h3 class="home-special-name">🛒 Campus Cupboard</h3><p class="home-special-note">Free grocery store for MU students — inside The HUB</p>${cupboardItems.map(i=>`<p class="home-special-item">• ${i}</p>`).join('')}<p class="home-special-item" style="margin-top:8px;font-size:0.7rem;color:var(--text-muted);">Tap for map &amp; details →</p></div>`);
            }
        }

        for (const [slug, sp] of Object.entries(specials)) {
            // Audience-targeted specials — symmetric with the directory's
            // placeAudienceVisible vocabulary: 'locals' hides from marauders
            // (VFW is members-only/local), 'marauders' would hide from
            // townies/unset. Everything else shows to everyone.
            if (sp.audience === 'locals' && viewerIsMarauder()) continue;      // default-marauder (2026-08-24): unset skips locals-audience specials…
            if (sp.audience === 'marauders' && !viewerIsMarauder()) continue;   // …and sees marauders-audience ones

            // Single source of truth — the same accumulation that drives the
            // Map page cards and the Today lens (closed days, day-only tags,
            // daily + recurring + weekly) so the rail can never disagree.
            const items = placesSpecialsItemsFor(sp, dayName);

            if(items.length > 0){
                const note = sp.note || '';
                // Grocery (John Herr's): COMPACT tile (2026-08-10) — its long
                // wrapped deal lines made it the rail's tallest card, and the
                // equal-height rail stretched EVERY tile to match (dead space
                // for visitors who never scroll right). One deal-count line;
                // browsing is unchanged one tap away (rail popup full list →
                // "All deals" circular modal). Non-grocery tiles keep the
                // 2026-08-06 5-item cap + "+N more" hint byte-identically.
                const isGroceryTile = !!(sp.rawDeals && sp.rawDeals.length);
                const tileBody = isGroceryTile
                    ? `<p class="home-special-item">🏷️ ${sp.rawDeals.length} weekly deals this week</p>`
                    : items.slice(0, 5).map(i=>`<p class="home-special-item">• ${i}</p>`).join('');
                const tileHint = isGroceryTile ? 'Tap for full list →'
                    : (items.length > 5 ? `+${items.length - 5} more — tap for full list →` : 'Tap for map &amp; details →');
                cards.push(`<div class="home-special-card" data-spslug="${slug}" role="button" tabindex="0" aria-label="Details for ${sp.name || slug}" style="cursor:pointer;"><h3 class="home-special-name">${sp.name || slug}</h3><p class="home-special-note">${note}</p>${tileBody}<p class="home-special-item" style="margin-top:8px;font-size:0.7rem;color:var(--text-muted);">${tileHint}</p></div>`);
            }
        }
        container.innerHTML = cards.length > 0 ? cards.join('') : '<p class="home-empty">No specials today</p>';
    } catch(e) { document.getElementById('home-specials').innerHTML = '<p class="home-empty">No specials today</p>'; }
}

// ---- Home-rail specials popup (2026-07-14) ---------------------------------
// Tap a rail card -> modal card: mini locator map (same self-hosted Leaflet/
// PMTiles stack as /map -- placesMapAssetsLoad is shared and idempotent, so
// vendor assets load once whichever surface asks first), the directory row's
// details, today's items, and Directions / Website buttons. The item list
// comes from placesSpecialsItems -- the single source of truth -- so the 21+
// gate, closed days, and day-only tags apply here identically (a second
// inline accumulation would silently bypass the gate).
// The mini map is its OWN Leaflet instance (one container can't live in two
// maps), created per open and .remove()'d on close -- placesMap is untouched
// and the /map page's lazy init path is unaffected. Degradations, all silent:
// no directory match for the slug -> details-only popup (no map/buttons);
// place without lat/lng (geocoding is fail-closed) -> no map slot; vendor
// assets unreachable (offline first visit) -> map slot hides, details stay.
let homeSpecialMiniMap = null;

function homeSpecialPopupEsc(e){ if (e.key === 'Escape') window.closeHomeSpecialPopup(); }

window.closeHomeSpecialPopup = function(){
    if (homeSpecialMiniMap){ try { homeSpecialMiniMap.remove(); } catch(e){} homeSpecialMiniMap = null; }
    const ov = document.getElementById('home-special-popup-overlay');
    if (ov) ov.remove();
    document.removeEventListener('keydown', homeSpecialPopupEsc);
};

window.openHomeSpecialPopup = function(slug){
    window.closeHomeSpecialPopup();   // never two at once
    const dayName = new Date().toLocaleDateString('en-US',{weekday:'long'});
    let sp = (window._placesSpecials || {})[slug];
    // Directory row (address / link / coords / category). May be missing --
    // an unmatched specials slug (the specials-match drift case) degrades to
    // a details-only popup, never a throw.
    let place = (allPlaces || []).find(p => placeSlug(p) === slug) || null;
    let items = sp ? placesSpecialsItems(slug, dayName) : [];   // single source of truth (21+ gate lives inside)
    // Campus Cupboard -- synthesized: it lives outside allPlaces AND
    // _placesSpecials (window._cupboard + sheet-driven hours, per the
    // buildCampusCupboardCard static-info convention -- address/link
    // hardcoded there too). Marauder-only and closed-day-hidden exactly
    // like the rail card that opens this, so the guards can't disagree.
    if (slug === 'campus-cupboard'){
        const cb = window._cupboard, cbItems = buildCampusCupboardItems(dayName);
        if (!cb || !cbItems || !viewerIsMarauder()) return;   // trio-flip (default-marauder, 2026-08-24)
        sp = { name: '🛒 Campus Cupboard', eligibility: 'Inside The HUB · MU students only' };
        place = { ...cb, name: 'Campus Cupboard', category: 'Cupboard', placeType: 'cupboard',
                  address: cb.address || '121 N George St, Millersville, PA 17551',
                  link: cb.link || 'https://www.hubmu.org/free-groceries' };
        // hours/summerHours/breakClosed ride the ...cb spread — the Patch-K
        // placeHoursDetailsHtml line below resolves them via placeEffectiveHours.
        items = ['Free groceries — ' + cbItems[1]];   // standard Today's-Specials list; cbItems[0] hours line stays dropped — the 🕐 table carries hours (gold blurb retired 2026-07-22)
    }
    if (!sp) return;
    const hasCoords = !!(place && isFinite(place.lat) && isFinite(place.lng));
    const evToday = place ? placeEventsToday(place) : [];
    const q = place ? encodeURIComponent(hasCoords ? (place.lat + ',' + place.lng) : (place.name + ', ' + place.address)) : '';

    const ov = document.createElement('div');
    ov.id = 'home-special-popup-overlay';
    ov.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.6);z-index:10000;display:flex;align-items:center;justify-content:center;padding:16px;';
    const box = document.createElement('div');
    box.style.cssText = 'background:var(--surface);border-radius:var(--radius);max-width:420px;width:100%;max-height:90vh;overflow-y:auto;box-shadow:0 12px 44px rgba(0,0,0,0.28);position:relative;';

    let html = '';
    if (hasCoords) html += `<div id="home-special-mini-map" style="height:180px;border-radius:var(--radius) var(--radius) 0 0;background:var(--gold-soft);display:flex;align-items:center;justify-content:center;color:var(--text-muted);font-size:0.8rem;">Loading map…</div>`;
    html += `<button onclick="closeHomeSpecialPopup()" aria-label="Close" style="position:absolute;top:8px;right:8px;z-index:1001;width:32px;height:32px;border-radius:50%;border:none;background:rgba(20,32,58,0.75);color:#fff;font-size:1.05rem;line-height:1;cursor:pointer;">×</button>`;
    html += `<div style="padding:18px 20px 20px;">`;
    html += `<h3 class="home-special-name" style="font-size:1.1rem;">${sp.name || (place && place.name) || slug}</h3>`;
    const meta = place ? (place.cuisine || place.category || '') : '';
    if (meta) html += `<p style="font-size:0.78rem;color:var(--text-muted);margin:2px 0;">${meta}</p>`;
    if (place && place.address) html += `<p style="font-size:0.78rem;color:var(--text-muted);margin:2px 0;">📍 ${place.address}</p>`;
    // Eligibility line (Cupboard) — audience is already gated to marauders; this
    // is for self-selected/edge viewers + card↔popup consistency, so small + muted.
    if (sp.eligibility) html += `<p style="font-size:0.78rem;color:var(--text-muted);margin:2px 0;">${sp.eligibility}</p>`;
    { const _hd = placeHoursDetailsHtml(place, true); if (_hd) html += `<div style="margin:6px 0 0;">${_hd}</div>`; }
    if (items.length){
        html += `<p style="font-weight:700;font-size:0.85rem;margin:12px 0 4px;color:var(--navy);">Today's Specials (${dayName}):</p>`;
        if (sp.note) html += `<p style="font-size:0.74rem;color:var(--text-muted);font-style:italic;margin:2px 0 6px;">${sp.note}</p>`;
        // 5-then-expand, mirroring the directory card (placeSpecialsSectionHtml).
        html += items.slice(0,5).map(i=>`<p class="home-special-item">• ${i}</p>`).join('');
        if (items.length > 5){
            const moreLabel = `▾ Show ${items.length-5} more`;
            html += `<div id="home-special-more" style="display:none;">${items.slice(5).map(i=>`<p class="home-special-item">• ${i}</p>`).join('')}</div>`
                + `<button type="button" class="btn btn-sm btn-outline" aria-expanded="false" aria-controls="home-special-more" data-more-label="${moreLabel}" style="margin-top:6px;font-size:0.75rem;width:100%;text-align:center;" onclick="window.toggleSignupsMore(this)">${moreLabel}</button>`;
        }
    }
    evToday.slice(0,3).forEach(e => { html += `<p class="home-special-item">📅 ${e.title} · ${formatTime(new Date(e.t))}</p>`; });
    if (evToday.length > 3) html += `<p class="home-special-item" style="color:var(--text-muted);">+${evToday.length-3} more today</p>`;
    const btns = [];
    if (place && place.link) btns.push(`<a href="${place.link}" target="_blank" rel="noopener" class="btn btn-sm btn-outline" style="flex:1;text-align:center;">Website</a>`);
    if (q) btns.push(`<a href="https://www.google.com/maps/dir/?api=1&destination=${q}" target="_blank" rel="noopener" class="btn btn-sm btn-outline" style="flex:1;text-align:center;">Directions</a>`);
    // John Herr's: the full-circular popup already exists -- chain into it
    // instead of duplicating its deal list here.
    if (slug === 'john-herr-s-village-market' && allGroceryDeals.length > 0)
        btns.push(`<button onclick="closeHomeSpecialPopup();showGroceryDeals();" class="btn btn-sm btn-outline" style="flex:1;">All deals</button>`);
    if (btns.length) html += `<div style="display:flex;gap:8px;margin-top:14px;">${btns.join('')}</div>`;
    html += `</div>`;
    box.innerHTML = html;
    ov.appendChild(box);
    document.body.appendChild(ov);
    ov.onclick = e => { if (e.target === ov) window.closeHomeSpecialPopup(); };
    document.addEventListener('keydown', homeSpecialPopupEsc);

    if (hasCoords){
        placesMapAssetsLoad().then(() => {
            const el = document.getElementById('home-special-mini-map');
            if (!el) return;   // popup already closed before assets resolved
            el.textContent = '';
            // Static locator map: every interaction off. NB config key is
            // PLACES_MAP_CFG.bounds; maxBounds is only the Leaflet OPTION name
            // (the 2026-07-09 lesson).
            homeSpecialMiniMap = L.map(el, {
                center: [place.lat, place.lng], zoom: 16,
                minZoom: PLACES_MAP_CFG.minZoom, maxZoom: PLACES_MAP_CFG.maxZoom,
                maxBounds: PLACES_MAP_CFG.bounds,
                zoomControl: false, attributionControl: true,
                dragging: false, scrollWheelZoom: false, touchZoom: false,
                doubleClickZoom: false, boxZoom: false, keyboard: false
            });
            homeSpecialMiniMap.attributionControl.setPrefix(false);
            protomapsL.leafletLayer({
                url: PLACES_MAP_CFG.pmtiles, flavor: 'light', lang: 'en',
                attribution: '© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>'
            }).addTo(homeSpecialMiniMap);
            const glyph = PLACE_PIN_OVERRIDES[placeSlug(place)] || MAP_PIN_ICONS[place.category] || '📍';
            const color = MAP_PIN_COLORS[(place.placeType==='food') ? 'food' : (place.category==='Cupboard' ? 'cupboard' : 'service')] || '#14203a';
            L.marker([place.lat, place.lng], { interactive: false, icon: L.divIcon({ className: '', html: `<div class="map-pin" style="border-color:${color}">${glyph}</div>`, iconSize: [30,30], iconAnchor: [15,15] }) }).addTo(homeSpecialMiniMap);
            setTimeout(()=>{ if (homeSpecialMiniMap) homeSpecialMiniMap.invalidateSize(); }, 60);   // size after modal layout settles
        }).catch(e => {
            const el = document.getElementById('home-special-mini-map');
            if (el) el.style.display = 'none';   // vendor assets unavailable -- details still show
            console.warn('Mini map unavailable:', e && e.message);
        });
    }
};

// One delegated listener on the rail -- attaches once, survives every
// innerHTML re-render (parity with the places/housing card listeners).
// Real links/buttons inside a card win over the popup; Enter/Space fire it
// for keyboard users (cards carry role=button + tabindex=0). The Campus
// Cupboard card carries data-spslug="campus-cupboard", routed to the
// synthesized branch in openHomeSpecialPopup (it lives outside allPlaces
// and _placesSpecials).
(function(){
    const rail = document.getElementById('home-specials');
    if (!rail) return;
    const fire = ev => {
        if (ev.target.closest('a,button')) return;
        const card = ev.target.closest('[data-spslug]');
        if (card){ ev.preventDefault(); window.openHomeSpecialPopup(card.getAttribute('data-spslug')); }
    };
    rail.addEventListener('click', fire);
    rail.addEventListener('keydown', ev => { if (ev.key === 'Enter' || ev.key === ' ') fire(ev); });
})();

// Build a list of items shown on the Campus Cupboard card. Returns null
// when closed today (weekend / break / no sheet data) so the card is hidden
// entirely rather than showing a "closed" message. Open-today + the hours
// line now flow through the SHARED hours path — the Cupboard's sheet row
// carries hours_mon..sun / summer_hours_mon..sun / break_closed and
// placeEffectiveHours() resolves them like every other listing (2026-07-23;
// the hardcoded weekday check + May-11/Aug-25 summer window are retired).
// dayName param retained for call-site compatibility; the open check is
// ET-pinned via the shared helpers (an improvement — dayName was local-TZ).
function buildCampusCupboardItems(dayName) {
    // Sheet control: null = row removed/deactivated → hide entirely.
    // undefined (fetch failed) now ALSO hides — hours come from the sheet,
    // so with no data we make no claim (was: built-in fallback hours).
    const cb = window._cupboard;
    if (!cb) return null;
    const eh = placeEffectiveHours(cb);
    // dayName: resolve the requested weekday (2026-10-07) -- the /food date
    // bar previews Sat/Sun and must see THAT day's hours (closed -> no FREE
    // GROCERIES section). Unknown/absent dayName falls back to today, so the
    // home strip, popup and Places card (all pass today) are unchanged.
    const reqIdx = typeof dayName === 'string'
        ? ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'].indexOf(dayName)
        : -1;
    const dayIdx = reqIdx >= 0 ? reqIdx : hoursNowET().dayIdx;
    const isToday = dayIdx === hoursNowET().dayIdx;
    const todayVal = eh ? eh[HOURS_DAY_KEYS[dayIdx]] : undefined;
    if (!todayVal || todayVal === 'closed') return null;   // closed/unknown that day — hide
    const desc = cb.description
        || 'Fresh produce, dairy, eggs, frozen, canned & dry goods, hygiene products. Bring student ID.';
    return [`Open ${isToday ? 'today' : dayName.slice(0, 3)}: ${hoursFmtRanges(todayVal)}`, desc];
}

// Cupboard visibility predicate -- ONE function shared by the Places-page
// card (renderPlaces), the map pin list (placesMapPinList), and the home
// popup guard, so the mirrored spots can't drift (the placeTodayContent
// pattern). True = student viewer AND open today (per the sheet row's
// hours/summer_hours/break_closed, resolved by placeEffectiveHours through
// buildCampusCupboardItems). Being open IS its "today special", so the
// 🔥 Today lens now INCLUDES it -- and closed days hide the PIN too,
// aligning the old pin/card weekend asymmetry (the pin used to render on
// weekends while the card hid). (2026-07-14)
function cupboardTodayVisible(){
    return viewerIsMarauder() &&   // trio-flip (default-marauder, 2026-08-24)
        !!buildCampusCupboardItems(new Date().toLocaleDateString('en-US',{weekday:'long'}));
}

/* ==================== WEATHER ==================== */
async function loadWeather(){
    try{const data=await(await fetch('weather.json')).json();
    const icon=data.icon||'🌡️';
    // Home page: weather bar (2/3) and MBA spotlight (1/3) as two SEPARATE
    // rounded cards in a flex row — siblings, not nested. The date moved to the
    // events header. renderSpotlight() fills #home-spotlight after this runs;
    // if there's no spotlight to show, the row collapses to weather full-width.
    document.getElementById('home-weather-bar').innerHTML=`<div class="home-top-row">
        <div class="weather-bar" onclick="switchView('weather')" style="cursor:pointer;">
            <div class="weather-bar-left">
                <span class="weather-bar-icon">${icon}</span>
                <span class="weather-bar-temp">${data.temp}°F</span>
                <span class="weather-bar-cond">${data.condition}</span>
            </div>
        </div>
        <div id="home-spotlight" class="home-spotlight" aria-label="Featured local member"></div>
    </div>`;
    renderSpotlight();
    // Weather page
    document.getElementById('w-icon').textContent=icon;
    document.getElementById('w-temp').textContent=`${data.temp}°F`;
    document.getElementById('w-feels').textContent=`Feels like ${data.feelsLike||data.temp}°F`;
    document.getElementById('w-cond').textContent=data.condition;
    document.getElementById('w-details').textContent=`Wind: ${data.wind} | Humidity: ${data.humidity}`;
    const stationEl=document.getElementById('w-station-update');
    if(stationEl) stationEl.textContent=data.stationUpdate||`Updated: ${data.lastUpdated||''}`;
    const sourceEl=document.getElementById('w-source');
    if(sourceEl) sourceEl.textContent=data.source?`Source: ${data.source}`:'';
    }catch(e){console.error('Weather load error:',e);}
}
async function loadSpecials(){ await loadHomeSpecials(); }

// Render the MU Weather Center detail (forecast, 7-day, radar/surface images,
// observations, discussion excerpt, videos) into the weather view. Data comes
// from weather-mu.json (written by scrape.js). Injected as #mu-weather-extra
// appended to #view-weather, so no index.html container is needed. Fails quietly
// if the file is missing — the current-conditions card still shows.
async function loadWeatherMU(){
    const host = document.getElementById('view-weather');
    if(!host) return;
    let data;
    try { data = await (await fetch('weather-mu.json')).json(); }
    catch(e){ return; }
    const esc = (typeof escHtml === 'function') ? escHtml : (s)=>String(s==null?'':s);
    const sections = [];

    const f = data.forecast || {};
    if (f.synopsis || (f.periods||[]).length) {
        const rows = (f.periods||[]).map(p=>`<tr><td style="font-weight:600;white-space:nowrap;padding:6px 12px 6px 0;vertical-align:top;">${esc(p.period)}</td><td style="padding:6px 0;">${esc(p.text)}</td></tr>`).join('');
        sections.push(`<div class="app-card">
            <h3 class="card-title">📋 Latest Forecast</h3>
            ${f.synopsis?`<p style="font-size:0.88rem;line-height:1.55;color:var(--text-muted);margin:8px 0 12px;">${esc(f.synopsis)}</p>`:''}
            ${rows?`<table style="width:100%;border-collapse:collapse;font-size:0.86rem;">${rows}</table>`:''}
            ${f.issued?`<p class="card-meta" style="margin-top:10px;">${esc(f.issued)}</p>`:''}
        </div>`);
    }

    const sd = data.sevenDay || {};
    if ((sd.days||[]).length) {
        const head = `<tr style="text-align:left;border-bottom:2px solid var(--border);"><th style="padding:6px 8px 6px 0;">Period</th><th style="padding:6px 8px;">Sky</th><th style="padding:6px 8px;">Weather</th><th style="padding:6px 8px;">PoP</th><th style="padding:6px 8px;">Temp</th></tr>`;
        const body = sd.days.map(x=>`<tr style="border-bottom:1px solid var(--border);"><td style="padding:6px 8px 6px 0;font-weight:600;white-space:nowrap;">${esc(x.period)}</td><td style="padding:6px 8px;">${esc(x.sky)}</td><td style="padding:6px 8px;">${esc(x.weather)}</td><td style="padding:6px 8px;">${esc(x.pop)}</td><td style="padding:6px 8px;font-weight:600;">${esc(x.temp)}°</td></tr>`).join('');
        sections.push(`<div class="app-card">
            <h3 class="card-title">📅 7-Day Outlook</h3>
            <div style="overflow-x:auto;"><table style="width:100%;border-collapse:collapse;font-size:0.84rem;margin-top:8px;">${head}${body}</table></div>
            ${sd.issued?`<p class="card-meta" style="margin-top:10px;">${esc(sd.issued)}</p>`:''}
        </div>`);
    }

    const im = data.images || {};
    if (im.radar || im.surfaceAnalysis) {
        const fig = (src,label,credit)=>src?`<figure style="margin:0;flex:1;min-width:260px;">
            <div style="font-weight:600;font-size:0.85rem;margin-bottom:6px;">${label}</div>
            <img src="${esc(src)}" alt="${esc(label)}" loading="lazy" style="width:100%;height:auto;border:1px solid var(--border);border-radius:var(--radius-sm);">
            <figcaption class="card-meta" style="margin-top:4px;">${credit}</figcaption></figure>`:'';
        sections.push(`<div class="app-card">
            <h3 class="card-title">🛰️ Radar & Surface Analysis</h3>
            <div style="display:flex;gap:16px;flex-wrap:wrap;margin-top:10px;">
                ${fig(im.radar,'Local Radar','© AccuWeather.com')}
                ${fig(im.surfaceAnalysis,'Surface Analysis','© NOAA')}
            </div></div>`);
    }

    if ((data.observations||[]).length) {
        const head = `<tr style="text-align:left;border-bottom:2px solid var(--border);"><th style="padding:6px 6px 6px 0;">Time</th><th style="padding:6px;">Temp</th><th style="padding:6px;">Dew</th><th style="padding:6px;">RH</th><th style="padding:6px;">Wind</th><th style="padding:6px;">Cond.</th></tr>`;
        const body = data.observations.map(o=>`<tr style="border-bottom:1px solid var(--border);"><td style="padding:6px 6px 6px 0;font-weight:600;">${esc(o.time)}</td><td style="padding:6px;">${esc(o.temp)}°</td><td style="padding:6px;">${esc(o.dewpoint)}°</td><td style="padding:6px;">${esc(o.rh)}%</td><td style="padding:6px;white-space:nowrap;">${esc(o.windDir)} ${esc(o.windSpeed)}</td><td style="padding:6px;">${esc(o.condition)}</td></tr>`).join('');
        sections.push(`<div class="app-card">
            <h3 class="card-title">📊 Recent Observations</h3>
            <p class="card-meta" style="margin:2px 0 8px;">Past 6 hours · Millersville University station</p>
            <div style="overflow-x:auto;"><table style="width:100%;border-collapse:collapse;font-size:0.82rem;">${head}${body}</table></div>
        </div>`);
    }

    // Daily climate summary — the CWS month-to-date ledger
    // (www.atmos.millersville.edu/~cws/climo/dailysum.html), parsed by
    // scrape.js into weather-mu.json (data.dailySummary). FULL month, newest
    // first to match the observations card above. The station publishes
    // literal "Missing" for sensor gaps — values render as-is, and unit
    // suffixes (°, mph) attach only to numeric values so "Missing°" can
    // never appear. Footer stats (month total + year-to-date lines) render
    // only when parsed; the whole card is simply absent when scrape.js
    // couldn't fetch or parse the page (different HOST than the WIC pages —
    // see the watch note on the fetch block in scrape.js).
    const dsum = data.dailySummary || {};
    if ((dsum.days||[]).length) {
        const uv = (v,u)=>/^-?[\d.]+$/.test(v)?esc(v)+u:esc(v);   // unit only on numeric values ("Missing" stays bare)
        const sub = (t)=>t?`<br><span style="font-size:0.72em;color:var(--text-muted);font-weight:400;">(${esc(t)})</span>`:'';
        const head = `<tr style="text-align:left;border-bottom:2px solid var(--border);"><th style="padding:6px 6px 6px 0;">Date</th><th style="padding:6px;">High</th><th style="padding:6px;">Low</th><th style="padding:6px;">Peak Wind</th><th style="padding:6px;">Rain (in.)</th></tr>`;
        const body = [...dsum.days].reverse().map(d=>`<tr style="border-bottom:1px solid var(--border);"><td style="padding:6px 6px 6px 0;font-weight:600;white-space:nowrap;vertical-align:top;">${esc(d.date)}</td><td style="padding:6px;font-weight:600;vertical-align:top;">${uv(d.max,'°')}${sub(d.maxTime)}</td><td style="padding:6px;vertical-align:top;">${uv(d.min,'°')}${sub(d.minTime)}</td><td style="padding:6px;white-space:nowrap;vertical-align:top;">${uv(d.windSpeed,' mph')} · ${uv(d.windDir,'°')}${sub(d.windTime)}</td><td style="padding:6px;vertical-align:top;">${esc(d.rain)}</td></tr>`).join('');
        const stats = [];
        if (dsum.totalRain) stats.push(`Month rainfall: <b>${esc(dsum.totalRain)} in.</b>`);
        if (dsum.ytdRain) stats.push(`Year-to-date: <b>${esc(dsum.ytdRain)} in.</b>`);
        if (dsum.yearMax) stats.push(`Year max: <b>${uv(dsum.yearMax,'°')}</b>${dsum.yearMaxDate?` (${esc(dsum.yearMaxDate)})`:''}`);
        if (dsum.yearMin) stats.push(`Year min: <b>${uv(dsum.yearMin,'°')}</b>${dsum.yearMinDate?` (${esc(dsum.yearMinDate)})`:''}`);
        sections.push(`<div class="app-card">
            <h3 class="card-title">📈 Daily Climate Summary</h3>
            <p class="card-meta" style="margin:2px 0 8px;">${dsum.monthLabel?`${esc(dsum.monthLabel)} · `:''}Millersville University station · midnight-to-midnight · times in ( )</p>
            <div style="overflow-x:auto;"><table style="width:100%;border-collapse:collapse;font-size:0.82rem;">${head}${body}</table></div>
            ${stats.length?`<p style="font-size:0.84rem;line-height:1.6;margin:10px 0 0;">${stats.join(' · ')}</p>`:''}
            <a href="https://www.atmos.millersville.edu/~cws/climo/dailysum.html" target="_blank" rel="noopener" class="btn btn-sm btn-outline" style="margin-top:10px;">Full climate records ➔</a>
        </div>`);
    }

    const ds = data.discussion || {};
    if (ds.excerpt) {
        sections.push(`<div class="app-card" style="border-left:4px solid var(--gold);">
            <h3 class="card-title">📝 Weather Discussion</h3>
            ${ds.headline?`<p style="font-weight:700;margin:6px 0 2px;">${esc(ds.headline)}</p>`:''}
            ${ds.dateLine?`<p class="card-meta" style="margin:0 0 8px;">${esc(ds.dateLine)}</p>`:''}
            <p style="font-size:0.88rem;line-height:1.55;">${esc(ds.excerpt)}</p>
            <a href="${esc(ds.url||'https://www.millersville.edu/weathercenter/forecasts/weather-discussion.php')}" target="_blank" rel="noopener" class="btn btn-sm btn-outline" style="margin-top:10px;">Read the full discussion ➔</a>
        </div>`);
    }

    if ((data.videos||[]).length) {
        const cards = data.videos.map(v=>`<a href="${esc(v.url)}" target="_blank" rel="noopener" style="flex:1;min-width:150px;max-width:220px;text-decoration:none;color:inherit;">
            ${v.thumbnail?`<img src="${esc(v.thumbnail)}" alt="" loading="lazy" style="width:100%;height:auto;border-radius:var(--radius-sm);border:1px solid var(--border);">`:''}
            <div style="font-size:0.8rem;font-weight:600;margin-top:6px;line-height:1.3;">${esc(v.title)}</div></a>`).join('');
        sections.push(`<div class="app-card">
            <h3 class="card-title">🎥 Latest Videos</h3>
            <div style="display:flex;gap:12px;flex-wrap:wrap;margin-top:10px;">${cards}</div>
        </div>`);
    }

    sections.push(`<p class="card-meta" style="text-align:center;margin:8px 0 4px;">Forecast, observations & discussion courtesy of the <a href="${esc(data.sourceUrl||'https://www.millersville.edu/weathercenter/')}" target="_blank" rel="noopener" style="color:var(--navy);">MU Weather Information Center</a></p>`);

    // Spacing: match whatever vertical rhythm the existing weather cards use
    // (their margin-bottom, or the parent container's grid/flex gap) and apply
    // it uniformly via the wrapper's flex `gap`. We also zero each MU card's own
    // margin so the gap is the SOLE spacer — otherwise the card's CSS margin
    // stacks on top of the gap and the MU section spaces wider than the rest of
    // the page (the inconsistency being fixed here).
    let gap = '16px';
    const sample = [...host.querySelectorAll('.app-card')].find(c => !c.closest('#mu-weather-extra'));
    if (sample) {
        const cs = getComputedStyle(sample);
        const pcs = sample.parentElement ? getComputedStyle(sample.parentElement) : null;
        const mb = cs.marginBottom;
        const pg = pcs ? (pcs.rowGap && pcs.rowGap !== 'normal' ? pcs.rowGap : pcs.gap) : '';
        if (mb && mb !== '0px') gap = mb;
        else if (pg && pg !== 'normal' && pg !== '0px') gap = pg;
    }
    let extra = document.getElementById('mu-weather-extra');
    if(!extra){ extra = document.createElement('div'); extra.id='mu-weather-extra'; host.appendChild(extra); }
    extra.style.display = 'flex';
    extra.style.flexDirection = 'column';
    extra.style.gap = gap;
    extra.style.marginTop = gap;
    extra.innerHTML = sections.join('');
    extra.querySelectorAll('.app-card').forEach(c => { c.style.marginTop = '0'; c.style.marginBottom = '0'; });
}
async function loadNews(){try{currentNews=await(await fetch('news.json')).json();renderNewsSubFilters();renderNewsUI();}catch(e){}}

let newsSource='All', newsSubFilter=null;

window.setNewsSource=function(src,btn){
    newsSource=src; newsSubFilter=null;
    btn.closest('.filter-group').querySelectorAll('.src-btn').forEach(b=>b.classList.remove('active'));
    btn.classList.add('active');
    renderNewsSubFilters();
    renderNewsUI();
};

function renderNewsSubFilters(){
    const c=document.getElementById('news-sub-container'); c.innerHTML='';
    if(newsSource==='All'){c.classList.remove('active');return;}
    let filtered=currentNews.filter(n=>n.source===newsSource);
    const subs=new Set();
    filtered.forEach(n=>{
        if(n.subCategory) subs.add(n.subCategory);
        if(n.tags) n.tags.forEach(t=>subs.add(t));
    });
    const uniqueSubs=[...subs].sort();
    if(uniqueSubs.length<=1){c.classList.remove('active');return;}
    c.classList.add('active');
    uniqueSubs.forEach(sub=>{
        const b=document.createElement('button'); b.className='sub-btn'+(newsSubFilter===sub?' active':''); b.textContent=sub;
        b.onclick=()=>{
            newsSubFilter=(newsSubFilter===sub)?null:sub;
            c.querySelectorAll('.sub-btn').forEach(x=>x.classList.toggle('active',x.textContent===newsSubFilter));
            renderNewsUI();
        };
        c.appendChild(b);
    });
}

function buildNewsCard(n) {
    const sourceDisplay={'Millersville News':'MU','The Snapper':'MU Snapper'};
    let tags=[];
    if(n.source) tags.push(sourceDisplay[n.source]||n.source);
    if(n.subCategory && !tags.includes(n.subCategory)) tags.push(n.subCategory);
    if(n.tags) n.tags.forEach(t=>{if(!tags.includes(t)) tags.push(t);});
    const tagHtml=tags.length?`<div class="card-tags">${tags.map(t=>`<span class="card-tag">${t}</span>`).join('')}</div>`:'';
    // Teaser (2026-10-21): scrape-time `summary` from the feed's <description>,
    // clamped to 3 lines (inline — style.css is mixed-EOL, Hard Rule 2). Items
    // without one (Snapper, pre-patch news.json) render exactly as before.
    const summary = (n.summary || '').trim();
    const summaryHtml = summary ? `<p class="card-desc-text" style="margin-top:6px;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden;">${escHtml(summary)}</p>` : '';
    return `<div class="app-card news-card">${tagHtml}<p class="card-meta">${escHtml(n.date)}</p><h3 class="card-title">${escHtml(decodeEntities(n.title))}</h3>${summaryHtml}<a href="${escHtml(n.link)}" target="_blank" class="btn btn-sm btn-outline news-read" style="margin-top:12px;">Read ➔</a></div>`;
}

// Hide PM/Borough news source pills for marauders who haven't favorited them.
// Mirrors updateEventsUI / updateSportsUI pill-visibility pattern. Also resets
// newsSource back to 'All' if the currently-selected source just got hidden
// (e.g. user switched affiliation while on the Penn Manor pill).
window.toggleLocalNews = function() {
    const on = LOCAL_NEWS_KEYS.some(k => shownSources.has(k));
    if (on) { LOCAL_NEWS_KEYS.forEach(k => shownSources.delete(k)); }
    else { LOCAL_NEWS_KEYS.forEach(k => shownSources.add(k)); }
    saveShownSources();
    renderNewsUI();
};
function updateNewsSourcePills() {
    const pmBtn = document.querySelector('#news-source-group .src-btn[data-feed="news-pm"]');
    const boBtn = document.querySelector('#news-source-group .src-btn[data-feed="news-borough"]');
    const mnBtn = document.querySelector('#news-source-group .src-btn[data-feed="news-manor"]');
    const pmHidden = isSourceHidden('PM_NEWS');
    const boHidden = isSourceHidden('BOROUGH_NEWS');
    const mnHidden = isSourceHidden('MANOR_NEWS');
    if (pmBtn) pmBtn.style.display = pmHidden ? 'none' : '';
    if (boBtn) boBtn.style.display = boHidden ? 'none' : '';
    if (mnBtn) mnBtn.style.display = mnHidden ? 'none' : '';
    // "＋ Local news" (2026-11-13, Follow vs See): Marauders SEE Penn Manor + Borough news from
    // here — the PM_NEWS / BOROUGH_NEWS Show bits, replacing the community-news 👁 in ⚙️.
    const grp = document.getElementById('news-source-group');
    let loc = document.getElementById('news-local-toggle');
    if (grp && !loc) {
        loc = document.createElement('button');
        loc.id = 'news-local-toggle';
        loc.type = 'button';
        loc.className = 'src-btn';
        loc.onclick = () => window.toggleLocalNews();
        grp.appendChild(loc);
    }
    if (loc) {
        const show = viewerIsMarauder();
        const on = LOCAL_NEWS_KEYS.some(k => shownSources.has(k));
        loc.style.display = show ? '' : 'none';
        loc.style.borderStyle = on ? 'solid' : 'dashed';
        loc.setAttribute('aria-pressed', on ? 'true' : 'false');
        loc.textContent = on ? '✓ Local news' : '＋ Local news';
    }
    // If the active pill just got hidden, fall back to "All".
    if ((pmHidden && newsSource === 'Penn Manor News') ||
        (boHidden && newsSource === 'Millersville Borough') ||
        (mnHidden && newsSource === 'Manor Township')) {
        newsSource = 'All';
        document.querySelectorAll('#news-source-group .src-btn').forEach(b => b.classList.remove('active'));
        const allBtn = document.querySelector('#news-source-group .src-btn');
        if (allBtn) allBtn.classList.add('active');
    }
}

function renderNewsUI(){
    // Refresh source pill visibility first — hidden PM/Borough pills may have
    // become visible (user favorited one) or vice-versa.
    updateNewsSourcePills();
    const c=document.getElementById('news-container');
    let f=currentNews.filter(n=>{
        // Affiliation-based source filter: marauders without a PM/Borough news favorite
        // won't see those items. If user has favorited one, it shows through normally.
        if (isNewsFromHiddenSource(n)) return false;
        if(newsSource!=='All'){
            if(n.source!==newsSource) return false;
        }
        if(newsSubFilter){
            const hasSub=(n.subCategory===newsSubFilter)||(n.tags&&n.tags.includes(newsSubFilter));
            if(!hasSub) return false;
        }
        return true;
    });
    if(f.length===0){ c.innerHTML='<p class="empty-state">No news articles found.</p>'; return; }

    const hasAnyPrefs = feedPrefs && feedPrefs.length > 0;
    const hasNewsPrefs = hasAnyPrefs && feedPrefs.some(p => p.startsWith('news-'));
    if (newsSource === 'All') {
        const feedItems = hasNewsPrefs ? f.filter(n => newsMatchesFeed(n)) : [];
        const otherItems = hasNewsPrefs ? f.filter(n => !newsMatchesFeed(n)) : f;
        let html = '';
        if (hasNewsPrefs && feedItems.length > 0) {
            html += '<div class="feed-pinned-header"><span>⚡ My Favorites</span></div>';
            html += feedItems.map(n => buildNewsCard(n)).join('');
            if (otherItems.length > 0) html += '<div class="feed-divider"><span>All News</span></div>';
        } else if (!hasAnyPrefs) {
            html += '<div class="feed-setup-hint">⚙️ <a href="#" onclick="event.preventDefault();openFeedSettings();">Set up your favorites</a> to see your preferred news sources first</div>';
        } else if (hasAnyPrefs && !hasNewsPrefs) {
            html += '<div class="feed-setup-hint">No news favorites set — <a href="#" onclick="event.preventDefault();openFeedSettings();">add some</a> to pin them here</div>';
        }
        html += otherItems.map(n => buildNewsCard(n)).join('');
        c.innerHTML = html;
    } else {
        c.innerHTML = f.map(n => buildNewsCard(n)).join('');
    }
}
let allPlaces=[], placesFilter='All', placesMGMode=false, placesMBAMode=false;
let allHousing=[];   // housing.json rows (rendered audience-filtered — see renderHousing)
let placesMap=null, placesMapMarkers=null, placesMapLibReady=false, placesMapLibLoading=null, placesMapFailed=false;   // Directory map (see DIRECTORY MAP block)
let placesMapMarkerBySlug = new Map();   // slug → Leaflet marker (card-tap → pin focus)
let placesMapUserDot = null, placesMapUserAcc = null;   // "My location" dot + accuracy circle (session-only, never stored)
// /map MODES (2026-10-16). Two explicit views replace the retired 🔥 Today
// lens, the Show-all toggle and the per-identity tier gate (the sheet's
// `mapTier` column + sync canary remain as dormant data; app.js no longer
// reads p.mapTier). LOCAL (default for EVERY identity — the campus map is
// what millersville.edu already offers; this site leads with the town) =
// listings that are neither category Campus nor onCampus. CAMPUS = those
// two sets only, framed on campus. Audience gating is unchanged and runs
// first in both modes; the category Filter ANDs within the mode; MG and
// MBA lenses AND within the mode too.
let placesCampusMode = false;
function placeIsCampus(p){ return !!p && (p.category === 'Campus' || p.onCampus === true); }
function placeInMode(p){ return placeIsCampus(p) === placesCampusMode; }
function placesMapDefaultView(){
    return placesCampusMode
        ? { center: PLACES_MAP_CFG.centerCampus, zoom: PLACES_MAP_CFG.zoomCampus }
        : { center: PLACES_MAP_CFG.center,       zoom: PLACES_MAP_CFG.zoom };
}
window.togglePlacesCampus = function(){
    placesCampusMode = !placesCampusMode;
    const btn = document.getElementById('places-campus-toggle');
    if (btn){ btn.classList.toggle('active', placesCampusMode); btn.setAttribute('aria-pressed', placesCampusMode ? 'true' : 'false'); }
    // The two modes use different filter vocabularies — reset to All and
    // swap the menu (2026-10-16). setPlacesFilter renders; skip the double render.
    placesFilter = 'All';
    document.querySelectorAll('#places-filter-menu .filter-menu-item').forEach(b => b.classList.remove('active'));
    const fl = document.getElementById('places-filter-toggle');
    if (fl) fl.innerHTML = 'Filter <span id="places-filter-arrow">▾</span>';
    const fm = document.getElementById('places-filter-menu');
    if (fm) fm.style.display = 'none';
    pruneEmptyPlaceCategories();
    updatePlacesFilterNote();
    renderPlaces();
    if (placesMap){ const v = placesMapDefaultView(); placesMap.setView(v.center, v.zoom); }
    window.scrollTo(0, 0);   // the list shrinks/grows wholesale on a mode flip — don't strand the viewport
};

// --- MBA (Millersville Business Association) membership integration ----------
// association.json is the SINGLE SOURCE OF TRUTH for membership. We load it
// once, build a name->member lookup, and derive badge + audience visibility at
// render time. Place listings carry NO membership fields — this avoids drift
// (edit the roster in one place; the Directory follows).
let mbaMembers = {};          // name -> roster entry
let mbaSpotlight = [];         // spotlight buyers (rotation content)
let mbaLoaded = false;

async function loadAssociation(){
    try {
        const data = await (await fetch('association.json')).json();
        mbaMembers = {};
        (data.members || []).forEach(m => {
            // Key by the name that appears in the Directory listing: matchListing
            // when present (member's listing has a different display name),
            // otherwise the member name itself.
            const key = m.matchListing || m.name;
            mbaMembers[key] = m;
        });
        mbaSpotlight = data.spotlight || [];
        mbaLoaded = true;
        // The weather bar (which hosts the spotlight slot) and this loader run
        // in parallel. Whichever finishes last should paint the spotlight, so
        // trigger a render here too; it no-ops if the slot isn't in the DOM yet.
        if (typeof renderSpotlight === 'function') renderSpotlight();
    } catch(e){ console.error('association.json load failed:', e); mbaLoaded = false; }
}

// Is this place an MBA member? Returns the roster entry or null.
function getMembership(placeName){
    return mbaMembers[placeName] || null;
}

// Did this place buy the Featured Spotlight add-on? Returns the spotlight
// entry (logo, tagline, link, liveFeed) or null. Spotlight entries are keyed
// by member name; a place's listing name may differ, so we match against both
// the listing name and the roster member's canonical name.
function getSpotlight(placeName){
    if (!mbaSpotlight || !mbaSpotlight.length) return null;
    // Direct match on the spotlight entry name.
    let hit = mbaSpotlight.find(s => s.name === placeName);
    if (hit) return hit;
    // The listing might be matched to a roster member whose name differs from
    // the listing name (via matchListing). Resolve through the roster.
    const member = getMembership(placeName);
    if (member) {
        hit = mbaSpotlight.find(s => s.name === member.name);
        if (hit) return hit;
    }
    return null;
}

// Audience visibility for a member listing. Returns true if the member should
// be visible to the CURRENT viewer given their muAffiliation.
//
// Directory convention FLIPPED 2026-08-24 (default-marauder policy): unset is
// a Marauder here too, same as the rest of app.js. The old treat-unset-as-
// townie carve-out was an MBA-partnership courtesy that no longer applies
// (no MBA partnership). 'locals' listings now show to confirmed townies only;
// 'marauders' listings show to marauders + undecided viewers.
//
// Non-members (no roster entry) are always visible — audience targeting is an
// MBA-member benefit only.
function mbaAudienceVisible(member){
    if (!member) return true;                 // non-member: always visible
    const aud = member.audience || 'both';     // members default to 'both'
    if (aud === 'both') return true;
    const viewerIsStudent = viewerIsMarauder();   // default-marauder (2026-08-24)
    if (aud === 'locals')    return !viewerIsStudent;  // confirmed townies only
    if (aud === 'marauders') return viewerIsStudent;   // marauders + undecided
    return true;
}

// Per-listing audience visibility for Directory cards. Unlike mbaAudienceVisible
// (MBA members only), this honors an `audience` field on the listing ITSELF, so
// non-member listings — campus resources, student-only services — can be hidden
// from townies. Precedence: the listing's own audience → its MBA member audience
// → 'both'. Same default-marauder convention as mbaAudienceVisible (2026-08-24).
// Accepts the events sheet's vocabulary too ('townies' == 'locals').
function placeAudienceVisible(place){
    if (!place) return true;
    const member = getMembership(place.name);
    let aud = String(place.audience || (member && member.audience) || 'both').toLowerCase().trim();
    if (aud === 'townie' || aud === 'townies') aud = 'locals';
    if (aud === 'marauder' || aud === 'student' || aud === 'students') aud = 'marauders';
    if (aud === 'both' || aud === 'all' || aud === 'public' || aud === '') return true;
    const viewerIsStudent = viewerIsMarauder();   // default-marauder (2026-08-24)
    if (aud === 'locals')    return !viewerIsStudent;  // confirmed townies only
    if (aud === 'marauders') return viewerIsStudent;    // marauders + undecided
    return true;  // unknown value → fail open (visible)
}

// The "MBA Member" badge — identical for both tiers (tier is an internal MBA
// dues matter, not something residents need to see). Returns '' for non-members.
function mbaBadge(placeName){
    return '';   // Verified shield retired 2026-07 (Today lens replaced the Verified toggle); body kept below for easy restore.
    if (!getMembership(placeName)) return '';
    // Verified-business shield (navy shield, gold trim, checkmark). Granted to
    // businesses on a paid Millersville.APP listing. (Independent of the MBA.)
    return `<span class="badge-mba" title="Verified business">
        <svg class="badge-mba-shield" viewBox="0 0 24 28" aria-hidden="true">
            <path d="M12 1 L22 5 V13 C22 20 17 25 12 27 C7 25 2 20 2 13 V5 Z"
                  fill="var(--navy)" stroke="var(--gold)" stroke-width="1.5"/>
            <path d="M7.5 14 L10.5 17 L16.5 10.5" fill="none" stroke="var(--gold)"
                  stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
        </svg>
    </span>`;
}

// --- Homepage spotlight rotation --------------------------------------------
// The weather bar's right slot rotates through MBA members who bought the paid
// Featured Spotlight add-on. Audience-filtered with the same townie-default
// rule as the Directory (see mbaAudienceVisible). Rotates on a timer with a
// randomized starting index so the same member isn't always shown first.
let spotlightTimer = null;
let spotlightIndex = 0;
let spotlightPool = [];
let spotlightStarted = false;
const SPOTLIGHT_ROTATE_MS = 6000;

// --- Spotlight analytics (GA4) ----------------------------------------------
// Fire impression/click events for Featured Spotlight buyers so we can show a
// business its real reach + click-through before pitching a paid listing.
// Impressions are de-duped to once per buyer per page-load (the rotation would
// otherwise re-count every SPOTLIGHT_ROTATE_MS); clicks always fire. The
// `audience` param splits MU vs townie engagement. Guards on gtag so it no-ops
// if the GA tag is blocked/absent.
let spotlightSeen = {};
function trackSpotlight(action, s){
    if (typeof gtag !== 'function' || !s || !s.name) return;
    if (action === 'spotlight_impression'){
        if (spotlightSeen[s.name]) return;
        spotlightSeen[s.name] = true;
    }
    const aud = (typeof muAffiliation !== 'undefined' && muAffiliation === 'townie') ? 'townies' : 'marauders';   // default-marauder (2026-08-24): unset now reports 'marauders' — GA audience mix shifts at the flip date
    gtag('event', action, { sponsor_name: s.name, audience: aud });
}

function renderSpotlight(){
    const el = document.getElementById('home-spotlight');
    if (!el) return;  // weather bar not rendered yet — will be called again

    // Build the eligible pool: spotlight buyers visible to the current viewer.
    // We match each spotlight entry to its roster member to read audience.
    spotlightPool = (mbaSpotlight || []).filter(s => {
        const member = getMembership(s.name) || mbaMembers[s.name] || null;
        // Spotlight entries may be spotlightOnly institutions (MU/Borough/PM)
        // whose roster entry has no matchListing; look them up by name too.
        const rosterEntry = member || (mbaMembers[s.name]) || { audience: s.audience };
        // Prefer the audience on the spotlight entry itself; fall back to roster.
        const audienceCarrier = { audience: s.audience || (rosterEntry && rosterEntry.audience) || 'both' };
        return mbaAudienceVisible(audienceCarrier);
    });

    if (spotlightPool.length === 0){
        // Nothing to show (no buyers, or none visible to this viewer). Hide the
        // slot gracefully so the weather bar just shows weather.
        el.innerHTML = '';
        el.style.display = 'none';
        if (spotlightTimer){ clearInterval(spotlightTimer); spotlightTimer = null; }
        return;
    }
    el.style.display = '';

    // Clear any prior timer — we always (re)establish a single clean rotation
    // below. This avoids orphaned/duplicate timers across the loadWeather +
    // loadAssociation double-call and any later weather-bar re-renders.
    if (spotlightTimer){ clearInterval(spotlightTimer); spotlightTimer = null; }

    // Randomize the starting member so exposure is fair, but keep the index in
    // range if we're re-rendering an existing rotation.
    if (spotlightIndex >= spotlightPool.length) spotlightIndex = 0;
    if (!spotlightStarted){
        spotlightIndex = Math.floor(Math.random() * spotlightPool.length);
        spotlightStarted = true;
    }

    paintSpotlight(el);

    // Rotate only when there's more than one member to show.
    if (spotlightPool.length > 1){
        spotlightTimer = setInterval(() => {
            const node = document.getElementById('home-spotlight');
            if (!node){ clearInterval(spotlightTimer); spotlightTimer = null; return; }
            spotlightIndex = (spotlightIndex + 1) % spotlightPool.length;
            paintSpotlight(node);
        }, SPOTLIGHT_ROTATE_MS);
    }
}

function paintSpotlight(el){
    const s = spotlightPool[spotlightIndex % spotlightPool.length];
    if (!s) return;
    trackSpotlight('spotlight_impression', s);
    const link = s.link || '#';
    const logo = s.logo
        ? `<img src="${s.logo}" alt="${(s.name||'').replace(/"/g,'&quot;')}" class="spotlight-logo" loading="lazy">`
        : '';
    const tagline = s.tagline ? `<span class="spotlight-tagline">${s.tagline}</span>` : '';
    // Compact card: "Featured" kicker, logo (or name fallback), tagline.
    el.innerHTML = `<a class="spotlight-card" href="${link}" target="_blank" rel="noopener" title="${(s.name||'').replace(/"/g,'&quot;')}">
        ${logo || `<span class="spotlight-name">${s.name||''}</span>`}
        ${tagline}
    </a>`;
    const card = el.querySelector('.spotlight-card');
    if (card) card.addEventListener('click', () => trackSpotlight('spotlight_click', s));
}




async function loadHousing(){try{allHousing=await(await fetch('housing.json')).json();if(!Array.isArray(allHousing))allHousing=[];renderHousing();}catch(e){}}
// §9 fix: housing cards now run through placeAudienceVisible like every other
// listing, and re-render on every renderPlaces() call so they track identity
// switches. Blank/both/unknown audience fails open, so output is identical to
// the old unfiltered render until a housing row actually carries an audience.
function renderHousing(){const c=document.getElementById('housing-container');if(!c)return;const visible=(allHousing||[]).filter(placeAudienceVisible);visible.sort((a,b)=>(b.featured===true)-(a.featured===true));c.innerHTML=visible.map(p=>{return `<div class="app-card"><h3 class="card-title">${p.name}</h3><p class="card-meta" style="font-weight:bold;text-transform:uppercase;margin-bottom:8px;">${p.landlord}</p><p style="font-size:0.9rem;margin-bottom:16px;">${p.description}</p><div class="card-footer"><a href="${p.link}" target="_blank" class="btn btn-sm btn-outline" style="display:block;text-align:center;">View Property</a></div></div>`;}).join('');}

async function loadPlaces(){try{
    const [restaurants, services, specials, vfw, cupboardData, diningMenus] = await Promise.all([
        fetch('restaurants.json').then(r=>r.json()).catch(()=>[]),
        fetch('services.json').then(r=>r.json()).catch(()=>[]),
        fetch('specials.json').then(r=>r.json()).catch(()=>({})),
        fetch('vfw.json').then(r=>r.json()).catch(()=>null),
        fetch('campus-cupboard.json').then(r=>r.json()).catch(()=>undefined),
        fetch('dining-menus.json').then(r=>r.json()).catch(()=>null),   // weekly dining-hall menus (hand/task-maintained; null = absent)
        loadAssociation()   // populate mbaMembers/mbaSpotlight before render
    ]);
    // Campus Cupboard static info from the sheet-synced file. undefined = fetch
    // failed (fall back to built-in text); null = no cupboard row in the sheet
    // (hide the resource entirely). An object = use its description/address.
    if (cupboardData !== undefined) window._cupboard = cupboardData;
    // VFW specials come from vfw.json (single source, maintained by the
    // Cowork task) — synthesized via the shared helper (also used by the home
    // rail) under the 'vfw-post-7294' slug key, overriding the scrape-time
    // block in specials.json.
    const vfwEntry = vfwSpecialsEntryFromJson(vfw);
    if (vfwEntry) specials['vfw-post-7294'] = vfwEntry;
    // Store grocery deals for popup
    const jh = specials['john-herr-s-village-market'];
    if(jh && jh.rawDeals) { allGroceryDeals = jh.rawDeals; }
    allRestaurants = restaurants;
    // Merge: add category to restaurants, combine
    const foodPlaces = restaurants.map(r => ({...r, placeType:'food', category:'Food & Drink'}));
    const svcPlaces = services.map(s => ({...s, placeType:'service'}));
    allPlaces = [...foodPlaces, ...svcPlaces];
    // Store specials globally for rendering
    window._placesSpecials = specials;
    window._diningMenus = diningMenus;   // dining-menus.json (slug → weekly menu block) — read by buildFoodCard
    // Diagnostic (mirrors `venue-match: unmatched locations`): specials
    // entries whose slug matches no food/service listing — usually a
    // hand-typed place-specials.json key that doesn't equal the directory
    // row's slug. Harmless at runtime (the specials just don't attach);
    // fix the JSON key, or freeze the row's slug via the sheet's `slug` column.
    const _placeSlugSet = new Set(allPlaces.map(placeSlug));
    const _unmatchedSp = Object.keys(specials).filter(s => !_placeSlugSet.has(s));
    if (_unmatchedSp.length) console.log('specials-match: unmatched slugs (fix place-specials.json keys or sheet slugs):', _unmatchedSp);
    renderPlaces();
}catch(e){console.error('Places error:',e);}}

// ============================== DIRECTORY MAP ==============================
// Leaflet + self-hosted Protomaps PMTiles basemap (/millersville.pmtiles).
// Zero third-party requests at runtime. Vendor assets (/vendor/*) are lazy-
// injected the first time the Directory view opens, so no other page pays for
// them. Pins are rebuilt from the SAME predicates as the list — audience,
// category chip, MBA and Marauder-Gold lenses — via the refreshPlacesMap()
// call in renderPlaces(), so map and list can never disagree.
const PLACES_MAP_CFG = {
    pmtiles: '/millersville.pmtiles',
    center: [40.0015, -76.3545],                 // Local mode (default): between the square and campus
    zoom: 15, minZoom: 13, maxZoom: 18,          // basemap data is z15, overzoomed
    centerCampus: [39.9982, -76.3540], zoomCampus: 16,   // Campus mode (2026-10-16): campus core, one step in
    bounds: [[39.95, -76.44], [40.07, -76.27]]   // = the pmtiles extract bbox
};
// Pin glyphs per category. NOTE: separate from the card-side catIcons map
// (function-local in renderPlaces). Adding a directory category now means
// keeping FOUR things in agreement: sheet value, #places-filter-menu data-cat,
// catIcons, and this map.
const MAP_PIN_ICONS = {
    'Food & Drink':'🍴','Housing':'🏠','Student Housing':'🎓','Shopping':'🛒','Campus':'🏛',
    'Health':'🏥','Beauty/Grooming':'💈','Finance':'🏦','Real Estate':'🏘',
    'Home Services':'🔨','Services':'🛠','Government':'🏛','Education':'📚',
    'Recreation':'🏞','Entertainment':'🎵','Venue':'🎉','Lodging':'🛏',
    'Transport':'🚌','Shipping':'📦','Mechanic':'🔧','Gas Station':'⛽',
    'EV Charging':'🔌','Cupboard':'🧺'
};
const MAP_PIN_COLORS = { food:'#b0452b', service:'#0f6e56', housing:'#5b4bc4', cupboard:'#a06a10' };
// Per-place pin glyph overrides, keyed by DIRECTORY PLACE SLUG — checked
// before the category default at BOTH pin sites (main map pins and the
// home-popup mini map). For the rare listing whose identity beats its
// category icon. First user: Jesus Dogs (🌭, not the Food & Drink 🍴).
// Promote to a sheet column if these ever multiply past a handful.
const PLACE_PIN_OVERRIDES = { 'jesus-dogs': '🌭', 'the-backyard': '😊', 'the-hub': '🥪',
    // Campus venues (2026-08-07): per-venue glyphs; anything not listed gets
    // the 'Campus' category default 🏛. Keys are directory slugs (leading
    // "the" dropped by slugify — e.g. The Ware Center → ware-center).
    'biemesderfer-stadium': '🏈', 'pucillo-gymnasium': '🏀', 'pucillo-field': '🏑',
    'mccomsey-tennis-courts': '🎾', 'winter-visual-performing-arts-center': '🎭',
    'ware-center': '🎭', 'millersville-catholic-house': '⛪', 'mcnairy-library': '📚' };

function placesMapAssetsLoad(){
    if (placesMapLibReady) return Promise.resolve();
    if (placesMapLibLoading) return placesMapLibLoading;
    const css = href => new Promise(res => { const l=document.createElement('link'); l.rel='stylesheet'; l.href=href; l.onload=res; l.onerror=res; document.head.appendChild(l); });
    const js  = src  => new Promise((res,rej) => { const s=document.createElement('script'); s.src=src; s.onload=res; s.onerror=()=>rej(new Error('failed to load '+src)); document.head.appendChild(s); });
    placesMapLibLoading = Promise.all([css('/vendor/leaflet.css'), css('/vendor/leaflet-gesture-handling.css'), js('/vendor/leaflet.js')])
        .then(() => Promise.all([js('/vendor/protomaps-leaflet.js'), js('/vendor/leaflet-gesture-handling.js')]))
        .then(() => { placesMapLibReady = true; });
    return placesMapLibLoading;
}

function initPlacesMap(){
    if (placesMap){ setTimeout(()=>placesMap.invalidateSize(), 60); return; }
    if (placesMapFailed) return;
    const el = document.getElementById('places-map');
    if (!el) return;
    placesMapAssetsLoad().then(() => {
        if (placesMap) return;
        el.classList.add('map-ready');
        const _v0 = placesMapDefaultView();   // per-mode default (2026-10-16): Local on first open
        placesMap = L.map(el, {
            center: _v0.center, zoom: _v0.zoom,
            minZoom: PLACES_MAP_CFG.minZoom, maxZoom: PLACES_MAP_CFG.maxZoom,
            maxBounds: PLACES_MAP_CFG.bounds, maxBoundsViscosity: 1.0,
            gestureHandling: true, zoomControl: true, attributionControl: true
        });
        placesMap.attributionControl.setPrefix(false);
        protomapsL.leafletLayer({
            url: PLACES_MAP_CFG.pmtiles, flavor: 'light', lang: 'en',
            attribution: '© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>'
        }).addTo(placesMap);
        placesMapMarkers = L.layerGroup().addTo(placesMap);
    // 🎯 "My location" control — rides the native leaflet-bar styling, sits
    // under the zoom buttons. Geolocation is strictly user-initiated (the
    // permission prompt fires on first tap, never on load).
    const locateCtl = L.control({ position: 'topleft' });
    locateCtl.onAdd = function(){
        const div = L.DomUtil.create('div', 'leaflet-bar');
        const a = L.DomUtil.create('a', 'map-locate-btn', div);
        a.href = '#'; a.title = 'Show my location';
        a.setAttribute('role', 'button'); a.setAttribute('aria-label', 'Show my location');
        a.textContent = '🎯';
        L.DomEvent.on(a, 'click', function(ev){ L.DomEvent.stop(ev); placesMapLocate(); });
        return div;
    };
    locateCtl.addTo(placesMap);
    placesMap.on('locationfound', placesMapOnLocation);
    placesMap.on('locationerror', placesMapOnLocationError);
        refreshPlacesMap();
        setTimeout(()=>{ placesMap.invalidateSize(); }, 60);   // size-settle only — initial view stays the PLACES_MAP_CFG town default (2026-08-07: fit-to-all zoomed way out once 30 campus pins + the Manor Falls outlier joined; outliers now start off-screen by design)
    }).catch(e => {
        // Vendor asset failed (offline first visit, bad deploy). The map stays
        // hidden and the directory list is completely unaffected.
        console.warn('Directory map unavailable:', e && e.message);
        placesMapFailed = true;
    });
}

function placesMapHasCoords(p){ return !!p && isFinite(p.lat) && isFinite(p.lng); }

// One pin set, same rules as the visible list. Mirrors: placeAudienceVisible
// on everything; MBA lens = verified members only; MG lens = marauderGold only;
// category chip; the housing-container visibility rule; and the Campus
// Cupboard pinned-card condition (students, All / Food & Drink, no lenses).
// Category-chip predicate — ONE definition shared by renderPlaces, the
// pin list, and the MG-mode filter (list/pin mirror rule; the
// placeTodayContent no-drift pattern). The Campus chip matches BOTH
// type=campus venue rows (category 'Campus') AND businesses flagged
// onCampus=yes in the sheet (campus dining, Rec Center, University
// Store, ...). Every other chip stays a pure category match; the All
// view is unaffected (onCampus rows keep rendering inline in their
// real sections there).
// Two filter vocabularies (2026-10-16): Local mode uses the sheet's
// `category`; Campus mode uses `campusType` behind a `campus:` prefix
// ("campus:Academic") so the two can never collide (both have a "Student
// Housing" label). The Filter menu shows one vocabulary at a time
// (pruneEmptyPlaceCategories, keyed on data-mode); the mode toggle resets
// to All so a stale town category can't empty the campus list.
const CAMPUS_FILTER_PREFIX = 'campus:';
function placeMatchesCategory(p){
    if (placesFilter === 'All') return true;
    if (placesFilter.startsWith(CAMPUS_FILTER_PREFIX)) return p.campusType === placesFilter.slice(CAMPUS_FILTER_PREFIX.length);
    return p.category === placesFilter;
}
function placesMapPinList(){
    const pins = [];
    let list = (allPlaces||[]).filter(placeAudienceVisible);
    if (placesMBAMode) list = list.filter(p => getMembership(p.name));
    if (placesMGMode)  list = list.filter(p => p.marauderGold === true);
    if (placesFilter !== 'All') list = list.filter(placeMatchesCategory);
    list = list.filter(placeInMode);   // Local / Campus mode (2026-10-16) — the same predicate the list uses
    list.filter(placesMapHasCoords).forEach(p => pins.push({ place: p, group: (p.placeType==='food') ? 'food' : 'service' }));
    if (!placesMGMode && !placesMBAMode && !placesCampusMode && (placesFilter==='All' || placesFilter==='Housing')){
        (allHousing||[]).filter(placeAudienceVisible).filter(placesMapHasCoords)
            .forEach(p => pins.push({ place: {...p, category:'Housing'}, group: 'housing' }));
    }
    const cb = window._cupboard;
    // Cupboard pin: BOTH modes (2026-10-16) — a Marauder essential that sits
    // in town (inside the HUB) — under the All filter only.
    if (cb && placesMapHasCoords(cb) && !placesMBAMode && !placesMGMode && cupboardTodayVisible() &&
        placesFilter==='All'){
        pins.push({ place: {...cb, category:'Cupboard'}, group: 'cupboard' });
    }
    return pins;
}

function refreshPlacesMap(){
    if (!placesMap || !placesMapMarkers) return;
    const entries = placesMapPinList();
    // Fan out pins that share identical coordinates (plaza clusters like the
    // Comet Dr strip, or two listings in one building) in a ~11 m ring so
    // every pin stays individually tappable at high zoom. Display-only; the
    // underlying data is untouched.
    const byKey = {};
    entries.forEach(en => {
        en.dlat = en.place.lat; en.dlng = en.place.lng;
        const k = en.place.lat.toFixed(6) + ',' + en.place.lng.toFixed(6);
        (byKey[k] = byKey[k] || []).push(en);
    });
    Object.values(byKey).forEach(g => {
        if (g.length < 2) return;
        const r = 0.00010;
        g.forEach((en, i) => {
            const a = 2 * Math.PI * i / g.length;
            en.dlat = en.place.lat + r * Math.sin(a);
            en.dlng = en.place.lng + r * Math.cos(a) / Math.cos(en.place.lat * Math.PI / 180);
        });
    });
    placesMapMarkers.clearLayers();
    placesMapMarkerBySlug.clear();
    entries.forEach(en => {
        const p = en.place;
        const glyph = PLACE_PIN_OVERRIDES[placeSlug(p)] || MAP_PIN_ICONS[p.category] || '📍';
        const color = MAP_PIN_COLORS[en.group] || '#14203a';
        const icon = L.divIcon({ className: '', html: `<div class="map-pin" style="border-color:${color}">${glyph}</div>`, iconSize: [30,30], iconAnchor: [15,15], popupAnchor: [0,-16] });
        const m = L.marker([en.dlat, en.dlng], { icon: icon, title: p.name })
            .bindPopup(placesMapPopup(p), { maxWidth: 240 })
            .on('click', () => scrollToPlaceCard(p));
        m.addTo(placesMapMarkers);
        placesMapMarkerBySlug.set(placeSlug(p), m);
    });
}

function placesMapPopup(p){
    const q = encodeURIComponent((isFinite(p.lat) && isFinite(p.lng)) ? (p.lat + ',' + p.lng) : (p.name + ', ' + p.address));
    let html = `<div class="map-popup"><strong>${p.name}</strong>`;
    if (p.address) html += `<div class="map-popup-meta">📍 ${p.address}</div>`;
    const _ht = placeHoursText(p);
    if (_ht) html += `<div class="map-popup-meta">🕐 ${_ht}</div>`;
    // Building services (2026-10-14): first four, "+N more" points at the card.
    if (p.services && p.services.length) {
        const shown = p.services.slice(0, 4).map(escHtml).join(' · ');
        const more = p.services.length - 4;
        html += `<div class="map-popup-meta">🏢 ${shown}${more > 0 ? ` <span style="white-space:nowrap;">+${more} more</span>` : ''}</div>`;
    }
    // "Today" cluster — visually separated from the identity block above.
    const today = [];
    if (p.category === 'Cupboard') today.push('🔥 Free groceries today');
    else if (placeHasSpecialsToday(placeSlug(p))) today.push('🔥 Specials today');
    const evToday = placeEventsToday(p);
    evToday.slice(0,2).forEach(e => today.push(`📅 ${e.title} · ${formatTime(new Date(e.t))}`));
    if (evToday.length > 2) today.push(`+${evToday.length-2} more today`);
    if (!evToday.length){ const nx = placeNextUpcoming(p); if (nx) today.push(`📅 Next: ${new Date(nx.t).toLocaleDateString('en-US',{weekday:'short',month:'short',day:'numeric'})} · ${nx.title}`); }
    if (today.length) html += `<div style="border-top:1px solid var(--border);margin-top:6px;padding-top:5px;">${today.map(t=>`<div class="map-popup-meta">${t}</div>`).join('')}</div>`;
    html += `<div class="map-popup-btns">`;
    if (p.link) html += `<a href="${p.link}" target="_blank" rel="noopener" class="btn btn-sm btn-outline">Website</a>`;
    html += `<a href="https://www.google.com/maps/dir/?api=1&destination=${q}" target="_blank" rel="noopener" class="btn btn-sm btn-outline">Directions</a></div></div>`;
    return html;
}
// ---- Event ↔ place linkage -------------------------------------------------
// Links events to directory places by venue string, once per load, powering:
// the Today lens ("specials OR events today"), the card "Here today" box, and
// pin-popup event lines. Tiers: (1) venue-aliases.json overrides (normalized
// location → slug), (2) exact normalized name, (3) street-address containment,
// (4) word-boundary name containment (guarded: 2+ words or 8+ chars).
// ⚠ slugifyPlace() is MIRRORED in scripts/sync-directory.js (slugify) — the
// two must produce identical slugs or aliases/explicit slugs stop matching.
function normVenue(v){return (v||'').toLowerCase().replace(/[^\w\s]/g,' ').replace(/\s+/g,' ').trim().replace(/^the /,'');}
function slugifyPlace(name){return normVenue(name).replace(/ /g,'-');}
function placeSlug(p){return p.slug || slugifyPlace(p.name);}
let _placeEvents = new Map();
async function loadVenueAliases(){
    try{ const r = await fetch('venue-aliases.json'); if (r.ok) window._venueAliases = await r.json(); }catch(e){}
}
function linkEventsToPlaces(){
    _placeEvents = new Map();
    if (!Array.isArray(allEvents) || !allEvents.length || !allPlaces.length) return;
    const aliases = (window._venueAliases && window._venueAliases.overrides) || {};
    // Longest names first so the most specific listing wins containment ties.
    const idx = allPlaces
        .map(p => ({ slug: placeSlug(p), n: normVenue(p.name), addr: normVenue((p.address||'').split(',')[0]) }))
        .filter(x => x.n)
        .sort((a,b) => b.n.length - a.n.length);
    const now = Date.now();
    const unmatched = new Set();
    allEvents.forEach(ev => {
        const loc = normVenue(ev.location);
        if (!loc) return;
        let slug = aliases[loc] || null;
        if (!slug){ const hit = idx.find(x => x.n === loc); if (hit) slug = hit.slug; }
        if (!slug){ const hit = idx.find(x => x.addr && x.addr.length >= 8 && (' '+loc+' ').includes(' '+x.addr+' ')); if (hit) slug = hit.slug; }
        if (!slug){
            const hit = idx.find(x => (x.n.length >= 8 || x.n.includes(' ')) && (' '+loc+' ').includes(' '+x.n+' '));
            if (hit) slug = hit.slug;
        }
        if (!slug){ unmatched.add(loc); return; }
        // Tier-1 handle for the event-modal Directions resolver (2026-08-07):
        // stamped on EVERY matched event, before the today+future gate below,
        // so past events' modals resolve directions too.
        ev._venuePlace = slug;
        const t = new Date(ev.date).getTime();
        if (isNaN(t) || t < now - 86400000) return;   // today + future only
        if (!_placeEvents.has(slug)) _placeEvents.set(slug, []);
        _placeEvents.get(slug).push({ title: ev.title, t });
    });
    _placeEvents.forEach(list => list.sort((a,b) => a.t - b.t));
    if (unmatched.size) console.debug('venue-match: unmatched locations (alias candidates):', [...unmatched].slice(0,40));
}
function placeEventsToday(p){
    const list = _placeEvents.get(placeSlug(p)) || [];
    const today = new Date().toDateString();
    return list.filter(e => new Date(e.t).toDateString() === today);
}
// Dated place events on a specific ET day (YYYY-MM-DD) — the /food date
// strip's counterpart to placeEventsToday (same _placeEvents map).
function placeEventsOn(p, iso){
    const [y, m, d] = String(iso).split('-').map(Number);
    const key = new Date(y, m - 1, d).toDateString();
    return (_placeEvents.get(placeSlug(p)) || []).filter(e => new Date(e.t).toDateString() === key);
}
function placeNextUpcoming(p){
    const today = new Date().toDateString();
    return (_placeEvents.get(placeSlug(p)) || []).find(e => e.t > Date.now() && new Date(e.t).toDateString() !== today) || null;
}
// The Today-lens predicate — used by BOTH the list filter and the pin filter,
// so the two-spot mirror stays in agreement through one function.
function placeTodayContent(p){ return placeHasSpecialsToday(placeSlug(p)) || placeEventsToday(p).length > 0; }
// Pin tap → pull that place's card up under the map, with a highlight pulse.
window.scrollToPlaceCard = function(p){
    const el = document.querySelector(`#view-places [data-place="${placeSlug(p)}"]`);
    if (!el) return;
    if (el.tagName === 'DETAILS') el.open = true;   // compact row (2026-10-15): a pin tap / search landing opens the card
    el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    el.classList.remove('place-card-flash'); void el.offsetWidth;
    el.classList.add('place-card-flash');
};
// Card tap → focus that place's pin: pan the map and open its popup (the
// reverse of scrollToPlaceCard). Real actions inside a card (links/buttons)
// win over map focus. Places without coords have no marker — silent no-op.
// Programmatic openPopup() does NOT fire the marker's 'click' handler, so
// the two directions cannot feedback-loop.
window.focusPlaceOnMap = function(pOrSlug){
    if (!placesMap) return;
    const slug = typeof pOrSlug === 'string' ? pOrSlug : placeSlug(pOrSlug);
    const m = placesMapMarkerBySlug.get(slug);
    if (!m) return;
    const mapEl = document.getElementById('places-map');
    const box = mapEl.getBoundingClientRect();
    if (box.bottom < 100 || box.top > window.innerHeight) {
        mapEl.scrollIntoView({ behavior: 'smooth', block: 'start' });   // desktop: map can be scrolled away; mobile sticky never is
    }
    const target = m.getLatLng();
    if (placesMapUserDot){
        // Frame BOTH the clicked place and the user's dot — the map answers
        // "where is it relative to me" in one view. maxZoom 17 keeps a
        // next-door pair from zooming to rooftop level.
        placesMap.fitBounds(L.latLngBounds([target, placesMapUserDot.getLatLng()]), { padding: [48, 48], maxZoom: 17 });
    } else {
        // No location dot (permission not granted / never asked): street-level
        // on the place itself — also resolves the ~11 m fan-out ring that
        // co-located listings (shared building) compress into at low zoom.
        placesMap.setView(target, Math.max(placesMap.getZoom(), 16));
    }
    m.openPopup();
};
// One delegated listener per container — attaches once, survives every
// innerHTML re-render, and works for all three data-place card templates.
['places-container', 'housing-container'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.addEventListener('click', ev => {
        const sum = ev.target.closest('summary');
        if (sum && sum.parentElement && sum.parentElement.classList.contains('place-row')) {
            // Compact row (2026-10-15): the native toggle runs, and the pin
            // follows ONLY when the row is being opened — closing a row must
            // not pan the map.
            if (!sum.parentElement.open) focusPlaceOnMap(sum.parentElement.getAttribute('data-place'));
            return;
        }
        if (ev.target.closest('a,button,summary')) return;   // summary, NOT details: a details ancestor swallowed every campus-group card tap (fixed 2026-08-07)
        const card = ev.target.closest('[data-place]');
        if (card) focusPlaceOnMap(card.getAttribute('data-place'));
    });
});

// "My location": one-shot browser geolocation per tap (no continuous watch).
// The position is used entirely client-side — a dot on the map — and is never
// stored or transmitted. Out-of-area locations (basemap only covers the
// extract bbox, and maxBounds clamps panning) get a message, not a marker.
// Frame the map around whatever pins are currently visible (lens results).
// One pin gets a clean setView; maxZoom 16 keeps two adjacent pins from
// zooming to rooftop level; zero coordful pins leaves the view alone.
function placesMapFitVisible(){
    if (!placesMap) return;
    const pts = [];
    placesMapMarkerBySlug.forEach(m => pts.push(m.getLatLng()));
    if (!pts.length) return;
    if (pts.length === 1){ placesMap.setView(pts[0], 16); return; }
    placesMap.fitBounds(L.latLngBounds(pts), { padding: [24, 24], maxZoom: 16 });
}

function placesMapLocate(){
    if (!placesMap) return;
    if (!('geolocation' in navigator)){ placesMapOnLocationError({ code: 2 }); return; }
    placesMap.locate({ setView: false, enableHighAccuracy: true, timeout: 10000 });
}
function placesMapOnLocation(e){
    console.debug('locate:', e.latlng ? (e.latlng.lat.toFixed(5) + ',' + e.latlng.lng.toFixed(5)) : e.latlng, 'accuracy(m)', Math.round(e.accuracy || 0));
    if (placesMapUserDot){ placesMap.removeLayer(placesMapUserDot); placesMapUserDot = null; }
    if (placesMapUserAcc){ placesMap.removeLayer(placesMapUserAcc); placesMapUserAcc = null; }
    if (!L.latLngBounds(PLACES_MAP_CFG.bounds).contains(e.latlng)){   // NB: the config key is `bounds`; `maxBounds` is only the Leaflet OPTION name fed from it at init
        L.popup().setLatLng(placesMap.getCenter())
            .setContent('<div style="font-weight:700;margin-bottom:2px;">Outside the map area</div><div class="map-popup-meta">Your location is outside Millersville, so there’s nothing to show here.</div>')
            .openOn(placesMap);
        return;
    }
    // Cap the accuracy circle at 150 m: desktop Wi-Fi positioning can report
    // kilometers of uncertainty, and an honest circle that big swallows the
    // whole town and reads as a broken map. The dot rides zIndexOffset 1000
    // so it can never hide under a business pin.
    placesMapUserAcc = L.circle(e.latlng, { radius: Math.min(e.accuracy || 30, 150), weight: 1, color: '#2a6df4', fillColor: '#2a6df4', fillOpacity: 0.08 }).addTo(placesMap);
    placesMapUserDot = L.marker(e.latlng, {
        icon: L.divIcon({ className: '', html: '<div class="map-user-dot" title="You are here"></div>', iconSize: [18, 18], iconAnchor: [9, 9] }),
        interactive: false, keyboard: false, zIndexOffset: 1000
    }).addTo(placesMap);
    placesMap.setView(e.latlng, Math.max(placesMap.getZoom(), 17));   // street level — a real "take me to me", never zooms OUT
}
function placesMapOnLocationError(err){
    if (!placesMap) return;
    // Geolocation error codes: 1 = permission blocked (browser/site level),
    // 2 = position unavailable (usually the OS location service, common on
    // desktop PCs), 3 = timeout. Saying WHICH one turns a dead end into a fix.
    const code = err && err.code;
    const raw = (err && err.message) ? String(err.message) : '';
    let msg;
    if (code === 1 && /permissions? policy/i.test(raw)){
        // The document itself carries a Permissions-Policy header that excludes
        // geolocation — the browser never prompts. Fix the header (.htaccess or
        // host-level security headers), not the browser settings.
        msg = 'The site is blocking geolocation via a Permissions-Policy header — this is server config (.htaccess / host security headers), not a browser setting.';
    } else if (code === 1){
        msg = 'Location is blocked for this site. Click the padlock → Site settings → Location → Allow — and if there was never a prompt, check the browser’s own location setting too.';
    } else if (code === 3){
        msg = 'Locating timed out — try again in a moment.';
    } else {
        msg = 'Your device couldn’t determine a position. On desktop PCs this usually means the operating system’s location service is off (Windows: Settings → Privacy & security → Location).';
    }
    const detail = raw ? '<div class="map-popup-meta" style="opacity:.65;font-size:11px;margin-top:3px;">' + raw.replace(/</g, '&lt;') + '</div>' : '';
    L.popup().setLatLng(placesMap.getCenter())
        .setContent('<div style="font-weight:700;margin-bottom:2px;">Location unavailable</div><div class="map-popup-meta">' + msg + '</div>' + detail)
        .openOn(placesMap);
}

// ============================ END DIRECTORY MAP ============================

// Hide directory category chips that have no listings at all, so the Filter menu
// reflects what's actually in the directory instead of ~18 categories (many empty).
// Pruned by data + AUDIENCE: a category stays only if a loaded place in it is
// visible to the current viewer (or, for Housing, if housing.json produced cards).
// The MBA/Marauder-Gold lens toggles do NOT prune (transient — pruning on those
// would flicker the menu). Reads each button's data-cat (set in index.html).
// Idempotent; called after the parallel data load in initApp() and on affiliation switch.
function pruneEmptyPlaceCategories(){
    const menu = document.getElementById('places-filter-menu');
    if (!menu) return;
    // Mode-aware (2026-10-16): only the current mode's rows count, and only
    // the current mode's vocabulary shows (data-mode="local" | "campus";
    // items with no data-mode — All Categories — show in both).
    const rows = (allPlaces || []).filter(p => p && placeAudienceVisible(p) && placeInMode(p));
    const present = new Set(placesCampusMode
        ? rows.map(p => p.campusType && (CAMPUS_FILTER_PREFIX + p.campusType)).filter(Boolean)
        : rows.map(p => p.category).filter(Boolean));
    const hc = document.getElementById('housing-container');
    if (!placesCampusMode && hc && hc.children.length) present.add('Housing');
    const mode = placesCampusMode ? 'campus' : 'local';
    menu.querySelectorAll('.filter-menu-item').forEach(b => {
        const m = b.dataset.mode;
        if (m && m !== mode) { b.style.display = 'none'; return; }   // other vocabulary
        const cat = b.dataset.cat;
        if (!cat || cat === 'All') { b.style.display = ''; return; }   // never hide "All Categories" (or the Food & Drink ↗ nav item in Local)
        b.style.display = present.has(cat) ? '' : 'none';
    });
}

window.setPlacesFilter=function(cat,btn){
    placesFilter=cat;
    // Highlight the chosen menu item.
    document.querySelectorAll('#places-filter-menu .filter-menu-item').forEach(b=>b.classList.remove('active'));
    if (btn) btn.classList.add('active');
    // Reflect the active category on the Filter button (e.g. "Food ▾") so the
    // current filter is visible without a category row. "All" → plain "Filter".
    const label = document.getElementById('places-filter-toggle');
    if (label){
        const txt = (cat === 'All') ? 'Filter' : (btn ? btn.textContent.trim() : cat);
        label.innerHTML = `${txt} <span id="places-filter-arrow">▾</span>`;
    }
    // Close the menu after choosing.
    const menu = document.getElementById('places-filter-menu');
    if (menu) menu.style.display = 'none';
    renderPlaces();
    placesMapFitVisible();   // frame the chip's pin set — pins were just rebuilt inside renderPlaces (refreshPlacesMap); matches the lens toggles' reframe behavior (2026-08-07)
};

// Marauder Gold filter — ANDs with the category chip. When active, only entries
// flagged `marauderGold:true` show, split into On Campus / Off Campus sections.
// Housing is hidden entirely since apartments don't accept MG for rent.
function updatePlacesFilterNote(){
    const note = document.getElementById('places-filter-note');
    if (!note) return;
    if (placesMBAMode) note.textContent = 'Showing only verified businesses.';
    else if (placesMGMode) note.textContent = placesCampusMode ? 'Showing on-campus places that accept Marauder Gold.' : 'Showing only businesses that accept Marauder Gold.';
    else if (placesCampusMode) note.textContent = 'Campus map — buildings, dining & services on campus. Tap 🏛 Campus again for the town.';
    else note.textContent = '';
}

// Single source of truth for "what specials does <place> have today" — used
// by buildFoodCard's specials box, the home rail, AND the Today lens (list +
// map pins), so no surface can disagree. All rules are data-driven off the
// entry itself (specials.json / place-specials.json):
//   • closedDays: [] of weekday names — closed day ⇒ no items at all
//     (generalizes the old hardcoded VFW closed-Sun/Mon rule).
//   • "(Fri only)"-style day tags on items age out once that day has passed
//     within the Monday-start week (generalizes the old VFW Saturday rule —
//     a Fri-only item still previews Tue–Fri, drops Sat/Sun).
//   • until: "HH:MM" 24h ET — after that time today the standing items drop,
//     except items whose text contains "all day" (lunch-board cutoff).
//   • Order: daily → recurring → weekly (matches the old VFW display; the
//     other legacy entries never had both, so nothing visibly moved).
// sp.daily is spread-copied so pushes never mutate the shared object.
// ---- Structured business hours (sheet hours_mon..hours_sun) ---------------
// Listings may carry .hours = {mon:"11:00-21:00", tue:"closed", ...} emitted
// by sync-directory.js. Ranges are 24h ET; end "24:00" allowed; end < start
// means past midnight (spills into the next day); "00:00-24:00" = 24 hours;
// comma-joined = split hours. A missing day makes NO claim. All "now" math
// is pinned to America/New_York via Intl so a traveler's device clock can't
// flip the Open/Closed badge. No .hours (or unparseable) → all of this
// renders nothing, matching the lat/lng fail-quiet convention.
const HOURS_DAY_KEYS = ['sun','mon','tue','wed','thu','fri','sat'];   // Date.getDay() order
function hoursNowET(){
    try {
        const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date());
        const get = t => (parts.find(p => p.type === t) || {}).value || '';
        const dayIdx = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'].indexOf(get('weekday'));
        const mins = parseInt(get('hour'), 10) * 60 + parseInt(get('minute'), 10);
        if (dayIdx >= 0 && isFinite(mins)) return { dayIdx, mins };
    } catch (e) { /* ancient browser without timeZone support — fall through */ }
    const d = new Date();
    return { dayIdx: d.getDay(), mins: d.getHours() * 60 + d.getMinutes() };
}
function hoursParseRanges(v){
    if (!v || v === 'closed') return [];
    return String(v).split(',').map(s => s.trim()).map(r => {
        const m = r.match(/^(\d{2}):(\d{2})-(\d{2}):(\d{2})$/);
        return m ? { start: +m[1]*60 + +m[2], end: +m[3]*60 + +m[4] } : null;
    }).filter(Boolean);
}
function hoursFmtMins(m){
    m = ((m % 1440) + 1440) % 1440;
    const h24 = Math.floor(m / 60), mm = m % 60, ap = h24 >= 12 ? 'PM' : 'AM';
    let h = h24 % 12; if (h === 0) h = 12;
    return h + (mm ? ':' + String(mm).padStart(2, '0') : '') + ' ' + ap;
}
function hoursFmtRanges(v){
    return hoursParseRanges(v).map(r => hoursFmtMins(r.start) + '–' + hoursFmtMins(r.end)).join(', ');
}
// Open-now check. Today's ranges: normal (end>start) span start..end; past-
// midnight (end<=start) is open from start onward. Yesterday's past-midnight
// ranges cover the early-morning spillover (Jack's 20:00-02:00 at Sat 1 AM).
function hoursOpenNow(hours){
    const now = hoursNowET();
    const today = hours[HOURS_DAY_KEYS[now.dayIdx]];
    const yest  = hours[HOURS_DAY_KEYS[(now.dayIdx + 6) % 7]];
    if (today === undefined && yest === undefined) return null;   // no data for the relevant days
    for (const r of hoursParseRanges(today)){
        if (r.end > r.start ? (now.mins >= r.start && now.mins < r.end) : (now.mins >= r.start))
            return { open: true, until: r.end > r.start ? r.end : r.end + 1440 };
    }
    for (const r of hoursParseRanges(yest)){
        if (r.end <= r.start && now.mins < r.end) return { open: true, until: r.end };
    }
    return { open: false };
}
// Inner text for the 🕐 line ('' = render nothing). Shared by both card
// builders and both popup surfaces so status logic lives in ONE place.
function placeHoursText(p){
    const _eh = placeEffectiveHours(p);
    if (!_eh) return '';
    const st = hoursOpenNow(_eh);
    if (!st) return '';
    const todayVal = _eh[HOURS_DAY_KEYS[hoursNowET().dayIdx]];
    const r0 = hoursParseRanges(todayVal || '')[0];
    if (st.open && r0 && r0.start === 0 && r0.end === 1440)
        return '<span style="color:#15803d;font-weight:700;">Open 24 hours</span>';
    if (st.open)
        return '<span style="color:#15803d;font-weight:700;">Open</span> · until ' + hoursFmtMins(st.until);
    if (todayVal === 'closed')
        return '<span style="color:#b91c1c;font-weight:700;">Closed</span> today';
    if (todayVal === undefined) return '';   // closed per yesterday's spillover, today unknown — say nothing
    return '<span style="color:#b91c1c;font-weight:700;">Closed</span> · today ' + hoursFmtRanges(todayVal);
}
function placeHoursLineHtml(p){
    const t = placeHoursText(p);
    return t ? `<p style="font-size:0.8rem;color:var(--text-muted);margin-bottom:4px;">🕐 ${t}</p>` : '';
}
// Weekly hours table (Mon-first), today's row highlighted. '—' = no data
// for that day (makes no claim); '00:00-24:00' reads as Open 24 hours.
const HOURS_TABLE_ORDER = ['mon','tue','wed','thu','fri','sat','sun'];
const HOURS_DAY_LABELS = { mon:'Mon', tue:'Tue', wed:'Wed', thu:'Thu', fri:'Fri', sat:'Sat', sun:'Sun' };
// Compact time for the horizontal table only: 10:30a, 8p, 12p.
function hoursFmtMinsCompact(m){
    m = ((m % 1440) + 1440) % 1440;
    const h24 = Math.floor(m / 60), mm = m % 60, ap = h24 >= 12 ? 'p' : 'a';
    let h = h24 % 12; if (h === 0) h = 12;
    return h + (mm ? ':' + String(mm).padStart(2, '0') : '') + ap;
}
// Horizontal weekly hours table, Sun→Sat columns, today's column highlighted.
// Always visible (no disclosure). '—' = no data; split hours stack via <br>.
function placeHoursTableHtml(p){
    const _eh = placeEffectiveHours(p);
    if (!_eh) return '';
    const order = ['sun','mon','tue','wed','thu','fri','sat'];
    const labels = { sun:'Sun', mon:'Mon', tue:'Tue', wed:'Wed', thu:'Thu', fri:'Fri', sat:'Sat' };
    const todayKey = HOURS_DAY_KEYS[hoursNowET().dayIdx];
    const hlTh = 'background:var(--gold-soft, rgba(212,175,55,0.16));';
    const cell = 'padding:3px 4px;text-align:center;border-left:1px solid var(--border);';
    const head = order.map(d =>
        `<th style="${cell}font-weight:${d===todayKey?'700':'600'};${d===todayKey?hlTh:''}">${labels[d]}</th>`).join('');
    const body = order.map(d => {
        const v = _eh[d];
        const txt = v === undefined ? '—'
            : v === 'closed' ? 'Closed'
            : v === '00:00-24:00' ? '24 hrs'
            : hoursParseRanges(v).map(r => hoursFmtMinsCompact(r.start) + '–' + hoursFmtMinsCompact(r.end)).join('<br>');
        return `<td style="${cell}${d===todayKey?hlTh+'font-weight:700;':''}">${txt}</td>`;
    }).join('');
    return `<table style="border-collapse:collapse;width:100%;font-size:0.68rem;color:var(--text);margin:4px 0 2px;border:1px solid var(--border);border-radius:var(--radius-sm);overflow:hidden;"><tr>${head}</tr><tr>${body}</tr></table>`;
}
// Short status line + always-visible horizontal table. The `open` param is
// retained for call-site compatibility but no longer changes behavior.
function placeHoursDetailsHtml(p, open){
    const _eh = placeEffectiveHours(p);
    if (!_eh) return '';
    const st = hoursOpenNow(_eh);
    if (!st) return '';
    const todayVal = _eh[HOURS_DAY_KEYS[hoursNowET().dayIdx]];
    const r0 = hoursParseRanges(todayVal || '')[0];
    let status;
    if (st.open && r0 && r0.start === 0 && r0.end === 1440)
        status = '<span style="color:#15803d;font-weight:700;">Open 24 hours</span>';
    else if (st.open)
        status = '<span style="color:#15803d;font-weight:700;">Open</span> · until ' + hoursFmtMins(st.until);
    else if (todayVal === undefined)
        status = '';   // today's cell unknown (closed only per yesterday's) — no claim, same rule as placeHoursText
    else
        status = '<span style="color:#b91c1c;font-weight:700;">Closed</span>';
    return `<div style="font-size:0.8rem;color:var(--text-muted);margin-bottom:4px;">${status ? '🕐 ' + status : ''}${placeHoursTableHtml(p)}</div>`;
}
// Directory sort rank from open state: open (0) → closed (1) → unknown (2).
// Places without structured hours rank unknown, so hours-less listings keep
// their old alphabetical spot at the end of each open-state band.
function hoursSortRank(p){
    const _eh = placeEffectiveHours(p);
    if (!_eh) return 2;
    const st = hoursOpenNow(_eh);
    return st ? (st.open ? 0 : 1) : 2;   // open, closed, unknown
}
// ---- Academic-calendar hours resolution (2026-07-23) ----------------------
// MU's calendar follows a stable tradition (verified vs registrar 2025-2027):
// fall classes start the 4th MONDAY of August; spring commencement is the
// SATURDAY of the week containing the first Monday of May. Both boundaries
// are COMPUTED here — the warn-only cross-check in scrape.js compares them
// against MU's own calendar feed and flags any deviation in the Action log.
// If MU ever deviates, add a SUMMER_OVERRIDES entry; the math stays the
// default. Summer window = the day after commencement through the day
// before fall classes, inclusive. All "today" reads are ET-pinned.
function hoursTodayISO(){
    try {
        return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());
    } catch (e) { /* ancient browser — fall through to device-local */ }
    const d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth()+1).padStart(2,'0') + '-' + String(d.getDate()).padStart(2,'0');
}
function isoAddDays(iso, n){
    const [y, m, d] = String(iso).split('-').map(Number);
    const t = new Date(Date.UTC(y, m - 1, d + n));
    return t.getUTCFullYear() + '-' + String(t.getUTCMonth()+1).padStart(2,'0') + '-' + String(t.getUTCDate()).padStart(2,'0');
}
// MIRRORED (warn-only) as muFallStartISO/muCommencementISO in scrape.js —
// drift there mis-warns in the Action log, never mis-renders the site.
function muFallStartISO(year){
    const dow = new Date(Date.UTC(year, 7, 1)).getUTCDay();      // Aug 1
    const firstMonday = 1 + ((8 - dow) % 7);
    return year + '-08-' + String(firstMonday + 21).padStart(2,'0');   // 4th Monday
}
function muCommencementISO(year){
    const dow = new Date(Date.UTC(year, 4, 1)).getUTCDay();      // May 1
    const firstMonday = 1 + ((8 - dow) % 7);
    return year + '-05-' + String(firstMonday + 5).padStart(2,'0');    // that week's Saturday
}
// Hand override, used ONLY if MU deviates from tradition (the scrape.js
// cross-check warning is the trigger). e.g. { 2028: { from:'2028-05-14', to:'2028-08-27' } }
const SUMMER_OVERRIDES = {};
function muSummerWindow(year){
    if (SUMMER_OVERRIDES[year]) return SUMMER_OVERRIDES[year];
    return { from: isoAddDays(muCommencementISO(year), 1), to: isoAddDays(muFallStartISO(year), -1) };
}
function isoInMuSummer(iso){
    const w = muSummerWindow(+String(iso).slice(0, 4));
    return iso >= w.from && iso <= w.to;
}
// Academic-break closures for break_closed listings. ESTIMATES aligned with
// jesus-dogs.activeRanges AND the-hub.activeRanges (place-specials.json) —
// tune ALL THREE at the twice-yearly registrar check (manifest §8). Inclusive ISO ranges; year-spanning
// winter break works via full-ISO string comparison. Summer is NOT a break —
// it has its own tier (summer_hours_ cells / inheritance) above.
const MU_BREAK_RANGES = [
    { from: '2026-11-26', to: '2026-11-29' },   // Thanksgiving 2026
    { from: '2026-12-18', to: '2027-01-18' },   // Winter break 2026-27
    { from: '2027-03-29', to: '2027-04-03' },   // Spring break 2027
];
function isoInMuBreak(iso){
    return MU_BREAK_RANGES.some(r => iso >= r.from && iso <= r.to);
}
// THE resolver: every hours-reading surface goes through the shared helpers
// (placeHoursText / placeHoursDetailsHtml / hoursSortRank), which now call
// this instead of reading p.hours directly. Waterfall per DAY, resolved
// against each table column's actual calendar date this ET week (so a
// boundary week — break ends Wednesday, fall starts Monday — shows each
// column correctly, not a whole-set flip):
//   0. dated breakHours entry covering the date       → that entry's
//      hours (sheet `break_hours`, 2026-12-22) — wins over everything
//      below, so a break_closed place can still open for part of a break
//   1. breakClosed listing + date in MU_BREAK_RANGES  → closed
//   2. date in the computed summer window             → summer_hours_ cell,
//      blank cell INHERITS that day's regular cell (per-day inheritance)
//   3. otherwise                                      → regular hours cell
// No base AND no summer hours → null (breakClosed alone makes no claim).
// Fast path: listings with neither summerHours nor breakClosed return
// p.hours untouched — the 53 existing hours listings behave identically.
// One calendar date's hours cell (undefined = no claim). THE per-date
// waterfall — placeEffectiveHours builds this week's table from it and
// foodOpenStateOn asks it about the previewed day, so no surface resolves
// a date any other way. On overlapping breakHours entries the LATER one
// in the sheet cell wins. A listing with ONLY dated entries (the SMC)
// shows hours while an entry covers the week and nothing afterwards.
function placeHoursCellOn(p, iso){
    if (!p || typeof p !== 'object') return undefined;
    iso = String(iso);
    if (Array.isArray(p.breakHours)){
        let dated;
        for (const s of p.breakHours){
            if (s && typeof s.hours === 'string' && iso >= s.from && iso <= s.to) dated = s.hours;
        }
        if (dated !== undefined) return dated;
    }
    const base = (p.hours && typeof p.hours === 'object') ? p.hours : null;
    const summer = (p.summerHours && typeof p.summerHours === 'object') ? p.summerHours : null;
    if (!base && !summer) return undefined;   // breakClosed alone makes no claim
    const [y, m, d] = iso.split('-').map(Number);
    const key = HOURS_DAY_KEYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
    if (p.breakClosed && isoInMuBreak(iso)) return 'closed';
    if (summer && isoInMuSummer(iso)) return (summer[key] !== undefined) ? summer[key] : (base ? base[key] : undefined);
    return base ? base[key] : undefined;
}
function placeEffectiveHours(p){
    if (!p || typeof p !== 'object') return null;
    const base = (p.hours && typeof p.hours === 'object') ? p.hours : null;
    const summer = (p.summerHours && typeof p.summerHours === 'object') ? p.summerHours : null;
    const dated = Array.isArray(p.breakHours) && p.breakHours.length > 0;
    if (!base && !summer && !dated) return null;
    if (!summer && !p.breakClosed && !dated) return base;
    const todayISO = hoursTodayISO();
    const todayIdx = hoursNowET().dayIdx;
    const out = {};
    for (let i = 0; i < 7; i++){
        const v = placeHoursCellOn(p, isoAddDays(todayISO, i - todayIdx));
        if (v !== undefined) out[HOURS_DAY_KEYS[i]] = v;
    }
    return Object.keys(out).length ? out : null;
}
const SPECIALS_DAY_IDX = {Monday:0,Tuesday:1,Wednesday:2,Thursday:3,Friday:4,Saturday:5,Sunday:6};
// previewIso (2026-10-05, /food date strip): an ET YYYY-MM-DD when the caller is
// rendering a day OTHER than today. Three things change in preview: weekly
// blocks are bounded by their exclusive weeklyValidThrough (so a dated
// preview never shows an expired week), the `until` clock gate is skipped,
// and "(Fri only)" items match their day EXACTLY instead of "show through".
// Omitted/null = today, identical to the pre-strip behavior.
function placesSpecialsItemsFor(sp, dayName, previewIso, ignore21){   // ignore21 (2026-11-13): raw list incl. 🍺, for the in-card toggle
    if (!sp) return [];
    if (Array.isArray(sp.closedDays) && sp.closedDays.includes(dayName)) return [];
    let items = [];
    if (sp.daily && sp.daily[dayName]) items = [...sp.daily[dayName]];
    if (sp.recurring && sp.recurring[dayName]) items.push(`🔁 ${sp.recurring[dayName]}`);
    if (sp.weekly && sp.weekly.length > 0 && !(previewIso && sp.weeklyValidThrough && String(previewIso) >= String(sp.weeklyValidThrough))) items = [...items, ...sp.weekly];
    // 21+ gate: any item containing 🍺 is alcohol-flagged (data convention,
    // documented in place-specials.json _format) and hidden for EVERY viewer
    // until they opt in via the Food page's "Show 21+ drink specials"
    // toggle (moved there from ⚙️ 2026-11-12). This one filter point covers the home rail, both card
    // specials boxes, the Today lens, and the map pins — they all flow
    // through this function. Also catches recurring items ("🔁 🍺 ...").
    if (!show21Plus && !ignore21) items = items.filter(i => !i.includes('🍺'));
    // Time-of-day gate (2026-09-08): optional entry-level `until` ("HH:MM",
    // 24h ET). Once that clock time has passed TODAY, the entry's standing
    // items drop — a lunch board shouldn't greet a dinner browser. Items whose
    // text contains "all day" are exempt (House of Pizza's Thursday draft:
    // "(all day till midnight)"). Fires only when dayName is the current ET
    // weekday (every caller passes today; a future-preview caller must not be
    // clipped by the current clock). A malformed `until` is ignored — fails
    // OPEN, since showing lunch at 5 PM beats hiding it at noon. Same single
    // enforcement point as the 21+ gate, so the rail, both card boxes, the
    // Today lens, the rail popup, and the pins can never disagree.
    const untilM = typeof sp.until === 'string' ? sp.until.match(/^(\d{2}):(\d{2})$/) : null;
    if (untilM && !previewIso) {
        const nowET = hoursNowET();
        const todayName = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'][nowET.dayIdx];
        if (todayName === dayName && nowET.mins >= (+untilM[1]*60 + +untilM[2])) items = items.filter(i => /all day/i.test(i));
    }
    const todayIdx = SPECIALS_DAY_IDX[dayName];
    if (todayIdx !== undefined) {
        items = items.filter(i => {
            const m = i.match(/\((Mon|Tues?|Wed(?:nes)?|Thur?s?|Fri|Sat(?:ur)?|Sun)(?:day)?\.?\s+only\)/i);
            if (!m) return true;
            const idx = {mon:0,tue:1,wed:2,thu:3,fri:4,sat:5,sun:6}[m[1].slice(0,3).toLowerCase()];
            return idx === undefined ? true : (previewIso ? todayIdx === idx : todayIdx <= idx);
        });
    }
    return items;
}
// Slug-keyed wrapper over the global map (specials.json is keyed by directory
// place slug — Hard Rule 11's derivation; callers pass placeSlug(p)).
function placesSpecialsItems(slug, dayName, previewIso, ignore21){
    return placesSpecialsItemsFor((window._placesSpecials || {})[slug], dayName, previewIso, ignore21);
}
function placeHasSpecialsToday(slug){
    return placesSpecialsItems(slug, new Date().toLocaleDateString('en-US',{weekday:'long'})).length > 0;
}

// Synthesize the VFW specials entry from vfw.json (the single source the
// Cowork task maintains) — shared by loadPlaces and loadHomeSpecials, always
// overriding the scrape-time block in specials.json. Weekly items honor the
// exclusive validThrough like every other weekly block (an expired week drops
// the weekly list but keeps the evergreen recurring themes). Stored under the
// 'vfw-post-7294' slug = the directory row's slug; if that row is renamed,
// freeze its slug via the sheet's explicit `slug` column.
function vfwSpecialsEntryFromJson(vfw){
    if (!(vfw && vfw.weeklySpecials)) return null;
    const vt = vfw.weeklySpecials.validThrough ? new Date(vfw.weeklySpecials.validThrough + 'T00:00:00-04:00') : null;
    const current = vt && new Date() < vt;
    return {
        name: 'VFW Post 7294',
        audience: 'locals',
        closedDays: ['Sunday','Monday'],
        note: vfw.note || '',
        weekly: current ? (vfw.weeklySpecials.items || []) : [],
        weeklyDateRange: current ? (vfw.weeklySpecials.dateRange || '') : '',
        weeklyValidThrough: current ? (vfw.weeklySpecials.validThrough || '') : '',   // bounds the /food date-strip preview
        recurring: vfw.recurring || {}
    };
}

// (togglePlacesToday / the 🔥 Today lens retired 2026-10-16 — today's
// specials and events live on /food and /events; its toolbar slot is the
// 🏛 Campus mode toggle. /map?today=1 now just lands on /map.)

// (openPlacesToday retired 2026-08-27 — the home rail's "View all →" now
// switches straight to /food, leaving it caller-less. The /map?today=1 deep
// link never used it: the initial router calls togglePlacesToday directly.)
// Map filter menu → Food page: the Filter dropdown's "Food & Drink ↗" item
// navigates instead of filtering — /food presents food data better for both
// audiences (cards, menus, mobile ordering). Map-side food pins stay
// reachable via All or the 🔥 Today lens. Close the menu and reset the arrow
// (togglePlacesFilters flipped it to ▴ on open) BEFORE leaving, so returning
// to the Map doesn't show "Filter ▴" over a closed menu.
window.openFoodFromMap=function(){
    const menu=document.getElementById('places-filter-menu');
    if(menu) menu.style.display='none';
    const arrow=document.getElementById('places-filter-arrow');
    if(arrow) arrow.textContent='▾';
    switchView('food');
};

window.togglePlacesMarauderGold=function(){
    placesMGMode=!placesMGMode;
    if(placesMGMode){ placesMBAMode=false; const m=document.getElementById('places-mba-toggle'); if(m) m.classList.remove('active'); }   // MG ANDs with the Local/Campus mode (2026-10-16)
    const btn=document.getElementById('places-mg-toggle');
    if(btn) btn.classList.toggle('active', placesMGMode);
    updatePlacesFilterNote();
    renderPlaces();
    placesMapFitVisible();   // ON: frame MG places; OFF: frame every listed place
    window.scrollTo(0, 0);   // lens re-render can shrink the list; don't strand the viewport below it
};

window.togglePlacesMBA=function(){
    placesMBAMode=!placesMBAMode;
    if(placesMBAMode){ placesMGMode=false; const g=document.getElementById('places-mg-toggle'); if(g) g.classList.remove('active'); }
    const btn=document.getElementById('places-mba-toggle');
    if(btn) btn.classList.toggle('active', placesMBAMode);
    updatePlacesFilterNote();
    renderPlaces();
};

// Let each directory card size to its own content instead of stretching to the
// tallest card in its row — that row-stretch is what left a plain card with a
// big empty body when it sat next to a card with a tall specials/deals box.
// IMPORTANT: only do this when the container lays out in a ROW (CSS grid, or
// flex-wrap row) — i.e. desktop/tablet. On a single-column mobile flex-column,
// align-items controls the horizontal axis, so forcing 'start' there would
// shrink cards off full-width. We detect the current layout and re-check on
// resize so switching between breakpoints stays correct.
let _placesFitResizeBound = false;
function applyPlacesCardFit(pc){
    if (!pc) return;
    const cs = getComputedStyle(pc);
    const isGrid = cs.display.indexOf('grid') !== -1;
    const isRowFlex = cs.display.indexOf('flex') !== -1 && cs.flexDirection.indexOf('column') === -1;
    if (isGrid || isRowFlex) pc.style.alignItems = 'start';
    else pc.style.removeProperty('align-items'); // mobile column — keep full-width stretch
    if (!_placesFitResizeBound) {
        _placesFitResizeBound = true;
        let t;
        window.addEventListener('resize', () => {
            clearTimeout(t);
            t = setTimeout(() => applyPlacesCardFit(document.getElementById('places-container')), 150);
        });
    }
}

function renderPlaces(){
    renderHousing();        // §9: housing tracks audience + affiliation switches
    refreshPlacesMap();     // pins mirror the same filters as the list (no-op until map init)
    // Marauder Gold is an MU campus payment card. Default-marauder
    // (2026-08-24): the toggle shows for undecided viewers too — only
    // confirmed townies hide it; if a townie somehow had MG mode active,
    // drop it so they're not stuck in a filtered view with no toggle.
    const campusBtn = document.getElementById('places-campus-toggle');
    if (campusBtn){ campusBtn.classList.toggle('active', placesCampusMode); campusBtn.setAttribute('aria-pressed', placesCampusMode ? 'true' : 'false'); }
    const mgBtn = document.getElementById('places-mg-toggle');
    const showMG = viewerIsMarauder();
    if (mgBtn) mgBtn.style.display = showMG ? '' : 'none';
    if (!showMG && placesMGMode) {
        placesMGMode = false;
        if (mgBtn) mgBtn.classList.remove('active');
    }

    const hc=document.getElementById('housing-container');
    const pc=document.getElementById('places-container');
    applyPlacesCardFit(pc);
    const specials = window._placesSpecials || {};
    const dayName = new Date().toLocaleDateString('en-US',{weekday:'long'});

    // Marauder Gold mode short-circuits the normal flow. Housing is hidden
    // (no MG-accepting apartments), the Campus Cupboard pin is skipped (not an
    // MG vendor), and the remaining MG-accepting places are grouped into
    // labeled On Campus / Off Campus sections. The category chip still applies
    // — MG ANDs with whatever category is selected (Food, Education, etc.).
    if(placesMGMode){
        hc.style.display='none';
        pc.style.display='';
        pc.classList.remove('card-grid'); pc.classList.add('place-list');   // MG mode: compact rows too (2026-10-16)
        let mgFiltered = allPlaces.filter(p => p.marauderGold === true).filter(placeInMode);   // ANDs with Local/Campus
        if(placesFilter !== 'All'){
            mgFiltered = mgFiltered.filter(placeMatchesCategory);
        }
        // Respect audience targeting here too (listing's own, else MBA member).
        mgFiltered = mgFiltered.filter(p => placeAudienceVisible(p));
        const buildCard = p => placeRowHtml(p, (p.placeType==='food') ? buildFoodCard(p, specials, dayName) : buildServiceCard(p));
        const onCampus  = mgFiltered.filter(p => p.onCampus === true);
        const offCampus = mgFiltered.filter(p => p.onCampus !== true);
        let html = '';
        if(onCampus.length){
            html += `<div class="day-group-header">On Campus<span class="day-count">${onCampus.length} place${onCampus.length===1?'':'s'}</span></div>`;
            html += onCampus.map(buildCard).join('');
        }
        if(offCampus.length){
            html += `<div class="day-group-header">Off Campus<span class="day-count">${offCampus.length} place${offCampus.length===1?'':'s'}</span></div>`;
            html += offCampus.map(buildCard).join('');
        }
        pc.innerHTML = html || '<p class="empty-state">No Marauder Gold places match this filter.</p>';
        return;
    }

    // Housing visibility
    if((placesFilter==='All' || placesFilter==='Housing') && !placesMBAMode && !placesCampusMode){   // housing is a Local-mode section (2026-10-16)
        hc.style.display='';
    } else {
        hc.style.display='none';
    }

    if(placesFilter==='Housing'){
        pc.style.display='none';
        return;
    }
    pc.style.display='';

    // Filter places by category
    let filtered = placesFilter==='All' ? allPlaces : allPlaces.filter(placeMatchesCategory);

    // MBA member lens: when active, show only businesses that are MBA members.
    if(placesMBAMode){
        filtered = filtered.filter(p => getMembership(p.name));
    }

    // Local / Campus mode (2026-10-16): same predicate as the pins.
    filtered = filtered.filter(placeInMode);

    // Audience targeting: drop listings whose audience excludes the current
    // viewer. A listing's own `audience` wins; otherwise its MBA member audience
    // applies; non-targeted listings always pass. Unset affiliation is treated as
    // townie here (Directory-specific convention — see placeAudienceVisible).
    filtered = filtered.filter(p => placeAudienceVisible(p));

    // Directory order: food before services (outermost, unchanged), then
    // open → closed → unknown within each section (hoursSortRank — open
    // places float to the top of their section), then alphabetical. Spotlight
    // buyers still get an enhanced card (logo, gold border) via getSpotlight()
    // in the card builders, but are NOT forced to the top — the directory
    // stays a fair, predictable listing.
    filtered.sort((a,b) =>
        ((a.placeType==='food'?0:1)-(b.placeType==='food'?0:1)) ||
        (hoursSortRank(a) - hoursSortRank(b)) ||
        a.name.localeCompare(b.name)
    );

    // Campus Cupboard pinned card — marauders only, shown in All and Campus
    // views (it's a free grocery store inside the HUB). Skipped for townies
    // and for filter views that exclude food (e.g. Services). The Food & Drink
    // arm was retired 2026-08-27 with the filter value itself — that dropdown
    // item now navigates to /food (see openFoodFromMap).
    let cupboardCard = '';
    if (!placesMBAMode && cupboardTodayVisible() && placesFilter === 'All') {   // both modes (2026-10-16)
        cupboardCard = buildCampusCupboardCard(dayName);
    }

    // (The collapsed 🏛 Campus accordion, 2026-08-07 → 2026-10-16, is retired:
    // Campus mode IS the campus list now.)
    const campusGroup = '';
    // Compact expandable ROWS (2026-10-15) — the /food <details> pattern.
    // The full card is unchanged and lives inside the row; the row is the
    // browse surface, the card the detail surface.
    const cards = filtered.map(p => {
        if (p.placeType === 'food') return placeRowHtml(p, buildFoodCard(p, specials, dayName));
        return placeRowHtml(p, buildServiceCard(p));
    });
    pc.classList.remove('card-grid'); pc.classList.add('place-list');
    const emptyMsg = placesMBAMode
        ? '<p class="empty-state">No verified businesses match this filter.</p>'
        : placesCampusMode
        ? '<p class="empty-state">No campus places match this filter.</p>'
        : '<p class="empty-state">No listings found in this category. Know a local business? <a href="#" onclick="event.preventDefault();openSubmitBusiness();">Add it here →</a></p>';
    if (cupboardCard) cupboardCard = placeRowHtml({ name: 'Campus Cupboard', slug: 'campus-cupboard', category: 'Cupboard', placeType: 'cupboard' }, cupboardCard, { glyph: '🧺', status: '<span style="color:#15803d;font-weight:700;">Open today</span> · free groceries' });
    pc.innerHTML = (cupboardCard + cards.join('') + campusGroup) || emptyMsg;
    // Let each card size to its own content instead of stretching to the tallest
    // card in its row. Equal-height rows looked fine until a card with a big
    // specials/deals box forced its short row-mates to match, leaving an ugly
    // empty void. align-items:start gives the natural-height flow desktop was
    // missing (mobile already had it, being single-column). Works for both grid
    // and flex-wrap layouts; harmless if the container is neither.
    pc.style.alignItems = 'start';
}

// (cupboardHoursObject adapter RETIRED 2026-07-23 — the Cupboard's sheet row
// now carries hours_/summer_hours_/break_closed like every other listing and
// resolves through placeEffectiveHours; superseded infrastructure removed
// outright per the goldBlurb precedent, not dormant UI.)
// Build the Campus Cupboard card for the Places page. Mirrors the food-card
// shape (header + meta + action button); hours render via the shared path.
function buildCampusCupboardCard(dayName) {
    const items = buildCampusCupboardItems(dayName);
    if (!items) return '';   // closed today (weekend) — hide the card entirely
    return `<div class="app-card" style="border-left:4px solid var(--gold);display:flex;flex-direction:column;justify-content:flex-start;">
        <div class="card-body">
            <div class="card-heading"><span style="font-size:1.5rem;">🛒</span><h3 class="card-title">Campus Cupboard</h3></div>
            <p class="card-meta" style="margin-bottom:4px;">📍 Inside The HUB, 121 N George St</p>
            <p class="card-meta">MU students only</p>
            ${placeHoursDetailsHtml(window._cupboard, false)}
            <div class="specials-section"><p style="font-size:0.8rem;font-weight:700;margin-bottom:4px;">Today's Specials (${dayName}):</p><p style="font-size:0.8rem;color:var(--text);margin:2px 0;">• Free groceries — ${items[1]}</p></div>
            <a href="https://www.hubmu.org/free-groceries" target="_blank" rel="noopener" class="btn btn-sm btn-outline" style="font-size:0.78rem;">More info ↗</a>
        </div>
    </div>`;
}

// Shared specials-section renderer for directory cards. Reads the same
// vfw-merged specials object the Today lens uses (window._placesSpecials),
// so food AND service cards (e.g. The Corn Wagon, a Shopping listing) render
// identically — placesSpecialsItems stays the single source of truth for
// closed days, day-only tags, and daily→recurring→weekly order. Returns ''
// when the place has no specials entry or nothing lands on this day.
function placeSpecialsSectionHtml(pslug, dayName, previewIso){
    const sp = (window._placesSpecials || {})[pslug];
    if(!sp) return '';
    const isGrocery = !!(sp.rawDeals && sp.rawDeals.length);
    // Week-list places (John Herr's circular, the Corn Wagon's scraped price
    // sheet) have no per-day shape — the /food date strip leaves them alone:
    // same list every day of the week, rendered as today (Adam, 2026-10-05).
    const isWeekList = isGrocery || !!sp.weeklyFetchedAt;
    const itemsIso = isWeekList ? null : previewIso;
    const itemsDay = isWeekList ? new Date().toLocaleDateString('en-US',{weekday:'long'}) : dayName;
    const items = placesSpecialsItems(pslug, itemsDay, itemsIso);   // single source of truth (also drives the Today lens + home rail)
    // 21+ (2026-11-13): if this place has 🍺-flagged items today, the toggle lives right here —
    // "hidden · Show" until opted in, "shown · Hide" after. Places without alcohol specials get
    // no control at all, which keeps it off Marauders' screens and one tap away for Locals.
    const has21 = placesSpecialsItems(pslug, itemsDay, itemsIso, true).some(i => String(i).includes('🍺'));
    const line21 = has21
        ? `<p style="font-size:0.72rem;color:var(--text-muted);margin:4px 0 0;">🍺 21+ drink specials ${show21Plus ? 'shown' : 'hidden'} · <a href="#" onclick="event.preventDefault();event.stopPropagation();window.toggle21Plus(${show21Plus ? 'false' : 'true'})" style="color:var(--navy);font-weight:700;">${show21Plus ? 'Hide' : 'Show'}</a></p>`
        : '';
    if(items.length === 0 && !has21) return '';
    if(items.length === 0) return `<div class="specials-section">${line21}</div>`;
    const note = sp.note ? `<p style="font-size:0.7rem;color:var(--text-muted);margin-bottom:4px;font-style:italic;">${sp.note}</p>` : '';
    const dateRange = (!isGrocery && sp.weeklyDateRange) ? `<p style="font-size:0.7rem;color:var(--gold-text);font-weight:600;margin-bottom:4px;">${sp.weeklyDateRange}</p>` : '';
    const isVFW = pslug === 'vfw-post-7294';
    const heading = isGrocery ? '🏷️ Top Weekly Deals:' : (isVFW || previewIso) ? `Specials (${dayName}):` : `Today's Specials (${dayName}):`;
    const weekNote = (isWeekList && previewIso) ? `<p style="font-size:0.7rem;color:var(--text-muted);font-style:italic;margin-top:4px;">Weekly list — same every day this week.</p>` : '';
    // 5-then-expand (2026-09-22): long lists (the Corn Wagon's 15-line price
    // sheet) no longer stretch the card. Grocery keeps its View-All modal;
    // everything else folds inline via the shared toggleSignupsMore toggle
    // (aria-controls-driven, so no new handler). Collapsed count = 5.
    const itemP = i=>`<p style="font-size:0.8rem;color:var(--text);margin:2px 0;">• ${i}</p>`;
    const topItems = items.slice(0, 5);
    const moreItems = items.slice(5);
    let moreHtml = '';
    if(moreItems.length > 0 && isGrocery){
        moreHtml = `<button onclick="showGroceryDeals(event)" class="btn btn-sm btn-outline" style="margin-top:6px;font-size:0.75rem;width:100%;text-align:center;">View All ${items.length} Deals</button>`;
    } else if(moreItems.length > 0){
        const moreId = `sp-more-${pslug}`, moreLabel = `▾ Show ${moreItems.length} more`;
        moreHtml = `<div id="${moreId}" style="display:none;">${moreItems.map(itemP).join('')}</div>`
            + `<button type="button" class="btn btn-sm btn-outline" aria-expanded="false" aria-controls="${moreId}" data-more-label="${moreLabel}" style="margin-top:6px;font-size:0.75rem;width:100%;text-align:center;" onclick="window.toggleSignupsMore(this)">${moreLabel}</button>`;
    }
    return `<div class="specials-section">${dateRange}<p style="font-size:0.8rem;font-weight:700;margin-bottom:4px;">${heading}</p>${note}${topItems.map(itemP).join('')}${moreHtml}${weekNote}${line21}</div>`;
}

// Weekly dining-hall menus (dining-menus.json, 2026-10-05). Hand/task-maintained
// mirror of Ville Dining's Sunday Instagram carousel — slug-keyed under .places,
// per-ET-date under .days, per-meal (brunch/breakfast/lunch/dinner) → line
// label → items, plus an optional 'also' string. validThrough is EXCLUSIVE
// (vfw.json convention): on/after that ET date the block is stale and ignored.
// Deliberately NOT a specials surface — no rail tile, no gold border, no 🔥
// lens, no specials canary; it only renders inside the food card.
function diningMenuFor(p, iso){
    const places = (window._diningMenus || {}).places;
    const e = places && places[placeSlug(p)];
    if(!e || !e.days) return null;
    const today = iso || hoursTodayISO();   // iso = /food date-strip preview day (2026-10-05); default today
    if(e.validThrough && today >= String(e.validThrough)) return null;
    return { entry: e, day: e.days[today] || null };
}
function diningMenuSectionHtml(p, iso){
    const m = diningMenuFor(p, iso);
    if(!m || !m.day) return '';
    const meals = [['brunch','Brunch'],['breakfast','Breakfast'],['lunch','Lunch'],['dinner','Dinner']];
    const mealHtml = meals.map(([key,label])=>{
        const meal = m.day[key];
        if(!meal || typeof meal !== 'object') return '';
        const lines = Object.keys(meal).filter(l=>l!=='also').map(l=>{
            const items = meal[l];
            if(!Array.isArray(items) || !items.length) return '';
            return `<p style="font-size:0.8rem;color:var(--text);margin:2px 0;"><span style="font-weight:600;">${escHtml(l)}:</span> ${items.map(escHtml).join(', ')}</p>`;
        }).join('');
        const also = meal.also ? `<p style="font-size:0.75rem;color:var(--text-muted);margin:2px 0;">${escHtml(meal.also)}</p>` : '';
        if(!lines && !also) return '';
        return `<p data-meal="${placeSlug(p)}:${key}" style="font-size:0.8rem;font-weight:700;margin:6px 0 2px;">${label}</p>${lines}${also}`;
    }).join('');
    if(!mealHtml) return '';
    // Always-visible block (2026-10-05, was a collapsed <details>): the menu
    // IS what a planning reader came for. Header names the day when previewing.
    const dayLbl = iso && iso !== hoursTodayISO() ? (() => { const [y, mo, d] = String(iso).split('-').map(Number); return new Date(y, mo - 1, d).toLocaleDateString('en-US',{weekday:'long'}) + "'s"; })() : "Today's";
    return `<div class="specials-section" style="margin-top:6px;"><p style="font-size:0.8rem;font-weight:700;margin-bottom:2px;">🍽 ${dayLbl} Menu</p>${mealHtml}<p style="font-size:0.7rem;color:var(--text-muted);font-style:italic;margin-top:4px;">Menus are subject to change without notice.</p></div>`;
}

function buildFoodCard(p, specials, dayName, previewIso) {   // previewIso: /food date-strip day (YYYY-MM-DD) or undefined = today
    // Action buttons
    let actionBtn='';
    // App Required → one device-resolved 📱 Mobile Order button — v2
    // try-the-app-first (2026-08-26). ANDROID: Chrome's intent:// fallback
    // contract — an explicit package= asks the OS to open Transact's own
    // https host IN the installed app (no link verification needed;
    // same-tab — intent: is unreliable from _blank) and
    // S.browser_fallback_url serves the Play listing when the app is
    // absent, so the worst case equals the old plain store link. The
    // intent form only builds when the Play id is the known Transact
    // package — a future non-Transact App Required row degrades to its
    // store link. iOS: App Store link stays (Transact publishes no URL
    // scheme; the listing's Open button is the installed path — flip to
    // the https portal URL only if an on-device probe shows universal
    // links working). Desktop: Play web listing. Sheet keeps both links.
    if(p.status==='App Required'){
        const moPlay=(p.link||p.iosLink)||'#';
        const moPkg=(moPlay.match(/[?&]id=([A-Za-z0-9._]+)/)||[])[1]||'';
        const moIntent=/Android/i.test(navigator.userAgent||'')&&moPkg==='com.blackboard.mobileorder';
        const moHref=moIntent
            ? 'intent://mobileorder.transactcampus.com/#Intent;scheme=https;package='+moPkg+';S.browser_fallback_url='+encodeURIComponent(moPlay)+';end'
            : ((isIOS()?(p.iosLink||p.link):moPlay)||'#');
        actionBtn=`<a href="${moHref}"${moIntent?'':' target="_blank" rel="noopener"'} class="btn btn-sm btn-ticket" style="display:block;text-align:center;">📱 Mobile Order</a>`;
    }
    else if(p.status==='Order Online') actionBtn=`<a href="${p.link}" target="_blank" class="btn btn-sm btn-ticket" style="display:block;text-align:center;">🛒 Order Online</a>`;
    else {
        // Weekly menu block present (dining-menus.json) → link the week's Instagram
        // post instead of the generic dining page; no block → unchanged View Menu.
        const dm = diningMenuFor(p, previewIso);
        const menuHref = (dm && dm.entry.sourceLink) || p.link;
        const menuLabel = dm ? '📷 View Source ↗' : '📄 View Menu';   // sourceLink = Ville Dining's Instagram page (Adam, 2026-10-05)
        actionBtn=`<a href="${menuHref}" target="_blank" rel="noopener" class="btn btn-sm btn-outline" style="display:block;text-align:center;">${menuLabel}</a>`;
    }

    const membersBadge = p.status==='Members Only' ? '<span class="badge-members-only">Members Only</span>' : '';
    const addr = p.address ? `<p class="card-meta" style="margin-bottom:4px;">📍 ${p.address}</p>` : '';
    const ratingRow = '';   // star ratings retired with the review system (2026-07)

    // Build specials section — specials.json is slug-keyed; all display rules
    // (closed days, day-only tags) live in placesSpecialsItems, so no place
    // needs name special-casing here. Grocery styling keys off rawDeals.
    // Specials section — shared with buildServiceCard via placeSpecialsSectionHtml.
    const pslug = placeSlug(p);
    let specialsHtml = placeSpecialsSectionHtml(pslug, dayName, previewIso);

    const evT = previewIso ? placeEventsOn(p, previewIso) : placeEventsToday(p);
    const eventsHtml = evT.length ? `<div class="specials-section"><p style="font-size:0.8rem;font-weight:700;margin-bottom:4px;">📅 Here ${previewIso ? 'that day' : 'today'}:</p>${evT.slice(0,3).map(e=>`<p style="font-size:0.8rem;color:var(--text);margin:2px 0;">• ${e.title} · ${formatTime(new Date(e.t))}</p>`).join('')}</div>` : '';
    const menuHtml = diningMenuSectionHtml(p, previewIso);   // 🍽 Today's/<Day>'s Menu block — '' when no current block for this slug/day
    return `<div class="app-card" data-place="${placeSlug(p)}" style="position:relative;display:flex;flex-direction:column;justify-content:flex-start;">
        <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:6px;"><span class="card-tag">🍴 ${p.cuisine || 'Food & Drink'}</span><span style="display:inline-flex;gap:6px;align-items:center;flex-shrink:0;">${membersBadge}${mbaBadge(p.name)}</span></div>
        <h3 class="card-title" style="margin-top:6px;">${p.name}</h3>
        ${ratingRow}${addr}${placeHoursDetailsHtml(p, false)}
        <p style="font-size:0.85rem;color:var(--text-muted);margin-bottom:8px;">${p.description||''}</p>
        ${specialsHtml}${eventsHtml}${menuHtml}
        <div class="card-footer" style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-top:auto;">
            <div style="flex:1;">${actionBtn}</div>
        </div>
    </div>`;
}

// /map compact row (2026-10-15): glyph · name + status line · hint chips,
// expanding to the untouched full card. data-place sits on the <details>
// so scrollToPlaceCard / focusPlaceOnMap / openPlaceFromSearch keep working
// (querySelector returns the row first; the inner card carries the same
// slug, so a tap anywhere resolves to one pin). Inline styles only (Hard
// Rule 2); the only shared rule is `.place-list` in index.html's
// places-list-css block. `opts` lets the synthesized Cupboard card pass its
// own glyph/status (it has no sheet row to read hours from).
// 2026-12-10: the one specials marker, shared by the Food and Map rows (.specials-tag, index.html).
const SPECIALS_TAG_HTML = '<span class="specials-tag">Specials</span>';
function placeRowHtml(p, cardHtml, opts){
    opts = opts || {};
    const slug = p.slug || placeSlug(p);
    const glyph = opts.glyph || PLACE_PIN_OVERRIDES[slug] || MAP_PIN_ICONS[p.category] || (p.placeType === 'food' ? '🍴' : '🏢');
    const hasSp = (p.placeType !== 'cupboard') && placeHasSpecialsToday(slug);
    const evT = (p.placeType !== 'cupboard') ? placeEventsToday(p) : [];
    const sub = opts.status || placeHoursText(p)
        || `<span style="color:var(--text-muted);">${escHtml(p.cuisine || p.category || '')}</span>`;
    const hints = [];
    if (evT.length) hints.push(`📅 ${evT.length} today`);
    if (p.services && p.services.length) hints.push(`🏢 ${p.services.length} services`);
    const hintText = hints.length ? `<span style="font-size:0.72rem;color:var(--text-muted);white-space:nowrap;">${hints.join(' · ')}</span>` : '';
    const hintHtml = (hasSp || hintText) ? `<span style="display:inline-flex;align-items:center;gap:6px;white-space:nowrap;">${hasSp ? SPECIALS_TAG_HTML : ''}${hintText}</span>` : '';
    const border = hasSp ? 'var(--gold)' : 'var(--border)';
    return `<details class="place-row" data-place="${slug}" style="border:1px solid ${border};border-radius:var(--radius-sm);background:var(--surface);margin:6px 0;scroll-margin-top:calc(var(--header-h,60px) + var(--places-map-h,0px) + 90px);">`
        + `<summary style="cursor:pointer;padding:10px 12px;list-style:none;display:grid;grid-template-columns:28px minmax(0,1fr) auto;gap:10px;align-items:center;">`
        + `<span style="font-size:1.15rem;line-height:1;text-align:center;">${glyph}</span>`
        + `<span style="min-width:0;"><span style="display:block;font-weight:700;font-size:0.92rem;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escHtml(p.name)}</span><span style="display:block;font-size:0.78rem;margin-top:2px;">${sub}</span></span>`
        + `${hintHtml}</summary>`
        + `<div style="padding:0 8px 10px;">${cardHtml}</div></details>`;
}

function buildServiceCard(p) {
    const svcDayName = new Date().toLocaleDateString('en-US',{weekday:'long'});
    const specialsHtml = placeSpecialsSectionHtml(placeSlug(p), svcDayName);   // e.g. The Corn Wagon — Shopping listing with a specials entry
    const catIcons={'Government':'🏛','Health':'🏥','Beauty/Grooming':'💈','Shopping':'🛒','Recreation':'🏞','Transport':'🚌','Finance':'🏦','Shipping':'📦','Entertainment':'🎵','Education':'📚','Mechanic':'🔧','Gas Station':'⛽','EV Charging':'🔌','Housing':'🏠','Home Services':'🔨','Real Estate':'🏘','Venue':'🎉','Lodging':'🛏','Services':'🛠','Student Housing':'🎓','Campus':'🏛'};
    const icon = catIcons[p.category] || '🏢';
    const mba = mbaBadge(p.name);
    const ratingRow = '';   // star ratings retired with the review system (2026-07)
    const hours = placeHoursDetailsHtml(p, false);
    const phone = p.phone ? `<a href="tel:${p.phone.replace(/[^+\d]/g,'')}" style="font-weight:600;font-size:0.85rem;color:var(--text);text-decoration:none;">📞 ${p.phone}</a>` : '';
    const site = p.gasLink ? `<a href="${p.gasLink}" target="_blank" class="btn btn-sm btn-outline" style="font-size:0.75rem;">⛽ Prices</a>` :
                 p.link ? `<a href="${p.link}" target="_blank" class="btn btn-sm btn-outline" style="font-size:0.75rem;">🌐 Visit</a>` : '';
    // Campus rows (and any sparse sheet row) may have empty address/description
    // cells — suppress the line instead of rendering a bare "📍" / empty <p> (2026-08-07).
    const addrLine = p.address ? `<p class="card-meta" style="margin-bottom:4px;">📍 ${p.address}</p>` : '';
    const descLine = p.description ? `<p style="font-size:0.85rem;color:var(--text-muted);margin:8px 0;">${p.description}</p>` : '';
    // Building services (2026-10-14): the sheet's " | " list, rendered as one
    // wrapped line so a search hit ("ID Services") is visible on the card it
    // lands on. Campus rows only carry the field.
    const servicesLine = (p.services && p.services.length)
        ? `<p class="place-services" style="font-size:0.8rem;color:var(--text);margin:6px 0 2px;line-height:1.5;"><span style="font-weight:700;">🏢 Services here:</span> ${p.services.map(escHtml).join(' · ')}</p>`
        : '';

    // Enhanced listing for Featured Spotlight buyers: logo header, marketing
    // tagline, gold-accented card, and a hook for live-feed content (scraped
    // specials/deals — built per business where feasible; null for now).
    const evT = placeEventsToday(p);
    const eventsHtml = evT.length ? `<div class="specials-section"><p style="font-size:0.8rem;font-weight:700;margin-bottom:4px;">📅 Here today:</p>${evT.slice(0,3).map(e=>`<p style="font-size:0.8rem;color:var(--text);margin:2px 0;">• ${e.title} · ${formatTime(new Date(e.t))}</p>`).join('')}</div>` : '';
    const spot = getSpotlight(p.name);
    if (spot) {
        const logoHtml = spot.logo
            ? `<img src="${spot.logo}" alt="${(p.name||'').replace(/"/g,'&quot;')} logo" class="enhanced-logo" loading="lazy">`
            : '';
        const taglineHtml = spot.tagline
            ? `<p class="enhanced-tagline">${spot.tagline}</p>` : '';
        // liveFeed hook: when a scraped feed is configured for this member,
        // render it here. Empty for now — wired when per-business scraping ships.
        const liveFeedHtml = '';  // placeholder for future spot.liveFeed rendering
        return `<div class="app-card card-spotlight" data-place="${placeSlug(p)}" style="display:flex;flex-direction:column;justify-content:flex-start;">
            <div style="display:flex;justify-content:space-between;align-items:flex-start;">
                <span class="card-tag">${icon} ${p.category}</span>
                ${mba}
            </div>
            ${logoHtml}
            <h3 class="card-title" style="margin-top:6px;">${p.name}</h3>
            ${taglineHtml}
            ${ratingRow}
            ${addrLine}
            ${hours}
            ${descLine}${servicesLine}
            ${liveFeedHtml}${specialsHtml}${eventsHtml}
            <div class="card-footer" style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-top:auto;">
                ${phone}
                <div style="display:flex;gap:6px;align-items:center;">
                            ${site}
                </div>
            </div>
        </div>`;
    }

    return `<div class="app-card" data-place="${placeSlug(p)}" style="display:flex;flex-direction:column;justify-content:flex-start;">
        <div style="display:flex;justify-content:space-between;align-items:flex-start;">
            <span class="card-tag">${icon} ${p.category}</span>
            ${mba}
        </div>
        <h3 class="card-title" style="margin-top:6px;">${p.name}</h3>
        ${ratingRow}
        ${addrLine}
        ${hours}
        ${descLine}${servicesLine}
        ${specialsHtml}${eventsHtml}
        <div class="card-footer" style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-top:auto;">
            ${phone}
            <div style="display:flex;gap:6px;align-items:center;">
                    ${site}
            </div>
        </div>
    </div>`;
}
// ==================== FOOD PAGE ====================
// (Community Board RETIRED 2026-07-28, full excision per the replacement
// precedent: nav button, view, loadBoard/renderBoard/setBoardFilter, the
// post modal, the homepage preview, the search-overlay section, and the
// scrape.js board.json generator are all gone; the Food page took the nav
// slot. board.json is deleted from the repo; the Google Form + response
// sheet (1FZ-eFzLYFAgNd7aBCrU5uwb5wMQ2x9tBf_KLGa6GJS0) close at leisure.)
let allSignups=[]; // youth sports registration windows (homepage Upcoming Signups)
async function loadSignups(){try{const d=await(await fetch('youth-sports-registration.json')).json();allSignups=(d&&d.registrations)?d.registrations:[];}catch(e){allSignups=[];}}

// Food page (/food) -- v3 (2026-07-30; v2 2026-07-28, v1 same day): the
// page answers "where can I eat TODAY" in one phone screen, minimal scroll.
//   1. Free food TODAY as home-timeline LINE ITEMS (buildTimelineItem --
//      tap opens the standard openEventDetails popup, the home-page
//      interaction). Nothing today -> ONE compact muted tappable next-up
//      line (v3 fixed the v2 drift that rendered a dated header PLUS a
//      full timeline item -- redundant on the page). Audience-gated via
//      isHiddenForViewer as before; 3-hour started-grace so a 10 PM
//      Jesus Dogs still shows at 11:30 PM.
//   1.5 ALL viewers (v4 2026-07-31; was locals/unset only): Today's
//      Specials strip above the listings -- one tappable line per place
//      with items today (placesSpecialsItemsFor = single source of truth,
//      21+ gate inside; audience gating mirrors loadHomeSpecials) ->
//      openHomeSpecialPopup does the detail work. Marauders get the
//      Campus Cupboard as the FIRST line (cupboardTodayVisible-equivalent
//      gate) -- this REPLACED the v3 pinned Food-page card.
//   2. Listings show places open TODAY: foodOpenState rank <= 1 (open now,
//      or opening later today with an 'Opens 10 AM' label). The shared
//      hoursSortRank is untouched -- it also drives the Places-page sort.
//      Rows are collapsed native <details> (summary = name + status +
//      specials dot; body = the untouched buildFoodCard -- specials box,
//      21+ gate, shared hours path). Done-for-the-day + hours-unlisted
//      rows sit behind PER-GROUP toggles (toggleFoodClosed('on'|'off'|
//      'all')); both flags RESET on every view entry (switchView hook).
//      A group with 0 open still shows its header + toggle (v3 -- the v2
//      empty-group vanish hid campus dining entirely late-night).
//      (The v3 pinned Cupboard card here was RETIRED in v4 -- the
//      Cupboard now rides the 1.5 strip like every other special;
//      buildCampusCupboardCard still serves the Places page.)
//   3. Townie-only pantry pointer card below the toggle -- primary action
//      is the Loft's Calendly scheduling link (hardcoded, Cupboard
//      static-info convention) with a muted view-on-map fallback.
//   3.5 Marauder-only SNAP Benefits pointer card (v4): PA COMPASS
//      eligibility + application links, SNAP-station location line.
// Rebuilt on view entry, initApp post-load, and all three affiliation/21+
// switch paths (standing rule). NOT a map surface (no pin mirror).
// ⚠ Live-smoke check: tl-item styling assumed CLASS-scoped in style.css
// (the home skeleton markup suggests so); if the free-food lines render
// unstyled, the rules are #home-timeline-scoped — add a shared class then.
let foodShowClosedOn = false, foodShowClosedOff = false;   // per-group session toggles (On/Off Campus; the flat non-student list drives both in lockstep); reset on every /food entry
let foodSelIso = null;   // /food date strip (2026-10-05): selected ET day as YYYY-MM-DD, null = today; reset on every /food entry like the closed toggles
window.toggleFoodClosed = function(grp){
    if (grp === 'on') foodShowClosedOn = !foodShowClosedOn;
    else if (grp === 'off') foodShowClosedOff = !foodShowClosedOff;
    else foodShowClosedOn = foodShowClosedOff = !(foodShowClosedOn && foodShowClosedOff);   // flat list ('all'): one button, both flags together
    renderFoodPage();
};
// Food-page-local open-state classifier -- FINER than the shared
// hoursSortRank (open/closed/unknown), which also drives the Places-page
// sort and must not be widened. Reads through placeEffectiveHours + the
// shared parse helpers per the hours-arc rule (never p.hours directly).
//   rank 0 open now (until = closing mins) | 1 opens later today
//   (opensAt = opening mins) | 2 done for the day / closed today |
//   3 no hours data. The page shows rank <= 1 by default ("where can I
//   eat TODAY" -- a 9:45 AM visit lists a 10 AM opener as 'Opens 10 AM'
//   instead of hiding it until the minute it opens).
function foodOpenState(p){
    const eh = placeEffectiveHours(p);
    if (!eh) return { rank: 3 };
    const st = hoursOpenNow(eh);
    if (!st) return { rank: 3 };
    if (st.open) return { rank: 0, until: st.until };
    const now = hoursNowET();
    const nxt = hoursParseRanges(eh[HOURS_DAY_KEYS[now.dayIdx]] || '')
        .filter(r => r.start > now.mins).sort((a,b) => a.start - b.start)[0];
    return nxt ? { rank: 1, opensAt: nxt.start } : { rank: 2 };
}
// Open state for a specific ET day. Today → foodOpenState (live clock). A
// future day → that day's posted hours: rank 0 with future:true + rangesTxt
// ("7:30 AM–2 PM, 4:30–7 PM"), rank 2 when the cell is closed, rank 3 when
// unlisted. Reads placeEffectiveHours, so break/summer cells resolve per day.
function foodOpenStateOn(p, iso){
    if (!iso || iso === hoursTodayISO()) return foodOpenState(p);
    // Resolve the PREVIEWED date itself (2026-12-22) — the strip reaches
    // into next week, where this week's table can be the wrong answer
    // (dated break hours, a break or summer starting/ending in between).
    const cell = placeHoursCellOn(p, iso);
    if (cell === undefined) return { rank: 3 };
    const rs = hoursParseRanges(cell);
    if (!rs.length) return { rank: 2 };
    return { rank: 0, future: true, until: rs[0].end, rangesTxt: rs.map(r => `${hoursFmtMins(r.start)}–${hoursFmtMins(r.end)}`).join(', ') };
}
// Date-strip pick (2026-10-05). Keeps the reader where they are: snapshot the
// expanded rows and the deepest stable anchor under the sticky header (the
// expanded row nearest the top, or the Brunch/Lunch/Dinner header at/above
// the fold when the viewport is inside a menu), re-render, re-open the rows
// (flipping the owning group's closed toggle when a row landed behind the fold), then
// scrollBy the anchor's delta. Never scrolls to top.
window.foodPickDay = function(iso){
    const c = document.getElementById('food-container');
    if (!c) return;
    const openRows = [...c.querySelectorAll('details[data-place][open]')].map(el => el.dataset.place);
    let anchor = null;
    // Fold = bottom of the sticky stack (header + day bar) — the line a
    // reader's eye sits just under. Falls back to the header alone.
    const bar = document.getElementById('food-day-bar');
    const hdr = document.querySelector('.header') || document.querySelector('header');
    const fold = ((bar && bar.offsetHeight ? bar : hdr) ? (bar && bar.offsetHeight ? bar : hdr).getBoundingClientRect().bottom : 0) + 8;
    for (const el of c.querySelectorAll('details[data-place][open]')){
        const r = el.getBoundingClientRect();
        if (r.bottom <= 0) continue;
        anchor = { sel: `details[data-place="${el.dataset.place}"]`, top: r.top };
        const meals = [...el.querySelectorAll('[data-meal]')].filter(mh => mh.getBoundingClientRect().top <= fold);
        if (meals.length){ const mh = meals[meals.length - 1]; anchor = { sel: `[data-meal="${mh.dataset.meal}"]`, top: mh.getBoundingClientRect().top, fallback: anchor }; }
        break;
    }
    foodSelIso = (iso && iso !== hoursTodayISO()) ? iso : null;
    renderFoodPage();
    const reopen = () => openRows.map(sl => { const el = c.querySelector(`details[data-place="${sl}"]`); if (el) el.open = true; return el; });
    let els = reopen();
    // A snapshotted row that did NOT render is behind a collapsed "Show N
    // closed" fold on the new day (closed/unlisted then): flip the owning
    // group's flag through the real state model and render once more.
    const missing = openRows.filter((sl, i) => !els[i]);
    if (missing.length){
        const grpOf = sl => { const p = (typeof allPlaces !== 'undefined' ? allPlaces : []).find(x => placeSlug(x) === sl); return (typeof viewerIsMarauder === 'function' && viewerIsMarauder()) ? (p && p.onCampus === true ? 'on' : 'off') : 'all'; };
        for (const sl of missing){ const grp = grpOf(sl); if (grp === 'on') foodShowClosedOn = true; else if (grp === 'off') foodShowClosedOff = true; else foodShowClosedOn = foodShowClosedOff = true; }
        renderFoodPage(); els = reopen();
    }
    if (anchor){
        let a = anchor, el = c.querySelector(a.sel);
        if (!el && a.fallback){ a = a.fallback; el = c.querySelector(a.sel); }
        if (el){ const r = el.getBoundingClientRect(); window.scrollBy({ top: r.top - a.top, left: 0, behavior: 'instant' }); }
    }
};
function renderFoodPage(){
    const c = document.getElementById('food-container');
    if (!c) return;
    const specials = window._placesSpecials || {};
    const now = new Date();
    // Date strip (2026-10-05): foodSelIso = a future ET day or null (today).
    // Every day-keyed read below (dayName, previewIso, open state, free food,
    // Cupboard line, specials, menus) follows the selected day; identity gates,
    // groups, buttons and week-list places (John Herr's, Corn Wagon) do not.
    const todayIso = hoursTodayISO();
    const previewIso = (foodSelIso && foodSelIso !== todayIso) ? foodSelIso : undefined;
    const selIso = previewIso || todayIso;
    const selDate = (() => { const [y, m, d] = selIso.split('-').map(Number); return new Date(y, m - 1, d); })();
    const dayName = selDate.toLocaleDateString('en-US',{weekday:'long'});
    const dayShort = selDate.toLocaleDateString('en-US',{weekday:'short'});
    const dayLong = selDate.toLocaleDateString('en-US',{weekday:'long',month:'short',day:'numeric'});
    const isStudent = viewerIsMarauder();   // default-marauder (2026-08-24): unset sees the Free Groceries block
    const secHdr = (label, count) => `<div class="day-group-header">${label}${count !== undefined ? `<span class="day-count">${count}</span>` : ''}</div>`;
    let html = '';
    // 21+ drink specials: the toggle lives INSIDE the specials box of any place that has
    // 🍺 items that day (placeSpecialsSectionHtml, 2026-11-13) — no page-level control.

    // --- 1. Free food TODAY (line items + popup); else ONE next-up line ---
    const todayStr = now.toDateString();   // same today-convention as placeEventsToday
    const ffAll = (typeof allEvents !== 'undefined' ? allEvents : []).filter(e =>
        e && Array.isArray(e.benefits) && e.benefits.includes('Free Food') && !isHiddenForViewer(e)
    );
    const ffToday = previewIso
        ? ffAll.filter(e => new Date(e._dateMs || e.date).toDateString() === selDate.toDateString())   // preview day: whole day, no started-grace
        : ffAll.filter(e =>
        new Date(e._dateMs || e.date).toDateString() === todayStr &&
        (e._dateMs || 0) >= now.getTime() - 3*60*60*1000
    );
    if (ffToday.length){
        html += secHdr(previewIso ? `🍕 Free Food ${dayLong}` : '🍕 Free Food Today', String(ffToday.length));
        html += `<div style="grid-column:1/-1;margin-bottom:14px;">${ffToday.map(e => buildTimelineItem(e, now)).join('')}</div>`;
    } else if (previewIso){
        if (muAffiliation !== 'townie') html += `<p style="grid-column:1/-1;font-size:0.8rem;color:var(--text-muted);margin:2px 0 12px;">🍕 No free food posted for ${dayLong}.</p>`;
    } else {
        const next = ffAll.find(e => (e._dateMs || 0) > now.getTime());
        if (next){
            const nd = new Date(next._dateMs);
            const ndTxt = nd.toLocaleDateString('en-US',{weekday:'short',month:'short',day:'numeric'});
            const nk = evKeyJs(getEventKey(next));
            html += `<p role="button" tabindex="0" onclick="window.openEventDetails(${nk})" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();window.openEventDetails(${nk})}" style="grid-column:1/-1;cursor:pointer;font-size:0.82rem;color:var(--text-muted);margin:2px 0 14px;">🍕 Free food returns <strong>${ndTxt}</strong> · ${escHtml(next.title || '')} →</p>`;
        } else if (muAffiliation !== 'townie'){
            html += `<p style="grid-column:1/-1;font-size:0.8rem;color:var(--text-muted);margin:2px 0 12px;">🍕 No free-food events scheduled — they return with the semester.</p>`;
        }
    }

    // --- 1.5 Free Groceries (marauders only; 2026-08-18 v5 -- the Today's
    // Specials STRIP is RETIRED: off-campus specials now surface as
    // gold-bordered listing rows (rowFor keys the border off the same
    // hasSp predicate as the 🏷️ dot -- items-today only, NO audience
    // gate, matching the card's own specials box), and on-campus free food
    // is the section-1 ticker. The Cupboard keeps its /food surface here --
    // it's not an event, so the ticker never carries it. Same gate as the
    // retired strip line (buildCampusCupboardItems null = weekend/break/
    // no-data -> whole section absent, header included); cbItems =
    // [hours line, description], both sheet-driven via campus-cupboard.json.
    // Tap -> the existing synthesized popup branch
    // (openHomeSpecialPopup('campus-cupboard')). ---
    {
        const cbItems = isStudent && typeof buildCampusCupboardItems === 'function' ? buildCampusCupboardItems(dayName) : null;
        if (cbItems){
            // cbItems[0] is "Open today: <hours>" (buildCampusCupboardItems)
            // -- strip that prefix for the line text; if the wording ever
            // changes, the full text shows instead (graceful, never wrong).
            const cbHours = String(cbItems[0]).replace(/^Open \w+:\s*/i, '');   // "Open today:" or "Open Sun:" (preview day, 2026-10-07)
            const cbDesc = escHtml(String(cbItems[1] || ''));
            html += secHdr('Free Groceries');
            html += `<div style="grid-column:1/-1;margin-bottom:14px;"><p role="button" tabindex="0" onclick="openHomeSpecialPopup('campus-cupboard')" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();openHomeSpecialPopup('campus-cupboard')}" style="cursor:pointer;font-size:0.85rem;margin:6px 0;padding:9px 12px;background:var(--surface);border:1px solid var(--gold);border-radius:var(--radius-sm);">🏷️ <strong>Campus Cupboard</strong> — ${cbDesc} <span style="color:var(--text-muted);">· ${cbHours}</span></p></div>`;
        }
    }

    // --- 1.8 Date strip (2026-10-05; v2 same day after the live eyeball): Today
    // + 6 as SEVEN flex:1 pills that always fit the viewport — no horizontal
    // scroll, no ‹ › arrows (the first cut scrolled, gave no swipe cue, and
    // re-rendered with scrollLeft reset so a tapped Sat/Sun slid out of view).
    // Labels are weekday + day-of-month ("Fri / 9"); the full date lives in the
    // context line. Host: #food-day-bar (index.html, a .sticky-nav-bar under
    // the header — the Sports/Events pattern) so the picker stays put while
    // the list scrolls; falls back to an inline grid row if the host is
    // absent. Pills call foodPickDay (keep-your-place re-render). Inline
    // styles only (Hard Rule 2). The "Back to today" context line is the
    // container's first row on preview days (scrolls with the page; the Today
    // pill itself is the always-visible way back).
    {
        const days = []; for (let i = 0; i < 7; i++) days.push(isoAddDays(todayIso, i));
        const pill = iso => { const [y, m, d] = iso.split('-').map(Number); const dt = new Date(y, m - 1, d); const on = iso === selIso;
            return `<button type="button" onclick="foodPickDay('${iso}')" aria-pressed="${on}" aria-label="${dt.toLocaleDateString('en-US',{weekday:'long',month:'long',day:'numeric'})}" style="flex:1 1 0;min-width:0;max-width:120px;border:1px solid ${on ? 'var(--navy)' : 'var(--border)'};background:${on ? 'var(--navy)' : 'var(--surface)'};color:${on ? '#fff' : 'var(--text)'};border-radius:var(--radius-sm);padding:5px 2px;font-size:0.9rem;font-weight:700;line-height:1.1;text-align:center;cursor:pointer;"><span style="display:block;font-size:0.66rem;font-weight:600;${on ? '' : 'color:var(--text-muted);'}">${iso === todayIso ? 'Today' : dt.toLocaleDateString('en-US',{weekday:'short'})}</span>${d}</button>`; };
        const stripHtml = `<div style="display:flex;gap:6px;justify-content:center;padding:8px 16px 8px;">${days.map(pill).join('')}</div>`;
        const bar = document.getElementById('food-day-bar');
        if (bar) bar.innerHTML = stripHtml;
        else html += `<div style="grid-column:1/-1;margin:0 -16px 4px;">${stripHtml}</div>`;
        if (previewIso) html = `<p style="grid-column:1/-1;font-size:0.8rem;color:var(--text-muted);margin:0 0 8px;">Planning for <b style="color:var(--text);">${dayLong}</b> — status shows that day's posted hours, not live. <a href="#" onclick="event.preventDefault();foodPickDay('${todayIso}')" style="color:var(--gold-text);font-weight:600;">Back to today</a></p>` + html;
    }

    // --- 2. Listings: open TODAY by default (open now + opens later today,
    // via foodOpenState); done-for-the-day + unlisted rows behind PER-GROUP
    // toggles. Collapsed native <details> rows -- summary keeps the default
    // list-item display so the browser's rotating marker is the affordance;
    // inline styles only (style.css is mixed-endings, Hard Rule 2). ---
    const food = (typeof allPlaces !== 'undefined' ? allPlaces : [])
        .filter(p => p && p.placeType === 'food' && placeAudienceVisible(p));
    const stCache = new Map();
    const stOf = p => { if (!stCache.has(p)) stCache.set(p, foodOpenStateOn(p, selIso)); return stCache.get(p); };
    // Within-rank time sort (2026-08-26): rank-0 rows close-soonest first,
    // rank-1 rows by next opening time ("what opens next"); ranks 2/3 have
    // no time key and stay alphabetical. Name is always the final tiebreak.
    const stKey = st => st.rank === 0 ? (st.until ?? 1e9) : st.rank === 1 ? (st.opensAt ?? 1e9) : 0;
    const byState = (a,b) => (stOf(a).rank - stOf(b).rank) || (stKey(stOf(a)) - stKey(stOf(b))) || a.name.localeCompare(b.name);
    const stTxt = st =>
        (st.rank === 0 && st.future) ? `<span style="color:#15803d;font-weight:700;">Open ${dayShort}</span> · ${st.rangesTxt}`
      : st.rank === 0 ? `<span style="color:#15803d;font-weight:700;">Open</span>${st.until !== undefined ? ' · until ' + hoursFmtMins(st.until) : ''}`
      : st.rank === 1 ? `<span style="color:#b45309;font-weight:700;">Opens ${hoursFmtMins(st.opensAt)}</span>`
      : st.rank === 2 ? `<span style="color:#b91c1c;font-weight:700;">Closed</span> ${previewIso ? dayShort : 'today'}`
      : `<span style="color:var(--text-muted);">Hours unlisted</span>`;
    // 2026-12-10: same shape as the Map rows - name, hours underneath, Specials tag at the right.
    const sumRow = (label, st, tagHtml) => `<summary style="cursor:pointer;padding:10px 12px;font-size:0.9rem;"><span style="display:inline-flex;width:calc(100% - 22px);justify-content:space-between;align-items:center;gap:8px;vertical-align:middle;"><span style="min-width:0;flex:1 1 auto;"><span style="display:block;font-weight:700;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${label}</span><span style="display:block;font-size:0.78rem;margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${stTxt(st)}</span></span>${tagHtml || ''}</span></summary>`;
    const rowFor = p => {
        // Gold border/dot: specials items on the SELECTED day (same predicate as
        // the card box). Week-list places read as today via placeSpecialsSectionHtml,
        // but their border follows the same rule — their items are the same all week.
        const hasSp = placesSpecialsItems(placeSlug(p), dayName, previewIso).length > 0;
        return `<details data-place="${placeSlug(p)}" style="border:1px solid ${hasSp ? 'var(--gold)' : 'var(--border)'};border-radius:var(--radius-sm);background:var(--surface);margin:6px 0;">${sumRow(p.name, stOf(p), hasSp ? SPECIALS_TAG_HTML : '')}<div style="padding:0 8px 10px;">${buildFoodCard(p, specials, dayName, previewIso)}</div></details>`;
    };
    // Cupboard: pinned <details> card RETIRED in v4 (2026-07-31) -- the
    // Cupboard now rides the section-1.5 specials strip like every other
    // special (first line, marauders only). buildCampusCupboardCard still
    // serves the Places page; cupboardTodayVisible still gates pin/lens.
    const closedHdr = `<p style="grid-column:1/-1;font-size:0.78rem;font-weight:700;color:var(--text-muted);margin:10px 0 2px;">Closed</p>`;
    const toggleBtn = (grp, on, n) => `<div style="grid-column:1/-1;text-align:center;margin:8px 0 12px;"><button onclick="toggleFoodClosed('${grp}')" class="btn btn-sm btn-outline" style="font-size:0.8rem;">${on ? 'Hide closed places' : `Show ${n} closed or unlisted place${n===1?'':'s'}`}</button></div>`;
    let anyRows = false;
    const renderGroup = (label, list, grp, on) => {
        const vis = list.filter(p => stOf(p).rank <= 1).sort(byState);
        const hid = list.filter(p => stOf(p).rank >= 2).sort(byState);
        if (!vis.length && !hid.length) return;
        anyRows = true;
        html += secHdr(label, `${vis.length} open ${previewIso ? dayShort : 'today'}`);   // 0-open groups keep their header + toggle (v3 -- no more empty-group vanish)
        html += vis.map(rowFor).join('');
        if (on && hid.length) html += closedHdr + hid.map(rowFor).join('');
        if (hid.length) html += toggleBtn(grp, on, hid.length);
    };
    if (isStudent){
        renderGroup('On Campus', food.filter(p => p.onCampus === true), 'on', foodShowClosedOn);
        renderGroup('Off Campus', food.filter(p => p.onCampus !== true), 'off', foodShowClosedOff);
    } else {
        renderGroup('Open Today', food, 'all', foodShowClosedOn && foodShowClosedOff);
    }
    if (!anyRows){
        html += `<p class="empty-state">Nothing's open ${previewIso ? dayShort : 'today'}.</p>`;
    }

    // --- 3. Food-pantry pointer (townies only). Primary action is the
    // Loft's Calendly scheduling link (hardcoded -- the Cupboard static-info
    // convention; update in place if the link changes); the old map jump
    // stays as a muted fallback link (openPantryOnMap kept). ---
    if (muAffiliation === 'townie'){
        const pantry = (typeof allPlaces !== 'undefined' ? allPlaces : []).find(p => p && /pantry/i.test(p.name || ''));
        if (pantry){
            html += `<div class="app-card" style="border-left:4px solid var(--gold);">
                <span class="card-tag">🥫 Community Resource</span>
                <h3 class="card-title" style="margin-top:6px;">Need food assistance?</h3>
                <p style="font-size:0.85rem;color:var(--text-muted);margin:6px 0 10px;">${escHtml(pantry.name)} offers free food for families in need — schedule a visit online.</p>
                <a href="https://calendly.com/jenna-loftcp/new-meeting" target="_blank" rel="noopener" class="btn btn-sm btn-outline" style="display:block;width:100%;text-align:center;">🗓️ Schedule a visit ↗</a>
                <p style="text-align:center;margin:8px 0 0;"><a href="#" onclick="event.preventDefault();openPantryOnMap('${placeSlug(pantry)}')" style="font-size:0.78rem;color:var(--text-muted);">📍 View on map</a></p>
            </div>`;
        }
    }

    // --- 3.5 SNAP Benefits pointer (marauders only, v4 2026-07-31).
    // Static info per the Cupboard convention -- the two PA COMPASS links
    // (eligibility check vs application) and the on-campus SNAP-station
    // location are hardcoded here; update in place if either moves. Two
    // links means a single sheet website cell can't carry this, so the
    // card stays code-side (no directory row). ---
    if (isStudent){
        html += `<div class="app-card" style="border-left:4px solid var(--gold);">
            <span class="card-tag">💳 Student Resource</span>
            <h3 class="card-title" style="margin-top:6px;">SNAP Benefits (Food Stamps)</h3>
            <p style="font-size:0.85rem;color:var(--text-muted);margin:6px 0 10px;">Monthly grocery money for eligible students. Get in-person help at the SNAP station — SMC Main Floor, upper seating area of Chick-Fil-A.</p>
            <div style="display:flex;gap:8px;">
                <a href="https://www.compass.dhs.pa.gov/intake/#/getstarted" target="_blank" rel="noopener" class="btn btn-sm btn-outline" style="flex:1;text-align:center;">Check eligibility ↗</a>
                <a href="https://www.compass.dhs.pa.gov/home/#/" target="_blank" rel="noopener" class="btn btn-sm btn-outline" style="flex:1;text-align:center;">Apply ↗</a>
            </div>
        </div>`;
    }

    c.innerHTML = html || '<p class="empty-state">No food listings available right now.</p>';
    c.style.alignItems = 'start';   // natural-height cards, same rationale as renderPlaces
}
// Pantry pointer -> /map with that card pulled up + flashed. initPlacesMap is
// lazy in switchView; the CARD exists as soon as renderPlaces has run (initApp),
// so a short settle covers the view transition. scrollToPlaceCard takes the
// place object (it derives the slug itself).
window.openPantryOnMap = function(slug){
    switchView('places');
    const p = (typeof allPlaces !== 'undefined' ? allPlaces : []).find(x => placeSlug(x) === slug);
    if (p) setTimeout(() => window.scrollToPlaceCard(p), 350);
};
// Search hit -> /map with that place's card pulled up AND its pin focused
// (2026-10-14). A category chip or a lens (Today / MBA / Marauder Gold) that
// would hide the card is cleared first; an audience-hidden listing (campus
// row for a townie) just lands on the map — the search row already says so.
// The map is lazy (initPlacesMap runs inside switchView, assets async), so
// the pin focus polls for the marker instead of guessing a settle time.
window.openPlaceFromSearch = function(slug){
    switchView('places');
    const p = (typeof allPlaces !== 'undefined' ? allPlaces : []).find(x => placeSlug(x) === slug);
    if (!p || !placeAudienceVisible(p)) return;
    if (placesMGMode && p.marauderGold !== true) window.togglePlacesMarauderGold();
    if (placesMBAMode && !getMembership(p.name)) window.togglePlacesMBA();
    if (placeIsCampus(p) !== placesCampusMode) window.togglePlacesCampus();   // land in the mode the place lives in (2026-10-16)
    if (placesFilter !== 'All' && !placeMatchesCategory(p)) window.setPlacesFilter('All', null);
    setTimeout(() => window.scrollToPlaceCard(p), 350);
    let tries = 0;
    const tick = () => {
        if (typeof placesMapMarkerBySlug !== 'undefined' && placesMapMarkerBySlug.get(slug)) { window.focusPlaceOnMap(slug); return; }
        if (++tries < 40) setTimeout(tick, 150);   // up to ~6 s for the first-visit asset load
    };
    setTimeout(tick, 400);
};

window.openSubmitBusiness=function(){
    openAdvertiseForm();
};

// ==================== BUSINESS REVIEWS ====================
// TODO: Replace these with actual Google Form ID and entry IDs after creating the form
const REVIEW_FORM_ID = '1FAIpQLSfhrXMwntQtaSgEru41iDOlsMgD8GrtqkIsbGaL8dwPqODUaA';
// (Review system retired 2026-07 — form, modal, star picker, and ratings removed site-wide.)

function loadMajorClubsMapping() {
    if (majorClubsMapping) return Promise.resolve(majorClubsMapping);
    if (majorClubsMappingLoadPromise) return majorClubsMappingLoadPromise;
    majorClubsMappingLoadPromise = fetch('major-clubs-mapping.json')
        .then(r => r.ok ? r.json() : null)
        .then(data => {
            majorClubsMapping = data;
            return data;
        })
        .catch(err => {
            // File missing or malformed isn't a fatal error — picker just
            // hides the major dropdown. Search still works.
            console.warn('Major mapping unavailable:', err);
            majorClubsMapping = null;
            return null;
        });
    return majorClubsMappingLoadPromise;
}

// Match a club against a major spec from the mapping. Returns true if any
// keyword (substring of name or category) matches, OR any of the major's
// listed categories matches one of the club's categories. Case-insensitive.
function clubMatchesMajor(club, majorSpec) {
    if (!club || !majorSpec) return false;
    const nameLower = (club.name || '').toLowerCase();
    const catLower = (club.category || '').toLowerCase();
    const cats = (club.categories || []).map(c => (c || '').toLowerCase());
    // Pool the singular .category string with the .categories array for
    // robust matching — some clubs (especially event-derived ones) only
    // have the singular field populated.
    const allCats = catLower ? [...cats, catLower] : cats;
    const keywords = majorSpec.keywords || [];
    for (const kw of keywords) {
        const kwLower = kw.toLowerCase();
        if (nameLower.includes(kwLower)) return true;
        if (catLower.includes(kwLower)) return true;
    }
    const majorCats = (majorSpec.categories || []).map(c => c.toLowerCase());
    for (const mc of majorCats) {
        if (allCats.some(c => c.includes(mc))) return true;
    }
    return false;
}
async function loadClubsDirectory() {
    try {
        const res = await fetch('clubs.json');
        if (!res.ok) return;
        allClubsDirectory = await res.json();
    } catch (e) {
        // Non-fatal — the club browser falls back to events-derived list
        console.log('Clubs directory not available');
    }
}

// Grocery deals popup
let allGroceryDeals = [];
window.showGroceryDeals = function(e) {
    if(e) e.stopPropagation();
    if(allGroceryDeals.length === 0) return;
    const overlay = document.createElement('div');
    overlay.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;background:rgba(0,0,0,0.6);z-index:9999;display:flex;align-items:center;justify-content:center;padding:16px;';
    overlay.onclick = function(ev){ if(ev.target===overlay) overlay.remove(); };
    const modal = document.createElement('div');
    modal.style.cssText = 'background:var(--surface);border-radius:var(--radius);max-width:480px;width:100%;max-height:80vh;overflow-y:auto;padding:24px;position:relative;';
    const dateRange = allGroceryDeals[0]?.dateRange || '';
    modal.innerHTML = `<button onclick="this.closest('div[style*=fixed]').remove()" class="modal-close-btn">✕</button>
        <h3 style="margin-bottom:4px;">🏷️ John Herr's Weekly Deals</h3>
        ${dateRange ? `<p style="font-size:0.8rem;color:var(--gold-text);font-weight:600;margin-bottom:12px;">${dateRange}</p>` : ''}
        ${allGroceryDeals.map((d,i) => `<div style="padding:8px 0;${i>0?'border-top:1px solid var(--border);':''}">
            <span style="font-weight:600;">${d.item}</span>
            <span style="color:var(--gold-text);font-weight:700;float:right;">${d.salePrice}</span>
            ${d.regularPrice ? `<br><span style="font-size:0.75rem;color:var(--text-muted);text-decoration:line-through;">${d.regularPrice}</span>` : ''}
            ${d.savings ? `<span style="font-size:0.75rem;color:#16a34a;margin-left:6px;">${d.savings}</span>` : ''}
        </div>`).join('')}
        <a href="https://www.johnherrsvillagemarket.com/weekly-ad" target="_blank" class="btn btn-sm btn-ticket" style="display:block;text-align:center;margin-top:16px;">View Full Circular</a>`;
    overlay.appendChild(modal);
    document.body.appendChild(overlay);
};

// Global Search
window.openSearch = function() {
    const overlay = document.createElement('div');
    overlay.id = 'search-overlay';
    overlay.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;background:var(--bg);z-index:9999;display:flex;flex-direction:column;';
    overlay.innerHTML = `
        <div style="padding:16px;display:flex;align-items:center;gap:12px;border-bottom:1px solid var(--border);background:var(--surface);">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="var(--text-muted)" stroke-width="2.2" stroke-linecap="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
            <input id="search-input" type="text" placeholder="Search events, news, food, services..." autofocus style="flex:1;padding:10px;border:none;font-family:inherit;font-size:1rem;background:transparent;color:var(--text);outline:none;">
            <button onclick="document.getElementById('search-overlay').remove()" style="background:none;border:none;font-size:1.2rem;cursor:pointer;color:var(--text-muted);padding:4px 8px;">✕</button>
        </div>
        <div id="search-results" style="flex:1;overflow-y:auto;padding:16px;"></div>`;
    document.body.appendChild(overlay);
    const input = document.getElementById('search-input');
    // Debounce search input — runSearch does a full filter + DOM rebuild on
    // ~1200 events, which feels laggy on phones for longer queries. 120ms
    // wait gives the user time to finish typing a word before we re-render.
    // Empty input still clears immediately (no debounce on the cleared state)
    // since users tend to expect Backspace-to-clear to feel instant.
    let searchDebounceTimer = null;
    input.addEventListener('input', function(){
        const val = this.value;
        clearTimeout(searchDebounceTimer);
        if (!val) {
            // Cleared input: respond immediately, no delay
            runSearch('');
            return;
        }
        searchDebounceTimer = setTimeout(() => runSearch(val), 120);
    });
    input.addEventListener('keydown', function(ev){ if(ev.key==='Escape') overlay.remove(); });
    document.getElementById('search-results').innerHTML = '<p style="color:var(--text-muted);text-align:center;margin-top:40px;">Start typing to search across all content</p>';
    // Focus the input — autofocus attribute isn't reliable for dynamically-injected elements
    // Small delay ensures the browser has painted the overlay before focusing (prevents iOS keyboard jank)
    setTimeout(() => input.focus(), 50);
};

function runSearch(q) {
    const results = document.getElementById('search-results');
    if (!q || q.length < 2) {
        results.innerHTML = '<p style="color:var(--text-muted);text-align:center;margin-top:40px;">Start typing to search across all content</p>';
        return;
    }
    const ql = q.toLowerCase();
    let html = '';

    // Search Events (non-sport, upcoming)
    const now = new Date();
    const nowMs = now.getTime();
    // title-first ranking (2026-10-07): a TITLE hit outranks a location/tag hit,
    // then soonest first. "concert" used to fill all six slots with near-term
    // rows at "Biemesderfer Concert Hall" and never reach the Oct 25 "Concert
    // Band and Wind Ensemble Concert". Same match set and cap; only the order.
    const eventHits = allEvents.map(e => {
        if (!e || isSportEvent(e)) return null; // games render in the Sports section below (exact complement of that bucket -- no dupes)
        if ((e._dateMs || 0) < nowMs) return null;
        // 2026-12-07 (Adam): an event the viewer's identity hides from the feed is not a
        // search hit either -- same rule as hidden places (2026-12-02). It used to list
        // with a gold badge and a "Not shown in your feed" note.
        if (isHiddenForViewer(e)) return null;
        const titleHit = String(e.title || '').toLowerCase().includes(ql);
        const otherHit = (String(e.location || '') + ' ' + (e.tags||[]).join(' ')).toLowerCase().includes(ql);
        return titleHit ? { e, s: 2 } : otherHit ? { e, s: 1 } : null;
    }).filter(Boolean)
      .sort((a, b) => (b.s - a.s) || ((a.e._dateMs || 0) - (b.e._dateMs || 0)))
      .slice(0, 6)
      .map(x => x.e);
    if (eventHits.length) {
        html += `<div style="margin-bottom:20px;"><h4 class="modal-section-label">📅 Events</h4>`;
        eventHits.forEach(e => {
            const d = new Date(e.date);
            const src = (e.tags||[])[0] || '';
            const eventKey = evKeyJs(getEventKey(e));
            const clickAction = `document.getElementById('search-overlay').remove();window.openEventDetails(${eventKey});`;
            html += `<div class="search-result" onclick="${clickAction}">
                <span style="font-size:0.7rem;color:var(--text-muted);">${src}</span>
                <p style="font-weight:600;margin:2px 0;">${e.title}</p>
                <span style="font-size:0.8rem;color:var(--text-muted);">${formatDate(d)} · ${cleanLocation(e.location)}</span>
            </div>`;
        });
        html += '</div>';
    }

    // Search Sports (upcoming games)
    const sportHits = allEvents.filter(e => {
        // Shared predicate (sports page + timeline use it too): includes Club Sports
        // and sport-tag-only events, excludes Athletic Camps. The Events bucket above
        // excludes exactly this set, so the two sections partition cleanly.
        if (!isSportEvent(e)) return false;
        if ((e._dateMs || 0) < nowMs) return false;
        if (isHiddenForViewer(e)) return false;   // 2026-12-07: hidden games (MU club sports for Locals) are not hits
        const text = (e.title + ' ' + e.location + ' ' + (e.tags||[]).join(' ')).toLowerCase();
        return text.includes(ql);
    }).slice(0, 6);
    if (sportHits.length) {
        html += `<div style="margin-bottom:20px;"><h4 class="modal-section-label">🏆 Sports</h4>`;
        sportHits.forEach(e => {
            const d = new Date(e.date);
            const src = (e.tags||[])[0] || '';
            const eventKey = evKeyJs(getEventKey(e));
            const clickAction = `document.getElementById('search-overlay').remove();window.openEventDetails(${eventKey});`;
            html += `<div class="search-result" onclick="${clickAction}">
                <span style="font-size:0.7rem;color:var(--text-muted);">${src}</span>
                <p style="font-weight:600;margin:2px 0;">${e.title}</p>
                <span style="font-size:0.8rem;color:var(--text-muted);">${formatDate(d)} · ${cleanLocation(e.location)}</span>
            </div>`;
        });
        html += '</div>';
    }

    // Search News
    const newsHits = (currentNews||[]).filter(n => {
        // Respect affiliation-based source hiding (marauders don't see PM/Borough
        // news in search unless they've favorited one).
        if (isNewsFromHiddenSource(n)) return false;
        return (n.title + ' ' + n.source).toLowerCase().includes(ql);
    }).slice(0, 5);
    if (newsHits.length) {
        html += `<div style="margin-bottom:20px;"><h4 class="modal-section-label">📰 News</h4>`;
        newsHits.forEach(n => {
            html += `<div class="search-result" onclick="window.open('${n.link}','_blank')">
                <span style="font-size:0.7rem;color:var(--text-muted);">${n.source}</span>
                <p style="font-weight:600;margin:2px 0;">${escHtml(decodeEntities(n.title))}</p>
                <span style="font-size:0.8rem;color:var(--text-muted);">${n.date || ''}</span>
            </div>`;
        });
        html += '</div>';
    }

    // Search Places (food + services)
    // Building services (2026-10-14): campus rows carry a `services` array
    // from the sheet; a hit on one of them outranks a name/description hit
    // and the row says WHICH service matched ("ID Services · at Boyer Building").
    const svcMatch = s => (s.services || []).find(x => x.toLowerCase().includes(ql)) || '';
    const svcHits = (allPlaces||[]).filter(s => {
        // 2026-12-02 (Adam): a place the viewer's identity hides from the map and the
        // lists is not a search hit either. Before this it was listed with a "Not shown
        // on your map" note, and tapping it landed on a map with nothing highlighted
        // (a townie searching "ID Services" got "ID Services · at Boyer Building").
        // Hidden EVENTS and games follow the same rule since 2026-12-07.
        if (!placeAudienceVisible(s)) return false;
        return svcMatch(s) || (s.name + ' ' + (s.category||'') + ' ' + (s.cuisine||'') + ' ' + (s.description||'')).toLowerCase().includes(ql);
    }).sort((a, b) => (svcMatch(b) ? 1 : 0) - (svcMatch(a) ? 1 : 0)).slice(0, 5);
    if (svcHits.length) {
        html += `<div style="margin-bottom:20px;"><h4 class="modal-section-label">📍 Places</h4>`;
        svcHits.forEach(s => {
            // Land ON the place (2026-10-14): the old handler only switched to
            // /map, so "ID Services" → Boyer loaded the page with nothing
            // highlighted. openPlaceFromSearch clears a blocking chip/lens,
            // pulls the card up and opens the pin's popup once the map is up.
            const slug = placeSlug(s).replace(/'/g, "\\'");
            const matchedSvc = svcMatch(s);
            const titleLine = matchedSvc ? `${escHtml(matchedSvc)} <span style="font-weight:400;color:var(--text-muted);">· at ${escHtml(s.name)}</span>` : escHtml(s.name);
            const subLine = matchedSvc
                ? `${s.category||''} · ${(s.services||[]).length} service${(s.services||[]).length === 1 ? '' : 's'} here`
                : `${s.category||s.cuisine||''} · ${s.description?.substring(0,60)||''}`;
            html += `<div class="search-result" onclick="document.getElementById('search-overlay').remove();window.openPlaceFromSearch('${slug}');">
                <p style="font-weight:600;margin:2px 0;">${titleLine}</p>
                <span style="font-size:0.8rem;color:var(--text-muted);">${subLine}</span>
            </div>`;
        });
        html += '</div>';
    }

    if (!html) {
        html = `<p style="color:var(--text-muted);text-align:center;margin-top:40px;">No results for "${q}"</p>`;
    }
    results.innerHTML = html;
}

window.refreshCam=function(){const cam=document.getElementById('cam-img');if(cam)cam.src=`/wxcam.php?t=${Date.now()}`;const t=document.getElementById('cam-time');if(t)t.textContent=`Updated: ${new Date().toLocaleTimeString()}`;};

// Advertise Form
window.openAdvertiseForm = function() {
    const overlay = document.createElement('div');
    overlay.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;background:rgba(0,0,0,0.6);z-index:9999;display:flex;align-items:center;justify-content:center;padding:16px;overflow-y:auto;';
    overlay.onclick = function(ev){ if(ev.target===overlay) overlay.remove(); };
    const modal = document.createElement('div');
    modal.style.cssText = 'background:var(--surface);border-radius:var(--radius);max-width:520px;width:100%;max-height:90vh;overflow-y:auto;padding:28px;position:relative;';
    modal.innerHTML = `
        <button onclick="this.closest('div[style*=fixed]').remove()" class="modal-close-btn">✕</button>
        <h3 style="margin-bottom:4px;">📢 Advertise With Us</h3>
        <p style="font-size:0.8rem;color:var(--text-muted);margin-bottom:16px;">Tell us how we can help and we'll get back to you within 24 hours.</p>
        <div id="adv-form-fields">
            <label style="font-size:0.82rem;font-weight:700;display:block;margin-bottom:4px;">Business Name *</label>
            <input id="adv-biz" type="text" placeholder="e.g. Joe's Pizza" style="width:100%;padding:10px;border:1px solid var(--border);border-radius:var(--radius-sm);font-family:inherit;font-size:0.9rem;margin-bottom:12px;background:var(--bg);color:var(--text);">

            <label style="font-size:0.82rem;font-weight:700;display:block;margin-bottom:4px;">Contact Name *</label>
            <input id="adv-name" type="text" placeholder="Your name" style="width:100%;padding:10px;border:1px solid var(--border);border-radius:var(--radius-sm);font-family:inherit;font-size:0.9rem;margin-bottom:12px;background:var(--bg);color:var(--text);">

            <div style="display:flex;gap:12px;margin-bottom:12px;">
                <div style="flex:1;">
                    <label style="font-size:0.82rem;font-weight:700;display:block;margin-bottom:4px;">Email *</label>
                    <input id="adv-email" type="email" placeholder="you@business.com" style="width:100%;padding:10px;border:1px solid var(--border);border-radius:var(--radius-sm);font-family:inherit;font-size:0.9rem;background:var(--bg);color:var(--text);">
                </div>
                <div style="flex:1;">
                    <label style="font-size:0.82rem;font-weight:700;display:block;margin-bottom:4px;">Phone *</label>
                    <input id="adv-phone" type="tel" placeholder="717-555-1234" style="width:100%;padding:10px;border:1px solid var(--border);border-radius:var(--radius-sm);font-family:inherit;font-size:0.9rem;background:var(--bg);color:var(--text);">
                </div>
            </div>

            <label style="font-size:0.82rem;font-weight:700;display:block;margin-bottom:4px;">Website</label>
            <input id="adv-website" type="url" placeholder="https://yourbusiness.com" style="width:100%;padding:10px;border:1px solid var(--border);border-radius:var(--radius-sm);font-family:inherit;font-size:0.9rem;margin-bottom:12px;background:var(--bg);color:var(--text);">

            <label style="font-size:0.82rem;font-weight:700;display:block;margin-bottom:6px;">Audience Preference</label>
            <div id="adv-audience" style="display:flex;flex-wrap:wrap;gap:8px;margin-bottom:12px;">
                ${['Locals','University Community','Both'].map(a => `<label style="display:flex;align-items:center;gap:5px;font-size:0.85rem;padding:6px 12px;border:1px solid var(--border);border-radius:var(--radius-sm);cursor:pointer;background:var(--bg);"><input type="radio" value="${a}" name="adv-aud" style="accent-color:var(--gold);"> ${a}</label>`).join('')}
            </div>

            <label style="font-size:0.82rem;font-weight:700;display:block;margin-bottom:4px;">Tell us more</label>
            <textarea id="adv-msg" rows="3" placeholder="What are you looking for? Any questions?" style="width:100%;padding:10px;border:1px solid var(--border);border-radius:var(--radius-sm);font-family:inherit;font-size:0.9rem;margin-bottom:16px;resize:vertical;background:var(--bg);color:var(--text);"></textarea>

            <button id="adv-submit-btn" onclick="submitAdvertise()" class="btn btn-sm btn-ticket" style="display:block;width:100%;text-align:center;padding:12px;font-size:0.95rem;">Submit →</button>
        </div>
        <div id="adv-success" style="display:none;text-align:center;padding:24px 0;">
            <p style="font-size:1.5rem;margin-bottom:8px;">✅</p>
            <h3 style="margin-bottom:8px;">We'll Be in Touch!</h3>
            <p style="font-size:0.85rem;color:var(--text-muted);">Thanks for your interest. We'll reach out within 24 hours to discuss the best placement for your business.</p>
        </div>`;
    overlay.appendChild(modal);
    document.body.appendChild(overlay);
};

window.submitAdvertise = function() {
    const biz = document.getElementById('adv-biz').value.trim();
    const name = document.getElementById('adv-name').value.trim();
    const email = document.getElementById('adv-email').value.trim();
    const phone = document.getElementById('adv-phone').value.trim();
    const website = document.getElementById('adv-website').value.trim();
    const msg = document.getElementById('adv-msg').value.trim();
    const audEl = document.querySelector('input[name="adv-aud"]:checked');
    const audience = audEl ? audEl.value : '';

    if(!biz || !name || !email || !phone) {
        alert('Please fill in Business Name, Contact Name, Email, and Phone.');
        return;
    }

    const btn = document.getElementById('adv-submit-btn');
    btn.textContent = 'Submitting...';
    btn.disabled = true;

    // The Form has a single "Name" question — combine business + contact into it.
    const formData = new URLSearchParams();
    formData.append('entry.1812391001', biz + ' — ' + name);
    formData.append('entry.2112425545', email);
    formData.append('entry.336196442', phone);
    formData.append('entry.1305587255', website);
    formData.append('entry.1887090090', msg);
    if (audience) formData.append('entry.180355862', audience);

    fetch('https://docs.google.com/forms/d/e/1FAIpQLSfSGk9g9R4YHuEbiIdY537G3UztmlXjzDgYFDgr1X5wsN7rqA/formResponse', {
        method: 'POST',
        mode: 'no-cors',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: formData.toString()
    }).then(() => {
        document.getElementById('adv-form-fields').style.display = 'none';
        document.getElementById('adv-success').style.display = 'block';
    }).catch(() => {
        document.getElementById('adv-form-fields').style.display = 'none';
        document.getElementById('adv-success').style.display = 'block';
    });
};

// Submit Event Form
window.openSubmitEvent = function(preselectType) {
    const overlay = document.createElement('div');
    overlay.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;background:rgba(0,0,0,0.6);z-index:9999;display:flex;align-items:center;justify-content:center;padding:16px;overflow-y:auto;';
    overlay.onclick = function(ev){ if(ev.target===overlay) overlay.remove(); };
    const modal = document.createElement('div');
    modal.style.cssText = 'background:var(--surface);border-radius:var(--radius);max-width:520px;width:100%;max-height:90vh;overflow-y:auto;padding:28px;position:relative;';
    modal.innerHTML = `
        <button onclick="this.closest('div[style*=fixed]').remove()" class="modal-close-btn">✕</button>
        <h3 style="margin-bottom:4px;">📝 Submit an Event or Signup</h3>
        <p style="font-size:0.8rem;color:var(--text-muted);margin-bottom:16px;">Share a community event or registration with Millersville. Submissions are reviewed before publishing.</p>
        <div id="submit-event-form">
            <label style="font-size:0.82rem;font-weight:700;display:block;margin-bottom:4px;">What are you submitting? *</label>
            <select id="se-type" onchange="document.getElementById('se-deadline-row').style.display = this.value==='Signup or Registration' ? 'block' : 'none';" style="width:100%;padding:10px;border:1px solid var(--border);border-radius:var(--radius-sm);font-family:inherit;font-size:0.9rem;margin-bottom:12px;background:var(--bg);color:var(--text);">
                <option value="Event">Event</option>
                <option value="Signup or Registration">Signup or Registration</option>
            </select>

            <label style="font-size:0.82rem;font-weight:700;display:block;margin-bottom:4px;">Event / Program Name *</label>
            <input id="se-name" type="text" placeholder="e.g. Spring Community Festival" style="width:100%;padding:10px;border:1px solid var(--border);border-radius:var(--radius-sm);font-family:inherit;font-size:0.9rem;margin-bottom:12px;background:var(--bg);color:var(--text);">

            <label style="font-size:0.82rem;font-weight:700;display:block;margin-bottom:4px;">Who is this event for? *</label>
            <select id="se-audience" style="width:100%;padding:10px;border:1px solid var(--border);border-radius:var(--radius-sm);font-family:inherit;font-size:0.9rem;margin-bottom:12px;background:var(--bg);color:var(--text);">
                <option value="">Choose…</option>
                <option value="Millersville Marauders">Millersville Marauders (MU students)</option>
                <option value="Townies">Townies (local community)</option>
                <option value="Both">Both</option>
            </select>

            <label style="font-size:0.82rem;font-weight:700;display:block;margin-bottom:4px;">Is this an event for children? *</label>
            <select id="se-kids" style="width:100%;padding:10px;border:1px solid var(--border);border-radius:var(--radius-sm);font-family:inherit;font-size:0.9rem;margin-bottom:12px;background:var(--bg);color:var(--text);">
                <option value="">Choose…</option>
                <option value="Yes">Yes</option>
                <option value="No">No</option>
            </select>

            <div id="se-deadline-row" style="display:none;">
                <label style="font-size:0.82rem;font-weight:700;display:block;margin-bottom:4px;">Registration Deadline *</label>
                <input id="se-deadline" type="date" style="width:100%;padding:10px;border:1px solid var(--border);border-radius:var(--radius-sm);font-family:inherit;font-size:0.9rem;margin-bottom:12px;background:var(--bg);color:var(--text);">
            </div>

            <div style="display:flex;gap:12px;margin-bottom:12px;">
                <div style="flex:1;">
                    <label style="font-size:0.82rem;font-weight:700;display:block;margin-bottom:4px;">Start Date *</label>
                    <input id="se-date" type="date" style="width:100%;padding:10px;border:1px solid var(--border);border-radius:var(--radius-sm);font-family:inherit;font-size:0.9rem;background:var(--bg);color:var(--text);">
                </div>
                <div style="flex:1;">
                    <label style="font-size:0.82rem;font-weight:700;display:block;margin-bottom:4px;">Start Time *</label>
                    <input id="se-time" type="time" style="width:100%;padding:10px;border:1px solid var(--border);border-radius:var(--radius-sm);font-family:inherit;font-size:0.9rem;background:var(--bg);color:var(--text);">
                </div>
            </div>

            <div style="display:flex;gap:12px;margin-bottom:12px;">
                <div style="flex:1;">
                    <label style="font-size:0.82rem;font-weight:700;display:block;margin-bottom:4px;">End Date</label>
                    <input id="se-end-date" type="date" style="width:100%;padding:10px;border:1px solid var(--border);border-radius:var(--radius-sm);font-family:inherit;font-size:0.9rem;background:var(--bg);color:var(--text);">
                </div>
                <div style="flex:1;">
                    <label style="font-size:0.82rem;font-weight:700;display:block;margin-bottom:4px;">End Time</label>
                    <input id="se-end-time" type="time" style="width:100%;padding:10px;border:1px solid var(--border);border-radius:var(--radius-sm);font-family:inherit;font-size:0.9rem;background:var(--bg);color:var(--text);">
                </div>
            </div>

            <label style="font-size:0.82rem;font-weight:700;display:block;margin-bottom:4px;">Location *</label>
            <input id="se-location" type="text" placeholder="e.g. Millersville Borough Park" style="width:100%;padding:10px;border:1px solid var(--border);border-radius:var(--radius-sm);font-family:inherit;font-size:0.9rem;margin-bottom:12px;background:var(--bg);color:var(--text);">

            <label style="font-size:0.82rem;font-weight:700;display:block;margin-bottom:4px;">Description *</label>
            <textarea id="se-desc" rows="3" placeholder="Tell us about the event..." style="width:100%;padding:10px;border:1px solid var(--border);border-radius:var(--radius-sm);font-family:inherit;font-size:0.9rem;margin-bottom:12px;resize:vertical;background:var(--bg);color:var(--text);"></textarea>

            <label style="font-size:0.82rem;font-weight:700;display:block;margin-bottom:4px;">Contact Email *</label>
            <input id="se-email" type="email" placeholder="your@email.com" style="width:100%;padding:10px;border:1px solid var(--border);border-radius:var(--radius-sm);font-family:inherit;font-size:0.9rem;margin-bottom:12px;background:var(--bg);color:var(--text);">

            <label style="font-size:0.82rem;font-weight:700;display:block;margin-bottom:4px;">Website / Link</label>
            <input id="se-link" type="url" placeholder="https://..." style="width:100%;padding:10px;border:1px solid var(--border);border-radius:var(--radius-sm);font-family:inherit;font-size:0.9rem;margin-bottom:16px;background:var(--bg);color:var(--text);">

            <button id="se-submit-btn" onclick="submitEvent()" class="btn btn-sm btn-ticket" style="display:block;width:100%;text-align:center;padding:12px;font-size:0.95rem;">Submit Event</button>
        </div>
        <div id="se-success" style="display:none;text-align:center;padding:24px 0;">
            <p style="font-size:1.5rem;margin-bottom:8px;">✅</p>
            <h3 style="margin-bottom:8px;">Event Submitted!</h3>
            <p style="font-size:0.85rem;color:var(--text-muted);">Thanks for sharing! Your event will appear on the site after review.</p>
        </div>`;
    overlay.appendChild(modal);
    document.body.appendChild(overlay);
    if (preselectType) {
        const typeSel = document.getElementById('se-type');
        if (typeSel) {
            typeSel.value = preselectType;
            const dr = document.getElementById('se-deadline-row');
            if (dr) dr.style.display = preselectType === 'Signup or Registration' ? 'block' : 'none';
        }
    }
};

window.submitEvent = function() {
    const name = document.getElementById('se-name').value.trim();
    const date = document.getElementById('se-date').value;
    const time = document.getElementById('se-time').value;
    const endDate = document.getElementById('se-end-date').value;
    const endTime = document.getElementById('se-end-time').value;
    const location = document.getElementById('se-location').value.trim();
    const desc = document.getElementById('se-desc').value.trim();
    const email = document.getElementById('se-email').value.trim();
    const link = document.getElementById('se-link').value.trim();
    const audience = document.getElementById('se-audience').value;
    const kids = document.getElementById('se-kids').value;
    const type = document.getElementById('se-type') ? document.getElementById('se-type').value : 'Event';
    const deadline = document.getElementById('se-deadline') ? document.getElementById('se-deadline').value.trim() : '';

    // Mirror the REQUIRED questions on the Google Form. The POST is mode:'no-cors',
    // so the browser can't see a rejection — if a Form-required field is missing,
    // Google silently discards the whole submission while the user still sees the
    // success screen. The client must enforce the same required set, or submissions
    // vanish without a trace.
    if(!name || !desc || !audience || !kids || !date || !time || !location || !email) {
        alert('Please fill in all required fields: Event Name, Description, Audience, whether it\u2019s for children, Start Date, Start Time, Location, and Contact Email.');
        return;
    }

    if (type === 'Signup or Registration' && !deadline) {
        alert('For a signup or registration, please enter the Registration Deadline.');
        return;
    }

    const btn = document.getElementById('se-submit-btn');
    btn.textContent = 'Submitting...';
    btn.disabled = true;

    // Start/End Date are Date questions and Start/End Time are Time questions on the
    // Form. Post the raw <input> value to the BARE entry ID — entry.885260694=2026-06-19
    // and entry.499967239=05:11 (the form's "Get pre-filled link" generates exactly this).
    // Do NOT use Google's composite entry.NNN_year/_month/_day or _hour/_minute form;
    // these questions don't accept it here and the value gets dropped.
    const formData = new URLSearchParams();
    formData.append('entry.490875700', name);
    formData.append('entry.1500961889', desc);
    formData.append('entry.912188599', audience);        // Audience: Millersville Marauders | Townies | Both
    formData.append('entry.1083341292', kids);           // Is this an event for children? Yes | No
    formData.append('entry.885260694', date);            // Start Date  (Date question, raw YYYY-MM-DD)
    formData.append('entry.499967239', time);            // Start Time  (Time question, raw HH:MM 24h)
    if(endDate) formData.append('entry.884959691', endDate);   // End Date  (Date question)
    if(endTime) formData.append('entry.1349393568', endTime);  // End Time  (Time question)
    formData.append('entry.461670075', location);
    formData.append('entry.6546809', email);
    formData.append('entry.946075783', link);
    formData.append('entry.992070299', type);            // Type: Event | Signup or Registration
    if (deadline) formData.append('entry.1625050499', deadline);  // Registration deadline (signups)

    fetch('https://docs.google.com/forms/d/e/1FAIpQLSeBPjHbqbhZ9YTYK4s5xZzi3nxfPcID_zDKq5HkUlhuh7LWfw/formResponse', {
        method: 'POST',
        mode: 'no-cors',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: formData.toString()
    }).then(() => {
        document.getElementById('submit-event-form').style.display = 'none';
        document.getElementById('se-success').style.display = 'block';
    }).catch(() => {
        document.getElementById('submit-event-form').style.display = 'none';
        document.getElementById('se-success').style.display = 'block';
    });
};
