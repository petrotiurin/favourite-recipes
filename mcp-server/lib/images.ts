import sharp from "sharp";
import { MAX_IMAGE_EDGE } from "./config.ts";

const MAX_PIXELS = 40_000_000; // decompression-bomb guard for every decode
const MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024;

/**
 * Normalises any incoming photo into the site's image format:
 * EXIF-rotated, long edge <= 1600px, metadata stripped, progressive JPEG.
 * Always producing .jpg keeps paths predictable: images/recipes/<slug>.jpg
 * With `aspect` (width / height) the image is centre-cropped to that ratio first.
 */
export async function normalizeImage(buffer: Buffer, { aspect }: { aspect?: number } = {}) {
  let meta;
  try {
    meta = await sharp(buffer, { limitInputPixels: MAX_PIXELS }).metadata();
  } catch {
    throw new Error("That file isn't a readable image (supported: JPEG, PNG, WebP, AVIF, GIF, TIFF)");
  }
  if (!meta.width || !meta.height) throw new Error("Could not read image dimensions");
  if (Math.min(meta.width, meta.height) < 300) {
    throw new Error(`Image is too small (${meta.width}x${meta.height}); use a photo at least 300px on the short edge`);
  }
  let img = sharp(buffer, { limitInputPixels: MAX_PIXELS }).rotate();
  if (aspect) {
    const [w, h] = (meta.orientation || 1) >= 5 ? [meta.height, meta.width] : [meta.width, meta.height];
    const width = Math.round(Math.min(w, h * aspect));
    const height = Math.round(width / aspect);
    img = sharp(await img.toBuffer()).extract({ left: Math.floor((w - width) / 2), top: Math.floor((h - height) / 2), width, height });
  }
  const out = await img
    .resize({ width: MAX_IMAGE_EDGE, height: MAX_IMAGE_EDGE, fit: "inside", withoutEnlargement: true })
    .flatten({ background: "#ffffff" })
    .jpeg({ quality: 82, progressive: true, mozjpeg: true })
    .toBuffer({ resolveWithObject: true });
  return { buffer: out.data, width: out.info.width, height: out.info.height, ext: "jpg" };
}

const ICON_SIZE = 192;
/** An ingredient's icon: trimmed to what's drawn, centred on a transparent square, WebP. Throws when the background isn't transparent. */
export async function normalizeIcon(buffer: Buffer): Promise<Buffer> {
  const clear = { r: 0, g: 0, b: 0, alpha: 0 };
  const img = sharp(buffer, { limitInputPixels: MAX_PIXELS }).ensureAlpha();
  if ((await img.clone().stats()).isOpaque) throw new Error("the icon has no transparent background");
  const trimmed = await img.trim({ background: clear, threshold: 24 }).png().toBuffer();
  const inner = Math.round(ICON_SIZE * 0.96);
  const edge = (ICON_SIZE - inner) / 2;
  return sharp(trimmed)
    .resize({ width: inner, height: inner, fit: "contain", background: clear })
    .extend({ top: edge, bottom: edge, left: edge, right: edge, background: clear })
    .webp({ quality: 82 })
    .toBuffer();
}

export async function downloadImage(url: string) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Invalid image URL: ${url}`);
  }
  if (!["http:", "https:"].includes(parsed.protocol)) throw new Error("Image URL must be http(s)");

  const res = await fetch(parsed, {
    redirect: "follow",
    headers: { "User-Agent": "Mozilla/5.0 (compatible; favourite-recipes-mcp)", Accept: "image/*" },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`Downloading image failed: HTTP ${res.status} from ${parsed.host}`);
  const type = res.headers.get("content-type") || "";
  if (type && !type.startsWith("image/") && !type.startsWith("application/octet-stream")) {
    throw new Error(`URL did not return an image (content-type: ${type}). Pass a direct link to the image file.`);
  }
  const len = Number(res.headers.get("content-length") || 0);
  if (len > MAX_DOWNLOAD_BYTES) throw new Error("Image is larger than 25MB");
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_DOWNLOAD_BYTES) throw new Error("Image is larger than 25MB");
  return buf;
}

export function decodeBase64Image(data: string | undefined) {
  const cleaned = (data ?? "").replace(/^data:[^;]+;base64,/, "").replace(/\s+/g, "");
  const buf = Buffer.from(cleaned, "base64");
  if (!buf.length) throw new Error("image_base64 is empty or not valid base64");
  return buf;
}
