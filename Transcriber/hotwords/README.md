# Hotword corrector

Replaces, in a caption, the words the ASR engine got wrong by the terms of a dictionary, by phonetic matching: « lina gora » becomes « Linagora », « Camille Bizzle » becomes « Camille Bizeul », « Voxtrel » becomes « Voxtral ». It works for every engine, since it only reads the text. Specification: linto-ai/linto-studio-plugins#48.

The module is not wired anywhere yet: the terms reach the channel in another change (`channel.hotwords`), and the Transcriber calls it in a third one.

## Interface

```js
const { createHotwordCorrector } = require('./hotwords');

const corrector = createHotwordCorrector({
    terms: channel.hotwords,                                  // array of strings
    languages: channel.transcriberProfile.config.languages.map((l) => l.candidate),
    logger,                                                   // optional, defaults to Transcriber/logger
});

const { text, substitutions, complete } = await corrector.correct(transcription.text, transcription.lang, {
    key: 'participant-42|text',   // one incremental state per key
    segmentId: transcription.segmentId,
    final: false,                 // true on the final: the state of the key is dropped
});
// substitutions: [{ original: 'lina gora', term: 'Linagora', distance: 0, lang: 'fr-FR' }]
```

- `terms` absent, not an array or without a word: an inactive corrector is returned, nothing is loaded, every call gives the text back unchanged (`corrector.active === false`).
- `corrector.correct(text, lang, options)` never rejects and never throws. On a phonetizer error, a delay over `waitMs`, a language without everyday-word list or terms not phonetized yet, it gives the original text back, with `complete: false` when it could not finish.
- `corrector.correctSync(text, lang, options)` never waits: when every word of the text is already in the cache it gives the corrected text; otherwise it gives the original text with `complete: false` and asks the phonetizer for the missing words, so that the next call finds them.
- `lang` is a LinTO code: `fr-FR`, `en-US`, `en-GB`, or the short target code of a translation (`en`, `fr`).
- `key` identifies a stream of texts that grow (the partials of one engine, or of one translation of it). Without `key`, every call is a full scan. The state of a key is dropped on `final: true`, by `corrector.release(key)`, by `corrector.dispose()`, when `lang` or `segmentId` changes, and beyond `maxStates` keys (oldest first).
- `corrector.ready` resolves once the terms are phonetized (`false` if the phonetizer was unavailable: the build is retried on a later call, once per `rebuildIntervalMs`).

Options, defaults from #48: `minThreshold` 0.75, `thresholdPerPhoneme` 0.2, `everydayThreshold` 0.3, `extraWords` 2, `everydayGuard` true (false only to measure what the guard saves), plus `waitMs` 100, `maxStates` 1000, `rebuildIntervalMs` 1000.

## How it works

- **Phonetizer** (`phonetizer.js`): one `espeak-ng -q --ipa` process per voice, started on first use and shared by every channel of the Transcriber (`sharedPhonetizer()`). espeak-ng is GPL-3.0: it runs as a separate program fed on its standard input, it is never loaded into the Transcriber, and a crash of it does not bring the Transcriber down. `-s 449` (the fastest rate before resampling) does not change the phonemes and divides the cost by three, since espeak-ng synthesizes the audio it does not output. A word costs about 0.1 ms; an LRU cache per (voice, word), 50,000 entries by default, keeps the steady cost low.
- **Alignment**: only single words reach espeak-ng (`[\p{L}\p{N}]+(?:[-'][\p{L}\p{N}]+)*`, 48 characters at most, no number of more than six digits); every batch of words ends with a sentinel word whose answer is known. A batch that does not give exactly one line per word before the sentinel is dropped, and its words are asked again one by one: one that still fails is remembered as unphonetizable. A process that does not answer within `responseTimeoutMs` (1 s) is killed and started again, after a backoff of 100 ms doubling up to 30 s; meanwhile words are answered as unavailable at once.
- **Delay**: `correct()` waits at most `waitMs` (100 ms) for missing words. It covers the start of a voice and a segment made only of new words (21 × 0.1 ms), and stays well under the gap between two partials.
- **Normalization and distance** (`phonemes.js`): stress, length, language switches, spaces and hyphens dropped; close variants folded; weighted Levenshtein that stops as soon as a row exceeds the threshold. The threshold of a term variant is `max(0.75, 0.2 × its phoneme count)`.
- **Terms**: each term is phonetized word by word in every candidate language of the profile that has lists, plus English; every distinct reading is a variant.
- **Windows** (`tokenize.js`, `corrector.js`): 1 to (term word count + 2) consecutive words of a phrase (`. ! ? ; : …` end a phrase, not a comma), French elisions split off, phonetized word by word in the language of the text. A window never starts or ends on a function word; a single everyday word is never replaced; a window made only of everyday words must be within 0.3. Function words and numbers count as everyday words; the words of the terms do not. A window that already spells a term (case and spaces aside) stays a candidate and is left as is.
- **Selection**: smallest distance, then a window that already spells the term, then the word count closest to the term, then the longest; windows never overlap.
- **Incremental rescan**: per key, the tokens and the candidates of the previous text are kept. The first changed token is the first one whose text, offsets or phrase differ, and the previous last token always counts as changed; candidates whose window ends before it are kept, the windows that end on it or after it are scanned again. An engine that rewrites earlier words falls back to scanning from the first rewritten one. The tests check that the result equals a full scan on every partial.

