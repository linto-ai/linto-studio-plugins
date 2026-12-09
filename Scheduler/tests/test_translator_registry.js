const assert = require('assert');
const path = require('path');
const { describe, it, afterEach } = require('mocha');
const { buildModel, loadBrokerClient, uninstallMocks } = require('./helpers');

const mqttEventsPath = path.resolve(__dirname, '../components/BrokerClient/controllers/MqttEvents.js');

async function load() {
    const calls = { upsert: [], update: [] };
    const model = buildModel({
        Translator: {
            upsert: async (values) => { calls.upsert.push(values); return []; },
            update: async (values, opts) => { calls.update.push({ values, where: opts.where }); return [1, []]; },
        },
    });
    const loaded = await loadBrokerClient({ model });
    delete require.cache[mqttEventsPath];
    await require(mqttEventsPath).call(loaded.instance);
    return { ...loaded, calls };
}

function emitStatus(instance, name, body) {
    instance.client.emit('message', `translator/out/${name}/status`, Buffer.from(body));
    return new Promise((resolve) => setImmediate(resolve));
}

describe('Translator registry', () => {
    afterEach(() => { uninstallMocks(); delete require.cache[mqttEventsPath]; });

    it('stores the announced type, languages and capacity', async () => {
        const { instance, calls } = await load();
        await emitStatus(instance, 'gemma-l40s', JSON.stringify({
            name: 'gemma-l40s', type: 'gemma', languages: ['en', 'fr'], capacity: 16, online: true,
        }));
        assert.deepStrictEqual(calls.upsert, [{
            name: 'gemma-l40s', type: 'gemma', languages: ['en', 'fr'], capacity: 16, online: true,
        }]);
    });

    it('defaults the type to the name for a translator that announces none', async () => {
        const { instance, calls } = await load();
        await emitStatus(instance, 'gemma', JSON.stringify({ name: 'gemma', languages: ['en'], online: true }));
        assert.deepStrictEqual(calls.upsert, [{ name: 'gemma', type: 'gemma', languages: ['en'], capacity: null, online: true }]);
    });

    it('marks an instance offline without emptying its languages nor its type', async () => {
        const { instance, calls } = await load();
        await emitStatus(instance, 'gemma', JSON.stringify({ name: 'gemma', languages: [], online: false }));
        assert.deepStrictEqual(calls.update, [{ values: { online: false }, where: { name: 'gemma' } }]);
        assert.strictEqual(calls.upsert.length, 0);
    });

    for (const [label, body] of [
        ['an online status without languages', { name: 'gemma', online: true }],
        ['a status without name', { languages: ['en'], online: true }],
        ['an offline status without name', { online: false }],
        ['a capacity of zero', { name: 'gemma', languages: ['en'], capacity: 0, online: true }],
        ['a non-integer capacity', { name: 'gemma', languages: ['en'], capacity: '4', online: true }],
        ['an empty type', { name: 'gemma', type: '', languages: ['en'], online: true }],
        ['languages that are not strings', { name: 'gemma', languages: [{ code: 'en' }], online: true }],
        ['a JSON string', 'gemma'],
    ]) {
        it(`ignores ${label} and keeps running`, async () => {
            const { instance, calls, logs } = await load();
            await emitStatus(instance, 'gemma', JSON.stringify(body));
            assert.deepStrictEqual(calls, { upsert: [], update: [] });
            assert.ok(logs.some((l) => l.level === 'warn' && /malformed translator status/.test(l.msg)));
        });
    }

    it('does not reject on the retained status that used to crash the Scheduler at start', async () => {
        const { instance, calls } = await load();
        await instance.registerTranslator({ name: 'gemma', online: true });
        assert.strictEqual(calls.upsert.length, 0);
    });
});
