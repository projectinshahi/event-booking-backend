import { Schema, model, type InferSchemaType } from 'mongoose';

export const FOOD_CATEGORIES = ['Veg', 'Non-Veg', 'Drinks', 'Combos'] as const;

// Pre-orders added to a booking. How many are taken isn't stored: it is counted from bookings the same way as
// seats (paid, pay-at-venue, or mid-checkout), so an abandoned checkout gives its food back by itself.
const foodItemSchema = new Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 60 },
    description: { type: String, trim: true, default: '', maxlength: 160 },
    category: { type: String, enum: FOOD_CATEGORIES, required: true },
    isVeg: { type: Boolean, default: true },
    priceInr: { type: Number, required: true, min: 1 },
    imageUrl: { type: String, trim: true, default: '' },
    imagePublicId: { type: String, default: '' }, // Cloudinary id of an uploaded photo; '' for pasted links and older items
    stockCap: { type: Number, default: null, min: 0 }, // null: unlimited
    maxPerBooking: { type: Number, default: 10, min: 1, max: 50 },
    isActive: { type: Boolean, default: true },
    sortOrder: { type: Number, default: 0 },
    // Bumped by every booking that orders this item (see holdSeats), like PassTier.rev.
    rev: { type: Number, default: 0 },
  },
  { timestamps: true },
);

export type FoodItemDoc = InferSchemaType<typeof foodItemSchema>;
export const FoodItem = model('FoodItem', foodItemSchema);
