'use strict';
// node --test server/test.js   (fake Book and Go, never touches the real calendar)
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { createApp, createNotifier, publicAccounts } = require('./index');
const { KrossApiError, bangkokDate } = require('./kross-client');

const tomorrow = bangkokDate(1);

function fakeApi(over = {}) {
  let holdId = 110;
  const calls = [];
  const rec = (name, result) => async (...args) => {
    calls.push([name, ...args]);
    return typeof result === 'function' ? result(...args) : result;
  };
  const api = {
    getAvailability: rec('availability', { available_slots: [
      { court_id: 1031, booking_id: 938, date: tomorrow, start_time: '09:00:00', end_time: '10:00:00', duration: 60, price: 800 },
      { court_id: 1032, booking_id: 986, date: tomorrow, start_time: '09:00:00', end_time: '10:00:00', duration: 60, price: 2200 },
    ] }),
    getCoachAvailability: rec('coaches', { availableSlots: [1, 2].map((n) => ({
      id: n, full_name: 'SECRET NAME', lessonVariants: [{ duration: 60, price: 2200 }],
      courtsByDuration: [{ duration: 60, courts: [{ id: 1032, timings: [{ date: tomorrow, available_time_slots: ['18:00:00'] }] }] }],
    })) }),
    getSessions: rec('sessions', { sessions: [{ id: 7, type: 'lesson', name: 'Barbell Club', date: tomorrow,
      start_time: '19:00', end_time: '20:00', price: 600, spots_left: 4, full: false, coaches: ['SECRET NAME'], description: 'SECRET NAME' }] }),
    createHold: rec('hold', () => ({ hold_id: ++holdId })),
    createCoachHold: rec('coachHold', { hold_id: 222 }),
    createCheckoutLink: rec('checkout', { amount: 800, checkout_url: 'https://pay.example/x', expires_at: '2030-01-01T00:00:00Z' }),
    getHold: rec('getHold', { status: 'held', expires_at: null, customer_id: 9 }),
    releaseHold: rec('release', {}),
    bookPlace: rec('place', { place_id: '7.1.abc', status: 'held', amount: 600, checkout_url: 'https://pay.example/y', customer_id: 9 }),
    getPlace: rec('getPlace', { status: 'paid' }),
    releasePlace: rec('releasePlace', {}),
    ...over,
  };
  return { api, calls };
}

