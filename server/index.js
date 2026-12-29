'use strict';
// Booking backend for krosspark.club. Holds the Book and Go key; the browser never sees it.
// Public surface is deliberately small: list times, hold + pay, check status, release unpaid,
// and cancel a paid booking early enough (only with the signed link given to whoever booked it).
const http = require('node:http');
const crypto = require('node:crypto');
const { createClient, bangkokDate } = require('./kross-client');

const SPACES = { court: 1031, icebath: 1034, opengym: 1200 };
const COACHED = { pt: 'Fitness', coaching: 'Pickleball' };
const WINDOW_DAYS = 10;
const HOLD_MINUTES = 10;  // the most an unpaid time stays blocked
// Opening hours (Bangkok). Book and Go can list times outside them; we never offer or hold those.
const OPENS = '08:00';
const CLOSES = '22:00';
const whileOpen = (start, end) => {
  const [from, to] = [start.slice(0, 5), end.slice(0, 5)];
  return from >= OPENS && from < to && to <= CLOSES;
};
// Hours before the start when online cancellation closes.
const NOTICE_HOURS = { court: 24, pt: 24, coaching: 24, icebath: 12, opengym: 12 };
const MINUTE = 60_000;
const SERVICE_NAMES = {
  court: 'Pickleball court', icebath: 'Ice bath', opengym: 'Open gym', pt: 'Personal training',
  coaching: 'Pickleball coaching', classes: 'Fitness class',
};
const oneLine = (v) => String(v ?? '').replace(/[\r\n\t]+/g, ' ').trim();

