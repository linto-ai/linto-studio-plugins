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

    describe('when the engine of a backend fails to start', () => {
        let Fake, realStart, failedEngine;
        before(() => {
            Fake = require('../ASR/fake/index.js');
            realStart = Fake.prototype.start;
        });
        afterEach(() => {
            Fake.prototype.start = realStart;
            delete process.env.ASR_PROVIDER_START_TIMEOUT_MS;
        });

        // The first engine started fails as `how` does, the next ones start.
        function failOnce(how) {
            let failed = false;
            Fake.prototype.start = function () {
                if (failed) return realStart.call(this);
                failed = true;
                failedEngine = this;
                this.startCount += 1;
                return how(this);
            };
        }

        async function failingAsr(how) {
            failOnce(how);
            const { asr } = await waitingAsr();
            const excludes = [], errors = [], finals = [];
            asr.on('routing-request', (exclude) => excludes.push([...exclude]));
            asr.on('error', (e) => errors.push(e));
            asr.on('final', (f) => finals.push(f));
            asr.setBackend({ backend: { name: 'b1', endpoint: 'fake://b1' } });
            timers.splice(0);
            await asr._transitionLock;
            return { asr, provider: failedEngine, excludes, errors, finals };
        }

        const failures = [
            ['start() throws', () => { throw new Error('ECONNREFUSED'); }],
            ['start() rejects', () => Promise.reject(new Error('ECONNREFUSED'))],
            ['the engine reports an error before ready', (p) => { p.emit('error', 'connection refused'); }],
        ];
        for (const [what, how] of failures) {
            it(`asks again without that backend when ${what}`, async () => {
                const { asr, provider, excludes, errors, finals } = await failingAsr(how);
                assert.deepStrictEqual(excludes, [['b1']]);
                assert.deepStrictEqual(errors, [], 'the stream is not in error');
                assert.deepStrictEqual(finals, [], 'no error caption');
                assert.strictEqual(asr.state, ASR.states.CLOSED);
                assert.strictEqual(asr.provider, null);
                assert.strictEqual(asr.backend, null);
                assert.strictEqual(provider.stopCount, 1, 'the failed engine is stopped');
                assert.strictEqual(asr.waitingForBackend, true);
                asr.transcribe(Buffer.from([7]));
                asr.setBackend({ backend: { name: 'b2', endpoint: 'fake://b2' } });
                await asr._transitionLock;
                assert.deepStrictEqual(started, ['fake://b1', 'fake://b2']);
                assert.strictEqual(asr.backend, 'b2');
                assert.strictEqual(asr.state, ASR.states.READY);
                asr.transcribe(Buffer.from([8]));
                assert.deepStrictEqual([...asr.provider.lastTranscribedBuffer], [7, 8], 'the audio waited in the buffer');
            });
        }

        it('skips a backend that is not ready within the start timeout', async () => {
            process.env.ASR_PROVIDER_START_TIMEOUT_MS = '20';
            const { asr, excludes, errors } = await failingAsr(() => {});
            assert.deepStrictEqual(excludes, [['b1']]);
            assert.deepStrictEqual(errors, []);
            assert.strictEqual(asr.waitingForBackend, true);
            asr.stopWaiting();
        });

        it('keeps every failed backend excluded, and keeps the retry going while it waits', async () => {
            const { asr, excludes } = await failingAsr(() => { throw new Error('down'); });
            fire();
            asr.setBackend({ backend: null });
            fire();
            assert.deepStrictEqual(excludes, [['b1'], ['b1'], ['b1']]);
            asr.stopWaiting();
        });

        it('never falls back to the root endpoint while it waits again', async () => {
            const { asr, excludes } = await failingAsr(() => { throw new Error('down'); });
            for (let i = 0; i < 5; i++) fire();
            await settle();
            assert.strictEqual(excludes.length, 6);
            assert.deepStrictEqual(started, ['fake://b1']);
            assert.strictEqual(asr.provider, null);
            assert.strictEqual(asr.waitingForBackend, true);
            asr.stopWaiting();
        });

        it('stops asking when the stream stops while it waits again', async () => {
            const { asr, excludes } = await failingAsr(() => { throw new Error('down'); });
            const pending = timers.length;
            await asr.flushFinals();
            assert.strictEqual(asr.waitingForBackend, false);
            asr.setBackend({ backend: { name: 'b2', endpoint: 'fake://b2' } });
            await settle();
            assert.strictEqual(asr.provider, null, 'a late reply starts nothing');
            assert.strictEqual(timers.length, pending);
            assert.deepStrictEqual(excludes, [['b1']]);
            assert.strictEqual(await asr.dispose(), true);
        });

        it('does not wait again when the stream stopped during the failing start', async () => {
            failOnce(() => Promise.reject(new Error('down')));
            const { asr, requests } = await waitingAsr();
            asr.setBackend({ backend: { name: 'b1', endpoint: 'fake://b1' } });
            await asr.flushFinals();
            assert.strictEqual(asr.waitingForBackend, false);
            assert.strictEqual(requests.length, 1);
            assert.strictEqual(asr.state, ASR.states.CLOSED);
        });

        it('still fails the stream when the engine fails on the root endpoint', async () => {
            failOnce(() => { throw new Error('down'); });
            const { asr, requests } = await waitingAsr();
            const errors = [];
            asr.on('error', (e) => errors.push(e.message));
            asr.setBackend({ direct: true });
            await asr._transitionLock;
            assert.deepStrictEqual(errors, ['down']);
            assert.strictEqual(asr.state, ASR.states.ERROR);
            assert.strictEqual(requests.length, 1, 'no new request');
        });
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

    describe('translators', () => {
        const external = (target, translator) => ({ target, mode: 'external', translator });
        const translatedChannel = () => routedChannel({
            translations: [{ target: 'de', mode: 'discrete' }, external('fr', 'gemma-a')],
            transcriberProfile: { config: { type: 'fake', endpoint: 'fake://root', languages: [] } },
        });

        it('asks three times at most for a stream that is not routed, its engine already started', async () => {
            const { asr, requests } = await waitingAsr(translatedChannel());
            const provider = asr.provider;
            assert.ok(provider, 'the engine does not wait');
            assert.strictEqual(asr.routed, false);
            assert.strictEqual(fire(), 1000);
            assert.strictEqual(fire(), 5000);
            fire();
            assert.strictEqual(requests.length, 3);
            assert.deepStrictEqual(timers, []);
            assert.strictEqual(asr.provider, provider);
            assert.strictEqual(asr.channel.translations[1].translator, 'gemma-a', 'the creation choice stays');
        });

        it('replaces the translations in place on a direct reply, and asks no more', async () => {
            const channel = translatedChannel();
            const { asr, requests } = await waitingAsr(channel);
            const provider = asr.provider;
            const translations = [{ target: 'de', mode: 'discrete' }, external('fr', 'gemma-b')];
            asr.setBackend({ direct: true, translations });
            await settle();
            assert.strictEqual(channel.translations, translations);
            assert.strictEqual(asr.translatorsAssigned, true);
            assert.strictEqual(asr.provider, provider, 'the engine is not restarted');
            assert.deepStrictEqual(started, ['fake://root']);
            assert.deepStrictEqual(timers.map(t => t.delay), [1000]);
            timers.splice(0).forEach(t => t.fn());
            assert.strictEqual(requests.length, 1);
            asr.setBackend({ direct: true, translations: [external('fr', 'gemma-c')] });
            assert.strictEqual(channel.translations, translations, 'a later reply is ignored');
        });

        it('takes the translators of every reply while it waits for a backend', async () => {
            const channel = translatedChannel();
            channel.transcriberProfile.config.backends = BACKENDS;
            const { asr } = await waitingAsr(channel);
            asr.setBackend({ backend: null, translations: [external('fr', 'gemma-b')] });
            assert.deepStrictEqual(channel.translations, [external('fr', 'gemma-b')]);
            asr.setBackend({ backend: { name: 'b1', endpoint: 'fake://b1' }, translations: [external('fr', 'gemma-c')] });
            await settle();
            assert.deepStrictEqual(channel.translations, [external('fr', 'gemma-c')]);
            assert.deepStrictEqual(started, ['fake://b1']);
        });

        it('keeps the translations of a reply without any, and of a reply after the stop', async () => {
            const channel = translatedChannel();
            const before = channel.translations;
            const { asr, requests } = await waitingAsr(channel);
            await asr.flushFinals();
            asr.setBackend({ direct: true, translations: [external('fr', 'gemma-b')] });
            assert.strictEqual(channel.translations, before);
            timers.splice(0).forEach(t => t.fn());
            assert.strictEqual(requests.length, 1, 'a stopped stream asks no more');
            const other = await waitingAsr(translatedChannel());
            other.asr.setBackend({ direct: true });
            assert.strictEqual(other.asr.translatorsAssigned, false);
        });

        it('asks nothing for discrete translations only', async () => {
            const { requests } = await waitingAsr(routedChannel({
                translations: [{ target: 'de', mode: 'discrete' }],
                transcriberProfile: { config: { type: 'fake', endpoint: 'fake://root' } },
            }));
            assert.strictEqual(requests.length, 0);
            assert.deepStrictEqual(timers, []);
        });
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

    it('stamps the next caption with the translators of the reply, and re-announces the stream', async () => {
        const channel = routedChannel({
            translations: [{ target: 'fr', mode: 'external', translator: 'gemma-a' }],
            transcriberProfile: { config: { type: 'fake' } },
        });
        const stamps = [];
        streaming.on('final', (caption, sessionId, channelId, stamped) => stamps.push(stamped.translations[0].translator));
        ws.emit('session-start', { id: 's' }, channel);
        const asr = streaming.ASRs.get('s_3');
        assert.deepStrictEqual(events, ['active', `routing s 3 ${asr.routingToken}`]);
        assert.deepStrictEqual(streaming.routedStreams(), []);
        asr.emit('final', { segmentId: 1, text: 'a' });
        streaming.setRouting({ sessionId: 's', channelId: 3, token: asr.routingToken, direct: true,
            translations: [{ target: 'fr', mode: 'external', translator: 'gemma-b' }] });
        asr.emit('final', { segmentId: 2, text: 'b' });
        assert.deepStrictEqual(stamps, ['gemma-a', 'gemma-b']);
        assert.deepStrictEqual(streaming.routedStreams(), [asr]);
        await asr.flushFinals();
    });

    it('sends no request and re-announces nothing for a profile without backends', async () => {
        ws.emit('session-start', { id: 's' }, routedChannel({ transcriberProfile: { config: { type: 'fake' } } }));
        assert.deepStrictEqual(events, ['active']);
        assert.deepStrictEqual(streaming.routedStreams(), []);
    });
});
