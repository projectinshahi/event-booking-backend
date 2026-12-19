import express, { type ErrorRequestHandler } from 'express';
import cors from 'cors';
import mongoose from 'mongoose';
import { ZodError } from 'zod';
import { connectDB, disconnectDB } from './config/db.js';
import { closeLiveStreams } from './lib/liveEvents.js';
import { razorpayWebhook } from './controllers/webhookController.js';
import { backfillPasses } from './models/Booking.js';
import { seedPassTiers } from './models/PassTier.js';
import bookingRoutes from './routes/bookingRoutes.js';
import adminRoutes from './routes/adminRoutes.js';
import adminAuthRoutes from './routes/adminAuthRoutes.js';
import attendeeRoutes from './routes/attendeeRoutes.js';

const REQUIRED_ENV = ['MONGODB_URI', 'FRONTEND_URL', 'RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET', 'RAZORPAY_WEBHOOK_SECRET', 'JWT_SECRET'];
// In development, OTPs are logged to the console, so email can stay unconfigured.
if (process.env.NODE_ENV !== 'development') REQUIRED_ENV.push('RESEND_API_KEY', 'EMAIL_FROM');
const missing = REQUIRED_ENV.filter((k) => !process.env[k]);
if (missing.length) {
  console.error(`Missing env vars: ${missing.join(', ')} (see .env.example)`);
  process.exit(1);
}
if (process.env.JWT_SECRET!.length < 32) {
  console.error('JWT_SECRET must be at least 32 characters (e.g. node -e "console.log(crypto.randomBytes(48).toString(\'base64url\'))")');
  process.exit(1);
}

const app = express();
app.disable('x-powered-by');
// Behind a load balancer (Render, Railway, nginx...) set TRUST_PROXY to its hop count, usually 1, so rate
// limits see the client IP rather than the balancer's.
const trustProxy = process.env.TRUST_PROXY;
if (trustProxy) app.set('trust proxy', /^\d+$/.test(trustProxy) ? Number(trustProxy) : trustProxy);
// Exact origins only: "https://site.app/" would never match a browser's Origin header, so trailing slashes go.
app.use(cors({ origin: process.env.FRONTEND_URL!.split(',').map((s) => s.trim().replace(/\/+$/, '')), credentials: true }));

// Must come before express.json(): the HMAC is computed over the exact raw bytes.
app.post('/api/webhooks/razorpay', express.raw({ type: 'application/json' }), razorpayWebhook);

app.use(express.json({ limit: '20kb' }));
app.use('/api', bookingRoutes);
app.use('/api/attendee', attendeeRoutes);
app.use('/api/admin/auth', adminAuthRoutes); // before adminRoutes, which requires a session
app.use('/api/admin', adminRoutes);
app.use((_req, res) => {
  res.status(404).json({ error: 'Not found' });
});

const errorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
  if (err instanceof ZodError) {
    res.status(400).json({
      error: 'Invalid request',
      issues: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    });
    return;
  }
  if (err instanceof mongoose.Error.ValidationError || err instanceof mongoose.Error.CastError) {
    res.status(400).json({ error: err.message });
    return;
  }
  if (err?.expose && err.status < 500) {
    res.status(err.status).json({ error: err.message }); // malformed JSON, body too large
    return;
  }
  console.error(err);
  // Razorpay SDK rejects with { statusCode, error: { description } } rather than an Error.
  const gateway = Boolean(err?.error?.description);
  res.status(gateway ? 502 : 500).json({ error: gateway ? 'Payment gateway error, please retry' : 'Something went wrong' });
};
app.use(errorHandler);

await connectDB();
await seedPassTiers(); // no-op once tiers exist
const backfill = () => backfillPasses().then((n) => n && console.log(`Gave ${n} older paid bookings their per-seat passes`));
await backfill();
// ponytail: once more after a deploy's overlap, for payments the old instance settled without passes; drop after the event.
setTimeout(() => backfill().catch(console.error), 120_000).unref();
const port = Number(process.env.PORT) || 4000;
const server = app.listen(port, () => console.log(`Wabi-Sabi API listening on :${port}`));

const shutdown = (signal: string) => {
  console.log(`${signal} received, shutting down`);
  closeLiveStreams(); // open streams would hold server.close() until the 10s force-exit
  server.close(() => {
    disconnectDB().finally(() => process.exit(0));
  });
  setTimeout(() => process.exit(1), 10_000).unref();
};
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
