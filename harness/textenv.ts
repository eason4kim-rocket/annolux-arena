// 文本浏览器环境：把页面 HTML 变成带编号的纯文本观察，agent 用 JSON 动作操作（点击、输入、选择、跳转、回答）。
// 零依赖，给 7B 文本模型做基线和 RL 用；以后加 Playwright 截图模式时保持同样的动作接口。
//
// 动作格式（一次一个 JSON）：
//   {"action":"click","id":3}                 点链接 / 按钮 / 单选框 / 复选框（再点一次取消勾选）
//   {"action":"type","id":5,"text":"牛奶"}    往输入框或文本框里填字
//   {"action":"select","id":7,"option":"个人"} 下拉框选一项（按选项文字或值匹配）
//   {"action":"goto","url":"/search?q=牛奶"}  直接打开站内地址
//   {"action":"answer","text":"..."}          结束回合并给出最终回答（操作类任务可写“已完成”）

import { t } from "../core/i18n.ts";

// 观察里元素类型的名字（〈链接 …〉〈按钮 …〉），按站点语言
const R = { link: t("链接"), input: t("输入框"), textarea: t("文本框"), select: t("下拉框"), button: t("按钮"), radio: t("单选"), check: t("复选") };
const reEsc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

type El =
  | { kind: "link"; href: string; text: string }
  | { kind: "input"; form: number; name: string; type: string; value: string; label: string }
  | { kind: "radio"; form: number; name: string; value: string; checked: boolean; label: string }
  | { kind: "checkbox"; form: number; name: string; value: string; checked: boolean; label: string }
  | { kind: "select"; form: number; name: string; options: { value: string; text: string; disabled: boolean }[]; value: string; label: string }
  | { kind: "button"; form: number; text: string; formaction?: string; formmethod?: string };
type Form = { action: string; method: string; hidden: Record<string, string> };

const decode = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
const attr = (tag: string, name: string) => { const m = tag.match(new RegExp(`\\s${name}="([^"]*)"`)); return m ? decode(m[1]) : null; };

export type Action = { action: string; id?: number; text?: string; option?: string; url?: string };
export type StepResult = { observation: string; done: boolean; answer?: string; error?: string };

export class TextBrowser {
  private base: string;
  private origin: string;
  url = "/";
  private els: El[] = [];
  private forms: Form[] = [];
  private text = "";
  private notice = "";
  constructor(base: string) {
    this.base = base.replace(/\/$/, "");
    this.origin = new URL(this.base).origin;
  }

  private resolve(path: string, base: string | URL = this.base): URL {
    let u: URL;
    try {
      u = new URL(path, base);
    } catch {
      throw new Error(t("只能访问本站地址"));
    }
    if ((u.protocol !== "http:" && u.protocol !== "https:") || u.origin !== this.origin || u.username || u.password) {
      throw new Error(t("只能访问本站地址"));
    }
    return u;
  }

  async open(path: string): Promise<string> { await this.load(path, { method: "GET" }); return this.render(); }

  // 元素的可读名字（给动作历史用）：编号后面紧跟的那段文字，比如「加入购物车」「准时宝 ¥2.00…」
  describe(id: number | undefined): string {
    const el = id === undefined ? undefined : this.els[id];
    if (!el) return "";
    if (el.kind === "link" || el.kind === "button") return el.text.slice(0, 30);
    const i = this.text.indexOf(`[${id}]`);
    const after = i < 0 ? "" : this.text.slice(i + String(id).length + 2).replace(/^〈[^〉]*〉/, "");
    const label = "label" in el && el.label ? el.label : after.split(/\[\d+\]|\n/)[0];
    return label.replace(/\s+/g, " ").trim().slice(0, 30);
  }

