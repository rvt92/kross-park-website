// Fitness Classes page: keep the class list, price and group size in step with Book and Go.
// The cards already in the page stay if booking is unavailable.
(function () {
  'use strict';
  var box = document.getElementById('classList');
  if (!box || !window.fetch) return;
  var blurbs = JSON.parse(box.getAttribute('data-blurbs') || '{}');
  function el(tag, text) {
    var n = document.createElement(tag);
    n.textContent = text;
    return n;
  }
  function range(values) {
    var v = values.slice().sort(function (a, b) { return a - b; });
    return [v[0], v[v.length - 1]];
  }
  function baht(n) { return '฿' + Number(n).toLocaleString('en-US'); }
  fetch('/api/booking/classes').then(function (r) { return r.ok ? r.json() : null; }).then(function (d) {
    if (!d || !d.classes || !d.classes.length) return;
    box.textContent = '';
    d.classes.forEach(function (c) {
      var card = el('div', '');
      card.className = 'card';
      card.appendChild(el('h3', c.name));
      card.appendChild(el('p', blurbs[c.name] || c.description.split(/(?<=[.!?])\s/)[0]));
      box.appendChild(card);
    });
    var price = range(d.classes.map(function (c) { return c.price; }));
    var size = range(d.classes.map(function (c) { return c.capacity; }));
    document.getElementById('classFacts').textContent =
      (price[0] === price[1] ? baht(price[0]) : baht(price[0]) + ' to ' + baht(price[1])) + ' per class · Max ' +
      (size[0] === size[1] ? size[0] : size[0] + ' to ' + size[1]) + ' people';
  }).catch(function () {});
})();
