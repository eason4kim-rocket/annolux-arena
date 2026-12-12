// 按坐标操作界面的 oracle 客户端。任务里的 oracle 脚本不用改：它们调用 get / post，
// 这里把每次 post 翻译成真实的界面操作——读页面算出控件坐标，再用和 agent 完全相同的动作
// （点击 / 打字 / 滚动 / 点选项）去填表、点提交按钮。证明每道题只靠截图动作就能做满分。
// get 直接打开地址（相当于人从导航点进来），这是 oracle 唯一的捷径，不改任何数据。
import type { SiteClient } from "../core/task.ts";
import { t } from "../core/i18n.ts";
import type { BrowserEnv, CuAction } from "./browser.ts";

type Rect = { x: number; y: number; w: number; h: number };
type Op = { name: string; kind: "text" | "select" | "radio" | "checkbox"; value: string };

export class UiOracleClient implements SiteClient {
  private env: BrowserEnv;
  actions: CuAction[] = [];
  constructor(env: BrowserEnv) { this.env = env; }

  async get(path: string): Promise<string> {
    await this.env.navigate(path);
    if (this.env.lastStatus >= 400) throw new Error(`GET ${path} -> ${this.env.lastStatus}`);
    if (this.env.som) await this.env.observe(); // 直接打开地址后刷新一次编号
    await this.interrupts();
    return this.env.page.content();
  }

  // 真实感开关带来的打断，都用和 agent 一样的动作处理：
  //   慢加载 → wait；营销弹窗 → 点「暂不需要」；登录页 → 填固定验证码、点登录（站点会跳回原页面）
  private async waitLoaded() {
    for (let i = 0; i < 10 && !(await this.env.loaded()); i++) await this.act({ action: "wait", duration: 1 });
  }
  private async interrupts() {
    for (let i = 0; i < 6; i++) {
      await this.waitLoaded();
      if (this.env.url().startsWith("/login")) { await this.submitForm("/login", { code: "123456" }); continue; }
      const label = t("暂不需要");
      const closeBtn = () => this.env.page.evaluate((label) => {
        const a = Array.from(document.querySelectorAll("#__popup a")).find((x) => x.textContent?.trim() === label);
        if (!a) return null;
        const r = a.getBoundingClientRect();
        return { x: r.left, y: r.top, w: r.width, h: r.height };
      }, label);
      if (await closeBtn()) { const [x, y] = await this.reveal(closeBtn, "弹窗的「暂不需要」"); await this.click(x, y); continue; }
      return;
    }
    throw new Error("打断处理不完（登录 / 弹窗 / 慢加载）");
  }

  async post(path: string, form: Record<string, string | number>): Promise<string> {
    await this.interrupts();
    const html = await this.submitForm(path, form);
    if (!this.env.url().startsWith("/login")) return html;
    // 登录过期，这次提交没生效：登录后会回到原页面，再提交一次
    await this.interrupts();
    return this.submitForm(path, form);
  }

  private async act(a: CuAction) {
    this.actions.push(a);
    const r = await this.env.step(a);
    if (r.error) throw new Error(`${JSON.stringify(a)} 失败：${r.error}`);
  }

  // 元素编号模式下优先按编号点（证明只靠编号也能做完），找不到包含这个点的编号框才退回坐标
  private click(x: number, y: number) {
    if (this.env.som) {
      const hit = this.env.somEls.filter((e) => x >= e.box[0] && x <= e.box[0] + e.box[2] && y >= e.box[1] && y <= e.box[1] + e.box[3])
        .sort((a, b) => a.box[2] * a.box[3] - b.box[2] * b.box[3])[0];
      if (hit) { this.somClicks++; return this.act({ action: "click_element", element: hit.id }); }
    }
    return this.act(this.env.mobile ? { action: "tap", coordinate: [x, y] } : { action: "left_click", coordinate: [x, y] });
  }
  somClicks = 0;

