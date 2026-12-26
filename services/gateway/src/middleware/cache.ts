/** The ETag hash. */

export function weakEtag(body: string): string {
  let h = 0x81_1c_9d_c5;
  for (let i = 0; i < body.length; i++) {
    h ^= body.charCodeAt(i);
    h = Math.imul(h, 0x01_00_01_93);
  }
  return `W/"${(h >>> 0).toString(16).padStart(8, "0")}"`;
}
