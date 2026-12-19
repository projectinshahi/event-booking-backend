import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Request, Response } from 'express';
import jwt from 'jsonwebtoken';

process.env.JWT_SECRET = 'test-secret-that-is-at-least-32-characters-long';
const { adminAuth, ADMIN_AUDIENCE } = await import('./middleware/adminAuth.js');
const { verifiedEmail } = await import('./controllers/otpController.js');
const { attendeeAuth } = await import('./middleware/attendeeAuth.js');

const secret = process.env.JWT_SECRET;
const adminToken = jwt.sign({ sub: '1', email: 'org@x.in', name: 'Org', role: 'organizer' }, secret, { audience: ADMIN_AUDIENCE, expiresIn: '1h' });
const emailToken = jwt.sign({ email: 'guest@x.in' }, secret, { audience: 'email-verify', expiresIn: '30m' });
const attendeeToken = jwt.sign({ email: 'guest@x.in', bookingCode: 'WS-DEC24-ABCDEF' }, secret, { audience: 'attendee', expiresIn: '1h' });

function run(headers: Record<string, string>, middleware = adminAuth) {
  const req = { get: (h: string) => headers[h.toLowerCase()] } as unknown as Request;
  let status = 200;
  const res = { status: (s: number) => ((status = s), res), json: () => res } as unknown as Response;
  let passed = false;
  middleware(req, res, () => (passed = true));
  return { passed, status, admin: req.admin, attendee: req.attendee };
}

test('admin session: cookie or bearer admin token gets in, nothing else does', () => {
  assert.equal(run({ cookie: `other=1; ws_admin_token=${adminToken}` }).admin?.email, 'org@x.in');
  assert.equal(run({ authorization: `Bearer ${adminToken}` }).passed, true);

  assert.equal(run({}).status, 401);
  assert.equal(run({ authorization: `Bearer ${emailToken}` }).status, 401, 'email-verify token is not a session');
  assert.equal(run({ cookie: `ws_admin_token=${adminToken}x` }).status, 401, 'tampered');
  const wrongKey = jwt.sign({ sub: '1', role: 'organizer' }, 'another-secret-another-secret-123', { audience: ADMIN_AUDIENCE });
  assert.equal(run({ authorization: `Bearer ${wrongKey}` }).status, 401, 'signed with another secret');
  const expired = jwt.sign({ sub: '1', exp: Math.floor(Date.now() / 1000) - 10 }, secret, { audience: ADMIN_AUDIENCE });
  assert.equal(run({ authorization: `Bearer ${expired}` }).status, 401, 'expired');
});

test('attendee session: only an attendee token opens /my-pass, and it never opens the admin', () => {
  assert.equal(run({ cookie: `a=1; ws_user_token=${attendeeToken}` }, attendeeAuth).attendee?.email, 'guest@x.in');
  assert.equal(run({ authorization: `Bearer ${attendeeToken}` }, attendeeAuth).passed, true);

  assert.equal(run({}, attendeeAuth).status, 401);
  assert.equal(run({ authorization: `Bearer ${adminToken}` }, attendeeAuth).status, 401, 'admin token is not an attendee session');
  assert.equal(run({ authorization: `Bearer ${emailToken}` }, attendeeAuth).status, 401, 'an email proof alone is not a session');
  assert.equal(run({ cookie: `ws_user_token=${attendeeToken}x` }, attendeeAuth).status, 401, 'tampered');
  assert.equal(run({ authorization: `Bearer ${attendeeToken}` }).status, 401, 'attendee token is not an admin session');
});

test('email verification token: only an email-verify token vouches for an email', () => {
  assert.equal(verifiedEmail(emailToken), 'guest@x.in');
  assert.equal(verifiedEmail(adminToken), null, 'admin token is not an email proof');
  assert.equal(verifiedEmail(attendeeToken), null, 'attendee token is not an email proof');
  assert.equal(verifiedEmail(undefined), null);
  assert.equal(verifiedEmail(emailToken.slice(0, -2)), null);
});

test('rate limit: the request past the cap gets 429 with Retry-After, per key, until the window resets', async () => {
  const { rateLimit } = await import('./middleware/rateLimit.js');
  const limit = rateLimit(2, 50, (req) => req.ip!);
  const hit = (ip: string) => {
    let status = 200;
    const headers: Record<string, string> = {};
    const res = { status: (s: number) => ((status = s), res), json: () => res, set: (k: string, v: string) => (headers[k] = v) } as unknown as Response;
    let passed = false;
    limit({ ip } as Request, res, () => (passed = true));
    return { passed, status, retryAfter: headers['Retry-After'] };
  };
  assert.equal(hit('1.1.1.1').passed, true);
  assert.equal(hit('1.1.1.1').passed, true);
  const blocked = hit('1.1.1.1');
  assert.equal(blocked.status, 429);
  assert.equal(blocked.retryAfter, '1');
  assert.equal(hit('2.2.2.2').passed, true, 'other clients are unaffected');
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(hit('1.1.1.1').passed, true, 'window reset');
});

