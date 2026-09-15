/**
 * HTTP 客户端：Cookie 会话 + 域名白名单 + 限流 + 脱敏错误。
 *
 * 所有出站流量都必须经过 request()，重定向每一跳都会重新做白名单校验，
 * 因此不存在“学习通页面把我 302 到别的站点”而泄露 Cookie 的可能。
 */

import { loadConfig } from './config.js';
import { RateLimiter, assertAllowedUrl, audit, redactString, redactValue } from './safety.js';

const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;

function splitSetCookieHeader(raw) {
  if (!raw) return [];
  // 逗号分隔多个 Set-Cookie，但 Expires=Wed, 21 Oct ... 里也有逗号，这里用启发式切分。
  return raw.split(/,(?=\s*[^;,\s]+=)/g);
}

function parseCookiePairs(setCookieValue) {
  const first = String(setCookieValue).split(';')[0];
  const idx = first.indexOf('=');
  if (idx <= 0) return null;
  const name = first.slice(0, idx).trim();
  const value = first.slice(idx + 1).trim();
  if (!name) return null;
  return [name, value];
}

export function parseCookieString(input) {
  const pairs = [];
  for (const chunk of String(input).split(/[;\n]/)) {
    const trimmed = chunk.trim();
    if (!trimmed) continue;
    const idx = trimmed.indexOf('=');
    if (idx <= 0) continue;
    const name = trimmed.slice(0, idx).trim();
    const value = trimmed.slice(idx + 1).trim().replace(/^"|"$/g, '');
    if (!name) continue;
    pairs.push([name, value]);
  }
  return pairs;
}

export class HttpClient {
  constructor({ cookies = [], userAgent } = {}) {
    const cfg = loadConfig();
    this.jar = new Map(cookies);
    this.timeoutMs = cfg.timeoutMs;
    this.maxResponseBytes = cfg.maxResponseBytes;
    this.userAgent = userAgent || cfg.userAgent;
    this.limiter = new RateLimiter(cfg.maxRequestsPerMinute);
    this.dirty = false;
    this.lastUrl = null;
  }

  get cookieCount() {
    return this.jar.size;
  }

  /** 只返回 Cookie 名称，绝不返回值。 */
  cookieNames() {
    return [...this.jar.keys()];
  }

  setCookies(pairs) {
    for (const [name, value] of pairs) this.jar.set(name, value);
    this.dirty = true;
    return this.jar.size;
  }

  cookieHeader() {
    return [...this.jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  clear() {
    this.jar.clear();
    this.dirty = true;
    this.lastUrl = null;
  }

  absorbCookies(res) {
    const headers = res.headers;
    let raw = [];
    if (typeof headers.getSetCookie === 'function') {
      raw = headers.getSetCookie() ?? [];
    } else {
      raw = splitSetCookieHeader(headers.get('set-cookie'));
    }
    let changed = false;
    for (const value of raw) {
      const pair = parseCookiePairs(value);
      if (!pair) continue;
      const [name, val] = pair;
      if (typeof val === 'string' && /^(deleted|delete)$/i.test(val)) {
        this.jar.delete(name);
      } else {
        this.jar.set(name, val);
      }
      changed = true;
    }
    if (changed) this.dirty = true;
  }

  /**
   * 发起请求。url 必须命中白名单。
   * @returns {Promise<{status:number, headers:Headers, text:string, url:string, truncated:boolean}>}
   */
  async request(rawUrl, { method = 'GET', body, headers = {}, contentType } = {}) {
    let url = assertAllowedUrl(rawUrl).toString();
    let httpMethod = method.toUpperCase();
    let payload = body;
    let redirects = 0;

    for (;;) {
      await this.limiter.acquire();

      const reqHeaders = {
        'user-agent': this.userAgent,
        accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
        'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
        ...headers,
      };
      if (this.jar.size > 0) reqHeaders.cookie = this.cookieHeader();
      if (contentType) reqHeaders['content-type'] = contentType;
      if (payload !== undefined && !reqHeaders['content-type']) {
        reqHeaders['content-type'] = 'application/x-www-form-urlencoded; charset=UTF-8';
      }

      let res;
      try {
        res = await fetch(url, {
          method: httpMethod,
          headers: reqHeaders,
          body: payload,
          redirect: 'manual',
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (err) {
        const msg = err?.name === 'TimeoutError' ? `请求超时（${this.timeoutMs}ms）` : redactString(String(err?.message ?? err));
        throw new Error(`网络请求失败 ${new URL(url).host}：${msg}`);
      }

      this.absorbCookies(res);
      this.lastUrl = url;

      const location = res.headers.get('location');
      if (REDIRECT_STATUS.has(res.status) && location) {
        redirects += 1;
        if (redirects > MAX_REDIRECTS) throw new Error('重定向次数过多，已中止');
        const next = assertAllowedUrl(new URL(location, url).toString()).toString();
        if (res.status === 303 || ((res.status === 301 || res.status === 302) && httpMethod === 'POST')) {
          httpMethod = 'GET';
          payload = undefined;
        }
        url = next;
        continue;
      }

      const declaredLength = Number(res.headers.get('content-length') ?? '0');
      if (declaredLength && declaredLength > this.maxResponseBytes) {
        throw new Error(`响应过大（${declaredLength} 字节），已按上限 ${this.maxResponseBytes} 中止`);
      }

      const text = await res.text();
      const truncated = text.length > this.maxResponseBytes;
      return {
        status: res.status,
        headers: res.headers,
        text: truncated ? text.slice(0, this.maxResponseBytes) : text,
        url,
        truncated,
      };
    }
  }

  async get(url, options = {}) {
    return this.request(url, { ...options, method: 'GET' });
  }

  async post(url, body, options = {}) {
    return this.request(url, {
      ...options,
      method: 'POST',
      body: typeof body === 'string' ? body : new URLSearchParams(body).toString(),
      contentType: options.contentType ?? 'application/x-www-form-urlencoded; charset=UTF-8',
    });
  }

  /** 安全地解析 JSON；失败返回 null，不会把整页内容塞进错误信息。 */
  static tryJson(text) {
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }

  static describeResponse(res) {
    return redactValue({
      status: res.status,
      url: res.url,
      bytes: res.text.length,
      truncated: res.truncated,
    });
  }
}

export function auditRequest(tool, res) {
  audit('http', { tool, url: res?.url, status: res?.status, bytes: res?.text?.length });
}
