const test = require('node:test');
const assert = require('node:assert');
const state = require('../src/state');
const skip = require('../src/commands/skip');

const run = async () => {
    const replies = [];
    await skip.execute({ reply: async (m) => replies.push(m) });
    return replies[0];
};

test('/skip works during an API-started band (empty state.queue)', async () => {
    let stopped = 0;
    Object.assign(state, { player: { stop: () => stopped++ }, queue: [], kind: 'band', band: {} });
    assert.match(await run(), /Skipped/);
    assert.strictEqual(stopped, 1);
});

test('/skip still refuses with nothing to skip', async () => {
    Object.assign(state, { player: { stop() { throw new Error('no'); } }, queue: [], kind: null, band: null });
    assert.match(await run(), /no songs/);
    Object.assign(state, { player: null });
    assert.match(await run(), /no songs/);
});

test('/skip still works for slash-command queues', async () => {
    let stopped = 0;
    Object.assign(state, { player: { stop: () => stopped++ }, queue: ['x'], kind: null, band: null });
    assert.match(await run(), /Skipped/);
    assert.strictEqual(stopped, 1);
});
