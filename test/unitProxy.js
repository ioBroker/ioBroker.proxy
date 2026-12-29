'use strict';

// Tests build/lib/proxy.js (run `npm run build` first)
const assert = require('node:assert');
const { createServer, get, request } = require('node:http');
const { mkdtempSync, writeFileSync, mkdirSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const ProxyExtension = require('../build/lib/proxy');
const { maskUrl } = require('../build/lib/utils');

/** The web adapter as far as the extension uses it */
function createFakeAdapter() {
    const intervals = new Set();
    return {
        intervals,
        log: {
            error: () => {},
            warn: () => {},
            info: () => {},
            debug: () => {},
        },
        setInterval: (cb, ms) => {
            const timer = setInterval(cb, ms);
            intervals.add(timer);
            return timer;
        },
        clearInterval: timer => {
            clearInterval(timer);
            intervals.delete(timer);
        },
    };
}

/**
 * Minimal express: `use(path, handler)` with prefix match and the response helpers used by the extension. Like the real
 * app it is the function that handles a request; `guard` stands for the authentication of web in front of the routes
 */
function createFakeApp() {
    const routes = [];
    const app = Object.assign((req, res) => app.handle(req, res), {
        guard: null,
        use: (path, handler) => routes.push({ path, handler }),
        handle: (req, res) => {
            res.status = code => {
                res.statusCode = code;
                return res;
            };
            res.set = (key, value) => {
                res.setHeader(key, value);
                return res;
            };
            res.contentType = type => res.set('Content-Type', type);
            res.send = body => {
                if (body === undefined || body === null) {
                    body = '';
                } else if (typeof body === 'object' && !Buffer.isBuffer(body)) {
                    body = JSON.stringify(body);
                }
                if (!res.getHeader('Content-Type')) {
                    res.setHeader('Content-Type', 'text/html; charset=utf-8');
                }
                res.end(body);
                return res;
            };
            if (app.guard && !app.guard(req)) {
                res.status(401).send('login first');
                return;
            }
            const route = routes.find(r => req.url.startsWith(r.path));
            if (!route) {
                res.status(404).send('no route');
                return;
            }
            const originalUrl = req.url;
            req.originalUrl = originalUrl;
            req.url = req.url.substring(route.path.length);
            if (!req.url.startsWith('/')) {
                req.url = `/${req.url}`;
            }
            route.handler(req, res, () => {
                req.url = originalUrl;
                res.status(404).send('next');
            });
        },
    });
    return app;
}

function listen(handler) {
    return new Promise(resolve => {
        const server = createServer(handler);
        server.listen(0, '127.0.0.1', () => resolve(server));
    });
}

function close(server) {
    return new Promise(resolve => server.close(() => resolve()));
}

/** Answers an upgrade and sends everything back with the name in front */
function acceptUpgrade(name, socket) {
    socket.on('error', () => {});
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
    socket.on('data', data => socket.write(`${name}:${data}`));
    socket.on('end', () => socket.end());
}

/**
 * Opens a web socket connection, sends "hi" and collects what comes back for a short time
 *
 * @param url URL of the web server
 * @param path path with query
 */
function upgrade(url, path) {
    return new Promise((resolve, reject) => {
        const req = request(url + path, { headers: { Connection: 'Upgrade', Upgrade: 'websocket' } });
        req.on('error', reject);
        req.on('response', res => {
            let body = '';
            res.on('data', data => (body += data)).on('end', () => resolve({ status: res.statusCode, body }));
        });
        req.on('upgrade', (res, socket, head) => {
            let body = head.toString();
            socket.on('error', () => {});
            socket.on('data', data => (body += data));
            socket.write('hi');
            setTimeout(() => {
                socket.destroy();
                resolve({ status: res.statusCode, body });
            }, 150);
        });
        req.end();
    });
}

function instance(native) {
    return { _id: 'system.adapter.proxy.0', common: {}, native };
}

describe('maskUrl', () => {
    it('should hide credentials and secret parameters', () => {
        assert.strictEqual(maskUrl('http://user:pass@cam/snap.jpg'), 'http://***@cam/snap.jpg');
        assert.strictEqual(maskUrl('/snap.cgi?user=admin&pwd=secret&x=1'), '/snap.cgi?user=***&pwd=***&x=1');
    });
});

describe('ProxyExtension', () => {
    let target;
    let targetUrl;
    let web;
    let webUrl;
    let adapter;
    let extension;
    let dir;
    const received = [];

    before(async () => {
        target = await listen((req, res) => {
            received.push({ url: req.url, method: req.method, headers: req.headers });
            if (req.url.startsWith('/missing')) {
                res.writeHead(404, { 'Content-Type': 'text/plain' });
                res.end('not here');
            } else if (req.url.startsWith('/no-sockets')) {
                res.writeHead(400, { 'Content-Type': 'text/plain', 'Content-Length': 10 });
                res.end('no sockets');
            } else if (req.url.startsWith('/redirect')) {
                res.writeHead(302, { Location: '/hello' });
                res.end();
            } else {
                res.writeHead(200, { 'Content-Type': 'text/plain', 'X-Test': 'yes' });
                res.end(`hello ${req.url}`);
            }
        });
        targetUrl = `http://127.0.0.1:${target.address().port}`;

        dir = mkdtempSync(join(tmpdir(), 'proxy-test-'));
        mkdirSync(join(dir, 'sub'));
        writeFileSync(join(dir, 'a.json'), '{"a":1}');
        writeFileSync(join(dir, 'sub', 'b.txt'), 'b');
    });

    after(async () => {
        await close(target);
        rmSync(dir, { recursive: true, force: true });
    });

    afterEach(async () => {
        extension?.destroy();
        assert.strictEqual(adapter.intervals.size, 0);
        if (web) {
            web.closeAllConnections();
            await close(web);
            web = null;
        }
        received.length = 0;
    });

    async function start(native) {
        adapter = createFakeAdapter();
        const app = createFakeApp();
        extension = new ProxyExtension(null, {}, adapter, instance(native), app);
        web = await listen((req, res) => app.handle(req, res));
        webUrl = `http://127.0.0.1:${web.address().port}`;
    }

    describe('files', () => {
        it('should deliver files with mime type and list directories', async () => {
            await start({ route: '', rules: [{ regex: 'dir/', url: `${dir}/` }] });

            let res = await fetch(`${webUrl}/proxy.0/dir/a.json?x=1#y`);
            assert.strictEqual(res.status, 200);
            assert.strictEqual(res.headers.get('content-type'), 'application/json');
            assert.strictEqual(await res.text(), '{"a":1}');

            res = await fetch(`${webUrl}/proxy.0/dir/`);
            assert.strictEqual(res.status, 200);
            const html = await res.text();
            assert.ok(html.includes('<a href="./a.json">a.json</a><br><a href="./sub">sub</a>'));

            // unknown extension
            writeFileSync(join(dir, 'c.unknownext'), 'c');
            res = await fetch(`${webUrl}/proxy.0/dir/c.unknownext`);
            assert.strictEqual(res.headers.get('content-type'), 'application/octet-stream');

            res = await fetch(`${webUrl}/proxy.0/dir/nothing.txt`);
            assert.strictEqual(res.status, 404);
        });

        it('should not deliver files outside of the configured directory', async () => {
            await start({ rules: [{ regex: 'dir/', url: `${join(dir, 'sub')}/` }] });
            // fetch() and URL strings would normalize "..", so send the path as is
            const status = await new Promise((resolve, reject) =>
                get({ host: '127.0.0.1', port: web.address().port, path: '/proxy.0/dir/../a.json' }, res => {
                    res.resume();
                    resolve(res.statusCode);
                }).on('error', reject),
            );
            assert.strictEqual(status, 403);
            const res = await fetch(`${webUrl}/proxy.0/dir/b.txt`);
            assert.strictEqual(await res.text(), 'b');
        });

        it('should install the rules directly below the root with route "/"', async () => {
            await start({ route: '/', rules: [{ regex: '.well-known/acme-challenge/', url: `${join(dir, 'sub')}/` }] });
            const res = await fetch(`${webUrl}/.well-known/acme-challenge/b.txt`);
            assert.strictEqual(res.status, 200);
            assert.strictEqual(await res.text(), 'b');
        });

        it('should deliver a single file and use the route without leading slash', async () => {
            await start({ route: '/files/', rules: [{ regex: 'b.txt', url: join(dir, 'sub', 'b.txt') }] });
            const res = await fetch(`${webUrl}/files/b.txt`);
            assert.strictEqual(res.status, 200);
            assert.strictEqual(res.headers.get('content-type'), 'text/plain');
            assert.strictEqual(await res.text(), 'b');
        });
    });

    describe('simple proxy', () => {
        it('should forward GET requests with headers and status', async () => {
            await start({ simpleProxy: 'true', errorTimeout: '1000', rules: [{ regex: 'cam/', url: targetUrl }] });
            // the simple proxy needs no interval
            assert.strictEqual(adapter.intervals.size, 0);

            const res = await fetch(`${webUrl}/proxy.0/cam/snap.jpg?a=1`);
            assert.strictEqual(res.status, 200);
            assert.strictEqual(res.headers.get('x-test'), 'yes');
            assert.strictEqual(await res.text(), 'hello /snap.jpg?a=1');
            assert.strictEqual(received[0].url, '/snap.jpg?a=1');
            // the headers of the client are forwarded
            assert.strictEqual(received[0].headers['accept-encoding'], 'gzip, deflate');
        });

        it('should not request compression, if the client did not ask for it', async () => {
            await start({ simpleProxy: true, rules: [{ regex: 'cam/', url: targetUrl }] });
            await new Promise((resolve, reject) =>
                get(`${webUrl}/proxy.0/cam/x`, res => res.resume().on('end', resolve)).on('error', reject),
            );
            assert.strictEqual(received[0].headers['accept-encoding'], undefined);
        });

        it('should send decoded credentials from the URL as basic auth', async () => {
            const url = targetUrl.replace('http://', 'http://us%40er:p%3Ass:w@');
            await start({ simpleProxy: true, rules: [{ regex: 'cam/', url }] });
            await fetch(`${webUrl}/proxy.0/cam/x`);
            assert.strictEqual(
                received[0].headers.authorization,
                `Basic ${Buffer.from('us@er:p:ss:w').toString('base64')}`,
            );
        });

        it('should follow redirects for GET', async () => {
            await start({ simpleProxy: true, rules: [{ regex: 'cam/', url: targetUrl }] });
            const res = await fetch(`${webUrl}/proxy.0/cam/redirect`);
            assert.strictEqual(res.status, 200);
            assert.strictEqual(await res.text(), 'hello /hello');
        });

        it('should not follow redirects for POST', async () => {
            await start({ simpleProxy: true, rules: [{ regex: 'cam/', url: targetUrl }] });
            const res = await fetch(`${webUrl}/proxy.0/cam/redirect`, { method: 'POST' });
            assert.strictEqual(res.status, 302);
        });

        it('should block the rule after an error for errorTimeout', async () => {
            await start({ simpleProxy: true, errorTimeout: 1000, rules: [{ regex: 'cam/', url: targetUrl }] });
            let res = await fetch(`${webUrl}/proxy.0/cam/missing`);
            assert.strictEqual(res.status, 404);
            assert.strictEqual(await res.text(), 'not here');

            res = await fetch(`${webUrl}/proxy.0/cam/ok`);
            assert.strictEqual(res.status, 404);
            assert.strictEqual(await res.text(), '[proxy] Cannot read file: not here');
            assert.strictEqual(received.length, 1);
        });

        it('should answer 500 if the target is not reachable', async () => {
            await start({ simpleProxy: true, rules: [{ regex: 'cam/', url: 'http://127.0.0.1:1' }] });
            const res = await fetch(`${webUrl}/proxy.0/cam/x`);
            assert.strictEqual(res.status, 500);
        });
    });

    describe('http-proxy-middleware', () => {
        it('should stop the interval, when web unloads the extension', async () => {
            await start({ rules: [{ regex: 'cam/', url: targetUrl }] });
            assert.strictEqual(adapter.intervals.size, 1);
            await extension.unload();
            assert.strictEqual(adapter.intervals.size, 0);
        });

        it('should forward requests and remove the route from the path', async () => {
            await start({ rules: [{ regex: 'cam/', url: targetUrl }] });
            assert.strictEqual(adapter.intervals.size, 1);

            const res = await fetch(`${webUrl}/proxy.0/cam/snap.jpg?a=1`);
            assert.strictEqual(res.status, 200);
            assert.strictEqual(await res.text(), 'hello /snap.jpg?a=1');
        });

        it('should send credentials from the URL as basic auth', async () => {
            const url = targetUrl.replace('http://', 'http://user:pa%40ss@');
            await start({ rules: [{ regex: 'cam/', url }] });
            await fetch(`${webUrl}/proxy.0/cam/x`);
            assert.strictEqual(
                received[0].headers.authorization,
                `Basic ${Buffer.from('user:pa@ss').toString('base64')}`,
            );
        });

        it('should answer 500 on errors and block the rule afterwards', async () => {
            await start({ rules: [{ regex: 'cam/', url: 'http://127.0.0.1:1' }] });
            let res = await fetch(`${webUrl}/proxy.0/cam/x`);
            assert.strictEqual(res.status, 500);
            res = await fetch(`${webUrl}/proxy.0/cam/x`);
            assert.strictEqual(res.status, 404);
            assert.ok((await res.text()).startsWith('[proxy] Cannot read file: Error: connect'));
        });
    });

    describe('web sockets', () => {
        let app;
        let upgrades;
        let device;
        let deviceUrl;

        beforeEach(async () => {
            upgrades = [];
            device = await listen((_req, res) => res.end('device'));
            device.on('upgrade', (req, socket) => {
                upgrades.push(req.url);
                acceptUpgrade('device', socket);
            });
            deviceUrl = `http://127.0.0.1:${device.address().port}`;
        });

        afterEach(async () => {
            device.closeAllConnections();
            await close(device);
        });

        /** Web with its own socket, which answers every upgrade whatever the path is, like that of web 10 */
        async function startWeb(native) {
            adapter = createFakeAdapter();
            app = createFakeApp();
            web = createServer((req, res) => app(req, res));
            extension = new ProxyExtension(web, {}, adapter, instance(native), app);
            web.on('upgrade', (_req, socket) => acceptUpgrade('web', socket));
            await new Promise(resolve => web.listen(0, '127.0.0.1', resolve));
            webUrl = `http://127.0.0.1:${web.address().port}`;
        }

        it('should leave the socket of web alone, also after a request to a rule (web#774)', async () => {
            await startWeb({
                rules: [
                    { regex: 'cam/', url: targetUrl },
                    { regex: 'dev', url: deviceUrl },
                ],
            });
            for (const path of ['/proxy.0/cam/snap.jpg', '/proxy.0/dev/x']) {
                assert.strictEqual((await fetch(webUrl + path)).status, 200);
            }
            for (const path of ['/?sid=1&name=vis-2', '/proxy.0/device', '/proxy.0', '/other?x=/proxy.0/dev/']) {
                assert.deepStrictEqual(await upgrade(webUrl, path), { status: 101, body: 'web:hi' }, path);
            }
            assert.deepStrictEqual(upgrades, []);
            assert.strictEqual(web.listenerCount('upgrade'), 1);
        });

        it('should forward the web sockets of a rule without the route, and only there', async () => {
            await startWeb({ rules: [{ regex: 'dev/', url: deviceUrl }] });
            assert.deepStrictEqual(await upgrade(webUrl, '/proxy.0/dev/live?a=1'), { status: 101, body: 'device:hi' });
            assert.strictEqual(upgrades.length, 1);
            assert.match(upgrades[0], /^\/+live\?a=1$/);
        });

        it('should not take the root from web', async () => {
            await startWeb({ route: '/', rules: [{ regex: '', url: deviceUrl }] });
            assert.deepStrictEqual(await upgrade(webUrl, '/?sid=1'), { status: 101, body: 'web:hi' });
            assert.deepStrictEqual(upgrades, []);
        });

        it('should respect the authentication of web', async () => {
            await startWeb({ rules: [{ regex: 'dev/', url: deviceUrl }] });
            app.guard = req => req.headers.cookie === 'ok';
            assert.deepStrictEqual(await upgrade(webUrl, '/proxy.0/dev/live'), { status: 401, body: 'login first' });
            assert.deepStrictEqual(upgrades, []);
        });

        it('should pass on the answer of a device without web sockets, and survive an unreachable one', async () => {
            await startWeb({
                rules: [
                    { regex: 'cam/', url: targetUrl },
                    { regex: 'off/', url: 'http://127.0.0.1:1' },
                ],
            });
            assert.deepStrictEqual(await upgrade(webUrl, '/proxy.0/cam/no-sockets'), {
                status: 400,
                body: 'no sockets',
            });
            await assert.rejects(upgrade(webUrl, '/proxy.0/off/live'));
            assert.deepStrictEqual(await upgrade(webUrl, '/?sid=1'), { status: 101, body: 'web:hi' });
        });

        it('should give everything back to web when it is unloaded, also with two instances', async () => {
            await startWeb({ rules: [{ regex: 'dev/', url: deviceUrl }] });
            const second = new ProxyExtension(
                web,
                {},
                adapter,
                { ...instance({ rules: [{ regex: 'dev/', url: deviceUrl }] }), _id: 'system.adapter.proxy.1' },
                app,
            );
            await extension.unload();
            assert.strictEqual((await upgrade(webUrl, '/proxy.0/dev/live')).body, 'web:hi');
            assert.strictEqual((await upgrade(webUrl, '/proxy.1/dev/live')).body, 'device:hi');
            await second.unload();
            assert.strictEqual((await upgrade(webUrl, '/proxy.1/dev/live')).body, 'web:hi');
            assert.strictEqual(web.listenerCount('upgrade'), 1);
        });
    });
});
