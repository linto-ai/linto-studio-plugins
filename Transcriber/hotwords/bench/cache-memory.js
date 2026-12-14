// node --expose-gc hotwords/bench/cache-memory.js <french novel.txt> <english novel.txt>
const fs = require('fs');
const { EspeakPhonetizer } = require('..');

const body = (text) => (text.includes('*** START OF') ? text.split('*** START OF')[1].split('\n').slice(1).join('\n').split('*** END OF')[0] : text);
const [frFile, enFile] = process.argv.slice(2);
const distinct = {};
for (const [voice, file] of [['fr', frFile], ['en-us', enFile]]) {
    distinct[voice] = [...new Set(body(fs.readFileSync(file, 'utf8')).toLowerCase().match(/[\p{L}\p{N}]+(?:[-'][\p{L}\p{N}]+)*/gu))];
}

const heap = () => {
    for (let i = 0; i < 6; i++) global.gc();
    const m = process.memoryUsage();
    return m.heapUsed + m.arrayBuffers;
};

(async () => {
    const phonetizer = new EspeakPhonetizer({ cacheSize: 50000 });
    await phonetizer.ensure('fr', ['bonjour']);
    await phonetizer.ensure('en-us', ['hello']);
    const before = heap();
    for (const [voice, words] of Object.entries(distinct)) await phonetizer.ensure(voice, words);
    const after = heap();
    const size = phonetizer.cache.size;
    console.log(`word cache: ${size} entries, ${((after - before) / 1048576).toFixed(1)} MiB of heap, ${Math.round((after - before) / size)} bytes each`);
    phonetizer.close();
})();