async function start(t, over, options = {}) {
  const fake = fakeApi(over);
  const server = http.createServer(createApp({ api: over === null ? null : fake.api, secret: 's', log: () => {}, ...options }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => { server.closeAllConnections(); server.close(); });
  const call = async (path, body, headers = {}) => {
    const res = await fetch(base + path, body === undefined ? { headers }
      : { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
    const text = await res.text();
    return { code: res.status, text, body: JSON.parse(text) };
  };
  return { ...fake, call, };
}

const person = { name: 'Test Person', email: 'test@example.com', phone: '081 234 5678' };
const court = { ...person, service: 'court', date: tomorrow, start: '09:00:00', minutes: 60 };

test('times: only the chosen space, no ids or coach names', async (t) => {
  const s = await start(t, {});
  const court_ = await s.call(`/api/booking/times?service=court&date=${tomorrow}`);
  assert.deepStrictEqual(court_.body.times, [{ start: '09:00:00', end: '10:00:00', minutes: 60, price: 800 }]);
  const pt = await s.call(`/api/booking/times?service=pt&date=${tomorrow}`);
  assert.deepStrictEqual(pt.body.times, [{ start: '18:00:00', end: '19:00:00', minutes: 60, price: 2200 }]);
  const list = await s.call('/api/booking/sessions');
  assert.ok(!(pt.text + list.text).includes('SECRET'));
});

test('hold, pay link, status, release', async (t) => {
  const s = await start(t, {});
  const r = await s.call('/api/booking/hold', court);
  assert.strictEqual(r.code, 200);
  assert.strictEqual(r.body.checkoutUrl, 'https://pay.example/x');
  const sent = s.calls.find((c) => c[0] === 'hold')[1];
  assert.strictEqual(sent.booking_id, 938);
  assert.strictEqual(sent.customer_phone, '+66812345678');
  const st = await s.call('/api/booking/status', { ref: r.body.ref });
  assert.strictEqual(st.body.status, 'held');
  assert.strictEqual(r.body.secondsLeft, 600);
  assert.strictEqual(sent.ttl_minutes, 10);
  assert.strictEqual((await s.call('/api/booking/release', { ref: r.body.ref })).body.status, 'released');
});

test('coach booking uses a free coach and tries the next if taken', async (t) => {
  let n = 0;
  const s = await start(t, { createCoachHold: async () => {
    if (n++ === 0) throw new KrossApiError('taken', { status: 409 });
    return { hold_id: 222 };
  } });
  const r = await s.call('/api/booking/hold', { ...person, service: 'pt', date: tomorrow, start: '18:00:00', minutes: 60 });
  assert.strictEqual(r.code, 200);
  assert.strictEqual(n, 2);
});

test('class places: listed sessions only, no customer id returned', async (t) => {
  const s = await start(t, {});
  const r = await s.call('/api/booking/hold', { ...person, sessionId: 7 });
  assert.strictEqual(r.code, 200);
  assert.ok(!r.text.includes('customer_id'));
  assert.strictEqual((await s.call('/api/booking/status', { ref: r.body.ref })).body.status, 'paid');
  assert.strictEqual((await s.call('/api/booking/hold', { ...person, sessionId: 999 })).code, 409);
});

test('references cannot be forged; no confirm route', async (t) => {
  const s = await start(t, {});
  const forged = `${Buffer.from('["hold",111]').toString('base64url')}.nope`;
  for (const ref of [forged, '111', '']) {
    assert.strictEqual((await s.call('/api/booking/release', { ref })).code, 400);
  }
  assert.strictEqual((await s.call('/api/booking/cancel', { ref: forged })).code, 400);
  for (const path of ['/api/booking/confirm', '/api/bookings/111/cancel']) {
    assert.strictEqual((await s.call(path, { ref: 'x' })).code, 404);
  }
  assert.ok(!s.calls.some((c) => c[0] === 'release'));
});

test('bad input and non-JSON posts are refused before Book and Go', async (t) => {
  const s = await start(t, {});
  assert.strictEqual((await s.call('/api/booking/hold', { ...court, email: 'nope' })).code, 400);
  assert.strictEqual((await s.call('/api/booking/hold', { ...court, date: '2000-01-01' })).code, 400);
  assert.strictEqual((await s.call('/api/booking/hold', court, { 'Content-Type': 'text/plain' })).code, 415);
  assert.ok(!s.calls.some((c) => c[0] === 'hold'));
});

test('one visitor cannot block the calendar', async (t) => {
  const s = await start(t, {});
  const codes = [];
  for (let i = 0; i < 3; i++) codes.push((await s.call('/api/booking/hold', court, { 'x-real-ip': '1.1.1.1' })).code);
  assert.deepStrictEqual(codes, [200, 200, 429]);
});

test('if the payment link fails the hold is released', async (t) => {
  const s = await start(t, { createCheckoutLink: async () => { throw new KrossApiError('boom', { status: 500 }); } });
  const r = await s.call('/api/booking/hold', court);
  assert.strictEqual(r.code, 502);
  assert.ok(s.calls.some((c) => c[0] === 'release'));
});

test('without a key, booking is off but the server runs', async (t) => {
  const s = await start(t, null);
  assert.strictEqual((await s.call('/api/booking/config')).code, 503);
  assert.deepStrictEqual((await s.call('/api/health')).body, { ok: true, booking: false });
});

test('an unpaid time is released at the limit', async (t) => {
  const s = await start(t, {}, { holdMs: 40 });
  await s.call('/api/booking/hold', court);
  await s.call('/api/booking/hold', { ...person, sessionId: 7 });
  await new Promise((r) => setTimeout(r, 120));
  assert.ok(s.calls.some((c) => c[0] === 'release'));
  assert.ok(s.calls.some((c) => c[0] === 'releasePlace'));
});

test('after a restart, the next status check releases an overdue time', async (t) => {
  let clock = Date.now();
  const s = await start(t, {}, { now: () => clock });
  const r = await s.call('/api/booking/hold', court);
  clock += 10 * 60_000;
  assert.strictEqual((await s.call('/api/booking/status', { ref: r.body.ref })).body.status, 'released');
});

test('a paid booking is never released', async (t) => {
  let paid = false;
  const s = await start(t, {
    releaseHold: async () => { paid = true; throw new KrossApiError('already paid', { status: 409 }); },
    getHold: async () => ({ status: paid ? 'paid' : 'held' }),
  }, { holdMs: 0 });
  const r = await s.call('/api/booking/hold', court);
  assert.strictEqual((await s.call('/api/booking/status', { ref: r.body.ref })).body.status, 'paid');
});

test('class list: one per class, described, without coaches', async (t) => {
  const one = { type: 'lesson', name: 'Athlete Lab', description: 'Speed.', price: 600, capacity: 6, coaches: ['SECRET NAME'] };
  const s = await start(t, { getSessions: async () => ({ sessions: [one, one, { ...one, name: 'No text', description: '' }] }) });
  const r = await s.call('/api/booking/classes');
  assert.deepStrictEqual(r.body.classes, [{ name: 'Athlete Lab', description: 'Speed.', price: 600, capacity: 6 }]);
});

async function paidBooking(t, service, over = {}) {
  let clock = Date.now();
  const cancelled = [];
  const start_ = Date.parse(`${tomorrow}T09:00:00+07:00`);
  const slot = { court_id: { court: 1031, icebath: 1034, opengym: 1200 }[service], booking_id: 1, date: tomorrow,
    start_time: '09:00:00', end_time: '10:00:00', duration: 60, price: 500 };
  const s = await start(t, {
    getAvailability: async () => ({ available_slots: [slot] }),
    getHold: async () => ({ status: 'paid', date: tomorrow, start_time: '09:00:00', end_time: '10:00:00', amount: 500 }),
    cancelBooking: async (id) => { cancelled.push(id); return { refunded_to_wallet: 0 }; },
    ...over,
  }, { now: () => clock });
  clock = start_ - 48 * 3600000;
  // the calendar lists use the real date, so book with "now" just before the slot list is filtered
  const { body } = await s.call('/api/booking/hold', { ...person, service, date: tomorrow, start: '09:00:00', minutes: 60 });
  return { ...s, ref: body.ref, cancelled, hoursBefore: (h) => { clock = start_ - h * 3600000; } };
}

for (const [service, notice] of [['court', 24], ['icebath', 12], ['opengym', 12]]) {
  test(`${service}: cancel online until ${notice} hours before, not after`, async (t) => {
    const s = await paidBooking(t, service);
    s.hoursBefore(notice - 0.1);
    assert.strictEqual((await s.call('/api/booking/manage', { ref: s.ref })).body.canCancel, false);
    assert.strictEqual((await s.call('/api/booking/cancel', { ref: s.ref })).code, 409);
    assert.strictEqual(s.cancelled.length, 0);
    s.hoursBefore(notice + 0.1);
    const seen = await s.call('/api/booking/manage', { ref: s.ref });
    assert.strictEqual(seen.body.canCancel, true);
    assert.strictEqual(seen.body.noticeHours, notice);
    assert.strictEqual((await s.call('/api/booking/cancel', { ref: s.ref })).body.status, 'cancelled');
    assert.strictEqual(s.cancelled.length, 1);
  });
}

test('an unpaid booking cannot be "cancelled", a class place cannot be cancelled online', async (t) => {
  const s = await paidBooking(t, 'court', {
    getHold: async () => ({ status: 'held', date: tomorrow, start_time: '09:00:00' }),
  });
  assert.strictEqual((await s.call('/api/booking/cancel', { ref: s.ref })).code, 409);
  const place = await s.call('/api/booking/hold', { ...person, email: 'b@example.com', sessionId: 7 }, { 'x-real-ip': '2.2.2.2' });
  assert.strictEqual((await s.call('/api/booking/cancel', { ref: place.body.ref })).code, 409);
  assert.strictEqual(s.cancelled.length, 0);
});

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
function inbox() {
  const mail = [];
  return { mail, notify: async (subject, text) => { mail.push({ subject, text }); } };
}

test('one email to the team when paid, even if the customer closes the page', async (t) => {
  const box = inbox();
  let paid = false;
  const s = await start(t, { getHold: async () => ({ status: paid ? 'paid' : 'held' }) },
    { notify: box.notify, watchMs: 15 });
  const r = await s.call('/api/booking/hold', { ...court, name: 'Test\r\nPerson' });
  await wait(50);
  assert.strictEqual(box.mail.length, 0);
  paid = true;
  await wait(60);
  await s.call('/api/booking/status', { ref: r.body.ref });
  assert.strictEqual(box.mail.length, 1);
  assert.match(box.mail[0].subject, /^New booking: Pickleball court, \d{4}-\d{2}-\d{2} 09:00$/);
  for (const part of ['Name: Test Person', 'test@example.com', '+66812345678', 'THB 800', 'Booking number: 111']) {
    assert.ok(box.mail[0].text.includes(part), part);
  }
});

test('class places are announced too, unpaid times are not', async (t) => {
  const box = inbox();
  const s = await start(t, {}, { notify: box.notify, watchMs: 15, holdMs: 100 });
  await s.call('/api/booking/hold', { ...person, sessionId: 7 }); // the fake says paid
  await s.call('/api/booking/hold', court); // never paid: released at the limit
  await wait(180);
  assert.deepStrictEqual(box.mail.map((m) => m.subject.split(',')[0]), ['New booking: Barbell Club']);
});

test('paid at the last moment: found when the release is refused', async (t) => {
  const box = inbox();
  let paid = false;
  const s = await start(t, {
    releaseHold: async () => { paid = true; throw new KrossApiError('paid', { status: 409 }); },
    getHold: async () => ({ status: paid ? 'paid' : 'held' }),
  }, { notify: box.notify, watchMs: 60_000, holdMs: 30 });
  await s.call('/api/booking/hold', court);
  await wait(100);
  assert.strictEqual(box.mail.length, 1);
});

test('the team is told about an online cancellation', async (t) => {
  const box = inbox();
  const s = await start(t, {
    getHold: async () => ({ status: 'paid', date: bangkokDate(5), start_time: '09:00:00', amount: 800 }),
    cancelBooking: async () => ({}),
  }, { notify: box.notify, watchMs: 60_000 });
  const r = await s.call('/api/booking/hold', court);
  await s.call('/api/booking/cancel', { ref: r.body.ref });
  assert.ok(box.mail.some((m) => m.subject.startsWith('CANCELLED: Pickleball court')));
});

test('the email goes to Resend with the key in the header only', async () => {
  let seen;
  const send = createNotifier({ key: 're_test', to: 'a@b.co', from: 'x@y.co',
    fetchImpl: async (url, init) => { seen = { url, init }; return { ok: true }; } });
  await send('Subject', 'Text');
  assert.strictEqual(seen.url, 'https://api.resend.com/emails');
  assert.strictEqual(seen.init.headers.Authorization, 'Bearer re_test');
  assert.deepStrictEqual(JSON.parse(seen.init.body), { from: 'x@y.co', to: ['a@b.co'], subject: 'Subject', text: 'Text' });
});

test('a secret Supabase key is never sent to the browser', () => {
  const jwt = (role) => `x.${Buffer.from(JSON.stringify({ role })).toString('base64url')}.y`;
  assert.strictEqual(publicAccounts('https://a.supabase.co', 'sb_secret_abc'), null);
  assert.strictEqual(publicAccounts('https://a.supabase.co', jwt('service_role')), null);
  assert.strictEqual(publicAccounts('', 'sb_publishable_abc'), null);
  assert.deepStrictEqual(publicAccounts('https://a.supabase.co/', jwt('anon')).url, 'https://a.supabase.co');
});

test('never lists or holds a time outside opening hours', async (t) => {
  const tomorrow = bangkokDate(1);
  const slot = (start_time, end_time) => ({ court_id: 1034, booking_id: 1, date: tomorrow, start_time, end_time, duration: 60, price: 500 });
  const api = {
    getAvailability: async () => ({ available_slots: [
      slot('07:00:00', '08:00:00'), slot('07:30:00', '08:30:00'), slot('08:00:00', '09:00:00'),
      slot('21:00:00', '22:00:00'), slot('21:30:00', '22:30:00'), slot('22:00:00', '23:00:00'), slot('23:00:00', '00:00:00'),
    ] }),
    createHold: async () => { throw new Error('must not be called'); },
  };
  const server = http.createServer(createApp({ api, secret: 'x', log: () => {} }));
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/api/booking`;
  const list = await (await fetch(`${base}/times?service=icebath&date=${tomorrow}`)).json();
  assert.deepEqual(list.times.map((x) => x.start.slice(0, 5)), ['08:00', '21:00']);
  const res = await fetch(`${base}/hold`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ service: 'icebath', date: tomorrow, start: '07:00:00', minutes: 60, name: 'Test Person', email: 't@example.com', phone: '0812345678' }),
  });
  assert.equal(res.status, 409);
});
