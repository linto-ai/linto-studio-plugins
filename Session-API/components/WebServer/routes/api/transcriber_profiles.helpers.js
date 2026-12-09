// Pure transcriber-profile helpers (validation, secret crypto/obfuscation,
// profile extension). Extracted from transcriber_profiles.js so they can be
// unit-tested directly against the SAME code the route runs — re-implementing
// them in the test would let the route drift without the suite noticing.
//
// These helpers depend only on live-srt-lib (Security) and language-tags; no
// Model / multer / Express, so they load cleanly in a plain mocha context.
const { Security } = require("live-srt-lib");
const tags = require('language-tags');

function isValidLocale(locale) {
    return tags.check(locale);
}

const validateTranscriberProfile = (body, update = false) => {
    const config = body.config;
    if (!config) {
        return { error: 'TranscriberProfile object is missing', status: 400 };
    }
    if (!config.type || !config.name || !config.description || !config.languages || !config.languages.length) {
        return { error: 'TranscriberProfile object is missing required properties', status: 400 };
    }
    if (config.type === 'linto' && (!config.languages.every(lang => lang.candidate && lang.endpoint))) {
        return { error: 'Invalid Linto TranscriberProfile endpoint or languages', status: 400 };
    }
    if (config.type === 'microsoft' && (!config.languages.every(lang => isValidLocale(lang.candidate)) || !config.region || (!config.key && !update))) {
        return { error: 'Invalid Microsoft TranscriberProfile languages, region, or key', status: 400 };
    }
    if (config.type === 'amazon' && (!config.languages.every(lang => isValidLocale(lang.candidate)) || !config.region || !config.trustAnchorArn || !config.profileArn || !config.roleArn)) {
        // certificate and privateKey will be validated in the route handler after file upload
        return;
    }
    if (config.type === 'google' && (!config.languages.every(lang => isValidLocale(lang.candidate)) || (!config.credentials && !update))) {
        return { error: 'Invalid Google TranscriberProfile languages or missing credentials', status: 400 };
    }
    if (config.type === 'openai_streaming') {
        if (!config.endpoint || !config.model) {
            return { error: 'OpenAI Streaming profiles require endpoint and model', status: 400 };
        }
        if (config.protocol && !['vllm', 'openai'].includes(config.protocol)) {
            return { error: 'Invalid protocol. Must be "vllm" or "openai"', status: 400 };
        }
    }
    if (config.type === 'voxstral' && !config.endpoint) {
        return { error: 'Voxstral profiles require an endpoint', status: 400 };
    }
    if (config.languages.some(lang => typeof lang !== 'object')) {
        return { error: 'Invalid TranscriberProfile languages', status: 400 };
    }
    if (config.languages.some(lang => typeof lang.candidate !== 'string' || (lang.endpoint !== undefined && typeof lang.endpoint !== 'string'))) {
        return { error: 'Invalid TranscriberProfile language properties', status: 400 };
    }
};

const BACKEND_TYPES = ['voxstral', 'openai_streaming', 'fake'];
const BACKEND_KEYS = ['name', 'endpoint', 'capacity', 'model', 'type'];
const BACKEND_NAME = /^[A-Za-z0-9._-]{1,64}$/;

const validateBackends = (config) => {
    const backends = config.backends;
    const invalid = (error) => ({ error, status: 400 });
    if (backends === undefined || backends === null) return;
    if (!Array.isArray(backends)) return invalid('config.backends must be an array');
    if (backends.length === 0) return;
    if (!BACKEND_TYPES.includes(config.type)) {
        return invalid(`config.backends is not supported for type "${config.type}" (supported: ${BACKEND_TYPES.join(', ')})`);
    }
    const names = new Set();
    for (const [i, entry] of backends.entries()) {
        let label = `config.backends[${i}]`;
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return invalid(`${label} must be an object`);
        if (typeof entry.name !== 'string' || !BACKEND_NAME.test(entry.name)) {
            return invalid(`${label}: name is required and must match [A-Za-z0-9._-]{1,64}`);
        }
        label = `${label} "${entry.name}"`;
        const unknown = Object.keys(entry).filter(key => !BACKEND_KEYS.includes(key));
        if (unknown.length) return invalid(`${label}: unknown key ${unknown.join(', ')} (allowed: ${BACKEND_KEYS.join(', ')})`);
        if (names.has(entry.name)) return invalid(`${label}: duplicate name`);
        names.add(entry.name);
        if (typeof entry.endpoint !== 'string' || !entry.endpoint) return invalid(`${label}: endpoint is required`);
        if ('capacity' in entry && !(Number.isInteger(entry.capacity) && entry.capacity >= 1)) {
            return invalid(`${label}: capacity must be an integer >= 1`);
        }
        if ('model' in entry && typeof entry.model !== 'string') return invalid(`${label}: model must be a string`);
        if ('type' in entry && entry.type !== config.type) return invalid(`${label}: type must be "${config.type}"`);
    }
};

