/* ==========================================================================
   LDS Controls — 브라우저 기본(시스템) UI를 LDS 컴포넌트로 교체
   window.LDS.toast(msg) · LDS.confirm(msg,{...}) · LDS.prompt(msg,value,{...})
   ========================================================================== */
(function () {
  if (window.LDSC && window.LDSC.__v) return;

  var CHECK = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m3 8.5 3.2 3.2L13 5"/></svg>';
  var CHEV = '<svg class="lds-select__chev" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m5 7.5 5 5 5-5"/></svg>';

  /* ---------------------------------------------------------------- toast */
  var toastWrap = null;
  function toast(msg) {
    if (!toastWrap) {
      toastWrap = document.createElement('div');
      toastWrap.className = 'lds-toast-wrap';
      toastWrap.setAttribute('role', 'status');
      toastWrap.setAttribute('aria-live', 'polite');
      document.body.appendChild(toastWrap);
    }
    var t = document.createElement('div');
    t.className = 'lds-toast';
    t.textContent = String(msg == null ? '' : msg);
    toastWrap.appendChild(t);
    setTimeout(function () {
      t.classList.add('is-out');
      setTimeout(function () { t.remove(); }, 240);
    }, 3000);
  }

  /* --------------------------------------------------------------- dialog */
  function dialog(opts) {
    opts = opts || {};
    return new Promise(function (resolve) {
      var back = document.createElement('div');
      back.className = 'lds-dialog-back';
      back.innerHTML =
        '<div class="lds-dialog" role="dialog" aria-modal="true">' +
        '<h3 class="lds-dialog__t"></h3><p class="lds-dialog__m"></p>' +
        (opts.input ? '<input class="lds-dialog__input" type="text">' : '') +
        '<div class="lds-dialog__acts">' +
        '<button type="button" class="lds-dialog__btn" data-a="cancel"></button>' +
        '<button type="button" class="lds-dialog__btn ' + (opts.danger ? 'lds-dialog__btn--danger' : 'lds-dialog__btn--pri') + '" data-a="ok"></button>' +
        '</div></div>';
      back.querySelector('.lds-dialog__t').textContent = opts.title || (opts.input ? '입력' : '확인');
      back.querySelector('.lds-dialog__m').textContent = opts.message || '';
      if (!opts.message) back.querySelector('.lds-dialog__m').remove();
      back.querySelector('[data-a="cancel"]').textContent = opts.cancelText || '취소';
      back.querySelector('[data-a="ok"]').textContent = opts.okText || '확인';
      var input = back.querySelector('.lds-dialog__input');
      if (input) input.value = opts.value || '';
      var done = false;
      function finish(v) {
        if (done) return;
        done = true;
        document.removeEventListener('keydown', onKey, true);
        back.remove();
        resolve(v);
      }
      function onKey(e) {
        if (e.key === 'Escape') { e.preventDefault(); finish(null); }
        else if (e.key === 'Enter' && (input ? document.activeElement === input : true)) { e.preventDefault(); finish(input ? input.value : true); }
      }
      back.addEventListener('click', function (e) {
        if (e.target === back) return finish(null);
        var b = e.target.closest('[data-a]');
        if (!b) return;
        finish(b.dataset.a === 'ok' ? (input ? input.value : true) : null);
      });
      document.addEventListener('keydown', onKey, true);
      document.body.appendChild(back);
      (input || back.querySelector('[data-a="ok"]')).focus();
      if (input) input.select();
    });
  }
  function confirmDlg(msg, opts) {
    opts = opts || {};
    return dialog({
      title: opts.title || '확인',
      message: msg,
      okText: opts.okText || '확인',
      cancelText: opts.cancelText || '취소',
      danger: opts.danger
    }).then(function (v) { return v === true; });
  }
  function promptDlg(msg, value, opts) {
    opts = opts || {};
    return dialog({
      title: opts.title || '입력',
      message: msg,
      input: true,
      value: value || '',
      okText: opts.okText || '저장',
      cancelText: opts.cancelText || '취소'
    });
  }

  /* --------------------------------------------------------------- select */
  var openPop = null;
  function closePop() {
    if (!openPop) return;
    openPop.btn.setAttribute('aria-expanded', 'false');
    openPop.list.remove();
    openPop = null;
  }
  document.addEventListener('pointerdown', function (e) {
    if (openPop && !openPop.list.contains(e.target) && !openPop.btn.contains(e.target)) closePop();
  }, true);
    /* 팝업 위치 계산(버튼 기준) — 열 때와 스크롤·리사이즈 후 따라갈 때 공용.      list.style.width가 이미 정해져 있으면(달력 268px) 그것을 쓰고,      아니면 버튼 폭(최소 180px)을 쓴다. */   function placePop(btn, list) {     var r = btn.getBoundingClientRect();     var w = parseFloat(list.style.width) || Math.max(r.width, 180);                                   if (false) {             }     return r;   }    /* 팝업이 열린 채 페이지가 스크롤·리사이즈되면 닫지 말고 버튼을 따라간다.      모바일에서 URL바 표시/숨김·포커스 스크롤로 생기는 scroll/resize가      팝업을 즉시 닫아 "국가 선택이 안 눌린다"로 보이던 문제를 고친다.      버튼이 화면 밖으로 나가거나 DOM에서 사라졌을 때만 닫는다.      팝업 내부 스크롤은 버튼 위치와 무관하니 그대로 둔다. */   var repositionQueued = false;   function repositionPop() {     repositionQueued = false;     if (!openPop) return;     var r = openPop.btn.getBoundingClientRect();     if ((!r.width && !r.height) || r.bottom < 0 || r.top > window.innerHeight) {       closePop();       return;     }     placePop(openPop.btn, openPop.list);   }   function scheduleReposition() {     if (!openPop || repositionQueued) return;     repositionQueued = true;     if (window.requestAnimationFrame) window.requestAnimationFrame(repositionPop);     else repositionPop();   }   window.addEventListener('resize', scheduleReposition);
  window.addEventListener('scroll', function (e) {
    if (!openPop) return;
    if (openPop.list.contains(e.target)) return;
    scheduleReposition();
  }, true);

  function optionRows(s) {
    var rows = [];
    Array.prototype.forEach.call(s.children, function (node) {
      if (node.tagName === 'OPTGROUP') {
        rows.push({ group: node.label });
        Array.prototype.forEach.call(node.children, function (o) {
          if (o.tagName === 'OPTION') rows.push({ v: o.value, label: o.textContent, disabled: o.disabled });
        });
      } else if (node.tagName === 'OPTION') {
        rows.push({ v: node.value, label: node.textContent, disabled: node.disabled });
      }
    });
    return rows;
  }

  function popList(btn, s, onPick) {
    closePop();
    var rows = optionRows(s);
    var list = document.createElement('div');
    list.className = 'lds-pop';
    list.setAttribute('role', 'listbox');
    rows.forEach(function (x, i) {
      if (x.group) {
        var h = document.createElement('div');
        h.className = 'lds-opt-group';
        h.textContent = x.group;
        list.appendChild(h);
        return;
      }
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'lds-opt' + (x.v === s.value ? ' is-on' : '');
      b.setAttribute('role', 'option');
      b.setAttribute('aria-selected', x.v === s.value ? 'true' : 'false');
      if (x.disabled) b.disabled = true;
      b.dataset.i = String(i);
      var t = document.createElement('span');
      t.className = 'lds-opt__t';
      t.textContent = x.label;
      b.appendChild(t);
      var c = document.createElement('span');
      c.className = 'lds-opt__c';
      c.innerHTML = CHECK;
      b.appendChild(c);
      list.appendChild(b);
    });
    document.body.appendChild(list);

    var r = btn.getBoundingClientRect();
    list.style.width = Math.max(btn.getBoundingClientRect().width, 180) + 'px'; placePop(btn, list);
     
     
     
     
     
    if (false) {
       
    }
    btn.setAttribute('aria-expanded', 'true');
    openPop = { btn: btn, list: list };

    var opts = [].slice.call(list.querySelectorAll('.lds-opt'));
    var on = opts.filter(function (b) { return b.classList.contains('is-on'); })[0] || opts[0];
    if (on) on.focus({ preventScroll: true });

    list.addEventListener('click', function (e) {
      var b = e.target.closest('.lds-opt');
      if (!b || b.disabled) return;
      var row = rows[+b.dataset.i];
      closePop();
      btn.focus({ preventScroll: true });
      onPick(row);
    });
    list.addEventListener('keydown', function (e) {
      var i = opts.indexOf(document.activeElement);
      if (e.key === 'ArrowDown') { e.preventDefault(); (opts[(i + 1) % opts.length] || opts[0]).focus(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); (opts[(i - 1 + opts.length) % opts.length] || opts[0]).focus(); }
      else if (e.key === 'Escape') { e.preventDefault(); closePop(); btn.focus(); }
      else if (e.key === 'Tab') closePop();
    });
  }

  function enhanceSelect(s) {
    if (!s || s.dataset.lds || s.dataset.ds || s.classList.contains('ds-native') || s.closest('.lds-skip')) return;
    s.dataset.lds = '1';
    var cs = window.getComputedStyle(s);
    var r = s.getBoundingClientRect();
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'lds-select';
    btn.setAttribute('aria-haspopup', 'listbox');
    btn.setAttribute('aria-expanded', 'false');
    if (s.getAttribute('aria-label')) btn.setAttribute('aria-label', s.getAttribute('aria-label'));
    if (s.title) btn.title = s.title;
    if (s.id) btn.dataset.for = s.id;
    btn.style.height = Math.round(Math.max(r.height || 0, 30)) + 'px';
    if (cs.fontSize) btn.style.fontSize = cs.fontSize;
    if (cs.fontWeight) btn.style.fontWeight = cs.fontWeight;
    if (cs.borderRadius) btn.style.borderRadius = cs.borderRadius;
    var label = document.createElement('span');
    var chev = document.createElement('span');
    chev.innerHTML = CHEV;
    btn.appendChild(label);
    btn.appendChild(chev.firstChild);

    var baseW = r.width > 12 ? Math.ceil(r.width) : 0;
    function fit() {
      var maxw = window.getComputedStyle(s).maxWidth;
      if (maxw && maxw !== 'none') btn.style.maxWidth = maxw;
      btn.style.width = 'auto';
      var autoW = Math.ceil(btn.getBoundingClientRect().width);
      var w = Math.max(baseW, autoW);
      if (w > 0) btn.style.width = 'min(' + w + 'px, 100%)';
    }
    function sync() {
      var o = s.options[s.selectedIndex];
      label.textContent = o ? o.textContent : '';
      btn.disabled = s.disabled;
      btn.setAttribute('aria-label', (s.getAttribute('aria-label') || '') + (o ? ' — ' + o.textContent : ''));
      fit();
    }
    s.classList.add('lds-select-native');
    s.tabIndex = -1;
    s.setAttribute('aria-hidden', 'true');
    s.after(btn);
    sync();

    btn.addEventListener('click', function () {
      if (btn.disabled) return;
      if (openPop && openPop.btn === btn) { closePop(); return; }
      popList(btn, s, function (row) {
        s.value = row.v;
        s.dispatchEvent(new Event('input', { bubbles: true }));
        s.dispatchEvent(new Event('change', { bubbles: true }));
        sync();
      });
    });
    btn.addEventListener('keydown', function (e) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        if (!openPop || openPop.btn !== btn) btn.click();
      }
    });
    s.addEventListener('change', sync);
    // 코드에서 select.value / selectedIndex 를 직접 바꿔도 버튼 라벨이 따라가게 한다.
    try {
      var vd = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
      var sd = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'selectedIndex');
      if (vd) Object.defineProperty(s, 'value', { configurable: true, get: function () { return vd.get.call(this); }, set: function (v) { vd.set.call(this, v); sync(); } });
      if (sd) Object.defineProperty(s, 'selectedIndex', { configurable: true, get: function () { return sd.get.call(this); }, set: function (v) { sd.set.call(this, v); sync(); } });
    } catch (e) {}
    var mo = new MutationObserver(function () { sync(); });
    mo.observe(s, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled', 'aria-label'] });
    window.addEventListener('resize', fit);
  }

  /* ------------------------------------------------------------------ date */
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function ymd(d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
  function fmtDate(v) {
    if (!v) return '';
    var p = v.split('-');
    if (p.length !== 3) return v;
    return p[0] + '. ' + (+p[1]) + '. ' + (+p[2]) + '.';
  }
  var CAL_ICON = '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><rect x="3" y="5" width="14" height="12" rx="2.5"/><path d="M3 9h14M7 3v3M13 3v3"/></svg>';
  var PREV = '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m12 5-5 5 5 5"/></svg>';
  var NEXT = '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m8 5 5 5-5 5"/></svg>';

  function openCal(btn, el, sync) {
    closePop();
    var pop = document.createElement('div');
    pop.className = 'lds-pop lds-cal';
    var cur = el.value && /^\d{4}-\d{2}-\d{2}$/.test(el.value) ? new Date(el.value + 'T00:00:00') : new Date();
    var view = new Date(cur.getFullYear(), cur.getMonth(), 1);
    var today = new Date();
    var min = el.min || '', max = el.max || '';

    function render() {
      var y = view.getFullYear(), m = view.getMonth();
      var first = new Date(y, m, 1).getDay();
      var days = new Date(y, m + 1, 0).getDate();
      var prevDays = new Date(y, m, 0).getDate();
      var cells = [];
      for (var i = first - 1; i >= 0; i--) cells.push({ d: new Date(y, m - 1, prevDays - i), out: true });
      for (var d = 1; d <= days; d++) cells.push({ d: new Date(y, m, d), out: false });
      while (cells.length % 7 !== 0 || cells.length < 42) {
        var last = cells[cells.length - 1].d;
        cells.push({ d: new Date(last.getFullYear(), last.getMonth(), last.getDate() + 1), out: true });
        if (cells.length >= 42) break;
      }
      pop.innerHTML = '<div class="lds-cal__h"><div class="lds-cal__t">' + y + '년 ' + (m + 1) + '월</div><div class="lds-cal__nav"><button type="button" data-nav="-1" aria-label="이전 달">' + PREV + '</button><button type="button" data-nav="1" aria-label="다음 달">' + NEXT + '</button></div></div><div class="lds-cal__grid">' + ['일', '월', '화', '수', '목', '금', '토'].map(function (w) { return '<div class="lds-cal__dow">' + w + '</div>'; }).join('') + cells.map(function (c) {
        var v = ymd(c.d), cls = 'lds-cal__d' + (c.out ? ' is-out' : '');
        if (v === el.value) cls += ' is-on';
        if (v === ymd(today)) cls += ' is-today';
        var dis = (min && v < min) || (max && v > max);
        return '<button type="button" class="' + cls + '" data-v="' + v + '"' + (dis ? ' disabled' : '') + '>' + c.d.getDate() + '</button>';
      }).join('') + '</div><div class="lds-cal__f"><button type="button" data-today>오늘</button><button type="button" data-clear>지우기</button></div>';
    }
    render();
    document.body.appendChild(pop);
    var r = btn.getBoundingClientRect();
    pop.style.width = '268px'; placePop(btn, pop);
     
     
     
    pop.style.width = '268px';
     
     
    btn.setAttribute('aria-expanded', 'true');
    openPop = { btn: btn, list: pop };

    function pick(v) {
      el.value = v;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      sync();
      closePop();
      btn.focus({ preventScroll: true });
    }
    pop.addEventListener('click', function (e) {
      var n = e.target.closest('[data-nav]');
      if (n) { view = new Date(view.getFullYear(), view.getMonth() + (+n.dataset.nav), 1); render(); return; }
      if (e.target.closest('[data-today]')) { var t = new Date(); view = new Date(t.getFullYear(), t.getMonth(), 1); pick(ymd(t)); return; }
      if (e.target.closest('[data-clear]')) { pick(''); return; }
      var d = e.target.closest('[data-v]');
      if (d && !d.disabled) pick(d.dataset.v);
    });
  }

  function enhanceDate(el) {
    if (!el || el.dataset.ldsDate || el.closest('.lds-skip')) return;
    el.dataset.ldsDate = '1';
    var cs = window.getComputedStyle(el);
    var r = el.getBoundingClientRect();
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'lds-date';
    btn.setAttribute('aria-haspopup', 'dialog');
    btn.setAttribute('aria-expanded', 'false');
    if (el.getAttribute('aria-label')) btn.setAttribute('aria-label', el.getAttribute('aria-label'));
    if (r.height > 0) btn.style.height = Math.round(r.height) + 'px';
    if (r.width > 0) btn.style.width = Math.round(r.width) + 'px';
    if (cs.fontSize) btn.style.fontSize = cs.fontSize;
    if (cs.borderRadius) btn.style.borderRadius = cs.borderRadius;
    var span = document.createElement('span');
    var ic = document.createElement('span');
    ic.innerHTML = CAL_ICON;
    btn.appendChild(span);
    btn.appendChild(ic.firstChild);
    function sync() {
      var v = el.value;
      span.textContent = fmtDate(v) || (el.getAttribute('placeholder') || '날짜 선택');
      btn.classList.toggle('is-empty', !v);
      btn.disabled = el.disabled;
      var r2 = el.getBoundingClientRect();
      if (r2.width > 20) btn.style.width = Math.ceil(r2.width) + 'px';
    }
    el.classList.add('lds-date-native');
    el.tabIndex = -1;
    el.setAttribute('aria-hidden', 'true');
    el.after(btn);
    sync();
    btn.addEventListener('click', function () { if (!btn.disabled) openCal(btn, el, sync); });
    el.addEventListener('change', sync);
    el.addEventListener('input', sync);
  }

  /* ------------------------------------------------------------- controls */
  function enhanceInput(el) {
    if (!el || el.dataset.ldsInp) return;
    if (el.type === 'checkbox' && !el.closest('.sw,.tg,.switch,.ds-switch')) {
      el.dataset.ldsInp = '1';
      el.classList.add('lds-check');
    } else if (el.type === 'radio') {
      el.dataset.ldsInp = '1';
      el.classList.add('lds-radio');
    } else if (el.type === 'range') {
      if (el.classList.contains('seek') || el.closest('.mp-seek') || el.dataset.nativeStyle) return;
      el.dataset.ldsInp = '1';
      el.classList.add('lds-range');
    } else if (el.type === 'number') {
      el.dataset.ldsInp = '1';
      el.classList.add('lds-num');
    }
  }
  function enhanceAll(root) {
    root = root || document;
    if (root.querySelectorAll) {
      root.querySelectorAll('select').forEach(enhanceSelect);
      root.querySelectorAll('input[type="checkbox"],input[type="radio"],input[type="range"],input[type="number"]').forEach(enhanceInput);
      root.querySelectorAll('input[type="date"],input[type="datetime-local"],input[type="month"]').forEach(enhanceDate);
    }
    if (root.matches && root.matches('select')) enhanceSelect(root);
    if (root.matches && root.matches('input')) enhanceInput(root);
  }

  var mo = new MutationObserver(function (ms) {
    ms.forEach(function (m) {
      if (m.type === 'childList') {
        m.addedNodes.forEach(function (n) {
          if (n.nodeType === 1) enhanceAll(n);
        });
      }
    });
  });

  function boot() {
    enhanceAll(document.body);
    mo.observe(document.body, { childList: true, subtree: true });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();

  var api = {
    __v: '1.1',
    toast: toast,
    confirm: confirmDlg,
    prompt: promptDlg,
    enhance: enhanceAll,
    close: closePop
  };
  window.LDSC = api;
  // 다른 디자인시스템이 window.LDS를 쓰는 서비스에서는 덮어쓰지 않는다.
  if (!window.LDS) window.LDS = api;
  else if (typeof window.LDS === 'object') {
    ['toast', 'confirm', 'prompt', 'enhance', 'close'].forEach(function (k) { if (typeof window.LDS[k] !== 'function') window.LDS[k] = api[k]; });
  }
  // alert()는 토스트로 대체 (동기 반환값이 없어 안전)
  window.alert = function (msg) { toast(msg); };
})();
