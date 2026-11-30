import { PNG } from "pdf-lib/cjs/utils/png.js";
import { inflateSync } from "node:zlib";

// Accept bounded real PNGs with visible ink, not typed text or an empty pad.
// Browsers may attach ICC profiles, EXIF or other non-image metadata. Strip
// all of it before decoding or passing the image to either PDF renderer.
export function normalizeMileageSignature(value) {
  if (typeof value !== "string" || value.length > 300000 || !/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(value)) return null;
  try {
    const bytes = Buffer.from(value.slice(22), "base64");
    if (bytes.length < 33 || bytes.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a"
      || bytes.readUInt32BE(8) !== 13 || bytes.toString("ascii", 12, 16) !== "IHDR") return null;
    const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
    if (!width || !height || width > 1024 || height > 400) return null;
    const depth = bytes[24], color = bytes[25];
    const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[color];
    const depths = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] }[color];
    if (!depths?.includes(depth) || bytes[26] || bytes[27] || bytes[28]) return null;
    const kept = [bytes.subarray(0, 8)], compressed = [];
    let end = false;
    for (let i = 8; i + 12 <= bytes.length;) {
      const start = i;
      const size = bytes.readUInt32BE(i);
      const kind = bytes.toString("ascii", i + 4, i + 8);
      i += size + 12;
      if (i > bytes.length || !/^[a-zA-Z]{4}$/.test(kind) || ["acTL", "fcTL", "fdAT"].includes(kind)) return null;
      if (kind === "IHDR" && start !== 8) return null;
      if (kind === "IDAT") compressed.push(bytes.subarray(start + 8, i - 4));
      if (["IHDR", "PLTE", "tRNS", "IDAT", "IEND"].includes(kind)) kept.push(bytes.subarray(start, i));
      else if (kind[0] === kind[0].toUpperCase()) return null;
      if (kind === "IEND") { end = i === bytes.length; break; }
    }
    if (!end || !compressed.length) return null;
    const expected = height * (Math.ceil(width * channels * depth / 8) + 1);
    if (inflateSync(Buffer.concat(compressed), { maxOutputLength: expected }).length !== expected) return null;
    const normalized = Buffer.concat(kept);
    const { rgbChannel, alphaChannel } = PNG.load(normalized);
    let ink = 0, light = 0;
    for (let i = 0; i < rgbChannel.length; i += 3) {
      if ((alphaChannel?.[i / 3] ?? 255) > 80 && rgbChannel[i] + rgbChannel[i+1] + rgbChannel[i+2] < 500) ink++;
      else light++;
    }
    return ink >= 12 && light > ink ? `data:image/png;base64,${normalized.toString("base64")}` : null;
  } catch {
    return null;
  }
}
export const validMileageSignature = (value) => Boolean(normalizeMileageSignature(value));
