// Resume fix for Tizen 5 (2019) TVs.
//
// Leave TizenTube with a video open, open another app, come back: the page keeps
// working but the video stays frozen or black until TizenBrew is restarted
// (reisxd/TizenTube #65, #117). Backing out of the video before switching avoids it.
//
// So, when the page is hidden with a video open: remember the video and the second
// it was at, and leave the player (as backing out does). When the page is shown
// again: open the same video at that second, which builds a fresh player. If it
// still does not play within a few seconds, reload the page and open it there.
//
// Off by default: Settings -> Video player -> "Keep playing after switching apps".

import { configRead } from '../config.js';
import resolveCommand from '../resolveCommand.js';

const PENDING_KEY = 'tt-resume-fix-pending';
const STALL_MS = 6000;
const PENDING_MAX_AGE_MS = 10 * 60 * 1000;

let saved = null;        // { command, time } of the video open when the page was hidden
let checkTimer = null;

function log(...args) { console.info('[TizenTube resume]', ...args); }

function playerService() {
    if (!window._yttv) return null;
    const mappings = Object.values(window._yttv).find(a => a && a.mappings);
    return mappings ? mappings.get('PlayerService') : null;
}

function playerOpen() {
    const player = document.querySelector('ytlr-player');
    return !!(player && player.classList.contains('ytLrPlayerEnabled') && document.querySelector('video'));
}

/** The watch command for the open video, starting at `time` seconds. */
function currentWatchCommand(time) {
    const service = playerService();
    const config = service && service.loadedPlaybackConfig;
    if (!config || !config.watchEndpoint || !config.watchEndpoint.videoId) return null;
    const watchEndpoint = JSON.parse(JSON.stringify(config.watchEndpoint));
    watchEndpoint.startTimeSeconds = Math.max(0, Math.floor(time));
    return {
        clickTrackingParams: config.clickTrackingParams,
        commandMetadata: config.commandMetadata,
        watchEndpoint
    };
}

function open(command) {
    log('reopening', command.watchEndpoint.videoId, 'at', command.watchEndpoint.startTimeSeconds);
    resolveCommand(command);
}

/** Reload the page if the reopened video does not move within STALL_MS. */
function watchForStall(command) {
    clearTimeout(checkTimer);
    const startedAt = Date.now();
    let firstTime = null;
    const check = () => {
        if (document.hidden) return;
        const video = document.querySelector('video');
        const time = video ? Number(video.currentTime) : NaN;
        if (firstTime === null && Number.isFinite(time)) firstTime = time;
        if (video && !video.paused && Number.isFinite(time) && firstTime !== null && time > firstTime + 0.5) {
            log('playing again');
            return;
        }
        if (Date.now() - startedAt < STALL_MS) {
            checkTimer = setTimeout(check, 1000);
            return;
        }
        log('still stalled, reloading the page');
        try {
            window.localStorage[PENDING_KEY] = JSON.stringify({ command, at: Date.now() });
        } catch (e) { /* storage full or blocked: reload anyway */ }
        window.location.reload();
    };
    checkTimer = setTimeout(check, 1000);
}

function onVisibilityChange() {
    if (!configRead('enableResumeFix')) return;
    if (document.hidden) {
        clearTimeout(checkTimer);
        saved = null;
        if (!playerOpen()) return;
        const video = document.querySelector('video');
        const command = currentWatchCommand(video.currentTime);
        if (!command) return;
        saved = command;
        log('hidden with', command.watchEndpoint.videoId, 'open at', command.watchEndpoint.startTimeSeconds);
        // Leave the player now, like backing out before switching apps.
        try { resolveCommand({ signalAction: { signal: 'HISTORY_BACK' } }); } catch (e) { log('back failed', e); }
        return;
    }
    if (!saved) return;
    const command = saved;
    saved = null;
    // Give the page a moment to wake up before opening the player again.
    setTimeout(() => {
        if (document.hidden) { saved = command; return; }
        open(command);
        watchForStall(command);
    }, 500);
}

/** After a fallback reload: open the video that was playing, once YouTube is ready. */
function resumeAfterReload() {
    let pending;
    try {
        pending = JSON.parse(window.localStorage[PENDING_KEY] || 'null');
        delete window.localStorage[PENDING_KEY];
    } catch (e) { return; }
    if (!pending || !pending.command || Date.now() - pending.at > PENDING_MAX_AGE_MS) return;
    if (!configRead('enableResumeFix')) return;
    const ready = () => window._yttv && Object.values(window._yttv)
        .some(v => v && v.instance && typeof v.instance.resolveCommand === 'function');
    let tries = 0;
    const attempt = () => {
        if (ready()) { setTimeout(() => open(pending.command), 1500); return; }
        if (++tries < 60) setTimeout(attempt, 500);
    };
    attempt();
}

document.addEventListener('visibilitychange', onVisibilityChange);
resumeAfterReload();
