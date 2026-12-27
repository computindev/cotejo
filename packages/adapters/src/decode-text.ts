/**
 * Zero-dependency text decoding for Chilean SII / bank exports.
 *
 * Chilean banks and older SII downloads frequently ship CSVs encoded as
 * Windows-1252 (a.k.a. "ANSI" / Latin-1 superset). Blindly calling `file.text()`
 * (UTF-8) turns `Descripción`, `Razón Social` or `Cesión` into mojibake and
 * breaks header detection. This decoder:
 *
 *   1. honours UTF-8 / UTF-16LE / UTF-16BE byte-order marks,
 *   2. tries STRICT UTF-8 (`fatal: true`),
 *   3. falls back to Windows-1252 (implemented with a static table so it never
 *      depends on Node's ICU build).
 */

export type DecodedTextEncoding = 'utf-8' | 'utf-8-bom' | 'utf-16le' | 'utf-16be' | 'windows-1252';

export interface DecodedChileanText {
  text: string;
  encoding: DecodedTextEncoding;
  hadReplacementChars: boolean;
}

/** Windows-1252 code points for bytes 0x80..0x9F (undefined bytes map to U+FFFD). */
const WINDOWS_1252_HIGH: readonly number[] = [
  0x20ac, 0xfffd, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021, 0x02c6, 0x2030, 0x0160, 0x2039,
  0x0152, 0xfffd, 0x017d, 0xfffd, 0xfffd, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014,
  0x02dc, 0x2122, 0x0161, 0x203a, 0x0153, 0xfffd, 0x017e, 0x0178,
];

const REPLACEMENT_CHAR = '\uFFFD';

export function decodeWindows1252(bytes: Uint8Array): string {
  const CHUNK = 8192;
  let out = '';
  for (let start = 0; start < bytes.length; start += CHUNK) {
    const end = Math.min(bytes.length, start + CHUNK);
    const codes: number[] = new Array<number>(end - start);
    for (let i = start; i < end; i += 1) {
      const b = bytes[i]!;
      codes[i - start] = b >= 0x80 && b <= 0x9f ? WINDOWS_1252_HIGH[b - 0x80]! : b;
    }
    out += String.fromCharCode(...codes);
  }
  return out;
}

function decodeUtf16(bytes: Uint8Array, bigEndian: boolean): string {
  let view = bytes;
  if (bigEndian) {
    // Swap to little-endian so we only rely on the always-available `utf-16le` decoder.
    const swapped = new Uint8Array(bytes.length - (bytes.length % 2));
    for (let i = 0; i + 1 < bytes.length; i += 2) {
      swapped[i] = bytes[i + 1]!;
      swapped[i + 1] = bytes[i]!;
    }
    view = swapped;
  }
  const decoded = new TextDecoder('utf-16le', { fatal: false }).decode(view);
  // An odd trailing byte is a truncated code unit; surface it as a replacement char.
  return bytes.length % 2 === 1 ? `${decoded}${REPLACEMENT_CHAR}` : decoded;
}

/**
 * Decodes raw file bytes from Chilean SII / bank exports without mojibake.
 * The returned `text` never includes the byte-order mark.
 */
export function decodeChileanText(bytes: Uint8Array): DecodedChileanText {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(3));
    return { text, encoding: 'utf-8-bom', hadReplacementChars: text.includes(REPLACEMENT_CHAR) };
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    const text = decodeUtf16(bytes.subarray(2), false);
    return { text, encoding: 'utf-16le', hadReplacementChars: text.includes(REPLACEMENT_CHAR) };
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    const text = decodeUtf16(bytes.subarray(2), true);
    return { text, encoding: 'utf-16be', hadReplacementChars: text.includes(REPLACEMENT_CHAR) };
  }

  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return { text, encoding: 'utf-8', hadReplacementChars: text.includes(REPLACEMENT_CHAR) };
  } catch {
    const text = decodeWindows1252(bytes);
    return {
      text,
      encoding: 'windows-1252',
      hadReplacementChars: text.includes(REPLACEMENT_CHAR),
    };
  }
}
