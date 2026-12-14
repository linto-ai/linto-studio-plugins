const assert = require('assert');
const { spawn, spawnSync } = require('child_process');
const { EventEmitter } = require('events');
const { PassThrough, Writable } = require('stream');
const readline = require('readline');
const { EspeakPhonetizer, SENTINEL } = require('../hotwords/phonetizer');
const { createHotwordCorrector } = require('../hotwords');
const { tokenize } = require('../hotwords/tokenize');
const { cases, corpus, terms200, quietLogger } = require('./helpers/hotwords_fixtures');

function fakeSpawn(answer) {
    const children = [];
    const spawnFn = () => {
        const child = new EventEmitter();
        child.pid = 1000 + children.length;
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.killed = false;
        let buffer = '';
        let hung = false;
        child.stdin = new Writable({
            write(chunk, encoding, done) {
                buffer += chunk;
                let newline;
                while ((newline = buffer.indexOf('\n')) >= 0) {
                    const line = buffer.slice(0, newline);
                    buffer = buffer.slice(newline + 1);
                    const out = hung ? null : line === SENTINEL ? ['ˌikskˈy'] : answer(line, children.length);
                    if (out === 'hang') hung = true;
                    else if (out === 'crash') setImmediate(() => child.emit('exit', 1, null));
                    else if (Array.isArray(out)) for (const l of out) child.stdout.write(`${l}\n`);
                }
                done();
            },
        });
        child.kill = () => {
            child.killed = true;
            setImmediate(() => child.emit('exit', null, 'SIGKILL'));
        };
        children.push(child);
        return child;
    };
    return { spawnFn, children };
}

const ipa = (word) => `ipa-${word}`;

