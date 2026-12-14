const assert = require('assert');
const { createHotwordCorrector } = require('../hotwords');
const { cases, corpus, terms200, RecordedPhonetizer, quietLogger, segments, partials, withErrors } = require('./helpers/hotwords_fixtures');

async function corrector(terms = cases.terms, options = {}) {
    const c = createHotwordCorrector({ terms, languages: cases.languages, phonetizer: new RecordedPhonetizer(), logger: quietLogger(), ...options });
    await c.ready;
    return c;
}

function score(c, list, lang) {
    const misses = list.filter((k) => c.correctSync(k.text, lang).text !== k.expected);
    return { passed: list.length - misses.length, misses };
}

describe('hotwords: corrector cases', function () {
    let c;
    before(async function () {
        c = await corrector();
    });

    for (const [series, lang] of [['fr', 'fr-FR'], ['en', 'en-US']]) {
        it(`corrects the ${series} cases`, function () {
            const { passed, misses } = score(c, cases[series].filter((k) => !k.knownMiss), lang);
            assert.deepStrictEqual(misses.map((k) => [k.text, c.correctSync(k.text, lang).text]), []);
            const known = cases[series].filter((k) => k.knownMiss);
            console.log(`      ${series}: ${passed + score(c, known, lang).passed}/${cases[series].length} cases${known.length ? `, known misses: ${known.map((k) => k.text).join(' | ')}` : ''}`);
        });
    }

    it('keeps the everyday-word guards', function () {
        for (const k of cases.guards) assert.strictEqual(c.correctSync(k.text, k.lang).text, k.expected, `${k.text} / ${k.term}`);
    });

    it('reports each substitution', function () {
        const r = c.correctSync('je travaille chez lina gora et Camille Bizzle aussi', 'fr-FR');
        assert.strictEqual(r.text, 'je travaille chez Linagora et Camille Bizeul aussi');
        assert.deepStrictEqual(r.substitutions.map((s) => [s.original, s.term, s.lang]), [['lina gora', 'Linagora', 'fr-FR'], ['Camille Bizzle', 'Camille Bizeul', 'fr-FR']]);
        assert.ok(r.substitutions.every((s) => s.distance >= 0 && s.distance <= 2));
        assert.strictEqual(r.complete, true);
    });

    it('corrects translations by their short target code', function () {
        assert.strictEqual(c.correctSync('I work at Lena Gora', 'en').text, 'I work at Linagora');
    });

    it('leaves a window that already spells the term untouched', function () {
        const r = c.correctSync('Linagora et Camille Bizeul', 'fr-FR');
        assert.strictEqual(r.text, 'Linagora et Camille Bizeul');
        assert.deepStrictEqual(r.substitutions, []);
    });

    it('does not let a window cross a phrase boundary', function () {
        assert.strictEqual(c.correctSync('chez lina. Gora est là', 'fr-FR').text, 'chez lina. Gora est là');
    });

    it('reads the thresholds from its options', async function () {
        const strict = await corrector(cases.terms, { minThreshold: 0.1, thresholdPerPhoneme: 0 });
        assert.strictEqual(strict.correctSync('le modèle Voxtrel est disponible', 'fr-FR').text, 'le modèle Voxtrel est disponible');
        assert.strictEqual(strict.correctSync('chez lina gora', 'fr-FR').text, 'chez Linagora');
    });
});

