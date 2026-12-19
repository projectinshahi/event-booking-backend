import { Router } from 'express';
import { createOrder, getBooking, listPasses, verifyPayment } from '../controllers/bookingController.js';
import { listFood } from '../controllers/foodController.js';
import { liveFood, livePasses } from '../models/Booking.js';
import { sendOtp, verifyOtp } from '../controllers/otpController.js';
import { liveStream } from '../lib/liveEvents.js';
import { rateLimit } from '../middleware/rateLimit.js';

const FIFTEEN_MIN = 15 * 60_000;

// Mounted at /api
const router = Router();
router.get('/passes', listPasses);
router.get('/food', listFood);
router.get('/events/stream', liveStream('public', livePasses, liveFood)); // the pass list and menu, live on the booking page
// Per client IP, on top of the per-email 60s resend cooldown and 5 tries per code.
router.post('/bookings/send-otp', rateLimit(10, FIFTEEN_MIN), sendOtp);
router.post('/bookings/verify-otp', rateLimit(30, FIFTEEN_MIN), verifyOtp);
router.post('/bookings/create-order', createOrder);
router.post('/bookings/verify-payment', verifyPayment);
router.get('/bookings/:bookingCode', getBooking);

export default router;
