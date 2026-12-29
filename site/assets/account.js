// Website accounts. The browser talks to Supabase Auth directly, so passwords never reach our server.
// Upcoming bookings are kept on the account itself (user_metadata.bookings): no database table to manage.
(function () {
  'use strict';
  var KEY = 'kpSession';
  var cfg = null, session = null;

  function save(s) {
    session = s;
    try {
      if (s) localStorage.setItem(KEY, JSON.stringify(s));
      else localStorage.removeItem(KEY);
    } catch (e) { /* private mode: signed in until the page closes */ }
  }
  function load() { try { return JSON.parse(localStorage.getItem(KEY)); } catch (e) { return null; } }

  var MESSAGES = {
    invalid_credentials: 'That email and password do not match.',
    email_not_confirmed: 'Please confirm your email first. We sent you a link.',
    user_already_exists: 'There is already an account with this email. Sign in instead.',
    weak_password: 'Choose a longer password: at least 8 characters.',
    over_email_send_rate_limit: 'Too many emails sent. Please try again in a few minutes.',
    over_request_rate_limit: 'Too many tries. Please wait a few minutes.',
    same_password: 'Choose a password you have not used before.',
  };

  function call(path, method, body, token) {
    var headers = { apikey: cfg.key, 'Content-Type': 'application/json' };
    if (token) headers.Authorization = 'Bearer ' + token;
    return fetch(cfg.url + '/auth/v1/' + path, { method: method, headers: headers, body: body && JSON.stringify(body) })
      .then(function (r) {
        return r.text().then(function (text) {
          var d = {};
          try { d = JSON.parse(text) || {}; } catch (e) { /* empty answer */ }
          if (!r.ok) {
            var err = new Error(MESSAGES[d.error_code] || 'That did not work. Please try again, or continue as guest.');
            err.status = r.status;
            throw err;
          }
          return d;
        });
      });
  }

  function keep(d) {
    save({ access: d.access_token, refresh: d.refresh_token, until: Date.now() + (d.expires_in || 3600) * 1000, user: d.user });
    return d.user;
  }

  // A valid access token, renewed when it is about to run out.
  function token() {
    if (!session) return Promise.reject(new Error('Please sign in again.'));
    if (session.until > Date.now() + 60000) return Promise.resolve(session.access);
    return call('token?grant_type=refresh_token', 'POST', { refresh_token: session.refresh })
      .then(function (d) { keep(d); return d.access_token; })
      .catch(function (e) { if (e.status === 400 || e.status === 401) save(null); throw e; });
  }

  function fetchUser() {
    return token().then(function (t) { return call('user', 'GET', null, t); })
      .then(function (user) { session.user = user; save(session); return user; });
  }

  function updateUser(change) {
    return token().then(function (t) { return call('user', 'PUT', change, t); })
      .then(function (user) { session.user = user; save(session); return user; });
  }

  function back() { return encodeURIComponent(location.origin + '/book'); }
  function meta() { return (session && session.user && session.user.user_metadata) || {}; }
  function upcoming(list) { return (list || []).filter(function (b) { return b.starts > Date.now(); }); }

  // One change at a time, so two quick ones cannot overwrite each other.
  var queue = Promise.resolve();
  function change(edit) {
    queue = queue.catch(function () {}).then(function () {
      return fetchUser().then(function () {
        return updateUser({ data: { bookings: upcoming(edit(meta().bookings || [])).slice(-20) } });
      });
    });
    return queue;
  }

  window.kpAccount = {
    // returns what the link in a Supabase email asked for: 'signed-in', 'new-password', an error text or null
    init: function (config, hash) {
      cfg = config;
      if (!cfg) return Promise.resolve(null);
      session = load();
      var p = new URLSearchParams(hash || '');
      if (p.get('error_description')) return Promise.resolve('That email link no longer works. Sign in, or ask for a new one.');
      if (p.get('access_token')) {
        save({ access: p.get('access_token'), refresh: p.get('refresh_token'),
          until: Date.now() + Number(p.get('expires_in') || 3600) * 1000, user: null });
        return fetchUser().then(function () {
          return p.get('type') === 'recovery' ? 'new-password' : 'signed-in';
        }).catch(function () { save(null); return null; });
      }
      return Promise.resolve(null);
    },
    on: function () { return !!cfg; },
    user: function () {
      if (!cfg || !session || !session.user) return null;
      return { email: session.user.email, name: meta().name || '', phone: meta().phone || '' };
    },
    bookings: function () {
      if (!cfg || !session) return Promise.resolve([]);
      return fetchUser().then(function () { return upcoming(meta().bookings); }).catch(function () { return []; });
    },
    remember: function (entry) {
      return change(function (list) { return list.filter(function (b) { return b.ref !== entry.ref; }).concat(entry); });
    },
    forget: function (ref) {
      if (!cfg || !session) return Promise.resolve();
      return change(function (list) { return list.filter(function (b) { return b.ref !== ref; }); });
    },
    signIn: function (email, password) {
      return call('token?grant_type=password', 'POST', { email: email, password: password }).then(keep);
    },
    register: function (name, email, phone, password) {
      return call('signup?redirect_to=' + back(), 'POST', { email: email, password: password, data: { name: name, phone: phone } })
        .then(function (d) {
          if (d.access_token) { keep(d); return true; }
          return false; // the email has to be confirmed first
        });
    },
    recover: function (email) { return call('recover?redirect_to=' + back(), 'POST', { email: email }); },
    setPassword: function (password) { return updateUser({ password: password }); },
    signOut: function () {
      var t = session && session.access;
      save(null);
      if (t) call('logout?scope=local', 'POST', null, t).catch(function () {});
    },
  };
})();
