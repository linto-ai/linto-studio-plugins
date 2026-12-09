const assert = require('assert');
const { describe, it, afterEach } = require('mocha');
const { buildModel, loadBrokerClient, uninstallMocks } = require('./helpers');

const LANGS = ['en', 'fr', 'de'];

function translator(name, extra = {}) {
    return { name, type: 'gemma', languages: LANGS, capacity: null, online: true, ...extra };
}

function external(target, name) {
    return { target, mode: 'external', translator: name };
}

function channel(id, translations, extra = {}) {
    return { id, sessionId: 's', streamStatus: 'active', transcriberId: 't1', backend: null, translations, ...extra };
}

// Channels as rows and translators as a table. The load query is answered
// from the rows as the SQL does: external entries of the active channels, the
// requesting one excepted.
async function load(rows, translators, config = {}) {
    const matches = (row, where) => Object.entries(where).every(([k, v]) => row[k] === v);
    const queries = [];
    const writes = [];
    const model = buildModel({
        Channel: {
            findOne: async ({ where }) => {
                const row = rows.find(r => matches(r, where));
                return row ? { ...row, transcriberProfile: { config: { type: 'fake', ...config } } } : null;
            },
            count: async ({ where }) => {
                const counts = {};
                for (const r of rows) if (r.streamStatus === 'active' && r.backend) counts[r.backend] = (counts[r.backend] || 0) + 1;
                return Object.entries(counts).map(([backend, count]) => ({ backend, count: String(count) }));
            },
            update: async (values, { where }) => {
                writes.push(values);
                const hit = rows.filter(r => matches(r, where));
                hit.forEach(r => Object.assign(r, values));
                return [hit.length];
            },
        },
        Translator: { findAll: async () => translators },
    });
    model.Sequelize = { QueryTypes: { SELECT: 'SELECT' } };
    model.sequelize.query = async (sql, { replacements }) => {
        queries.push(sql);
        const counts = {};
        for (const r of rows) {
            if (r.streamStatus !== 'active' || (r.id === replacements.channelId && r.sessionId === replacements.sessionId)) continue;
            for (const t of r.translations || []) {
                if (t.mode === 'external') counts[t.translator] = (counts[t.translator] || 0) + 1;
            }
        }
        return Object.entries(counts).map(([name, n]) => ({ name, load: String(n) }));
    };
    const loaded = await loadBrokerClient({ model });
    const client = loaded.instance;
    const ask = async (id) => {
        await client.assignRouting('t1', 's', id, `tok${id}`);
        return loaded.mqttPublishes[loaded.mqttPublishes.length - 1].payload;
    };
    return { client, ask, rows, queries, writes, publishes: loaded.mqttPublishes };
}

const stamps = (payload) => payload.translations.map(t => t.translator);

