import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import type { Request, Response } from 'express';
import { broadcastLiveEvent, closeLiveStreams, liveStream } from './lib/liveEvents.js';

function connect(channel: 'public' | 'admin') {
  const req = new EventEmitter();
  const res = { headers: {} as Record<string, string>, out: '', ended: false } as Record<string, any>;
  res.writeHead = (_status: number, h: Record<string, string>) => Object.assign(res.headers, h);
  res.write = (chunk: string) => ((res.out += chunk), true);
  res.end = () => (res.ended = true);
  liveStream(channel)(req as unknown as Request, res as unknown as Response);
  return { req, res, got: (e: string) => res.out.includes(`event: ${e}\n`) };
}

test('live events: each channel gets only its own events, closed streams drop out, shutdown ends the rest', () => {
  const visitor = connect('public');
  const organizer = connect('admin');
  assert.equal(visitor.res.headers['Content-Type'], 'text/event-stream');
  assert.match(visitor.res.headers['Cache-Control'], /no-transform/);

  broadcastLiveEvent('admin', 'checkin:updated');
  assert.ok(organizer.got('checkin:updated') && !visitor.got('checkin:updated'), 'check-ins stay on the admin channel');

  broadcastLiveEvent('both', 'passes:updated');
  assert.ok(organizer.got('passes:updated') && visitor.got('passes:updated'), "'both' reaches both");

  visitor.req.emit('close');
  broadcastLiveEvent('public', 'bookings:updated');
  assert.ok(!visitor.got('bookings:updated'), 'a closed tab is no longer written to');

  closeLiveStreams();
  assert.ok(organizer.res.ended, 'shutdown ends open streams');
  broadcastLiveEvent('admin', 'bookings:updated');
  assert.ok(!organizer.got('bookings:updated'));
});
