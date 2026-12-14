const fs = require('fs');
const path = require('path');
const { compact } = require('../../hotwords/phonemes');
const { segments, partials, withErrors } = require('../../hotwords/bench/simulate');

const DIR = path.join(__dirname, '../fixtures/hotwords');

const read = (name) => fs.readFileSync(path.join(DIR, name), 'utf8');
const cases = JSON.parse(read('cases.json'));
const phonemes = JSON.parse(read('phonemes.json'));
const corpus = { fr: read('corpus-fr.txt'), en: read('corpus-en.txt') };
const terms200 = fs.readFileSync(path.join(__dirname, '../../hotwords/bench/terms-200.txt'), 'utf8').split('\n').filter(Boolean);

class RecordedPhonetizer {
    constructor(table = phonemes, { deferred = false } = {}) {
        this.table = table;
        this.deferred = deferred;
        this.loaded = new Set();
        this.encoded = new Map();
        this.ensured = [];
    }

    entry(voice, word) {
        const key = `${voice}\u0000${word}`;
        if (this.encoded.has(key)) return this.encoded.get(key);
        const ipa = this.table[voice] && this.table[voice][word];
        if (ipa === undefined) throw new Error(`no recorded phonemes for ${voice} "${word}", run hotwords/bench/record-phonemes.js`);
        const value = ipa === null ? null : { ipa, codes: compact(ipa) };
        this.encoded.set(key, value);
        return value;
    }

    lookup(voice, word) {
        if (this.deferred && !this.loaded.has(`${voice}\u0000${word}`)) return undefined;
        return this.entry(voice, word);
    }

    ensure(voice, words) {
        this.ensured.push(...words);
        return new Promise((resolve) => setImmediate(() => {
            for (const word of words) {
                this.entry(voice, word);
                this.loaded.add(`${voice}\u0000${word}`);
            }
            resolve();
        }));
    }
}

function quietLogger() {
    const messages = [];
    const push = (m) => messages.push(m);
    return { messages, info: push, warn: push, error: push, debug() {} };
}

module.exports = { cases, phonemes, corpus, terms200, RecordedPhonetizer, quietLogger, segments, partials, withErrors };