describe('hotwords: phonetizer protocol', function () {
    it('pairs every answer with its word across pipelined batches', async function () {
        const { spawnFn } = fakeSpawn((line) => [ipa(line)]);
        const p = new EspeakPhonetizer({ spawn: spawnFn, batchSize: 7 });
        const words = Array.from({ length: 500 }, (_, i) => `mot${i}`);
        await Promise.all([p.ensure('fr', words.slice(0, 250)), p.ensure('fr', words.slice(200))]);
        for (const w of words) assert.strictEqual(p.lookup('fr', w).ipa, ipa(w));
        p.close();
    });

    it('drops a batch that answers one line too many or too few, then isolates the culprit', async function () {
        const { spawnFn } = fakeSpawn((line) => (line === 'deux' ? ['a', 'b'] : line === 'zero' ? [] : [ipa(line)]));
        const logger = quietLogger();
        const p = new EspeakPhonetizer({ spawn: spawnFn, logger });
        await p.ensure('fr', ['un', 'deux', 'trois']);
        assert.strictEqual(p.lookup('fr', 'un'), undefined);
        await p.ensure('fr', ['un', 'deux', 'trois']);
        assert.strictEqual(p.lookup('fr', 'un').ipa, ipa('un'));
        assert.strictEqual(p.lookup('fr', 'trois').ipa, ipa('trois'));
        assert.strictEqual(p.lookup('fr', 'deux'), null);
        await p.ensure('fr', ['zero', 'quatre']);
        assert.strictEqual(p.lookup('fr', 'quatre'), undefined);
        await p.ensure('fr', ['zero', 'quatre']);
        assert.strictEqual(p.lookup('fr', 'zero'), null);
        assert.strictEqual(p.lookup('fr', 'quatre').ipa, ipa('quatre'));
        assert.ok(logger.messages.some((m) => /batch dropped/.test(m)));
        p.close();
    });

    it('refuses what is not a single word without asking espeak-ng', async function () {
        const asked = [];
        const { spawnFn } = fakeSpawn((line) => { asked.push(line); return [ipa(line)]; });
        const p = new EspeakPhonetizer({ spawn: spawnFn });
        const bad = ['', 'a.b', 'deux mots', 'a\nb', '12345678', SENTINEL, 'x'.repeat(60), "l'"];
        await p.ensure('fr', bad);
        for (const w of bad) assert.strictEqual(p.lookup('fr', w), null, JSON.stringify(w));
        assert.deepStrictEqual(asked, []);
        p.close();
    });

    it('kills a process that stops answering and starts a new one', async function () {
        const { spawnFn, children } = fakeSpawn((line, generation) => (line === 'bloque' && generation === 1 ? 'hang' : [ipa(line)]));
        const p = new EspeakPhonetizer({ spawn: spawnFn, responseTimeoutMs: 50, minBackoffMs: 10, logger: quietLogger() });
        const started = Date.now();
        await p.ensure('fr', ['bloque']);
        assert.ok(Date.now() - started < 1000);
        assert.strictEqual(p.lookup('fr', 'bloque'), undefined);
        assert.strictEqual(children[0].killed, true);
        await new Promise((resolve) => setTimeout(resolve, 20));
        await p.ensure('fr', ['bloque', 'autre']);
        assert.strictEqual(children.length, 2);
        assert.strictEqual(p.lookup('fr', 'bloque').ipa, ipa('bloque'));
        assert.strictEqual(p.lookup('fr', 'autre').ipa, ipa('autre'));
        p.close();
    });

    it('backs off after a crash and answers nothing in the meantime', async function () {
        const { spawnFn, children } = fakeSpawn((line) => (line === 'boum' ? 'crash' : [ipa(line)]));
        const p = new EspeakPhonetizer({ spawn: spawnFn, minBackoffMs: 200, logger: quietLogger() });
        await p.ensure('fr', ['boum']);
        const started = Date.now();
        await p.ensure('fr', ['calme']);
        assert.ok(Date.now() - started < 50);
        assert.strictEqual(p.lookup('fr', 'calme'), undefined);
        assert.strictEqual(children.length, 1);
        await new Promise((resolve) => setTimeout(resolve, 220));
        await p.ensure('fr', ['calme']);
        assert.strictEqual(p.lookup('fr', 'calme').ipa, ipa('calme'));
        p.close();
    });

    it('lets the corrector return the text unchanged when espeak-ng is missing', async function () {
        const logger = quietLogger();
        const phonetizer = new EspeakPhonetizer({ binary: '/nonexistent/espeak-ng', logger });
        const c = createHotwordCorrector({ terms: ['Linagora'], languages: ['fr-FR'], phonetizer, logger, waitMs: 50 });
        assert.strictEqual(await c.ready, false);
        const started = Date.now();
        assert.deepStrictEqual(await c.correct('chez lina gora', 'fr-FR'), { text: 'chez lina gora', substitutions: [], complete: false });
        assert.ok(Date.now() - started < 200);
        assert.ok(logger.messages.some((m) => /unavailable/.test(m)));
        phonetizer.close();
    });
});

const hasEspeak = (() => {
    try {
        return spawnSync('espeak-ng', ['--version']).status === 0;
    } catch (err) {
        return false;
    }
})();

