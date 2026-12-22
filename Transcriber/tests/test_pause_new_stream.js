/**
 * A stream that connects while its session is paused starts paused.
 *
 * Pausing a session pauses the ASRs that exist at that moment. A channel whose
 * stream was down during the pause (an SRT encoder that drops and reconnects)
 * has no ASR then: when it reconnects, its new ASR must start paused too,
 * otherwise that channel keeps transcribing for the whole pause.
 *
 * Drives the real StreamingServer, WebsocketServer (no socket opened) and ASR
 * wrapper with the FakeTranscriber provider (enableLiveTranscripts:false).
 */

const assert = require('assert');
const EventEmitter = require('eventemitter3');
const { describe, it, before, after, beforeEach } = require('mocha');
const { setupMocks, fromTranscriber } = require('./helpers/asr_mocks');

const STREAMING_SERVER = fromTranscriber('components/StreamingServer/index.js');

// Stand-in for live-srt-lib's Component: no controllers loaded from disk.
class FakeComponent extends EventEmitter {
    constructor(app) {
        super();
        this.app = app;
    }
    async init() {}
}

describe('StreamingServer: stream connecting during a pause', () => {
    let teardown;
    let createStreamingServer;
    const ORIG_ENV = {};
    const ENV = { STREAMING_PROTOCOLS: 'WS', ASR_STOP_SETTLE_MS: '40', TRANSCRIBER_BOT_NAME: 'bot' };

    before(() => {
        for (const [k, v] of Object.entries(ENV)) {
            ORIG_ENV[k] = process.env[k];
            process.env[k] = v;
        }
        teardown = setupMocks({
            invalidate: [fromTranscriber('ASR/index.js'), fromTranscriber('ASR/fake/index.js'), STREAMING_SERVER],
            mockWs: false,
            circularBuffer: true,
        });
        require.cache[require.resolve('live-srt-lib')].exports.Component = FakeComponent;
        createStreamingServer = require(STREAMING_SERVER);
    });

    after(() => {
        if (teardown) teardown();
        for (const [k, v] of Object.entries(ORIG_ENV)) {
            if (v === undefined) delete process.env[k]; else process.env[k] = v;
        }
    });

    const session = { id: 'sess' };
    const channel = (id) => ({ id, enableLiveTranscripts: false, keepAudio: false, translations: [] });
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const settle = async (asr) => {
        await wait(0);
        await asr._transitionLock;
    };

    let streaming, ws;
    beforeEach(async () => {
        streaming = createStreamingServer({ components: {} });
        await wait(0); // init() then initialize() create the WS server
        ws = streaming.servers[0];
    });

    it('starts paused a channel whose stream connects during the pause, and resumes it', async () => {
        ws.emit('session-start', session, channel(1));
        const first = streaming.ASRs.get('sess_1');
        await streaming.pauseSession('sess');
        assert.strictEqual(first.paused, true);

        // Channel 2 was down when the pause was applied: it connects now.
        ws.emit('session-start', session, channel(2));
        const late = streaming.ASRs.get('sess_2');
        await settle(late);
        assert.strictEqual(late.paused, true, 'the late stream does not transcribe during the pause');
        const before = late.provider.transcribeCallCount;
        late.transcribe(Buffer.alloc(3200));
        assert.strictEqual(late.provider.transcribeCallCount, before, 'its audio is dropped');

        await streaming.resumeSession('sess');
        assert.strictEqual(first.paused, false);
        assert.strictEqual(late.paused, false, 'resume re-enables the late stream');
    });

    it('starts paused a stream that reconnects on the same channel during the pause', async () => {
        ws.emit('session-start', session, channel(1));
        await streaming.pauseSession('sess');
        ws.emit('session-stop', session, 1);
        ws.emit('session-start', session, channel(1));
        const reconnected = streaming.ASRs.get('sess_1');
        await settle(reconnected);
        assert.strictEqual(reconnected.paused, true);
    });

    it('does not pause a stream that connects after the resume', async () => {
        await streaming.pauseSession('sess');
        await streaming.resumeSession('sess');
        ws.emit('session-start', session, channel(1));
        const asr = streaming.ASRs.get('sess_1');
        await settle(asr);
        assert.strictEqual(asr.paused, false);
    });

    it('does not pause the streams of another session', async () => {
        await streaming.pauseSession('other');
        ws.emit('session-start', session, channel(1));
        const asr = streaming.ASRs.get('sess_1');
        await settle(asr);
        assert.strictEqual(asr.paused, false);
    });

    it('creates paused the sub-ASRs of a per-stream channel that connects during the pause', async () => {
        await streaming.pauseSession('sess');
        const participants = new Map([[0, { id: 'u0', name: 'Alice', tag: 0 }]]);
        ws.getStreamParticipants = () => participants;
        ws.emit('session-start', session, channel(1));
        assert.strictEqual(streaming.channels.get('sess_1').paused, true);
        const sub = streaming._getOrCreatePerStreamAsr(ws, 'sess', 1, 0);
        await settle(sub);
        assert.strictEqual(sub.paused, true);
    });
});
