// Resume fix for Tizen 5 (2019) TVs.
//
// Leave TizenTube with a video open, open another app, come back: the page keeps
// working but the video stays frozen or black until TizenBrew is restarted
// (reisxd/TizenTube #65, #117). Backing out of the video before switching avoids it.
//
// Two layers (details and TV evidence above wentAway()):
// 1) Prevention: when the Home bar opens (blur, the last event the page gets live), close
//    the playing video and reopen it at the same second on return.
// 2) Recovery: if the video died anyway, reload the page at once and reopen the video at
//    the saved second. (Opening a video inside the dead page does not help.)
//
// "Back from the background" is detected several ways, because on some TVs the page
// gets no visibilitychange at all: visibility/webkit visibility, pagehide/pageshow,
// blur/focus, freeze/resume, and a heartbeat that notices the page was suspended.
//
// TEST BUILD: while the setting is on, a small panel in the top-left corner lists what
// the page saw, so a test on the TV shows which step failed.
//
// Off by default: Settings -> Video player -> "Keep playing after switching apps".

import { configRead } from '../config.js';
import resolveCommand from '../resolveCommand.js';

const PENDING_KEY = 'tt-resume-fix-pending';
const LOG_KEY = 'tt-resume-fix-log';
const PENDING_MAX_AGE_MS = 10 * 60 * 1000;
const GAP_MS = 4000;          // heartbeat silent this long: the page was suspended
const HEARTBEAT_MS = 1000;

let lastWatch = null;         // { command, time } of the video last seen playing
let away = false;             // an event said the page went to the background
let lastBeat = Date.now();
let lastReturnAt = 0;
let busy = false;             // a reopen is in progress

const enabled = () => configRead('enableResumeFix') === true;

// ---------- safety brake ----------
// The fix closes, reopens and reloads videos on its own. When it misreads the TV (a slow
// video start looks like a suspended page, a stray blur looks like the Home bar), it can
// keep doing that and a video never gets to play. Allow at most MAX_ACTIONS such steps in
// ACTION_WINDOW_MS (counted across reloads); past that, stand down until the app restarts.
const ACTIONS_KEY = 'tt-resume-fix-actions';
const ACTION_WINDOW_MS = 2 * 60 * 1000;
const MAX_ACTIONS = 3;
const MIN_PLAYED_S = 3;       // a video must have played this long before a blur may close it
let stoodDown = false;

function allowAction(what) {
    if (stoodDown) return false;
    let stamps = [];
    try { stamps = JSON.parse(window.sessionStorage[ACTIONS_KEY] || '[]'); } catch (e) { }
    const now = Date.now();
    stamps = stamps.filter(t => now - t < ACTION_WINDOW_MS);
    if (stamps.length >= MAX_ACTIONS) {
        stoodDown = true;
        log(`${what}: skipped, ${stamps.length} steps in the last ${ACTION_WINDOW_MS / 60000} min. Resume fix stands down until restart.`);
        return false;
    }
    stamps.push(now);
    try { window.sessionStorage[ACTIONS_KEY] = JSON.stringify(stamps); } catch (e) { }
    return true;
}

