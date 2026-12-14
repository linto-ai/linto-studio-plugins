const assert = require('assert');
const path = require('path');
const { describe, it, before, after } = require('mocha');

const liveSrtLibPath = require.resolve('live-srt-lib');
const templatesRoutePath = path.resolve(__dirname, '../components/WebServer/routes/api/templates.js');
const helpersPath = path.resolve(__dirname, '../components/WebServer/routes/api/translationHelpers.js');

describe('PUT /templates/:id transaction', () => {
    let origLib, put, destroyOptions, rolledBack;
    const transaction = { commit: async () => {}, rollback: async () => { rolledBack = true; } };

    before(() => {
        origLib = require.cache[liveSrtLibPath];
        require.cache[liveSrtLibPath] = {
            id: liveSrtLibPath, filename: liveSrtLibPath, loaded: true,
            exports: {
                Model: {
                    sequelize: { transaction: async () => transaction },
                    SessionTemplate: { findByPk: async () => ({ id: 1 }), update: async () => [1] },
                    ChannelTemplate: {
                        destroy: async (options) => { destroyOptions = options; return 1; },
                        create: async () => ({ id: 2 }),
                    },
                    TranscriberProfile: { findByPk: async () => null },
                },
                logger: { info() {}, warn() {}, error() {}, debug() {} },
            },
        };
        delete require.cache[helpersPath];
        delete require.cache[templatesRoutePath];
        put = require(templatesRoutePath)({}).find((r) => r.path === '/templates/:id' && r.method === 'put').controller;
    });

    after(() => {
        if (origLib) require.cache[liveSrtLibPath] = origLib; else delete require.cache[liveSrtLibPath];
        delete require.cache[helpersPath];
        delete require.cache[templatesRoutePath];
    });

    it('deletes the previous channel templates inside the transaction a refused channel rolls back', async () => {
        let nextErr = null;
        const res = { status() { return this; }, json() { return this; } };
        await put({ params: { id: 1 }, body: { channels: [{ translations: 'fr' }] } }, res, (e) => { nextErr = e; });
        assert.strictEqual(nextErr.status, 400);
        assert.strictEqual(destroyOptions.transaction, transaction);
        assert.strictEqual(rolledBack, true);
    });
});
