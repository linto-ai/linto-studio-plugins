const assert = require('assert');
const path = require('path');
const { describe, it, before, after } = require('mocha');

const liveSrtLib = require('live-srt-lib');
const { validateBackends } = require('../components/WebServer/routes/api/transcriber_profiles.helpers');

const liveSrtLibPath = require.resolve('live-srt-lib');
const routePath = path.resolve(__dirname, '../components/WebServer/routes/api/transcriber_profiles.js');
const helpersPath = path.resolve(__dirname, '../components/WebServer/routes/api/transcriber_profiles.helpers.js');

const profile = (backends, type = 'voxstral') => ({
    type, name: 'Live', description: 'd', endpoint: 'ws://gpu1:8000', languages: [{ candidate: 'fr-FR' }], backends,
});
const TWO = [
    { name: 'gpu-1', endpoint: 'ws://gpu1:8000', capacity: 4 },
    { name: 'gpu-2', endpoint: 'ws://gpu2:8000', model: 'm', type: 'voxstral' },
];

describe('config.backends validation', () => {
    it('accepts a profile without backends, with [] or null, and two valid entries', () => {
        for (const backends of [undefined, null, [], TWO]) assert.strictEqual(validateBackends(profile(backends)), undefined);
        assert.strictEqual(validateBackends(profile(TWO.slice(0, 1), 'openai_streaming')), undefined);
        assert.strictEqual(validateBackends(profile(TWO.slice(0, 1), 'fake')), undefined);
    });

    const cases = [
        ['a non-array', { a: 1 }, 'voxstral', 'config.backends must be an array'],
        ['another engine', TWO, 'linto', 'config.backends is not supported for type "linto"'],
        ['a non-object entry', ['ws://x'], 'voxstral', 'config.backends[0] must be an object'],
        ['a missing name', [{ endpoint: 'ws://x' }], 'voxstral', 'config.backends[0]: name is required'],
        ['an invalid name', [{ name: 'a b', endpoint: 'ws://x' }], 'voxstral', 'config.backends[0]: name is required'],
        ['a name of 65 characters', [{ name: 'a'.repeat(65), endpoint: 'ws://x' }], 'voxstral', 'name is required'],
        ['a duplicate name', [TWO[0], { ...TWO[1], name: 'gpu-1' }], 'voxstral', 'config.backends[1] "gpu-1": duplicate name'],
        ['a missing endpoint', [{ name: 'b' }], 'voxstral', 'config.backends[0] "b": endpoint is required'],
        ['a capacity of 0', [{ name: 'b', endpoint: 'ws://x', capacity: 0 }], 'voxstral', '"b": capacity must be an integer >= 1'],
        ['a decimal capacity', [{ name: 'b', endpoint: 'ws://x', capacity: 1.5 }], 'voxstral', 'capacity must be'],
        ['a string capacity', [{ name: 'b', endpoint: 'ws://x', capacity: '4' }], 'voxstral', 'capacity must be'],
        ['a non-string model', [{ name: 'b', endpoint: 'ws://x', model: 3 }], 'voxstral', '"b": model must be a string'],
        ['another type', [{ name: 'b', endpoint: 'ws://x', type: 'openai_streaming' }], 'voxstral', '"b": type must be "voxstral"'],
        ['a secret', [{ name: 'b', endpoint: 'ws://x', apiKey: 'sk' }], 'voxstral', '"b": unknown key apiKey'],
    ];
    for (const [what, backends, type, message] of cases) {
        it(`rejects ${what}`, () => {
            const result = validateBackends(profile(backends, type));
            assert.strictEqual(result.status, 400);
            assert.ok(result.error.includes(message), result.error);
        });
    }
});

