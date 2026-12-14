const { HotwordCorrector } = require('./corrector');
const { EspeakPhonetizer, sharedPhonetizer } = require('./phonetizer');
const { words } = require('./tokenize');

const INACTIVE = Object.freeze({
    active: false,
    ready: Promise.resolve(true),
    correctSync: (text) => ({ text, substitutions: [], complete: true }),
    correct: async (text) => ({ text, substitutions: [], complete: true }),
    release: () => {},
    dispose: () => {},
});

function createHotwordCorrector({ terms, languages = [], phonetizer, logger, ...options } = {}) {
    if (!Array.isArray(terms) || !terms.some((term) => typeof term === 'string' && words(term).length)) return INACTIVE;
    const log = logger || require('../logger');
    return new HotwordCorrector({
        terms,
        languages: Array.isArray(languages) ? languages : [],
        phonetizer: phonetizer || sharedPhonetizer({ logger: log }),
        logger: log,
        ...options,
    });
}

module.exports = { createHotwordCorrector, EspeakPhonetizer, sharedPhonetizer };
