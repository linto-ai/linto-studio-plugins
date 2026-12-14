const assert = require('assert');
const path = require('path');
const EventEmitter = require('events');
const { describe, it, before, after, beforeEach } = require('mocha');

const liveSrtLibPath = require.resolve('live-srt-lib');
const sessionsRoutePath = path.resolve(__dirname, '../components/WebServer/routes/api/sessions.js');
const templatesRoutePath = path.resolve(__dirname, '../components/WebServer/routes/api/templates.js');
const helpersPath = path.resolve(__dirname, '../components/WebServer/routes/api/translationHelpers.js');
const brokerClientPath = path.resolve(__dirname, '../components/BrokerClient/index.js');

let mockModel;
let mqttPublishes;

class FakeComponent extends EventEmitter {
    constructor(app) { super(); this.app = app; }
    init() {}
}

function FakeMqttClient() {
    const client = new EventEmitter();
    client.publish = (topic, payload, qos, retain) => mqttPublishes.push({ topic, payload, qos, retain });
    client.publishStatus = () => {};
    return client;
}

function setupMocks() {
    const origLib = require.cache[liveSrtLibPath];
    require.cache[liveSrtLibPath] = {
        id: liveSrtLibPath, filename: liveSrtLibPath, loaded: true,
        exports: {
            Model: new Proxy({}, { get: (_, k) => mockModel[k] }),
            logger: { info() {}, warn() {}, error() {}, debug() {} },
            Component: FakeComponent,
            MqttClient: FakeMqttClient,
        },
    };
    const own = [helpersPath, sessionsRoutePath, templatesRoutePath, brokerClientPath];
    own.forEach((p) => delete require.cache[p]);
    return () => {
        if (origLib) require.cache[liveSrtLibPath] = origLib; else delete require.cache[liveSrtLibPath];
        own.forEach((p) => delete require.cache[p]);
    };
}

function makeRes() {
    const captured = { statusCode: 200, body: null };
    return {
        status(c) { captured.statusCode = c; return this; },
        json(b) { captured.body = b; return this; },
        captured,
    };
}

async function call(route, body, params = {}) {
    const res = makeRes();
    let nextErr = null;
    await route({ body, params, query: {} }, res, (e) => { nextErr = e; });
    return { res, nextErr };
}

const SESSION_ID = 'sess-1';
const CHANNEL_ID = 7;

