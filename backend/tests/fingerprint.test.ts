import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { differenceHash, exifOrientation, fingerprintImage, hashDistance, lumaCells } from '../src/evidence/fingerprint.ts';
import { differenceHash as browserDifferenceHash } from '../../frontend/lib/capture.js';
import { exifOrientationSegment, flatJpeg } from './fixtures/jpeg.ts';

/**
 * The server's own fingerprint of a photograph. The fixtures are JPEGs written
 * by hand with flat 8 × 8 blocks, so the luminance the server should read is
 * known exactly — and each fixture was checked, when this was written, to
 * decode to the same block means in ImageMagick (with libjpeg's progressive
 * block smoothing off). A 9 × 8-block picture makes the 9 × 8 cells the blocks
 * themselves.
 */

const levels = Array.from({ length: 72 }, (_, index) => ((index * 53 + 17) % 230) + 12);
const close = (cells: ArrayLike<number>, expected: number[], why: string) => {
  const worst = Math.max(...expected.map((value, index) => Math.abs(cells[index]! - value)));
  assert.ok(worst < 1e-9, `${why}: off by ${worst}`);
};

describe('reading a JPEG’s luminance on the server', () => {
  it('reads baseline greyscale and 4:2:0 colour, with and without restart markers', () => {
    for (const [why, options] of [
      ['greyscale', {}],
      ['greyscale, a restart every block', { restartInterval: 1 }],
      ['greyscale, a restart every five', { restartInterval: 5 }],
      ['4:2:0 colour', { subsampled: true }],
      ['4:2:0 colour, a restart every unit', { restartInterval: 1, subsampled: true }],
      ['4:2:0 colour, a restart every three', { restartInterval: 3, subsampled: true }],
    ] as const) {
      const read = lumaCells('image/jpeg', flatJpeg(levels, 9, options));
      assert.deepEqual([read.width, read.height], [72, 64], why);
      close(read.cells, levels, why);
    }
  });

  it('reads a progressive JPEG from its first, DC scan', () => {
    close(lumaCells('image/jpeg', flatJpeg(levels, 9, { progressive: true })).cells, levels, 'progressive greyscale');
    close(lumaCells('image/jpeg', flatJpeg(levels, 9, { progressive: true, subsampled: true, restartInterval: 2 })).cells, levels, 'progressive 4:2:0 with restarts');
  });

  it('turns the picture as its EXIF orientation says, as a browser does', () => {
    // The 9 × 8 picture stored turned a quarter anticlockwise (8 wide, 9 tall), tagged 6: displayed, it is the picture again.
    const stored: number[] = [];
    for (let y = 0; y < 9; y += 1) for (let x = 0; x < 8; x += 1) stored.push(levels[x * 9 + (8 - y)]!);
    const tagged = flatJpeg(stored, 8, { app1: exifOrientationSegment(6) });
    assert.equal(exifOrientation(tagged), 6);
    const read = lumaCells('image/jpeg', tagged);
    assert.deepEqual([read.width, read.height], [72, 64], 'the displayed size');
    close(read.cells, levels, 'orientation 6');
    // Tag 8 is the other quarter turn: stored turned clockwise.
    const other: number[] = [];
    for (let y = 0; y < 9; y += 1) for (let x = 0; x < 8; x += 1) other.push(levels[(7 - x) * 9 + y]!);
    close(lumaCells('image/jpeg', flatJpeg(other, 8, { app1: exifOrientationSegment(8) })).cells, levels, 'orientation 8');
    // Tag 3 is upside down.
    close(lumaCells('image/jpeg', flatJpeg([...levels].reverse(), 9, { app1: exifOrientationSegment(3) })).cells, levels, 'orientation 3');
    assert.equal(exifOrientation(flatJpeg(levels, 9)), 1, 'no tag reads as upright');
  });

  it('says why a file cannot be read instead of guessing', () => {
    assert.throws(() => fingerprintImage('image/heic', Buffer.from('not decoded here')), /not read on the server/);
    assert.throws(() => fingerprintImage('video/mp4', Buffer.alloc(10)), /not read on the server/);
    assert.throws(() => fingerprintImage('image/jpeg', Buffer.from('nope')), /Not a JPEG/);
    const lossless = flatJpeg(levels, 9);
    const sof = lossless.indexOf(Buffer.from([0xff, 0xc0]));
    lossless[sof + 1] = 0xc3;
    assert.throws(() => fingerprintImage('image/jpeg', lossless), /lossless or arithmetic-coded/);
    const truncated = flatJpeg(levels, 9).subarray(0, 200);
    assert.throws(() => fingerprintImage('image/jpeg', truncated));
  });
});

describe('the server’s hash and the browser’s', () => {
  it('pack the same bits from the same grey values', () => {
    for (let round = 0; round < 50; round += 1) {
      const values = Array.from({ length: 72 }, (_, index) => ((index * (round + 7) * 31 + round * 13) % 251) + (index % 3) * 0.5);
      assert.equal(differenceHash(values), browserDifferenceHash(values));
    }
  });

  it('gives a picture and its re-encoding the same fingerprint, and a different picture another', () => {
    const one = fingerprintImage('image/jpeg', flatJpeg(levels, 9));
    assert.equal(fingerprintImage('image/jpeg', flatJpeg(levels, 9, { subsampled: true, restartInterval: 2 })).hash, one.hash, 'the same picture, stored differently');
    const other = fingerprintImage('image/jpeg', flatJpeg([...levels].reverse(), 9));
    assert.ok(hashDistance(one.hash, other.hash) > 20);
    assert.equal(hashDistance('ffffffffffffffff', '0000000000000000'), 64);
  });
});
