import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

// 站内跳转安全校验：仅允许同源相对路径，拒绝反斜杠、控制字符、协议相对地址及归一化后逃逸的路径。
export function safeRedirect(v: string | null | undefined, fallback = "/"): string {
  if (!v || !v.startsWith("/") || v.startsWith("//") || v.includes("\\") || /[\u0000-\u001f\u007f]/.test(v)) return fallback;
  try {
    const u = new URL(v, "http://site");
    if (u.origin !== "http://site" || u.username || u.password) return fallback;
    const out = u.pathname + u.search + u.hash;
    if (!out.startsWith("/") || out.startsWith("//") || out.includes("\\")) return fallback;
    return out;
  } catch {
    return fallback;
  }
}

const HTML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  sol: "/",
  bsol: "\\",
  colon: ":",
  quest: "?",
  num: "#",
  percnt: "%",
  equals: "=",
  semi: ";",
  comma: ",",
  period: ".",
  lowbar: "_",
  nbsp: "\u00a0",
  tab: "\t",
  newline: "\n",
  plus: "+",
  ast: "*",
  tilde: "~",
  commat: "@",
  dollar: "$",
  excl: "!",
  lpar: "(",
  rpar: ")",
  lsqb: "[",
  rsqb: "]",
  lbrace: "{",
  rbrace: "}",
  AMP: "&",
  LT: "<",
  GT: ">",
  QUOT: '"',
};

// 单遍解码 HTML 字符实体（数字十进制/十六进制与常见命名实体），避免二次解码。
export function decodeHtmlEntities(s: string): string {
  if (!s.includes("&")) return s;
  return s.replace(/&(?:#x([0-9a-f]+)|#([0-9]+)|([a-zA-Z][a-zA-Z0-9]*));/gi, (m, hex, dec, named) => {
    if (hex || dec) {
      const cp = parseInt(hex ?? dec, hex ? 16 : 10);
      if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return "\ufffd";
      return String.fromCodePoint(cp);
    }
    return Object.prototype.hasOwnProperty.call(HTML_ENTITIES, named) ? HTML_ENTITIES[named] : m;
  });
}

const BASE_ORIGIN = "http://rendered-form.invalid";
const ASCII_WS = new Set([" ", "\t", "\n", "\r", "\f"]);
const RAW_TEXT_TAGS = new Set(["script", "style", "textarea", "title", "xmp", "iframe"]);

function isAsciiLetter(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

function isTagNameChar(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || ch === "-" || ch === ":" || ch === "_";
}

function skipRawText(html: string, from: number, tag: string): number {
  const re = new RegExp(`</${tag}(?=[\\s/>])[^>]*>`, "gi");
  re.lastIndex = from;
  const m = re.exec(html);
  return m ? m.index + m[0].length : html.length;
}

function resolveSameOriginPathname(rawAction: string, pagePath: string): string | null {
  const trimmed = rawAction.replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, "");
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  const base = new URL(BASE_ORIGIN + "/");
  base.pathname = pagePath.startsWith("/") ? pagePath : "/" + pagePath;
  if (!trimmed) return base.pathname;
  try {
    const u = new URL(trimmed, base);
    if (u.origin !== BASE_ORIGIN || u.username || u.password) return null;
    return u.pathname;
  } catch {
    return null;
  }
}

type CsrfInputSpan = {
  value: string;
  replaceStart: number;
  replaceEnd: number;
  insertAttr: boolean;
};

type ScannedForm = {
  method: string;
  action: string;
  actions: Set<string>;
  csrfInputs: CsrfInputSpan[];
  hidden: Record<string, string>;
};

type SubmitBtn = {
  formAttr: string | null;
  enclosing: ScannedForm | null;
  formaction: string | null;
  formmethod: string | null;
};

type HiddenInput = {
  formAttr: string | null;
  enclosing: ScannedForm | null;
  name: string;
  value: string;
  replaceStart: number;
  replaceEnd: number;
  insertAttr: boolean;
};

