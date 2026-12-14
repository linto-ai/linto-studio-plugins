// node --expose-gc hotwords/bench/bench.js <french novel.txt> <english novel.txt>, pinned to one core (docker run --cpuset-cpus N)
const fs = require('fs');
const path = require('path');
const { createHotwordCorrector, EspeakPhonetizer } = require('..');
const { segments, partials } = require('./simulate');

const WORDS_PER_SECOND = 100000 / (11 * 3600);
const quiet = { info() {}, warn: (m) => console.error(m), error: (m) => console.error(m), debug() {} };
const terms200 = fs.readFileSync(path.join(__dirname, 'terms-200.txt'), 'utf8').split('\n').filter(Boolean);
const [frFile, enFile] = process.argv.slice(2);
const gutenbergBody = (text) => (text.includes('*** START OF') ? text.split('*** START OF')[1].split('\n').slice(1).join('\n').split('*** END OF')[0] : text);
const books = { 'fr-FR': gutenbergBody(fs.readFileSync(frFile, 'utf8')), 'en-US': gutenbergBody(fs.readFileSync(enFile, 'utf8')) };

const ms = (ns) => Number(ns) / 1e6;
const ticks = (pid) => {
    try {
        const fields = fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' ');
        return (Number(fields[11]) + Number(fields[12])) * 10;
    } catch (err) {
        return 0;
    }
};
const rssKiB = (pid = 'self') => Number((fs.readFileSync(`/proc/${pid}/status`, 'utf8').match(/VmRSS:\s+(\d+)/) || [])[1]);

function cpu(phonetizer) {
    const seen = phonetizer.seenPids || (phonetizer.seenPids = new Set());
    for (const pid of phonetizer.pids()) seen.add(pid);
    const u = process.cpuUsage();
    let children = 0;
    for (const pid of seen) children += ticks(pid);
    return { node: (u.user + u.system) / 1000, espeak: children };
}

async function run(lang, terms, mode, options = {}) {
    const phonetizer = new EspeakPhonetizer({ logger: quiet });
    const c = createHotwordCorrector({ terms, languages: ['fr-FR', 'en-US'], phonetizer, logger: quiet, waitMs: 60000, everydayGuard: !options.noGuard });
    await c.ready;
    const before = cpu(phonetizer);
    phonetizer.hits = 0;
    phonetizer.misses = 0;
    const finals = [];
    let longestPartial = 0;
    let substitutions = 0;
    let words = 0;
    let segmentId = 0;
    for (const segment of segments(books[lang])) {
        segmentId++;
        words += segment.split(' ').length;
        if (mode !== 'finals') {
            for (const partial of partials(segment)) {
                const t = process.hrtime.bigint();
                await c.correct(partial, lang, mode === 'incremental' ? { key: 'bench', segmentId } : {});
                longestPartial = Math.max(longestPartial, ms(process.hrtime.bigint() - t));
            }
        }
        const t = process.hrtime.bigint();
        const r = await c.correct(segment, lang, mode === 'incremental' ? { key: 'bench', segmentId, final: true } : {});
        finals.push(ms(process.hrtime.bigint() - t));
        substitutions += r.substitutions.length;
        if (options.list) {
            for (const s of r.substitutions) {
                const phonemes = Math.min(...c.variants.filter((v) => v.term.text === s.term).map((v) => v.codes.length));
                options.list.push(`${s.original} -> ${s.term} (${s.distance}, ${phonemes} phonemes)`);
            }
        }
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    const after = cpu(phonetizer);
    const stats = phonetizer.stats();
    const espeakRss = phonetizer.pids().map((pid) => rssKiB(pid));
    phonetizer.close();
    finals.sort((a, b) => a - b);
    const seconds = words / WORDS_PER_SECOND;
    return {
        words,
        segments: finals.length,
        mean: finals.reduce((a, b) => a + b, 0) / finals.length,
        p99: finals[Math.floor(finals.length * 0.99)],
        max: finals[finals.length - 1],
        nodeCpuPerSecond: (after.node - before.node) / seconds,
        espeakCpuPerSecond: (after.espeak - before.espeak) / seconds,
        longestPartial,
        substitutions,
        per100k: substitutions / words * 100000,
        hitRate: stats.hits / (stats.hits + stats.misses),
        cached: stats.cached,
        espeakRss,
    };
}

const fmt = (x, d = 2) => (x === undefined ? '-' : x.toFixed(d));

(async () => {
    const rss0 = rssKiB();
    const t0 = process.hrtime.bigint();
    const phonetizer = new EspeakPhonetizer({ logger: quiet });
    const cold = createHotwordCorrector({ terms: terms200, languages: ['fr-FR', 'en-US'], phonetizer, logger: quiet });
    await cold.ready;
    const build = ms(process.hrtime.bigint() - t0);
    const t1 = process.hrtime.bigint();
    const warm = createHotwordCorrector({ terms: terms200.map((t) => `${t}`).reverse(), languages: ['fr-FR', 'en-US'], phonetizer, logger: quiet });
    await warm.ready;
    const rebuild = ms(process.hrtime.bigint() - t1);
    phonetizer.close();
    const rssLists = rssKiB();
    console.log(`build, 200 terms, fr+en, cold (lists, espeak-ng start, 2 voices): ${fmt(build, 1)} ms; second corrector, same process: ${fmt(rebuild, 1)} ms`);
    console.log(`RSS: ${rss0} KiB at start, ${rssLists} KiB with the fr and en lists loaded (+${((rssLists - rss0) / 1024).toFixed(1)} MiB)`);

    for (const lang of ['fr-FR', 'en-US']) {
        const finals = await run(lang, terms200, 'finals');
        const full = await run(lang, terms200, 'full');
        const incremental = await run(lang, terms200, 'incremental');
        console.log(`\n${lang}: ${finals.words} words, ${finals.segments} segments of 21 words, 200 terms`);
        console.log(`  per final segment, mean / p99 / max: ${fmt(finals.mean)} / ${fmt(finals.p99)} / ${fmt(finals.max)} ms`);
        for (const [name, r] of [['finals only', finals], ['partials, full rescan', full], ['partials, incremental', incremental]]) {
            console.log(`  CPU per second of speech, ${name}: node ${fmt(r.nodeCpuPerSecond)} ms + espeak-ng ${fmt(r.espeakCpuPerSecond)} ms; cache hit rate ${fmt(r.hitRate * 100, 1)} %, ${r.cached} words cached, espeak-ng RSS ${r.espeakRss.join('/')} KiB`);
        }
        console.log(`  longest single partial: full rescan ${fmt(full.longestPartial)} ms, incremental ${fmt(incremental.longestPartial)} ms`);
        console.log(`  same substitutions, full and incremental: ${full.substitutions === incremental.substitutions}`);
        for (const terms of [terms200.slice(0, 22), terms200]) {
            const list = [];
            const guarded = terms.length === 200 ? finals : await run(lang, terms, 'finals', { list });
            if (terms.length === 200) await run(lang, terms, 'finals', { list });
            const unguarded = await run(lang, terms, 'finals', { noGuard: true });
            console.log(`  false substitutions per 100k words, ${terms.length} terms: ${fmt(guarded.per100k, 1)} with the guard (${guarded.substitutions}), ${fmt(unguarded.per100k, 1)} without (${unguarded.substitutions})`);
            console.log(`    ${list.join(', ')}`);
        }
    }

})();
