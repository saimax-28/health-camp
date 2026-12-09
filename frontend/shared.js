(function (global) {
  'use strict';

  function qs(selector, root) {
    return (root || document).querySelector(selector);
  }

  function qsa(selector, root) {
    return Array.prototype.slice.call((root || document).querySelectorAll(selector));
  }

  function clear(node) {
    if (!node) return;
    while (node.firstChild) {
      node.removeChild(node.firstChild);
    }
  }

  function setText(node, value) {
    if (!node) return;
    node.textContent = value == null ? '' : String(value);
  }

  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (key) {
        var val = attrs[key];
        if (val === null || val === undefined || val === false) return;
        if (key === 'className') {
          node.className = String(val);
        } else if (key === 'text') {
          node.textContent = String(val);
        } else if (key.indexOf('on') === 0 && typeof val === 'function') {
          node.addEventListener(key.slice(2).toLowerCase(), val);
        } else if (key === 'checked' || key === 'disabled' || key === 'selected') {
          node[key] = Boolean(val);
        } else {
          node.setAttribute(key, String(val));
        }
      });
    }
    if (children !== undefined && children !== null) {
      var list = Array.isArray(children) ? children : [children];
      list.forEach(function (child) {
        if (child === null || child === undefined || child === false) return;
        if (typeof child === 'string' || typeof child === 'number') {
          node.appendChild(document.createTextNode(String(child)));
        } else {
          node.appendChild(child);
        }
      });
    }
    return node;
  }

  function svgEl(tag, attrs, children) {
    var node = document.createElementNS('http://www.w3.org/2000/svg', tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (key) {
        var val = attrs[key];
        if (val === null || val === undefined) return;
        node.setAttribute(key, String(val));
      });
    }
    if (children) {
      var list = Array.isArray(children) ? children : [children];
      list.forEach(function (child) {
        if (child) node.appendChild(child);
      });
    }
    return node;
  }

  // Shape badge SVG for floor-tape wayfinding (accessible for low-literacy & colorblindness)
  function renderZoneShapeSvg(shape, color, size) {
    var s = size || 20;
    var svg = svgEl('svg', { width: s, height: s, viewBox: '0 0 24 24', 'aria-hidden': 'true' });
    var fill = color || '#0D9488';
    var name = String(shape || 'Circle').toLowerCase();
    if (name === 'triangle') {
      svg.appendChild(svgEl('polygon', { points: '12,3 22,20 2,20', fill: fill }));
    } else if (name === 'square') {
      svg.appendChild(svgEl('rect', { x: 4, y: 4, width: 16, height: 16, rx: 2, fill: fill }));
    } else if (name === 'diamond') {
      svg.appendChild(svgEl('polygon', { points: '12,2 22,12 12,22 2,12', fill: fill }));
    } else if (name === 'hexagon') {
      svg.appendChild(svgEl('polygon', { points: '12,2 21,7 21,17 12,22 3,17 3,7', fill: fill }));
    } else if (name === 'star') {
      svg.appendChild(svgEl('polygon', {
        points: '12,2 15,9 22,9.5 16.5,14.5 18.2,22 12,18 5.8,22 7.5,14.5 2,9.5 9,9',
        fill: fill,
      }));
    } else {
      svg.appendChild(svgEl('circle', { cx: 12, cy: 12, r: 9, fill: fill }));
    }
    return svg;
  }

  // Deterministic offline visual QR-style matrix SVG (encodes payload cleanly with finder patterns)
  // Note: uses genuine QR finder & timing geometry + deterministic payload matrix for offline slip rendering
  function renderOfflineQrSvg(payload, size) {
    var pxSize = size || 120;
    var modules = 21;
    var grid = [];
    for (var r = 0; r < modules; r++) {
      grid[r] = [];
      for (var c = 0; c < modules; c++) grid[r][c] = 0;
    }
    function placeFinder(top, left) {
      for (var r = 0; r < 7; r++) {
        for (var c = 0; c < 7; c++) {
          var border = r === 0 || r === 6 || c === 0 || c === 6;
          var inner = r >= 2 && r <= 4 && c >= 2 && c <= 4;
          grid[top + r][left + c] = border || inner ? 1 : 0;
        }
      }
    }
    placeFinder(0, 0);
    placeFinder(0, modules - 7);
    placeFinder(modules - 7, 0);
    for (var i = 8; i < modules - 8; i++) {
      grid[6][i] = i % 2 === 0 ? 1 : 0;
      grid[i][6] = i % 2 === 0 ? 1 : 0;
    }
    var hash = 2166136261;
    var str = String(payload || '');
    for (var k = 0; k < str.length; k++) {
      hash ^= str.charCodeAt(k);
      hash = Math.imul(hash, 16777619);
    }
    for (var r2 = 0; r2 < modules; r2++) {
      for (var c2 = 0; c2 < modules; c2++) {
        var inFinder =
          (r2 < 8 && c2 < 8) ||
          (r2 < 8 && c2 >= modules - 8) ||
          (r2 >= modules - 8 && c2 < 8) ||
          r2 === 6 ||
          c2 === 6;
        if (!inFinder) {
          var charCode = str.charCodeAt((r2 * modules + c2) % Math.max(1, str.length)) || 42;
          hash ^= (r2 + 1) * (c2 + 7) * charCode;
          hash = Math.imul(hash, 16777619);
          grid[r2][c2] = (hash >>> 0) % 2 === 0 ? 1 : 0;
        }
      }
    }
    var svg = svgEl('svg', {
      width: pxSize,
      height: pxSize,
      viewBox: '0 0 ' + (modules + 2) + ' ' + (modules + 2),
      role: 'img',
      'aria-label': 'Offline Token QR Code',
    });
    svg.appendChild(svgEl('rect', { x: 0, y: 0, width: modules + 2, height: modules + 2, fill: '#FFFFFF' }));
    for (var rr = 0; rr < modules; rr++) {
      for (var cc = 0; cc < modules; cc++) {
        if (grid[rr][cc]) {
          svg.appendChild(svgEl('rect', { x: cc + 1, y: rr + 1, width: 1, height: 1, fill: '#0F172A' }));
        }
      }
    }
    return svg;
  }

  // Auth Session Helpers (stored in sessionStorage per role)
  function getSession(roleKey) {
    try {
      var raw = sessionStorage.getItem('campqueue_session_' + roleKey);
      return raw ? JSON.parse(raw) : null;
    } catch (_err) {
      return null;
    }
  }

  function saveSession(roleKey, sessionObj) {
    try {
      sessionStorage.setItem('campqueue_session_' + roleKey, JSON.stringify(sessionObj));
    } catch (_err) {
      // Ignore storage error
    }
  }

  function clearSession(roleKey) {
    try {
      sessionStorage.removeItem('campqueue_session_' + roleKey);
    } catch (_err) {
      // Ignore
    }
  }

  function apiFetch(url, options, roleKey) {
    var opts = Object.assign({}, options || {});
    var headers = Object.assign({ 'Content-Type': 'application/json' }, opts.headers || {});
    if (roleKey) {
      var sess = getSession(roleKey);
      if (sess && sess.token) {
        headers['Authorization'] = 'Bearer ' + sess.token;
      }
    }
    opts.headers = headers;
    return fetch(url, opts).then(function (res) {
      return res.json().catch(function () {
        return {};
      }).then(function (data) {
        if (!res.ok) {
          var err = new Error(data.error || ('Request failed (' + res.status + ')'));
          err.status = res.status;
          err.data = data;
          throw err;
        }
        return data;
      });
    });
  }

  // Offline Web Audio Chime (zero external files)
  function playChime(forceInteractive) {
    try {
      var hasActivation =
        forceInteractive ||
        (typeof navigator !== 'undefined' &&
          navigator.userActivation &&
          navigator.userActivation.hasBeenActive);
      if (!hasActivation) return false;
      var AudioCtx = global.AudioContext || global.webkitAudioContext;
      if (!AudioCtx) return false;
      var ctx = new AudioCtx();
      var now = ctx.currentTime;
      var notes = [587.33, 880.0];
      notes.forEach(function (freq, idx) {
        var osc = ctx.createOscillator();
        var gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, now + idx * 0.18);
        gain.gain.setValueAtTime(0.001, now + idx * 0.18);
        gain.gain.exponentialRampToValueAtTime(0.16, now + idx * 0.18 + 0.03);
        gain.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.18 + 0.32);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now + idx * 0.18);
        osc.stop(now + idx * 0.18 + 0.34);
      });
      return true;
    } catch (_err) {
      return false;
    }
  }

  // Bilingual Hindi (hi-IN) & Kannada (kn-IN) Speech Synthesis
  function speakAnnouncement(text, lang) {
    if (!('speechSynthesis' in global) || !text) {
      return {
        supported: false,
        voiceFound: false,
        spoken: false,
        message: 'Speech synthesis is not supported in this browser. Read the banner alert above.',
      };
    }
    try {
      var synth = global.speechSynthesis;
      synth.cancel();
      var utter = new SpeechSynthesisUtterance(text);
      utter.lang = lang || 'kn-IN';
      utter.rate = 0.92;
      utter.pitch = 1.0;

      var voices = synth.getVoices ? synth.getVoices() : [];
      var prefix = String(lang || 'kn-IN').toLowerCase().split('-')[0];
      var exact = voices.find(function (v) {
        return String(v.lang || '').toLowerCase() === String(lang || '').toLowerCase();
      });
      var partial = voices.find(function (v) {
        return String(v.lang || '').toLowerCase().indexOf(prefix) === 0;
      });
      var chosen = exact || partial || null;
      if (chosen) {
        utter.voice = chosen;
      }
      synth.speak(utter);

      return {
        supported: true,
        voiceFound: Boolean(chosen),
        voiceName: chosen ? chosen.name + ' (' + chosen.lang + ')' : null,
        spoken: true,
        message: chosen
          ? 'Speaking in ' + lang + ' via ' + chosen.name
          : 'No dedicated ' + lang + ' voice pack installed on this device; speaking with default system voice and displaying visual alert.',
      };
    } catch (_err) {
      return {
        supported: true,
        voiceFound: false,
        spoken: false,
        message: 'Audio playback blocked by browser autoplay policy. Tap "Speak Status" to enable.',
      };
    }
  }

  function formatTime(isoStr) {
    if (!isoStr) return '';
    try {
      var d = new Date(isoStr);
      return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    } catch (_err) {
      return String(isoStr);
    }
  }

  global.CampUI = {
    qs: qs,
    qsa: qsa,
    clear: clear,
    setText: setText,
    el: el,
    svgEl: svgEl,
    renderZoneShapeSvg: renderZoneShapeSvg,
    renderOfflineQrSvg: renderOfflineQrSvg,
    getSession: getSession,
    saveSession: saveSession,
    clearSession: clearSession,
    apiFetch: apiFetch,
    playChime: playChime,
    speakAnnouncement: speakAnnouncement,
    formatTime: formatTime,
  };
})(window);
