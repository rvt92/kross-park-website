'use strict';
// Kross Park partner booking API (Book and Go, v1.1). Server-side only.

const BASE_URL = 'https://api.bookandgo.app/api/v1/partners/56';
const LOCATION_ID = 290;

class KrossApiError extends Error {
  constructor(message, { status, method, path, outcomeUnknown = false } = {}) {
    super(message);
    this.name = 'KrossApiError';
    this.status = status;             // HTTP status, undefined if no answer came back
    this.method = method;
    this.path = path;
    this.outcomeUnknown = outcomeUnknown; // true: a POST may or may not have gone through
  }
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^\d{2}:\d{2}:\d{2}$/;

function need(obj, fields) {
  const missing = fields.filter((f) => obj[f] === undefined || obj[f] === null || obj[f] === '');
  if (missing.length) throw new TypeError(`Missing: ${missing.join(', ')}`);
}

function checkFormats(obj) {
  for (const f of ['date', 'end_date', 'from', 'to']) {
    if (obj[f] !== undefined && !DATE.test(obj[f])) throw new TypeError(`${f} must be YYYY-MM-DD`);
  }
  for (const f of ['start_time', 'end_time', 'start_after', 'start_before']) {
    if (obj[f] !== undefined && !TIME.test(obj[f])) throw new TypeError(`${f} must be HH:mm:ss`);
  }
  const ttl = obj.ttl_minutes;
  if (ttl !== undefined && !(Number.isInteger(ttl) && ttl >= 1 && ttl <= 30)) {
    throw new TypeError('ttl_minutes must be a whole number from 1 to 30');
  }
}

const id = (value) => {
  if (value === undefined || value === null || value === '') throw new TypeError('Missing id');
  return encodeURIComponent(String(value));
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function createClient({ apiKey, baseUrl = BASE_URL, fetchImpl = fetch, timeoutMs = 15000, retryDelayMs = 2000 } = {}) {
  if (!apiKey) throw new Error('No API key. Put it in the .env file as KROSS_API_KEY=...');

  async function request(method, path, { query, body } = {}) {
    const url = new URL(baseUrl + path);
    for (const [k, v] of Object.entries(query || {})) {
      if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
    }
    const headers = { 'x-api-key': apiKey, Accept: 'application/json' };
    if (body) headers['Content-Type'] = 'application/json';

    // Only reads are retried after "429 Too many requests". A POST is never repeated automatically.
    const attempts = method === 'GET' ? 3 : 1;
    for (let attempt = 1; ; attempt++) {
      let res, text;
      try {
        res = await fetchImpl(url, {
          method,
          headers,
          body: body ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(timeoutMs),
        });
        text = await res.text();
      } catch (err) {
        throw new KrossApiError(`Could not reach Book and Go: ${err.cause?.message || err.message}`, {
          method, path, outcomeUnknown: method !== 'GET',
        });
      }
      if (res.status === 429 && attempt < attempts) {
        await sleep(retryDelayMs * attempt);
        continue;
      }
      let json;
      try { json = JSON.parse(text); } catch { json = undefined; }
      if (!res.ok || !json || json.error) {
        throw new KrossApiError(json?.message || `HTTP ${res.status}: unexpected response`, {
          status: res.status, method, path, outcomeUnknown: method !== 'GET' && (res.status >= 500 || res.ok && !json),
        });
      }
      return json.data !== undefined ? json.data : json;
    }
  }

  const get = (path, query) => request('GET', path, { query });
  const post = (path, body) => request('POST', path, { body });

  return {
    // ---------- Courts and spaces ----------
    async getAvailability(params = {}) {
      need(params, ['date']);
      checkFormats(params);
      return get('/availability', { location_id: LOCATION_ID, ...params });
    },

    // Pass a slot exactly as it came from getAvailability, plus the customer's details.
    async createHold(slot) {
      need(slot, ['court_id', 'booking_id', 'date', 'start_time', 'end_time']);
      checkFormats(slot);
      const fields = ['court_id', 'booking_id', 'date', 'start_time', 'end_time',
        'customer_email', 'customer_name', 'customer_phone', 'ttl_minutes'];
      const body = { location_id: LOCATION_ID };
      for (const f of fields) if (slot[f] !== undefined) body[f] = slot[f];
      return post('/holds', body);
    },

    // ---------- Trainers and coaches ----------
    async getCoachAvailability(params = {}) {
      need(params, ['date', 'sport_name']);
      checkFormats(params);
      return get('/coach-availability', { location_id: LOCATION_ID, ...params });
    },

    async createCoachHold(booking) {
      need(booking, ['coach_id', 'date', 'start_time', 'end_time', 'duration_minutes']);
      checkFormats(booking);
      return post('/coach-holds', { players: 1, ...booking, location_id: LOCATION_ID });
    },

    // ---------- Payment, status, release, cancel (courts and coaches) ----------
    async getHold(holdId) { return get(`/holds/${id(holdId)}`); },

    async createCheckoutLink(holdId) { return post(`/holds/${id(holdId)}/checkout-link`); },

    // Pay at the club. "paid" is deliberately impossible to send: the docs say
    // Kross must enable it first. Customer details are only needed if the hold has no email.
    async confirmPayAtClub(holdId, customer = {}) {
      const body = { payment_status: 'pending' };
      for (const f of ['customer_email', 'customer_name', 'customer_phone']) {
        if (customer[f] !== undefined) body[f] = customer[f];
      }
      return post(`/holds/${id(holdId)}/confirm`, body);
    },

    async releaseHold(holdId) { return post(`/holds/${id(holdId)}/release`); },

    async cancelBooking(bookingId) { return post(`/bookings/${id(bookingId)}/cancel`); },

    // Polls until the hold is no longer "held" (paid, released or confirmed).
    async waitForPayment(holdId, { intervalMs = 7000, maxMs = 55 * 60 * 1000, onCheck } = {}) {
      const stopAt = Date.now() + maxMs;
      for (;;) {
        const hold = await get(`/holds/${id(holdId)}`);
        onCheck?.(hold);
        if (hold.status !== 'held' || Date.now() >= stopAt) return hold;
        await sleep(intervalMs);
      }
    },

    // ---------- Group classes and events ----------
    async getSessions(params = {}) {
      checkFormats(params);
      return get('/sessions', { location_id: LOCATION_ID, ...params });
    },

    async bookPlace(sessionId, customer = {}) {
      need(customer, ['customer_email']);
      checkFormats(customer);
      return post(`/sessions/${id(sessionId)}/places`, customer);
    },

    async getPlace(placeId) { return get(`/places/${id(placeId)}`); },

    async releasePlace(placeId) { return post(`/places/${id(placeId)}/release`); },

    // ---------- Other lists ----------
    async getLocations() { return get('/locations'); },
    async getCourts() { return get('/courts', { location_id: LOCATION_ID }); },
    async getCoaches() { return get('/coaches'); }, // all Kross coaches, not only Kross Park
  };
}

// Today's date in Bangkok, plus an offset in days. Bangkok is UTC+7 all year. Computed directly
// because slim Node builds (Alpine) format locale dates differently.
function bangkokDate(offsetDays = 0) {
  return new Date(Date.now() + 7 * 3600000 + offsetDays * 86400000).toISOString().slice(0, 10);
}

module.exports = { createClient, KrossApiError, bangkokDate, BASE_URL, LOCATION_ID };
