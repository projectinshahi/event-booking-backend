import type { Request, Response } from 'express';

// Server-Sent Events: "something changed" signals with no data. Each screen refetches through its normal
// (authorized) endpoint, so nothing private ever rides the stream and a stale open admin stream leaks nothing.
// ponytail: in-memory, so one server process. Running several instances needs Redis pub/sub between them.

type Channel = 'public' | 'admin';
export type LiveEvent = 'passes:updated' | 'bookings:updated' | 'checkin:updated';

const clients: Record<Channel, Set<Response>> = { public: new Set(), admin: new Set() };
const MAX_PUBLIC = 2000; // anyone can open one; past this, new visitors just miss live updates (503, no retry)
const HEARTBEAT_MS = 25_000;

/** GET handler for one channel. Admin's is mounted behind adminAuth. */
export const liveStream = (channel: Channel) => (req: Request, res: Response) => {
  if (channel === 'public' && clients.public.size >= MAX_PUBLIC) {
    res.status(503).json({ error: 'Live updates are busy right now' });
    return;
  }
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform', // no-transform: no proxy may gzip (and so hold back) events
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 5000\n\n'); // the browser's reconnect delay after a dropped connection
  clients[channel].add(res);
  req.on('close', () => clients[channel].delete(res));
};

export function broadcastLiveEvent(channel: Channel | 'both', event: LiveEvent) {
  const message = `event: ${event}\ndata: {}\n\n`;
  for (const c of channel === 'both' ? (['public', 'admin'] as const) : [channel]) {
    for (const res of clients[c]) res.write(message);
  }
}

/** Seat counts moved (a checkout started or failed, a booking turned paid): visitors and organizers refetch. */
export function bookingsChanged() {
  broadcastLiveEvent('public', 'passes:updated');
  broadcastLiveEvent('admin', 'bookings:updated');
}

/** Ends every stream so server.close() isn't held open by them; browsers reconnect to the next process. */
export function closeLiveStreams() {
  for (const set of Object.values(clients)) {
    for (const res of set) res.end();
    set.clear();
  }
}

// A comment line every 25s keeps Render's and other proxies' idle timeouts from cutting quiet streams.
setInterval(() => {
  for (const set of Object.values(clients)) for (const res of set) res.write(': heartbeat\n\n');
}, HEARTBEAT_MS).unref();
