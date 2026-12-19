import type { NextFunction, Request, Response } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { FOOD_FOLDER, cloudinaryReady, deleteImage, uploadFoodImage } from '../config/cloudinary.js';
import { broadcastLiveEvent } from '../lib/liveEvents.js';
import { foodTaken, liveFood, publicFood } from '../models/Booking.js';
import { FOOD_CATEGORIES, FoodItem } from '../models/FoodItem.js';

const ADMIN_FIELDS = '-rev -__v';
const foodId = z.string().regex(/^[a-f\d]{24}$/i, 'Food item not found');

export const foodInput = z
  .object({
    name: z.string().trim().min(1).max(60),
    description: z.string().trim().max(160),
    category: z.enum(FOOD_CATEGORIES),
    isVeg: z.boolean(),
    priceInr: z.number().int().min(1),
    imageUrl: z.string().trim().max(500).regex(/^(https:\/\/\S+)?$/, 'Use an https:// image link, or leave it empty'),
    // Only our own folder: replacing or deleting an item deletes this photo from Cloudinary.
    imagePublicId: z.string().regex(new RegExp(`^(${FOOD_FOLDER}/[\\w-]{1,100})?$`), 'Not a menu photo'),
    stockCap: z.number().int().min(0).nullable(), // null: unlimited
    maxPerBooking: z.number().int().min(1).max(50),
    isActive: z.boolean(),
    sortOrder: z.number().int().min(-1000).max(1000),
  })
  .strict();

/** Visitors' menus update live; organizers' screens refetch (they show paused items and counts too). */
function menuChanged() {
  broadcastLiveEvent('admin', 'food:updated');
  liveFood.changed();
}

export async function listFood(_req: Request, res: Response) {
  res.json(await publicFood());
}

/** Paused items too, with how many are taken: paid, pay-at-venue, or mid-checkout. */
export async function listAllFood(_req: Request, res: Response) {
  const [items, taken] = await Promise.all([FoodItem.find().sort({ sortOrder: 1, name: 1 }).select(ADMIN_FIELDS).lean(), foodTaken()]);
  res.json({ food: items.map((i) => ({ ...i, stockTaken: taken[String(i._id)] ?? 0 })) });
}

export async function createFood(req: Request, res: Response) {
  const input = foodInput.partial().required({ name: true, category: true, priceInr: true }).parse(req.body);
  const { _id } = await FoodItem.create(input);
  menuChanged();
  res.status(201).json({ item: { ...(await FoodItem.findById(_id).select(ADMIN_FIELDS).lean()), stockTaken: 0 } });
}

export async function updateFood(req: Request, res: Response) {
  const id = foodId.parse(req.params.id);
  const update = foodInput.partial().parse(req.body);
  if (update.imageUrl !== undefined) update.imagePublicId ??= ''; // a new link without an upload owns no photo
  const before = update.imagePublicId === undefined ? null : await FoodItem.findById(id, 'imagePublicId').lean();
  const taken = (await foodTaken())[id] ?? 0;
  if (update.stockCap != null && update.stockCap < taken) {
    // Like a seat cap: food already ordered (paid, pay-at-venue or mid-checkout) can't be taken back. An
    // unchanged stock passes, so other edits still save.
    const current = await FoodItem.findById(id, 'stockCap').lean();
    if (update.stockCap !== current?.stockCap) return res.status(400).json({ error: `Stock can't go below the ${taken} already ordered`, stockTaken: taken });
  }
  // The rev bump sends a checkout that read the item before this edit back to read it again (see holdSeats).
  const item = await FoodItem.findByIdAndUpdate(id, { $set: update, $inc: { rev: 1 } }, { returnDocument: 'after', runValidators: true })
    .select(ADMIN_FIELDS)
    .lean();
  if (!item) return res.status(404).json({ error: 'Food item not found' });
  menuChanged();
  if (before && before.imagePublicId !== item.imagePublicId) void deleteImage(before.imagePublicId); // replaced or removed
  res.json({ item: { ...item, stockTaken: taken } });
}

/** Bookings that already include the item keep it: each keeps its own copy of the name and price. */
export async function deleteFood(req: Request, res: Response) {
  const item = await FoodItem.findByIdAndDelete(foodId.parse(req.params.id)).lean();
  if (!item) return res.status(404).json({ error: 'Food item not found' });
  menuChanged();
  void deleteImage(item.imagePublicId);
  res.json({ ok: true });
}

export const FOOD_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/avif'];
const receiveImage = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, accept) => accept(null, FOOD_IMAGE_TYPES.includes(file.mimetype)),
}).single('image');

/**
 * POST multipart field "image" -> { imageUrl, publicId }. The item keeps both when the form is saved.
 * ponytail: a photo uploaded and then replaced or abandoned before Save stays in wabi-sabi/food; sweep the folder
 * against FoodItem.imagePublicId if storage ever matters.
 */
export function uploadFoodImageHandler(req: Request, res: Response, next: NextFunction) {
  if (!cloudinaryReady())
    return res.status(501).json({ error: 'Photo upload is not set up on the server (CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET).' });
  receiveImage(req, res, async (err: unknown) => {
    if (err instanceof multer.MulterError)
      return res.status(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'That image is over 5 MB.' : err.message });
    if (err) return next(err);
    if (!req.file) return res.status(415).json({ error: 'Use a JPG, PNG, WebP or AVIF image.' });
    try {
      res.json(await uploadFoodImage(req.file.buffer, req.file.mimetype));
    } catch (e) {
      res.status(502).json({ error: `Cloudinary didn't take the photo: ${(e as Error).message}` });
    }
  });
}