describe('mergeBackendConfig()', () => {
    const config = { type: 'voxstral', name: 'Live', endpoint: 'ws://root', languages: [{ candidate: 'fr-FR' }], backends: TWO };

    it('completes the root config with the entry, without backends, name or capacity', () => {
        const merged = liveSrtLib.mergeBackendConfig(config, TWO[0]);
        assert.deepStrictEqual(merged, { type: 'voxstral', name: 'Live', endpoint: 'ws://gpu1:8000', languages: [{ candidate: 'fr-FR' }] });
        assert.strictEqual(liveSrtLib.mergeBackendConfig(config, TWO[1]).model, 'm');
    });

    it('returns a deep copy', () => {
        const merged = liveSrtLib.mergeBackendConfig(config, TWO[0]);
        merged.protocol = 'vllm';
        merged.languages[0].candidate = 'en-US';
        assert.strictEqual(config.protocol, undefined);
        assert.strictEqual(config.languages[0].candidate, 'fr-FR');
        assert.strictEqual(config.backends, TWO);
    });
});

describe('POST, PUT and GET /transcriber_profiles with backends', () => {
    let routes, stored, created;
    const run = async (method, routePathName, req) => {
        const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
        let error;
        await routes.find(r => r.method === method && r.path === routePathName).controller(req, res, (e) => { error = e; });
        if (error) throw error;
        return res;
    };
    const row = (config) => ({ id: 1, config, toJSON() { return { id: 1, config: this.config }; }, async update(body) { this.config = body.config; } });

    before(() => {
        const mockModel = {
            TranscriberProfile: {
                create: async (body) => { created = body; return row(body.config); },
                findByPk: async () => stored,
            },
            Translator: { findAll: async () => [] },
        };
        require.cache[liveSrtLibPath] = { id: liveSrtLibPath, filename: liveSrtLibPath, loaded: true, exports: { ...liveSrtLib, Model: mockModel } };
        delete require.cache[helpersPath];
        routes = require(routePath)({});
    });
    after(() => {
        require.cache[liveSrtLibPath].exports = liveSrtLib;
        delete require.cache[routePath];
        delete require.cache[helpersPath];
    });

    it('POST stores a valid profile and GET returns backends as stored', async () => {
        created = undefined;
        const res = await run('post', '/transcriber_profiles', { body: { config: profile(TWO) } });
        assert.strictEqual(res.statusCode, 200);
        assert.deepStrictEqual(created.config.backends, TWO);
        stored = row(created.config);
        const got = await run('get', '/transcriber_profiles/:id', { params: { id: 1 } });
        assert.deepStrictEqual(got.body.config.backends, TWO);
    });

    it('POST rejects an invalid entry with a 400 naming it', async () => {
        created = undefined;
        const res = await run('post', '/transcriber_profiles', { body: { config: profile([{ name: 'gpu-1' }]) } });
        assert.strictEqual(res.statusCode, 400);
        assert.strictEqual(res.body.error, 'config.backends[0] "gpu-1": endpoint is required');
        assert.strictEqual(created, undefined);
    });

    it('PUT validates backends on the merged config and nothing else', async () => {
        stored = row(profile(TWO));
        const typeChange = await run('put', '/transcriber_profiles/:id', { params: { id: 1 }, body: { config: { type: 'linto' } } });
        assert.strictEqual(typeChange.statusCode, 400);
        assert.ok(typeChange.body.error.includes('not supported for type "linto"'));
        assert.strictEqual(stored.config.type, 'voxstral');

        const bad = await run('put', '/transcriber_profiles/:id', { params: { id: 1 }, body: { config: { backends: [TWO[0], TWO[0]] } } });
        assert.strictEqual(bad.body.error, 'config.backends[1] "gpu-1": duplicate name');

        const lax = await run('put', '/transcriber_profiles/:id', { params: { id: 1 }, body: { config: { languages: [], endpoint: '' } } });
        assert.strictEqual(lax.statusCode, 200);
    });

    it('PUT with backends null or [] removes routing', async () => {
        for (const backends of [null, []]) {
            stored = row(profile(TWO));
            const res = await run('put', '/transcriber_profiles/:id', { params: { id: 1 }, body: { config: { backends } } });
            assert.strictEqual(res.statusCode, 200);
            assert.deepStrictEqual(stored.config.backends, backends);
            assert.strictEqual(stored.config.endpoint, 'ws://gpu1:8000');
        }
    });
});