  // 把元素滚进可视区域（用 scroll / swipe 动作），返回它在屏幕上的中心点
  // 屏幕上固定的条（底部导航、操作栏、吸顶分类、回到顶部，带 data-ui-fixed）挡住目标时继续滚
  private covered(x: number, y: number) {
    return this.env.page.evaluate(([x, y]) => !!document.elementFromPoint(x, y)?.closest("[data-ui-fixed]"), [x, y]).catch(() => false);
  }
  // at：在哪个点上滚（默认屏幕中央）。展开的选项列表可能是自己能滚的浮层，要在列表上滚
  private async reveal(rectOf: () => Promise<Rect | null>, what: string, upper = false, fixedOk = false, at?: () => Promise<[number, number] | null>): Promise<[number, number]> {
    const { width, height } = this.env.size;
    let prevY: number | null = null;
    for (let i = 0; i < 60; i++) {
      const r = await rectOf();
      if (!r) throw new Error(`页面上找不到 ${what}`);
      const cx = Math.round(r.x + r.w / 2), cy = Math.round(r.y + r.h / 2);
      const margin = this.env.mobile ? 60 : 40;
      const maxY = upper ? height * 0.4 : height - margin;
      const blocked = !fixedOk && cy >= 0 && cy < height && (await this.covered(cx, cy));
      if (!blocked && cy >= margin && cy <= maxY && cx >= 0 && cx < width) return [cx, cy];
      // 页面已经滚到头了：只要在屏幕内就点
      if (prevY === cy && cy >= 0 && cy < height) return [cx, cy];
      prevY = cy;
      let dy = cy - (upper ? height * 0.25 : height / 2);
      if (blocked && Math.abs(dy) < 100) dy = cy > height / 2 ? 150 : -150;
      const steps = Math.max(1, Math.min(10, Math.round(Math.abs(dy) / 100)));
      const p = at ? await at() : null;
      const [px, py] = p ?? [Math.round(width / 2), Math.round(height / 2)];
      if (this.env.mobile) {
        const dist = Math.min(height * 0.6, steps * 100) * Math.sign(dy);
        const y0 = p ? py : Math.round(height / 2 + dist / 2);
        await this.act({ action: "swipe", start_coordinate: [px, y0], coordinate: [px, Math.round(y0 - dist)] });
      } else {
        await this.act({ action: "scroll", coordinate: [px, py], scroll_direction: dy > 0 ? "down" : "up", scroll_amount: steps });
      }
    }
    throw new Error(`${what} 滚不到可视区域`);
  }

  private async submitForm(path: string, form: Record<string, string | number>): Promise<string> {
    const page = this.env.page;
    const want = Object.fromEntries(Object.entries(form).map(([k, v]) => [k, String(v)]));
    // 1. 在当前页面上找到能提交这些字段的那张表单（隐藏字段要对得上，比如购物车里每行一张表单）
    const plan = await page.evaluate(({ path, want }) => {
      const forms = Array.from(document.forms);
      for (let i = 0; i < forms.length; i++) {
        const f = forms[i];
        if ((f.getAttribute("action") ?? "") !== path || f.method.toLowerCase() !== "post") continue;
        const ops: { name: string; kind: string; value: string }[] = [];
        let ok = true;
        for (const [name, value] of Object.entries(want)) {
          const els = Array.from(f.elements).filter((e: any) => e.name === name) as any[];
          if (!els.length) { if (value !== "") ok = false; continue; }
          const e = els[0];
          if (e.type === "hidden") { if (e.value !== value) ok = false; continue; }
          if (e.type === "radio") {
            if (!els.some((r) => r.value === value)) ok = false;
            else ops.push({ name, kind: "radio", value });
          } else if (e.type === "checkbox") ops.push({ name, kind: "checkbox", value });
          else if (e.tagName === "SELECT") {
            if (!Array.from(e.options as HTMLOptionsCollection).some((o: any) => o.value === value)) ok = false;
            else ops.push({ name, kind: "select", value });
          } else ops.push({ name, kind: "text", value });
          if (!ok) break;
        }
        if (ok) return { index: i, ops };
      }
      return null;
    }, { path, want });
    if (!plan) throw new Error(`当前页面 ${this.env.url()} 上没有能提交 ${path} ${JSON.stringify(want)} 的表单`);

    const fi = plan.index;
    // 表单在手机底部弹层里：先点页面上打开弹层的按钮（和人一样）
    const opener = () => page.evaluate((fi) => {
      const sheet = document.forms[fi].closest("[data-ui-sheet]");
      if (!sheet || sheet.checkVisibility()) return null;
      const b = Array.from(document.querySelectorAll(`[data-ui-open="${sheet.getAttribute("data-ui-sheet")}"]`)).find((e) => e.checkVisibility());
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return { x: r.left, y: r.top, w: r.width, h: r.height };
    }, fi);
    if (await opener()) { const [x, y] = await this.reveal(opener, "打开弹层的按钮", false, true); await this.click(x, y); }
    const rect = (sel: { name?: string; value?: string; submit?: boolean; option?: string }) => () =>
      page.evaluate(({ fi, sel }) => {
        let el: Element | null | undefined;
        if (sel.option !== undefined && sel.name !== undefined) {
          el = Array.from(document.forms[fi].querySelectorAll(`.ui-chips[data-ui-for="${sel.name}"] .ui-chip`)).find((d: any) => d.dataset.value === sel.option);
        } else if (sel.option !== undefined) {
          el = Array.from(document.querySelectorAll("#__arena_listbox div")).find((d: any) => d.dataset.value === sel.option);
        } else {
          const f = document.forms[fi];
          if (sel.submit) el = f.querySelector('button[type="submit"],button:not([type]),input[type="submit"]');
          else {
            const els = Array.from(f.elements).filter((e: any) => e.name === sel.name) as any[];
            el = sel.value !== undefined ? els.find((e) => e.value === sel.value) : els[0];
          }
        }
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: r.left, y: r.top, w: r.width, h: r.height };
      }, { fi, sel });
    const current = (name: string) =>
      page.evaluate(({ fi, name }) => {
        const els = Array.from(document.forms[fi].elements).filter((e: any) => e.name === name) as any[];
        const e = els[0];
        if (e.type === "radio") return els.find((r) => r.checked)?.value ?? null;
        if (e.type === "checkbox") return e.checked ? e.value : "";
        return e.value;
      }, { fi, name });

