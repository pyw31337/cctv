/* LDS §30 — 서비스별 lds-controls 복사본은 폐기되었습니다. 이 파일은 lets 공통 컨트롤(js/lds-controls.js)로 위임하는
   호환 껍데기입니다(옛 API LDS.toast/confirm/prompt 를 쓰는 코드가 그대로 동작). 새 코드는 LdsControls 를 직접 쓰세요.
   복사·수정 금지 — 내용은 lets/sdk/legacy-lds-controls-stub.js 와 항상 같아야 합니다. */
(function () {
  if (window.LDSC && window.LDSC.__v) return;
  var B = 'https://pyw31337.github.io/lets-sdk/', V = '?v=20261220a', d = document, h = d.head || d.documentElement;
  if (!d.querySelector('link[href*="/lets-sdk/css/lds-controls.css"]')) { var l = d.createElement('link'); l.rel = 'stylesheet'; l.href = B + 'css/lds-controls.css' + V; h.appendChild(l); }
  if (!window.LdsControls && !d.querySelector('script[src*="/lets-sdk/js/lds-controls.js"]')) { var s = d.createElement('script'); s.src = B + 'js/lds-controls.js' + V; s.async = true; h.appendChild(s); }
  var waiting = null;
  function ctl() {
    if (window.LdsControls) return Promise.resolve(window.LdsControls);
    if (waiting) return waiting;
    waiting = new Promise(function (res) {
      var n = 0, t = setInterval(function () { if (window.LdsControls || ++n > 100) { clearInterval(t); res(window.LdsControls || null); } }, 50);
    });
    return waiting;
  }
  var api = {
    __v: '2.0',
    toast: function (m) { return ctl().then(function (c) { if (c) c.toast(m); }); },
    confirm: function (m, o) { o = o || {}; return ctl().then(function (c) { return c ? c.confirm(m, { title: o.title, ok: o.okText, cancel: o.cancelText, danger: o.danger }) : false; }); },
    prompt: function (m, v, o) { o = o || {}; return ctl().then(function (c) { return c ? c.prompt(m, { title: o.title, value: v, ok: o.okText, cancel: o.cancelText }) : null; }); },
    enhance: function () { return ctl().then(function (c) { if (c) c.enhance(); }); },
    close: function () { if (window.LdsControls) window.LdsControls.close(); }
  };
  window.LDSC = api;
  if (!window.LDS) window.LDS = api;
  else if (typeof window.LDS === 'object') ['toast', 'confirm', 'prompt', 'enhance', 'close'].forEach(function (k) { if (typeof window.LDS[k] !== 'function') window.LDS[k] = api[k]; });
  window.alert = function (m) { api.toast(m); };   // 돌려받을 값이 없는 안내는 토스트로
})();
