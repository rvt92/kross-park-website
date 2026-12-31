// Online booking page. Talks only to our own /api/booking; all text from the API is set with textContent.
(function () {
  'use strict';
  var root = document.getElementById('booking');
  if (!root) return;
  function $(id) { return document.getElementById(id); }
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }
  function baht(n) { return n ? '฿' + Number(n).toLocaleString('en-US') : 'Free'; }
  function track(name, data) { if (typeof gtag === 'function') gtag('event', name, data || {}); }
  function store(value) {
    try {
      if (value === undefined) return JSON.parse(sessionStorage.getItem('kpBooking'));
      if (value === null) sessionStorage.removeItem('kpBooking');
      else sessionStorage.setItem('kpBooking', JSON.stringify(value));
    } catch (e) { return null; }
  }
  function dayLabel(date) {
    return new Date(date + 'T12:00:00Z').toLocaleDateString('en-GB',
      { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
  }
  function api(path, body) {
    var opts = body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {};
    return fetch('/api/booking/' + path, opts).then(function (r) {
      return r.json().then(function (d) {
        if (!r.ok) { var e = new Error(d.error || 'Something went wrong.'); e.status = r.status; throw e; }
        return d;
      });
    });
  }

  var first = root.querySelector('[data-service]');
  var state = { service: first.dataset.service, date: null, choice: null, current: null };
  var poll = null, clock = null, loadNo = 0, managing = null;
  var account = window.kpAccount;
  var guest = false, mode = 'signin';
  var NAMES = { court: 'Pickleball court', icebath: 'Ice bath', opengym: 'Open gym', pt: 'Personal training', coaching: 'Pickleball coaching', classes: 'Fitness class' };
  var NOTICE = { court: 24, pt: 24, coaching: 24, icebath: 12, opengym: 12 };

  // Bookings made on this device, so they can be cancelled later. Kept in the browser only.
  function mine(list) {
    try {
      if (list === undefined) return JSON.parse(localStorage.getItem('kpMine')) || [];
      localStorage.setItem('kpMine', JSON.stringify(list.slice(-10)));
    } catch (e) { return []; }
  }
  function forget(ref) {
    mine(mine().filter(function (b) { return b.ref !== ref; }));
    account.forget(ref).catch(function () { /* it is dropped again next time */ });
  }
  // Signed in: kept on the account. Guest (or if that fails): kept on this device.
  function remember(entry) {
    var local = function () { mine(mine().concat(entry)); };
    if (account.user()) account.remember(entry).catch(local);
    else local();
  }
  function linkFor(ref) { return location.origin + '/book#manage=' + ref; }

  function show(step) {
    ['pick', 'who', 'account', 'details', 'pay', 'done', 'manage'].forEach(function (s) { $('step-' + s).hidden = s !== step; });
    if (step !== 'pick') $('step-' + step).scrollIntoView({ block: 'start' });
  }
  function message(text) { var m = $('bookMsg'); m.textContent = text || ''; m.hidden = !text; }

  function chips() {
    Array.prototype.forEach.call(root.querySelectorAll('[data-service]'), function (b) {
      b.setAttribute('aria-pressed', String(b.dataset.service === state.service));
    });
    Array.prototype.forEach.call($('dates').children, function (b) {
      b.setAttribute('aria-pressed', String(b.dataset.date === state.date));
    });
  }

  function slotButton(title, sub, onClick, disabled) {
    var b = el('button', 'slot');
    b.type = 'button';
    b.disabled = !!disabled;
    b.appendChild(el('strong', null, title));
    b.appendChild(el('span', null, sub));
    b.addEventListener('click', onClick);
    return b;
  }

  function duration(m) {
    return m % 60 ? m + ' min' : m / 60 + (m === 60 ? ' hour' : ' hours');
  }

  // Court and coaching times: pick how long first, then a start time under Morning, Afternoon or Evening.
  function showTimes(box, times) {
    box.textContent = '';
    if (!times.length) return;
    var lengths = times.map(function (t) { return t.minutes; })
      .filter(function (m, i, all) { return all.indexOf(m) === i; })
      .sort(function (a, b) { return a - b; });
    if (lengths.indexOf(state.minutes) < 0) state.minutes = lengths[0];
    function priceOf(m) {
      var prices = times.filter(function (t) { return t.minutes === m; }).map(function (t) { return t.price; });
      var low = Math.min.apply(null, prices);
      return (low === Math.max.apply(null, prices) ? '' : 'from ') + baht(low);
    }
    if (lengths.length > 1) {
      box.appendChild(el('p', 'times-label', 'How long?'));
      var row = el('div', 'chips');
      row.setAttribute('role', 'group');
      row.setAttribute('aria-label', 'How long');
      lengths.forEach(function (m) {
        var b = el('button', 'chip', duration(m) + ' \u00b7 ' + priceOf(m));
        b.type = 'button';
        b.setAttribute('aria-pressed', String(m === state.minutes));
        b.addEventListener('click', function () {
          state.minutes = m;
          showTimes(box, times);
          box.querySelector('.chip[aria-pressed="true"]').focus();
        });
        row.appendChild(b);
      });
      box.appendChild(row);
    } else {
      var heading = (state.service === 'opengym' || state.service === 'icebath')
        ? 'Tell us when you want to come'
        : duration(lengths[0]);
      box.appendChild(el('p', 'times-label', heading + ' \u00b7 ' + priceOf(lengths[0])));
    }
    var list = times.filter(function (t) { return t.minutes === state.minutes; });
    var mixed = priceOf(state.minutes).indexOf('from ') === 0;
    [['Morning', '00:00', '12:00'], ['Afternoon', '12:00', '17:00'], ['Evening', '17:00', '24:00']].forEach(function (part) {
      var group = list.filter(function (t) { return t.start >= part[1] && t.start < part[2]; });
      if (!group.length) return;
      box.appendChild(el('h3', 'times-part', part[0]));
      var grid = el('div', 'time-grid');
      group.forEach(function (t) {
        var from = t.start.slice(0, 5), to = t.end.slice(0, 5);
        grid.appendChild(slotButton(from, 'to ' + to + (mixed ? ' \u00b7 ' + baht(t.price) : ''), function () {
          choose({ date: state.date, start: t.start, minutes: t.minutes, price: t.price,
            label: NAMES[state.service] + ', ' + dayLabel(state.date) + ', ' + from + ' to ' + to });
        }));
      });
      box.appendChild(grid);
    });
  }

  function load() {
    var no = ++loadNo, box = $('slots');
    state.choice = null;
    chips();
    show('pick');
    box.className = state.service === 'classes' ? 'slots' : 'times';
    box.textContent = 'Loading...';
    var request = state.service === 'classes'
      ? api('sessions')
      : api('times?service=' + state.service + '&date=' + state.date);
    request.then(function (d) {
      if (no !== loadNo) return;
      box.textContent = '';
      if (d.times) showTimes(box, d.times);
      (d.sessions || []).filter(function (s) { return s.date === state.date; })
        .sort(function (a, b) { return a.start.localeCompare(b.start); }).forEach(function (s) {
        var left = s.full ? 'Full' : s.spotsLeft + ' places left';
        box.appendChild(slotButton(s.name, s.start + ' to ' + s.end + ' · ' + baht(s.price) + ' · ' + left, function () {
          choose({ sessionId: s.id, date: s.date, start: s.start, price: s.price, label: s.name + ', ' + dayLabel(s.date) + ' ' + s.start });
        }, s.full));
      });
      if (!box.children.length) {
        box.textContent = state.service === 'classes' ? 'No classes this day. Try another day.' : 'Nothing free here. Try another day.';
      }
    }).catch(function (e) {
      if (no !== loadNo) return;
      box.textContent = '';
      message(e.message);
    });
  }

  function choose(choice) {
    state.choice = choice;
    message('');
    $('summary').textContent = choice.label + ' · ' + baht(choice.price);
    $('whoSummary').textContent = $('summary').textContent;
    $('submitBtn').textContent = choice.price ? 'Continue to payment' : 'Confirm booking';
    if (account.on() && !account.user() && !guest) return show('who');
    details();
  }

  function details() {
    var user = account.user();
    if (user) {
      if (!$('bf-name').value) $('bf-name').value = user.name;
      if (!$('bf-email').value) $('bf-email').value = user.email;
      if (!$('bf-phone').value) $('bf-phone').value = user.phone;
    }
    show('details');
    ($('bf-name').value ? $('submitBtn') : $('bf-name')).focus({ preventScroll: true });
  }

  function accountBar() {
    var user = account.user();
    $('accountBar').hidden = !account.on();
    $('accountWho').textContent = user ? 'Signed in as ' + (user.name || user.email) : 'Have an account?';
    $('barSignIn').hidden = $('barRegister').hidden = !!user;
    $('barSignOut').hidden = !user;
  }

  var TITLES = { signin: ['Sign in', 'Sign in'], register: ['Create account', 'Create account'],
    forgot: ['Reset your password', 'Email me a link'], newpassword: ['Choose a new password', 'Save password'] };

  function note(text) { var n = $('accountNote'); n.textContent = text || ''; n.hidden = !text; }

  function openAccount(next) {
    if (state.current) return message('Pay or cancel your held time first.');
    mode = next;
    message('');
    note('');
    $('accountTitle').textContent = TITLES[mode][0];
    $('accountBtn').textContent = TITLES[mode][1];
    $('accountBtn').hidden = false;
    Array.prototype.forEach.call($('step-account').querySelectorAll('[data-for]'), function (n) {
      n.hidden = n.getAttribute('data-for').split(' ').indexOf(mode) < 0;
      var input = n.querySelector('input');
      if (input) input.disabled = n.hidden; // a hidden box must not block the form
    });
    $('ac-password').autocomplete = mode === 'signin' ? 'current-password' : 'new-password';
    if (mode === 'signin') $('ac-password').removeAttribute('minlength');
    else $('ac-password').minLength = 8;
    $('ac-password').value = '';
    $('accountGuest').hidden = mode === 'newpassword' || !state.choice;
    show('account');
  }

  function leaveAccount() {
    message('');
    if (state.choice) details();
    else load();
  }

  function signedIn() {
    ['bf-name', 'bf-email', 'bf-phone'].forEach(function (id) { $(id).value = ''; });
    accountBar();
    listMine();
    leaveAccount();
  }

  $('accountForm').addEventListener('submit', function (e) {
    e.preventDefault();
    var btn = $('accountBtn'), label = btn.textContent;
    var email = $('ac-email').value.trim(), password = $('ac-password').value;
    var run = mode === 'signin' ? account.signIn(email, password).then(signedIn)
      : mode === 'register' ? account.register($('ac-name').value.trim(), email, $('ac-phone').value.trim(), password)
        .then(function (ready) {
          if (ready) return signedIn();
          btn.hidden = true;
          note('Check your email and open the link to finish. If you already have an account, sign in instead.');
        })
      : mode === 'forgot' ? account.recover(email).then(function () {
        btn.hidden = true;
        note('If there is an account for that email, a link is on its way.');
      })
      : account.setPassword(password).then(function () {
        accountBar();
        btn.hidden = true;
        note('Your new password is saved. You are signed in.');
      });
    btn.disabled = true; btn.textContent = 'One moment...'; note('');
    run.catch(function (err) { note(err.message); }).then(function () {
      btn.disabled = false;
      if (btn.textContent === 'One moment...') btn.textContent = label;
    });
  });

  $('whoSignIn').addEventListener('click', function () { openAccount('signin'); });
  $('whoRegister').addEventListener('click', function () { openAccount('register'); });
  $('whoGuest').addEventListener('click', function () { guest = true; details(); });
  $('whoBack').addEventListener('click', function () { message(''); load(); });
  $('barSignIn').addEventListener('click', function () { openAccount('signin'); });
  $('barRegister').addEventListener('click', function () { openAccount('register'); });
  $('barSignOut').addEventListener('click', function () {
    if (state.current) return message('Pay or cancel your held time first.');
    account.signOut();
    guest = false;
    ['bf-name', 'bf-email', 'bf-phone', 'ac-name', 'ac-email', 'ac-phone', 'ac-password'].forEach(function (id) { $(id).value = ''; });
    message('');
    accountBar();
    listMine();
    load();
  });
  $('accountGuest').addEventListener('click', function () { guest = true; details(); });
  $('accountBack').addEventListener('click', function () { leaveAccount(); });
  Array.prototype.forEach.call($('step-account').querySelectorAll('[data-go]'), function (b) {
    b.addEventListener('click', function () { openAccount(b.getAttribute('data-go')); });
  });

  function stopTimers() { clearInterval(poll); clearInterval(clock); }

  // booking: the one just paid, to show how to cancel it
  function finished(title, text, booking) {
    stopTimers();
    state.choice = null;
    var notice = booking && NOTICE[booking.service];
    $('doneCancel').hidden = !booking;
    $('doneLink').hidden = $('copyBtn').hidden = !notice;
    $('doneCancel').textContent = !booking ? '' : notice
      ? 'You can cancel online up to ' + notice + ' hours before, with this link or under "Your bookings"' +
        (account.user() ? ' when you are signed in.' : ' on this device.')
      : 'To cancel a class, message us on LINE at least 24 hours before.';
    if (notice) { $('bf-link').value = linkFor(booking.ref); $('copyBtn').textContent = 'Copy link'; }
    store(null);
    state.current = null;
    $('doneTitle').textContent = title;
    $('doneText').textContent = text;
    show('done');
    listMine();
  }

  function paid(cur) {
    track('purchase', { transaction_id: cur.ref.slice(-16), value: cur.amount, currency: 'THB' });
    finished('You are booked', cur.label + '. See you on the rooftop.', cur);
  }

  function when(b) {
    var name = b.name || NAMES[b.service] || 'Booking';
    if (!b.date || !b.start) return name;
    return name + ', ' + dayLabel(b.date) + ', ' + b.start.slice(0, 5) + (b.end ? ' to ' + b.end.slice(0, 5) : '');
  }

  // Paid bookings (from the account and from this device) that have not started yet.
  var listNo = 0;
  function listMine() {
    var no = ++listNo;
    var local = mine().filter(function (b) { return b.starts > Date.now(); });
    mine(local);
    account.bookings().then(function (saved) {
      var refs = {};
      var list = saved.concat(local).filter(function (b) { return refs[b.ref] ? false : (refs[b.ref] = true); });
      return Promise.all(list.map(function (b) {
        return api('manage', { ref: b.ref }).then(function (d) {
          if (d.status === 'released') { forget(b.ref); return null; }
          return d.status === 'paid' || d.status === 'confirmed' ? { ref: b.ref, d: d, starts: b.starts } : null;
        }).catch(function () { return null; });
      }));
    }).then(function (found) {
      if (no !== listNo) return;
      found = found.filter(Boolean).sort(function (a, b) { return a.starts - b.starts; });
      $('myList').textContent = '';
      found.forEach(function (f) {
        var sub = f.d.canCancel ? 'Cancel booking' : f.d.service === 'classes' ? 'Message us on LINE to cancel'
          : 'Less than ' + f.d.noticeHours + ' hours to go';
        $('myList').appendChild(slotButton(when(f.d), sub, function () { openBooking(f.ref); }));
      });
      $('myBookings').hidden = !found.length;
    });
  }

  function openBooking(ref) {
    if (state.current) return message('Pay or cancel your held time first.');
    managing = null;
    state.choice = null;
    message('');
    $('manageTitle').textContent = 'Your booking';
    $('manageText').textContent = 'Loading...';
    $('manageNote').textContent = '';
    $('cancelBtn').hidden = true;
    show('manage');
    api('manage', { ref: ref }).then(function (d) {
      $('manageText').textContent = when(d) + (d.amount ? ' · ' + baht(d.amount) : '');
      if (d.status === 'released') { forget(ref); $('manageNote').textContent = 'This booking is cancelled.'; }
      else if (d.status === 'held') $('manageNote').textContent = 'This booking has not been paid yet.';
      else if (d.service === 'classes') $('manageNote').textContent = 'To cancel a class, message us on LINE at least 24 hours before.';
      else if (!d.canCancel) $('manageNote').textContent = 'Less than ' + d.noticeHours + ' hours to go, so it can no longer be cancelled online.';
      else {
        managing = { ref: ref, sure: false };
        $('manageNote').textContent = 'You can cancel up to ' + d.noticeHours + ' hours before. Cancelling does not refund your payment automatically; refunds are handled by the Kross team. For a new time, cancel and book again, which is a new payment.';
        $('cancelBtn').textContent = 'Cancel booking';
        $('cancelBtn').disabled = false;
        $('cancelBtn').hidden = false;
      }
    }).catch(function (e) { $('manageText').textContent = e.message; });
  }

  function check() {
    var cur = state.current;
    if (!cur) return;
    api('status', { ref: cur.ref }).then(function (d) {
      if (state.current !== cur) return;
      if (d.status === 'paid' || d.status === 'confirmed') paid(cur);
      else if (d.status === 'released') finished('Time released', 'The 10 minutes ran out and nothing was booked. If you already paid, message us on LINE.');
      else { cur.deadline = Date.now() + d.secondsLeft * 1000; store(cur); }
    }).catch(function () { /* try again on the next tick */ });
  }

  function tick() {
    if (!state.current) return;
    var s = Math.max(0, Math.round((state.current.deadline - Date.now()) / 1000));
    $('payBtn').disabled = !s;
    if (!s) check();
    $('countdown').textContent = Math.floor(s / 60) + ':' + ('0' + (s % 60)).slice(-2);
  }

  function waitForPayment(cur) {
    stopTimers();
    state.current = cur;
    store(cur);
    message('');
    $('paySummary').textContent = cur.label + ' · ' + baht(cur.amount);
    $('payBtn').textContent = 'Pay ' + baht(cur.amount);
    show('pay');
    tick();
    clock = setInterval(tick, 1000);
    poll = setInterval(check, 7000);
  }

  // A button, not a link, so the private payment address is not picked up by analytics.
  $('payBtn').addEventListener('click', function () {
    if (state.current) window.open(state.current.checkoutUrl, '_blank', 'noopener');
  });
  $('releaseBtn').addEventListener('click', function () {
    var cur = state.current;
    if (!cur) return;
    api('release', { ref: cur.ref }).then(function () {
      forget(cur.ref);
      stopTimers(); store(null); state.current = null; load();
    }).catch(function (e) { message(e.message); check(); });
  });
  $('cancelBtn').addEventListener('click', function () {
    var m = managing, btn = $('cancelBtn');
    if (!m) return;
    if (!m.sure) { m.sure = true; btn.textContent = 'Yes, cancel it'; return; }
    btn.disabled = true;
    api('cancel', { ref: m.ref }).then(function (d) {
      forget(m.ref);
      btn.hidden = true;
      managing = null;
      $('manageTitle').textContent = 'Booking cancelled';
      $('manageNote').textContent = d.refundedToWallet
        ? baht(d.refundedToWallet) + ' was returned to your Kross wallet.'
        : 'Your payment is not refunded automatically. The Kross team handles refunds.';
      listMine();
    }).catch(function (e) { btn.disabled = false; message(e.message); });
  });
  $('manageBack').addEventListener('click', function () { message(''); load(); });
  $('copyBtn').addEventListener('click', function () {
    var input = $('bf-link');
    input.select();
    navigator.clipboard.writeText(input.value).then(function () { $('copyBtn').textContent = 'Copied'; })
      .catch(function () { $('copyBtn').textContent = 'Select and copy the link'; });
  });
  window.addEventListener('hashchange', function () {
    if (location.hash.indexOf('#manage=') !== 0) return;
    var ref = location.hash.slice(8);
    history.replaceState(null, '', location.pathname + location.search);
    openBooking(ref);
  });
  $('backBtn').addEventListener('click', function () { message(''); load(); });
  $('againBtn').addEventListener('click', function () { message(''); load(); });

  $('detailsForm').addEventListener('submit', function (e) {
    e.preventDefault();
    var choice = state.choice, btn = $('submitBtn'), label = btn.textContent;
    var body = { name: $('bf-name').value, email: $('bf-email').value, phone: $('bf-phone').value };
    if (choice.sessionId !== undefined) body.sessionId = choice.sessionId;
    else { body.service = state.service; body.date = choice.date; body.start = choice.start; body.minutes = choice.minutes; }
    btn.disabled = true; btn.textContent = 'Holding your time...'; message('');
    api('hold', body).then(function (d) {
      var service = choice.sessionId !== undefined ? 'classes' : state.service;
      var cur = { ref: d.ref, amount: d.amount, checkoutUrl: d.checkoutUrl, deadline: Date.now() + d.secondsLeft * 1000, label: choice.label, service: service };
      // saved now, so it can still be cancelled if the page is closed before the payment shows
      remember({ ref: d.ref, starts: Date.parse(choice.date + 'T' + choice.start.slice(0, 5) + ':00+07:00') });
      track('begin_checkout', { value: d.amount, currency: 'THB', service: state.service });
      if (d.status === 'held') waitForPayment(cur);
      else finished('You are booked', choice.label + '. See you on the rooftop.', cur);
    }).catch(function (err) {
      message(err.message);
    }).then(function () {
      btn.disabled = false; btn.textContent = label;
    });
  });

  Array.prototype.forEach.call(root.querySelectorAll('[data-service]'), function (b) {
    b.addEventListener('click', function () {
      if (state.current) return message('Pay or cancel your held time first.');
      state.service = b.dataset.service; message(''); load();
    });
  });

  api('config').then(function (c) {
    var wanted = new URLSearchParams(location.search).get('s');
    if (wanted && root.querySelector('[data-service="' + wanted.replace(/[^a-z]/g, '') + '"]')) state.service = wanted;
    for (var d = new Date(c.today + 'T12:00:00Z'); d.toISOString().slice(0, 10) <= c.lastDay; d.setUTCDate(d.getUTCDate() + 1)) {
      (function (date) {
        var b = el('button', 'chip', dayLabel(date));
        b.type = 'button';
        b.dataset.date = date;
        b.addEventListener('click', function () { state.date = date; message(''); load(); });
        $('dates').appendChild(b);
      })(d.toISOString().slice(0, 10));
    }
    state.date = c.today;
    return account.init(c.accounts, window.kpAuth).then(function (from) {
      var saved = store();
      accountBar();
      listMine();
      if (saved && saved.ref) { chips(); waitForPayment(saved); check(); }
      else if (window.kpManage) { chips(); openBooking(window.kpManage); }
      else if (from === 'new-password') { chips(); openAccount('newpassword'); }
      else { load(); if (from && from !== 'signed-in') message(from); }
    });
  }).catch(function () {
    // no API key yet, or the booking service is down: point to the app and LINE instead
    $('bookingTool').hidden = $('cancelRules').hidden = true;
    $('bookOff').hidden = false;
  });

  document.addEventListener('visibilitychange', function () { if (!document.hidden) check(); });
})();
