// node hotwords/bench/record-phonemes.js > tests/fixtures/hotwords/phonemes.json (run where espeak-ng is installed)
const fs = require('fs');
const path = require('path');
const { EspeakPhonetizer } = require('../phonetizer');
const { tokenize } = require('../tokenize');
const { loadLexicon } = require('../languages');
const { segments, partials, withErrors } = require('./simulate');

const fixtures = path.join(__dirname, '../../tests/fixtures/hotwords');
const cases = JSON.parse(fs.readFileSync(path.join(fixtures, 'cases.json'), 'utf8'));
const terms = [...new Set([...cases.terms, ...fs.readFileSync(path.join(__dirname, 'terms-200.txt'), 'utf8').split('\n').filter(Boolean)])];

const texts = { fr: [fs.readFileSync(path.join(fixtures, 'corpus-fr.txt'), 'utf8')], en: [fs.readFileSync(path.join(fixtures, 'corpus-en.txt'), 'utf8')] };
for (const c of cases.fr) texts.fr.push(c.text, c.expected);
for (const c of cases.en) texts.en.push(c.text, c.expected);
for (const c of cases.guards) texts[c.lang.slice(0, 2)].push(c.text);
for (const language of ['fr', 'en']) {
    for (const segment of withErrors(segments(texts[language][0]), cases[language].map((k) => k.text), 60)) texts[language].push(...partials(segment));
}

const voices = { fr: 'fr', en: 'en-us' };

(async () => {
    const phonetizer = new EspeakPhonetizer({ logger: console, cacheSize: 1e6 });
    const out = {};
    for (const [language, voice] of Object.entries(voices)) {
        const fixed = loadLexicon(language).fixed;
        const words = new Set();
        for (const text of [...texts[language], ...terms]) {
            for (const token of tokenize(text, language)) if (!fixed[token.word]) words.add(token.word);
        }
        const sorted = [...words].sort();
        await phonetizer.ensure(voice, sorted);
        out[voice] = {};
        for (const word of sorted) {
            const entry = phonetizer.cache.get(`${voice}\u0000${word}`);
            if (entry === undefined) throw new Error(`no answer for ${voice} ${word}`);
            out[voice][word] = entry ? entry.ipa : null;
        }
    }
    phonetizer.close();
    process.stdout.write(`${JSON.stringify(out, null, 0).replace(/","/g, '",\n"')}\n`);
})();
