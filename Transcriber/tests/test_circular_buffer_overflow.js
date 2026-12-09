const assert = require('assert');
const { describe, it } = require('mocha');
const { CircularBuffer } = require('live-srt-lib');

// NOTE: tests.js sets MAX_AUDIO_BUFFER=6, SAMPLE_RATE=1, BYTES_PER_SAMPLE=1
// so the underlying buffer is 6 bytes long.

describe('CircularBuffer overflow / wrap-around', () => {
  it('should correctly wrap around when a packet straddles the end of the buffer', () => {
    const buffer = new CircularBuffer();

    // Fill 4 of the 6 bytes -> pointer = 4, remainingSpace = 2
    const packet1 = new Uint8Array([10, 20, 30, 40]);
    buffer.add(packet1);
    assert.strictEqual(buffer.pointer, 4);

    // Add a 4-byte packet: 2 bytes go to the tail, 2 bytes wrap to the head
    const packet2 = new Uint8Array([50, 60, 70, 80]);
    buffer.add(packet2);

    // After wrap: head holds [70, 80], pointer = 2 (length of wrapped tail)
    assert.strictEqual(buffer.pointer, 2);

    // Underlying buffer should be:
    // index 0..1 -> [70, 80] (wrapped portion)
    // index 2..3 -> [30, 40] (untouched tail of packet1)
    // index 4..5 -> [50, 60] (head portion of packet2 written before wrap)
    assert.deepStrictEqual(
      buffer.buffer,
      new Uint8Array([70, 80, 30, 40, 50, 60])
    );

    // getAudioBuffer() returns the whole window, oldest byte first
    assert.deepStrictEqual(
      buffer.getAudioBuffer(),
      new Uint8Array([30, 40, 50, 60, 70, 80])
    );
  });

  it('keeps only the trailing buffer.length bytes when packet is bigger than the buffer (no RangeError)', () => {
    const buffer = new CircularBuffer();
    // Fill some bytes first so we also exercise the pointer-reset path.
    buffer.add(new Uint8Array([99, 99]));
    assert.strictEqual(buffer.pointer, 2);

    // 10-byte packet into a 6-byte buffer would otherwise throw RangeError
    // on Uint8Array.set when tail.length > buffer.length.
    const huge = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    assert.doesNotThrow(() => buffer.add(huge));

    // Buffer must contain the LAST buffer.length bytes of the oversize packet.
    assert.deepStrictEqual(buffer.buffer, new Uint8Array([5, 6, 7, 8, 9, 10]));
    // Pointer is reset to 0 — the buffer is exactly full and the next write
    // wraps from the start, matching the rest of the wrap-around semantics.
    assert.strictEqual(buffer.pointer, 0);
    assert.deepStrictEqual(buffer.getAudioBuffer(), new Uint8Array([5, 6, 7, 8, 9, 10]));

    buffer.add(new Uint8Array([11, 12]));
    assert.deepStrictEqual(buffer.getAudioBuffer(), new Uint8Array([7, 8, 9, 10, 11, 12]));
  });

  it('should not corrupt the buffer when wrap exactly fills the tail', () => {
    const buffer = new CircularBuffer();

    // Fill the buffer completely (6 bytes) without wrap
    const packet1 = new Uint8Array([1, 2, 3, 4, 5, 6]);
    buffer.add(packet1);
    assert.strictEqual(buffer.pointer, 6);
    assert.deepStrictEqual(buffer.getAudioBuffer(), new Uint8Array([1, 2, 3, 4, 5, 6]));

    // Add a 3-byte packet -> remainingSpace = 0, full wrap to head
    const packet2 = new Uint8Array([7, 8, 9]);
    buffer.add(packet2);

    assert.strictEqual(buffer.pointer, 3);
    assert.deepStrictEqual(buffer.getAudioBuffer(), new Uint8Array([4, 5, 6, 7, 8, 9]));
    // Bytes 3..5 remain as they were from packet1
    assert.deepStrictEqual(buffer.buffer, new Uint8Array([7, 8, 9, 4, 5, 6]));
  });

  it('keeps a sliding window of the last bytes over several wraps', () => {
    const buffer = new CircularBuffer();
    for (let i = 1; i <= 25; i++) {
      buffer.add(new Uint8Array([i]));
      const expected = [];
      for (let j = Math.max(1, i - 5); j <= i; j++) expected.push(j);
      assert.deepStrictEqual(buffer.getAudioBuffer(), new Uint8Array(expected));
    }
  });

  it('keeps the last bytes in order when the pointer lands exactly on the end after a wrap', () => {
    const buffer = new CircularBuffer();
    buffer.add(new Uint8Array([1, 2, 3, 4]));
    buffer.add(new Uint8Array([5, 6, 7, 8]));
    buffer.add(new Uint8Array([9, 10, 11, 12]));
    assert.strictEqual(buffer.pointer, 6);
    assert.deepStrictEqual(buffer.getAudioBuffer(), new Uint8Array([7, 8, 9, 10, 11, 12]));
  });

  it('returns only the new bytes after a flush that follows a wrap', () => {
    const buffer = new CircularBuffer();
    buffer.add(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
    buffer.flush();
    assert.strictEqual(buffer.getAudioBuffer().length, 0);
    buffer.add(new Uint8Array([9, 10]));
    assert.deepStrictEqual(buffer.getAudioBuffer(), new Uint8Array([9, 10]));
  });

  it('returns the last MAX_AUDIO_BUFFER seconds of a longer wait', () => {
    const saved = {
      MAX_AUDIO_BUFFER: process.env.MAX_AUDIO_BUFFER,
      SAMPLE_RATE: process.env.SAMPLE_RATE,
      BYTES_PER_SAMPLE: process.env.BYTES_PER_SAMPLE,
    };
    Object.assign(process.env, { MAX_AUDIO_BUFFER: '10', SAMPLE_RATE: '16000', BYTES_PER_SAMPLE: '2' });
    try {
      const buffer = new CircularBuffer();
      const bytesPerSecond = 16000 * 2;
      const packetSize = bytesPerSecond / 50;
      const packets = 51 * 10;
      for (let i = 0; i < packets; i++) {
        buffer.add(new Uint8Array(packetSize).fill(i % 256));
      }
      const audio = buffer.getAudioBuffer();
      assert.strictEqual(audio.length, 10 * bytesPerSecond);
      assert.strictEqual(audio[0], (packets - 500) % 256);
      assert.strictEqual(audio[audio.length - 1], (packets - 1) % 256);
    } finally {
      Object.assign(process.env, saved);
    }
  });
});
