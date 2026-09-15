/**
 * 配置与路径管理。
 *
 * 设计原则：
 *  - 所有本地数据只写在 HOME 目录（默认 %USERPROFILE%\.chaoxing-mcp），不碰其它任何路径。
 *  - 配置优先级：环境变量 > config.json > 内置默认值。
 *  - 默认只读：allowSubmit=false，必须显式打开才可能提交作业。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const HOME = process.env.CHAOXING_MCP_HOME
  ? path.resolve(process.env.CHAOXING_MCP_HOME)
  : path.join(os.homedir(), '.chaoxing-mcp');

export const CONFIG_PATH = path.join(HOME, 'config.json');
export const SESSION_PATH = path.join(HOME, 'session.json');
export const AUDIT_PATH = path.join(HOME, 'audit.log');
export const ANSWERS_DIR = path.join(HOME, 'answers');

const DEFAULTS = {
  /** 默认关闭提交能力（只读模式）。 */
  allowSubmit: false,
  /** 允许把作业产物写到 workDir（受 workspace.js 的路径硬约束保护）。 */
  allowFileWrite: true,
  /** 允许对白名单域名的只读调试请求（GET）。 */
  allowRawFetch: true,
  /**
   * 是否允许白名单域名内的 http（学习通自身 http/https 混用，禁用会导致正常流程断裂）。
   * 设为 false 即严格 https-only。详见 safety.js 的说明。
   */
  allowInsecureHttp: true,
  /** 作业产物根目录：每个作业一个以“作业名称”命名的子文件夹。 */
  workDir: 'D:\\homework-output',
  /** 写审计日志（不含任何密钥）。 */
  auditLog: true,
  /** 每分钟最大外部请求数，防止把自己账号刷爆。 */
  maxRequestsPerMinute: 30,
  /** 单次请求超时（毫秒）。 */
  timeoutMs: 20000,
  /** 单次响应最大字节数，超出即截断报错，避免拉爆内存。 */
  maxResponseBytes: 4000000,
  /** 账号（可选，推荐用 cookie 登录，避免把密码写进磁盘）。 */
  username: '',
  password: '',
  userAgent:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
};

function toBool(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const v = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'y', 'on'].includes(v)) return true;
  if (['0', 'false', 'no', 'n', 'off'].includes(v)) return false;
  return fallback;
}

function toInt(value, fallback) {
  const n = Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function ensureHome() {
  fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
  return HOME;
}

function readConfigFile() {
  try {
    const raw = fs.readFileSync(CONFIG_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') return parsed;
  } catch (err) {
    if (err && err.code !== 'ENOENT') {
      process.stderr.write(`[chaoxing-mcp] 配置文件无法解析，已忽略：${err.message}\n`);
    }
  }
  return {};
}

let cached = null;

export function loadConfig({ reload = false } = {}) {
  if (cached && !reload) return cached;
  const file = readConfigFile();
  const env = process.env;

  const merged = {
    ...DEFAULTS,
    ...file,
    username: env.CHAOXING_USERNAME ?? file.username ?? DEFAULTS.username,
    password: env.CHAOXING_PASSWORD ?? file.password ?? DEFAULTS.password,
    workDir: env.CHAOXING_WORK_DIR ?? file.workDir ?? DEFAULTS.workDir,
    allowFileWrite: toBool(env.CHAOXING_ALLOW_FILE_WRITE, toBool(file.allowFileWrite, DEFAULTS.allowFileWrite)),
    allowSubmit: toBool(env.CHAOXING_ALLOW_SUBMIT, toBool(file.allowSubmit, DEFAULTS.allowSubmit)),
    allowInsecureHttp: toBool(
      env.CHAOXING_ALLOW_INSECURE_HTTP,
      toBool(file.allowInsecureHttp, DEFAULTS.allowInsecureHttp),
    ),
    allowRawFetch: toBool(env.CHAOXING_ALLOW_RAW_FETCH, toBool(file.allowRawFetch, DEFAULTS.allowRawFetch)),
    auditLog: toBool(env.CHAOXING_AUDIT_LOG, toBool(file.auditLog, DEFAULTS.auditLog)),
    maxRequestsPerMinute: toInt(env.CHAOXING_RATE_LIMIT, toInt(file.maxRequestsPerMinute, DEFAULTS.maxRequestsPerMinute)),
    timeoutMs: toInt(env.CHAOXING_TIMEOUT_MS, toInt(file.timeoutMs, DEFAULTS.timeoutMs)),
    maxResponseBytes: toInt(env.CHAOXING_MAX_RESPONSE_BYTES, toInt(file.maxResponseBytes, DEFAULTS.maxResponseBytes)),
  };

  cached = Object.freeze(merged);
  return cached;
}

/** 用于对外输出的配置快照：绝不包含密码等明文秘密。 */
export function publicConfig() {
  const cfg = loadConfig();
  return {
    home: HOME,
    configPath: CONFIG_PATH,
    sessionPath: SESSION_PATH,
    auditLogPath: AUDIT_PATH,
    answersDir: ANSWERS_DIR,
    readonlyMode: !cfg.allowSubmit,
    allowSubmit: cfg.allowSubmit,
    allowFileWrite: cfg.allowFileWrite,
    workDir: cfg.workDir,
    allowRawFetch: cfg.allowRawFetch,
    allowInsecureHttp: cfg.allowInsecureHttp,
    auditLog: cfg.auditLog,
    maxRequestsPerMinute: cfg.maxRequestsPerMinute,
    timeoutMs: cfg.timeoutMs,
    usernameConfigured: Boolean(cfg.username),
    passwordStoredOnDisk: Boolean(cfg.password),
  };
}

/** 写入一份不含秘密的示例配置（仅在文件不存在时）。 */
export function writeExampleConfigIfMissing() {
  ensureHome();
  if (fs.existsSync(CONFIG_PATH)) return false;
  const example = {
    _comment: '只读模式默认开启。如需提交作业，把 allowSubmit 改成 true，并仍要每次显式 confirm。',
    allowSubmit: false,
    allowFileWrite: true,
    workDir: 'D:\\homework-output',
    allowRawFetch: true,
    allowInsecureHttp: true,
    auditLog: true,
    maxRequestsPerMinute: 30,
    timeoutMs: 20000,
    username: '',
    password: '',
  };
  fs.writeFileSync(CONFIG_PATH, `${JSON.stringify(example, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  return true;
}
