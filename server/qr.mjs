import QRCode from 'qrcode';
import { crc32, deflateSync } from 'node:zlib';

function chunk(type, data) {
  const bytes = Buffer.alloc(data.length + 12);
  bytes.writeUInt32BE(data.length, 0);
  bytes.write(type, 4, 'ascii');
  data.copy(bytes, 8);
  bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
  return bytes;
}

// The encoder still selects the QR version, mask and error correction.
// A black/white PNG uses 1 bit per pixel instead of 32-bit RGBA. Copy
// identical scanlines rather than allocating a separate PNG stream per job.
const recent = new Map();

export function qrDataUrl(uri) {
  const hit = recent.get(uri);
  if (hit) return hit;
  const { size, data } = QRCode.create(uri).modules;
  const width = 320;
  const scale = Math.floor(width / (size + 8)); // At least four quiet modules per side.
  const offset = Math.floor((width - scale * size) / 2);
  const stride = 1 + width / 8;
  const pixels = Buffer.alloc(stride * width, 255);
  for (let row = 0; row < width; row++) pixels[row * stride] = 0; // filter None
  for (let y = 0; y < size; y++) {
    const line = (offset + y * scale) * stride;
    for (let x = 0; x < size; x++) {
      if (!data[y * size + x]) continue;
      for (let dx = 0; dx < scale; dx++) {
        const px = offset + x * scale + dx;
        pixels[line + 1 + (px >> 3)] &= ~(128 >> (px & 7));
      }
    }
    for (let copy = 1; copy < scale; copy++) pixels.copy(pixels, line + copy * stride, line, line + stride);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(width, 4);
  header[8] = 1;
  const png = 'data:image/png;base64,' + Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels, { level: 1 })), chunk('IEND', Buffer.alloc(0))
  ]).toString('base64');
  if (recent.size >= 256) recent.delete(recent.keys().next().value);
  recent.set(uri, png);
  return png;
}
