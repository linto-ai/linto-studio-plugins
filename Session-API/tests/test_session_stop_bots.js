const assert = require('assert');
const path = require('path');
const { describe, it, before, after, beforeEach } = require('mocha');

// linto-studio-plugins#46: a deleted session takes its Bot rows with it, and
// the Scheduler cannot route a stop without them.

const liveSrtLibPath = require.resolve('live-srt-lib');
const sessionsRoutePath = path.resolve(__dirname, '../components/WebServer/routes/api/sessions.js');
const helpersPath = path.resolve(__dirname, '../components/WebServer/routes/api/translationHelpers.js');

let mockModel;
let warns;

function setupMocks() {
    const origLib = require.cache[liveSrtLibPath];
    require.cache[liveSrtLibPath] = {
        id: liveSrtLibPath, filename: liveSrtLibPath, loaded: true,
        exports: {
            Model: new Proxy({}, { get: (_, k) => mockModel[k] }),
            logger: { info() {}, debug() {}, error() {}, warn(...a) { warns.push(a.join(' ')); } },
        },
    };
    delete require.cache[helpersPath];
    delete require.cache[sessionsRoutePath];
    return () => {
        if (origLib) require.cache[liveSrtLibPath] = origLib; else delete require.cache[liveSrtLibPath];
        delete require.cache[helpersPath];
        delete require.cache[sessionsRoutePath];
    };
}

function makeRes() {
    const captured = { statusCode: 200, body: null };
    return {
        status(code) { captured.statusCode = code; return this; },
        json(body) { captured.body = body; return this; },
        captured,
    };
}