// ---------- on-screen log (test build) ----------
let panel = null;
let panelTimer = null;
function readLog() {
    try { return JSON.parse(window.localStorage[LOG_KEY] || '[]'); } catch (e) { return []; }
}
function log(text) {
    console.info('[TizenTube resume]', text);
    if (!enabled()) return;
    const d = new Date();
    const stamp = `${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
    const lines = readLog().concat(`${stamp} ${text}`).slice(-20);
    try { window.localStorage[LOG_KEY] = JSON.stringify(lines); } catch (e) { }
    showPanel(lines);
}
function showPanel(lines) {
    if (!document.body) return;
    if (!panel) {
        panel = document.createElement('div');
        panel.style.cssText = 'position:fixed;left:24px;top:24px;z-index:2147483647;max-width:60vw;' +
            'padding:10px 14px;background:rgba(0,0,0,.82);color:#9f9;font:16px/1.35 monospace;' +
            'white-space:pre-wrap;border-radius:8px;pointer-events:none';
        document.body.appendChild(panel);
    }
    panel.textContent = 'TizenTube resume fix (test)\n' + lines.join('\n');
    panel.style.display = 'block';
    clearTimeout(panelTimer);
    panelTimer = setTimeout(() => { if (panel) panel.style.display = 'none'; }, 20000);
}

// ---------- player helpers ----------
// The first test builds looked for <ytlr-player class="ytLrPlayerEnabled"> and never found an open
// video on the TV (panel: "player=closed saved=none" while a video played). Use what the rest of
// TizenTube relies on instead: the watch URL in location.hash (as sponsorblock does) and the
// YouTube player element's own API (.html5-video-player, as videoQueuing/preferredVideoQuality do).

function playerService() {
    try {
        if (!window._yttv) return null;
        const mappings = Object.values(window._yttv).find(a => a && a.mappings);
        return mappings ? mappings.get('PlayerService') : null;
    } catch (e) { return null; }
}

function ytPlayer() { return document.querySelector('.html5-video-player'); }

/** The video id in the watch URL (#/watch?v=ID...), or null when not on a watch page. */
function videoIdFromHash() {
    const hash = window.location.hash || '';
    if (hash.indexOf('/watch') === -1) return null;
    const m = hash.match(/[?&]v=([A-Za-z0-9_-]{6,20})/);
    return m ? m[1] : null;
}

/** What is open now: { videoId, time, playing } or null when no video is open. */
function currentVideo() {
    const player = ytPlayer();
    let videoId = videoIdFromHash();
    let time = NaN;
    let playing = false;
    try {
        const data = player && player.getVideoData && player.getVideoData();
        // A watch page whose URL carries no v= (it happens): take the id from the player.
        if (!videoId && (window.location.hash || '').indexOf('/watch') !== -1 && data && data.video_id) videoId = data.video_id;
    } catch (e) { }
    try { if (player && player.getCurrentTime) time = Number(player.getCurrentTime()); } catch (e) { }
    try {
        const state = player && player.getPlayerStateObject && player.getPlayerStateObject();
        playing = !!(state && state.isPlaying);
    } catch (e) { }
    const video = document.querySelector('video');
    if (video) {
        if (!Number.isFinite(time) || time <= 0) time = Number(video.currentTime);
        if (!playing) playing = !video.paused && !video.ended;
    }
    if (!videoId) return null;
    return { videoId, time: Number.isFinite(time) ? time : 0, playing };
}

function playerOpen() { return !!currentVideo(); }

/** The watch command for `videoId` (the open video by default), starting at `time` seconds. */
function watchCommand(time, videoId) {
    const open = currentVideo();
    const id = videoId || (open && open.videoId);
    if (!id) return null;
    const startTimeSeconds = Math.max(0, Math.floor(time || 0));
    // Prefer YouTube's own command for the loaded video (keeps playlist context); else a plain one.
    try {
        const config = playerService() && playerService().loadedPlaybackConfig;
        if (config && config.watchEndpoint && config.watchEndpoint.videoId === id) {
            const watchEndpoint = JSON.parse(JSON.stringify(config.watchEndpoint));
            watchEndpoint.startTimeSeconds = startTimeSeconds;
            return { clickTrackingParams: config.clickTrackingParams, commandMetadata: config.commandMetadata, watchEndpoint };
        }
    } catch (e) { }
    return { watchEndpoint: { videoId: id, startTimeSeconds } };
}

function describe(command) {
    return `${command.watchEndpoint.videoId}@${command.watchEndpoint.startTimeSeconds}s`;
}

/** One line of what the page sees, for the test panel. */
function diag() {
    const v = document.querySelector('video');
    const open = currentVideo();
    const hash = (window.location.hash || '-').slice(0, 28);
    return `hash=${hash} vid=${open ? open.videoId : '-'} t=${open ? open.time.toFixed(1) : '-'} ` +
        `playing=${open ? open.playing : '-'} <video>=${v ? (v.paused ? 'paused' : 'on') : 'none'} ` +
        `ytplayer=${ytPlayer() ? 'y' : 'n'} ps=${playerService() ? 'y' : 'n'}`;
}

// ---------- remember the playing video ----------
function remember() {
    if (document.hidden || busy) return;
    const open = currentVideo();
    if (!open || !open.playing || open.time <= 0) return;
    const command = watchCommand(open.time, open.videoId);
    if (command) lastWatch = { command, time: open.time };
}

// ---------- going away / coming back ----------
// What the TV does (test panel, 2026-12-03):
//  - "blur" arrives live, when the Home bar opens; the video is still playing then.
//  - The page is frozen while another app is in front. "hidden" and "visible" are only
//    delivered on return, in the same second, and by then the video is already dead
//    (time 0, paused). So acting on "hidden" is too late.
//  - Reopening a video inside the page does not help; a page reload does.
// Hence: on blur, close the video ourselves (prevention). On return, reopen it at the
// saved second, or, if it died anyway, reload the page straight away and reopen it there.

let backedOut = null;         // the video we closed ourselves on blur
let epoch = 0;                // bumped on every blur / return: a check from an older one gives up
let reopenTimer = null;

/** The best known position: the live one while playing, else the last remembered one. */
function bestCommand() {
    const now = currentVideo();
    if (now && now.playing && now.time > 0) return watchCommand(now.time, now.videoId);
    if (lastWatch) return lastWatch.command;
    return now ? watchCommand(now.time, now.videoId) : null;
}

function wentAway(reason) {
    // A new blur always wins over whatever an earlier return was still checking
    // (TV test 2026-12-03: the Home bar blurs and refocuses once before the real switch).
    if (reason === 'blur') { epoch++; clearTimeout(reopenTimer); busy = false; }
    if (away && backedOut) return;
    const first = !away;
    away = true;
    remember();
    const open = playerOpen();
    log(`away (${reason}) player=${open ? 'open' : 'closed'} saved=${lastWatch ? describe(lastWatch.command) : 'none'}`);
    log('  ' + diag());
    // Hiding signals arrive only on return, when it is too late; only the live blur can prevent.
    if (!enabled() || !open || reason !== 'blur' || !first) return;
    const now = currentVideo();
    if (!now || !now.playing) return;          // nothing playing: nothing for the TV to break
    // A blur in the first seconds of a video is not the Home bar: the user just started it.
    if (now.time < MIN_PLAYED_S) { log(`blur at ${now.time.toFixed(1)}s into the video: leaving it`); return; }
    if (!allowAction('close on blur')) return;
    const command = bestCommand();
    if (!command) { log('no video to save: leaving it'); return; }
    const video = document.querySelector('video');
    try { if (video) video.pause(); } catch (e) { }
    try { resolveCommand({ signalAction: { signal: 'HISTORY_BACK' } }); } catch (e) { log('back failed: ' + e); return; }
    backedOut = command;
    log('closed the player on blur: ' + describe(command));
}

/** Reload the page and open `command` there. */
function reloadTo(command, why) {
    if (!allowAction(why)) { busy = false; return; }
    busy = true;
    log(`${why}: reloading to ${describe(command)}`);
    try {
        window.localStorage[PENDING_KEY] = JSON.stringify({ command, at: Date.now() });
    } catch (e) { }
    window.location.reload();
}

/**
 * After `ms`, check that a video is playing and moving; otherwise call onStuck. A blur or
 * return in the meantime cancels the check. When it plays far from `target` seconds
 * (YouTube may start from its own saved progress), seek there.
 */
function expectPlaying(ms, target, onOk, onStuck) {
    const mine = epoch;
    setTimeout(() => {
        if (mine !== epoch || document.hidden) return;
        const v = document.querySelector('video');
        const t0 = v ? Number(v.currentTime) : NaN;
        setTimeout(() => {
            if (mine !== epoch || document.hidden) return;
            const v2 = document.querySelector('video');
            const t1 = v2 ? Number(v2.currentTime) : NaN;
            if (v2 && v2 === v && !v2.paused && Number.isFinite(t1) && t1 > t0 + 0.5) {
                if (Number.isFinite(target) && target > 0 && Math.abs(t1 - target) > 5) {
                    log(`started at ${Math.floor(t1)}s: seeking to ${Math.floor(target)}s`);
                    try { v2.currentTime = target; } catch (e) { }
                }
                onOk(t1);
            } else onStuck(v2, t1);
        }, 2000);
    }, ms);
}

function cameBack(reason) {
    const now = Date.now();
    if (now - lastReturnAt < 3000) return;      // several signals for one return
    // Only a return from somewhere: a "visible", "resume" or heartbeat gap with no blur or
    // hide before it is the page itself (a slow video start can stall it for seconds).
    if (!away) return;
    lastReturnAt = now;
    away = false;
    epoch++;
    const mine = epoch;
    if (!enabled()) return;
    const open = playerOpen();
    log(`back (${reason}) player=${open ? 'open' : 'closed'} saved=${lastWatch ? describe(lastWatch.command) : 'none'}`);
    log('  ' + diag());
    if (busy) return;

    // 1) We closed the video on blur: open it again where it was, unless another blur
    //    comes first (the Home bar refocuses once before the real switch).
    if (backedOut) {
        const command = backedOut;
        clearTimeout(reopenTimer);
        reopenTimer = setTimeout(() => {
            if (mine !== epoch || away || document.hidden) return;
            backedOut = null;
            busy = true;
            log('reopening ' + describe(command));
            try { resolveCommand(command); } catch (e) { log('reopen failed: ' + e); }
            expectPlaying(3000, command.watchEndpoint.startTimeSeconds,
                t => { log(`playing again at ${Math.floor(t)}s (closed on blur)`); busy = false; },
                (v, t) => reloadTo(command, `reopened video stuck (video=${v ? 'yes' : 'no'} t=${Number.isFinite(t) ? t.toFixed(1) : '-'})`));
        }, 2000);
        return;
    }

    // 2) The video stayed open through the switch.
    if (!open || !lastWatch) return;
    const command = lastWatch.command;
    const live = currentVideo();
    const video = document.querySelector('video');
    // Another video than the one we saw playing is open: it is starting, not dead.
    if (live && live.videoId !== command.watchEndpoint.videoId) { log(`another video open (${live.videoId}): leaving it`); return; }
    // Dead on arrival (seen on the TV: time 0, paused): reload at once, nothing else helps.
    if (!live || live.time <= 0.05 || (video && video.paused && Number(video.currentTime) <= 0.05)) {
        reloadTo(command, `video dead on return (t=${live ? live.time.toFixed(1) : '-'})`);
        return;
    }
    // Otherwise give it a moment and a play() nudge before deciding.
    busy = true;
    if (video && video.paused) {
        log('video paused: trying play()');
        try { const p = video.play(); if (p && p.catch) p.catch(() => { }); } catch (e) { }
    }
    expectPlaying(1000, NaN,
        t => { log(`video moving at ${Math.floor(t)}s: nothing to do`); busy = false; },
        (v, t) => reloadTo(command, `stuck (t=${Number.isFinite(t) ? t.toFixed(1) : '-'})`));
}

/** After a fallback reload: open the video that was playing, once YouTube is ready. */
function resumeAfterReload() {
    let pending;
    try {
        pending = JSON.parse(window.localStorage[PENDING_KEY] || 'null');
        delete window.localStorage[PENDING_KEY];
    } catch (e) { return; }
    if (!pending || !pending.command || Date.now() - pending.at > PENDING_MAX_AGE_MS) return;
    if (!enabled()) return;
    const ready = () => window._yttv && Object.values(window._yttv)
        .some(v => v && v.instance && typeof v.instance.resolveCommand === 'function');
    let tries = 0;
    const attempt = () => {
        if (ready()) {
            setTimeout(() => {
                log('after reload: reopening ' + describe(pending.command));
                busy = true;
                try { resolveCommand(pending.command); } catch (e) { log('reopen failed: ' + e); }
                setTimeout(() => {
                    const video = document.querySelector('video');
                    log(`after reload: video=${video ? 'yes' : 'no'} t=${video ? Number(video.currentTime).toFixed(1) : '-'} paused=${video ? video.paused : '-'}`);
                    // YouTube may start from its own saved progress (TV test: 165 s instead of 208 s).
                    const target = pending.command.watchEndpoint.startTimeSeconds;
                    if (video && target > 0 && Math.abs(Number(video.currentTime) - target) > 5) {
                        log(`after reload: seeking to ${target}s`);
                        try { video.currentTime = target; } catch (e) { }
                    }
                    busy = false;
                }, 8000);
            }, 1500);
            return;
        }
        if (++tries < 60) setTimeout(attempt, 500);
    };
    attempt();
}

// ---------- wiring ----------
document.addEventListener('visibilitychange', () => document.hidden ? wentAway('hidden') : cameBack('visible'));
document.addEventListener('webkitvisibilitychange', () => document.webkitHidden ? wentAway('webkit-hidden') : cameBack('webkit-visible'));
window.addEventListener('pagehide', () => wentAway('pagehide'));
window.addEventListener('pageshow', e => { if (e.persisted) cameBack('pageshow'); });
window.addEventListener('blur', () => wentAway('blur'));
window.addEventListener('focus', () => { if (away) cameBack('focus'); });
document.addEventListener('freeze', () => wentAway('freeze'));
document.addEventListener('resume', () => cameBack('resume'));

setInterval(() => {
    const now = Date.now();
    const gap = now - lastBeat;
    lastBeat = now;
    if (gap > GAP_MS) cameBack(`suspended ${Math.round(gap / 1000)}s`);
    else remember();
}, HEARTBEAT_MS);

resumeAfterReload();
function capabilities() {
    const has = path => {
        try { return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), window) !== undefined; } catch (e) { return false; }
    };
    let app = '-';
    try { app = window.tizen.application.getCurrentApplication().appInfo.id; } catch (e) { }
    return `tizen=${has('tizen') ? 'y' : 'n'} app=${app} launch=${has('tizen.application.launch') ? 'y' : 'n'} webapis=${has('webapis') ? 'y' : 'n'}`;
}
if (enabled()) setTimeout(() => log('loaded ' + capabilities()), 3000);
