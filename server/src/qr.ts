// QR codes for pairing links: as text for a terminal, and as a PNG.
import { crc32, deflateSync } from 'node:zlib';
import { encode } from 'uqr';

/** Rows of modules, `true` for dark, without a quiet zone. */
export function qrMatrix(text: string): boolean[][] {
  return encode(text, { ecc: 'M', border: 0 }).data;
}

/**
 * Two module rows per line with half blocks. Light modules are drawn as blocks, so the code reads
 * as dark on light in a terminal with a dark background, which is what scanners need.
 */
export function qrText(text: string, quiet = 2): string {
  const m = pad(qrMatrix(text), quiet);
  const lines: string[] = [];
  for (let y = 0; y < m.length; y += 2) {
    let line = '';
    for (let x = 0; x < m.length; x++) {
      const top = !m[y][x];
      // Past the last row is more quiet zone, so light.
      const bottom = y + 1 < m.length ? !m[y + 1][x] : true;
      line += top && bottom ? '█' : top ? '▀' : bottom ? '▄' : ' ';
    }
    lines.push(line);
  }
  return lines.join('\n') + '\n';
}

/** An 8-bit greyscale PNG with a 4-module quiet zone, `scale` pixels per module. */
export function qrPng(text: string, scale = 8, quiet = 4): Buffer {
  const m = pad(qrMatrix(text), quiet);
  const size = m.length * scale;
  const raw = Buffer.alloc((size + 1) * size);
  for (let y = 0; y < size; y++) {
    const row = y * (size + 1);
    raw[row] = 0; // filter: none
    for (let x = 0; x < size; x++) raw[row + 1 + x] = m[Math.floor(y / scale)][Math.floor(x / scale)] ? 0 : 255;
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // bit depth
  header[9] = 0; // greyscale
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function pad(m: boolean[][], quiet: number): boolean[][] {
  const width = m.length + quiet * 2;
  const blank = () => new Array<boolean>(width).fill(false);
  return [
    ...Array.from({ length: quiet }, blank),
    ...m.map((row) => [...new Array<boolean>(quiet).fill(false), ...row, ...new Array<boolean>(quiet).fill(false)]),
    ...Array.from({ length: quiet }, blank),
  ];
}

function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}
