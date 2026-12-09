const assert = require('assert');
const { describe, it, afterEach } = require('mocha');
const { buildModel, loadBrokerClient, uninstallMocks, Op } = require('./helpers');

const BACKENDS = [
    { name: 'b1', endpoint: 'ws://gpu1', capacity: 1 },
    { name: 'b2', endpoint: 'ws://gpu2', capacity: 1, model: 'm2' },
];

// Channels as rows: findOne honours the owner guard, count groups the active
// ones of the names asked for by backend, update applies the guard of its
// WHERE. A row's `backends` stands for the profile of its channel.
function makeStore(rows, backends = BACKENDS) {
    const matches = (row, where) => Object.entries(where).every(([k, v]) => row[k] === v);
    const delay = () => new Promise((resolve) => setImmediate(resolve));
    return {
        rows,
        Channel: {
            findOne: async ({ where }) => {
                await delay();
                const row = rows.find(r => matches(r, where));
                return row ? { ...row, transcriberProfile: { config: { type: 'fake', backends: row.backends || backends } } } : null;
            },
            count: async ({ where, group }) => {
                assert.deepStrictEqual(group, ['backend']);
                await delay();
                const counts = {};
                for (const r of rows) {
                    if (r.streamStatus === where.streamStatus && where.backend[Op.in].includes(r.backend)) counts[r.backend] = (counts[r.backend] || 0) + 1;
                }
                return Object.entries(counts).map(([backend, count]) => ({ backend, count: String(count) }));
            },
            update: async (values, { where }) => {
                await delay();
                const hit = rows.filter(r => matches(r, where));
                hit.forEach(r => Object.assign(r, values));
                return [hit.length];
            },
        },
    };
}

function channel(id, transcriberId = 't1', extra = {}) {
    return { id, sessionId: 's', streamStatus: 'active', transcriberId, backend: null, ...extra };
}

async function load(store) {
    const loaded = await loadBrokerClient({ model: buildModel({ Channel: store.Channel }) });
    return { client: loaded.instance, publishes: loaded.mqttPublishes };
}

