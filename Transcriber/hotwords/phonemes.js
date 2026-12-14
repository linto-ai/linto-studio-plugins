const NASAL = '̃';

const FOLD = {
    'ɪ': 'i', 'ᵻ': 'i', 'ʊ': 'u', 'ɛ': 'e', 'æ': 'e', 'œ': 'ø', 'ɔ': 'o', 'ɒ': 'o',
    'ɐ': 'ə', 'ɜ': 'ə', 'ʌ': 'ə', 'ɚ': 'ə', 'ɝ': 'ə', 'ɑ': 'a',
    'ʁ': 'r', 'ɹ': 'r', 'ɾ': 'r', 'ʀ': 'r', 'ɡ': 'g', 'ɫ': 'l',
};

const VOWELS = new Set('aeiouyøəɨʉɯɤɘɵ'.split(''));
const SCHWA = 'ə';
const PAIRS = [
    ['p', 'b'], ['t', 'd'], ['k', 'g'], ['f', 'v'], ['s', 'z'], ['ʃ', 'ʒ'], ['θ', 'ð'],
    ['j', 'i'], ['w', 'u'], ['ɥ', 'y'],
];
const PAIR_COST = 0.4;
const PAIRED = new Set(PAIRS.flatMap(([a, b]) => [a + b, b + a]));

function normalize(ipa) {
    if (!ipa) return [];
    const text = ipa.replace(/\([^)]*\)/g, '');
    const units = [];
    for (const ch of text) {
        if (ch === NASAL) {
            if (units.length && VOWELS.has(units[units.length - 1])) units[units.length - 1] += NASAL;
            continue;
        }
        if (/[\p{M}\p{Lm}\p{Sk}\s\p{P}]/u.test(ch)) continue;
        units.push(FOLD[ch] || ch);
    }
    return units;
}

function isVowel(symbol) {
    return VOWELS.has(symbol[0]);
}

function substitutionCost(a, b) {
    if (a === b) return 0;
    if (isVowel(a) && isVowel(b)) {
        if (a[0] === b[0]) return 0.3;
        if (a === SCHWA || b === SCHWA) return 0.4;
        return 0.5;
    }
    return PAIRED.has(a + b) ? PAIR_COST : 1;
}

function indelCost(a) {
    if (a === SCHWA) return 0.4;
    if (a === 'h') return 0.3;
    return isVowel(a) ? 0.7 : 1;
}

const MIN_INDEL = 0.3;
const MAX_SYMBOLS = 256;
const symbols = [];
const codes = new Map();
const subTable = new Float64Array(MAX_SYMBOLS * MAX_SYMBOLS);
const indelTable = new Float64Array(MAX_SYMBOLS);

function codeOf(symbol) {
    let code = codes.get(symbol);
    if (code !== undefined) return code;
    if (symbols.length >= MAX_SYMBOLS) return codeOf('?');
    code = symbols.length;
    symbols.push(symbol);
    codes.set(symbol, code);
    indelTable[code] = indelCost(symbol);
    for (let other = 0; other <= code; other++) {
        const cost = substitutionCost(symbol, symbols[other]);
        subTable[code * MAX_SYMBOLS + other] = cost;
        subTable[other * MAX_SYMBOLS + code] = cost;
    }
    return code;
}

function encode(ipa) {
    const units = normalize(ipa);
    const out = new Uint8Array(units.length);
    for (let i = 0; i < units.length; i++) out[i] = codeOf(units[i]);
    return out;
}

function compact(ipa) {
    return String.fromCharCode(...encode(ipa));
}

function decode(encoded) {
    const list = typeof encoded === 'string' ? Array.from(encoded, (c) => c.charCodeAt(0)) : encoded;
    return Array.from(list, (code) => symbols[code]).join('');
}

let prev = new Float64Array(64);
let cur = new Float64Array(64);

function distance(a, b, threshold = Infinity, aStart = 0, aEnd = a.length) {
    const n = aEnd - aStart;
    const m = b.length;
    const limit = threshold + 1e-9;
    if (Math.abs(n - m) * MIN_INDEL > limit) return Infinity;
    if (prev.length <= m) {
        prev = new Float64Array(m * 2 + 1);
        cur = new Float64Array(m * 2 + 1);
    }
    prev[0] = 0;
    for (let j = 1; j <= m; j++) prev[j] = prev[j - 1] + indelTable[b[j - 1]];
    for (let i = 1; i <= n; i++) {
        const ai = a[aStart + i - 1];
        const del = indelTable[ai];
        const row = ai * MAX_SYMBOLS;
        cur[0] = prev[0] + del;
        let rowMin = cur[0];
        for (let j = 1; j <= m; j++) {
            const bj = b[j - 1];
            let best = prev[j - 1] + subTable[row + bj];
            const up = prev[j] + del;
            if (up < best) best = up;
            const left = cur[j - 1] + indelTable[bj];
            if (left < best) best = left;
            cur[j] = best;
            if (best < rowMin) rowMin = best;
        }
        if (rowMin > limit) return Infinity;
        const swap = prev;
        prev = cur;
        cur = swap;
    }
    const result = Math.round(prev[m] * 1000) / 1000;
    return result > limit ? Infinity : result;
}

module.exports = { normalize, encode, compact, decode, distance, substitutionCost, indelCost };