// Emails to the team, sent through Resend (https://resend.com/docs/api-reference/emails/send-email).
function createNotifier({ key, to, from, fetchImpl = fetch }) {
  return async (subject, text) => {
    const res = await fetchImpl('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, to: [to], subject, text }),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`Resend answered ${res.status}`);
  };
}

// Only a public (publishable or anon) Supabase key may reach the browser.
function publicAccounts(url, key) {
  if (!url || !key) return null;
  let role = '';
  try { role = JSON.parse(Buffer.from(key.split('.')[1], 'base64url').toString()).role; } catch { /* not a JWT */ }
  if (key.startsWith('sb_secret_') || role === 'service_role') {
    console.error('SUPABASE_PUBLISHABLE_KEY is a secret key: accounts are switched off.');
    return null;
  }
  return { url: url.replace(/\/+$/, ''), key };
}

class UserError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function bangkokNow(ms) {
  return new Date(ms + 7 * 3600000).toISOString().slice(11, 16);
}

function addMinutes(time, minutes) {
  const [h, m] = time.split(':').map(Number);
  const total = h * 60 + m + minutes;
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}:00`;
}

// Sliding-window counter, in memory (one container).
function limiter(max, windowMs) {
  const hits = new Map();
  return (key, now) => {
    const recent = (hits.get(key) || []).filter((t) => now - t < windowMs);
    if (recent.length >= max) return false;
    recent.push(now);
    hits.set(key, recent);
    if (hits.size > 5000) hits.delete(hits.keys().next().value);
    return true;
  };
}

function createApp({
  api, secret, now = Date.now, log = console.error, holdMs = HOLD_MINUTES * MINUTE,
  notify = null, accounts = null, watchMs = 20_000,
}) {
  const readLimit = limiter(90, MINUTE);
  const statusLimit = limiter(40, MINUTE);
  const holdLimit = limiter(6, 10 * MINUTE);      // booking attempts per visitor
  const holdGlobal = limiter(60, 60 * MINUTE);    // whole site: protects the live calendar
  const open = new Map();                         // ref -> { ip, email, until }: unpaid holds
  const cache = new Map();
  const waiting = new Map();                      // booking -> details for the team email
  const announced = new Set();

  function cached(key, ttl, load) {
    const hit = cache.get(key);
    if (hit && now() < hit.until) return hit.value;
    const value = load();
    cache.set(key, { until: now() + ttl, value });
    value.catch(() => cache.delete(key));
    return value;
  }

  // A reference is signed so visitors can't guess other people's booking numbers.
  const mac = (data) => crypto.createHmac('sha256', secret).update(data).digest('base64url');
  function sign(kind, id, deadline, service) {
    const data = Buffer.from(JSON.stringify([kind, id, deadline, service])).toString('base64url');
    return `${data}.${mac(data)}`;
  }
  function unsign(ref) {
    const [data, sig] = String(ref || '').split('.');
    const good = data && sig && sig.length === mac(data).length
      && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(mac(data)));
    if (!good) throw new UserError(400, 'Unknown booking reference.');
    const [kind, id, deadline, service] = JSON.parse(Buffer.from(data, 'base64url').toString());
    return { kind, id, deadline, service };
  }

  // Book and Go can stretch a hold by up to 20 minutes once payment opens, so we end it ourselves.
  // It refuses (409) to release anything already paid, so a paid booking is never touched.
  // One email to the team per paid booking, retried if the mail service is down.
  function send(subject, text, retries = 3) {
    if (!notify) return log(`email is off, not sent: ${subject}`);
    notify(subject, text).catch((err) => {
      log(`could not send "${subject}": ${err.message}`);
      if (retries) setTimeout(() => send(subject, text, retries - 1), MINUTE).unref();
    });
  }

  function announce(kind, id, booking = {}, service) {
    const key = `${kind}:${id}`;
    if (announced.has(key)) return;
    announced.add(key);
    // After a restart the customer's details are gone: the date and booking number still go out.
    const info = waiting.get(key) || {
      service, date: booking.date, start: booking.start_time, end: booking.end_time, amount: booking.amount,
    };
    waiting.delete(key);
    const title = info.title || SERVICE_NAMES[info.service] || 'Booking';
    const when = `${info.date || '?'} ${String(info.start || '').slice(0, 5)}`;
    send(`New booking: ${title}, ${when}`, [
      `Service: ${title}`,
      `When: ${when}${info.end ? ` to ${String(info.end).slice(0, 5)}` : ''} (Bangkok)`,
      `Amount: ${info.amount ? `THB ${info.amount}, paid online` : 'free'}`,
      `Name: ${info.name || 'see Book and Go'}`,
      `Email: ${info.email || 'see Book and Go'}`,
      `Phone: ${info.phone || 'see Book and Go'}`,
      kind === 'place' ? 'Type: class place' : `Booking number: ${id}`,
    ].join('\n'));
  }

  const isPaid = (status) => status === 'paid' || status === 'confirmed';

  // There are no webhooks, so look for the payment ourselves, even if the customer closes the page.
  function watch(kind, id) {
    const until = now() + holdMs + 5 * MINUTE;
    const timer = setInterval(async () => {
      const key = `${kind}:${id}`;
      if (!waiting.has(key) || now() > until) return clearInterval(timer);
      try {
        const booking = await (kind === 'place' ? api.getPlace(id) : api.getHold(id));
        if (isPaid(booking.status)) announce(kind, id, booking);
        else if (booking.status === 'released') waiting.delete(key);
      } catch (err) {
        log(`could not check ${kind} ${id}: ${err.message}`);
      }
    }, watchMs);
    timer.unref();
  }

  async function expire(kind, id, ref) {
    try {
      if (kind === 'place') await api.releasePlace(id);
      else await api.releaseHold(id);
    } catch (err) {
      if (err.status !== 409) throw err;
      const booking = await (kind === 'place' ? api.getPlace(id) : api.getHold(id));
      if (isPaid(booking.status)) announce(kind, id, booking, unsign(ref).service);
      return false;
    }
    waiting.delete(`${kind}:${id}`);
    open.delete(ref);
    cache.clear();
    return true;
  }

  function expireLater(kind, id, ref, delay, retries = 3) {
    setTimeout(() => {
      expire(kind, id, ref).catch((err) => {
        log(`could not release ${kind} ${id}: ${err.message}`);
        if (retries) expireLater(kind, id, ref, 15_000, retries - 1);
      });
    }, delay).unref();
  }

  // Signed reference, countdown and release timer for a new unpaid booking.
  function pending(kind, id, service, details) {
    const ref = sign(kind, id, now() + holdMs, service);
    waiting.set(`${kind}:${id}`, details);
    watch(kind, id);
    expireLater(kind, id, ref, holdMs);
    return { ref, secondsLeft: Math.round(holdMs / 1000) };
  }

  const today = () => bangkokDate(0);
  const lastDay = () => bangkokDate(WINDOW_DAYS);
  function checkDate(date) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '') || date < today() || date > lastDay()) {
      throw new UserError(400, `Pick a date in the next ${WINDOW_DAYS} days.`);
    }
    return date;
  }
  const upcoming = (date, time) => date > today() || time.slice(0, 5) > bangkokNow(now());

  // Free times for one service on one day. Coached services also carry coach ids (server only).
  async function freeTimes(service, date) {
    checkDate(date);
    const slots = new Map();
    if (Object.hasOwn(SPACES, service)) {
      const data = await cached(`a:${date}`, 20_000, () => api.getAvailability({ date }));
      for (const s of data.available_slots) {
        if (s.court_id !== SPACES[service] || s.date !== date) continue;
        slots.set(`${s.start_time}/${s.duration}`, {
          start: s.start_time, end: s.end_time, minutes: s.duration, price: s.price, raw: s,
        });
      }
    } else if (Object.hasOwn(COACHED, service)) {
      const data = await cached(`c:${service}:${date}`, 30_000,
        () => api.getCoachAvailability({ date, sport_name: COACHED[service] }));
      for (const coach of data.availableSlots) {
        for (const group of coach.courtsByDuration || []) {
          const variant = (coach.lessonVariants || []).find((v) => v.duration === group.duration);
          if (!variant) continue;
          for (const court of group.courts) {
            for (const timing of court.timings) {
              if (timing.date !== date) continue;
              for (const start of timing.available_time_slots) {
                const key = `${start}/${group.duration}`;
                const slot = slots.get(key) || {
                  start, end: addMinutes(start, group.duration), minutes: group.duration,
                  price: variant.price, coaches: [],
                };
                slot.price = Math.min(slot.price, variant.price);
                if (!slot.coaches.includes(coach.id)) slot.coaches.push(coach.id);
                slots.set(key, slot);
              }
            }
          }
        }
      }
    } else {
      throw new UserError(400, 'Unknown service.');
    }
    return [...slots.values()]
      .filter((s) => upcoming(date, s.start) && whileOpen(s.start, s.end))
      .sort((a, b) => a.start.localeCompare(b.start) || a.minutes - b.minutes);
  }

  // Coach names and descriptions are dropped on purpose (site rule: never name coaches).
  async function sessions() {
    const data = await cached('sessions', 2 * MINUTE,
      () => api.getSessions({ from: today(), to: lastDay() }));
    return data.sessions
      .filter((s) => upcoming(s.date, s.start_time) && whileOpen(s.start_time, s.end_time))
      .map((s) => ({
        id: s.id, type: s.type, name: s.name, date: s.date, start: s.start_time, end: s.end_time,
        price: s.price, spotsLeft: s.spots_left, full: Boolean(s.full),
      }));
  }

  // One entry per class that Book and Go has scheduled (next 90 days) and described.
  async function classes() {
    const data = await cached('classes', 10 * MINUTE,
      () => api.getSessions({ from: today(), to: bangkokDate(89) }));
    const list = new Map();
    for (const s of data.sessions) {
      const description = String(s.description || '').trim();
      if (s.type === 'lesson' && description && !list.has(s.name)) {
        list.set(s.name, { name: s.name, description, price: s.price, capacity: s.capacity });
      }
    }
    return [...list.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  function customer(body) {
    const name = String(body.name || '').trim();
    const email = String(body.email || '').trim().toLowerCase();
    let phone = String(body.phone || '').replace(/[\s\-().]/g, '');
    if (name.length < 2 || name.length > 80) throw new UserError(400, 'Enter your full name.');
    if (email.length > 120 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new UserError(400, 'Enter a valid email.');
    }
    if (/^0\d{8,9}$/.test(phone)) phone = `+66${phone.slice(1)}`;
    if (!/^\+\d{8,15}$/.test(phone)) throw new UserError(400, 'Enter your phone number with country code.');
    return { customer_name: name, customer_email: email, customer_phone: phone };
  }

  async function holdSlot(body, who) {
    const times = await freeTimes(body.service, body.date);
    const slot = times.find((s) => s.start === body.start && s.minutes === body.minutes);
    if (!slot) throw new UserError(409, 'That time was just taken. Pick another one.');

    let held;
    if (slot.raw) {
      const s = slot.raw;
      held = await api.createHold({
        court_id: s.court_id, booking_id: s.booking_id, date: s.date,
        start_time: s.start_time, end_time: s.end_time, ttl_minutes: HOLD_MINUTES, ...who,
      });
    } else {
      const coaches = [...slot.coaches].sort(() => Math.random() - 0.5).slice(0, 3);
      for (let i = 0; !held; i++) {
        try {
          held = await api.createCoachHold({
            coach_id: coaches[i], date: body.date, start_time: slot.start, end_time: slot.end,
            duration_minutes: slot.minutes, ttl_minutes: HOLD_MINUTES, ...who,
          });
        } catch (err) {
          if (err.status !== 409 || i === coaches.length - 1) throw err;
        }
      }
    }
    try {
      const pay = await api.createCheckoutLink(held.hold_id);
      const details = {
        service: body.service, date: body.date, start: slot.start, end: slot.end, amount: pay.amount,
        name: oneLine(who.customer_name), email: who.customer_email, phone: who.customer_phone,
      };
      return {
        ...pending('hold', held.hold_id, body.service, details), status: 'held', amount: pay.amount,
        checkoutUrl: pay.checkout_url,
      };
    } catch (err) {
      await api.releaseHold(held.hold_id).catch(() => {});
      throw err;
    }
  }

  async function holdPlace(body, who) {
    const session = (await sessions()).find((s) => s.id === body.sessionId);
    if (!session) throw new UserError(409, 'That session is no longer open.');
    if (session.full) throw new UserError(409, 'That session is full.');
    const place = await api.bookPlace(session.id, { ...who, ttl_minutes: HOLD_MINUTES });
    const unpaid = place.status === 'held';
    const details = {
      service: 'classes', title: oneLine(session.name), date: session.date, start: session.start,
      end: session.end, amount: place.amount,
      name: oneLine(who.customer_name), email: who.customer_email, phone: who.customer_phone,
    };
    if (!unpaid) {
      waiting.set(`place:${place.place_id}`, details);
      announce('place', place.place_id);
    }
    return {
      ...(unpaid ? pending('place', place.place_id, 'classes', details)
        : { ref: sign('place', place.place_id, 0, 'classes') }),
      status: place.status, amount: place.amount, checkoutUrl: place.checkout_url || null,
    };
  }

  async function createBooking(body, ip) {
    const who = customer(body);
    const t = now();
    for (const [ref, h] of open) if (h.until < t) open.delete(ref);
    const mine = [...open.values()].filter((h) => h.ip === ip || h.email === who.customer_email);
    if (mine.length >= 2) {
      throw new UserError(429, 'You already have times waiting for payment. Pay or cancel those first.');
    }
    if (!holdLimit(ip, t) || !holdGlobal('all', t)) {
      throw new UserError(429, 'Too many booking attempts. Try again in a few minutes or message us on LINE.');
    }
    const result = body.sessionId !== undefined ? await holdPlace(body, who) : await holdSlot(body, who);
    cache.clear();
    if (result.status === 'held') {
      open.set(result.ref, { ip, email: who.customer_email, until: t + holdMs });
    }
    return result;
  }

  async function status(ref) {
    const { kind, id, deadline, service } = unsign(ref);
    const read = () => (kind === 'place' ? api.getPlace(id) : api.getHold(id));
    const booking = await read();
    let { status: state } = booking;
    // Covers a server restart, which loses the timer.
    if (state === 'held' && now() >= deadline) {
      state = (await expire(kind, id, ref)) ? 'released' : (await read()).status;
    }
    if (state !== 'held') open.delete(ref);
    if (isPaid(state)) announce(kind, id, booking, service);
    return { status: state, secondsLeft: Math.max(0, Math.round((deadline - now()) / 1000)) };
  }

  async function release(ref) {
    const { kind, id } = unsign(ref);
    if (kind === 'place') await api.releasePlace(id);
    else await api.releaseHold(id); // Book and Go refuses (409) if it is already paid
    open.delete(ref);
    cache.clear();
    return { status: 'released' };
  }

  // What the holder of a booking link may see, and whether they can still cancel.
  async function manage(ref) {
    const { kind, id, service } = unsign(ref);
    if (kind === 'place') { // the API cannot cancel a paid class place, so it is shown only
      const p = await api.getPlace(id);
      return {
        status: p.status, service: 'classes', name: p.name, date: p.date, start: p.start_time,
        end: p.end_time, amount: p.amount, noticeHours: 24, canCancel: false,
      };
    }
    const b = await api.getHold(id);
    const noticeHours = NOTICE_HOURS[service] ?? 24;
    const starts = Date.parse(`${b.date}T${b.start_time}+07:00`);
    const paid = b.status === 'paid' || b.status === 'confirmed';
    return {
      status: b.status, service, date: b.date, start: b.start_time, end: b.end_time, amount: b.amount,
      noticeHours, canCancel: paid && starts - now() >= noticeHours * 60 * MINUTE,
    };
  }

  // The notice period is checked here, from Book and Go's own start time, never from the browser.
  // Cancelling frees the slot but does not return the money: Kross refunds from its admin.
  async function cancel(ref) {
    if (unsign(ref).kind === 'place') {
      throw new UserError(409, 'Class bookings cannot be cancelled online. Message us on LINE.');
    }
    const booking = await manage(ref);
    if (booking.status === 'released') return { status: 'cancelled', refundedToWallet: 0 };
    if (booking.status === 'held') throw new UserError(409, 'This booking is not paid yet.');
    if (!booking.canCancel) {
      throw new UserError(409, `Online cancellation closes ${booking.noticeHours} hours before the start.`);
    }
    const { id } = unsign(ref);
    const result = await api.cancelBooking(id);
    cache.clear();
    const title = SERVICE_NAMES[booking.service] || 'Booking';
    const when = `${booking.date} ${String(booking.start).slice(0, 5)}`;
    send(`CANCELLED: ${title}, ${when}`, [
      'A customer cancelled online. The money is NOT returned automatically:',
      'refund it from the Book and Go admin if your rules say so.',
      '',
      `Service: ${title}`,
      `When: ${when} (Bangkok)`,
      `Amount paid: THB ${booking.amount}`,
      `Booking number: ${id}`,
    ].join('\n'));
    return { status: 'cancelled', refundedToWallet: result?.refunded_to_wallet || 0 };
  }

  async function route(method, url, body, ip) {
    const t = now();
    const path = url.pathname;
    if (path === '/api/health') return { ok: true, booking: Boolean(api) };
    if (!api) throw new UserError(503, 'Online booking is not available right now.');
    if (method === 'GET') {
      if (!readLimit(ip, t)) throw new UserError(429, 'Slow down a moment and try again.');
      if (path === '/api/booking/config') return { today: today(), lastDay: lastDay(), accounts };
      if (path === '/api/booking/times') {
        const times = await freeTimes(url.searchParams.get('service'), url.searchParams.get('date'));
        return { times: times.map(({ start, end, minutes, price }) => ({ start, end, minutes, price })) };
      }
      if (path === '/api/booking/sessions') return { sessions: await sessions() };
      if (path === '/api/booking/classes') return { classes: await classes() };
    }
    if (method === 'POST') {
      if (path === '/api/booking/hold') return createBooking(body, ip);
      if (!statusLimit(ip, t)) throw new UserError(429, 'Slow down a moment and try again.');
      if (path === '/api/booking/status') return status(body.ref);
      if (path === '/api/booking/release') return release(body.ref);
      if (path === '/api/booking/manage') return manage(body.ref);
      if (path === '/api/booking/cancel') return cancel(body.ref);
    }
    throw new UserError(404, 'Not found.');
  }

  function failure(err) {
    if (err instanceof UserError) return [err.status, err.message];
    log(`booking error: ${err.status || ''} ${err.method || ''} ${err.path || ''} ${err.message}`);
    if (err.outcomeUnknown) {
      return [502, 'We could not confirm that. Please check with us on LINE before trying again.'];
    }
    if (err.status === 409) return [409, err.message]; // Book and Go asks for this message to be shown
    if (err.status === 429) return [429, 'Booking is busy. Try again in a moment.'];
    return [502, 'Online booking is not available right now. Book on the app or message us on LINE.'];
  }

  return async function handle(req, res) {
    let code = 200;
    let out;
    try {
      let body = {};
      if (req.method === 'POST') {
        // JSON only: stops other websites from posting forms at this endpoint.
        if (!String(req.headers['content-type']).startsWith('application/json')) {
          throw new UserError(415, 'Send JSON.');
        }
        let raw = '';
        for await (const chunk of req) {
          raw += chunk;
          if (raw.length > 4096) throw new UserError(413, 'Request too large.');
        }
        try { body = JSON.parse(raw) || {}; } catch { throw new UserError(400, 'Invalid request.'); }
      }
      const ip = req.headers['x-real-ip'] || req.socket?.remoteAddress || 'unknown';
      out = await route(req.method, new URL(req.url, 'http://local'), body, ip);
    } catch (err) {
      const [status, message] = failure(err);
      code = status;
      out = { error: message };
    }
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(out));
  };
}

module.exports = { createApp, createNotifier, publicAccounts };

if (require.main === module) {
  const key = (process.env.KROSS_API_KEY || '').trim();
  if (!key) console.error('KROSS_API_KEY is not set: online booking is switched off.');
  const env = (name) => (process.env[name] || '').trim();
  const mailKey = env('RESEND_API_KEY');
  if (!mailKey) console.error('RESEND_API_KEY is not set: booking emails are switched off.');
  const app = createApp({
    api: key ? createClient({ apiKey: key, baseUrl: process.env.KROSS_API_URL || undefined }) : null,
    secret: crypto.createHash('sha256').update(`ref:${key}`).digest(),
    accounts: publicAccounts(env('SUPABASE_URL'), env('SUPABASE_PUBLISHABLE_KEY')),
    notify: mailKey ? createNotifier({
      key: mailKey,
      to: env('NOTIFY_EMAIL') || 'krosspark2026@gmail.com',
      from: env('NOTIFY_FROM') || 'KROSS PARK website <onboarding@resend.dev>',
    }) : null,
  });
  // Fixed: nginx.conf proxies to 3000. Not PORT, which Coolify sets to the public port nginx already uses.
  http.createServer(app).listen(3000, '127.0.0.1');
}