describe('BrokerClient.assignRouting()', () => {
    afterEach(() => uninstallMocks());

    it('gives the first backend that has room, then the next one, then null', async () => {
        const store = makeStore([channel(1), channel(2), channel(3)]);
        const { client, publishes } = await load(store);
        await client.assignRouting('t1', 's', 1);
        await client.assignRouting('t1', 's', 2);
        await client.assignRouting('t1', 's', 3);
        assert.deepStrictEqual(publishes.map(p => [p.topic, p.payload.backend]), [
            ['transcriber/in/t1/routing', { name: 'b1', endpoint: 'ws://gpu1' }],
            ['transcriber/in/t1/routing', { name: 'b2', endpoint: 'ws://gpu2', model: 'm2' }],
            ['transcriber/in/t1/routing', null],
        ]);
        assert.deepStrictEqual(store.rows.map(r => r.backend), ['b1', 'b2', null]);
        assert.strictEqual(publishes[0].qos, 1);
    });

    it('serves two requests for the last place one after the other', async () => {
        const store = makeStore([channel(1, 't1'), channel(2, 't2')], [BACKENDS[0]]);
        const { client, publishes } = await load(store);
        await Promise.all([client.assignRouting('t1', 's', 1), client.assignRouting('t2', 's', 2)]);
        assert.deepStrictEqual(publishes.map(p => p.payload.backend && p.payload.backend.name), ['b1', null]);
        assert.deepStrictEqual(store.rows.map(r => r.backend), ['b1', null]);
    });

    it('frees a place when the channel holding it is no longer active', async () => {
        const store = makeStore([channel(1, 't1', { streamStatus: 'inactive', backend: 'b1' }), channel(2)], [BACKENDS[0]]);
        const { client, publishes } = await load(store);
        await client.assignRouting('t1', 's', 2);
        assert.strictEqual(publishes[0].payload.backend.name, 'b1');
    });

    it('counts the places of a backend by name, across profiles', async () => {
        const other = [{ name: 'b2', endpoint: 'ws://elsewhere', capacity: 2 }, { name: 'b3', endpoint: 'ws://gpu3', capacity: 1 }];
        const store = makeStore([
            channel(1, 't1', { backend: 'b2' }),
            channel(2, 't1', { backend: 'b3', backends: other }),
            channel(3, 't1', { backends: other }),
            channel(4, 't1', { backends: other }),
        ]);
        const { client, publishes } = await load(store);
        await client.assignRouting('t1', 's', 3);
        await client.assignRouting('t1', 's', 4);
        assert.deepStrictEqual(publishes.map(p => p.payload.backend && p.payload.backend.name), ['b2', null]);
        assert.deepStrictEqual(store.rows.map(r => r.backend), ['b2', 'b3', 'b2', null]);
    });

    it('counts a backend without capacity as always free', async () => {
        const store = makeStore([channel(1), channel(2)], [{ name: 'open', endpoint: 'ws://x' }]);
        const { client, publishes } = await load(store);
        await client.assignRouting('t1', 's', 1);
        await client.assignRouting('t1', 's', 2);
        assert.deepStrictEqual(publishes.map(p => p.payload.backend.name), ['open', 'open']);
    });

    it('answers nothing to a Transcriber that no longer runs the channel', async () => {
        const store = makeStore([channel(1, 't2'), channel(2, 't1', { streamStatus: 'inactive' })]);
        const { client, publishes } = await load(store);
        await client.assignRouting('t1', 's', 1);
        await client.assignRouting('t1', 's', 2);
        assert.deepStrictEqual(publishes, []);
        assert.deepStrictEqual(store.rows.map(r => r.backend), [null, null]);
    });

    it('answers nothing when the channel changed hands before the write', async () => {
        const store = makeStore([channel(1)]);
        const update = store.Channel.update;
        store.Channel.update = async (values, options) => {
            store.rows[0].transcriberId = 't2';
            return update(values, options);
        };
        const { client, publishes } = await load(store);
        await client.assignRouting('t1', 's', 1);
        assert.deepStrictEqual(publishes, []);
    });

    it('answers again the backend the channel holds, without counting', async () => {
        const store = makeStore([channel(1, 't1', { backend: 'b2' })]);
        store.Channel.count = async () => { throw new Error('no count expected'); };
        const { client, publishes } = await load(store);
        await client.assignRouting('t1', 's', 1);
        await client.assignRouting('t1', 's', 1);
        assert.deepStrictEqual(publishes.map(p => p.payload.backend.name), ['b2', 'b2']);
    });

    it('gives a new backend when the one held was removed from the profile', async () => {
        const store = makeStore([channel(1, 't1', { backend: 'gone' })]);
        const { client, publishes } = await load(store);
        await client.assignRouting('t1', 's', 1);
        assert.strictEqual(publishes[0].payload.backend.name, 'b1');
    });

    it('answers direct when the profile has no backends', async () => {
        const store = makeStore([channel(1)], []);
        const { client, publishes } = await load(store);
        await client.assignRouting('t1', 's', 1, 'tok');
        assert.deepStrictEqual(publishes[0].payload, { sessionId: 's', channelId: 1, token: 'tok', direct: true });
    });

    it('echoes the token of the request', async () => {
        const store = makeStore([channel(1), channel(2)], [BACKENDS[0]]);
        const { client, publishes } = await load(store);
        await client.assignRouting('t1', 's', 1, 'a');
        await client.assignRouting('t1', 's', 2, 'b');
        assert.deepStrictEqual(publishes.map(p => [p.payload.token, p.payload.backend && p.payload.backend.name]), [['a', 'b1'], ['b', null]]);
    });

    it('answers null for 10 s after a resynchronization, then routes', async () => {
        const store = makeStore([channel(1), channel(2, 't1', { backend: 'b2' })]);
        const { client, publishes } = await load(store);
        client.resynchronizedAt = Date.now();
        await client.assignRouting('t1', 's', 1);
        await client.assignRouting('t1', 's', 2);
        assert.deepStrictEqual(publishes.map(p => p.payload.backend && p.payload.backend.name), [null, 'b2'],
            'a stream holding a backend gets it back during the window');
        client.resynchronizedAt = Date.now() - 10 * 1000;
        await client.assignRouting('t1', 's', 1);
        assert.strictEqual(publishes[2].payload.backend.name, 'b1');
    });

    it('starts the 10 s window when it reconnects to the broker', async () => {
        const store = makeStore([channel(1)]);
        const { client, publishes } = await load(store);
        client.client.publishStatus = () => {};
        client.client.emit('ready');
        await client.resynchronizing;
        assert.strictEqual(store.rows[0].streamStatus, 'inactive');
        store.rows[0].streamStatus = 'active';
        await client.assignRouting('t1', 's', 1);
        assert.deepStrictEqual(publishes.filter(p => p.topic.endsWith('/routing')).map(p => p.payload.backend), [null]);
        assert.strictEqual(store.rows[0].backend, null);
    });

    it('waits for a resynchronization in progress', async () => {
        const store = makeStore([channel(1)]);
        const { client, publishes } = await load(store);
        let finish;
        client.resynchronizing = new Promise((resolve) => { finish = resolve; });
        const routing = client.assignRouting('t1', 's', 1);
        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.deepStrictEqual(publishes, []);
        finish();
        await routing;
        assert.strictEqual(publishes.length, 1);
    });

    it('is reached from the routing topic', async () => {
        const store = makeStore([channel(1)]);
        const { client } = await load(store);
        const calls = [];
        client.assignRouting = async (...args) => { calls.push(args); };
        await require('../components/BrokerClient/controllers/MqttEvents.js').call(client);
        client.client.emit('message', 'transcriber/out/t1/routing', Buffer.from(JSON.stringify({ transcriberId: 't1', sessionId: 's', channelId: 1, token: 'tok' })));
        await client.channelPersistChains.get('s_1');
        assert.deepStrictEqual(calls, [['t1', 's', 1, 'tok']]);
        assert.ok(client.subs.includes('transcriber/out/+/routing'));
    });
});

describe('BrokerClient.updateSession() and the backend column', () => {
    afterEach(() => uninstallMocks());

    async function activate(...args) {
        const updates = [];
        const model = buildModel({
            Session: { findByPk: async (id) => ({ id, status: 'active' }), update: async () => [1, []], findAll: async () => [] },
            Channel: { update: async (values, options) => { updates.push({ values, options }); return [1, []]; } },
        });
        const { instance } = await loadBrokerClient({ model });
        await instance.updateSession(...args);
        return updates[0];
    }

    it('writes the backend a stream re-announces', async () => {
        const update = await activate('t1', 's', 1, 'active', 'b2');
        assert.strictEqual(update.values.backend, 'b2');
        assert.strictEqual(update.values.transcriberId, 't1');
    });

    it('keeps the backend of a channel already active for the same Transcriber, clears it otherwise', async () => {
        const update = await activate('t1', 's', 1, 'active');
        const sql = update.values.backend.__literal;
        assert.match(sql, /WHEN "streamStatus" = 'active' AND "transcriberId" = 't1' THEN "backend" ELSE NULL END/);
    });

    it('leaves the backend alone on a deactivation', async () => {
        const update = await activate('t1', 's', 1, 'inactive');
        assert.ok(!('backend' in update.values));
    });
});