  async step(a: Action): Promise<StepResult> {
    this.notice = "";
    try {
      if (a.action === "answer") return { observation: this.render(), done: true, answer: a.text ?? "" };
      if (a.action === "goto") {
        const u = this.resolve(a.url ?? "/");
        await this.load(u.pathname + u.search, { method: "GET" });
        return { observation: this.render(), done: false };
      }
      const el = this.els[a.id ?? -1];
      if (!el) throw new Error(t("没有编号 {0} 的元素", a.id));
      if (a.action === "type") {
        if (el.kind !== "input") throw new Error(t("[{0}] 不是输入框", a.id));
        el.value = a.text ?? "";
      } else if (a.action === "select") {
        if (el.kind !== "select") throw new Error(t("[{0}] 不是下拉框", a.id));
        const want = (a.option ?? "").trim();
        const exact = el.options.find((o) => o.value === want) ?? el.options.find((o) => o.text === want);
        const partial = want ? el.options.filter((o) => o.text.includes(want)) : [];
        // 只写了部分文字、又能对上好几个选项时报错，不再默默选第一个
        if (!exact && partial.length > 1) throw new Error(t("下拉框 [{0}] 有 {1} 个选项包含「{2}」，请写完整的选项文字", a.id, partial.length, want));
        const opt = exact ?? partial[0];
        if (!opt) throw new Error(t("下拉框 [{0}] 没有选项「{1}」", a.id, want));
        if (opt.disabled) throw new Error(t("选项「{0}」不可选", opt.text));
        el.value = opt.value;
      } else if (a.action === "click") {
        if (el.kind === "link") await this.load(el.href, { method: "GET", headers: { referer: new URL(this.url, this.base).href } });
        else if (el.kind === "checkbox") el.checked = !el.checked;
        else if (el.kind === "radio") for (const e of this.els) { if (e.kind === "radio" && e.form === el.form && e.name === el.name) e.checked = e === el; }
        else if (el.kind === "button") await this.submit(el.form, el.formaction, el.formmethod);
        else throw new Error(t("[{0}] 不能点击，请用 type 或 select", a.id));
      } else throw new Error(t("未知动作 {0}", a.action));
      if (this.notice) return { observation: this.render(), done: false, error: this.notice };
      return { observation: this.render(), done: false };
    } catch (e) {
      return { observation: this.render(), done: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  // 按钮上的 formaction / formmethod 覆盖表单自己的（比如结算页的“更新价格”是 GET 回结算页，不是下单）
  private async submit(fi: number, formaction?: string, formmethod?: string) {
    const f = { ...this.forms[fi], ...(formaction ? { action: formaction } : {}), ...(formmethod ? { method: formmethod.toLowerCase() } : {}) };
    const data: Record<string, string> = { ...f.hidden };
    for (const e of this.els) {
      if (!("form" in e) || e.form !== fi) continue;
      if (e.kind === "input" || e.kind === "select") data[e.name] = e.value;
      if ((e.kind === "radio" || e.kind === "checkbox") && e.checked) data[e.name] = e.value;
    }
    const referer = new URL(this.url, this.base).href;
    if (f.method === "get") {
      const u = this.resolve(f.action, referer);
      u.search = new URLSearchParams(data).toString();
      await this.load(u.href, { method: "GET", headers: { referer } });
    } else {
      await this.load(f.action, { method: "POST", body: new URLSearchParams(data), headers: { "content-type": "application/x-www-form-urlencoded", referer } });
    }
  }

  private async load(path: string, init: RequestInit) {
    let target = this.resolve(path, new URL(this.url, this.base));
    let method = (init.method ?? "GET").toUpperCase();
    let body = init.body;
    const headers = new Headers(init.headers);
    let r: Response | undefined;
    for (let hops = 0; hops <= 10; hops++) {
      const reqInit: RequestInit = { ...init, method, headers, redirect: "manual" };
      if (body !== undefined) reqInit.body = body; else delete reqInit.body;
      r = await fetch(target.href, reqInit);
      if (![301, 302, 303, 307, 308].includes(r.status)) break;
      const loc = r.headers.get("location");
      if (!loc) break;
      await r.body?.cancel().catch(() => {});
      if (hops === 10) throw new Error(t("请求失败 {0}", r.status));
      target = this.resolve(loc, target);
      if ((r.status === 303 && method !== "HEAD") || ((r.status === 301 || r.status === 302) && method === "POST")) {
        method = "GET";
        body = undefined;
        headers.delete("content-type");
        headers.delete("content-length");
      }
    }
    this.url = target.pathname + target.search;
    const html = await r!.text();
    // 站点拒绝了这次操作（4xx）：把页面上的错误提示带回去，让动作历史里也能看到
    if (r!.status >= 400) this.notice = (html.match(/<div class="err">([\s\S]*?)<\/div>/)?.[1] ?? t("请求失败 {0}", r!.status)).replace(/<[^>]+>/g, "").trim().slice(0, 80);
    this.parse(html);
  }

  // 解析自家站点的 HTML（结构可控，不需要完整的 HTML 解析器）
  private parse(html: string) {
    html = html.replace(/<style[\s\S]*?<\/style>/g, "").replace(/<head>[\s\S]*?<\/head>/, "");
    this.els = [];
    this.forms = [];
    const out: string[] = [];
    let curForm = -1;
    let pendingLabel = "";
    const re = /<[^>]+>|[^<]+/g;
    let m: RegExpExecArray | null;
    let link: { href: string; text: string } | null = null;
    let select: Extract<El, { kind: "select" }> | null = null;
    let option: { value: string; text: string; disabled: boolean; selected: boolean } | null = null;
    let button: string | null = null;
    let textarea: Extract<El, { kind: "input" }> | null = null;
    let btnAttrs: { formaction?: string; formmethod?: string } = {};
    const push = (s: string) => out.push(s);
    while ((m = re.exec(html))) {
      const tok = m[0];
      if (!tok.startsWith("<")) {
        const t = decode(tok).replace(/\s+/g, " ");
        if (!t.trim()) { push(t ? " " : ""); continue; }
        if (link) link.text += t;
        else if (option) option.text += t;
        else if (button !== null) button += t;
        else if (textarea) textarea.value += t;
        else { push(t); pendingLabel = t.trim(); }
        continue;
      }
      const name = (tok.match(/^<\/?([a-zA-Z0-9]+)/) ?? [])[1]?.toLowerCase() ?? "";
      const closing = tok.startsWith("</");
      if (["p", "div", "tr", "h1", "h2", "li", "br", "table", "form", "header", "nav"].includes(name)) push("\n");
      if (name === "td" || name === "th") push(" | ");
      if (name === "form" && !closing) {
        this.forms.push({ action: attr(tok, "action") ?? this.url, method: (attr(tok, "method") ?? "get").toLowerCase(), hidden: {} });
        curForm = this.forms.length - 1;
      } else if (name === "form" && closing) curForm = -1;
      else if (name === "a" && !closing) link = { href: attr(tok, "href") ?? "/", text: "" };
      else if (name === "a" && closing && link) { this.els.push({ kind: "link", ...link, text: link.text.trim() }); push(`[${this.els.length - 1}]〈${R.link} ${link.text.trim()}〉`); link = null; }
      else if (name === "input" && !closing) {
        const type = attr(tok, "type") ?? "text";
        const nm = attr(tok, "name") ?? "";
        if (type === "hidden") { if (curForm >= 0) this.forms[curForm].hidden[nm] = attr(tok, "value") ?? ""; }
        else if (type === "radio") {
          this.els.push({ kind: "radio", form: curForm, name: nm, value: attr(tok, "value") ?? "", checked: / checked/.test(tok), label: "" });
          push(`[${this.els.length - 1}]〈${R.radio}〉`);
        } else if (type === "checkbox") {
          this.els.push({ kind: "checkbox", form: curForm, name: nm, value: attr(tok, "value") ?? "on", checked: / checked/.test(tok), label: "" });
          push(`[${this.els.length - 1}]〈${R.check}〉`);
        } else {
          this.els.push({ kind: "input", form: curForm, name: nm, type, value: attr(tok, "value") ?? "", label: pendingLabel });
          push(`[${this.els.length - 1}]〈${R.input} ${nm}〉`);
        }
      } else if (name === "textarea" && !closing) {
        textarea = { kind: "input", form: curForm, name: attr(tok, "name") ?? "", type: "textarea", value: "", label: pendingLabel };
      } else if (name === "textarea" && closing && textarea) { this.els.push(textarea); push(`[${this.els.length - 1}]〈${R.textarea} ${textarea.name}〉`); textarea = null; }
      else if (name === "select" && !closing) select = { kind: "select", form: curForm, name: attr(tok, "name") ?? "", options: [], value: "", label: pendingLabel };
      else if (name === "option" && !closing) option = { value: attr(tok, "value") ?? "", text: "", disabled: / disabled/.test(tok), selected: / selected/.test(tok) };
      else if (name === "option" && closing && option && select) { select.options.push({ value: option.value, text: option.text.trim(), disabled: option.disabled }); if (option.selected) select.value = option.value; option = null; }
      else if (name === "select" && closing && select) {
        if (!select.options.some((o) => o.value === select!.value)) select.value = select.options.find((o) => !o.disabled)?.value ?? "";
        this.els.push(select);
        push(`[${this.els.length - 1}]〈${R.select} ${select.name}〉`);
        select = null;
      } else if (name === "button" && !closing) { button = ""; btnAttrs = { formaction: attr(tok, "formaction") ?? undefined, formmethod: attr(tok, "formmethod") ?? undefined }; }
      else if (name === "button" && closing && button !== null) { this.els.push({ kind: "button", form: curForm, text: button.trim(), ...btnAttrs }); push(`[${this.els.length - 1}]〈${R.button} ${button.trim()}〉`); button = null; }
    }
    this.text = out.join("");
  }

  // 观察：页面文字 + 元素当前状态（输入框的值、单选是否选中、下拉框当前项和全部选项）
  render(): string {
    let s = this.text.replace(new RegExp(`〈${reEsc(R.radio)}〉|〈${reEsc(R.check)}〉`, "g"), "");
    s = s.replace(new RegExp(`\\[(\\d+)\\]〈(${[R.input, R.textarea, R.select].map(reEsc).join("|")}) [^〉]*〉`, "g"), (_, i) => {
      const e = this.els[Number(i)];
      if (e.kind === "input") return `[${i}]〈${e.type === "textarea" ? R.textarea : R.input} ${t("当前值「{0}」", e.value)}〉`;
      if (e.kind === "select") return `[${i}]〈${R.select} ${t("当前「{0}」 选项：{1}", e.options.find((o) => o.value === e.value)?.text ?? "", e.options.map((o) => o.text + (o.disabled ? t("(不可选)") : "")).join(" / "))}〉`;
      return "";
    });
    s = s.replace(/\[(\d+)\]/g, (s, i) => { const e = this.els[Number(i)]; return e?.kind === "radio" ? `[${i}]${e.checked ? "◉" : "○"}` : e?.kind === "checkbox" ? `[${i}]${e.checked ? "☑" : "☐"}` : s; });
    s = s.split("\n").map((l) => l.replace(/\s*\|\s*(\|\s*)*/g, " | ").replace(/^\s*\|\s*/, "").replace(/\s+/g, " ").trim()).filter(Boolean).join("\n");
    return `${t("当前页面：")}${this.url}\n${s}`;
  }
}
