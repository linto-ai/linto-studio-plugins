const assert = require('assert');
const { describe, it } = require('mocha');
const { buildModel, loadBrokerClient, uninstallMocks } = require('./helpers');

// A session the Scheduler ends (autoEnd, a bot leaving an empty meeting, an
// owed notice resumed) is deleted by Studio once stored: its bots are stopped
// first, while their rows still route the stop (linto-studio-plugins#46).
describe('BrokerClient session end stops the session bots', () => {
    function modelWithBots(rows, extra = {}) {
        const findAllArgs = [];
        const model = buildModel({
            Bot: {
                findAll: async (opts) => {
                    findAllArgs.push(opts);
                    const ids = opts.include[0].where.sessionId;
                    return [...rows.values()].filter(r => ids.includes(r.channel.sessionId)).map(r => ({ id: r.id }));
                },
                findByPk: async (id) => rows.get(id) || null,
                destroy: async ({ where }) => { const had = rows.delete(where.id); return had ? 1 : 0; },
            },
            Channel: { count: async () => 0, update: async () => [0, []] },
            ...extra,
        });
        return { model, findAllArgs };
    }

    it('autoEnd stops the bots of the ended sessions before publishing sessions/ended', async () => {
        const rows = new Map([
            [7, { id: 7, botservice: 'bs-a', channel: { id: 70, sessionId: 'sess-1' } }],
            [8, { id: 8, botservice: 'bs-b', channel: { id: 80, sessionId: 'sess-other' } }],
        ]);
        const { model } = modelWithBots(rows, {
            Session: {
                findAll: async () => [{ id: 'sess-1', status: 'ready' }],
                update: async () => [1, [{ id: 'sess-1', organizationId: 'org-1' }]],
            },
        });
        const { instance, mqttPublishes } = await loadBrokerClient({ model });
        try {
            await instance.autoEnd();
        } finally {
            uninstallMocks();
        }
        const topics = mqttPublishes.map(p => p.topic);
        const stopAt = topics.indexOf('botservice/in/bs-a/stopbot');
        assert.ok(stopAt >= 0, `stopbot routed to the owner: ${topics.join(', ')}`);
        assert.deepStrictEqual(mqttPublishes[stopAt].payload, { sessionId: 'sess-1', channelId: 70 });
        assert.ok(stopAt < topics.indexOf('system/out/sessions/ended'));
        assert.ok(!topics.includes('botservice/in/bs-b/stopbot'), 'a bot of another session is left alone');
        assert.ok(!rows.has(7) && rows.has(8));
    });

    it('a bot leaving an empty meeting ends its session and stops the bots of its other channels', async () => {
        const rows = new Map([
            [7, { id: 7, botservice: 'bs-a', channel: { id: 70, sessionId: 'sess-1' } }],
            [9, { id: 9, botservice: 'bs-b', channel: { id: 71, sessionId: 'sess-1' } }],
        ]);
        const { model } = modelWithBots(rows, {
            Session: {
                findByPk: async () => ({ id: 'sess-1', status: 'active', organizationId: 'org-1' }),
                update: async () => [1, [{ id: 'sess-1', organizationId: 'org-1' }]],
            },
        });
        const { instance, mqttPublishes } = await loadBrokerClient({ model });
        try {
            await instance.stopBot(7, { endSession: true });
        } finally {
            uninstallMocks();
        }
        const stops = mqttPublishes.filter(p => /^botservice\/in\/.+\/stopbot$/.test(p.topic));
        assert.deepStrictEqual(stops.map(p => p.topic), ['botservice/in/bs-a/stopbot', 'botservice/in/bs-b/stopbot']);
        assert.strictEqual(rows.size, 0);
        assert.ok(mqttPublishes.some(p => p.topic === 'system/out/sessions/ended'));
    });

    it('a failed bot lookup does not hold the end back', async () => {
        const { model } = modelWithBots(new Map(), {
            Session: {
                findAll: async () => [{ id: 'sess-1', status: 'ready' }],
                update: async () => [1, [{ id: 'sess-1', organizationId: 'org-1' }]],
            },
        });
        model.Bot.findAll = async () => { throw new Error('db down'); };
        const { instance, mqttPublishes, logs } = await loadBrokerClient({ model });
        try {
            await instance.autoEnd();
        } finally {
            uninstallMocks();
        }
        assert.ok(mqttPublishes.some(p => p.topic === 'system/out/sessions/ended'));
        assert.ok(logs.some(l => l.level === 'error' && /bots of ending session/.test(l.msg)));
    });
});
