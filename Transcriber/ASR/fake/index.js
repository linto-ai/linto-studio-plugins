/**
 * FakeTranscriber
 *
 * Dual-purpose class:
 *   (a) No-op ASR provider for dev/test environments without an Azure key
 *       (or any other backend). `start()` emits `ready`, `stop()` emits
 *       `closed`, `transcribe()` accepts buffers without producing anything.
 *   (b) Pilotable mock for unit tests: public counters
 *       (`startCount`, `stopCount`, `byteCount`, `transcribeCallCount`,
 *       `lastTranscribedBuffer`) let tests inspect provider usage, and
 *       `simulate*` methods trigger the expected events manually
 *       (`connecting`, `ready`, `transcribing`, `transcribed`, `error`,
 *       `closed`) to test pause/resume cycles and error flows without
 *       depending on a real backend.
 */
const EventEmitter = require('eventemitter3');
const logger = require('../../logger');

class FakeTranscriber extends EventEmitter {
    constructor(session, channel) {
        super();
        const config = channel && channel.transcriberProfile && channel.transcriberProfile.config;
        if (config && config.type === 'fake') {
            logger.info(`Fake ASR for session ${session.id}, channel ${channel.id}, endpoint ${config.endpoint}`);
        }
        this.startedAt = null;
        // A fake profile with `fakeFinalIntervalMs` emits a final at that interval.
        this.finalIntervalMs = config && config.type === 'fake' ? Number(config.fakeFinalIntervalMs) || 0 : 0;
        this.lang = config && Array.isArray(config.languages) && config.languages[0] ? config.languages[0].candidate : undefined;
        this.finalTimer = null;

        // Public counters exposed for test inspection
        this.startCount = 0;
        this.stopCount = 0;
        this.byteCount = 0;
        this.transcribeCallCount = 0;
        this.lastTranscribedBuffer = null;
    }

    start() {
        this.startCount += 1;
        this.startedAt = new Date().toISOString();
        this.emit('ready');
        if (this.finalIntervalMs > 0 && !this.finalTimer) {
            let n = 0;
            this.finalTimer = setInterval(() => {
                n += 1;
                this.emit('transcribed', { text: `Fake caption ${n}.`, lang: this.lang, astart: this.startedAt, start: n, end: n + 1, locutor: null });
            }, this.finalIntervalMs);
        }
    }

    transcribe(buffer) {
        this.transcribeCallCount += 1;
        if (buffer && typeof buffer.length === 'number') {
            this.byteCount += buffer.length;
        }
        this.lastTranscribedBuffer = buffer;
    }

    stop() {
        this.stopCount += 1;
        clearInterval(this.finalTimer);
        this.finalTimer = null;
        this.emit('closed');
    }

    // --- Test driving methods ----------------------------------------------

    simulateConnecting() {
        this.emit('connecting');
    }

    simulateReady() {
        this.emit('ready');
    }

    simulatePartial({ text, segmentId, astart }) {
        this.emit('transcribing', { text, segmentId, astart, locutor: 'test' });
    }

    simulateFinal({ text, segmentId, astart }) {
        this.emit('transcribed', { text, segmentId, astart, locutor: 'test' });
    }

    simulateError(error) {
        this.emit('error', error);
    }

    simulateClosed() {
        this.emit('closed');
    }
}

module.exports = FakeTranscriber;
