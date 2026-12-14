const { tokenize, words: wordsOf, normalizeWord } = require('./tokenize');
const { compact, distance } = require('./phonemes');
const { languageOf, voiceOf, loadLexicon } = require('./languages');

const DEFAULTS = {
    minThreshold: 0.75,
    thresholdPerPhoneme: 0.2,
    everydayThreshold: 0.3,
    everydayGuard: true,
    extraWords: 2,
    waitMs: 100,
    maxStates: 1000,
    rebuildIntervalMs: 1000,
};

const warnedLanguages = new Set();

function spelling(text) {
    return normalizeWord(text).replace(/\s+/g, ' ').trim();
}

const NUMBER = /^\p{N}+$/u;
const fixedByLexicon = new WeakMap();

function fixedCodes(lexicon) {
    if (!fixedByLexicon.has(lexicon)) {
        fixedByLexicon.set(lexicon, new Map(Object.entries(lexicon.fixed).map(([word, ipa]) => [word, { ipa, codes: compact(ipa) }])));
    }
    return fixedByLexicon.get(lexicon);
}

function unchanged(text) {
    return { text, substitutions: [], complete: true };
}

class HotwordCorrector {
    constructor({ terms, languages = [], phonetizer, logger, dataDir, ...options }) {
        this.options = { ...DEFAULTS, ...options };
        this.phonetizer = phonetizer;
        this.logger = logger || null;
        this.dataDir = dataDir;
        this.active = true;
        this.terms = [];
        this.excluded = new Set();
        const seen = new Set();
        for (const raw of terms) {
            const text = typeof raw === 'string' ? raw.trim() : '';
            const words = wordsOf(text);
            if (!words.length || seen.has(text)) continue;
            seen.add(text);
            this.terms.push({ text, spelling: spelling(text), wordCount: words.length });
            for (const word of words) {
                this.excluded.add(word);
                for (const part of word.split(/[-']/)) this.excluded.add(part);
            }
        }
        this.maxWords = Math.max(1, ...this.terms.map((t) => t.wordCount)) + this.options.extraWords;
        this.contexts = new Map();
        const termLanguages = new Set();
        for (const code of [...languages, 'en']) {
            const context = this._context(code, false);
            if (context) termLanguages.add(context.voice);
        }
        this.termContexts = [...termLanguages].map((voice) => [...this.contexts.values()].find((c) => c && c.voice === voice));
        this.variants = null;
        this.states = new Map();
        this.building = null;
        this.lastBuild = 0;
        this.ready = this._build();
    }

    correctSync(text, lang, options = {}) {
        try {
            const attempt = this._attempt(text, lang, options);
            if (attempt.result) return attempt.result;
            if (attempt.missing) this.phonetizer.ensure(attempt.missing.voice, attempt.missing.words);
        } catch (err) {
            this._log('warn', `correction failed: ${err && err.message}`);
        }
        return { text, substitutions: [], complete: false };
    }

    async correct(text, lang, options = {}) {
        try {
            const deadline = Date.now() + this.options.waitMs;
            let attempt = this._attempt(text, lang, options);
            if (attempt.result) return attempt.result;
            if (!this.variants) {
                await this._within(this.building || this.ready, deadline);
                attempt = this._attempt(text, lang, options);
                if (attempt.result) return attempt.result;
            }
            if (attempt.missing) {
                await this._within(this.phonetizer.ensure(attempt.missing.voice, attempt.missing.words, Math.max(0, deadline - Date.now())), deadline);
                attempt = this._attempt(text, lang, options);
                if (attempt.result) return attempt.result;
            }
        } catch (err) {
            this._log('warn', `correction failed: ${err && err.message}`);
        }
        return { text, substitutions: [], complete: false };
    }

    release(key) {
        this.states.delete(key);
    }

    dispose() {
        this.states.clear();
    }

    _within(promise, deadline) {
        let timer;
        const remaining = Math.max(0, deadline - Date.now());
        return Promise.race([promise, new Promise((resolve) => { timer = setTimeout(resolve, remaining); })])
            .finally(() => clearTimeout(timer));
    }

    _context(code, warn = true) {
        let context = this.contexts.get(code);
        if (context === undefined) {
            const language = languageOf(code);
            const lexicon = language ? loadLexicon(language, this.dataDir) : null;
            context = lexicon ? { language, voice: voiceOf(code), lexicon, fixed: fixedCodes(lexicon) } : null;
            this.contexts.set(code, context);
        }
        if (!context && warn && !warnedLanguages.has(String(code))) {
            warnedLanguages.add(String(code));
            this._log('info', `no everyday-word list for language ${code}, its captions are not corrected`);
        }
        return context;
    }

    _build() {
        if (this.building) return this.building;
        this.lastBuild = Date.now();
        this.building = (async () => {
            const variants = [];
            const keys = new Set();
            for (const context of this.termContexts) {
                const tokenized = this.terms.map((term) => tokenize(term.text, context.language));
                const words = tokenized.flat().filter((t) => !context.fixed.has(t.word)).map((t) => t.word);
                await this.phonetizer.ensure(context.voice, words);
                for (let i = 0; i < this.terms.length; i++) {
                    const parts = [];
                    for (const token of tokenized[i]) {
                        const entry = context.fixed.get(token.word) || this.phonetizer.lookup(context.voice, token.word);
                        if (entry === undefined) return false;
                        parts.push(entry ? entry.codes : null);
                    }
                    if (parts.includes(null)) continue;
                    const joined = parts.join('');
                    const codes = Uint8Array.from(joined, (c) => c.charCodeAt(0));
                    const key = `${i}:${joined}`;
                    if (!codes.length || keys.has(key)) continue;
                    keys.add(key);
                    const term = this.terms[i];
                    variants.push({
                        term,
                        codes,
                        threshold: Math.round(Math.max(this.options.minThreshold, this.options.thresholdPerPhoneme * codes.length) * 1000) / 1000,
                        maxWindow: term.wordCount + this.options.extraWords,
                        voice: context.voice,
                    });
                }
            }
            this.variants = variants;
            return true;
        })().catch((err) => {
            this._log('warn', `building the term list failed: ${err && err.message}`);
            return false;
        }).finally(() => {
            this.building = null;
        });
        return this.building;
    }

    _isCommon(word, lexicon) {
        if (this.excluded.has(word)) return false;
        const { common } = lexicon;
        const known = (w) => common.has(w) || (/[sx]$/.test(w) && common.has(w.slice(0, -1)));
        if (known(word)) return true;
        const parts = word.split(/[-']/).filter(Boolean);
        return parts.length > 1 && parts.every((p) => !this.excluded.has(p) && known(p));
    }

    _attempt(text, lang, options) {
        if (!text || typeof text !== 'string') return { result: unchanged(text) };
        const context = this._context(lang);
        if (!context) return { result: unchanged(text) };
        if (!this.variants) {
            if (!this.building && Date.now() - this.lastBuild >= this.options.rebuildIntervalMs) this.ready = this._build();
            return { building: true };
        }
        const tokens = tokenize(text, context.language);
        const key = options.key;
        let state = key !== undefined && key !== null ? this.states.get(key) : undefined;
        if (state && (state.lang !== lang || state.segmentId !== options.segmentId)) state = undefined;
        const first = state ? this._firstChanged(state.tokens, tokens) : 0;
        const missing = [];
        for (let i = 0; i < tokens.length; i++) {
            const token = tokens[i];
            if (i < first) {
                tokens[i] = state.tokens[i];
                continue;
            }
            const entry = context.fixed.get(token.word) || this.phonetizer.lookup(context.voice, token.word);
            if (entry === undefined) {
                missing.push(token.word);
                continue;
            }
            token.codes = entry ? entry.codes : null;
            token.func = context.lexicon.functionWords.has(token.word);
            token.common = this.options.everydayGuard && (token.func || NUMBER.test(token.word) || this._isCommon(token.word, context.lexicon));
        }
        if (missing.length) return { missing: { voice: context.voice, words: missing } };

        const candidates = state ? state.candidates.filter((c) => c.end < first) : [];
        for (let j = first; j < tokens.length; j++) this._scanEndingAt(text, tokens, j, candidates);

        const result = this._select(text, tokens, candidates, lang);
        if (key !== undefined && key !== null) {
            this.states.delete(key);
            if (!options.final) {
                this.states.set(key, { lang, segmentId: options.segmentId, tokens, candidates });
                if (this.states.size > this.options.maxStates) this.states.delete(this.states.keys().next().value);
            }
        }
        return { result };
    }

    _firstChanged(previous, tokens) {
        const limit = Math.min(previous.length - 1, tokens.length);
        let i = 0;
        while (i < limit) {
            const a = previous[i];
            const b = tokens[i];
            if (a.text !== b.text || a.start !== b.start || a.gap !== b.gap || a.phrase !== b.phrase) break;
            i++;
        }
        return Math.max(0, i);
    }

    _scanEndingAt(text, tokens, j, candidates) {
        const last = tokens[j];
        if (last.func || last.codes === null) return;
        let size = 0;
        for (let i = j; i >= 0 && j - i < this.maxWords; i--) {
            if (tokens[i].codes === null || tokens[i].phrase !== last.phrase) break;
            size += tokens[i].codes.length;
        }
        if (!this.buffer || this.buffer.length < size) this.buffer = new Uint8Array(Math.max(size, 256) * 2);
        const buffer = this.buffer;
        const end = buffer.length;
        let pos = end;
        let allCommon = true;
        for (let i = j; i >= 0 && j - i < this.maxWords; i--) {
            const token = tokens[i];
            if (token.codes === null || token.phrase !== last.phrase) break;
            const codes = token.codes;
            pos -= codes.length;
            for (let k = 0; k < codes.length; k++) buffer[pos + k] = codes.charCodeAt(k);
            allCommon = allCommon && token.common;
            const count = j - i + 1;
            if (token.func || (count === 1 && token.common) || pos === end) continue;
            let best = null;
            let windowSpelling = null;
            for (const variant of this.variants) {
                if (variant.maxWindow < count) continue;
                const threshold = allCommon ? Math.min(variant.threshold, this.options.everydayThreshold) : variant.threshold;
                const d = distance(buffer, variant.codes, threshold, pos, end);
                if (d === Infinity) continue;
                if (windowSpelling === null) windowSpelling = spelling(text.slice(token.start, last.end));
                const candidate = { start: i, end: j, count, term: variant.term, distance: d, spelled: windowSpelling === variant.term.spelling };
                if (!best || compare(candidate, best) < 0) best = candidate;
            }
            if (best) candidates.push(best);
        }
    }

    _select(text, tokens, candidates, lang) {
        if (!candidates.length) return unchanged(text);
        const ordered = [...candidates].sort(compare);
        const taken = new Uint8Array(tokens.length);
        const chosen = [];
        for (const c of ordered) {
            let free = true;
            for (let k = c.start; k <= c.end && free; k++) free = !taken[k];
            if (!free) continue;
            for (let k = c.start; k <= c.end; k++) taken[k] = 1;
            if (!c.spelled) chosen.push(c);
        }
        if (!chosen.length) return unchanged(text);
        chosen.sort((a, b) => a.start - b.start);
        let out = '';
        let cursor = 0;
        const substitutions = [];
        for (const c of chosen) {
            const from = tokens[c.start].start;
            const to = tokens[c.end].end;
            out += text.slice(cursor, from) + c.term.text;
            cursor = to;
            substitutions.push({ original: text.slice(from, to), term: c.term.text, distance: c.distance, lang });
        }
        return { text: out + text.slice(cursor), substitutions, complete: true };
    }

    _log(level, message) {
        if (!this.logger) this.logger = require('../logger');
        if (typeof this.logger[level] === 'function') this.logger[level](`[hotwords] ${message}`);
    }
}

function compare(a, b) {
    return (a.distance - b.distance)
        || (b.spelled - a.spelled)
        || (Math.abs(a.count - a.term.wordCount) - Math.abs(b.count - b.term.wordCount))
        || (b.count - a.count)
        || (a.start - b.start);
}

module.exports = { HotwordCorrector, DEFAULTS };
