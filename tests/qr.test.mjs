import assert from 'node:assert/strict';
import test from 'node:test';
import { inflateSync, crc32 } from 'node:zlib';
import QRCode from 'qrcode';
import { qrDataUrl } from '../server/qr.mjs';

test('payment PNG preserves every QR module, amount and reference, with a white border', () => {
  for (const payee of ['Test', 'Example%20Store'.repeat(7)]) {
    const uri = 'upi://pay?pa=mock%40paytm&pn=' + payee + '&am=499.99&cu=INR&tr=GWP12345678900001';
    const { size, data } = QRCode.create(uri).modules;
    const png = Buffer.from(qrDataUrl(uri).split(',')[1], 'base64');
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    const chunks = {};
    for (let offset = 8; offset < png.length;) {
      const end = offset + 8 + png.readUInt32BE(offset);
      assert.equal(crc32(png.subarray(offset + 4, end)), png.readUInt32BE(end));
      chunks[png.toString('ascii', offset + 4, offset + 8)] = png.subarray(offset + 8, end);
      offset = end + 4;
    }
    assert.equal(chunks.IHDR.readUInt32BE(0), 320);
    assert.equal(chunks.IHDR.readUInt32BE(4), 320);
    assert.equal(chunks.IHDR[8], 1);
    const pixels = inflateSync(chunks.IDAT);
    const scale = Math.floor(320 / (size + 8));
    const border = Math.floor((320 - size * scale) / 2);
    for (let y = 0; y < 320; y++) {
      assert.equal(pixels[41 * y], 0);
      for (let x = 0; x < 320; x++) {
        const i = Math.floor((x - border) / scale), j = Math.floor((y - border) / scale);
        const black = i >= 0 && i < size && j >= 0 && j < size && !!data[j * size + i];
        assert.equal(!(pixels[41 * y + 1 + (x >> 3)] & (128 >> (x & 7))), black);
      }
    }
  }
});
