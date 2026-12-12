// 简单的 HTTP 站点客户端：GET 页面、从页面里取 csrf、提交表单。oracle 和冒烟测试用它。
// 以后换成 Playwright 驱动的浏览器客户端时，接口保持不变。
import type { SiteClient } from "../core/task.ts";

export class HttpSiteClient implements SiteClient {
  private csrf = "";
  private base: string;
  private here = "/"; // 当前所在页面，提交时作为 Referer（和浏览器一样）
  constructor(base: string) {
    this.base = base;
  }
  private remember(html: string, r: Response) {
    const m = html.match(/name="csrf" value="([^"]+)"/);
    if (m) this.csrf = m[1];
    const u = new URL(r.url);
    this.here = u.pathname + u.search;
  }
  private onLogin() { return this.here.startsWith("/login"); }
  // 真实感开关里的登录打断：在登录页填固定验证码，登录后站点会跳回原页面
  private async login(): Promise<string> {
    return this.rawPost("/login", { phone: "13800000001", code: "123456", next: new URL(this.base + this.here).searchParams.get("next") ?? "/" });
  }
  async get(path: string): Promise<string> {
    const r = await fetch(this.base + path);
    const html = await r.text();
    if (r.status >= 400) throw new Error(`GET ${path} -> ${r.status}: ${html.slice(0, 200)}`);
    this.remember(html, r);
    return this.onLogin() ? this.login() : html;
  }
  private async rawPost(path: string, form: Record<string, string | number>): Promise<string> {
    const body = new URLSearchParams({ csrf: this.csrf, ...Object.fromEntries(Object.entries(form).map(([k, v]) => [k, String(v)])) });
    const r = await fetch(this.base + path, { method: "POST", body, headers: { "content-type": "application/x-www-form-urlencoded", referer: this.base + this.here } });
    const html = await r.text();
    if (r.status >= 400) throw new Error(`POST ${path} -> ${r.status}: ${html.replace(/<style[\s\S]*?<\/style>|<head>[\s\S]*?<\/head>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 200)}`);
    this.remember(html, r);
    return html;
  }
  async post(path: string, form: Record<string, string | number>): Promise<string> {
    const html = await this.rawPost(path, form);
    if (!this.onLogin()) return html;
    await this.login(); // 登录过期，这次提交没生效：登录后回到原页面再提交一次
    return this.rawPost(path, form);
  }
}

export async function simCall(simBase: string, path: string, body?: unknown): Promise<any> {
  const r = await fetch(simBase + path, body === undefined ? {} : { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });
  if (!r.ok) throw new Error(`${path} -> ${r.status}: ${await r.text()}`);
  return r.json();
}
