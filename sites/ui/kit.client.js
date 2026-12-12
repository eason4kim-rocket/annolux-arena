// 共享交互组件的前端脚本（说明见 kit.ts）。不用随机数、不读真实时钟、不自动播放，保证截图可复现。
(function () {
  var W = window, D = document;
  D.documentElement.classList.add("ui-js");
  W.__uiBusy = 0;
  function busy(p) { W.__uiBusy++; return p.then(function (v) { W.__uiBusy--; return v; }, function (e) { W.__uiBusy--; throw e; }); }
  function $(s, r) { return (r || D).querySelector(s); }
  function $$(s, r) { return Array.prototype.slice.call((r || D).querySelectorAll(s)); }
  function el(tag, cls, txt) { var e = D.createElement(tag); if (cls) e.className = cls; if (txt != null) e.textContent = txt; return e; }
  // 界面文字：非中文地区由页面里的 window.__uiT 提供译文
  function T(s) { var m = window.__uiT; return (m && m[s]) || s; }
  function btn(cls, txt) { var b = el("button", cls, txt); b.type = "button"; return b; }
  function json(s, d) { try { return JSON.parse(s); } catch (e) { return d; } }
  function fire(n, type) { n.dispatchEvent(new Event(type, { bubbles: true })); }

  // ---------- 轻提示：用户下一次操作时消失 ----------
  var toasts = $$(".ui-toast");
  if (toasts.length) {
    var hide = function () { toasts.forEach(function (t) { t.remove(); }); ["pointerdown", "keydown", "wheel", "touchstart"].forEach(function (k) { D.removeEventListener(k, hide, true); }); };
    ["pointerdown", "keydown", "wheel", "touchstart"].forEach(function (k) { D.addEventListener(k, hide, true); });
  }

  // ---------- 底部弹层 ----------
  var mask = el("div", "ui-mask"); mask.hidden = true; D.body.appendChild(mask);
  function openSheet(id) {
    var s = $('[data-ui-sheet="' + id + '"]'); if (!s) return;
    s.classList.add("open"); mask.hidden = false;
  }
  function closeSheets() { $$("[data-ui-sheet].open").forEach(function (s) { s.classList.remove("open"); }); mask.hidden = true; }
  mask.addEventListener("click", closeSheets);
  $$("[data-ui-sheet]").forEach(function (s) {
    var id = s.getAttribute("data-ui-sheet");
    var hd = el("div", "ui-sheet-hd"); hd.appendChild(el("strong", null, s.getAttribute("data-ui-title") || ""));
    var x = btn("ui-x", "✕"); x.setAttribute("aria-label", T("关闭")); x.addEventListener("click", closeSheets); hd.appendChild(x);
    s.insertBefore(hd, s.firstChild);
    var bar = json(s.getAttribute("data-ui-bar"), null);
    if (bar && !$(".ui-actbar")) {
      var b = el("div", "ui-actbar"); b.setAttribute("data-ui-fixed", "");
      bar.forEach(function (it) {
        if (it.href) { var a = el("a", null, it.t); a.href = it.href; b.appendChild(a); return; }
        var o = btn("ui-btn " + (it.open ? "ui-btn-main" : "ui-btn-sub"), it.t); o.setAttribute("data-ui-open", id);
        o.addEventListener("click", function () { openSheet(id); }); b.appendChild(o);
      });
      D.body.appendChild(b); D.body.classList.add("ui-has-actbar");
    }
  });

  // ---------- 规格标签 / 券卡片 ----------
  $$("select[data-ui-chips]").forEach(function (sel) {
    var box = el("div", "ui-chips " + (sel.getAttribute("data-ui-chips") || "")); box.setAttribute("data-ui-for", sel.name);
    function sync() { $$(".ui-chip", box).forEach(function (c) { c.classList.toggle("on", c.getAttribute("data-value") === sel.value); c.setAttribute("aria-pressed", c.classList.contains("on") ? "true" : "false"); }); }
    $$("option", sel).forEach(function (o) {
      var c = btn("ui-chip", o.text); c.setAttribute("data-value", o.value);
      if (o.disabled) c.disabled = true;
      c.addEventListener("click", function () { if (o.disabled) return; sel.value = o.value; fire(sel, "input"); fire(sel, "change"); });
      box.appendChild(c);
    });
    sel.addEventListener("change", sync);
    sel.classList.add("ui-hidden");
    sel.parentNode.insertBefore(box, sel.nextSibling);
    sync();
  });

  // ---------- 数量加减 ----------
  $$("input[data-ui-stepper]").forEach(function (inp) {
    var w = el("span", "ui-stepper"); inp.parentNode.insertBefore(w, inp);
    var m = btn("ui-step", "−"), p = btn("ui-step", "+");
    m.setAttribute("aria-label", T("减少")); p.setAttribute("aria-label", T("增加"));
    function set(d) {
      var v = (parseInt(inp.value, 10) || 0) + d, min = inp.min === "" ? 0 : +inp.min, max = inp.max === "" ? 99 : +inp.max;
      inp.value = String(Math.max(min, Math.min(max, v))); fire(inp, "input"); fire(inp, "change");
    }
    m.addEventListener("click", function () { set(-1); }); p.addEventListener("click", function () { set(1); });
    w.appendChild(m); w.appendChild(inp); w.appendChild(p);
  });

  // ---------- 提交前确认 ----------
  function modal(msg, ok) {
    var m = el("div", "ui-modal"); m.id = "__ui_modal";
    var d = el("div", "ui-dialog"); d.setAttribute("role", "dialog"); d.appendChild(el("p", null, msg));
    var row = el("div", "ui-dialog-btns"), c = btn("ui-btn ui-btn-sub", T("再想想")), o = btn("ui-btn ui-btn-main", T("确定"));
    o.setAttribute("data-ui-ok", "");
    row.appendChild(c); row.appendChild(o); d.appendChild(row); m.appendChild(d); D.body.appendChild(m);
    c.addEventListener("click", function () { m.remove(); });
    o.addEventListener("click", function () { m.remove(); ok(); });
  }
  D.addEventListener("submit", function (e) {
    var f = e.target, msg = f.getAttribute && f.getAttribute("data-ui-confirm");
    if (!msg || f.__uiOk) return;
    e.preventDefault();
    modal(msg, function () { f.__uiOk = true; if (f.requestSubmit) f.requestSubmit(); else f.submit(); });
  }, true);

  // ---------- 加载更多 ----------
  $$("[data-ui-more]").forEach(function (pager) {
    var sel = pager.getAttribute("data-ui-more"), list = $(sel); if (!list) return;
    var a = $("a[data-ui-next]", pager), next = a && a.getAttribute("href");
    pager.textContent = "";
    var b = btn("ui-more", ""); pager.appendChild(b);
    function label() { b.textContent = next ? T("加载更多") : T("— 已经到底了 —"); b.disabled = !next; }
    label();
    b.addEventListener("click", function () {
      if (!next) return;
      b.disabled = true; b.textContent = T("加载中…");
      busy(fetch(next, { headers: { "x-ui-fetch": "1" } }).then(function (r) { return r.text(); })).then(function (h) {
        var doc = new DOMParser().parseFromString(h, "text/html"), nl = $(sel, doc);
        if (nl) while (nl.firstElementChild) list.appendChild(D.importNode(nl.firstElementChild, true)) && nl.removeChild(nl.firstElementChild);
        var na = $("[data-ui-more] a[data-ui-next]", doc); next = na && na.getAttribute("href"); label();
      }, function () { label(); });
    });
  });

  // ---------- 搜索联想 ----------
  $$("input[data-ui-suggest]").forEach(function (q) {
    var box = el("div", "ui-suggest"); box.hidden = true; box.setAttribute("role", "listbox");
    D.body.appendChild(box);
    var seq = 0;
    function place() { var r = q.getBoundingClientRect(); box.style.left = (r.left + W.scrollX) + "px"; box.style.top = (r.bottom + W.scrollY + 2) + "px"; box.style.width = Math.max(240, r.width) + "px"; }
    q.setAttribute("autocomplete", "off");
    q.addEventListener("input", function () {
      var v = q.value.trim(), my = ++seq;
      if (!v) { box.hidden = true; return; }
      busy(fetch(q.getAttribute("data-ui-suggest") + "?q=" + encodeURIComponent(v), { headers: { "x-ui-fetch": "1" } }).then(function (r) { return r.json(); })).then(function (list) {
        if (my !== seq) return;
        box.textContent = "";
        list.forEach(function (t) { var a = el("a", null, t); a.href = "/search?q=" + encodeURIComponent(t); box.appendChild(a); });
        place(); box.hidden = !list.length;
      }, function () {});
    });
    D.addEventListener("pointerdown", function (e) { if (e.target !== q && !box.contains(e.target)) box.hidden = true; }, true);
    q.form && q.form.addEventListener("submit", function () { box.hidden = true; });
  });

  // ---------- 轮播（手动滑动，不自动播放） ----------
  $$("[data-ui-carousel]").forEach(function (c) {
    var track = $(".ui-track", c), n = track.children.length; if (n < 2) return;
    var dots = el("div", "ui-dots"); for (var i = 0; i < n; i++) dots.appendChild(el("i"));
    c.appendChild(dots);
    // 从右到左的页面里 scrollLeft 是负数，统一按绝对值算第几张
    var sgn = getComputedStyle(track).direction === "rtl" ? -1 : 1;
    function idx() { return Math.round(Math.abs(track.scrollLeft) / Math.max(1, track.clientWidth)); }
    function sync() { var k = idx(); $$("i", dots).forEach(function (d, j) { d.classList.toggle("on", j === k); }); }
    track.addEventListener("scroll", sync, { passive: true }); sync();
    var l = btn("ui-arrow l", "‹"), r = btn("ui-arrow r", "›");
    l.setAttribute("aria-label", T("上一张")); r.setAttribute("aria-label", T("下一张"));
    l.addEventListener("click", function () { track.scrollLeft = sgn * ((idx() - 1 + n) % n) * track.clientWidth; sync(); });
    r.addEventListener("click", function () { track.scrollLeft = sgn * ((idx() + 1) % n) * track.clientWidth; sync(); });
    c.appendChild(l); c.appendChild(r);
  });

  // ---------- 列表筛选标签 ----------
  $$("[data-ui-filter]").forEach(function (t) {
    var key = t.getAttribute("data-ui-filter"), tabs = json(t.getAttribute("data-ui-tabs"), []);
    var rows = $$("tr[data-" + key + "]", t), bar = el("div", "ui-tabs");
    tabs.forEach(function (tb, i) {
      var n = tb[0] ? rows.filter(function (r) { return r.getAttribute("data-" + key) === tb[0]; }).length : rows.length;
      var b = btn("ui-tab" + (i ? "" : " on"), tb[1] + (tb[0] && n ? " " + n : ""));
      b.addEventListener("click", function () {
        $$(".ui-tab", bar).forEach(function (x) { x.classList.remove("on"); }); b.classList.add("on");
        rows.forEach(function (r) { r.hidden = !!tb[0] && r.getAttribute("data-" + key) !== tb[0]; });
      });
      bar.appendChild(b);
    });
    t.parentNode.insertBefore(bar, t);
  });

  // ---------- 手机底部导航 ----------
  var tb = json(D.body.getAttribute("data-ui-tabbar"), null);
  if (tb && !$(".ui-actbar")) {
    var nav = el("nav", "ui-tabbar"); nav.setAttribute("data-ui-fixed", ""); nav.setAttribute("aria-label", T("底部导航"));
    var path = location.pathname;
    tb.forEach(function (it) {
      var a = el("a"); a.href = it[0];
      var on = it[0] === "/" ? path === "/" : path.indexOf(it[0]) === 0 || (it[3] || []).some(function (p) { return path.indexOf(p) === 0; });
      if (on) { a.className = "on"; a.setAttribute("aria-current", "page"); }
      a.appendChild(el("b", null, it[2] || "•")); a.appendChild(el("span", null, it[1]));
      if (it[4]) a.appendChild(el("sup", null, String(it[4])));
      nav.appendChild(a);
    });
    D.body.appendChild(nav); D.body.classList.add("ui-has-tabbar");
  }

  // ---------- 回到顶部 ----------
  var top = btn("ui-top", "↑"); top.setAttribute("aria-label", T("回到顶部")); top.setAttribute("data-ui-fixed", ""); top.hidden = true;
  D.body.appendChild(top);
  top.addEventListener("click", function () { W.scrollTo(0, 0); });
  function onScroll() { top.hidden = W.scrollY < 900; }
  W.addEventListener("scroll", onScroll, { passive: true }); onScroll();
})();
