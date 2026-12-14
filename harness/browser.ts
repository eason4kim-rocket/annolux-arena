// 截图环境：真浏览器（Chromium，由 playwright-core 驱动），agent 只看截图、只用坐标操作。
// 动作格式用通用的 computer-use 动作名（坐标是 CSS 像素，原点在截图左上角），再加手机手势和 answer。
//
// 桌面（1280×800）和手机（390×844，触屏）两种视口：
//   {"action":"screenshot"}
//   {"action":"left_click","coordinate":[x,y]}        也有 double_click / triple_click / right_click / mouse_move
//   {"action":"type","text":"纯棉T恤"}                 往当前焦点里打字
//   {"action":"key","text":"Return"}                  xdotool 风格按键：Return、BackSpace、ctrl+a、Tab、Page_Down…
//   {"action":"scroll","coordinate":[x,y],"scroll_direction":"down","scroll_amount":3}   1 格 = 100 像素
//   {"action":"wait","duration":1}
// 元素编号模式（reset 时 som=true）额外：
//   {"action":"click_element","element":12}          点第 12 号元素的中心（手机上是 tap）
// 手机额外：
//   {"action":"tap","coordinate":[x,y]}
//   {"action":"long_press","coordinate":[x,y],"duration":0.8}
//   {"action":"swipe","start_coordinate":[x,y],"coordinate":[x2,y2]}   手指从起点划到终点（往上划 = 页面往下走）
//   {"action":"back"}                                 系统返回键
// 结束：
//   {"action":"answer","text":"..."}                  结束回合并给出最终回答
//
// 下拉框：Chromium 无头模式下系统下拉弹窗不会出现在截图里，所以页面里注入一个“画在页面上的”选项列表，
// 点下拉框就在它下面展开，点选项即选中。网站 HTML 本身不变，文本环境不受影响。
import { t } from "../core/i18n.ts";
import { chromium, type Browser, type BrowserContext, type CDPSession, type Page } from "playwright-core";
import { simCall } from "./client.ts";

export type ViewportName = "desktop" | "mobile";
export const VIEWPORTS: Record<ViewportName, { width: number; height: number; mobile: boolean }> = {
  desktop: { width: 1280, height: 800, mobile: false },
  mobile: { width: 390, height: 844, mobile: true },
};
const SCROLL_STEP = 100;

type XY = [number, number];
export type CuAction = {
  action: string;
  coordinate?: XY;
  start_coordinate?: XY;
  text?: string;
  scroll_direction?: "up" | "down" | "left" | "right";
  scroll_amount?: number;
  duration?: number;
  element?: number;
};
// 元素编号模式（SoM）：截图上给可见的可交互元素画编号框，同时返回编号列表；动作里可以用 click_element 按编号点
export type SomElement = { id: number; role: string; text: string; box: [number, number, number, number] };
export type Observation = { screenshot: string; elements?: SomElement[] };
export type BrowserStep = Observation & { done: boolean; answer?: string; error?: string; url: string };

const KEY_MAP: Record<string, string> = {
  return: "Enter", enter: "Enter", kp_enter: "Enter", backspace: "Backspace", tab: "Tab", escape: "Escape", esc: "Escape",
  delete: "Delete", space: " ", up: "ArrowUp", down: "ArrowDown", left: "ArrowLeft", right: "ArrowRight",
  page_down: "PageDown", page_up: "PageUp", pagedown: "PageDown", pageup: "PageUp", home: "Home", end: "End",
  ctrl: "Control", control: "Control", alt: "Alt", shift: "Shift", super: "Meta", cmd: "Meta", meta: "Meta",
};
export function mapKey(combo: string): string {
  return combo.split("+").map((k) => KEY_MAP[k.trim().toLowerCase()] ?? (k.trim().length === 1 ? k.trim() : k.trim())).join("+");
}

