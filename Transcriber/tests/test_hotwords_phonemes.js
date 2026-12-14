const assert = require('assert');
const { normalize, encode, decode, distance } = require('../hotwords/phonemes');
const { tokenize, words } = require('../hotwords/tokenize');
const { languageOf, voiceOf, loadLexicon } = require('../hotwords/languages');
const LRU = require('../hotwords/lru');

const d = (a, b, threshold) => distance(encode(a), encode(b), threshold);

describe('hotwords: phoneme normalization', function () {
    it('drops stress, length, language switches, spaces and hyphens', function () {
        assert.strictEqual(normalize('(en)twˈeɪk(fr)').join(''), 'tweik');
        assert.strictEqual(normalize('lˈiːnə ɡˈɔːɹə').join(''), 'linəgorə');
        assert.strictEqual(normalize('ˌisi-le-mulinˈo').join(''), 'isilemulino');
    });

    it('keeps a nasal vowel as one symbol', function () {
        assert.deepStrictEqual(normalize('makʁˈɔ̃'), ['m', 'a', 'k', 'r', 'õ']);
        assert.deepStrictEqual(normalize('vɛ̃'), ['v', 'ẽ']);
    });

    it('folds close variants', function () {
        assert.strictEqual(normalize('ɪʊɛæœɔɐɜʌɚɑʁɹrɾʀɡ').join(''), 'iueeøoəəəəarrrrrg');
    });

    it('round-trips through the symbol codes', function () {
        assert.strictEqual(decode(encode('bizˈœl')), 'bizøl');
    });
});

describe('hotwords: weighted distance', function () {
    it('is zero for identical phonemes and symmetric', function () {
        assert.strictEqual(d('linagora', 'linagora'), 0);
        assert.strictEqual(d('bizøl', 'bizəl'), d('bizəl', 'bizøl'));
    });

    it('weighs substitutions by phonetic closeness', function () {
        assert.strictEqual(d('pa', 'ba'), 0.4);
        assert.strictEqual(d('ʃa', 'ʒa'), 0.4);
        assert.strictEqual(d('ja', 'ia'), 0.4);
        assert.strictEqual(d('ma', 'mo'), 0.5);
        assert.strictEqual(d('ma', 'mə'), 0.4);
        assert.strictEqual(d('ma', 'mɑ̃'), 0.3);
        assert.strictEqual(d('ma', 'na'), 1);
    });

    it('weighs insertions and deletions by phoneme class', function () {
        assert.strictEqual(d('lin', 'linə'), 0.4);
        assert.strictEqual(d('ami', 'hami'), 0.3);
        assert.strictEqual(d('lin', 'lina'), 0.7);
        assert.strictEqual(d('lin', 'lint'), 1);
    });

    it('stops early and returns Infinity above the threshold', function () {
        assert.strictEqual(d('kubernetes', 'linagora', 0.75), Infinity);
        assert.strictEqual(d('abcdefgh', 'a', 1), Infinity);
        assert.strictEqual(d('pa', 'ba', 0.4), 0.4);
        assert.strictEqual(d('pa', 'ba', 0.39), Infinity);
    });

    it('matches a window inside a larger buffer', function () {
        const buffer = encode('xxlinagora');
        assert.strictEqual(distance(buffer, encode('linagora'), 1, 2, buffer.length), 0);
    });
});

describe('hotwords: tokenization', function () {
    it('splits words and keeps hyphens and apostrophes inside a word', function () {
        assert.deepStrictEqual(tokenize("Issy-les-Moulineaux, aujourd'hui", 'fr').map((t) => t.word), ['issy-les-moulineaux', "aujourd'hui"]);
        assert.deepStrictEqual(words("don't stop"), ["don't", 'stop']);
    });

    it('splits French elisions off', function () {
        const tokens = tokenize("l'Issy qu’il jusqu'à", 'fr');
        assert.deepStrictEqual(tokens.map((t) => t.text), ["l'", 'Issy', 'qu’', 'il', "jusqu'", 'à']);
        assert.deepStrictEqual(tokens.map((t) => t.word), ["l'", 'issy', "qu'", 'il', "jusqu'", 'à']);
        assert.deepStrictEqual(tokenize("l'Issy", 'en').map((t) => t.word), ["l'issy"]);
    });

    it('records character offsets', function () {
        const text = "Ici, les  Moulineaux";
        for (const t of tokenize(text, 'fr')) assert.strictEqual(text.slice(t.start, t.end), t.text);
    });

    it('starts a phrase after . ! ? ; : but not after a comma', function () {
        const phrases = tokenize('a, b. c! d? e; f: g … h', 'fr').map((t) => t.phrase);
        assert.deepStrictEqual(phrases, [0, 0, 1, 2, 3, 4, 5, 6]);
    });
});

describe('hotwords: languages', function () {
    it('maps LinTO language codes to espeak-ng voices', function () {
        assert.strictEqual(voiceOf('fr-FR'), 'fr');
        assert.strictEqual(voiceOf('en-US'), 'en-us');
        assert.strictEqual(voiceOf('en-GB'), 'en-gb');
        assert.strictEqual(voiceOf('en'), 'en-us');
        assert.strictEqual(voiceOf('de-DE'), 'de');
        assert.strictEqual(languageOf('fr-FR'), 'fr');
    });

    it('loads the French and English lists and nothing for other languages', function () {
        const fr = loadLexicon('fr');
        assert.ok(fr.common.size > 45000);
        assert.ok(fr.common.has('marron'));
        assert.ok(fr.functionWords.has('le'));
        assert.ok(loadLexicon('en').common.has('take'));
        assert.strictEqual(loadLexicon('de'), null);
        assert.strictEqual(loadLexicon('../fr'), null);
    });
});

describe('hotwords: LRU', function () {
    it('evicts the least recently used entry', function () {
        const lru = new LRU(2);
        lru.set('a', 1);
        lru.set('b', 2);
        lru.get('a');
        lru.set('c', 3);
        assert.strictEqual(lru.get('b'), undefined);
        assert.strictEqual(lru.get('a'), 1);
        assert.strictEqual(lru.get('c'), 3);
        lru.set('n', null);
        assert.strictEqual(lru.get('n'), null);
    });
});
