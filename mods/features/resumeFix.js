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
// Debug view: Settings -> Video player -> "Show resume fix debug log" (off by default) shows a
// small panel in the top-left corner listing what the page saw, so a test on the TV shows which
// step failed. The log is always kept in localStorage ('tt-resume-fix-log') and the console.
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
// 'restart' (default): leave the video alone when the Home bar / app list opens; on return,
//   if it is stuck, restart the player and reopen the video at its second; if that does not
//   get it moving, reload the app and reopen it there.
// 'closeOnBlur' (the earlier behaviour): close the video when the Home bar opens, reopen on return.
const mode = () => (configRead('resumeFixMode') === 'closeOnBlur' ? 'closeOnBlur' : 'restart');
let wentAwayFlag = false;     // restart mode: a blur/hide happened since the last return
let hiddenAway = false;       // restart mode: the page was hidden (a real app switch, not just the app list)
let pausedWhenLeft = false;   // the video was paused (by the user) when the app lost focus
let staleAfterSwitch = false; // restart mode: back from another app with no video open; the next video may freeze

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
    if (configRead('enableResumeFixDebug') === true) showPanel(lines);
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
        // Shorts play on their own page, without v= in a /watch URL: take the id from the player.
        if (!videoId && /shorts|reel/i.test(window.location.hash || '') && data && data.video_id) videoId = data.video_id;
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
    return `${command.watchEndpoint.videoId}@${command.watchEndpoint.startTimeSeconds || 0}s`;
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
    if (first) { const v = currentVideo(); pausedWhenLeft = !!(v && !v.playing); }
    const open = playerOpen();
    log(`away (${reason}) player=${open ? 'open' : 'closed'} saved=${lastWatch ? describe(lastWatch.command) : 'none'}`);
    log('  ' + diag());
    if (enabled() && mode() === 'restart') {
        // Keep the video open; just note where it was. A hide (not a plain blur) means another
        // app came to the front, which leaves the video frozen until the page reloads.
        wentAwayFlag = true;
        if (reason !== 'blur') hiddenAway = true;
        // Take the cover picture now, while the video still shows a frame; on return it is frozen.
        if (first && open) { const c = bestCommand(); if (c) saveSnapshot(c, false); }
        return;
    }
    // Hiding signals arrive only on return, when it is too late; only the live blur can prevent.
    if (!enabled() || !open || reason !== 'blur' || !first) return;
    const now = currentVideo();
    if (!now || !now.playing) return;          // nothing playing: nothing for the TV to break
    const command = bestCommand();
    if (!command) { log('no video to save: leaving it'); return; }
    const video = document.querySelector('video');
    try { if (video) video.pause(); } catch (e) { }
    try { resolveCommand({ signalAction: { signal: 'HISTORY_BACK' } }); } catch (e) { log('back failed: ' + e); return; }
    backedOut = command;
    log('closed the player on blur: ' + describe(command));
}

/**
 * YouTube shows its "Who's watching" profile picker on start when its recurring startup
 * actions are due. A resume reload is not a new start: mark them as just shown, so the
 * page comes back with the same profile and goes straight to the video.
 */
function keepProfileThroughReload() {
    try {
        const key = 'yt.leanback.default::recurring_actions';
        const actions = JSON.parse(window.localStorage[key] || 'null');
        const data = actions && actions.data && actions.data.data;
        if (!data) return;
        const now = Date.now();
        ['startup-screen-account-selector-with-guest', 'whos_watching_fullscreen_zero_accounts',
            'startup-screen-signed-out-welcome-back'].forEach(name => {
            if (data[name]) data[name].lastFired = now;
        });
        window.localStorage[key] = JSON.stringify(actions);
    } catch (e) { log('could not keep the profile: ' + e); }
}

/**
 * Keep a still picture of the video for the cover shown while the page reloads
 * (localStorage 'tt-resume-snapshot': { image, videoId, at }). The current frame when the
 * TV allows reading it, otherwise the video's thumbnail.
 */