// 注入到每个页面：去掉光标闪烁和平滑滚动（截图确定），并用页面内列表代替系统下拉弹窗
const INIT_SCRIPT = `(() => {
  const css = '*{caret-color:transparent!important;scroll-behavior:auto!important;transition:none!important;animation:none!important}'
    + '#__arena_listbox{position:absolute;z-index:2147483647;background:#fff;border:1px solid #888;box-shadow:0 4px 12px rgba(0,0,0,.2);'
    + 'font:15px -apple-system,"PingFang SC","Noto Sans CJK SC","WenQuanYi Micro Hei",sans-serif;min-width:120px;max-width:92vw}'
    + '#__arena_listbox div{padding:9px 12px;border-bottom:1px solid #eee;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}'
    + '#__arena_listbox div[data-selected="1"]{background:#e7f1fb}#__arena_listbox div[data-disabled="1"]{color:#aaa}';
  const close = () => { const b = document.getElementById('__arena_listbox'); if (b) b.remove(); };
  const open = (sel) => {
    close();
    const r = sel.getBoundingClientRect();
    const box = document.createElement('div');
    box.id = '__arena_listbox';
    box.style.left = (r.left + window.scrollX) + 'px';
    box.style.top = (r.bottom + window.scrollY + 2) + 'px';
    box.style.minWidth = Math.max(120, r.width) + 'px';
    for (const o of sel.options) {
      const d = document.createElement('div');
      d.textContent = o.text;
      d.dataset.value = o.value;
      if (o.value === sel.value) d.dataset.selected = '1';
      if (o.disabled) d.dataset.disabled = '1';
      d.addEventListener('mousedown', (e) => e.preventDefault());
      d.addEventListener('click', (e) => {
        e.stopPropagation();
        // 列表盖住了下拉框时，展开那一下的 click 会落到选项上：只认在列表里按下的点击
        if (o.disabled || box.dataset.armed !== '1') return;
        sel.value = o.value;
        sel.dispatchEvent(new Event('input', { bubbles: true }));
        sel.dispatchEvent(new Event('change', { bubbles: true }));
        close();
      });
      box.appendChild(d);
    }
    document.body.appendChild(box);
    // 列表放不进屏幕下方时改放到下拉框上方；上下都放不下就居中成可滚动的浮层（手机上长列表也点得到）
    // 列表右边超出屏幕会撑宽页面、让手机端缩放：往左挪回屏幕内
    const cw = document.documentElement.clientWidth, bw = box.offsetWidth;
    if (r.left + bw > cw - 4) box.style.left = (Math.max(4, cw - 4 - bw) + window.scrollX) + 'px';
    const h = box.offsetHeight;
    // 底部固定栏（手机标签栏等）挡住的部分不算可用空间
    let vh = Math.min(window.innerHeight, document.documentElement.clientHeight, window.visualViewport ? window.visualViewport.height : 1e9);
    for (let e = document.elementFromPoint(window.innerWidth / 2, vh - 2); e && e !== document.body; e = e.parentElement) {
      if (e !== box && getComputedStyle(e).position === 'fixed') { vh = Math.min(vh, e.getBoundingClientRect().top); break; }
    }
    if (r.bottom + 2 + h > vh) {
      if (r.top - 2 - h >= 0) box.style.top = (r.top + window.scrollY - 2 - h) + 'px';
      else { box.style.position = 'fixed'; box.style.maxHeight = (vh - 16) + 'px'; box.style.overflowY = 'auto'; box.style.top = Math.max(8, (vh - Math.min(h, vh - 16)) / 2) + 'px'; }
    }
  };
  // 鼠标和手指都会触发 pointerdown：点下拉框就展开页面内列表；mousedown 上拦掉系统弹窗
  document.addEventListener('pointerdown', (e) => {
    const sel = e.target && e.target.closest ? e.target.closest('select') : null;
    if (sel) { sel.focus(); if (document.getElementById('__arena_listbox')) close(); else open(sel); return; }
    const lb = e.target && e.target.closest ? e.target.closest('#__arena_listbox') : null;
    if (lb) lb.dataset.armed = '1'; else close();
  }, true);
  document.addEventListener('mousedown', (e) => {
    if (e.target && e.target.closest && e.target.closest('select')) e.preventDefault();
  }, true);
  const addCss = () => { const s = document.createElement('style'); s.textContent = css; document.head.appendChild(s); };
  if (document.head) addCss(); else document.addEventListener('DOMContentLoaded', addCss);
})();`;