describe('hotwords: corrector lifecycle', function () {
    it('loads nothing and costs nothing without terms', function () {
        const phonetizer = { lookup: () => assert.fail('lookup'), ensure: () => assert.fail('ensure') };
        for (const terms of [undefined, null, [], ['', '  ', '...']]) {
            const c = createHotwordCorrector({ terms, languages: ['fr-FR'], phonetizer });
            assert.strictEqual(c.active, false);
            assert.deepStrictEqual(c.correctSync('lina gora', 'fr-FR'), { text: 'lina gora', substitutions: [], complete: true });
        }
    });

    it('passes a language without everyday-word list through, logged once', async function () {
        const logger = quietLogger();
        const c = await corrector(cases.terms, { logger });
        assert.deepStrictEqual(c.correctSync('lina gora', 'de-DE'), { text: 'lina gora', substitutions: [], complete: true });
        c.correctSync('lina gora', 'de-DE');
        c.correctSync('lina gora', null);
        assert.strictEqual(logger.messages.filter((m) => /de-DE/.test(m)).length, 1);
    });

    it('answers at once from the cache, and asks for the missing words without waiting', async function () {
        const phonetizer = new RecordedPhonetizer(undefined, { deferred: true });
        const c = createHotwordCorrector({ terms: cases.terms, languages: cases.languages, phonetizer, logger: quietLogger() });
        await c.ready;
        const first = c.correctSync('chez lina gora', 'fr-FR');
        assert.deepStrictEqual(first, { text: 'chez lina gora', substitutions: [], complete: false });
        assert.ok(phonetizer.ensured.includes('gora'));
        await new Promise((resolve) => setImmediate(resolve));
        assert.strictEqual(c.correctSync('chez lina gora', 'fr-FR').text, 'chez Linagora');
        const later = await c.correct('Camille Bizzle', 'fr-FR');
        assert.strictEqual(later.text, 'Camille Bizeul');
    });

    it('returns the original text when the phonetizer does not answer in time', async function () {
        const phonetizer = new RecordedPhonetizer();
        const c = createHotwordCorrector({ terms: cases.terms, languages: cases.languages, phonetizer, logger: quietLogger(), waitMs: 30 });
        await c.ready;
        phonetizer.lookup = () => undefined;
        phonetizer.ensure = () => new Promise(() => {});
        const started = Date.now();
        const r = await c.correct('chez lina gora', 'fr-FR');
        assert.deepStrictEqual(r, { text: 'chez lina gora', substitutions: [], complete: false });
        assert.ok(Date.now() - started < 500);
    });

    it('returns the original text when the phonetizer throws', async function () {
        const c = await corrector();
        c.phonetizer = { lookup: () => { throw new Error('boom'); }, ensure: () => Promise.resolve() };
        assert.deepStrictEqual(await c.correct('chez lina gora', 'fr-FR'), { text: 'chez lina gora', substitutions: [], complete: false });
        assert.deepStrictEqual(c.correctSync('chez lina gora', 'fr-FR'), { text: 'chez lina gora', substitutions: [], complete: false });
    });

    it('waits for the terms before correcting, and not beyond its delay', async function () {
        const phonetizer = new RecordedPhonetizer();
        let release;
        const gate = new Promise((resolve) => { release = resolve; });
        const ensure = phonetizer.ensure.bind(phonetizer);
        phonetizer.ensure = (voice, words) => gate.then(() => ensure(voice, words));
        const c = createHotwordCorrector({ terms: cases.terms, languages: cases.languages, phonetizer, logger: quietLogger(), waitMs: 20 });
        assert.strictEqual((await c.correct('chez lina gora', 'fr-FR')).text, 'chez lina gora');
        release();
        await c.ready;
        assert.strictEqual((await c.correct('chez lina gora', 'fr-FR')).text, 'chez Linagora');
    });

    it('drops the state of a key on the final and on release', async function () {
        const c = await corrector();
        c.correctSync('chez lina', 'fr-FR', { key: 'a', segmentId: 1 });
        c.correctSync('chez lina', 'fr-FR', { key: 'b', segmentId: 1 });
        assert.strictEqual(c.states.size, 2);
        c.correctSync('chez lina gora', 'fr-FR', { key: 'a', segmentId: 1, final: true });
        c.release('b');
        assert.strictEqual(c.states.size, 0);
    });

    it('bounds the number of states', async function () {
        const c = await corrector(cases.terms, { maxStates: 3 });
        for (let i = 0; i < 10; i++) c.correctSync('chez lina', 'fr-FR', { key: i });
        assert.strictEqual(c.states.size, 3);
    });
});

