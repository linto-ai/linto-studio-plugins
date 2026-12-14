const WORD = /[\p{L}\p{N}]+(?:[-'’][\p{L}\p{N}]+)*/gu;
const BOUNDARY = /[.!?;:…]/;
const FRENCH_ELISION = /^(jusqu|lorsqu|puisqu|quoiqu|presqu|qu|[cdjlmnst])['’](?=[\p{L}\p{N}])/iu;

function normalizeWord(word) {
    return word.toLowerCase().replace(/’/g, "'");
}

function tokenize(text, language) {
    const tokens = [];
    if (!text) return tokens;
    const elisions = language === 'fr';
    let phrase = 0;
    let lastEnd = 0;
    WORD.lastIndex = 0;
    let match;
    while ((match = WORD.exec(text)) !== null) {
        const start = match.index;
        let gap = text.slice(lastEnd, start);
        if (tokens.length && BOUNDARY.test(gap)) phrase++;
        let word = match[0];
        let offset = start;
        if (elisions) {
            let elided;
            while ((elided = FRENCH_ELISION.exec(word)) !== null) {
                const length = elided[0].length;
                tokens.push({ start: offset, end: offset + length, gap, text: word.slice(0, length), word: normalizeWord(word.slice(0, length)), phrase, elision: true });
                gap = '';
                offset += length;
                word = word.slice(length);
            }
        }
        tokens.push({ start: offset, end: offset + word.length, gap, text: word, word: normalizeWord(word), phrase, elision: false });
        lastEnd = start + match[0].length;
    }
    return tokens;
}

function words(text) {
    return (text.match(WORD) || []).map(normalizeWord);
}

module.exports = { tokenize, words, normalizeWord };