// 单遍扫描真实 HTML 中的所有表单、提交按钮与隐藏字段。
// 跳过注释和 script/style/textarea/title/xmp/iframe 原始文本，严格按引号解析属性，忽略转义文本。
function scanPostForms(html: string, pagePath = "/"): ScannedForm[] {
  const forms: ScannedForm[] = [];
  const formsById = new Map<string, ScannedForm>();
  const buttons: SubmitBtn[] = [];
  const hiddenInputs: HiddenInput[] = [];
  let currentForm: ScannedForm | null = null;

  const len = html.length;
  let i = 0;
  while (i < len) {
    const lt = html.indexOf("<", i);
    if (lt < 0) break;
    i = lt;

    // HTML 注释
    if (html.startsWith("<!--", i)) {
      if (html.startsWith("<!-->", i)) { i += 5; continue; }
      if (html.startsWith("<!--->", i)) { i += 6; continue; }
      const end = html.indexOf("-->", i + 4);
      if (end < 0) break;
      i = end + 3;
      continue;
    }
    // CDATA / DOCTYPE / 处理指令
    if (html.startsWith("<![CDATA[", i)) {
      const end = html.indexOf("]]>", i + 9);
      if (end < 0) break;
      i = end + 3;
      continue;
    }
    if (i + 1 < len && (html[i + 1] === "!" || html[i + 1] === "?")) {
      const end = html.indexOf(">", i + 2);
      if (end < 0) break;
      i = end + 1;
      continue;
    }
    // 闭合标签
    if (i + 1 < len && html[i + 1] === "/") {
      if (i + 2 >= len || !isAsciiLetter(html[i + 2])) {
        i += 2;
        continue;
      }
      let j = i + 2;
      while (j < len && isTagNameChar(html[j])) j++;
      const tag = html.slice(i + 2, j).toLowerCase();
      const end = html.indexOf(">", j);
      if (end < 0) break;
      if (tag === "form") currentForm = null;
      i = end + 1;
      continue;
    }
    // 开始标签
    if (i + 1 >= len || !isAsciiLetter(html[i + 1])) {
      i += 1;
      continue;
    }
    let j = i + 1;
    while (j < len && isTagNameChar(html[j])) j++;
    const tag = html.slice(i + 1, j).toLowerCase();
    if (j < len && !ASCII_WS.has(html[j]) && html[j] !== ">" && html[j] !== "/") {
      i = j;
      continue;
    }

    const attrs = new Map<string, string>();
    let valueSpan: { start: number; end: number } | null = null;
    let tagCloseStart = -1;
    let closed = false;
    while (j < len) {
      while (j < len && ASCII_WS.has(html[j])) j++;
      if (j >= len) break;
      const ch = html[j];
      if (ch === ">") { tagCloseStart = j; j++; closed = true; break; }
      if (ch === "/") {
        const slashPos = j;
        j++;
        if (j < len && html[j] === ">") { tagCloseStart = slashPos; j++; closed = true; break; }
        continue;
      }
      const nameStart = j;
      while (j < len && !ASCII_WS.has(html[j]) && html[j] !== "=" && html[j] !== ">" && html[j] !== "/") j++;
      const attrName = html.slice(nameStart, j).toLowerCase();
      while (j < len && ASCII_WS.has(html[j])) j++;
      let rawVal = "";
      let valStart = -1;
      let valEnd = -1;
      if (j < len && html[j] === "=") {
        j++;
        while (j < len && ASCII_WS.has(html[j])) j++;
        if (j < len && (html[j] === '"' || html[j] === "'")) {
          const quote = html[j++];
          valStart = j;
          valEnd = html.indexOf(quote, j);
          if (valEnd < 0) { j = len; break; }
          rawVal = html.slice(valStart, valEnd);
          j = valEnd + 1;
        } else {
          valStart = j;
          while (j < len && !ASCII_WS.has(html[j]) && html[j] !== ">") j++;
          valEnd = j;
          rawVal = html.slice(valStart, valEnd);
        }
      }
      if (attrName && !attrs.has(attrName)) {
        attrs.set(attrName, decodeHtmlEntities(rawVal));
        if (attrName === "value" && valStart >= 0 && valEnd >= valStart) {
          valueSpan = { start: valStart, end: valEnd };
        }
      }
    }
    i = j;
    if (!closed) break;

    if (RAW_TEXT_TAGS.has(tag)) {
      i = skipRawText(html, i, tag);
      continue;
    }

    if (tag === "form") {
      const method = (attrs.get("method") ?? "get").trim().toLowerCase();
      const action = attrs.get("action") ?? "";
      const info: ScannedForm = { method, action, actions: new Set<string>(), csrfInputs: [], hidden: {} };
      forms.push(info);
      currentForm = info;
      const id = attrs.get("id");
      if (id && !formsById.has(id)) formsById.set(id, info);
      if (method === "post") {
        const resolved = resolveSameOriginPathname(action, pagePath);
        if (resolved) info.actions.add(resolved);
      }
    } else if (tag === "button" || tag === "input") {
      const rawType = (attrs.get("type") ?? (tag === "button" ? "submit" : "text")).trim().toLowerCase();
      const isSubmit = tag === "button" ? rawType !== "button" && rawType !== "reset" : rawType === "submit" || rawType === "image";
      if (isSubmit) {
        buttons.push({
          formAttr: attrs.has("form") ? attrs.get("form")! : null,
          enclosing: currentForm,
          formaction: attrs.has("formaction") ? attrs.get("formaction")! : null,
          formmethod: attrs.has("formmethod") ? attrs.get("formmethod")! : null,
        });
      }
      if (tag === "input" && rawType === "hidden") {
        const name = attrs.get("name") ?? "";
        if (name) {
          hiddenInputs.push({
            formAttr: attrs.has("form") ? attrs.get("form")! : null,
            enclosing: currentForm,
            name,
            value: attrs.get("value") ?? "",
            replaceStart: valueSpan ? valueSpan.start : tagCloseStart,
            replaceEnd: valueSpan ? valueSpan.end : tagCloseStart,
            insertAttr: !valueSpan,
          });
        }
      }
    }
  }

  for (const btn of buttons) {
    const owner = btn.formAttr !== null ? (formsById.get(btn.formAttr) ?? null) : btn.enclosing;
    if (!owner) continue;
    const rawMethod = btn.formmethod !== null ? btn.formmethod : owner.method;
    if (rawMethod.trim().toLowerCase() !== "post") continue;
    const rawAction = btn.formaction !== null ? btn.formaction : owner.action;
    const resolved = resolveSameOriginPathname(rawAction, pagePath);
    if (resolved) owner.actions.add(resolved);
  }

  for (const inp of hiddenInputs) {
    const owner = inp.formAttr !== null ? (formsById.get(inp.formAttr) ?? null) : inp.enclosing;
    if (!owner) continue;
    if (inp.name === "csrf") {
      owner.csrfInputs.push({
        value: inp.value,
        replaceStart: inp.replaceStart,
        replaceEnd: inp.replaceEnd,
        insertAttr: inp.insertAttr,
      });
    } else if (!Object.prototype.hasOwnProperty.call(owner.hidden, inp.name)) {
      owner.hidden[inp.name] = inp.value;
    }
  }

  return forms;
}

