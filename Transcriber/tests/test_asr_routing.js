const assert = require('assert');
const { describe, it, before, after, beforeEach, afterEach } = require('mocha');
const { setupMocks, fromTranscriber, mockLogger } = require('./helpers/asr_mocks');

const STREAMING_SERVER = fromTranscriber('components/StreamingServer/index.js');

const BACKENDS = [{ name: 'b1', endpoint: 'fake://b1', capacity: 1 }];

function routedChannel(overrides = {}) {
    return {
        id: 3,
        enableLiveTranscripts: true,
        keepAudio: false,
        translations: [],
        transcriberProfile: { config: { type: 'fake', endpoint: 'fake://root', languages: [], backends: BACKENDS } },
        ...overrides,
    };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

describe('ASR routed to a backend of its profile', () => {
    let ASR, teardown, timers, realSetTimeout, started;
    const ORIG_MIN = process.env.MIN_AUDIO_BUFFER;

    before(() => {
        process.env.MIN_AUDIO_BUFFER = '1';
        teardown = setupMocks({
            invalidate: [fromTranscriber('ASR/index.js'), fromTranscriber('ASR/fake/index.js')],
            mockWs: false,
            circularBuffer: true,
        });
        ASR = require('../ASR/index.js');
    });

    after(() => {
        teardown();
        if (ORIG_MIN === undefined) delete process.env.MIN_AUDIO_BUFFER; else process.env.MIN_AUDIO_BUFFER = ORIG_MIN;
    });

    // The retry timers are held here and fired by hand; the fake engine's log
    // tells which endpoint it was started on.
    beforeEach(() => {
        timers = [];
        realSetTimeout = global.setTimeout;
        global.setTimeout = (fn, delay, ...args) => {
            if (delay !== 1000 && delay !== 5000) return realSetTimeout(fn, delay, ...args);
            const t = { fn, delay };
            timers.push(t);
            return t;
        };
        started = [];
        mockLogger.info = (msg) => { const m = /endpoint (\S+)/.exec(msg); if (m) started.push(m[1]); };
    });

    afterEach(() => {
        global.setTimeout = realSetTimeout;
        mockLogger.info = () => {};
    });

    function fire() {
        const timer = timers.shift();
        timer.fn();
        return timer.delay;
    }

    async function waitingAsr(channel = routedChannel()) {
        const asr = new ASR({ id: 's' }, channel);
        const requests = [];
        asr.on('routing-request', () => requests.push(Date.now()));
        await settle();
        asr.waitForBackend();
        return { asr, requests };
    }

    it('creates no provider and keeps the audio until a backend is given', async () => {
        const { asr, requests } = await waitingAsr();
        assert.strictEqual(asr.provider, null);
        assert.strictEqual(asr.waitingForBackend, true);
        assert.strictEqual(requests.length, 1, 'asked at once');
        asr.transcribe(Buffer.from([1, 2, 3]));
        asr.setBackend({ backend: { name: 'b1', endpoint: 'fake://b1' } });
        await settle();
        assert.deepStrictEqual(started, ['fake://b1']);
        assert.strictEqual(asr.backend, 'b1');
        assert.strictEqual(asr.state, ASR.states.READY);
        asr.transcribe(Buffer.from([4]));
        assert.deepStrictEqual([...asr.provider.lastTranscribedBuffer], [1, 2, 3, 4], 'the waiting audio goes first');
        assert.strictEqual(asr.waitingForBackend, false);
        assert.strictEqual(requests.length, 1, 'no request after the reply');
    });

    it('hands the engine the merged config and leaves the channel untouched', async () => {
        const channel = routedChannel();
        const { asr } = await waitingAsr(channel);
        asr.setBackend({ backend: { name: 'b1', endpoint: 'fake://b1', model: 'm' } });
        await settle();
        assert.strictEqual(asr.channel, channel);
        assert.strictEqual(channel.transcriberProfile.config.endpoint, 'fake://root');
        assert.deepStrictEqual(started, ['fake://b1']);
    });

    it('asks again after 1 s, then every 5 s, while the answer is null', async () => {
        const { asr, requests } = await waitingAsr();
        assert.strictEqual(fire(), 1000);
        asr.setBackend({ backend: null });
        assert.strictEqual(fire(), 5000);
        asr.setBackend({ backend: null });
        assert.strictEqual(fire(), 5000);
        asr.setBackend({ backend: null });
        fire();
        assert.strictEqual(requests.length, 5);
        assert.strictEqual(asr.provider, null, 'still waiting');
    });

    it('starts on the root endpoint after three requests with no reply', async () => {
        const { asr, requests } = await waitingAsr();
        fire();
        fire();
        assert.strictEqual(requests.length, 3);
        fire();
        await settle();
        assert.strictEqual(requests.length, 3);
        assert.deepStrictEqual(started, ['fake://root']);
        assert.strictEqual(asr.backend, null);
        assert.strictEqual(asr.waitingForBackend, false);
    });

    it('keeps asking, and never starts on the root endpoint, once the Scheduler answered', async () => {
        const { asr, requests } = await waitingAsr();
        asr.setBackend({ backend: null });
        for (let i = 0; i < 6; i++) fire();
        await settle();
        assert.strictEqual(requests.length, 7);
        assert.deepStrictEqual(started, []);
        assert.strictEqual(asr.provider, null);
        assert.strictEqual(asr.waitingForBackend, true);
        asr.stopWaiting();
    });

    it('starts on the root endpoint on a direct reply, and ignores later replies', async () => {
        const { asr } = await waitingAsr();
        asr.setBackend({ direct: true });
        asr.setBackend({ backend: { name: 'b1', endpoint: 'fake://b1' } });
        await settle();
        assert.deepStrictEqual(started, ['fake://root']);
    });

    it('stops asking when the stream stops while it waits', async () => {
        const { asr } = await waitingAsr();
        const flushed = asr.flushFinals();
        assert.strictEqual(asr.waitingForBackend, false);
        asr.setBackend({ backend: { name: 'b1', endpoint: 'fake://b1' } });
        await flushed;
        assert.strictEqual(asr.provider, null, 'a late reply starts nothing');
        assert.strictEqual(await asr.dispose(), true);
    });

    it('starts a backend given during a pause at resume', async () => {
        const { asr } = await waitingAsr();
        await asr.pause();
        asr.setBackend({ backend: { name: 'b1', endpoint: 'fake://b1' } });
        await settle();
        assert.strictEqual(asr.provider.startCount, 0);
        assert.strictEqual(asr.state, ASR.states.CLOSED);
        await asr.resume();
        assert.strictEqual(asr.provider.startCount, 1);
        assert.strictEqual(asr.state, ASR.states.READY);
    });

    it('publishes no end marker and stops no engine for a backend granted during a pause and never resumed', async () => {
        const { asr } = await waitingAsr();
        const finals = [];
        asr.on('final', (f) => finals.push(f));
        await asr.pause();
        asr.setBackend({ backend: { name: 'b1', endpoint: 'fake://b1' } });
        await settle();
        const provider = asr.provider;
        await asr.flushFinals();
        asr.streamStopped();
        assert.deepStrictEqual(finals, []);
        assert.strictEqual(await asr.dispose(), true);
        assert.strictEqual(provider.stopCount, 0);
    });

    it('does not route a recorder, a channel without live transcripts or a profile without backends', async () => {
        const plain = routedChannel();
        plain.transcriberProfile = { config: { type: 'fake', endpoint: 'fake://root', backends: [] } };
        for (const asr of [
            new ASR({ id: 's' }, routedChannel(), { recordOnly: true }),
            new ASR({ id: 's' }, routedChannel({ enableLiveTranscripts: false })),
            new ASR({ id: 's' }, plain),
        ]) {
            await settle();
            asr.waitForBackend();
            assert.strictEqual(asr.routed, false);
            assert.ok(asr.provider, 'provider created at init');
        }
        assert.deepStrictEqual(timers, []);
    });
});

describe('StreamingServer routing', () => {
    const EventEmitter = require('eventemitter3');
    class FakeComponent extends EventEmitter {
        constructor(app) { super(); this.app = app; }
        async init() {}
    }
    let teardown, streaming, ws, events;
    const ORIG_PROTOCOLS = process.env.STREAMING_PROTOCOLS;

    before(() => {
        process.env.STREAMING_PROTOCOLS = 'WS';
        teardown = setupMocks({
            invalidate: [fromTranscriber('ASR/index.js'), fromTranscriber('ASR/fake/index.js'), STREAMING_SERVER],
            mockWs: false,
            circularBuffer: true,
        });
        require.cache[require.resolve('live-srt-lib')].exports.Component = FakeComponent;
    });

    after(() => {
        teardown();
        if (ORIG_PROTOCOLS === undefined) delete process.env.STREAMING_PROTOCOLS; else process.env.STREAMING_PROTOCOLS = ORIG_PROTOCOLS;
    });

    beforeEach(async () => {
        streaming = require(STREAMING_SERVER)({ components: {} });
        await settle();
        ws = streaming.servers[0];
        events = [];
        streaming.on('session-start', () => events.push('active'));
        streaming.on('routing-request', (session, channel, token) => events.push(`routing ${session.id} ${channel.id} ${token}`));
    });

    it('publishes the routing request after the activation, and hands the reply to the stream', async () => {
        const session = { id: 's' };
        ws.emit('session-start', session, routedChannel());
        const asr = streaming.ASRs.get('s_3');
        assert.deepStrictEqual(events, ['active', `routing s 3 ${asr.routingToken}`]);
        assert.deepStrictEqual(streaming.routedStreams(), [asr], 'a waiting stream is re-announced');
        streaming.setRouting({ sessionId: 's', channelId: 3, token: asr.routingToken, backend: { name: 'b1', endpoint: 'fake://b1' } });
        streaming.setRouting({ sessionId: 's', channelId: 99, token: asr.routingToken, backend: null });
        await settle();
        assert.strictEqual(asr.backend, 'b1');
        assert.deepStrictEqual(streaming.routedStreams(), [asr], 'so is a stream on its backend');
        asr.stopWaiting();
    });

    it('ignores a reply made to an earlier stream of the channel, and stops the wait of a replaced stream', async () => {
        ws.emit('session-start', { id: 's' }, routedChannel());
        const earlier = streaming.ASRs.get('s_3');
        ws.emit('session-start', { id: 's' }, routedChannel());
        const current = streaming.ASRs.get('s_3');
        assert.notStrictEqual(current, earlier);
        assert.notStrictEqual(current.routingToken, earlier.routingToken);
        assert.strictEqual(earlier.waitingForBackend, false, 'the replaced stream asks no more');
        streaming.setRouting({ sessionId: 's', channelId: 3, token: earlier.routingToken, backend: { name: 'b1', endpoint: 'fake://b1' } });
        await settle();
        assert.strictEqual(current.provider, null);
        assert.strictEqual(current.waitingForBackend, true);
        streaming.setRouting({ sessionId: 's', channelId: 3, token: current.routingToken, backend: { name: 'b2', endpoint: 'fake://b2' } });
        await settle();
        assert.strictEqual(current.backend, 'b2');
        assert.strictEqual(earlier.provider, null);
    });

    it('sends no request and re-announces nothing for a profile without backends', async () => {
        ws.emit('session-start', { id: 's' }, routedChannel({ transcriberProfile: { config: { type: 'fake' } } }));
        assert.deepStrictEqual(events, ['active']);
        assert.deepStrictEqual(streaming.routedStreams(), []);
    });
});
