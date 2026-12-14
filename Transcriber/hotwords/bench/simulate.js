function segments(text, size = 21) {
    const words = text.split(/\s+/).filter(Boolean);
    const out = [];
    for (let i = 0; i < words.length; i += size) out.push(words.slice(i, i + size).join(' '));
    return out;
}

// About 28 partials for 21 words, like the deltas of the Voxtral path: a long word arrives in two pieces.
function partials(segment) {
    const out = [];
    let text = '';
    for (const word of segment.split(' ')) {
        const cut = Math.ceil(word.length / 2);
        const pieces = word.length > 6 ? [word.slice(0, cut), word.slice(cut)] : [word];
        pieces.forEach((piece, i) => {
            text += (i === 0 && text ? ' ' : '') + piece;
            out.push(text);
        });
    }
    return out;
}

function withErrors(texts, errors, count) {
    return texts.slice(0, count).map((s, i) => `${s} ${errors[i % errors.length]}`);
}

module.exports = { segments, partials, withErrors };