// 给可见、没被挡住的可交互元素编号，画框和号码（框是 pointer-events:none 的覆盖层，不影响点击）
const SOM_MARK = `(() => {
  const sel = 'a[href],button,input:not([type=hidden]),select,textarea,#__arena_listbox div';
  const W = innerWidth, H = innerHeight, out = [];
  const layer = document.createElement('div');
  layer.id = '__som';
  layer.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647';
  const colors = ['#e6194b','#3cb44b','#4363d8','#f58231','#911eb4','#008080','#9a6324','#800000'];
  for (const el of document.querySelectorAll(sel)) {
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2 || r.bottom <= 0 || r.right <= 0 || r.top >= H || r.left >= W) continue;
    if (el.checkVisibility && !el.checkVisibility({ visibilityProperty: true })) continue;
    const cx = Math.min(W - 1, Math.max(0, r.left + r.width / 2)), cy = Math.min(H - 1, Math.max(0, r.top + r.height / 2));
    const top = document.elementFromPoint(cx, cy);
    const lbl = el.closest('label');
    if (!top || !(top === el || el.contains(top) || (lbl && top.closest('label') === lbl))) continue;
    const id = out.length + 1, c = colors[id % colors.length];
    const tag = el.tagName.toLowerCase();
    const N = ${JSON.stringify({ a: t("链接"), button: t("按钮"), select: t("下拉框"), textarea: t("多行输入框"), div: t("选项"), radio: t("单选"), checkbox: t("复选框"), input: t("输入框"), cur: t("当前值「{0}」"), sel: t("当前「{0}」") })};
    const role = tag === 'a' ? N.a : tag === 'button' ? N.button : tag === 'select' ? N.select : tag === 'textarea' ? N.textarea
      : tag === 'div' ? N.div : el.type === 'radio' ? N.radio : el.type === 'checkbox' ? N.checkbox : N.input;
    const lab = el.labels && el.labels[0] ? el.labels[0].textContent : '';
    let text = (tag === 'input' || tag === 'textarea') ? ((lab || el.placeholder || el.name || '') + (el.value && el.type !== 'radio' ? ' ' + N.cur.replace('{0}', el.value) : ''))
      : tag === 'select' ? ((lab || '') + ' ' + N.sel.replace('{0}', el.selectedOptions[0] ? el.selectedOptions[0].text : '')) : (el.textContent || el.getAttribute('aria-label') || '');
    text = text.replace(/\\s+/g, ' ').trim().slice(0, 40);
    out.push({ id, role, text, box: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)] });
    const b = document.createElement('div');
    b.style.cssText = 'position:absolute;border:2px solid ' + c + ';left:' + r.left + 'px;top:' + r.top + 'px;width:' + r.width + 'px;height:' + r.height + 'px;box-sizing:border-box';
    const t = document.createElement('span');
    t.textContent = id;
    t.style.cssText = 'position:absolute;left:-2px;top:-15px;background:' + c + ';color:#fff;font:bold 11px/13px sans-serif;padding:0 3px';
    if (r.top < 14) t.style.top = '0px';
    b.appendChild(t);
    layer.appendChild(b);
  }
  document.body.appendChild(layer);
  return out;
})()`;

export function isSameOrigin(url: string, origin: string): boolean {
  try {
    const u = new URL(url);
    return (u.protocol === "http:" || u.protocol === "https:") && u.origin === origin;
  } catch {
    return false;
  }
}

export type BrowserEnvOpts = { site: string; sim: string; viewport?: ViewportName; executablePath?: string; headless?: boolean; controlToken?: string };

export class BrowserEnv {
  readonly site: string;
  readonly sim: string;
  readonly viewport: ViewportName;
  private controlToken?: string;
  private graded = false;
  private browser: Browser;
  private context: BrowserContext | null = null;
  private cdp: CDPSession | null = null;
  page!: Page;
  instruction = "";
  lastStatus = 200;
  private navPending = 0;

  private constructor(browser: Browser, opts: BrowserEnvOpts) {
    this.browser = browser;
    this.site = opts.site.replace(/\/$/, "");
    this.sim = opts.sim.replace(/\/$/, "");
    this.viewport = opts.viewport ?? "desktop";
    this.controlToken = opts.controlToken;
  }

  static async launch(opts: BrowserEnvOpts): Promise<BrowserEnv> {
    const executablePath = opts.executablePath ?? process.env.CHROME_PATH ?? undefined;
    const browser = await chromium.launch({
      headless: opts.headless ?? true,
      executablePath,
      args: ["--font-render-hinting=none", "--disable-lcd-text", "--hide-scrollbars", "--disable-smooth-scrolling", "--no-sandbox", "--disable-dev-shm-usage"],
    });
    return new BrowserEnv(browser, opts);
  }

  get size() { const v = VIEWPORTS[this.viewport]; return { width: v.width, height: v.height }; }
  get mobile() { return VIEWPORTS[this.viewport].mobile; }