describe('hotwords: espeak-ng', function () {
    this.timeout(120000);

    before(function () {
        if (!hasEspeak) {
            console.log('      espeak-ng is not installed here: the tests that need the real binary are skipped');
            this.skip();
        }
    });

    function reference(voice, words) {
        return new Promise((resolve, reject) => {
            const child = spawn('espeak-ng', ['-q', '--ipa', '-b', '1', '-s', '449', '-v', voice]);
            const lines = readline.createInterface({ input: child.stdout });
            const out = new Map();
            let i = 0;
            let current = [];
            let sentinel = null;
            lines.on('line', (line) => {
                line = line.trim();
                if (sentinel === null) {
                    sentinel = line;
                    child.stdin.write(`${words[0]}\n${SENTINEL}\n`);
                    return;
                }
                if (line !== sentinel) {
                    current.push(line);
                    return;
                }
                if (current.length !== 1) return reject(new Error(`${words[i]} gave ${current.length} lines`));
                out.set(words[i], current[0]);
                current = [];
                if (++i === words.length) {
                    child.kill();
                    resolve(out);
                } else child.stdin.write(`${words[i]}\n${SENTINEL}\n`);
            });
            child.stdin.write(`${SENTINEL}\n`);
        });
    }

    for (const [series, voice] of [['fr', 'fr'], ['en', 'en-us']]) {
        it(`answers every distinct ${series} corpus word with its own phonemes`, async function () {
            const words = [...new Set([...tokenize(corpus[series], series), ...terms200.flatMap((t) => tokenize(t, series))]
                .filter((t) => !t.elision).map((t) => t.word))];
            const shuffled = [...words].sort(() => Math.random() - 0.5);
            const p = new EspeakPhonetizer({ logger: quietLogger() });
            await Promise.all([0, 1, 2, 3].map((k) => p.ensure(voice, shuffled.filter((_, i) => i % 4 === k))));
            const expected = await reference(voice, words);
            for (const w of words) assert.strictEqual(p.lookup(voice, w).ipa, expected.get(w), w);
            assert.ok(words.length > 1000);
            p.close();
        });
    }

    it('gives the recorded phonemes of the test table', async function () {
        const { phonemes } = require('./helpers/hotwords_fixtures');
        const p = new EspeakPhonetizer({ logger: quietLogger(), cacheSize: 1e5 });
        const drift = [];
        for (const [voice, table] of Object.entries(phonemes)) {
            await p.ensure(voice, Object.keys(table));
            for (const [word, recorded] of Object.entries(table)) {
                const entry = p.lookup(voice, word);
                if ((entry ? entry.ipa : entry) !== recorded) drift.push(`${voice} ${word}: ${recorded} / ${entry && entry.ipa}`);
            }
        }
        p.close();
        assert.ok(drift.length <= 5, `espeak-ng answers differ from the recorded table, re-record it: ${drift.slice(0, 10).join(', ')}`);
    });

    it('starts a new process after its espeak-ng is killed', async function () {
        const p = new EspeakPhonetizer({ logger: quietLogger(), minBackoffMs: 20 });
        assert.ok(await p.phonetize('fr', 'linagora'));
        const [pid] = p.pids();
        process.kill(pid, 'SIGKILL');
        await new Promise((resolve) => setTimeout(resolve, 100));
        assert.ok(await p.phonetize('fr', 'bizeul'));
        assert.notStrictEqual(p.pids()[0], pid);
        p.close();
    });

    it('kills an espeak-ng that does not answer in time', async function () {
        const p = new EspeakPhonetizer({ logger: quietLogger(), responseTimeoutMs: 100, minBackoffMs: 10 });
        assert.ok(await p.phonetize('fr', 'gora'));
        const [pid] = p.pids();
        process.kill(pid, 'SIGSTOP');
        const started = Date.now();
        await p.ensure('fr', ['voxtral']);
        assert.ok(Date.now() - started < 1000);
        assert.strictEqual(p.lookup('fr', 'voxtral'), undefined);
        await new Promise((resolve) => setTimeout(resolve, 50));
        assert.ok(await p.phonetize('fr', 'voxtral'));
        assert.notStrictEqual(p.pids()[0], pid);
        p.close();
    });

    it('corrects the ticket cases with the real binary', async function () {
        const phonetizer = new EspeakPhonetizer({ logger: quietLogger() });
        const c = createHotwordCorrector({ terms: cases.terms, languages: cases.languages, phonetizer, logger: quietLogger(), waitMs: 2000 });
        await c.ready;
        assert.strictEqual((await c.correct('je travaille chez lina gora', 'fr-FR')).text, 'je travaille chez Linagora');
        assert.strictEqual((await c.correct('Camille Bizzle et Voxtrel', 'fr-FR')).text, 'Camille Bizeul et Voxtral');
        assert.strictEqual((await c.correct('à Ici, les Moulineaux.', 'fr-FR')).text, 'à Issy-les-Moulineaux.');
        assert.strictEqual((await c.correct('take the train into town, Mr Darcy', 'en-US')).text, 'take the train into town, Mr Darcy');
        phonetizer.close();
    });
});