const bundleAmazonCredentials = (certificate, privateKey, passphrase) => {
    // Bundle certificate, private key, and passphrase into a JSON string
    const bundle = JSON.stringify({
        certificate: certificate.toString('utf-8'),
        privateKey: privateKey.toString('utf-8'),
        passphrase: passphrase || ''
    });
    return new Security().encrypt(bundle);
};

const cryptTranscriberProfileKey = (body) => {
    if (body.config.key) {
        body.config.key = new Security().encrypt(body.config.key);
    }
    if (body.config.credentials) {
        body.config.credentials = new Security().encrypt(body.config.credentials);
    }
    if (body.config.apiKey) {
        body.config.apiKey = new Security().encrypt(body.config.apiKey);
    }

    return body;
};

const obfuscateTranscriberProfileKey = (transcriberProfile) => {
    if (transcriberProfile.config.key) {
        transcriberProfile.config.key = "Secret key is hidden";
    }
    if (transcriberProfile.config.credentials) {
        transcriberProfile.config.credentials = "Secret credentials are hidden";
    }
    if (transcriberProfile.config.apiKey) {
        transcriberProfile.config.apiKey = "Secret key is hidden";
    }
    return transcriberProfile;
};

const injectExternalTranslations = (profile, onlineTranslators) => {
    const config = profile.config;

    // discrete: from stored profile config (legacy string array, object array, or already-expanded object)
    const stored = config.availableTranslations || [];
    let discreteLangs;
    if (Array.isArray(stored)) {
        discreteLangs = stored.map(entry => typeof entry === 'string' ? entry : entry.target);
    } else {
        // Already in {discrete, external} format (saved back from frontend)
        discreteLangs = stored.discrete || [];
    }
    config.availableTranslations = {
        discrete: discreteLangs,
        external: groupTranslators(onlineTranslators, config.externalTranslator)
    };

    return profile;
};

// One entry per translator type, restricted to the instances the profile pins (by type or by name).
const groupTranslators = (translators, pin) => {
    const groups = new Map();
    for (const translator of [...translators].sort((a, b) => a.name.localeCompare(b.name))) {
        const type = translator.type || translator.name;
        if (pin && translator.name !== pin && type !== pin) continue;
        const languages = groups.get(type) || [];
        groups.set(type, languages.concat((translator.languages || []).filter(lang => !languages.includes(lang))));
    }
    return [...groups].map(([translator, languages]) => ({ translator, languages }));
};

const validateExternalTranslator = (config) => {
    const pin = config.externalTranslator;
    if (pin != null && (typeof pin !== 'string' || !pin.trim() || pin.length > 255)) {
        return { error: 'externalTranslator must be the type or the name of a translator', status: 400 };
    }
};

const extendTranscriberProfile = (body) => {
    const config = body.config;
    const translationEnv = process.env[`ASR_AVAILABLE_TRANSLATIONS_${config.type.toUpperCase()}`];
    if ('availableTranslations' in config) {
        if (!Array.isArray(config.availableTranslations) && config.availableTranslations.discrete) {
            // Frontend sent back expanded {discrete, external} format — convert to internal array
            body.config.availableTranslations = config.availableTranslations.discrete.map(lang => ({ target: lang.trim(), mode: 'discrete' }));
        } else if (Array.isArray(config.availableTranslations) && config.availableTranslations.length > 0 && typeof config.availableTranslations[0] === 'string') {
            // Legacy string array
            body.config.availableTranslations = config.availableTranslations.map(lang => ({ target: lang.trim(), mode: 'discrete' }));
        }
        // else keep as-is (already object format or empty)
    }
    else if (translationEnv) {
        body.config.availableTranslations = translationEnv.split(',').map(lang => ({ target: lang.trim(), mode: 'discrete' }));
    }
    else {
        body.config.availableTranslations = [];
    }

    const diarizationEnv = process.env[`ASR_HAS_DIARIZATION_${config.type.toUpperCase()}`];
    if (diarizationEnv) {
        body.config.hasDiarization = diarizationEnv.toUpperCase() == 'TRUE';
    }
    else if (config.type === 'google') {
        // Google profiles are fully self-contained: the diarization capability is
        // carried in the profile itself (no deployment env var required).
        body.config.hasDiarization = config.hasDiarization === true;
    }
    else {
        body.config.hasDiarization = false;
    }

    return body;
};

module.exports = {
    isValidLocale,
    validateTranscriberProfile,
    validateBackends,
    bundleAmazonCredentials,
    cryptTranscriberProfileKey,
    obfuscateTranscriberProfileKey,
    injectExternalTranslations,
    extendTranscriberProfile,
    validateExternalTranslator,
};
