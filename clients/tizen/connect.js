'use strict';

(function () {
  const STORAGE_KEY = 'triboon.tizen.server';
  const PROBE_TIMEOUT_MS = 5000;
  const helpers = window.TriboonTizenUrl;

  const form = document.getElementById('connectForm');
  const input = document.getElementById('serverInput');
  const connectBtn = document.getElementById('connectBtn');
  const retryBtn = document.getElementById('retryBtn');
  const cancelBtn = document.getElementById('cancelBtn');
  const statusEl = document.getElementById('status');
  const savedRow = document.getElementById('savedRow');
  const savedUrlEl = document.getElementById('savedUrl');

  let busy = false;
  let activeOrigin = '';
  let connectSeq = 0;
  let autoConnectTimer = null;
  const LAUNCHED_KEY = 'triboon.tizen.launched';

  function registerSamsungKeys() {
    try {
      if (!window.tizen || !window.tizen.tvinputdevice) return;
      const keys = ['MediaPlay', 'MediaPause', 'MediaPlayPause', 'MediaStop', 'MediaFastForward', 'MediaRewind', 'ChannelUp', 'ChannelDown'];
      if (typeof window.tizen.tvinputdevice.registerKeyBatch === 'function') {
        window.tizen.tvinputdevice.registerKeyBatch(keys);
      } else if (typeof window.tizen.tvinputdevice.registerKey === 'function') {
        keys.forEach((k) => { try { window.tizen.tvinputdevice.registerKey(k); } catch (_e) {} });
      }
    } catch (_e) {}
  }

  function exitTizenApp() {
    try {
      if (window.tizen && window.tizen.application && typeof window.tizen.application.getCurrentApplication === 'function') {
        window.tizen.application.getCurrentApplication().exit();
        return;
      }
    } catch (_e) {}
    try {
      window.close();
    } catch (_e) {}
  }

  function setStatus(message, kind) {
    statusEl.textContent = message || '';
    statusEl.className = 'status' + (kind ? ' ' + kind : '');
  }

  function setBusy(on) {
    busy = !!on;
    connectBtn.disabled = busy;
    retryBtn.disabled = busy;
    input.disabled = busy;
    if (cancelBtn) cancelBtn.hidden = !busy;
    connectBtn.textContent = busy ? 'Connecting…' : 'Connect';
  }

  function cancelConnect() {
    if (!busy && !autoConnectTimer) return false;
    if (autoConnectTimer) { clearTimeout(autoConnectTimer); autoConnectTimer = null; }
    connectSeq += 1;
    setBusy(false);
    retryBtn.hidden = !activeOrigin;
    setStatus('Connection cancelled. Enter a server address or press Connect.', '');
    input.focus();
    return true;
  }

  function getSavedServer() {
    try {
      return helpers.normalizeServerUrl(window.localStorage.getItem(STORAGE_KEY) || '');
    } catch (_e) {
      return '';
    }
  }

  function saveServer(origin) {
    try {
      window.localStorage.setItem(STORAGE_KEY, origin);
    } catch (_e) {}
  }

  function probeReachableFallback(origin) {
    return new Promise((resolve, reject) => {
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        reject(new Error('Could not reach your Triboon server (timed out). Check that the server is running and on the same network.'));
      }, PROBE_TIMEOUT_MS);
      const finish = (err, data) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve(data);
      };
      const verifyTriboonAsset = () => {
        try {
          const img = new Image();
          img.onload = () => {
            if ((img.naturalWidth || img.width || 0) > 0) finish(null, { app: 'triboon', version: '' });
            else finish(new Error('This address did not respond as a Triboon server.'));
          };
          img.onerror = () => finish(new Error('This address did not respond as a Triboon server.'));
          img.src = origin + '/T-Logo.png?t=' + Date.now();
        } catch (e) {
          finish(new Error((e && e.message) || 'Could not reach server.'));
        }
      };
      if (typeof window.fetch === 'function') {
        window.fetch(origin + '/api/server', { mode: 'no-cors', cache: 'no-store' })
          .then(() => verifyTriboonAsset())
          .catch(() => finish(new Error('Could not connect to ' + origin + '. Check the address and network connection.')));
        return;
      }
      verifyTriboonAsset();
    });
  }

  function probeServer(origin) {
    return new Promise((resolve, reject) => {
      let done = false;
      let fallbackStarted = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        reject(new Error('Could not reach your Triboon server (timed out). Check that the server is running and on the same network.'));
      }, PROBE_TIMEOUT_MS);

      const finish = (err, data) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve(data);
      };

      const tryCorsFallback = () => {
        if (done || fallbackStarted) return;
        fallbackStarted = true;
        probeReachableFallback(origin)
          .then((info) => finish(null, info))
          .catch((err) => finish(err));
      };

      try {
        const xhr = new XMLHttpRequest();
        xhr.open('GET', origin + '/api/server', true);
        xhr.timeout = PROBE_TIMEOUT_MS;
        xhr.setRequestHeader('Accept', 'application/json');
        xhr.onreadystatechange = function () {
          if (xhr.readyState !== 4) return;
          if (xhr.status === 0) {
            tryCorsFallback();
            return;
          }
          if (xhr.status < 200 || xhr.status >= 300) {
            const httpError = new Error('Server responded with HTTP ' + xhr.status + '.');
            httpError.status = xhr.status;
            finish(httpError);
            return;
          }
          try {
            const parsed = JSON.parse(xhr.responseText || '{}');
            if (!helpers.isValidTriboonServerPayload(parsed)) {
              finish(new Error('This address did not respond as a Triboon server.'));
              return;
            }
            finish(null, parsed);
          } catch (_e) {
            finish(new Error('Invalid response from server.'));
          }
        };
        xhr.onerror = function () {
          tryCorsFallback();
        };
        xhr.ontimeout = function () {
          finish(new Error('Connection timed out reaching ' + origin + '.'));
        };
        xhr.send();
      } catch (e) {
        finish(new Error((e && e.message) || 'Could not reach server.'));
      }
    });
  }

  function openServer(origin) {
    saveServer(origin);
    try { window.sessionStorage.setItem(LAUNCHED_KEY, '1'); } catch (_e) {}
    window.location.assign(helpers.buildServerLaunchUrl(origin));
  }

  // Set while the form is open over a saved server that did not answer: Back returns to it.
  let awayServer = null;

  // The saved server did not open. Its address stays saved; the form is one press away.
  function showConnectionScreen(origin, status) {
    awayServer = null;
    window.TriboonConnection.show({
      status: status,
      device: 'TV',
      probe: (done) => {
        probeServer(origin).then(() => done(200), (err) => done((err && err.status) || 0));
      },
      onAnswered: (screen, answer) => {
        if (answer === 200) { openServer(origin); return; } // the screen stays until the page opens
        screen.close();
        setStatus('Server responded with HTTP ' + answer + '.', 'err');
        retryBtn.focus();
      },
      onChange: (screen) => {
        screen.close();
        awayServer = { origin: origin, status: status };
        setStatus('Enter a new Triboon server address or press Connect to retry.', '');
        input.focus();
      },
    });
  }

  function connectTo(rawUrl, opts) {
    if (busy) return;
    if (autoConnectTimer) { clearTimeout(autoConnectTimer); autoConnectTimer = null; }
    const origin = helpers.normalizeServerUrl(rawUrl);
    if (!origin) {
      setStatus('Enter a valid http:// or https:// server address (e.g. http://192.168.1.50:7777).', 'err');
      input.focus();
      return;
    }
    activeOrigin = origin;
    const seq = ++connectSeq;
    setBusy(true);
    setStatus('Connecting to ' + origin + '… (Press Return or Change Server to edit)', '');
    if (cancelBtn) cancelBtn.focus();
    const runProbe = () => {
      autoConnectTimer = null;
      if (seq !== connectSeq) return;
      probeServer(origin)
        .then((info) => {
          if (seq !== connectSeq) return;
          setStatus('Connected to Triboon ' + (info.version || '') + '. Opening…', 'ok');
          openServer(origin);
        })
        .catch((err) => {
          if (seq !== connectSeq) return;
          setBusy(false);
          retryBtn.hidden = false;
          const status = (err && err.status) || 0;
          if (opts && opts.auto && window.TriboonConnection.serverIsAway(status)) {
            showConnectionScreen(origin, status);
            return;
          }
          setStatus((err && err.message) || 'Could not connect to server.', 'err');
          retryBtn.focus();
        });
    };
    if (opts && opts.auto) {
      autoConnectTimer = setTimeout(runProbe, 1200);
    } else {
      runProbe();
    }
  }

  registerSamsungKeys();

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    connectTo(input.value);
  });

  retryBtn.addEventListener('click', () => {
    connectTo(activeOrigin || input.value);
  });

  if (cancelBtn) {
    cancelBtn.addEventListener('click', () => {
      cancelConnect();
    });
  }

  // Samsung TV Smart Remote D-pad navigation + Return key (keyCode 10009) exit compliance.
  document.addEventListener('keydown', (e) => {
    const code = e.keyCode || e.which;
    if (code === 10009 || e.key === 'XF86Back' || e.key === 'GoBack' || e.key === 'Escape') {
      e.preventDefault();
      if (cancelConnect()) return;
      if (awayServer) {
        input.value = awayServer.origin;
        activeOrigin = awayServer.origin;
        showConnectionScreen(awayServer.origin, awayServer.status);
        return;
      }
      exitTizenApp();
      return;
    }
    const focusables = [input, connectBtn]
      .concat(cancelBtn && !cancelBtn.hidden ? [cancelBtn] : [])
      .concat(retryBtn.hidden ? [] : [retryBtn])
      .filter((el) => el && !el.disabled);
    if (!focusables.length) return;
    const idx = focusables.indexOf(document.activeElement);
    if (e.key === 'ArrowDown' || code === 40 || (document.activeElement !== input && (e.key === 'ArrowRight' || code === 39))) {
      e.preventDefault();
      focusables[Math.min(focusables.length - 1, idx < 0 ? 0 : idx + 1)].focus();
    } else if (e.key === 'ArrowUp' || code === 38 || (document.activeElement !== input && (e.key === 'ArrowLeft' || code === 37))) {
      e.preventDefault();
      focusables[Math.max(0, idx < 0 ? 0 : idx - 1)].focus();
    }
  });

  function consumeReturnedFlag() {
    try {
      if (window.sessionStorage.getItem(LAUNCHED_KEY) === '1') {
        window.sessionStorage.removeItem(LAUNCHED_KEY);
        return true;
      }
    } catch (_e) {}
    return false;
  }

  window.addEventListener('pageshow', (e) => {
    if (e && e.persisted) {
      consumeReturnedFlag();
      window.TriboonConnection.close();
      cancelConnect();
      setBusy(false);
      setStatus('Enter a new Triboon server address or press Connect to retry.', '');
      input.focus();
    }
  });

  const params = new URLSearchParams(window.location.search || '');
  const forceChange = params.get('change') === '1' || consumeReturnedFlag();
  const saved = getSavedServer();
  if (saved) {
    input.value = saved;
    savedUrlEl.textContent = saved;
    savedRow.hidden = false;
    if (!forceChange) {
      connectTo(saved, { auto: true });
      return;
    }
    setStatus('Enter a new Triboon server address or press Connect to retry.', '');
  }
  input.focus();
})();