describe('Session stop, delete and purge stop the session bots', () => {
    let teardown, routes, trace, botRows, schedulerUp, botFindAllArgs;
    const ORIG_TIMEOUT = process.env.SESSION_STOP_FLUSH_TIMEOUT_MS;

    before(() => {
        teardown = setupMocks();
        const webserver = {
            emit: (event, ...args) => {
                trace.push([event, ...args]);
                // The Scheduler routes the stop, then deletes the Bot row.
                if (event === 'stopbot' && schedulerUp) setTimeout(() => botRows.delete(args[0]), 5);
            },
        };
        routes = require(sessionsRoutePath)(webserver);
    });
    after(() => {
        if (teardown) teardown();
        if (ORIG_TIMEOUT === undefined) delete process.env.SESSION_STOP_FLUSH_TIMEOUT_MS;
        else process.env.SESSION_STOP_FLUSH_TIMEOUT_MS = ORIG_TIMEOUT;
    });

    beforeEach(() => {
        trace = [];
        warns = [];
        botRows = new Set([141, 142]);
        schedulerUp = true;
        botFindAllArgs = [];
        delete process.env.SESSION_STOP_FLUSH_TIMEOUT_MS;
        const session = {
            id: 'sess-1', status: 'active', channels: [],
            setDataValue(k, v) { this[k] = v; },
            destroy: async () => { trace.push(['destroy', [...botRows]]); },
        };
        mockModel = {
            Op: { ne: Symbol('ne') },
            Session: {
                findByPk: async () => session,
                update: async () => [1],
                destroy: async (opts) => { trace.push(['destroy', [...botRows], opts.where]); return 1; },
            },
            Channel: {
                update: async () => [0],
                count: async () => 0,
                findAll: async () => [],
            },
            Bot: {
                findAll: async (opts) => { botFindAllArgs.push(opts); return [...botRows].map(id => ({ id })); },
                count: async ({ where }) => where.id.filter(id => botRows.has(id)).length,
            },
            Caption: { findAll: async () => [] },
            TranslatedCaption: { findAll: async () => [] },
            formatCaption: (c) => c,
            groupTranslatedCaptions: (a) => a,
        };
    });

    function route(pathName, method) {
        return routes.find((r) => r.path === pathName && r.method === method).controller;
    }

    async function call(controller, query = {}, body = {}) {
        const res = makeRes();
        let nextErr = null;
        await controller({ params: { id: 'sess-1' }, query, body }, res, (e) => { nextErr = e; });
        return { res, nextErr };
    }

    function sessionFilter() {
        return botFindAllArgs[0].include[0].include[0].where;
    }

    it('DELETE /sessions/:id stops every bot of the session before destroying it', async () => {
        const { res, nextErr } = await call(route('/sessions/:id', 'delete'), { force: 'true' });
        assert.strictEqual(nextErr, null);
        assert.deepStrictEqual(res.captured.body, { success: true });
        assert.deepStrictEqual(sessionFilter(), { id: 'sess-1' });
        const stops = trace.filter(e => e[0] === 'stopbot').map(e => e[1]);
        assert.deepStrictEqual(stops, [141, 142]);
        const destroyAt = trace.findIndex(e => e[0] === 'destroy');
        assert.ok(destroyAt > trace.findIndex(e => e[0] === 'stopbot'));
        assert.deepStrictEqual(trace[destroyAt][1], [], 'the Scheduler had removed the bot rows before the session was destroyed');
    });

    it('PUT /sessions/:id/stop stops the bots of the session', async () => {
        const { res, nextErr } = await call(route('/sessions/:id/stop', 'put'), { force: 'true', waitFinal: 'true' });
        assert.strictEqual(nextErr, null);
        assert.strictEqual(res.captured.statusCode, 200);
        assert.deepStrictEqual(trace.filter(e => e[0] === 'stopbot').map(e => e[1]), [141, 142]);
        assert.strictEqual(botRows.size, 0, 'the stop returns once the Scheduler has handled the bots');
    });

    it('a plain stop (no waitFinal) stops the bots as well', async () => {
        await call(route('/sessions/:id/stop', 'put'), { force: 'true' });
        assert.deepStrictEqual(trace.filter(e => e[0] === 'stopbot').map(e => e[1]), [141, 142]);
    });

    it('POST /sessions/purge stops the bots of the purged sessions first, with the same scope', async () => {
        const { res } = await call(route('/sessions/purge', 'post'), {}, { organizationId: 'org-A' });
        assert.deepStrictEqual(res.captured.body, { success: true });
        assert.deepStrictEqual(sessionFilter(), { status: 'terminated', organizationId: 'org-A' });
        const destroy = trace.find(e => e[0] === 'destroy');
        assert.deepStrictEqual(destroy[1], []);
        assert.deepStrictEqual(destroy[2], { status: 'terminated', organizationId: 'org-A' });
    });

    it('a session without bots is deleted without waiting', async () => {
        botRows.clear();
        await call(route('/sessions/:id', 'delete'), { force: 'true' });
        assert.ok(!trace.some(e => e[0] === 'stopbot'));
        assert.ok(trace.some(e => e[0] === 'destroy'));
    });

    function prepareUpdate() {
        const tx = {
            commit: async () => { trace.push(['commit']); },
            rollback: async () => { trace.push(['rollback']); },
        };
        const session = { id: 'sess-1', privateId: 'priv-1', startTime: null, update: async () => {} };
        mockModel.sequelize = { transaction: async () => { trace.push(['transaction', [...botRows]]); return tx; } };
        mockModel.Session.findByPk = async (id, opts) => (opts ? { ...session, channels: [] } : session);
        mockModel.Channel.findByPk = async (id) => ({ id });
        mockModel.Channel.findAll = async () => [{ id: 1 }, { id: 2 }];
        mockModel.Channel.destroy = async (opts) => { trace.push(['channel-destroy', opts]); return 1; };
        mockModel.Bot.findAll = async (opts) => { botFindAllArgs.push(opts); return opts.where.channelId.includes(2) ? [{ id: 143 }] : []; };
        botRows = new Set([143]);
        return tx;
    }

    it('PUT /sessions/:id deletes a removed channel within its transaction', async () => {
        const tx = prepareUpdate();
        const { nextErr } = await call(route('/sessions/:id', 'put'), {}, { channels: [{ id: 1, name: 'kept' }] });
        assert.strictEqual(nextErr, null);
        const destroy = trace.find(e => e[0] === 'channel-destroy');
        assert.deepStrictEqual(destroy[1].where, { id: 2 });
        assert.strictEqual(destroy[1].transaction, tx);
    });

    it('PUT /sessions/:id stops the bots of a removed channel before its transaction', async () => {
        prepareUpdate();
        const { nextErr } = await call(route('/sessions/:id', 'put'), {}, { channels: [{ id: 1, name: 'kept' }] });
        assert.strictEqual(nextErr, null);
        assert.deepStrictEqual(botFindAllArgs.map(a => a.where), [{ channelId: [2] }]);
        assert.deepStrictEqual(trace.filter(e => e[0] === 'stopbot').map(e => e[1]), [143]);
        const opened = trace.find(e => e[0] === 'transaction');
        assert.ok(trace.indexOf(opened) > trace.findIndex(e => e[0] === 'stopbot'));
        assert.deepStrictEqual(opened[1], [], 'the Scheduler had removed the bot row before the transaction was opened');
    });

    it('PUT /sessions/:id that removes no channel stops no bot', async () => {
        prepareUpdate();
        await call(route('/sessions/:id', 'put'), {}, { channels: [{ id: 1 }, { id: 2 }] });
        assert.deepStrictEqual(botFindAllArgs, []);
        assert.ok(!trace.some(e => e[0] === 'stopbot'));
    });

    it('a Scheduler that never handles the stop delays the delete by the timeout only, with a warning', async () => {
        schedulerUp = false;
        process.env.SESSION_STOP_FLUSH_TIMEOUT_MS = '50';
        const { res } = await call(route('/sessions/:id', 'delete'), { force: 'true' });
        assert.deepStrictEqual(res.captured.body, { success: true });
        assert.ok(trace.some(e => e[0] === 'destroy'));
        assert.strictEqual(warns.length, 1);
        assert.ok(/not stopped by the Scheduler/.test(warns[0]), warns[0]);
    });
});