describe('hotwords: incremental rescan', function () {
    let c;
    before(async function () {
        c = await corrector(terms200);
    });

    function sameAsFull(sequence, lang, key) {
        let substitutions = 0;
        sequence.forEach(({ text, segmentId, final }) => {
            const incremental = c.correctSync(text, lang, { key, segmentId, final });
            const full = c.correctSync(text, lang);
            assert.strictEqual(full.complete, true, text);
            assert.deepStrictEqual(incremental, full, `${key} / ${text}`);
            substitutions += full.substitutions.length;
        });
        return substitutions;
    }

    function seeded(seed) {
        return () => {
            seed = (seed * 1103515245 + 12345) % 2147483648;
            return seed / 2147483648;
        };
    }

    for (const [series, lang] of [['fr', 'fr-FR'], ['en', 'en-US']]) {
        it(`gives the full-scan result on every ${series} partial`, function () {
            const texts = withErrors(segments(corpus[series]), cases[series].map((k) => k.text), 60);
            let substitutions = 0;
            texts.forEach((segment, segmentId) => {
                const steps = partials(segment).map((text) => ({ text, segmentId }));
                steps.push({ text: segment, segmentId, final: true });
                substitutions += sameAsFull(steps, lang, `${series}-append`);
            });
            assert.ok(substitutions > 100, `${substitutions} substitutions seen`);
        });

        it(`gives the full-scan result when the engine rewrites earlier ${series} words`, function () {
            const random = seeded(series === 'fr' ? 7 : 11);
            const pool = cases[series].flatMap((k) => k.text.split(' ')).concat(['.', ',', ';']);
            let substitutions = 0;
            for (let segmentId = 0; segmentId < 40; segmentId++) {
                const words = [];
                const steps = [];
                for (let n = 0; n < 30; n++) {
                    const r = random();
                    const word = pool[Math.floor(random() * pool.length)];
                    if (r < 0.55 || !words.length) words.push(word);
                    else if (r < 0.8) words[Math.floor(random() * words.length)] = word;
                    else if (r < 0.9) words.splice(Math.floor(random() * words.length), 1);
                    else words.push(`${words.pop()}${['.', ',', ''][Math.floor(random() * 3)]}`);
                    steps.push({ text: words.join(' '), segmentId });
                }
                steps.push({ ...steps[steps.length - 1], final: true });
                substitutions += sameAsFull(steps, lang, `${series}-rewrite`);
            }
            assert.ok(substitutions > 50, `${substitutions} substitutions seen`);
        });
    }

    it('starts over when the language or the segment changes', function () {
        c.correctSync('Camille Kaldi', 'fr-FR', { key: 'k', segmentId: 1 });
        assert.deepStrictEqual(c.correctSync('Camille Kaldi', 'en-US', { key: 'k', segmentId: 1 }), c.correctSync('Camille Kaldi', 'en-US'));
        assert.strictEqual(c.states.get('k').lang, 'en-US');
        c.correctSync('Kaldi', 'en-US', { key: 'k', segmentId: 2 });
        assert.strictEqual(c.states.get('k').segmentId, 2);
        assert.strictEqual(c.states.get('k').tokens.length, 1);
    });
});

describe('hotwords: false substitutions on a novel extract', function () {
    const bounds = { fr: { 22: 1, 200: 3 }, en: { 22: 1, 200: 3 } };
    for (const [series, lang] of [['fr', 'fr-FR'], ['en', 'en-US']]) {
        for (const terms of [cases.terms, terms200]) {
            it(`stays under ${bounds[series][terms.length]} on ${series} with ${terms.length} terms`, async function () {
                const c = await corrector(terms);
                const found = segments(corpus[series]).flatMap((s) => c.correctSync(s, lang).substitutions);
                if (found.length) console.log(`      ${found.map((s) => `${s.original} -> ${s.term} (${s.distance})`).join(', ')}`);
                assert.ok(found.length <= bounds[series][terms.length], JSON.stringify(found));
            });
        }
    }

    it('needs the everyday-word guard', async function () {
        const c = await corrector(terms200, { everydayGuard: false });
        const found = ['fr', 'en'].flatMap((series) => segments(corpus[series]).flatMap((s) => c.correctSync(s, `${series}-XX`).substitutions));
        assert.ok(found.length > 20, `${found.length} without the guard`);
    });
});
