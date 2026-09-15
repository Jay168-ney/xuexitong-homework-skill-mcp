/**
 * 安全层：脱敏、域名白名单、限流、审计日志。
 *
 * 这一层的目标是：即使模型/调用方出错或页面返回意外内容，
 * 也不可能把密钥写进日志、也不可能把请求发到学习通以外的服务器。
 */

import fs from 'node:fs';
import { AUDIT_PATH, loadConfig } from './config.js';

/** 允许访问的域名后缀（含其子域）。除此之外一律拒绝。 */
const ALLOWED_DOMAIN_SUFFIXES = [
  'chaoxing.com',
  'chaoxingusercontent.com',
  'xuexitong.com',
];

const REDACTED = '[REDACTED]';

/** 判断单个 key 名是否属于敏感字段。 */
function isSecretKey(key) {
  const k = String(key).toLowerCase();
  if (['_uid', '_d', 'uf', 'vc', 'vc3', 'uid', 'token', 'jwt', 'secret', 'authorization', 'cookie'].includes(k)) {
    return true;
  }
  // 注意：不要把 session / cookies 这类“容器名”当成秘密键，否则会把整块结构化信息也抹掉。
  // 只针对真正承载秘密值的键名。
  return /pass(word|wd)?|pwd|credential|secretkey|apikey/.test(k);
}

/**
 * 对任意字符串做脱敏：Cookie 头、password=xxx、_uid=xxx、token=xxx 等。
 * 该函数是纯函数、永不抛错，任何对外输出都应先过一遍。
 */
export function redactString(input) {
  if (typeof input !== 'string' || input.length === 0) return input;
  let out = input;
  // 整行敏感头
  out = out.replace(/\b(Cookie|Set-Cookie|Authorization|Proxy-Authorization)\s*:\s*[^\r\n]+/gi, `$1: ${REDACTED}`);
  // k=v / k: v 形式
  out = out.replace(
    /(\b(?:password|passwd|pwd|_uid|_d|uf|vc3?|uid|token|jwt|secret|ssoToken|rememberMe)\b\s*[=:]\s*)("?)([^"';&,\s<>]+)\2/gi,
    `$1$2${REDACTED}$2`,
  );
  return out;
}

/** 深度脱敏：适用于即将返回给模型 / 写日志的对象。 */
export function redactValue(value, depth = 0) {
  if (depth > 8) return '[TRUNCATED]';
  if (typeof value === 'string') return redactString(value);
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => redactValue(v, depth + 1));

  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (isSecretKey(k)) {
      out[k] = REDACTED;
    } else if (k === 'set-cookie' || k === 'cookie') {
      out[k] = REDACTED;
    } else {
      out[k] = redactValue(v, depth + 1);
    }
  }
  return out;
}

export class UnsafeUrlError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UnsafeUrlError';
  }
}

/**
 * 白名单校验。任何出站请求（含重定向）都必须先过这里。
 *
 * 关于 http：学习通自身存在 http↔https 混用的老域名（例如
 * mooc2-ans 会 302 到 http://passport2.chaoxing.com/... 再 301 回 https，
 * fanya.chaoxing.com 更是常年跑在 http 上）。如果一律禁止 http，
 * 正常流程会被自己的安全策略掐断。因此：
 *   - 默认 allowInsecureHttp=true，但**仅对白名单内的 chaoxing 域名**放行；
 *   - 设 allowInsecureHttp=false 可切回严格 https-only（部分老页面会失败）。
 * 注意：走 http 时 Cookie 是明文传输的，这与你在浏览器里用学习通的暴露面相同，
 * 但要清楚它是真实存在的降级。
 *
 * 永远拒绝：IP 直连、带账号密码的 URL、白名单之外的域名、任何其它协议。
 */
export function assertAllowedUrl(rawUrl, { allowInsecureHttp } = {}) {
  const insecureAllowed = allowInsecureHttp === undefined ? loadConfig().allowInsecureHttp : allowInsecureHttp === true;
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new UnsafeUrlError(`不是合法 URL：${redactString(String(rawUrl)).slice(0, 200)}`);
  }
  const isHttps = url.protocol === 'https:';
  const isHttp = url.protocol === 'http:';
  if (!isHttps && !(isHttp && insecureAllowed)) {
    throw new UnsafeUrlError(
      isHttp
        ? 'allowInsecureHttp=false，已禁止 http；而本次跳转目标是 http://'
        : `只允许 http/https，实际是 ${url.protocol}//`,
    );
  }
  if (url.username || url.password) {
    throw new UnsafeUrlError('URL 中不允许内嵌账号密码');
  }
  const host = url.hostname.toLowerCase();
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(':')) {
    throw new UnsafeUrlError('不允许直接访问 IP 地址');
  }
  const ok = ALLOWED_DOMAIN_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
  if (!ok) {
    throw new UnsafeUrlError(`域名不在白名单内：${host}（仅允许 chaoxing.com / chaoxingusercontent.com / xuexitong.com）`);
  }
  return url;
}

/** 令牌桶限流：避免高频请求触发风控或把自己账号打挂。 */
export class RateLimiter {
  constructor(perMinute) {
    this.perMinute = Math.max(1, perMinute);
    this.windowStart = Date.now();
    this.count = 0;
    this.queue = Promise.resolve();
  }

  async acquire() {
    this.queue = this.queue.then(() => this._waitForSlot());
    return this.queue;
  }

  async _waitForSlot() {
    for (;;) {
      const now = Date.now();
      if (now - this.windowStart >= 60000) {
        this.windowStart = now;
        this.count = 0;
      }
      if (this.count < this.perMinute) {
        this.count += 1;
        return;
      }
      const waitMs = Math.max(200, 60000 - (now - this.windowStart));
      await new Promise((resolve) => setTimeout(resolve, Math.min(waitMs, 5000)));
    }
  }
}

/**
 * 审计日志：只记“做了什么”，不记任何密钥。
 * 写入失败绝不影响主流程。
 */
export function audit(event, detail = {}) {
  let cfg;
  try {
    cfg = loadConfig();
  } catch {
    cfg = { auditLog: true };
  }
  if (!cfg.auditLog) return;
  const line = {
    ts: new Date().toISOString(),
    event,
    ...redactValue(detail),
  };
  try {
    fs.appendFileSync(AUDIT_PATH, `${JSON.stringify(line)}\n`, { encoding: 'utf8', mode: 0o600 });
  } catch {
    /* 审计失败不阻断功能 */
  }
  try {
    process.stderr.write(`[chaoxing-mcp][audit] ${JSON.stringify(line)}\n`);
  } catch {
    /* ignore */
  }
}
