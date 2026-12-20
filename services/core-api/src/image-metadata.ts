const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const PNG_METADATA_CHUNKS = new Set(["eXIf", "tEXt", "iTXt", "zTXt"]);

const startsWith = (bytes: Uint8Array, prefix: Array<number>): boolean =>
  prefix.every((value, i) => bytes[i] === value);

const ascii = (bytes: Uint8Array, from: number, to: number): string =>
  String.fromCharCode(...bytes.subarray(from, to));

const u32be = (bytes: Uint8Array, at: number): number =>
  bytes[at] * 0x1_00_00_00 + (bytes[at + 1] << 16) + (bytes[at + 2] << 8) + bytes[at + 3];

const u32le = (bytes: Uint8Array, at: number): number =>
  bytes[at] + bytes[at + 1] * 0x1_00 + bytes[at + 2] * 0x1_00_00 + bytes[at + 3] * 0x1_00_00_00;

const concat = (parts: Array<Uint8Array>): Uint8Array => {
  let length = 0;
  for (const part of parts) {length += part.length;}
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};

const isJpeg = (bytes: Uint8Array): boolean => startsWith(bytes, [0xff, 0xd8, 0xff]);
const isPng = (bytes: Uint8Array): boolean => startsWith(bytes, PNG_SIGNATURE);
const isWebp = (bytes: Uint8Array): boolean =>
  bytes.length >= 12 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 12) === "WEBP";

const stripJpeg = (bytes: Uint8Array): Uint8Array => {
  if (!startsWith(bytes, [0xff, 0xd8])) {return bytes;}
  const parts: Array<Uint8Array> = [bytes.subarray(0, 2)];
  let removed = false;
  let i = 2;
  while (i < bytes.length) {
    if (bytes[i] !== 0xff) {return bytes;}
    const start = i;
    while (i < bytes.length && bytes[i] === 0xff) {i++;}
    if (i >= bytes.length) {return bytes;}
    const marker = bytes[i];
    i++;
    if (marker === 0xda) {
      parts.push(bytes.subarray(start));
      return removed ? concat(parts) : bytes;
    }
    if (marker === 0xd9) {
      parts.push(bytes.subarray(start, i));
      return removed ? concat(parts) : bytes;
    }
    if (marker === 0x01 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7)) {
      parts.push(bytes.subarray(start, i));
      continue;
    }
    if (i + 2 > bytes.length) {return bytes;}
    const length = (bytes[i] << 8) | bytes[i + 1];
    if (length < 2 || i + length > bytes.length) {return bytes;}
    const end = i + length;
    if (marker === 0xe1 || marker === 0xe2 || marker === 0xfe) {
      removed = true;
    } else {
      parts.push(bytes.subarray(start, end));
    }
    i = end;
  }
  return bytes;
};

const stripPng = (bytes: Uint8Array): Uint8Array => {
  if (!isPng(bytes)) {return bytes;}
  const parts: Array<Uint8Array> = [bytes.subarray(0, 8)];
  let removed = false;
  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const length = u32be(bytes, offset);
    const type = ascii(bytes, offset + 4, offset + 8);
    const end = offset + 12 + length;
    if (end > bytes.length) {return bytes;}
    if (PNG_METADATA_CHUNKS.has(type)) {
      removed = true;
    } else {
      parts.push(bytes.subarray(offset, end));
    }
    offset = end;
  }
  if (offset !== bytes.length) {return bytes;}
  return removed ? concat(parts) : bytes;
};

const stripWebp = (bytes: Uint8Array): Uint8Array => {
  if (!isWebp(bytes)) {return bytes;}
  const parts: Array<Uint8Array> = [bytes.slice(0, 12)];
  let removed = false;
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const fourcc = ascii(bytes, offset, offset + 4);
    const size = u32le(bytes, offset + 4);
    const end = offset + 8 + size;
    const padded = end + (size % 2);
    if (end > bytes.length) {return bytes;}
    if (fourcc === "EXIF" || fourcc === "XMP ") {
      removed = true;
    } else if (fourcc === "VP8X" && size >= 1) {
      const chunk = bytes.slice(offset, padded);
      const flags = chunk[8];
      const cleared = flags & ~0x08 & ~0x04;
      if (cleared !== flags) {
        chunk[8] = cleared;
        removed = true;
      }
      parts.push(chunk);
    } else {
      parts.push(bytes.subarray(offset, padded));
    }
    offset = padded;
  }
  if (offset !== bytes.length) {return bytes;}
  if (!removed) {return bytes;}
  const out = concat(parts);
  const size = out.length - 8;
  out[4] = size & 0xff;
  out[5] = (size >>> 8) & 0xff;
  out[6] = (size >>> 16) & 0xff;
  out[7] = (size >>> 24) & 0xff;
  return out;
};

/** Removes EXIF/GPS/comment metadata from JPEG, PNG and WebP bytes; other formats pass through untouched. */
export const stripImageMetadata = (bytes: Uint8Array, mimeType?: string): Uint8Array => {
  if (mimeType !== undefined && mimeType !== "image/jpeg" && mimeType !== "image/png" && mimeType !== "image/webp") {
    return bytes;
  }
  if (isJpeg(bytes)) {return stripJpeg(bytes);}
  if (isPng(bytes)) {return stripPng(bytes);}
  if (isWebp(bytes)) {return stripWebp(bytes);}
  return bytes;
};