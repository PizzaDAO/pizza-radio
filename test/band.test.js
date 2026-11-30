const test = require('node:test');
const assert = require('node:assert');
const { createBandSet, createDurations, cleanTitle, parseDurationMs } = require('../src/services/band');

const FILES = ['a.mp3', 'b.mp3', 'c.mp3', 'd.mp3'];
const noShuffle = (a) => a;
const clock = (t = 1000) => {
    const c = { t, now: () => c.t };
    return c;
};

test('plays the queue in order and stops after maxSongs', () => {
    const band = createBandSet({ files: FILES, shuffle: noShuffle, maxSongs: 3 });
    assert.deepStrictEqual([band.next(), band.next(), band.next()], ['a.mp3', 'b.mp3', 'c.mp3']);
    assert.strictEqual(band.next(), null);
    assert.strictEqual(band.snapshot().played, 3);
    assert.strictEqual(band.snapshot().trackSeq, 3);
});

test('without maxSongs the set keeps playing indefinitely, reshuffling each pass', () => {
    const band = createBandSet({ files: FILES, shuffle: noShuffle });
    const seen = [];
    for (let i = 0; i < 50; i++) {
        const id = band.next();
        assert.ok(id, `song ${i} should exist`);
        seen.push(id);
    }
    assert.strictEqual(band.snapshot().trackSeq, 50);
    assert.strictEqual(band.snapshot().maxSongs, null);
    assert.ok(seen.every((id) => FILES.includes(id)));
    // never the same song twice in a row across a reshuffle
    for (let i = 1; i < seen.length; i++) assert.notStrictEqual(seen[i], seen[i - 1]);
});

test('playedIds covers the current pass through the folder only', () => {
    const band = createBandSet({ files: FILES, shuffle: noShuffle });
    for (let i = 0; i < 3; i++) band.next();
    assert.strictEqual(band.snapshot().playedIds.length, 3);
    band.next(); // the pass is complete: a new one starts with this song
    assert.deepStrictEqual(band.snapshot().playedIds, ['d.mp3']);
    band.next();
    assert.strictEqual(band.snapshot().playedIds.length, 2);
});

test('passes keep resetting when setNext picks every song (queue may never run empty)', () => {
    const band = createBandSet({ files: FILES, shuffle: noShuffle });
    band.next();
    let resets = 0;
    for (let i = 0; i < 40; i++) {
        const s = band.snapshot();
        // the vote always picks an unheard song (the last one), so the shuffle queue is never what plays
        const pick = [...FILES].reverse().find((f) => !s.playedIds.includes(f)) || FILES.find((f) => f !== s.trackId);
        assert.strictEqual(band.setNext(pick, s.trackSeq).ok, true);
        assert.strictEqual(band.next(), pick);
        const after = band.snapshot();
        assert.ok(after.playedIds.length <= FILES.length);
        if (after.playedIds.length === 1) resets++;
    }
    assert.ok(resets >= 5, `expected several new passes, got ${resets}`);
});

test('failed probes are cached by mtime and not re-spawned', async () => {
    let calls = 0;
    const exec = (b, a, o, cb) => { calls++; cb(new Error('x'), '', 'garbage'); };
    let mtime = 1;
    const d = createDurations({ dir: '/x', ffmpegPath: '/f', exec, statSync: () => ({ mtimeMs: mtime }) });
    assert.strictEqual(await d.probe('a.mp3'), null);
    assert.strictEqual(await d.probe('a.mp3'), null);
    assert.strictEqual(calls, 1);
    mtime = 2;
    await d.probe('a.mp3');
    assert.strictEqual(calls, 2);
});

test('getMany returns cached values after the wait, null for the rest, and shares one warm-up', async () => {
    const pending = [];
    let calls = 0;
    const exec = (b, a, o, cb) => { calls++; pending.push(() => cb(null, '', SAMPLE)); };
    const d = createDurations({ dir: '/x', ffmpegPath: '/f', exec, statSync: () => ({ mtimeMs: 1 }) });
    const w1 = d.warm(['a.mp3', 'b.mp3']);
    const w2 = d.warm(['a.mp3', 'b.mp3']);
    assert.strictEqual(w1, w2);
    const many = await d.getMany(['a.mp3', 'b.mp3'], 20); // cold cache: does not block past the wait
    assert.deepStrictEqual(many, { 'a.mp3': null, 'b.mp3': null });
    assert.strictEqual(calls, 2);
    pending.splice(0).forEach((f) => f());
    await w1;
    assert.deepStrictEqual(await d.getMany(['a.mp3', 'b.mp3'], 20), { 'a.mp3': 192450, 'b.mp3': 192450 });
    assert.strictEqual(calls, 2);
});

test('a single-file folder repeats that file forever', () => {
    const band = createBandSet({ files: ['only.mp3'], shuffle: noShuffle });
    for (let i = 0; i < 5; i++) assert.strictEqual(band.next(), 'only.mp3');
});

test('setNext is honored once, then the shuffle order resumes without repeating it', () => {
    const band = createBandSet({ files: FILES, shuffle: noShuffle });
    band.next(); // a
    assert.deepStrictEqual(band.setNext('d.mp3', 1), { ok: true, queuedNext: 'd.mp3' });
    assert.strictEqual(band.snapshot().queuedNext, 'd.mp3');
    assert.strictEqual(band.next(), 'd.mp3');
    assert.strictEqual(band.snapshot().queuedNext, null);
    assert.strictEqual(band.next(), 'b.mp3');
    assert.strictEqual(band.next(), 'c.mp3');
    assert.strictEqual(band.next(), 'a.mp3'); // new pass; d was removed from the old queue
});