const SNAPSHOT_KEY = 'tt-resume-snapshot';
function saveSnapshot(command, keepEarlierFrame = true) {
    const videoId = command.watchEndpoint.videoId;
    let image = `https://i.ytimg.com/vi/${videoId}/maxresdefault.jpg`;
    try {
        const video = document.querySelector('video');
        if (video && video.videoWidth > 0) {
            const canvas = document.createElement('canvas');
            canvas.width = 960;
            canvas.height = Math.round(960 * video.videoHeight / video.videoWidth) || 540;
            const ctx = canvas.getContext('2d');
            ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
            // The TV may draw video on its own plane and give an all-black frame: check a few pixels.
            const px = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
            let lit = 0;
            for (let i = 0; i < px.length; i += 4 * 997) if (px[i] + px[i + 1] + px[i + 2] > 48) lit++;
            if (lit > 5) image = canvas.toDataURL('image/jpeg', 0.7);
        }
    } catch (e) { log('snapshot: ' + e); }
    if (!image.startsWith('data:') && keepEarlierFrame) {
        // A frame taken when leaving beats the thumbnail: keep it if it is of this video.
        try {
            const old = JSON.parse(window.localStorage[SNAPSHOT_KEY] || 'null');
            if (old && old.videoId === videoId && String(old.image).startsWith('data:')
                && Date.now() - old.at < PENDING_MAX_AGE_MS) { log('snapshot: keeping the frame from leaving'); return; }
        } catch (e) { }
    }
    try {
        window.localStorage[SNAPSHOT_KEY] = JSON.stringify({ image, videoId, at: Date.now() });
    } catch (e) { log('snapshot not saved: ' + e); }
    log('snapshot: ' + (image.startsWith('data:') ? 'frame' : 'thumbnail'));
}