describe('BrokerClient.assignRouting() and the translators of a channel', () => {
    afterEach(() => uninstallMocks());

    it('gives two channels starting one after the other two different instances', async () => {
        const rows = [channel(1, [external('fr', 'gemma-a')]), channel(2, [external('fr', 'gemma-a')], { streamStatus: 'inactive' })];
        const { ask } = await load(rows, [translator('gemma-a'), translator('gemma-b')]);
        assert.deepStrictEqual(stamps(await ask(1)), ['gemma-a']);
        rows[1].streamStatus = 'active';
        const reply = await ask(2);
        assert.deepStrictEqual(reply, { sessionId: 's', channelId: 2, token: 'tok2', direct: true, translations: [external('fr', 'gemma-b')] });
        assert.deepStrictEqual(rows.map(r => r.translations[0].translator), ['gemma-a', 'gemma-b']);
    });

    it('picks the lowest load / capacity when every candidate declares a capacity', async () => {
        const busy = [1, 2, 3].map(id => channel(id, [external('fr', 'small')]))
            .concat([4, 5, 6, 7].map(id => channel(id, [external('fr', 'big')])));
        const rows = [...busy, channel(9, [external('fr', 'small')])];
        const { ask } = await load(rows, [translator('big', { capacity: 16 }), translator('small', { capacity: 4 })]);
        assert.deepStrictEqual(stamps(await ask(9)), ['big']);
    });

    it('picks the lowest load when one candidate has no capacity', async () => {
        const rows = [channel(1, [external('fr', 'big')]), channel(9, [external('fr', 'big')])];
        const { ask } = await load(rows, [translator('big', { capacity: 100 }), translator('open')]);
        assert.deepStrictEqual(stamps(await ask(9)), ['open']);
    });

    it('keeps the instance stored while it is not more loaded than the best one', async () => {
        const rows = [channel(1, [external('fr', 'gemma-a')]), channel(9, [external('fr', 'gemma-b')])];
        const { ask } = await load(rows, [translator('gemma-a'), translator('gemma-b'), translator('gemma-c')]);
        assert.deepStrictEqual(stamps(await ask(9)), ['gemma-b'], 'tied with gemma-c: kept');
        assert.deepStrictEqual(stamps(await ask(9)), ['gemma-b'], 'and again: the asking channel is not counted');
        rows.push(channel(2, [external('fr', 'gemma-b')]));
        assert.deepStrictEqual(stamps(await ask(9)), ['gemma-c'], 'more loaded than gemma-c: replaced');
    });

    it('writes nothing when the choice is unchanged', async () => {
        const rows = [channel(9, [external('fr', 'gemma-a')])];
        const { ask, writes } = await load(rows, [translator('gemma-a'), translator('gemma-b')]);
        await ask(9);
        assert.deepStrictEqual(writes, []);
    });

    it('spreads the external translations of one channel', async () => {
        const rows = [channel(9, [external('fr', 'gemma-a'), external('de', 'gemma-a')])];
        const { ask } = await load(rows, [translator('gemma-a'), translator('gemma-b')]);
        assert.deepStrictEqual(stamps(await ask(9)), ['gemma-a', 'gemma-b']);
        assert.deepStrictEqual(stamps(await ask(9)), ['gemma-a', 'gemma-b']);
    });

    it('chooses inside the type of the instance stored, among those covering the language', async () => {
        const rows = [channel(1, [external('fr', 'gemma-a')]), channel(9, [external('fr', 'gemma-a')])];
        const { ask } = await load(rows, [
            translator('gemma-a'),
            translator('gemma-b', { languages: ['en'] }),
            translator('mistral', { type: 'mistral' }),
        ]);
        assert.deepStrictEqual(stamps(await ask(9)), ['gemma-a']);
    });

    it('chooses inside the service pinned by the profile, by type or by name', async () => {
        const translators = [translator('gemma-a'), translator('gemma-b'), translator('m-1', { type: 'mistral' }), translator('m-2', { type: 'mistral' })];
        const busy = () => [channel(1, [external('fr', 'm-1')])];
        let rows = [...busy(), channel(9, [external('fr', 'gemma-a')])];
        let reply = await (await load(rows, translators, { externalTranslator: 'mistral' })).ask(9);
        assert.deepStrictEqual(stamps(reply), ['m-2']);
        uninstallMocks();
        rows = [...busy(), channel(9, [external('fr', 'gemma-a')])];
        reply = await (await load(rows, translators, { externalTranslator: 'm-1' })).ask(9);
        assert.deepStrictEqual(stamps(reply), ['m-1'], 'a pinned name is the only instance, loaded or not');
    });

    it('replaces an instance that is offline or unknown', async () => {
        const rows = [channel(1, [external('fr', 'gemma-a')]), channel(8, [external('fr', 'old')])];
        const translators = [translator('gemma-a', { online: false }), translator('gemma-b'), translator('m-1', { type: 'mistral' })];
        const { ask } = await load([...rows, channel(9, [external('fr', 'gemma-a')])], translators);
        assert.deepStrictEqual(stamps(await ask(9)), ['gemma-b'], 'offline: another instance of its type');
        assert.deepStrictEqual(stamps(await ask(8)), ['m-1'], 'unknown: any translator, the least loaded');
    });

    it('leaves an entry as it is when no candidate is online', async () => {
        const rows = [channel(9, [external('fr', 'gemma-a')])];
        const { ask } = await load(rows, [translator('gemma-a', { online: false }), translator('gemma-b', { online: false })]);
        assert.deepStrictEqual(stamps(await ask(9)), ['gemma-a']);
    });

    it('never touches a discrete translation, and sends none for a channel without external ones', async () => {
        const discrete = { target: 'de', mode: 'discrete' };
        const rows = [channel(9, [discrete, external('fr', 'gemma-a')]), channel(8, [discrete])];
        const { ask, queries } = await load(rows, [translator('gemma-b')]);
        const reply = await ask(9);
        assert.deepStrictEqual(reply.translations, [discrete, external('fr', 'gemma-b')]);
        assert.strictEqual(reply.translations[0], rows[0].translations[0]);
        assert.strictEqual(queries.length, 1);
        assert.deepStrictEqual(await ask(8), { sessionId: 's', channelId: 8, token: 'tok8', direct: true });
        assert.strictEqual(queries.length, 1, 'no load query without an external translation');
    });

    it('sends the translators with a backend, and with a null one', async () => {
        const backends = [{ name: 'b1', endpoint: 'ws://gpu1', capacity: 1 }];
        const rows = [channel(1, [], { backend: 'b1' }), channel(9, [external('fr', 'gone')])];
        const { ask } = await load(rows, [translator('gemma-a')], { backends });
        const reply = await ask(9);
        assert.strictEqual(reply.backend, null);
        assert.deepStrictEqual(stamps(reply), ['gemma-a']);
        assert.strictEqual(rows[1].translations[0].translator, 'gemma-a');
    });

    it('assigns nothing to a Transcriber that no longer runs the channel', async () => {
        const rows = [channel(9, [external('fr', 'gone')], { transcriberId: 't2' })];
        const { client, publishes } = await load(rows, [translator('gemma-a')]);
        await client.assignRouting('t1', 's', 9, 'tok');
        assert.deepStrictEqual(publishes, []);
        assert.strictEqual(rows[0].translations[0].translator, 'gone');
    });
});