  private async newContext() {
    await this.context?.close();
    const v = VIEWPORTS[this.viewport];
    this.context = await this.browser.newContext({
      viewport: { width: v.width, height: v.height },
      deviceScaleFactor: 1,
      isMobile: v.mobile,
      hasTouch: v.mobile,
      locale: "zh-CN",
      timezoneId: "Asia/Shanghai",
      reducedMotion: "reduce",
      userAgent: v.mobile
        ? "Mozilla/5.0 (Linux; Android 14; ArenaPhone) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Mobile Safari/537.36 AnnoluxArena/1"
        : "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36 AnnoluxArena/1",
    });
    await this.context.addInitScript(INIT_SCRIPT);
    // agent 只能访问本站，其它地址一律拦掉
    const origin = new URL(this.site).origin;
    await this.context.route("**/*", (route) => (isSameOrigin(route.request().url(), origin) ? route.continue() : route.abort()));
    this.page = await this.context.newPage();
    this.cdp = await this.context.newCDPSession(this.page);
    this.navPending = 0;
    this.page.on("request", (r) => { if (r.isNavigationRequest() && r.frame() === this.page.mainFrame()) this.navPending++; });
    this.page.on("response", (r) => { if (r.request().isNavigationRequest() && r.frame() === this.page.mainFrame()) this.lastStatus = r.status(); });
    this.page.on("load", () => { this.navPending = 0; });
  }

  // 每步动作后最多等页面加载这么久。慢加载开关打开时只等 1.2 秒：agent 可能看到骨架屏，要自己用 wait
  private settleCap = 10_000;
  som = false;
  somEls: SomElement[] = [];

  async reset(task: string, seed: number, opts: { realism?: string[] | string; som?: boolean } = {}): Promise<Observation & { instruction: string; viewport: { width: number; height: number } }> {
    this.som = !!opts.som;
    const r = await simCall(this.sim, "/reset", { task, seed, realism: opts.realism ?? [] }, this.controlToken);
    this.graded = false;
    this.instruction = r.instruction;
    this.settleCap = (r.realism ?? []).includes("slow") ? 1200 : 10_000;
    await this.newContext();
    await this.navigate("/");
    return { instruction: this.instruction, ...(await this.observe()), viewport: this.size };
  }

  // 只给 oracle 和启动用：直接打开站内地址（agent 的动作里没有地址栏）
  async navigate(path: string) {
    const resp = await this.page.goto(this.site + path, { waitUntil: "load" });
    this.lastStatus = resp?.status() ?? 0;
    this.navPending = 0;
  }

  // 观察：普通模式只有截图；SoM 模式先画编号框、截图、再擦掉，并返回编号列表
  async observe(): Promise<Observation> {
    if (!this.som) return { screenshot: await this.screenshot() };
    this.somEls = (await this.page.evaluate(SOM_MARK).catch(() => [])) as SomElement[];
    const screenshot = await this.screenshot();
    await this.page.evaluate(() => document.getElementById("__som")?.remove()).catch(() => {});
    return { screenshot, elements: this.somEls };
  }

  async screenshot(): Promise<string> {
    const buf = await this.page.screenshot({ type: "png", caret: "hide", animations: "disabled" });
    return buf.toString("base64");
  }

  private async settle() {
    await sleep(40);
    const deadline = Date.now() + this.settleCap;
    while (this.navPending > 0 && Date.now() < deadline) {
      await this.page.waitForEvent("load", { timeout: Math.max(1, deadline - Date.now()) }).catch(() => {});
    }
    if (this.settleCap >= 10_000) await this.page.waitForLoadState("load").catch(() => {});
    // 页面内的异步请求（加载更多、搜索联想）：等组件库的计数器归零
    while (Date.now() < deadline && (await this.page.evaluate(() => (window as any).__uiBusy > 0).catch(() => false))) await sleep(25);
  }
  // 页面是否已经完整加载（慢加载时骨架屏还在就算没好）
  async loaded(): Promise<boolean> {
    return this.page.evaluate(() => document.readyState === "complete" && !document.getElementById("__sk")?.checkVisibility?.()).catch(() => false);
  }

  private xy(a: CuAction, key: "coordinate" | "start_coordinate" = "coordinate"): XY {
    const c = a[key];
    if (!Array.isArray(c) || c.length !== 2 || !c.every((n) => Number.isFinite(n))) throw new Error(t("{0} 需要 {1}: [x, y]", a.action, key));
    const { width, height } = this.size;
    const [x, y] = c;
    if (x < 0 || y < 0 || x >= width || y >= height) throw new Error(t("坐标 [{0}, {1}] 超出屏幕 {2}×{3}", x, y, width, height));
    return [x, y];
  }