test('booking lookup: admin, the buyer for that email, or the right ?t= QR token; nothing else', async () => {
  const { canViewBooking } = await import('./controllers/bookingController.js');
  const qrToken = 'a'.repeat(32);
  const paid = { email: 'guest@x.in', qrToken };
  const can = (headers: Record<string, string>, query: Record<string, unknown> = {}, booking: { email: string; qrToken?: string | null } = paid) =>
    canViewBooking({ get: (h: string) => headers[h.toLowerCase()], query } as unknown as Request, booking);

  assert.equal(can({}), false, 'no proof');
  assert.equal(can({}, { t: qrToken }), true, 'emailed ?t= link');
  assert.equal(can({}, { t: 'b'.repeat(32) }), false, 'wrong token');
  assert.equal(can({}, { t: qrToken.slice(1) }), false, 'shorter token');
  assert.equal(can({}, { t: 'é'.repeat(32) }), false, 'same length in characters, not bytes: no throw');
  assert.equal(can({}, { t: [qrToken, qrToken] }), false, 'repeated ?t=');
  assert.equal(can({}, { t: '' }, { email: 'guest@x.in', qrToken: null }), false, 'unpaid booking has no token to match');

  assert.equal(can({ cookie: `ws_user_token=${attendeeToken}` }), true, "buyer's /my-pass session");
  assert.equal(can({ authorization: `Bearer ${attendeeToken}` }), true, 'same session through the Next.js proxy');
  assert.equal(can({ cookie: `ws_user_token=${attendeeToken}` }, {}, { email: 'someone@else.in', qrToken }), false, "another buyer's booking");
  assert.equal(can({ cookie: `ws_admin_token=${adminToken}` }), true, 'organizer or staff');
  assert.equal(can({ authorization: `Bearer ${emailToken}` }), false, 'email-verify token is not a session');
});

test('emails: pass link carries the QR token; OTP email has subject, light-only html, code and text fallback', async () => {
  process.env.FRONTEND_URL = 'https://wabisabi.in/, http://localhost:3000';
  const { passUrl } = await import('./config/email.js');
  assert.equal(passUrl('WS-DEC24-AB12CD', 'f00d'), 'https://wabisabi.in/pass/WS-DEC24-AB12CD?t=f00d');

  // The email itself, as it would go to Resend.
  const { sendPassEmail } = await import('./config/email.js');
  Object.assign(process.env, { RESEND_API_KEY: 're_test', EMAIL_FROM: 'Wabi-Sabi <t@x.in>' });
  const realFetch = globalThis.fetch;
  let sent = '';
  globalThis.fetch = (async (_url: string, init: { body: string }) => ((sent = init.body), new Response('{}'))) as unknown as typeof fetch;
  try {
    const pass = { bookingCode: 'WS-DEC24-AB12CD', fullName: 'Asha', email: 'asha@x.in', passName: 'Premium Pass', seats: 1, totalAmountInr: 2499 };
    await sendPassEmail({ ...pass, qrToken: 'f00d' });
    assert.ok(JSON.parse(sent).html.includes('href="https://wabisabi.in/pass/WS-DEC24-AB12CD?t=f00d"'), 'button opens the pass');
    await sendPassEmail({ ...pass, qrToken: null });
    assert.ok(JSON.parse(sent).html.includes('href="https://wabisabi.in/my-pass"'), 'no token: falls back to /my-pass');
    assert.equal(JSON.parse(sent).text, undefined, 'pass email is html only');
    assert.equal(JSON.parse(sent).attachments, undefined, 'no passes, no images');

    // One QR per seat, numbered, as inline images the html points at.
    const passes = [1, 2, 3].map((i) => ({ passCode: `WS-DEC24-AB12CD-${i}`, seatIndex: i, qrToken: String(i).repeat(32) }));
    await sendPassEmail({ ...pass, seats: 3, qrToken: 'f00d', passes, foodItems: [{ name: 'Masala Chai', quantity: 2 }], foodTotalInr: 120 });
    const mail = JSON.parse(sent);
    assert.equal(mail.subject, 'Your Wabi-Sabi passes (3): WS-DEC24-AB12CD');
    assert.deepEqual(mail.attachments.map((x: { content_id: string }) => x.content_id), ['pass-1', 'pass-2', 'pass-3']);
    const pngs = mail.attachments.map((x: { content: string }) => Buffer.from(x.content, 'base64'));
    assert.ok(pngs.every((png: Buffer) => png.subarray(1, 4).toString() === 'PNG'), 'real PNGs');
    assert.equal(new Set(pngs.map((png: Buffer) => png.toString('base64'))).size, 3, 'three different QR codes');
    for (const i of [1, 2, 3]) {
      assert.ok(mail.html.includes(`PASS ${i} OF 3`) && mail.html.includes(`src="cid:pass-${i}"`) && mail.html.includes(`WS-DEC24-AB12CD-${i}`), `pass ${i}`);
    }
    assert.ok(mail.html.includes('2× Masala Chai'), 'food summary');
    assert.ok(!mail.html.includes('1'.repeat(32)), 'QR tokens only inside the images');

    const { sendOtpEmail } = await import('./config/email.js');
    await sendOtpEmail('asha@x.in', '048213');
    const otp = JSON.parse(sent);
    assert.equal(otp.subject, 'Your Wabi-Sabi verification code: 048213');
    assert.ok(otp.html.includes('<meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light">'));
    assert.ok(/user-select:all;-webkit-user-select:all">048213<\/span>/.test(otp.html), 'code is one selectable run');
    assert.ok(otp.html.includes('Valid for 10 minutes') && otp.html.includes('Didn&rsquo;t request this?') && otp.html.includes('tel:+919898675423'));
    assert.ok(otp.text.startsWith('Your Wabi-Sabi verification code: 048213\n') && otp.text.includes('+91 9898675423'), 'plain-text fallback');
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.RESEND_API_KEY;
    delete process.env.EMAIL_FROM;
  }
});
