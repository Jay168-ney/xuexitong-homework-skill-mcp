/**
 * Browser login helper: opens a separate Edge window so you can log in,
 * then extracts the session cookie for the MCP.
 *
 * 用途：省掉 F12 复制 Cookie 这一步；取到的 Cookie 交给 MCP 的 cx_login_cookie 存本地。
 *
 * 安全说明：
 *  - 使用独立的浏览器配置目录（默认 %USERPROFILE%\.chaoxing-mcp\edge-profile），
 *    不读取、不修改你日常 Edge 配置里的任何东西；Edge 正在运行时也能用。
 *  - Cookie 只写进本地文件（默认 %USERPROFILE%\.chaoxing-mcp\browser-login.json，0600），
 *    stdout 只输出摘要（是否成功、Cookie 名字），避免密钥进入终端记录或对话历史。
 *  - 不联网外发任何东西。
 *  - 登录由你本人在窗口里完成；脚本不接触账号密码，也绕不过验证码。
 *
 * 用法：
 *   node tools/browser-login.cjs [--timeout 300] [--profile <目录>] [--out <文件>]
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CANDIDATE_PLAYWRIGHT_DIRS = [
  path.join(__dirname, '..', 'node_modules'),
  path.join(
    os.homedir(),
    '.cache',
    'codex-runtimes',
    'codex-primary-runtime',
    'dependencies',
    'node',
    'node_modules',
  ),
];

function loadPlaywright() {
  const errors = [];
  for (const dir of CANDIDATE_PLAYWRIGHT_DIRS) {
    try {
      return require(path.join(dir, 'playwright'));
    } catch (err) {
      errors.push(`${dir} -> ${err.message.split('\n')[0]}`);
    }
  }
  throw new Error(`找不到 playwright：\n  ${errors.join('\n  ')}`);
}

function parseArgs(argv) {
  const out = { timeout: 300, profile: null, out: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--timeout') out.timeout = Number(argv[++i]) || 300;
    else if (argv[i] === '--profile') out.profile = argv[++i];
    else if (argv[i] === '--out') out.out = argv[++i];
  }
  out.profile = out.profile || path.join(os.homedir(), '.chaoxing-mcp', 'edge-profile');
  out.out = out.out || path.join(os.homedir(), '.chaoxing-mcp', 'browser-login.json');
  return out;
}

/** 只取学习通主域上的会话 Cookie，拼成 Cookie 请求头。 */
function buildCookieHeader(cookies) {
  const wanted = cookies.filter((c) => /(^|\.)chaoxing\.com$/.test(c.domain) && c.name && c.value);
  const seen = new Map();
  for (const c of wanted) seen.set(c.name, c.value);
  return {
    header: [...seen.entries()].map(([k, v]) => `${k}=${v}`).join('; '),
    names: [...seen.keys()],
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const { chromium } = loadPlaywright();
  fs.mkdirSync(args.profile, { recursive: true });

  const ctx = await chromium.launchPersistentContext(args.profile, {
    channel: 'msedge',
    headless: false,
    viewport: null,
    args: ['--no-first-run', '--no-default-browser-check', '--start-maximized'],
  });

  const page = ctx.pages()[0] ?? (await ctx.newPage());
  await page
    .goto('https://passport2.chaoxing.com/login?fid=&newversion=true&refer=https%3A%2F%2Fi.chaoxing.com', {
      waitUntil: 'domcontentloaded',
      timeout: 60000,
    })
    .catch(() => {});

  process.stderr.write('[browser-login] Edge 已打开，请在窗口里完成登录（扫码或账号密码均可）。\n');

  const deadline = Date.now() + args.timeout * 1000;
  let lastHint = 0;

  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2000));
    let cookies = [];
    try {
      cookies = await ctx.cookies();
    } catch {
      break; // 窗口被关掉了
    }
    const { header, names } = buildCookieHeader(cookies);
    if (names.includes('_uid') && names.includes('uf')) {
      let verified = false;
      try {
        const probe = await ctx.newPage();
        await probe.goto('https://i.chaoxing.com/', { waitUntil: 'domcontentloaded', timeout: 30000 });
        await probe.waitForTimeout(1500);
        verified = !/passport|login/i.test(probe.url());
        await probe.close();
      } catch {
        verified = true;
      }

      // Cookie 值只落本地文件，不进终端/对话记录
      fs.mkdirSync(path.dirname(args.out), { recursive: true });
      fs.writeFileSync(
        args.out,
        `${JSON.stringify(
          { ok: true, verified, savedAt: new Date().toISOString(), cookie: header, cookieNames: names, profile: args.profile },
          null,
          2,
        )}\n`,
        { encoding: 'utf8', mode: 0o600 },
      );
      process.stdout.write(
        `${JSON.stringify({ ok: true, verified, cookieNames: names, cookieCount: names.length, out: args.out })}\n`,
      );
      await ctx.close().catch(() => {});
      return;
    }

    if (Date.now() - lastHint > 30000) {
      lastHint = Date.now();
      process.stderr.write('[browser-login] 仍在等待登录…\n');
    }
  }

  process.stdout.write(`${JSON.stringify({ ok: false, error: '等待登录超时' })}\n`);
  await ctx.close().catch(() => {});
}

main().catch((err) => {
  process.stdout.write(`${JSON.stringify({ ok: false, error: String(err.message || err) })}\n`);
  process.exitCode = 1;
});
