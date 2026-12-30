/**
 * The page a phone sees until all three locks are open (phone-relay.ts): email, the code
 * from it, then the code from the person's own computer. Served by the team server, so it
 * holds nothing of any Senka -- one file, no other address, a nonce for its script and style.
 */
export function phonePage(nonce: string, app: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="theme-color" content="#121212">
<title>Senka</title>
<style nonce="${nonce}">
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100dvh; display: grid; place-items: center; padding: 24px; background: #121212; color: #ececec; font: 16px/1.5 system-ui, sans-serif; }
  main { width: 100%; max-width: 360px; }
  h1 { margin: 0 0 4px; font-size: 22px; font-weight: 600; }
  p { margin: 0 0 20px; color: #a8a8a8; }
  label { display: block; margin-bottom: 6px; font-size: 14px; color: #c8c8c8; }
  input { width: 100%; padding: 12px 14px; font: inherit; color: inherit; background: #1d1d1d; border: 1px solid #3a3a3a; border-radius: 10px; }
  input:focus-visible, button:focus-visible { outline: 2px solid #8ab4f8; outline-offset: 2px; }
  button { width: 100%; min-height: 48px; margin-top: 14px; padding: 12px 14px; font: inherit; font-weight: 600; color: #121212; background: #ececec; border: 0; border-radius: 10px; }
  button[disabled] { opacity: .55; }
  button.quiet { color: #c8c8c8; background: none; font-weight: 400; }
  #error { min-height: 24px; margin: 14px 0 0; color: #ff9d8a; }
  [hidden] { display: none; }
</style>
</head>
<body>
<main>
  <h1 id="title">Senka</h1>
  <p id="lede" aria-live="polite">One moment…</p>
  <form id="form" hidden>
    <label id="label" for="field"></label>
    <input id="field">
    <button id="go" type="submit"></button>
  </form>
  <div id="list"></div>
  <button id="other" type="button" class="quiet" hidden></button>
  <p id="error" role="alert"></p>
</main>
<script nonce="${nonce}">
(function () {
  var $ = function (id) { return document.getElementById(id); };
  var email = '', computer = '', fromQr = '';
  // Whose accounts sign in here (sign-in.json's label).
  var app = ${JSON.stringify(app).replaceAll('<', '\\u003c')};
  // Settings -> Phone -> Choose computer, on the phone.
  var choose = location.hash === '#choose';
  if (choose) history.replaceState(null, '', location.pathname);
  // The QR code's part after '#' is never sent to a server by the browser; kept for this tab while signing in.
  try {
    if (location.hash.length > 1) {
      sessionStorage.setItem('senka-qr', location.hash.slice(1));
      history.replaceState(null, '', location.pathname);
    }
    fromQr = sessionStorage.getItem('senka-qr') || '';
  } catch (e) { fromQr = location.hash.slice(1); }

  function call(path, body) {
    return fetch(path, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
      .then(function (r) {
        return r.json().catch(function () { return {}; }).then(function (j) {
          if (!r.ok) throw new Error(j.error || 'Something went wrong. Try again.');
          return j;
        });
      });
  }
  function show(o) {
    $('title').textContent = o.title;
    $('lede').textContent = o.lede;
    $('error').textContent = o.error || '';
    $('list').replaceChildren();
    $('form').hidden = !o.label;
    $('other').hidden = !o.other;
    if (o.other) { $('other').textContent = o.other; $('other').onclick = o.onOther; }
    if (!o.label) return;
    var f = $('field');
    $('label').textContent = o.label;
    f.value = o.value || '';
    f.type = o.type || 'text';
    f.inputMode = o.mode || '';
    f.autocomplete = o.auto || 'off';
    f.autocapitalize = o.caps || 'off';
    $('go').textContent = o.go;
    $('go').disabled = false;
    $('form').onsubmit = function (e) {
      e.preventDefault();
      $('go').disabled = true;
      $('error').textContent = '';
      o.submit(f.value.trim()).catch(function (x) { $('error').textContent = x.message; $('go').disabled = false; });
    };
    f.focus();
  }
  function askEmail() {
    show({ title: 'Open your Senka', lede: 'Sign in with your ' + app + ' account.', label: 'Email', type: 'email', mode: 'email', auto: 'email', go: 'Send code', value: email,
      submit: function (v) { email = v; return call('/phone/code', { email: v }).then(askCode); } });
  }
  function askCode() {
    show({ title: 'Check your email', lede: 'If ' + email + ' has an account with ' + app + ', a code is on its way.', label: 'Code', mode: 'numeric', auto: 'one-time-code', go: 'Sign in',
      submit: function (v) { return call('/phone/sign-in', { email: email, code: v }).then(function (r) { return forget(r.user); }).then(look); },
      other: 'Use another email', onOther: askEmail });
  }
  // Another person on this phone: what the last one's Senka left in the browser, and its notifications, go.
  function forget(user) {
    var before = null;
    try { before = localStorage.getItem('senka-phone-user'); } catch (e) { return Promise.resolve(); }
    var keep = function () { localStorage.setItem('senka-phone-user', user); };
    if (before === user) return Promise.resolve();
    localStorage.clear();
    var qr = fromQr;
    sessionStorage.clear();
    if (qr) sessionStorage.setItem('senka-qr', qr);
    if (!('serviceWorker' in navigator)) { keep(); return Promise.resolve(); }
    return navigator.serviceWorker.getRegistrations().then(function (all) {
      return Promise.all(all.map(function (reg) {
        return (reg.pushManager ? reg.pushManager.getSubscription() : Promise.resolve(null))
          .then(function (s) { return s ? s.unsubscribe() : null; })
          .then(function () { return reg.unregister(); });
      }));
    }).then(keep, function (e) { keep(); console.error('the last account\\'s notifications were not removed', e); });
  }
  function enter() {
    try { sessionStorage.removeItem('senka-qr'); } catch (e) { /* nothing was kept */ }
    location.replace(location.pathname.indexOf('/phone') === 0 ? '/' : location.href);
  }
  function askComputer(all) {
    show({ title: 'Which computer?', lede: all.length === 1 ? 'Only this one is on right now.' : 'Your Senka is on more than one. This phone remembers your choice.', other: 'Sign out', onOther: signOut });
    all.forEach(function (c) {
      var b = document.createElement('button');
      b.type = 'button';
      b.textContent = c.name;
      b.onclick = function () { pick(c); };
      $('list').append(b);
    });
  }
  function pick(c) {
    computer = c.id;
    if (!c.approved) return askApproval(c);
    call('/phone/computer', { computer: c.id }).then(enter).catch(function (e) { $('error').textContent = e.message; });
  }
  function approve(code) { return call('/phone/approve', { computer: computer, code: code, name: phoneName() }).then(enter); }
  function askApproval(c, error) {
    show({ title: 'Approve this phone', lede: 'On ' + c.name + ' open Settings → Phone and press Add a phone. Scan the QR code, or type the code beside it.', label: 'Code from your computer', caps: 'characters', go: 'Approve', error: error,
      submit: approve, other: 'Sign out', onOther: signOut });
  }
  function phoneName() {
    var ua = navigator.userAgent;
    return /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android phone' : 'Phone';
  }
  function signOut() { call('/phone/sign-out', {}).then(look, look); }
  function look() {
    return call('/phone/state').then(function (s) {
      if (!s.signedIn) return askEmail();
      if (s.computers.length === 0) return show({ title: 'Your computer is not reachable', lede: 'It must be on, with Senka running and Phone turned on in Settings.', other: 'Try again', onOther: look });
      var qr = fromQr.split('.');
      var wanted = s.computers.find(function (c) { return c.id === qr[0]; });
      if (wanted && qr[1]) {
        fromQr = '';
        computer = wanted.id;
        return approve(qr[1]).catch(function (e) { askApproval(wanted, e.message); });
      }
      var chosen = s.computers.find(function (c) { return c.id === s.chosen; });
      if (chosen && chosen.approved && !choose) return enter();
      if (s.computers.length === 1 && !choose) return pick(s.computers[0]);
      askComputer(s.computers);
    }).catch(function (e) { show({ title: 'Senka', lede: 'The team server did not answer.', error: e.message, other: 'Try again', onOther: look }); });
  }
  look();
})();
</script>
</body>
</html>
`;
}
