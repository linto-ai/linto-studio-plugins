const assert = require('assert');
const { setupMocks, fromTranscriber } = require('./helpers/asr_mocks');

// Caption timeline of the openai_streaming provider: start/end are positions
// in the audio received since start(), silences included. An internal
// re-session (VAD watchdog, server-side end, socket error) keeps the timeline
// and astart; only start() (init, resume) opens a new flow at 0.

const BYTES_PER_MS = 32; // PCM 16 kHz mono 16-bit

describe('OpenAIStreamingTranscriber caption timeline', function () {
    let OpenAIStreamingTranscriber;
    let teardown;

    before(function () {
        teardown = setupMocks({ invalidate: [fromTranscriber('ASR/openai_streaming/index.js')] });
        OpenAIStreamingTranscriber = require('../ASR/openai_streaming/index');
    });

    after(function () {
        if (teardown) teardown();
    });

    function createTranscriber() {
        const channel = {
            id: 'chan-1',
            transcriberProfile: {
                config: {
                    type: 'openai_streaming',
                    endpoint: 'ws://localhost:8000',
                    model: 'test-model',
                    protocol: 'vllm',
                    languages: [{ candidate: 'fr-FR' }]
                }
            }
        };
        const t = new OpenAIStreamingTranscriber({ id: 'sess-1' }, channel);
        t.start();
        t._vadWatchdog.ingest = () => {};
        t._vadWatchdog.speechOnset = () => false;
        return t;
    }

    function arm(t) {
        t.ws.emit('message', JSON.stringify({ type: 'session.created', id: 'srv' }));
    }

    function feed(t, ms) {
        t.transcribe(Buffer.alloc(ms * BYTES_PER_MS));
    }

    function delta(t, text) {
        t.ws.emit('message', JSON.stringify({ type: 'transcription.delta', delta: text }));
    }

    function finals(t) {
        const out = [];
        t.on('transcribed', p => out.push(p));
        return out;
    }

    // Run the reconnect delay at once.
    function withImmediateTimers(fn) {
        const realSetTimeout = global.setTimeout;
        global.setTimeout = (cb) => { cb(); return null; };
        try { fn(); } finally { global.setTimeout = realSetTimeout; }
    }

    it('places segments on the received audio, silences included', function () {
        const t = createTranscriber();
        arm(t);
        const out = finals(t);

        feed(t, 3000);
        delta(t, ' Bonjour à tous');
        feed(t, 1500);
        delta(t, ' les amis');
        feed(t, 3000); // silence before the segment is cut
        t._emitSegment('test');

        feed(t, 10000);
        delta(t, ' Deuxième phrase ici');
        t._emitSegment('test');

        assert.strictEqual(out.length, 2);
        assert.strictEqual(out[0].start, 3);
        assert.strictEqual(out[0].end, 4.5, 'end is the last delta, not the cut');
        assert.strictEqual(out[1].start, 17.5, 'the 13 s of silence are kept');
        t.stop();
    });

    it('keeps the timeline and astart across a VAD watchdog re-session', function () {
        const t = createTranscriber();
        arm(t);
        const out = finals(t);
        const astart = t.startedAt;

        feed(t, 5000);
        delta(t, ' Avant la relance');
        const oldWs = t.ws;
        withImmediateTimers(() => t._onVadWatchdog({
            mode: 'enforce', speechMs: 8000, windowMs: 8000,
            chars: 0, cps: 0, fireStreak: 1, cooldownMs: 10000,
        }));
        assert.ok(t.ws && t.ws !== oldWs, 'expected a fresh connection');

        arm(t);
        feed(t, 2000);
        delta(t, ' Après la relance');
        t._emitSegment('test');

        assert.deepStrictEqual(out.map(p => p.start), [5, 7]);
        assert.ok(out.every(p => p.astart === astart));
        t.stop();
    });

    it('keeps them across a deferred re-session after a server-side end', function () {
        const t = createTranscriber();
        arm(t);
        const out = finals(t);
        const astart = t.startedAt;

        feed(t, 4000);
        t.ws.emit('message', JSON.stringify({ type: 'transcription.done', text: 'X', usage: null }));
        assert.strictEqual(t._resessionDeferred, true);

        feed(t, 3000); // no speech: still deferred, the clock runs
        t._vadWatchdog.speechOnset = () => true;
        feed(t, 1000);
        assert.strictEqual(t._resessionDeferred, false);

        arm(t);
        delta(t, ' Reprise de la parole');
        t._emitSegment('test');

        assert.strictEqual(out.length, 1);
        assert.strictEqual(out[0].start, 8);
        assert.strictEqual(out[0].astart, astart);
        t.stop();
    });

    it('keeps them across a reconnect after a socket error', function () {
        const t = createTranscriber();
        t.on('error', () => {});
        arm(t);
        const out = finals(t);
        const astart = t.startedAt;

        feed(t, 6000);
        const oldWs = t.ws;
        withImmediateTimers(() => oldWs.emit('error', new Error('boom')));
        assert.ok(t.ws && t.ws !== oldWs, 'expected a fresh connection');

        arm(t);
        feed(t, 500);
        delta(t, ' Toujours là');
        t._emitSegment('test');

        assert.strictEqual(out[0].start, 6.5);
        assert.strictEqual(out[0].astart, astart);
        t.stop();
    });

    it('start() opens a new flow: timeline back to 0, new astart', function () {
        const t = createTranscriber();
        arm(t);
        const out = finals(t);

        feed(t, 5000);
        delta(t, ' Avant la pause');
        t.stop();

        t.startedAt = '2000-01-01T00:00:00.000Z';
        t.start();
        t._vadWatchdog.ingest = () => {};
        arm(t);
        feed(t, 1000);
        delta(t, ' Après la reprise');
        t._emitSegment('test');

        assert.deepStrictEqual(out.map(p => p.start), [5, 1]);
        assert.notStrictEqual(out[1].astart, '2000-01-01T00:00:00.000Z');
        t.stop();
    });
});
