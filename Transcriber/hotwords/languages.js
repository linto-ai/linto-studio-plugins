const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, 'data');

const VOICES = { 'en': 'en-us', 'en-us': 'en-us', 'en-gb': 'en-gb' };

const FIXED_PHONEMES = {
    fr: {
        "l'": 'l', "d'": 'd', "j'": 'ʒ', "m'": 'm', "n'": 'n', "s'": 's', "t'": 't', "c'": 's',
        "qu'": 'k', "jusqu'": 'ʒysk', "lorsqu'": 'lɔʁsk', "puisqu'": 'pɥisk', "quoiqu'": 'kwak', "presqu'": 'pʁɛsk',
    },
};

function languageOf(code) {
    if (!code || typeof code !== 'string') return null;
    return code.toLowerCase().split(/[-_]/)[0] || null;
}

function voiceOf(code) {
    const lower = code.toLowerCase().replace('_', '-');
    if (VOICES[lower]) return VOICES[lower];
    const language = languageOf(lower);
    return VOICES[language] || language;
}

function readList(file) {
    return fs.readFileSync(file, 'utf8').split('\n').map((line) => line.trim().normalize('NFC')).filter(Boolean);
}

const lexicons = new Map();

function loadLexicon(language, dataDir = DATA_DIR) {
    const cacheKey = `${dataDir}\u0000${language}`;
    if (lexicons.has(cacheKey)) return lexicons.get(cacheKey);
    let lexicon = null;
    const dir = path.join(dataDir, language);
    const commonFile = path.join(dir, 'common-words.txt');
    const functionFile = path.join(dir, 'function-words.txt');
    if (language && /^[a-z]{2,3}$/.test(language) && fs.existsSync(commonFile) && fs.existsSync(functionFile)) {
        lexicon = {
            language,
            common: new Set(readList(commonFile)),
            functionWords: new Set(readList(functionFile)),
            fixed: FIXED_PHONEMES[language] || {},
        };
    }
    lexicons.set(cacheKey, lexicon);
    return lexicon;
}

module.exports = { languageOf, voiceOf, loadLexicon, DATA_DIR };