/** Reload the page and open `command` there. */
function reloadTo(command, why) {
    busy = true;
    // Without a network the reload would end on an error page: wait until it is back.
    if (navigator.onLine === false) {
        log(`${why}: offline, reloading when the network is back`);
        window.addEventListener('online', () => reloadTo(command, why + ' (network back)'), { once: true });
        return;
    }
    log(`${why}: reloading to ${describe(command)}`);
    keepProfileThroughReload();
    saveSnapshot(command);
    try {
        window.localStorage[PENDING_KEY] = JSON.stringify({ command, at: Date.now(), paused: pausedWhenLeft });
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
    lastReturnAt = now;
    away = false;
    epoch++;
    const mine = epoch;
    if (!enabled()) return;
    const open = playerOpen();
    log(`back (${reason}) player=${open ? 'open' : 'closed'} saved=${lastWatch ? describe(lastWatch.command) : 'none'}`);
    log('  ' + diag());
    if (busy) return;

    if (mode() === 'restart') { restartIfStuck(mine, reason); return; }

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

/**
 * Restart mode, on return (only after a real blur/hide: a slow video start can look like a
 * suspended page).
 *  - Back from another app (the page was hidden or suspended): the TV leaves video playback
 *    blocked for the whole page. TV tests 2026-12-25: play(), stopVideo + loadVideoById, a new
 *    <video> element and closing/reopening the video all stay frozen; only a page reload helps.
 *    So reload at once and reopen the video at its second.
 *  - Back from the app list only (a blur): the video normally keeps playing. Check it is
 *    moving; if not, reload as well.
 */
function restartIfStuck(mine, reason) {
    if (!wentAwayFlag) return;
    const realSwitch = hiddenAway || reason !== 'focus';
    wentAwayFlag = false;
    hiddenAway = false;
    if (!playerOpen()) {
        // No video open now, but the TV's player is likely broken until a reload: check the
        // next video that opens (see checkAfterSwitch).
        if (realSwitch) { staleAfterSwitch = true; log(`back from another app (${reason}) with no video open`); }
        return;
    }
    // Reopen the video that is open now; the last one seen playing only if it is the same video
    // (a video opened just before the switch may not have played yet).
    const now = currentVideo();
    let command = lastWatch && lastWatch.command;
    if (now && (!command || command.watchEndpoint.videoId !== now.videoId)) {
        command = watchCommand(now.time, now.videoId);
        if (command && !(now.time >= 1)) delete command.watchEndpoint.startTimeSeconds;
    }
    if (!command) return;
    const video = document.querySelector('video');
    if (realSwitch && (!video || video.paused)) {
        reloadTo(command, `back from another app (${reason}), video frozen`);
        return;
    }
    busy = true;
    if (video && video.paused && Number(video.currentTime) > 0.05) {
        try { const p = video.play(); if (p && p.catch) p.catch(() => { }); } catch (e) { }
    }
    expectPlaying(realSwitch ? 0 : 1000, NaN,
        t => { log(`video moving at ${Math.floor(t)}s: nothing to do`); busy = false; },
        (v, t) => {
            if (mine !== epoch) { busy = false; return; }
            reloadTo(command, `stuck on return (t=${Number.isFinite(t) ? t.toFixed(1) : '-'})`);
        });
}

/**
 * After a return from another app with no video open, the first video opened freezes like one
 * left open (user report and TV log 2026-12-25). When one opens, reload the page into it.
 */
function checkAfterSwitch() {
    if (!staleAfterSwitch || busy || away || !playerOpen()) return;
    staleAfterSwitch = false;
    // The TV test log showed this video stuck at 0:00 as expected: reload into it straight away,
    // behind the cover, instead of waiting to see it freeze.
    const now = currentVideo();
    const command = now && watchCommand(now.time, now.videoId);
    if (!command) return;
    // It has not played yet: let YouTube choose where to start it (its saved progress).
    if (!(now.time >= 1)) delete command.watchEndpoint.startTimeSeconds;
    reloadTo(command, 'first video after the switch');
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
    // Tells the startup code (ui.js) not to reload the home page over the reopened video.
    window.__ttResumingVideo = true;
    const ready = () => window._yttv && Object.values(window._yttv)
        .some(v => v && v.instance && typeof v.instance.resolveCommand === 'function');
    const target = pending.command.watchEndpoint.startTimeSeconds;
    // YouTube may start from its own saved progress (TV test: 165 s instead of 208 s), so put
    // the video at the saved time as soon as it has loaded, before its first frame shows.
    const seekWhenLoaded = () => {
        if (!(target > 0)) return;
        const started = Date.now();
        const check = () => {
            const video = document.querySelector('video');
            if (!video || video.readyState < 1) {
                if (Date.now() - started < 15000) setTimeout(check, 100);
                return;
            }
            // Decide once, when the video's details have loaded: later the video has played on
            // and would look "far" from the saved time (TV test: it jumped back 5 s).
            if (Math.abs(Number(video.currentTime) - target) > 3) {
                log(`after reload: at ${Math.floor(Number(video.currentTime))}s, seeking to ${target}s`);
                try { video.currentTime = target; } catch (e) { }
            }
        };
        check();
    };
    // It was paused when the user left: pause it again once it starts, at the right spot.
    const pauseWhenPlaying = () => {
        if (!pending.paused) return;
        const started = Date.now();
        const check = () => {
            const video = document.querySelector('video');
            if (video && !video.paused && video.readyState >= 2) {
                log('after reload: pausing again (paused when left)');
                try { video.pause(); } catch (e) { }
                return;
            }
            if (Date.now() - started < 20000) setTimeout(check, 100);
        };
        check();
    };
    let tries = 0;
    const attempt = () => {
        if (ready()) {
            log('after reload: reopening ' + describe(pending.command));
            busy = true;
            try { resolveCommand(pending.command); } catch (e) { log('reopen failed: ' + e); }
            seekWhenLoaded();
            pauseWhenPlaying();
            setTimeout(() => {
                const video = document.querySelector('video');
                log(`after reload: video=${video ? 'yes' : 'no'} t=${video ? Number(video.currentTime).toFixed(1) : '-'} paused=${video ? video.paused : '-'}`);
                busy = false;
            }, 8000);
            return;
        }
        if (++tries < 300) setTimeout(attempt, 100);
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
    else { remember(); if (enabled() && mode() === 'restart') checkAfterSwitch(); }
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
