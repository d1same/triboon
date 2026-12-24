/* Connection screen: shown when the saved server cannot be opened.
   One source, copied unchanged into web/index.html (between its markers), clients/windows-px8/ui,
   clients/tizen and clients/webos. test/connection-screen.test.js fails when a copy differs.
   ES5 only: 2017 Samsung sets run Chromium 47. */
(function (root) {
  'use strict';
  var RETRY_SECONDS = 10;
  var OPEN_SECONDS = 25;

  // 404 and 5xx come from a proxy or tunnel in front of a server that is not there.
  // 401/403 are the user's own login wall and stay with the page.
  function serverIsAway(status) { return !status || status === 404 || status >= 500; }

  // hasNetwork means "a network is connected", never "the internet works": a server in the
  // house must still open while the internet is down.
  function classify(hasNetwork, status) {
    if (status >= 502 && status <= 504) return 'starting';
    if (!status && !hasNetwork) return 'none';
    return 'silent';
  }

  function words(kind, device) {
    if (kind === 'none') {
      return ['No connection', 'This ' + device + ' isn\u2019t connected to a network. Check its Wi-Fi'
        + (device === 'device' ? ' or mobile data.' : ' or cable.')];
    }
    if (kind === 'starting') {
      return ['Your server isn\u2019t ready yet', 'It may still be starting. Triboon will open by itself when it\u2019s ready.'];
    }
    return ['Can\u2019t reach your server', 'This ' + device + ' is connected, but Triboon isn\u2019t answering. Check that your server is turned on.'];
  }

  var LOGO = '<svg class="tbcLogo" viewBox="100 255 1106 204" role="img" aria-label="Triboon"><defs><clipPath id="tbcR"><rect x="348" y="338" width="112" height="112"/></clipPath><clipPath id="tbcN"><rect x="1045" y="264" width="154" height="186"/></clipPath><mask id="tbcO" maskUnits="userSpaceOnUse" x="600" y="200" width="500" height="320"><rect x="600" y="200" width="500" height="320" fill="#fff"/><path d="M836.5 301.2A76 76 0 1 0 836.5 412.8L897 357Z" fill="#000" stroke="#000" stroke-width="66" stroke-miterlimit="8"/></mask></defs><rect x="107" y="264" width="38" height="37" rx="8" fill="#C13BD6"/><g fill="#F3EFF7"><g><rect x="152" y="264" width="131" height="37" rx="8"/><rect x="178" y="264" width="38" height="186" rx="8"/></g><g><rect x="294" y="264" width="38" height="186" rx="8"/><path d="M313 282.5H394.75A37.25 37.25 0 0 1 394.75 357H348" fill="none" stroke="#F3EFF7" stroke-width="38"/><path d="M349 340L447.6 465" fill="none" stroke="#F3EFF7" stroke-width="38.5" clip-path="url(#tbcR)"/></g><g><rect x="465" y="264" width="39" height="186" rx="8"/></g><g><rect x="522" y="264" width="39" height="186" rx="8"/><path d="M541 282H620.5A36.5 36.5 0 0 1 620.5 355H572M572 355H621A38.75 38.75 0 0 1 621 432.5H541" fill="none" stroke="#F3EFF7" stroke-width="37"/></g><path pathLength="1" d="M836.5 301.2A76 76 0 1 0 836.5 412.8L897 357Z" fill="none" stroke="#F3EFF7" stroke-width="38" stroke-miterlimit="8"/><g mask="url(#tbcO)"><circle pathLength="1" cx="941" cy="357" r="75.5" fill="none" stroke="#F3EFF7" stroke-width="38"/></g><g><rect x="1045" y="264" width="38" height="186" rx="8"/><rect x="1161" y="264" width="38" height="186" rx="8"/><path d="M1031.5 240L1219.5 475" fill="none" stroke="#F3EFF7" stroke-width="39" clip-path="url(#tbcN)"/></g></g><path d="M778 326L827 357L778 388Z" fill="#C13BD6" stroke="#C13BD6" stroke-width="8" stroke-linejoin="round"/></svg>';
  var ICON = '<svg class="tbcIcon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true">';
  var DEVICE = {
    device: '<rect x="6.5" y="2.5" width="11" height="19" rx="2"/><path d="M11 18.5h2"/>',
    TV: '<rect x="2.5" y="4.5" width="19" height="12.5" rx="1.5"/><path d="M8 20.5h8"/>',
    computer: '<rect x="4.5" y="5" width="15" height="10.5" rx="1.5"/><path d="M2.5 19h19"/>'
  };
  var SERVER = '<rect x="3" y="4" width="18" height="7" rx="1.5"/><rect x="3" y="13" width="18" height="7" rx="1.5"/><path d="M7 7.5h.01M7 16.5h.01"/>';

  var CSS = '#tbConn{position:fixed;top:0;right:0;bottom:0;left:0;z-index:2147483000;overflow:auto;background:#0B0812;color:#EDEFF3;font-family:"Albert Sans",system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;font-size:16px;-webkit-font-smoothing:antialiased}'
    // The pages this is copied into style bare buttons, headings and paragraphs: reset what they set.
    + '#tbConn *{box-sizing:border-box}'
    + '#tbConn .tbcIn{display:flex;flex-direction:column;min-height:100%;max-width:58em;margin:0 auto;padding:3em 2.4em 2.6em}'
    + '#tbConn .tbcLogo{display:block;width:8.6em;height:auto;flex:none}'
    + '#tbConn .tbcPath{display:flex;align-items:center;margin-top:3.4em}'
    + '#tbConn .tbcIcon{display:block;width:2.3em;height:2.3em;flex:none}'
    + '#tbConn .tbcFar{color:#6B6E79}#tbConn.starting .tbcFar{color:#EDEFF3}'
    + '#tbConn .tbcWire{position:relative;flex:1;height:2px;margin:0 .9em}'
    + '#tbConn .tbcOn,#tbConn .tbcOff{position:absolute;top:0;height:2px}'
    + '#tbConn .tbcOn{left:0;width:84%;background:#EDEFF3}'
    + '#tbConn .tbcOff{right:0;width:14%;background:repeating-linear-gradient(90deg,#4A4B54 0,#4A4B54 6px,transparent 6px,transparent 14px)}'
    + '#tbConn .tbcDot{position:absolute;left:84%;top:1px;width:.86em;height:.86em;margin:-.43em 0 0 -.43em;border-radius:22%;background:#C13BD6}'
    + '#tbConn.none .tbcOn{width:8%}#tbConn.none .tbcOff{width:88%}#tbConn.none .tbcDot{left:8%}'
    + '#tbConn.starting .tbcOn{width:100%}#tbConn.starting .tbcOff{display:none}'
    + '#tbConn.starting .tbcDot{left:0;-webkit-animation:tbcGo 1.9s cubic-bezier(.45,0,.3,1) infinite;animation:tbcGo 1.9s cubic-bezier(.45,0,.3,1) infinite}'
    + '@-webkit-keyframes tbcGo{0%{left:0;opacity:0}12%{opacity:1}85%{opacity:1}100%{left:100%;opacity:0}}'
    + '@keyframes tbcGo{0%{left:0;opacity:0}12%{opacity:1}85%{opacity:1}100%{left:100%;opacity:0}}'
    + '#tbConn .tbcEnds{display:flex;justify-content:space-between;margin-top:.7em;color:#9BA1AD;font-size:.94em}'
    + '#tbConn h1{margin:1em 0 0;font:600 2.35em/1.12 Sora,"Albert Sans",system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;letter-spacing:-.02em;color:#EDEFF3}'
    + '#tbConn p{margin:.55em 0 0;max-width:33em;font-size:1.19em;line-height:1.45;color:#9BA1AD}'
    + '#tbConn .tbcRow{display:flex;align-items:center;margin-top:auto;padding-top:2.4em}'
    + '#tbConn button{-webkit-appearance:none;appearance:none;display:block;flex:none;width:auto;height:auto;min-width:0;min-height:0;margin:0 1em 0 0;padding:.92em 1.6em;border:0;box-shadow:none;transform:none;filter:none;transition:none;letter-spacing:normal;text-align:center;text-transform:none;border-radius:.45em;font:600 1em/1.2 Sora,"Albert Sans",system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;white-space:nowrap;cursor:pointer;background:#1C1C22;color:#EDEFF3;outline:0}'
    + '#tbConn button.tbcTry{background:#EDEFF3;color:#111215}'
    // Two rules: a browser without :focus-visible drops a whole list that names it, and TVs before
    // Chromium 86 would then show no focus at all.
    + '#tbConn button.on{box-shadow:0 0 0 .2em #0B0812,0 0 0 .36em #EDEFF3}'
    + '#tbConn button:focus-visible{box-shadow:0 0 0 .2em #0B0812,0 0 0 .36em #EDEFF3}'
    + '#tbConn .tbcWhen{order:1;margin-left:auto;white-space:nowrap;color:#9BA1AD;font-variant-numeric:tabular-nums}'
    + '#tbConn.tv{font-size:1.6667vw}#tbConn.tv .tbcIn{max-width:none;padding:3.4em 4em 3.1em}'
    + '@media (max-width:599px){#tbConn .tbcIn{padding:1.8em 1.5em 1.5em}#tbConn .tbcLogo{width:7.4em}#tbConn .tbcPath{margin-top:2.5em}#tbConn h1{font-size:1.7em}#tbConn p{font-size:1em}'
    + '#tbConn .tbcRow{display:block;text-align:center}#tbConn button{display:block;width:100%;margin:.55em 0 0}#tbConn .tbcWhen{margin:0 0 .8em}}'
    + '@media (max-height:460px){#tbConn .tbcPath{margin-top:1.6em}#tbConn .tbcIn{padding-top:1.4em;padding-bottom:1.4em}#tbConn .tbcRow{padding-top:1.2em}}'
    + '@media (prefers-reduced-motion:reduce){#tbConn.starting .tbcDot{left:50%;-webkit-animation:none;animation:none}}';

  var open = null;

  /* o: { status, device: 'TV'|'device'|'computer', probe(done, pressed), onAnswered(screen, status),
          onChange(screen) or null }
     probe calls done(status): 0 for no answer, otherwise the HTTP code. pressed is true for the
     Try again button and false for a retry by itself. */
  function show(o) {
    close();
    var doc = root.document;
    var box = doc.createElement('div');
    box.id = 'tbConn';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-labelledby', 'tbcTitle');
    // The packaged Windows page accepts a style only with the nonce its own style carries.
    var styled = doc.querySelector('style');
    var nonce = styled && styled.nonce ? ' nonce="' + styled.nonce + '"' : '';
    box.innerHTML = '<style' + nonce + '>' + CSS + '</style><div class="tbcIn">' + LOGO
      + '<div class="tbcPath">' + ICON + (DEVICE[o.device] || DEVICE.computer) + '</svg>'
      + '<div class="tbcWire" aria-hidden="true"><i class="tbcOn"></i><i class="tbcOff"></i><b class="tbcDot"></b></div>'
      + ICON.replace('tbcIcon', 'tbcIcon tbcFar') + SERVER + '</svg></div>'
      + '<div class="tbcEnds"><span></span><span>Your server</span></div>'
      + '<h1 id="tbcTitle"></h1><p></p><div class="tbcRow">'
      + '<button type="button" class="tbcTry">Try again</button>'
      + (o.onChange ? '<button type="button" class="tbcChange">Change server</button>' : '')
      + '<span class="tbcWhen"></span></div></div>';
    doc.body.appendChild(box);
    box.querySelector('.tbcEnds span').textContent = 'This ' + o.device;
    var title = box.querySelector('h1');
    var text = box.querySelector('p');
    var when = box.querySelector('.tbcWhen');
    var buttons = Array.prototype.slice.call(box.querySelectorAll('button'));
    // Phones read top to bottom: the countdown belongs above the buttons there.
    if (o.device === 'device') buttons[0].parentNode.insertBefore(when, buttons[0]);
    var at = 0, left = RETRY_SECONDS, timer = null, asking = false, seq = 0;
    var me = { close: end };

    function draw(status) {
      var nav = root.navigator;
      var kind = classify(!(nav && nav.onLine === false), status);
      box.className = kind + (o.device === 'TV' ? ' tv' : '');
      var w = words(kind, o.device);
      if (title.textContent !== w[0]) title.textContent = w[0];
      if (text.textContent !== w[1]) text.textContent = w[1];
    }
    function count() {
      clearInterval(timer);
      left = RETRY_SECONDS;
      when.textContent = 'Trying again in ' + left + 's';
      timer = setInterval(function () {
        if (doc.hidden) return; // a hidden tab or a TV in the background asks nothing
        left -= 1;
        if (left <= 0) return ask(false);
        when.textContent = 'Trying again in ' + left + 's';
      }, 1000);
    }
    function ask(pressed) {
      if (asking || open !== me) return;
      asking = true;
      clearInterval(timer);
      when.textContent = 'Trying now\u2026';
      var mine = ++seq;
      o.probe(function (status) {
        if (mine !== seq || open !== me) return;
        asking = false;
        if (serverIsAway(status)) { draw(status); count(); return; }
        when.textContent = 'Opening Triboon\u2026';
        // A page that never opens must not end the retries.
        timer = setTimeout(count, OPEN_SECONDS * 1000);
        o.onAnswered(me, status);
      }, pressed);
    }
    // The highlight follows an index, not document.activeElement: TV shells send their keys to
    // the document and leave activeElement on the page body.
    function mark(i) {
      at = Math.max(0, Math.min(buttons.length - 1, i));
      for (var b = 0; b < buttons.length; b++) buttons[b].className = buttons[b].className.replace(/ on\b/, '') + (b === at && o.device === 'TV' ? ' on' : '');
      try { buttons[at].focus({ preventScroll: true }); } catch (_e) {}
    }
    function press(i) {
      if (i === 0) ask(true);
      else if (o.onChange) o.onChange(me);
    }
    function key(e) {
      var k = e.key || '', c = e.keyCode || e.which;
      var step = (k === 'ArrowRight' || k === 'ArrowDown' || c === 39 || c === 40) ? 1
        : (k === 'ArrowLeft' || k === 'ArrowUp' || c === 37 || c === 38) ? -1 : 0;
      if (k === 'Tab') return;
      if (!step && k !== 'Enter' && c !== 13) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (step) return mark(at + step);
      if (!e.repeat) press(at);
    }
    function back() { if (!asking && !doc.hidden) ask(false); } // network returned, or the app came to the front
    function end() {
      clearInterval(timer);
      seq += 1;
      doc.removeEventListener('keydown', key, true);
      doc.removeEventListener('visibilitychange', back);
      root.removeEventListener('online', back);
      if (box.parentNode) box.parentNode.removeChild(box);
      if (open === me) open = null;
    }
    buttons.forEach(function (b, i) {
      b.addEventListener('click', function () { press(i); });
      b.addEventListener('focus', function () { at = i; });
    });
    doc.addEventListener('keydown', key, true);
    doc.addEventListener('visibilitychange', back);
    root.addEventListener('online', back);
    open = me;
    draw(o.status || 0);
    count();
    mark(0);
    return me;
  }
  function close() { if (open) open.close(); }

  /* Asks /api/server and always answers within timeoutMs. */
  function ask(origin, timeoutMs, done) {
    var over = false;
    function finish(status) { if (!over) { over = true; clearTimeout(t); done(status); } }
    var x = new root.XMLHttpRequest();
    var t = setTimeout(function () { finish(0); try { x.abort(); } catch (_e) {} }, timeoutMs);
    x.onreadystatechange = function () { if (x.readyState === 4) finish(x.status); };
    try { x.open('GET', origin + '/api/server', true); x.setRequestHeader('Accept', 'application/json'); x.send(); } catch (_e) { finish(0); }
  }

  var api = { show: show, close: close, ask: ask, classify: classify, serverIsAway: serverIsAway, words: words, isOpen: function () { return !!open; } };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.TriboonConnection = api;
})(typeof window !== 'undefined' ? window : this);