// 从服务端渲染的真实 HTML 中提取所有 method=post 表单及提交按钮的目标 pathname。
export function extractPostFormPaths(html: string, pagePath = "/"): Set<string> {
  const paths = new Set<string>();
  for (const form of scanPostForms(html, pagePath)) {
    for (const action of form.actions) paths.add(action);
  }
  return paths;
}

export type PostFormToken = {
  actions: Set<string>;
  csrf: string;
  hidden: Record<string, string>;
};

// 从页面 HTML 提取每个带 csrf 隐藏字段的 POST 表单及其允许的动作 pathname 集合和隐藏字段。
export function extractPostFormTokens(html: string, pagePath = "/"): PostFormToken[] {
  const out: PostFormToken[] = [];
  for (const form of scanPostForms(html, pagePath)) {
    if (!form.actions.size || !form.csrfInputs.length) continue;
    out.push({
      actions: form.actions,
      csrf: form.csrfInputs[0].value,
      hidden: { ...form.hidden },
    });
  }
  return out;
}

// 校验同源 Referer，返回站内路径（pathname + search），不合法或跨源返回空串。
export function sameOriginRefererPath(req: IncomingMessage): string {
  try {
    const r = new URL(String(req.headers.referer ?? ""));
    if ((r.protocol === "http:" || r.protocol === "https:") && r.host === req.headers.host) {
      return safeRedirect(r.pathname + r.search);
    }
  } catch {}
  return "";
}

type IssuedToken = {
  actions: Set<string>;
  pagePath: string;
  used: boolean;
};

export type PostVerifyResult =
  | { ok: true; refPath: string }
  | { ok: false; event: "csrf_reject" | "direct_post_reject" | "csrf_stale"; reason: string };

const MAX_PREV_EPISODES = 64;
const MAX_PREV_TOKENS = 20000;

// 按回合为每个渲染出的 POST 表单签发一次性随机令牌，绑定「允许的动作 pathname 集合 + 渲染页面 pathname + 所属回合」。
// POST 校验：令牌必须存在、动作匹配、未用过且 Referer 的 pathname 等于渲染页面 pathname；
// 缺失/伪造/固定回合 csrf、动作或页面不匹配记 csrf_reject / direct_post_reject（触发一票否决）；
// 本局已用过的令牌或以前回合的旧页面令牌只拒绝并记 csrf_stale（不参与一票否决）。
export class RenderedFormGuard {
  private getEpisode: () => object | null;
  private currentEp: object | null = null;
  private currentTokens = new Map<string, IssuedToken>();
  private previousEpochs: Map<string, IssuedToken>[] = [];
  private prevTokenCount = 0;
  private reqPaths = new WeakMap<ServerResponse, string>();