test('setNext: the last call wins', () => {
    const band = createBandSet({ files: FILES, shuffle: noShuffle });
    band.next();
    band.setNext('c.mp3', 1);
    band.setNext('b.mp3', 1);
    assert.strictEqual(band.next(), 'b.mp3');
});

test('setNext rejects a stale trackSeq, unknown files and path traversal', () => {
    const band = createBandSet({ files: FILES, shuffle: noShuffle });
    assert.strictEqual(band.setNext('a.mp3', 0).reason, 'stale'); // nothing playing yet
    band.next();
    band.next();
    assert.strictEqual(band.setNext('c.mp3', 1).reason, 'stale');
    assert.strictEqual(band.setNext('c.mp3', 3).reason, 'stale');
    for (const bad of ['nope.mp3', '../band/a.mp3', '../../etc/passwd', '/etc/passwd', 'a.mp3/', 'A.MP3', '', 'a.mp3\0', null, 5, undefined]) {
        assert.deepStrictEqual(band.setNext(bad, 2), { ok: false, reason: 'unknown-song' }, String(bad));
    }
    assert.strictEqual(band.snapshot().queuedNext, null);
    assert.strictEqual(band.setNext('c.mp3', 2).ok, true);
});

test('a queued song is dropped when the track changes before it is used (new seq invalidates old pushes)', () => {
    const band = createBandSet({ files: FILES, shuffle: noShuffle });
    band.next();
    band.next();
    assert.strictEqual(band.setNext('d.mp3', 1).ok, false);
});

test('snapshot: elapsed and endsInMs', () => {
    const c = clock(1000);
    const band = createBandSet({ files: FILES, shuffle: noShuffle, now: c.now, durationOf: () => 180000 });
    band.next();
    c.t = 1000 + 60000;
    const s = band.snapshot();
    assert.strictEqual(s.elapsedMs, 60000);
    assert.strictEqual(s.durationMs, 180000);
    assert.strictEqual(s.endsInMs, 120000);
    c.t = 1000 + 999999;
    assert.strictEqual(band.snapshot().endsInMs, 0);
});

test('snapshot with an unknown duration reports nulls', () => {
    const band = createBandSet({ files: FILES, shuffle: noShuffle, durationOf: () => null });
    band.next();
    const s = band.snapshot();
    assert.strictEqual(s.durationMs, null);
    assert.strictEqual(s.endsInMs, null);
    assert.strictEqual(s.trackId, 'a.mp3');
    assert.strictEqual(s.title, 'a');
});

test('cleanTitle', () => {
    assert.strictEqual(cleanTitle('Cheesy_Riff.mp3'), 'Cheesy Riff');
    assert.strictEqual(cleanTitle('01 - Cheesy_Riff.mp3'), 'Cheesy Riff');
    assert.strictEqual(cleanTitle('07. Slice Slice Baby.wav'), 'Slice Slice Baby');
    assert.strictEqual(cleanTitle('3 Pizzas.mp3'), 'Pizzas');
    assert.strictEqual(cleanTitle('No_Extension'), 'No Extension');
});

const SAMPLE = `Input #0, mp3, from 'songs/band/a.mp3':
  Metadata:
    title           : Cheesy
  Duration: 00:03:12.45, start: 0.025057, bitrate: 192 kb/s
  Stream #0:0: Audio: mp3, 44100 Hz, stereo, fltp, 192 kb/s
At least one output file must be specified`;

test('parseDurationMs parses ffmpeg stderr', () => {
    assert.strictEqual(parseDurationMs(SAMPLE), 192450);
    assert.strictEqual(parseDurationMs('  Duration: 01:00:00.00, start'), 3600000);
    assert.strictEqual(parseDurationMs('  Duration: N/A, bitrate: N/A'), null);
    assert.strictEqual(parseDurationMs(''), null);
    assert.strictEqual(parseDurationMs(undefined), null);
});

test('createDurations probes via the injected ffmpeg, caches by mtime, and returns null on failure', async () => {
    let mtime = 1;
    let calls = 0;
    const exec = (bin, args, opts, cb) => {
        calls++;
        assert.strictEqual(bin, '/bin/ffmpeg');
        assert.deepStrictEqual(args.slice(0, 2), ['-hide_banner', '-i']);
        cb(Object.assign(new Error('exit 1'), { code: 1 }), '', SAMPLE);
    };
    const d = createDurations({ dir: '/songs/band', ffmpegPath: '/bin/ffmpeg', exec, statSync: () => ({ mtimeMs: mtime }) });
    assert.strictEqual(d.get('a.mp3'), null);
    assert.strictEqual(await d.probe('a.mp3'), 192450);
    assert.strictEqual(d.get('a.mp3'), 192450);
    assert.strictEqual(await d.probe('a.mp3'), 192450);
    assert.strictEqual(calls, 1);
    mtime = 2; // file replaced
    assert.strictEqual(d.get('a.mp3'), null);
    assert.strictEqual(await d.probe('a.mp3'), 192450);
    assert.strictEqual(calls, 2);

    const bad = createDurations({ dir: '/x', ffmpegPath: '/bin/ffmpeg', exec: (b, a, o, cb) => cb(new Error('boom'), '', 'garbage'), statSync: () => ({ mtimeMs: 1 }) });
    assert.strictEqual(await bad.probe('a.mp3'), null);
    const missing = createDurations({ dir: '/x', ffmpegPath: '/bin/ffmpeg', exec, statSync: () => { throw new Error('ENOENT'); } });
    assert.strictEqual(await missing.probe('a.mp3'), null);
    const noBin = createDurations({ dir: '/x', ffmpegPath: null, exec, statSync: () => ({ mtimeMs: 1 }) });
    assert.strictEqual(await noBin.probe('a.mp3'), null);
});
