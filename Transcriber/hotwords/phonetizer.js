const { spawn } = require('child_process');
const readline = require('readline');
const LRU = require('./lru');
const { compact } = require('./phonemes');

const SAFE_WORD = /^[\p{L}\p{N}]+(?:[-'][\p{L}\p{N}]+)*$/u;
const LONG_NUMBER = /\p{N}{7}/u;
const SENTINEL = 'xq';
const MAX_WORD_LENGTH = 48;

const DEFAULTS = {
    binary: 'espeak-ng',
    cacheSize: 50000,
    batchSize: 64,
    maxInflightBatches: 2,
    responseTimeoutMs: 1000,
    minBackoffMs: 100,
    maxBackoffMs: 30000,
};

class VoiceProcess {
    constructor(owner, voice) {
        this.owner = owner;
        this.voice = voice;
        this.child = null;
        this.state = 'idle';
        this.sentinel = null;
        this.queue = [];
        this.queued = new Set();
        this.inflight = [];
        this.inflightWords = new Set();
        this.suspects = new Set();
        this.failures = 0;
        this.retryAt = 0;
        this.flushScheduled = false;
    }

    request(word) {
        if (this.queued.has(word) || this.inflightWords.has(word)) return;
        if (this.state === 'down') {
            if (Date.now() < this.retryAt) {
                this.owner._settle(this.voice, word);
                return;
            }
            this.state = 'idle';
        }
        this.queued.add(word);
        this.queue.push(word);
        if (this.state === 'idle') this.start();
        else if (this.state === 'running') this.scheduleFlush();
    }

    start() {
        const { binary, spawn: spawnFn } = this.owner.options;
        this.state = 'starting';
        this.sentinel = null;
        let child;
        try {
            child = spawnFn(binary, ['-q', '--ipa', '-b', '1', '-s', '449', '-v', this.voice], { stdio: ['pipe', 'pipe', 'pipe'] });
        } catch (err) {
            this.fail(null, err);
            return;
        }
        this.child = child;
        let stderr = '';
        child.stderr.on('data', (chunk) => { if (stderr.length < 500) stderr += chunk; });
        child.stdin.on('error', () => {});
        child.on('error', (err) => this.fail(child, err));
        child.on('exit', (code, signal) => this.fail(child, new Error(`exited (${signal || code})${stderr ? `: ${stderr.trim()}` : ''}`)));
        readline.createInterface({ input: child.stdout }).on('line', (line) => {
            if (this.child === child) this.onLine(line.trim());
        });
        this.handshake = setTimeout(() => this.kill(child, 'no answer at start'), this.owner.options.responseTimeoutMs);
        child.stdin.write(`${SENTINEL}\n`);
    }

    onLine(line) {
        if (this.state === 'starting') {
            clearTimeout(this.handshake);
            if (!line) {
                this.kill(this.child, 'empty sentinel');
                return;
            }
            this.sentinel = line;
            this.state = 'running';
            this.scheduleFlush();
            return;
        }
        const batch = this.inflight[0];
        if (!batch) {
            this.kill(this.child, 'unexpected output');
            return;
        }
        if (line !== this.sentinel) {
            batch.lines.push(line);
            return;
        }
        this.inflight.shift();
        clearTimeout(batch.timer);
        for (const word of batch.words) this.inflightWords.delete(word);
        if (batch.lines.length === batch.words.length) {
            this.failures = 0;
            batch.words.forEach((word, i) => {
                this.suspects.delete(word);
                this.owner._store(this.voice, word, batch.lines[i]);
            });
        } else {
            this.owner._log('warn', `espeak-ng ${this.voice}: ${batch.lines.length} lines for ${batch.words.length} words, batch dropped`);
            this.blame(batch);
        }
        this.scheduleFlush();
    }

    blame(batch) {
        for (const word of batch.words) {
            if (batch.words.length === 1 && this.suspects.has(word)) {
                this.suspects.delete(word);
                this.owner._store(this.voice, word, null);
            } else {
                this.suspects.add(word);
                this.owner._settle(this.voice, word);
            }
        }
    }

    scheduleFlush() {
        if (this.flushScheduled) return;
        this.flushScheduled = true;
        setImmediate(() => {
            this.flushScheduled = false;
            this.flush();
        });
    }

    flush() {
        const { batchSize, maxInflightBatches, responseTimeoutMs } = this.owner.options;
        while (this.state === 'running' && this.queue.length && this.inflight.length < maxInflightBatches) {
            const words = [];
            if (this.suspects.has(this.queue[0])) {
                words.push(this.queue.shift());
            } else {
                while (words.length < batchSize && this.queue.length && !this.suspects.has(this.queue[0])) words.push(this.queue.shift());
            }
            for (const word of words) {
                this.queued.delete(word);
                this.inflightWords.add(word);
            }
            const child = this.child;
            const batch = { words, lines: [] };
            batch.timer = setTimeout(() => this.kill(child, `no answer within ${responseTimeoutMs} ms`), responseTimeoutMs);
            this.inflight.push(batch);
            child.stdin.write(`${words.join('\n')}\n${SENTINEL}\n`);
        }
    }

    kill(child, reason) {
        if (!child || child !== this.child) return;
        this.fail(child, new Error(reason));
        try { child.kill('SIGKILL'); } catch (err) { }
    }

    fail(child, err) {
        if (child !== this.child) return;
        this.child = null;
        clearTimeout(this.handshake);
        const [culprit, ...others] = this.inflight;
        this.inflight = [];
        this.inflightWords.clear();
        for (const batch of [culprit, ...others]) if (batch) clearTimeout(batch.timer);
        if (culprit) this.blame(culprit);
        for (const batch of others) batch.words.forEach((word) => this.owner._settle(this.voice, word));
        for (const word of this.queue) this.owner._settle(this.voice, word);
        this.queue = [];
        this.queued.clear();
        this.failures++;
        const { minBackoffMs, maxBackoffMs } = this.owner.options;
        const backoff = Math.min(maxBackoffMs, minBackoffMs * 2 ** (this.failures - 1));
        this.retryAt = Date.now() + backoff;
        this.state = 'down';
        if (this.closing) return;
        this.owner.restarts++;
        const missing = err && err.code === 'ENOENT';
        if (!missing || !this.owner.missingLogged) {
            this.owner.missingLogged = this.owner.missingLogged || missing;
            this.owner._log(missing ? 'error' : 'warn', `espeak-ng ${this.voice} unavailable (${err && err.message}), retry in ${backoff} ms`);
        }
    }

    close() {
        const child = this.child;
        this.closing = true;
        this.fail(child, new Error('closed'));
        this.closing = false;
        if (child) {
            try { child.kill('SIGKILL'); } catch (err) { }
        }
        this.state = 'idle';
        this.failures = 0;
    }
}

class EspeakPhonetizer {
    constructor(options = {}) {
        this.options = { ...DEFAULTS, spawn, ...options };
        this.logger = options.logger || null;
        this.cache = new LRU(this.options.cacheSize);
        this.voices = new Map();
        this.waiters = new Map();
        this.hits = 0;
        this.misses = 0;
        this.restarts = 0;
        this.missingLogged = false;
    }

    lookup(voice, word) {
        const value = this.cache.get(`${voice}\u0000${word}`);
        if (value === undefined) this.misses++;
        else this.hits++;
        return value;
    }

    ensure(voice, words, timeoutMs = Infinity) {
        const pending = [];
        for (const word of new Set(words)) {
            if (this.cache.has(`${voice}\u0000${word}`)) continue;
            if (word.length > MAX_WORD_LENGTH || !SAFE_WORD.test(word) || LONG_NUMBER.test(word) || word === SENTINEL) {
                this._store(voice, word, null);
                continue;
            }
            pending.push(this._wait(voice, word));
            this._process(voice).request(word);
        }
        if (!pending.length) return Promise.resolve();
        const all = Promise.all(pending).then(() => {});
        if (!Number.isFinite(timeoutMs)) return all;
        let timer;
        return Promise.race([all, new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs); })])
            .finally(() => clearTimeout(timer));
    }

    async phonetize(voice, word) {
        await this.ensure(voice, [word]);
        const entry = this.cache.get(`${voice}\u0000${word}`);
        return entry ? entry.ipa : entry;
    }

    stats() {
        return { hits: this.hits, misses: this.misses, cached: this.cache.size, restarts: this.restarts };
    }

    pids() {
        return [...this.voices.values()].map((p) => p.child && p.child.pid).filter(Boolean);
    }

    close() {
        for (const process of this.voices.values()) process.close();
        this.voices.clear();
    }

    _process(voice) {
        let process = this.voices.get(voice);
        if (!process) {
            process = new VoiceProcess(this, voice);
            this.voices.set(voice, process);
        }
        return process;
    }

    _wait(voice, word) {
        const key = `${voice}\u0000${word}`;
        return new Promise((resolve) => {
            const list = this.waiters.get(key);
            if (list) list.push(resolve);
            else this.waiters.set(key, [resolve]);
        });
    }

    _store(voice, word, ipa) {
        this.cache.set(`${voice}\u0000${word}`, ipa === null ? null : { ipa, codes: compact(ipa) });
        this._settle(voice, word);
    }

    _settle(voice, word) {
        const key = `${voice}\u0000${word}`;
        const list = this.waiters.get(key);
        if (!list) return;
        this.waiters.delete(key);
        for (const resolve of list) resolve();
    }

    _log(level, message) {
        if (this.logger && typeof this.logger[level] === 'function') this.logger[level](`[hotwords] ${message}`);
    }
}

let shared = null;

function sharedPhonetizer(options) {
    if (!shared) shared = new EspeakPhonetizer(options);
    return shared;
}

module.exports = { EspeakPhonetizer, sharedPhonetizer, SENTINEL };
