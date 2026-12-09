const assert = require('assert');
const path = require('path');
const { describe, it, before, after, beforeEach } = require('mocha');

const {
    injectExternalTranslations,
    validateExternalTranslator,
} = require('../components/WebServer/routes/api/transcriber_profiles.helpers');

const translationHelpersPath = path.resolve(__dirname, '../components/WebServer/routes/api/translationHelpers.js');
const liveSrtLibPath = require.resolve('live-srt-lib');

const L40S = { name: 'gemma-l40s', type: 'gemma', languages: ['en', 'fr', 'de'], online: true };
const BM = { name: 'gemma-bm', type: 'gemma', languages: ['en', 'fr', 'it'], online: true };
const DEEPL = { name: 'deepl', type: 'deepl', languages: ['en', 'fr', 'ja'], online: true };
const byName = (list) => [...list].sort((a, b) => a.name.localeCompare(b.name));

describe('Translator pinned by the transcriber profile', () => {
    describe('enrichTranslations()', () => {
        let helpers;
        let translators;
        let queries;
        let warnings;
        let originalLib;

        before(() => {
            originalLib = require.cache[liveSrtLibPath];
            require.cache[liveSrtLibPath] = {
                id: liveSrtLibPath, filename: liveSrtLibPath, loaded: true,
                exports: {
                    Model: { Translator: { findAll: async (query) => { queries.push(query); return byName(translators); } } },
                    logger: { warn: (msg) => warnings.push(msg), info() {}, error() {}, debug() {} },
                },
            };
            delete require.cache[translationHelpersPath];
            helpers = require(translationHelpersPath);
        });

        after(() => {
            if (originalLib) require.cache[liveSrtLibPath] = originalLib; else delete require.cache[liveSrtLibPath];
            delete require.cache[translationHelpersPath];
        });

        beforeEach(() => { translators = [DEEPL, L40S, BM]; queries = []; warnings = []; });

        const enrich = (targets, externalTranslator) => helpers.enrichTranslations(
            targets.map(target => ({ target, mode: 'discrete' })),
            { config: { availableTranslations: [], externalTranslator } },
        );

        it('without a pin, takes the first online translator by name, as before', async () => {
            const out = await enrich(['ja', 'en']);
            assert.deepStrictEqual(out, [
                { target: 'ja', mode: 'external', translator: 'deepl' },
                { target: 'en', mode: 'external', translator: 'deepl' },
            ]);
            assert.deepStrictEqual(queries, [{ order: [['name', 'ASC']] }]);
        });

        it('pinned by type, only considers the instances of that type, by name', async () => {
            const out = await enrich(['en', 'de', 'it'], 'gemma');
            assert.deepStrictEqual(out.map(t => t.translator), ['gemma-bm', 'gemma-l40s', 'gemma-bm']);
        });

        it('pinned by name, only considers that instance', async () => {
            const out = await enrich(['en', 'it'], 'gemma-l40s');
            assert.deepStrictEqual(out, [
                { target: 'en', mode: 'external', translator: 'gemma-l40s' },
                { target: 'it', mode: 'discrete' },
            ]);
        });

        it('pins the name of a translator that announces no type', async () => {
            translators = [{ name: 'gemma', type: null, languages: ['en'], online: true }];
            assert.deepStrictEqual((await enrich(['en'], 'gemma'))[0].translator, 'gemma');
        });

        it('stores a known offline instance of the pinned service rather than another service', async () => {
            translators = [DEEPL, { ...L40S, online: false }];
            const out = await enrich(['en'], 'gemma');
            assert.deepStrictEqual(out, [{ target: 'en', mode: 'external', translator: 'gemma-l40s' }]);
        });

        it('prefers an online instance of the pinned service over an offline one', async () => {
            translators = [{ ...BM, online: false }, L40S];
            assert.strictEqual((await enrich(['en'], 'gemma'))[0].translator, 'gemma-l40s');
        });

        it('warns when the pinned service is only known offline, not when an instance is online', async () => {
            translators = [DEEPL, { ...L40S, online: false }];
            await enrich(['en'], 'gemma');
            assert.deepStrictEqual(warnings.filter(w => /pinned translator 'gemma'.*offline 'gemma-l40s'/.test(w)).length, 1);
            translators = [{ ...BM, online: false }, L40S];
            warnings = [];
            await enrich(['en'], 'gemma');
            assert.deepStrictEqual(warnings, []);
        });

        it('leaves the entry discrete and warns when the pinned service does not cover the language', async () => {
            const out = await enrich(['ja'], 'gemma');
            assert.deepStrictEqual(out, [{ target: 'ja', mode: 'discrete' }]);
            assert.ok(warnings.some(w => /pinned translator 'gemma'/.test(w)));
        });

        it('leaves the entry discrete when the pinned service is unknown', async () => {
            assert.deepStrictEqual(await enrich(['en'], 'nllb'), [{ target: 'en', mode: 'discrete' }]);
        });

        it('replaces an external entry naming a translator outside the pin', async () => {
            const out = await helpers.enrichTranslations(
                [{ target: 'en', mode: 'external', translator: 'deepl' }, { target: 'fr', mode: 'external', translator: 'gemma-l40s' }],
                { config: { availableTranslations: [], externalTranslator: 'gemma' } },
            );
            assert.deepStrictEqual(out, [
                { target: 'en', mode: 'external', translator: 'gemma-bm' },
                { target: 'fr', mode: 'external', translator: 'gemma-l40s' },
            ]);
        });

        it('keeps a language the profile translates itself discrete, pin or not', async () => {
            const out = await helpers.enrichTranslations(
                [{ target: 'en', mode: 'discrete' }],
                { config: { availableTranslations: [{ target: 'en', mode: 'discrete' }], externalTranslator: 'gemma' } },
            );
            assert.deepStrictEqual(out, [{ target: 'en', mode: 'discrete' }]);
        });
    });

    describe('injectExternalTranslations()', () => {
        const inject = (translators, externalTranslator) => injectExternalTranslations(
            { config: { availableTranslations: [], externalTranslator } }, translators,
        ).config.availableTranslations.external;

        it('is unchanged for a single translator without a type', () => {
            assert.deepStrictEqual(inject([{ name: 'gemma', languages: ['en', 'fr'] }]), [{ translator: 'gemma', languages: ['en', 'fr'] }]);
        });

        it('exposes one entry per type with the union of the languages', () => {
            assert.deepStrictEqual(inject([L40S, DEEPL, BM]), [
                { translator: 'deepl', languages: ['en', 'fr', 'ja'] },
                { translator: 'gemma', languages: ['en', 'fr', 'it', 'de'] },
            ]);
        });

        it('only exposes the pinned type', () => {
            assert.deepStrictEqual(inject([L40S, DEEPL, BM], 'gemma'), [{ translator: 'gemma', languages: ['en', 'fr', 'it', 'de'] }]);
        });

        it('only exposes the pinned instance, under its type', () => {
            assert.deepStrictEqual(inject([L40S, DEEPL, BM], 'gemma-l40s'), [{ translator: 'gemma', languages: ['en', 'fr', 'de'] }]);
        });

        it('exposes nothing when the pinned service is not online', () => {
            assert.deepStrictEqual(inject([DEEPL], 'gemma'), []);
        });
    });

    describe('validateExternalTranslator()', () => {
        it('accepts no pin, null, a type or a name', () => {
            for (const externalTranslator of [undefined, null, 'gemma', 'gemma-l40s']) {
                assert.strictEqual(validateExternalTranslator({ externalTranslator }), undefined);
            }
        });

        it('rejects an empty string, a non-string and an oversized value with a 400', () => {
            for (const externalTranslator of ['', '  ', 42, ['gemma'], { name: 'gemma' }, 'x'.repeat(256)]) {
                assert.deepStrictEqual(validateExternalTranslator({ externalTranslator }).status, 400, JSON.stringify(externalTranslator));
            }
        });
    });
});