## Adding a language

1. Create `data/<code>/common-words.txt` (the 50,000 most frequent words, one per line, lowercase) and `data/<code>/function-words.txt` (articles, prepositions, conjunctions, pronouns), `<code>` being the language subtag of the LinTO code (`de` for `de-DE`).
2. If the espeak-ng voice is not that subtag, add it to `VOICES` in `languages.js`.
3. Add a series of cases for it in `tests/fixtures/hotwords/cases.json` and re-record the phonemes of the tests (`node hotwords/bench/record-phonemes.js > tests/fixtures/hotwords/phonemes.json`, where espeak-ng is installed).

A language without lists is never corrected: without the everyday-word guard, substitutions go wrong dozens of times more often. It is logged once per Transcriber process.

Elisions are split for French only (`tokenize.js`); a language with elisions of its own (Italian) needs them there.

## Known limits

- A term heard as a real everyday word (« Twake » transcribed « take », « Maistre » as « Mr ») cannot be fixed here, since replacing that word would hit every sentence that uses it. Only biasing the engine can.
- A word of the dictionary spelled with another case (« linagora ») is left as is.
- Short terms (4 to 6 phonemes) cause most false substitutions; the thresholds are set by options until they are validated on replayed sessions.
- A term that starts or ends with a function word (« Le Monde ») is only matched through its other words.

## What the caller must guarantee

- **Order**: `correct()` may wait for the phonetizer (at most `waitMs`). Publications of one channel must keep their order: chain the publications of a channel (each step awaits its correction before the next one is published), or publish a partial uncorrected when `correctSync()` gives `complete: false` and only await on finals. A late partial must never be published after the final of its segment.
- **Keys**: one key per stream of growing texts: the text of each engine of the channel (one per participant with per-participant diarization) and each of its translations apart. `segmentId` must change with the segment; pass `final: true` on the final, and `release()` the keys of a stopped stream.
- **Translations**: correct `transcription.translations[target]` with `target` as language, then let external translators start from the corrected text.
- **One corrector per channel**, built at channel start from `channel.hotwords`; the phonetizer is shared by the whole process.

## Data

`data/fr/common-words.txt` and `data/en/common-words.txt` are the 50,000 most frequent words of French and English from [FrequencyWords](https://github.com/hermitdave/FrequencyWords) by Hermit Dave (`content/2018`, built from OpenSubtitles 2018), licensed under [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/). They were reduced to one lowercase word per line, without the counts and without the entries that are not words (`m.`, `'s`), and stay under CC BY-SA 4.0. The function-word lists were written for this module.

## Tests and measures

The tests (`tests/test_hotwords_*.js`) run without espeak-ng on a table of recorded phonemes; those that need the binary are skipped with a message when it is absent. `hotwords/bench/bench.js` measures the corrector on two novels of the public domain:

```sh
curl -sL https://www.gutenberg.org/cache/epub/17489/pg17489.txt -o lesmis.txt   # Les Misérables, tome I
curl -sL https://www.gutenberg.org/cache/epub/1342/pg1342.txt -o pride.txt      # Pride and Prejudice
docker run --rm -m 2g --cpuset-cpus 3 -v $PWD:/corpus <transcriber image> node --expose-gc hotwords/bench/bench.js /corpus/lesmis.txt /corpus/pride.txt
```

`hotwords/bench/cache-memory.js`, run the same way, measures the heap taken by the word cache.