describe('Channel hotwords', () => {
    let teardown, validateHotwords, sessionRoutes, templateRoutes;
    let channelCreates, channelUpdates, channelTemplateCreates;

    before(() => {
        teardown = setupMocks();
        ({ validateHotwords } = require(helpersPath));
        sessionRoutes = require(sessionsRoutePath)({ emit() {} });
        templateRoutes = require(templatesRoutePath)({ emit() {} });
    });
    after(() => teardown && teardown());

    beforeEach(() => {
        channelCreates = [];
        channelUpdates = [];
        channelTemplateCreates = [];
        mqttPublishes = [];
        const currentChannel = { id: CHANNEL_ID, sessionId: SESSION_ID, transcriberProfileId: null, name: 'old' };
        const sessionRow = {
            id: SESSION_ID, privateId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', status: 'ready', startTime: null, meta: null,
            channels: [],
        };
        mockModel = {
            sequelize: { transaction: async () => ({ commit: async () => {}, rollback: async () => {} }) },
            Op: {},
            Session: {
                create: async (data) => ({ ...sessionRow, ...data, id: SESSION_ID }),
                findByPk: async () => sessionRow,
                update: async () => [1],
            },
            Channel: {
                create: async (data) => { channelCreates.push(data); return { id: 1, ...data }; },
                findByPk: async (id) => (id === CHANNEL_ID ? currentChannel : null),
                findAll: async () => [currentChannel],
                update: async (data, opts) => { channelUpdates.push({ data, opts }); return [1]; },
                destroy: async () => 1,
            },
            SessionTemplate: {
                create: async (data) => ({ id: 1, ...data }),
                findByPk: async () => ({ id: 1, channelTemplates: [] }),
                update: async () => [1],
            },
            ChannelTemplate: {
                create: async (data) => { channelTemplateCreates.push(data); return { id: 1, ...data }; },
                destroy: async () => 1,
            },
            TranscriberProfile: { findByPk: async () => null },
            Translator: { findAll: async () => [] },
        };
    });

    function route(routes, routePath, method) {
        return routes.find((r) => r.path === routePath && r.method === method).controller;
    }

    function assertRefused(nextErr, pattern) {
        assert.ok(nextErr, 'expected next(err)');
        assert.strictEqual(nextErr.status, 400);
        assert.match(nextErr.message, pattern);
    }

    describe('validateHotwords()', () => {
        it('accepts absent and null', () => {
            assert.strictEqual(validateHotwords(undefined), null);
            assert.strictEqual(validateHotwords(null), null);
        });

        it('stores an empty list as null', () => {
            assert.strictEqual(validateHotwords([]), null);
        });

        it('trims the terms and keeps phrases', () => {
            assert.deepStrictEqual(validateHotwords(['  Linagora ', 'Camille Bizeul']), ['Linagora', 'Camille Bizeul']);
        });

        it('accepts 200 terms of 60 characters', () => {
            const terms = Array.from({ length: 200 }, (_, i) => `${i}`.padEnd(60, 'x'));
            assert.deepStrictEqual(validateHotwords(terms), terms);
        });

        const refusals = [
            ['a string', 'Linagora', /must be an array of strings or null/],
            ['an object', { 0: 'Linagora' }, /must be an array of strings or null/],
            ['more than 200 terms', Array.from({ length: 201 }, (_, i) => `t${i}`), /201 terms, at most 200/],
            ['a term that is not a string', ['Linagora', 42], /hotwords\[1\] must be a string/],
            ['a null term', [null], /hotwords\[0\] must be a string/],
            ['an empty term', ['Linagora', ''], /hotwords\[1\] is empty/],
            ['a blank term', ['   '], /hotwords\[0\] is empty/],
            ['a term longer than 60 characters', ['x'.repeat(61)], /hotwords\[0\] is longer than 60 characters/],
            ['a term holding a comma', ['Issy, les Moulineaux'], /hotwords\[0\] must not contain a comma/],
        ];
        for (const [label, value, pattern] of refusals) {
            it(`refuses ${label}`, () => {
                assert.throws(() => validateHotwords(value), (err) => err.status === 400 && pattern.test(err.message));
            });
        }
    });

    describe('POST /sessions', () => {
        it('stores the validated hotwords on the channel', async () => {
            const { nextErr } = await call(route(sessionRoutes, '/sessions', 'post'), {
                channels: [{ name: 'c', hotwords: [' Linagora', 'Voxtral'] }, { name: 'd' }],
            });
            assert.strictEqual(nextErr, null);
            assert.deepStrictEqual(channelCreates.map((c) => c.hotwords), [['Linagora', 'Voxtral'], null]);
        });

        it('stores an empty list as null', async () => {
            await call(route(sessionRoutes, '/sessions', 'post'), { channels: [{ hotwords: [] }] });
            assert.strictEqual(channelCreates[0].hotwords, null);
        });

        it('refuses invalid hotwords with a 400 and creates nothing', async () => {
            const { nextErr } = await call(route(sessionRoutes, '/sessions', 'post'), {
                channels: [{ hotwords: ['a,b'] }],
            });
            assertRefused(nextErr, /must not contain a comma/);
            assert.strictEqual(channelCreates.length, 0);
        });
    });

    describe('PUT /sessions/:id', () => {
        const put = () => route(sessionRoutes, '/sessions/:id', 'put');
        const channelUpdate = () => channelUpdates.find((u) => u.opts.where.id === CHANNEL_ID && 'sessionId' in u.data);

        it('updates the hotwords of an existing channel', async () => {
            const { nextErr } = await call(put(), { channels: [{ id: CHANNEL_ID, hotwords: ['Linagora '] }] }, { id: SESSION_ID });
            assert.strictEqual(nextErr, null);
            assert.deepStrictEqual(channelUpdate().data.hotwords, ['Linagora']);
        });

        it('clears the hotwords with an empty list or null', async () => {
            await call(put(), { channels: [{ id: CHANNEL_ID, hotwords: [] }] }, { id: SESSION_ID });
            assert.strictEqual(channelUpdate().data.hotwords, null);
            channelUpdates = [];
            await call(put(), { channels: [{ id: CHANNEL_ID, hotwords: null }] }, { id: SESSION_ID });
            assert.strictEqual(channelUpdate().data.hotwords, null);
        });

        it('leaves the hotwords alone when the channel omits them', async () => {
            await call(put(), { channels: [{ id: CHANNEL_ID, name: 'n' }] }, { id: SESSION_ID });
            assert.ok(!('hotwords' in channelUpdate().data));
        });

        it('refuses invalid hotwords with a 400', async () => {
            const { nextErr } = await call(put(), { channels: [{ id: CHANNEL_ID, hotwords: ['x'.repeat(61)] }] }, { id: SESSION_ID });
            assertRefused(nextErr, /longer than 60 characters/);
        });

        it('stores the hotwords of a channel added by the update', async () => {
            const { nextErr } = await call(put(), {
                channels: [{ id: CHANNEL_ID }, { name: 'new', hotwords: ['Voxtral'] }],
            }, { id: SESSION_ID });
            assert.strictEqual(nextErr, null);
            assert.deepStrictEqual(channelCreates[0].hotwords, ['Voxtral']);
        });
    });

    describe('templates', () => {
        it('POST /templates stores the validated hotwords', async () => {
            const { nextErr } = await call(route(templateRoutes, '/templates', 'post'), {
                channels: [{ hotwords: ['Linagora'] }, { hotwords: [] }],
            });
            assert.strictEqual(nextErr, null);
            assert.deepStrictEqual(channelTemplateCreates.map((c) => c.hotwords), [['Linagora'], null]);
        });

        it('PUT /templates/:id stores the validated hotwords', async () => {
            const { nextErr } = await call(route(templateRoutes, '/templates/:id', 'put'), {
                channels: [{ hotwords: ['Voxtral '] }],
            }, { id: 1 });
            assert.strictEqual(nextErr, null);
            assert.deepStrictEqual(channelTemplateCreates[0].hotwords, ['Voxtral']);
        });

        it('refuses invalid hotwords with a 400', async () => {
            const { nextErr } = await call(route(templateRoutes, '/templates', 'post'), {
                channels: [{ hotwords: 'Linagora' }],
            });
            assertRefused(nextErr, /must be an array of strings or null/);
        });
    });

    describe('BrokerClient.publishSessions()', () => {
        it('sends the channel hotwords to the transcribers', async () => {
            let findAllArgs;
            mockModel.Session.findAll = async (args) => {
                findAllArgs = args;
                return [{ toJSON: () => ({ id: SESSION_ID, channels: [{ id: 1, hotwords: ['Linagora'] }] }) }];
            };
            const brokerClient = require(brokerClientPath)({ components: {} });
            await brokerClient.publishSessions();

            const channelInclude = findAllArgs.include.find((i) => i.as === 'channels');
            assert.ok(channelInclude.attributes.includes('hotwords'));
            const pub = mqttPublishes.find((p) => p.topic === 'statuses');
            assert.deepStrictEqual(pub.payload[0].channels[0].hotwords, ['Linagora']);
        });
    });
});
