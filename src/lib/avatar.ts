/**
 * Client-side profile photo preparation.
 *
 * User-supplied images are decoded, center-cropped to a square, downscaled and
 * re-encoded as a fresh JPEG on a canvas. That strips EXIF/GPS metadata and
 * bakes in a sane size before the bytes are sealed with the pairwise key.
 */
const AVATAR_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif']);
export const MAX_AVATAR_INPUT_BYTES = 12 * 1024 * 1024;
const AVATAR_OUTPUT_SIZE = 512;
const AVATAR_JPEG_QUALITY = 0.86;

function loadImage(file: File): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('AVATAR_DECODE'));
    };
    img.src = url;
  });
}

export async function processAvatarImage(file: File): Promise<Uint8Array> {
  if (!AVATAR_TYPES.has(file.type)) throw new Error('AVATAR_TYPE');
  if (file.size <= 0) throw new Error('AVATAR_DECODE');
  if (file.size > MAX_AVATAR_INPUT_BYTES) throw new Error('AVATAR_TOO_LARGE');

  let img: HTMLImageElement;
  try {
    img = await loadImage(file);
  } catch {
    throw new Error('AVATAR_DECODE');
  }
  const width = img.naturalWidth;
  const height = img.naturalHeight;
  if (!width || !height) throw new Error('AVATAR_DECODE');

  const canvas = document.createElement('canvas');
  canvas.width = AVATAR_OUTPUT_SIZE;
  canvas.height = AVATAR_OUTPUT_SIZE;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('AVATAR_ENCODE');

  const side = Math.min(width, height);
  const sx = (width - side) / 2;
  const sy = (height - side) / 2;
  // JPEG has no alpha: flatten transparent PNG/WebP images onto the app's dark tone.
  ctx.fillStyle = '#0b0d14';
  ctx.fillRect(0, 0, AVATAR_OUTPUT_SIZE, AVATAR_OUTPUT_SIZE);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, sx, sy, side, side, 0, 0, AVATAR_OUTPUT_SIZE, AVATAR_OUTPUT_SIZE);

  const blob = await new Promise<Blob | null>((resolve) => {
    canvas.toBlob(resolve, 'image/jpeg', AVATAR_JPEG_QUALITY);
  });
  if (!blob) throw new Error('AVATAR_ENCODE');
  const bytes = new Uint8Array(await blob.arrayBuffer());
  if (bytes.byteLength < 100 || bytes.byteLength > MAX_AVATAR_INPUT_BYTES) throw new Error('AVATAR_ENCODE');
  return bytes;
}

export function avatarErrorMessage(err: unknown): string {
  const code = err instanceof Error ? err.message : '';
  if (code === 'AVATAR_TYPE') return 'Choose a PNG, JPEG, WebP, GIF or AVIF image.';
  if (code === 'AVATAR_TOO_LARGE') return 'Keep profile photos under 12 MB.';
  if (code === 'AVATAR_DECODE') return 'That image could not be decoded.';
  return 'Could not prepare that photo. Try another image.';
}
