import { Router } from 'express';
import {
  confirmCheckIn,
  createTicket,
  deskPaymentStatus,
  getSummary,
  listAllPasses,
  listBookings,
  markPaid,
  releaseDeskPayment,
  resendPassEmail,
  undoCheckIn,
  updatePass,
  verifyCheckIn,
  verifyDeskPayment,
} from '../controllers/adminController.js';
import { createFood, deleteFood, listAllFood, updateFood, uploadFoodImageHandler } from '../controllers/foodController.js';
import { sendOtp, verifyOtp } from '../controllers/otpController.js';
import { liveStream } from '../lib/liveEvents.js';
import { adminAuth } from '../middleware/adminAuth.js';

// Mounted at /api/admin
const router = Router();
router.use(adminAuth);
router.get('/events/stream', liveStream('admin'));
router.get('/summary', getSummary);
router.get('/bookings', listBookings);
// The desk's guest OTP: the public handlers, without the per-IP limit (every desk shares the admin server's IP).
// The per-email resend cooldown and tries per code still apply.
router.post('/otp/send', sendOtp);
router.post('/otp/verify', verifyOtp);
router.post('/bookings', createTicket);
// A desk UPI ticket's Razorpay Checkout: its signed answer, the desk asking, and releasing the seats.
router.post('/bookings/:bookingCode/payment', verifyDeskPayment);
router.get('/bookings/:bookingCode/payment', deskPaymentStatus);
router.delete('/bookings/:bookingCode/payment', releaseDeskPayment);
router.patch('/bookings/:bookingCode/mark-paid', markPaid);
router.post('/bookings/:bookingCode/resend-email', resendPassEmail);
router.get('/passes', listAllPasses);
router.patch('/passes/:tierId', updatePass);
router.get('/food', listAllFood);
router.post('/food', createFood);
router.post('/food/upload-image', uploadFoodImageHandler);
router.patch('/food/:id', updateFood);
router.delete('/food/:id', deleteFood);
router.get('/checkin/verify', verifyCheckIn);
router.post('/checkin/confirm', confirmCheckIn);
router.post('/checkin/undo', undoCheckIn);

export default router;
