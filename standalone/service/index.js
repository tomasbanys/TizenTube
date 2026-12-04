"use strict";

// TizenTube Fix standalone service.
//
// Everything starts in onStart, as TizenBrew's service does. The upstream file did its work
// while the file was being loaded (tizen.systeminfo, app.listen, Cobalt setup, the DIAL server);
// on 2019 Tizen 5 TVs that ends in "Launch Service failed: Unknown error".
// Cobalt setup and the DIAL (cast) server are left out: this build has no Cobalt mode, and the
// DIAL port 8095 is the one the official TizenTube standalone already holds.

const PORT = 8102; // not 8100: the official TizenTube standalone may already hold it
let started = false;
let lastError = null;

function remember(where, e) {
    lastError = { where, message: String(e && e.message || e), stack: String(e && e.stack || '').slice(0, 2000), at: Date.now() };
    try { console.error('[TizenTubeFix] ' + where + ': ' + lastError.message); } catch (_) {}
}

// A bare server that only reports the error, used when the real one cannot start.
function startErrorServer() {
    try {
        require('http').createServer((req, res) => {
            res.setHeader('Access-Control-Allow-Origin', '*');
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ serviceError: lastError }));
        }).listen(PORT, '127.0.0.1');
    } catch (e) {
        remember('error server', e);
    }
}