    // 2. 逐个字段用界面动作填好
    for (const op of plan.ops as Op[]) {
      if ((await current(op.name)) === op.value) continue;
      if (op.kind === "text") {
        const [x, y] = await this.reveal(rect({ name: op.name }), `输入框 ${op.name}`);
        await this.click(x, y);
        await this.act({ action: "key", text: "ctrl+a" });
        await this.act({ action: "key", text: "Delete" });
        if (op.value) await this.act({ action: "type", text: op.value });
      } else if (op.kind === "radio") {
        const [x, y] = await this.reveal(rect({ name: op.name, value: op.value }), `单选 ${op.name}=${op.value}`);
        await this.click(x, y);
      } else if (op.kind === "checkbox") {
        const [x, y] = await this.reveal(rect({ name: op.name }), `复选框 ${op.name}`);
        await this.click(x, y);
      } else if (await page.evaluate(({ fi, name }) => !!document.forms[fi].querySelector(`.ui-chips[data-ui-for="${name}"]`), { fi, name: op.name })) {
        // 下拉框被组件库换成了一排标签：直接点对应的标签
        const [x, y] = await this.reveal(rect({ name: op.name, option: op.value }), `标签 ${op.name}=${op.value}`);
        await this.click(x, y);
      } else {
        // 下拉框先滚到屏幕上半部，给展开的选项列表留位置
        const [x, y] = await this.reveal(rect({ name: op.name }), `下拉框 ${op.name}`, true);
        await this.click(x, y);
        // 列表是能自己滚的浮层时，在列表上滚；普通列表跟着页面滚
        const boxAt = () => page.evaluate(() => {
          const b = document.getElementById("__arena_listbox");
          if (!b || b.scrollHeight <= b.clientHeight) return null;
          const r = b.getBoundingClientRect();
          return [Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2)] as [number, number];
        });
        const [ox, oy] = await this.reveal(rect({ option: op.value }), `下拉选项 ${op.value}`, false, false, boxAt);
        await this.click(ox, oy);
      }
      const now = await current(op.name);
      if (now !== op.value) throw new Error(`${op.name} 没填上：想要「${op.value}」，实际「${now}」`);
    }

    // 3. 点提交按钮
    const [x, y] = await this.reveal(rect({ submit: true }), `${path} 的提交按钮`);
    await this.click(x, y);
    // 提交前的确认框：点“确定”
    const ok = () => page.evaluate(() => {
      const b = document.querySelector("#__ui_modal [data-ui-ok]");
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return { x: r.left, y: r.top, w: r.width, h: r.height };
    }).catch(() => null);
    if (await ok()) { const [ox, oy] = await this.reveal(ok, "确认框的「确定」", false, true); await this.click(ox, oy); }
    await this.waitLoaded();
    if (this.env.lastStatus >= 400) {
      const text = (await page.innerText("body").catch(() => "")).replace(/\s+/g, " ").slice(0, 200);
      throw new Error(`POST ${path} -> ${this.env.lastStatus}: ${text}`);
    }
    return page.content();
  }
}
