// The TizenBrew-way of TizenTube. Uses CDP and SDB to inject the userscript.

const adbhost = require('adbhost');
const CDP = require('chrome-remote-interface');
const fetch = require('node-fetch');


var isConnecting = false;

// What the debug launch did, newest last; shown on the loading screen through /tizentube/diag.
const steps = [];
function step(text) {
    const t = new Date();
    steps.push(('0' + t.getHours()).slice(-2) + ':' + ('0' + t.getMinutes()).slice(-2) + ':' + ('0' + t.getSeconds()).slice(-2) + ' ' + text);
    if (steps.length > 40) steps.shift();
}
let debuggerTries = 0;
// Read the platform version only when it is needed: on Tizen 5 (2019) the tizen object
// may not exist yet while the service file is being loaded.
function isTizen3() {
    return tizen.systeminfo.getCapability('http://tizen.org/feature/platform.version').startsWith('3.0');
}

function connectToDebugger(host, port, args) {
    debuggerTries++;
    fetch(`http://${host}:${port}`).then(_ => {
        step('debugger answers on ' + host + ':' + port + ' after ' + debuggerTries + ' tries');
        CDP({ host, port, local: true }, client => {
            step('CDP connected; opening youtube.com/tv');
            // Stay "connecting" while this debug session lives: the debug-launched copy of the app asks
            // /getState too, and must not start a second debug launch (which exits the app) meanwhile.
            client.on('disconnect', () => { isConnecting = false; step('CDP disconnected'); });
            client.Runtime.enable();
            client.Page.enable();

            client.on('Runtime.executionContextCreated', m => {
                step('page context ' + m.context.id + ' ' + String(m.context.origin || '').slice(0, 40));
                fetch('https://cdn.jsdelivr.net/gh/tomasbanys/TizenTube@module/dist/userScript.js').then(res => res.text()).then(modFile => {
                    step('userscript loaded (' + modFile.length + ' bytes)');
                    client.Runtime.evaluate({ expression: modFile, contextId: m.context.id });
                }).catch(e => {
                    step('userscript fetch failed: ' + e.message);
                    client.Runtime.evaluate({ expression: 'alert("Failed to request to JSDelivr CDN.")', contextId: m.context.id });
                });
            });

            client.Page.navigate({ url: `https://youtube.com/tv?additionalDataUrl=http%3A%2F%2Flocalhost%3A8085%2Fdial%2Fapps%2FYouTube${args ? `&${args}` : ''}` });

            client.Page.setBypassCSP({ enabled: true });
        }).on('error', e => step('CDP error: ' + e.message));
    }).catch(e => {
        if (debuggerTries === 1 || debuggerTries % 50 === 0) step('debugger not answering on ' + host + ':' + port + ' (try ' + debuggerTries + '): ' + e.message);
        return setTimeout(() => connectToDebugger(host, port, args), 100);
    })
}

function canConnectToDaemon() {
    return fetch('http://127.0.0.1:8001/api/v2/').then(res => res.json())
        .then(json => {
            step('TV says developer IP ' + json.device.developerIP + ', developer mode ' + json.device.developerMode);
            return { canConnectToDaemon: (json.device.developerIP === '127.0.0.1' || json.device.developerIP === '1.0.0.127') && json.device.developerMode === '1', ip: json.device.ip, isConnecting }
        }).catch(e => {
            return canConnectToDaemon();
        });
}

function startDebugger(args) {
    return canConnectToDaemon().then(res => {
        if (!res.canConnectToDaemon) return false;
        step('connecting to sdbd 127.0.0.1:26101');
        const client = adbhost.createConnection({ host: '127.0.0.1', port: 26101 });
        client._stream.on('error', e => { isConnecting = false; step('sdbd error: ' + e.message); });
        client._stream.on('close', () => step('sdbd connection closed'));

        client._stream.on('connect', () => {
            const packageId = tizen.application.getAppInfo().packageId;
            isConnecting = true;
            step('sdbd connected; debug-launching ' + packageId + '.TizenTubeStandalone');
            const shellCmd = client.createStream(`shell:0 debug ${packageId}.TizenTubeStandalone${isTizen3() ? ' 0' : ''}`);
            shellCmd.on('data', (data) => {
                const dataString = data.toString();
                step('sdbd says: ' + dataString.replace(/\s+/g, ' ').trim().slice(0, 80));
                if (dataString.includes('debug')) {
                    const port = Number(dataString.substr(dataString.indexOf(':') + 1, 6).replace(' ', ''));
                    connectToDebugger(res.ip, port, args);
                    setTimeout(() => client._stream.end(), 1000);
                }
            });
        });

        return true;
    });
}

module.exports = {
    steps,
    startDebugger,
    canConnectToDaemon
};