function start() {
    const express = require('express');
    const app = express();
    const fetch = require('node-fetch');
    const URL = require('url');
    const path = require('path');
    const injector = require('./utils/injector.js');

    app.use((req, res, next) => {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS, PUT, PATCH, DELETE');
        res.setHeader('Access-Control-Allow-Headers', '*');
        if (req.method === 'OPTIONS') {
            return res.status(200).end();
        }
        next();
    });

    app.get('/tizentube/diag', (req, res) => {
        res.json({ started, lastError, node: process.version, uptime: Math.round(process.uptime()), steps: injector.steps });
    });

    app.get('/tizentube/getState', (req, res) => {
        injector.canConnectToDaemon().then(r => {
            res.json(r);
        });
    });

    app.get('/tizentube/debugger', (req, res) => {
        const args = req.originalUrl.split('?')[1] || '';
        const interval = setInterval(() => {
            tizen.application.getAppsContext((appsContext) => {
                const packageId = tizen.application.getAppInfo().packageId;
                const app = appsContext.find(app => app.appId === `${packageId}.TizenTubeStandalone`);
                if (!app) {
                    injector.startDebugger(args);
                    clearInterval(interval)
                }
            });
        }, 50);
    });

    app.all('*', (req, res) => {
        const isCorsBypass = req.path.indexOf('/cors-bypass/') === 0;

        let targetUrl;
        if (isCorsBypass) {
            const rawTarget = req.url.substring('/cors-bypass/'.length);
            targetUrl = rawTarget.indexOf('http') === 0 ? rawTarget : `https://${rawTarget}`;
        } else {
            targetUrl = `https://www.youtube.com${req.url}`;
        }

        const headers = {};
        for (const key in req.headers) {
            if (Object.prototype.hasOwnProperty.call(req.headers, key)) {
                if (key === 'cookie') {
                    headers[key] = req.headers[key]
                        .replace(/__LocalSecure-/g, '__Secure-')
                        .replace(/__LocalHost-/g, '__Host-');
                    continue;
                }
                headers[key] = req.headers[key]
            }
        }

        try {
            const parsedUrl = URL.parse(targetUrl);
            headers['host'] = parsedUrl.host;
        } catch (e) {
            headers['host'] = isCorsBypass ? 'www.youtube.com' : 'www.youtube.com';
        }

        headers['origin'] = 'https://www.youtube.com';
        if (headers['referer']) {
            headers['referer'] = 'https://www.youtube.com/tv';
        }

        headers['accept-encoding'] = 'gzip, deflate';

        const hasBody = ['POST', 'PUT', 'PATCH'].indexOf(req.method) !== -1;
        const fetchOptions = {
            method: req.method,
            headers: headers,
            body: hasBody ? req : undefined,
            redirect: 'manual'
        };

        fetch(targetUrl, fetchOptions)
            .then((response) => {
                if (req.method === 'OPTIONS') {
                    res.status(200);
                } else {
                    res.status(response.status);
                }

                const headerKeys = response.headers.raw();
                for (const key in headerKeys) {
                    if (Object.prototype.hasOwnProperty.call(headerKeys, key)) {
                        const lowerKey = key.toLowerCase();
                        const skipHeaders = ['content-encoding', 'content-length', 'transfer-encoding', 'content-security-policy', 'alt-svc'];
                        if (isCorsBypass) skipHeaders.push('access-control-allow-origin');

                        if (skipHeaders.indexOf(lowerKey) !== -1) continue;

                        const value = response.headers.get(key);
                        if (lowerKey === 'set-cookie') {
                            const rawCookies = headerKeys[key];
                            if (Array.isArray(rawCookies)) {
                                const modifiedCookies = rawCookies.map(cookieStr => {
                                    return cookieStr
                                        .replace(/^__Secure-/i, '__LocalSecure-')
                                        .replace(/^__Host-/i, '__LocalHost-')
                                        .replace(/Domain=[^;]+/i, 'Domain=localhost')
                                        .replace(/;\s*Secure/i, '')
                                        .replace(/;\s*SameSite=None/i, '')
                                        .replace(/;\s*;/g, ';')
                                        .replace(/;\s*$/, '');
                                });
                                res.setHeader('Set-Cookie', modifiedCookies);
                                continue;
                            }
                        }

                        res.setHeader(key, value);
                    }
                }

                res.setHeader('Access-Control-Allow-Origin', '*');

                const contentType = response.headers.get('content-type') || '';

                if (contentType.indexOf('text/html') !== -1 ||
                    contentType.indexOf('application/json') !== -1 ||
                    contentType.indexOf('javascript') !== -1 ||
                    contentType.indexOf('text/css') !== -1) {

                    return response.text().then((text) => {
                        if (req.url.indexOf('/tv') === 0 && req.url.indexOf('/tv_config') === -1) {
                            // Insert the userscript for TizenTube
                            text += `<script src="https://cdn.jsdelivr.net/gh/tomasbanys/TizenTube@module/dist/userScript.js?ver=${Date.now()}"></script>`;
                        }

                        const proxyPrefix = `http://localhost:${PORT}/cors-bypass/`;

                        // Rewrite rules for replacing URLs so CORS and presumably YT is happy.
                        text = text.replace(/https:\/\/([a-zA-Z0-9-.]+)\.googlevideo\.com/g, `${proxyPrefix}https://$1.googlevideo.com`);
                        text = text.replace(/https:\\\/\\\/([a-zA-Z0-9-.]+)\.googlevideo\.com/g, `http:\\\/\\\/localhost:${PORT}\\\/cors-bypass\\\/https:\\\/\\\/$1.googlevideo.com`);
                        text = text.replace(/"\/\/([a-zA-Z0-9-.]+)\.googlevideo\.com/g, `"${proxyPrefix}https://$1.googlevideo.com`);

                        text = text.replace(/https:\/\/www\.gstatic\.com/g, `${proxyPrefix}https://www.gstatic.com`);
                        text = text.replace(/http:\/\/www\.gstatic\.com/g, `${proxyPrefix}https://www.gstatic.com`);
                        text = text.replace(/"\/\/www\.gstatic\.com/g, `"${proxyPrefix}https://www.gstatic.com`);
                        text = text.replace(/\(\/\/www\.gstatic\.com/g, `(${proxyPrefix}https://www.gstatic.com`);

                        text = text.replace(/https:\/\/yt3\.ggpht\.com/g, `${proxyPrefix}https://yt3.ggpht.com`);

                        text = text.replace(/https:\/\/clients1\.google\.com/g, `${proxyPrefix}https://clients1.google.com`);
                        text = text.replace(/http:\/\/clients1\.google\.com/g, `${proxyPrefix}https://clients1.google.com`);
                        text = text.replace(/"\/\/clients1\.google\.com/g, `"${proxyPrefix}https://clients1.google.com`);

                        text = text.replace('Set(["www.youtube.com","accounts.google.com"]);', 'Set(["www.youtube.com", "accounts.google.com", "localhost"]);');
                        text = text.replace(/:document\.location\.toString\(\)/g, ':document.location.toString().replace("http://localhost:${PORT}", "https://www.youtube.com")');
                        text = text.replace(/euri:[^,]+,/g, 'euri:document.location.toString().replace("http://localhost:${PORT}", "https://www.youtube.com"),')
                        text = text.replace(/https:\/\/s\.youtube\.com/g, `${proxyPrefix}https://s.youtube.com`);
                        text = text.replace(/redirector.googlevideo.com/g, `${proxyPrefix}https://redirector.googlevideo.com`);
                        text = text.replace(/this.scheme="https"/, 'this.scheme="http"');
                        text = text.replace(/https\:\/\/jnn-pa.googleapis.com/g, `${proxyPrefix}https://jnn-pa.googleapis.com`);
                        text = text.replace(/https:\/\/yt3\.googleusercontent\.com/g, `${proxyPrefix}https://yt3.googleusercontent.com`);
                        text = text.replace(/"\/\/yt3\.googleusercontent\.com/g, `"${proxyPrefix}https://yt3.googleusercontent.com`);

                        // In order to fix history not working
                        text = text.replace(/=window\.location\.href;/, '=window.location.href.replace("http://localhost:${PORT}", "https://www.youtube.com");')
                        text = text.replace(/=document\.location\.href/, '=document.location.href.replace("http://localhost:${PORT}", "https://www.youtube.com")')

                        res.send(text);
                    });
                } else {
                    if (response.body) {
                        response.body.pipe(res);
                    } else {
                        res.end();
                    }
                }
            })
            .catch((error) => {
                console.error(`Proxy Error for [${targetUrl}]: ${error}`);
                console.error(error.stack)
                if (!res.headersSent) {
                    res.status(500).send('Proxy Connection Broken');
                }
            });
    });

    const server = app.listen(PORT, '127.0.0.1');
    server.on('error', e => remember('listen ' + PORT, e));
}

process.on('uncaughtException', e => remember('uncaught', e));

module.exports = {
    onStart: function () {
        if (started) return;
        started = true;
        try {
            start();
        } catch (e) {
            remember('start', e);
            startErrorServer();
        }
    },
    onRequest: function () {},
    onStop: function () {},
    onExit: function () {}
};
