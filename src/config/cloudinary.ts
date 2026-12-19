// Menu photos on Cloudinary. Server side only: the API secret never leaves this process. Basic auth, which
// Cloudinary recommends for server calls, so nothing needs signing.
export const FOOD_FOLDER = 'wabi-sabi/food';

function account() {
  const { CLOUDINARY_CLOUD_NAME: cloud, CLOUDINARY_API_KEY: key, CLOUDINARY_API_SECRET: secret } = process.env;
  if (!cloud || !key || !secret) return null;
  return { api: `https://api.cloudinary.com/v1_1/${cloud}/image`, auth: `Basic ${Buffer.from(`${key}:${secret}`).toString('base64')}` };
}

export const cloudinaryReady = () => account() !== null;

async function call(action: 'upload' | 'destroy', body: FormData) {
  const a = account();
  if (!a) throw new Error('Cloudinary is not configured');
  const res = await fetch(`${a.api}/${action}`, { method: 'POST', headers: { authorization: a.auth }, body, signal: AbortSignal.timeout(30_000) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) throw new Error(data.error?.message ?? `Cloudinary answered ${res.status}`);
  return data;
}

/**
 * Stores a 600×600 square, cropped around the subject and compressed on the way in. The format stays out of the
 * stored copy (Cloudinary: never f_auto on upload); /f_auto/ in the URL picks AVIF or WebP per browser instead.
 */
export async function uploadFoodImage(file: Buffer, type: string) {
  const body = new FormData();
  body.append('file', new Blob([new Uint8Array(file)], { type }), 'photo');
  body.append('folder', FOOD_FOLDER);
  body.append('transformation', 'c_fill,g_auto,h_600,w_600/q_auto');
  const r = await call('upload', body);
  return { imageUrl: String(r.secure_url).replace('/image/upload/', '/image/upload/f_auto/'), publicId: String(r.public_id) };
}

/** Best effort, never blocks a save: a leftover photo costs storage, not correctness. */
export async function deleteImage(publicId: string | null | undefined) {
  if (!publicId) return;
  const body = new FormData();
  body.append('public_id', publicId);
  await call('destroy', body).catch((e: Error) => console.error(`Couldn't delete ${publicId} from Cloudinary: ${e.message}`));
}
