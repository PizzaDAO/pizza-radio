// HTTP-level checks for /status (band), /songs and /band-next, with a fake Discord client.
const test = require('node:test');
const assert = require('node:assert');

process.env.PIZZA_RADIO_API_KEY = 'k';
process.env.PORT = '0';
process.env.DISCORD_GUILD_ID = 'g';

const state = require('../src/state');
const { createApiServer } = require('../src/api');
const { createBandSet } = require('../src/services/band');

const app = createApiServer({ guilds: { cache: new Map() } });
let base;
test.before(async () => {
    if (!app.server.listening) await new Promise((r) => app.server.once('listening', r));
    base = `http://127.0.0.1:${app.server.address().port}`;
});
test.after(() => app.server.close());

const call = async (method, path, body, key = 'k') => {
    const res = await fetch(base + path, {
        method,
        headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
        body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
};

function startBand(channelId = '111111') {
    const band = createBandSet({ files: ['a.mp3', 'b.mp3', 'c.mp3'], shuffle: (a) => a });
    band.channelId = channelId;
    band.next();
    Object.assign(state, { player: {}, kind: 'band', channelId, band });
    return band;
}
const clear = () => Object.assign(state, { player: null, connection: null, kind: null, channelId: null, band: null });

test('endpoints require the bearer token', async () => {
    assert.strictEqual((await call('GET', '/status', null, null)).status, 401);
    assert.strictEqual((await call('GET', '/songs', null, 'bad')).status, 401);
    assert.strictEqual((await call('POST', '/band-next', {}, null)).status, 401);
});

test('/status: band is null when nothing plays, filled while the band plays', async () => {
    clear();
    assert.strictEqual((await call('GET', '/status')).body.band, null);
    startBand();
    const s = (await call('GET', '/status')).body;
    assert.strictEqual(s.kind, 'band');
    assert.strictEqual(s.band.trackSeq, 1);
    assert.strictEqual(s.band.trackId, 'a.mp3');
    assert.strictEqual(s.band.maxSongs, null);
    clear();
});

test('/band-next validations', async () => {
    clear();
    assert.strictEqual((await call('POST', '/band-next', { channelId: '111111', id: 'b.mp3', trackSeq: 1 })).body.error, 'not-playing');
    const band = startBand();
    assert.strictEqual((await call('POST', '/band-next', { channelId: '222222', id: 'b.mp3', trackSeq: 1 })).status, 409);
    const stale = await call('POST', '/band-next', { channelId: '111111', id: 'b.mp3', trackSeq: 7 });
    assert.deepStrictEqual([stale.status, stale.body.error], [409, 'stale']);
    for (const id of ['../band/b.mp3', 'zzz.mp3', '/etc/passwd']) {
        assert.strictEqual((await call('POST', '/band-next', { channelId: '111111', id, trackSeq: 1 })).status, 400, id);
    }
    assert.strictEqual((await call('POST', '/band-next', { channelId: '111111', id: 'b.mp3', trackSeq: '1' })).status, 400);
    assert.strictEqual(band.snapshot().queuedNext, null);
    const ok = await call('POST', '/band-next', { channelId: '111111', id: 'c.mp3', trackSeq: 1 });
    assert.deepStrictEqual([ok.status, ok.body], [200, { ok: true, queuedNext: 'c.mp3' }]);
    assert.strictEqual(band.next(), 'c.mp3');
    clear();
});

test('/songs rejects an unknown set', async () => {
    assert.strictEqual((await call('GET', '/songs?set=crew')).status, 400);
});