  async step(a: CuAction): Promise<BrowserStep> {
    if (this.graded) {
      return { ...(await this.observe()), done: true, error: "本回合已判分并锁定，请先调用 /reset", url: this.url() };
    }
    const p = this.page;
    try {
      switch (a.action) {
        case "answer":
          return { ...(await this.observe()), done: true, answer: a.text ?? "", url: this.url() };
        case "click_element": {
          if (!this.som) throw new Error(t("click_element 只在元素编号模式（som）下可用"));
          const el = this.somEls.find((e) => e.id === a.element);
          if (!el) throw new Error(t("没有编号为 {0} 的元素（以最近一张截图上的编号为准）", a.element));
          const [x, y] = [Math.round(el.box[0] + el.box[2] / 2), Math.round(el.box[1] + el.box[3] / 2)];
          if (this.mobile) await p.touchscreen.tap(x, y); else await p.mouse.click(x, y);
          break;
        }
        case "screenshot":
          break;
        case "left_click": case "double_click": case "triple_click": case "right_click": {
          const [x, y] = this.xy(a);
          const clickCount = a.action === "double_click" ? 2 : a.action === "triple_click" ? 3 : 1;
          await p.mouse.click(x, y, { button: a.action === "right_click" ? "right" : "left", clickCount });
          break;
        }
        case "mouse_move": { const [x, y] = this.xy(a); await p.mouse.move(x, y); break; }
        case "type":
          if (typeof a.text !== "string") throw new Error(t("type 需要 text"));
          await p.keyboard.type(a.text);
          break;
        case "key": {
          if (!a.text) throw new Error(t("key 需要 text"));
          for (const combo of a.text.trim().split(/\s+/)) await p.keyboard.press(mapKey(combo));
          break;
        }
        case "scroll": {
          const [x, y] = a.coordinate ? this.xy(a) : [this.size.width / 2, this.size.height / 2];
          const n = Math.max(1, Math.min(20, Math.round(a.scroll_amount ?? 3))) * SCROLL_STEP;
          const d = a.scroll_direction ?? "down";
          await this.wheel(x, y, d === "left" ? -n : d === "right" ? n : 0, d === "up" ? -n : d === "down" ? n : 0);
          break;
        }
        case "wait":
          await sleep(Math.max(0, Math.min(5, a.duration ?? 1)) * 1000);
          break;
        case "tap": {
          const [x, y] = this.xy(a);
          if (this.mobile) await p.touchscreen.tap(x, y);
          else await p.mouse.click(x, y);
          break;
        }
        case "long_press": {
          const [x, y] = this.xy(a);
          if (!this.mobile) throw new Error(t("long_press 只在手机视口可用"));
          await this.cdp!.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
          await sleep(Math.max(0.5, Math.min(3, a.duration ?? 0.8)) * 1000);
          await this.cdp!.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
          break;
        }
        case "swipe": {
          const [x1, y1] = this.xy(a, "start_coordinate");
          const [x2, y2] = this.xy(a);
          if (!this.mobile) throw new Error(t("swipe 只在手机视口可用，桌面请用 scroll"));
          // 手指划过的距离 = 页面滚动的距离（无惯性）。无头浏览器里合成触摸滚动不稳定，
          // 所以在起点所在的元素上按同样的位移滚动，结果确定、可复现。
          await this.wheel(x1, y1, x1 - x2, y1 - y2);
          break;
        }
        case "back":
          await p.goBack({ waitUntil: "load" }).catch(() => {});
          break;
        default:
          throw new Error(t("未知动作 {0}", a.action));
      }
      await this.settle();
      return { ...(await this.observe()), done: false, url: this.url() };
    } catch (e: any) {
      await this.settle().catch(() => {});
      return { ...(await this.observe()), done: false, error: String(e?.message ?? e).split("\n")[0], url: this.url() };
    }
  }

  private async wheel(x: number, y: number, dx: number, dy: number) {
    await this.cdp!.send("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX: dx, deltaY: dy, pointerType: "mouse" });
    // 等滚动真正落地（滚动位置连续两次不变）
    let last = "";
    for (let i = 0; i < 20; i++) {
      await sleep(25);
      const pos = await this.page.evaluate(() => `${window.scrollX},${window.scrollY}`).catch(() => "");
      if (pos === last) break;
      last = pos;
    }
  }

  url(): string {
    try { const u = new URL(this.page.url()); return u.pathname + u.search; } catch { return ""; }
  }

  async grade(answer?: string) {
    if (this.graded) throw new Error("本回合已判分并锁定，请先调用 /reset");
    this.graded = true;
    return simCall(this.sim, "/grade", { answer }, this.controlToken);
  }

  async close() {
    await this.context?.close().catch(() => {});
    await this.browser.close().catch(() => {});
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