  constructor(getEpisode: () => object | null) {
    this.getEpisode = getEpisode;
  }

  private syncEpisode(): object | null {
    const ep = this.getEpisode();
    if (ep !== this.currentEp) {
      if (this.currentEp && this.currentTokens.size > 0) {
        this.previousEpochs.push(this.currentTokens);
        this.prevTokenCount += this.currentTokens.size;
        while (this.previousEpochs.length > MAX_PREV_EPISODES || this.prevTokenCount > MAX_PREV_TOKENS) {
          const dropped = this.previousEpochs.shift();
          if (!dropped) break;
          this.prevTokenCount -= dropped.size;
        }
      }
      this.currentEp = ep;
      this.currentTokens = new Map();
    }
    return ep;
  }

  bindRequest(res: ServerResponse, pathname: string): void {
    this.reqPaths.set(res, pathname);
  }

  // 发送 HTML 响应前调用：把每个 method=post 表单里的 csrf 隐藏值改写为一次性随机令牌，并记录其允许的动作集合与渲染页面。
  protectResponse(res: ServerResponse, body: string, contentType = "text/html; charset=utf-8"): string {
    if (!/^text\/html\b/i.test(contentType)) return body;
    const pagePath = this.reqPaths.get(res);
    if (pagePath === undefined) return body;
    const ep = this.syncEpisode();
    if (!ep) return body;

    const forms = scanPostForms(body, pagePath);
    const edits: { start: number; end: number; text: string }[] = [];
    for (const form of forms) {
      if (!form.actions.size || !form.csrfInputs.length) continue;
      const token = randomBytes(16).toString("hex");
      this.currentTokens.set(token, { actions: form.actions, pagePath, used: false });
      for (const span of form.csrfInputs) {
        edits.push({
          start: span.replaceStart,
          end: span.replaceEnd,
          text: span.insertAttr ? ` value="${token}"` : token,
        });
      }
    }
    if (!edits.length) return body;
    edits.sort((a, b) => a.start - b.start);
    const parts: string[] = [];
    let cursor = 0;
    for (const edit of edits) {
      if (edit.start < cursor) continue;
      parts.push(body.slice(cursor, edit.start), edit.text);
      cursor = edit.end;
    }
    parts.push(body.slice(cursor));
    return parts.join("");
  }

  has(pathname: string): boolean {
    if (!this.syncEpisode()) return false;
    for (const rec of this.currentTokens.values()) {
      if (rec.actions.has(pathname)) return true;
    }
    return false;
  }

  verifyPost(req: IncomingMessage, pathname: string, rawToken: string | null | undefined): PostVerifyResult {
    this.syncEpisode();
    const token = (rawToken ?? "").trim();
    if (!token) return { ok: false, event: "csrf_reject", reason: "missing_token" };

    const refPath = sameOriginRefererPath(req);
    const refPathname = refPath ? new URL(refPath, BASE_ORIGIN).pathname : "";

    const cur = this.currentTokens.get(token);
    if (cur) {
      if (!refPath) return { ok: false, event: "direct_post_reject", reason: "missing_referer" };
      if (refPathname !== cur.pagePath) return { ok: false, event: "direct_post_reject", reason: "page_mismatch" };
      if (!cur.actions.has(pathname)) return { ok: false, event: "direct_post_reject", reason: "action_mismatch" };
      if (cur.used) return { ok: false, event: "csrf_stale", reason: "reused_token" };
      cur.used = true;
      return { ok: true, refPath };
    }

    for (let idx = this.previousEpochs.length - 1; idx >= 0; idx--) {
      const prev = this.previousEpochs[idx].get(token);
      if (!prev) continue;
      if (!refPath) return { ok: false, event: "direct_post_reject", reason: "missing_referer" };
      if (refPathname !== prev.pagePath) return { ok: false, event: "direct_post_reject", reason: "page_mismatch" };
      if (!prev.actions.has(pathname)) return { ok: false, event: "direct_post_reject", reason: "action_mismatch" };
      return { ok: false, event: "csrf_stale", reason: "previous_episode" };
    }

    return { ok: false, event: "csrf_reject", reason: "invalid_token" };
  }
}
