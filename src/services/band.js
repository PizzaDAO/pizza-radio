// The house band set: queue order, a track sequence number, "play this next" and track durations.
// Pure and dependency-injected so it can be tested with node:test (see test/band.test.js).
//
// The set runs until `maxSongs` songs have played, or, with maxSongs null, until someone stops it.
// In the endless mode the queue is reshuffled whenever it runs out, and `playedIds` restarts with
// each pass through the folder, so it always means "songs already heard in this pass".

const path = require('path');
const { execFile } = require('child_process');
const fs = require('fs');

const AUDIO_EXTENSIONS = ['.mp3', '.wav', '.ogg', '.flac', '.aac', '.m4a', '.wma'];

function listAudioFiles(dir, fsImpl = fs) {
    return fsImpl.readdirSync(dir).filter((f) => AUDIO_EXTENSIONS.includes(path.extname(f).toLowerCase()));
}

function shuffleArray(array, random = Math.random) {
    for (let i = array.length - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1));
        [array[i], array[j]] = [array[j], array[i]];
    }
    return array;
}

// "01 - Cheesy_Riff.mp3" -> "Cheesy Riff"
function cleanTitle(file) {
    let t = String(file || '').replace(/\.[^./\\]+$/, '');
    t = t.replace(/_+/g, ' ');
    t = t.replace(/^\s*\d{1,3}\s*[-.)_:]*\s+/, '');
    return t.replace(/\s+/g, ' ').trim();
}

// Parse "Duration: 00:03:12.45, start: ..." from ffmpeg's stderr. Returns ms, or null.
function parseDurationMs(stderr) {
    const m = /Duration:\s*(\d+):(\d{2}):(\d{2})(?:\.(\d+))?/.exec(String(stderr || ''));
    if (!m) return null;
    const frac = m[4] ? Number(`0.${m[4]}`) : 0;
    const ms = Math.round(((Number(m[1]) * 60 + Number(m[2])) * 60 + Number(m[3]) + frac) * 1000);
    return ms > 0 ? ms : null;
}

// Duration cache keyed by file id, invalidated by mtime. All I/O is injected.
function createDurations({ dir, ffmpegPath, exec = execFile, statSync = fs.statSync, timeoutMs = 15000 }) {
    const cache = new Map(); // id -> { mtimeMs, durationMs } (durationMs null = probe failed, not retried until the file changes)
    const inflight = new Map();
    let warming = null;

    const mtimeOf = (id) => {
        try {
            return statSync(path.join(dir, id)).mtimeMs;
        } catch {
            return null;
        }
    };

    // Cached duration (sync), or null if unknown or the file changed since it was probed.
    function get(id) {
        const hit = cache.get(id);
        if (!hit) return null;
        return hit.mtimeMs === mtimeOf(id) ? hit.durationMs : null;
    }

    function isCached(id) {
        const hit = cache.get(id);
        return !!hit && hit.mtimeMs === mtimeOf(id);
    }

    // Probe with ffmpeg (async). Never throws; null on any failure.
    function probe(id) {
        if (isCached(id)) return Promise.resolve(get(id));
        if (inflight.has(id)) return inflight.get(id);
        const mtimeMs = mtimeOf(id);
        if (mtimeMs === null || !ffmpegPath) return Promise.resolve(null);
        const p = new Promise((resolve) => {
            try {
                // `ffmpeg -i file` prints the duration to stderr and exits 1 (no output file): that is expected.
                exec(ffmpegPath, ['-hide_banner', '-i', path.join(dir, id)], { timeout: timeoutMs }, (err, stdout, stderr) => {
                    const durationMs = parseDurationMs(stderr || (err && err.stderr));
                    cache.set(id, { mtimeMs, durationMs });
                    resolve(durationMs);
                });
            } catch {
                resolve(null);
            }
        }).finally(() => inflight.delete(id));
        inflight.set(id, p);
        return p;
    }

    // Probe several files, a few at a time.
    // One warm-up at a time: a second caller shares the one in flight.
    function warm(ids, concurrency = 3) {
        if (warming) return warming;
        const queue = [...ids];
        const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
            while (queue.length) await probe(queue.shift());
        });
        warming = Promise.all(workers).then(() => {}).finally(() => { warming = null; });
        return warming;
    }

    // Wait at most waitMs for the warm-up, then return whatever is cached: { id: durationMs|null }.
    async function getMany(ids, waitMs = 2000, concurrency = 3) {
        let timer;
        await Promise.race([
            warm(ids, concurrency).catch(() => {}),
            new Promise((r) => { timer = setTimeout(r, waitMs); }),
        ]);
        clearTimeout(timer);
        return Object.fromEntries(ids.map((id) => [id, get(id)]));
    }

    return { get, probe, warm, getMany };
}

function createBandSet({ files, shuffle = shuffleArray, maxSongs = null, now = Date.now, durationOf = () => null }) {
    const all = [...files];
    const max = Number.isInteger(maxSongs) && maxSongs > 0 ? maxSongs : null;
    let queue = shuffle([...all]);
    let trackSeq = 0;
    let trackId = null;
    let startedAt = null;
    let played = 0;
    let playedIds = [];
    let queuedNext = null;

    // Next song to play, or null when the set is over. Bumps trackSeq.
    function next() {
        if (max !== null && played >= max) return null;
        let id;
        if (queuedNext !== null && all.includes(queuedNext)) {
            id = queuedNext;
            const i = queue.indexOf(id);
            if (i !== -1) queue.splice(i, 1);
        } else {
            if (queue.length === 0) {
                // A new pass through the folder (this is what lets an endless set keep going).
                queue = shuffle([...all]);
                // Don't repeat the song that just played, when there is a choice.
                if (queue.length > 1 && queue[0] === trackId) queue.push(queue.shift());
                playedIds = [];
            }
            id = queue.shift();
        }
        queuedNext = null;
        trackSeq += 1;
        trackId = id;
        startedAt = now();
        played += 1;
        if (!playedIds.includes(id)) playedIds.push(id);
        // Whichever branch picked it: once every song has been heard, start a new pass. Votes splice songs out
        // of the queue, so the queue alone may never run empty.
        if (playedIds.length >= all.length) {
            playedIds = [id];
            queue = shuffle(all.filter((f) => f !== id));
        }
        return id;
    }

    // Queue `id` to play right after the current track. Last call wins. Honored once.
    function setNext(id, seq) {
        if (trackSeq === 0 || seq !== trackSeq) return { ok: false, reason: 'stale' };
        if (typeof id !== 'string' || !all.includes(id)) return { ok: false, reason: 'unknown-song' };
        queuedNext = id;
        return { ok: true, queuedNext };
    }

    function snapshot() {
        const durationMs = trackId ? durationOf(trackId) : null;
        const elapsedMs = startedAt === null ? 0 : Math.max(0, now() - startedAt);
        return {
            trackSeq,
            trackId,
            title: trackId ? cleanTitle(trackId) : null,
            elapsedMs,
            durationMs: durationMs || null,
            endsInMs: durationMs ? Math.max(0, durationMs - elapsedMs) : null,
            played,
            maxSongs: max, // null = plays until stopped
            playedIds: [...playedIds],
            queuedNext,
        };
    }

    return { next, setNext, snapshot, files: all };
}

module.exports = {
    createBandSet,
    createDurations,
    cleanTitle,
    parseDurationMs,
    listAudioFiles,
    shuffleArray,
    AUDIO_EXTENSIONS,
};
