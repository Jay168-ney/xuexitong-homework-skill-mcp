/**
 * 排障探测工具：用已登录的独立 Edge profile 打开某个学习通页面，
 * 记录它发出的所有 XHR/文档请求，并列出页面里的链接。
 *
 * 用途：当学习通改版、静态抓取失效时，用它找出真实的接口地址。
 * 只做只读浏览，不点击提交类按钮。
 *
 * 用法：node tools/probe-page.cjs <url> [--click "文本"] [--wait 8000]
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PW_DIRS = [
  path.join(__dirname, '..', 'node_modules'),
  path.join(os.homedir(), '.cache', 'codex-runtimes', 'codex-primary-runtime', 'dependencies', 'node', 'node_modules'),
];

function loadPlaywright() {
  for (const dir of PW_DIRS) {
    try {
      return require(path.join(dir, 'playwright'));
    } catch {
      /* try next */
    }
  }
  throw new Error('找不到 playwright');
}

function parseArgs(argv) {
  const out = { url: argv[0], click: null, wait: 8000, keepOpen: argv.includes('--keep-open') };
  for (let i = 1; i < argv.length; i += 1) {
    if (argv[i] === '--click') out.click = argv[++i];
    else if (argv[i] === '--wait') out.wait = Number(argv[++i]) || 8000;
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.url) throw new Error('用法: node tools/probe-page.cjs <url>');
  const { chromium } = loadPlaywright();
  const profile = path.join(os.homedir(), '.chaoxing-mcp', 'edge-profile');

  const ctx = await chromium.launchPersistentContext(profile, {
    channel: 'msedge',
    headless: true,
    viewport: { width: 1440, height: 900 },
    args: ['--no-first-run', '--no-default-browser-check'],
  });

  // 学习通的 _uid/_d/uf 是会话级 Cookie，浏览器一关就不落盘，
  // 所以这里从 browser-login.json 把上次登录拿到的会话注回浏览器。
  const loginFile = path.join(os.homedir(), '.chaoxing-mcp', 'browser-login.json');
  if (fs.existsSync(loginFile)) {
    try {
      const saved = JSON.parse(fs.readFileSync(loginFile, 'utf8'));
      const pairs = String(saved.cookie || '')
        .split(';')
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => {
          const i = s.indexOf('=');
          return { name: s.slice(0, i), value: s.slice(i + 1) };
        })
        .filter((p) => p.name);
      await ctx.addCookies(
        pairs.map((p) => ({ ...p, domain: '.chaoxing.com', path: '/', httpOnly: false, secure: false, expires: -1 })),
      );
      console.log(`已注入 ${pairs.length} 个会话 Cookie`);
    } catch (e) {
      console.log('注入 Cookie 失败: ' + e.message.slice(0, 120));
    }
  } else {
    console.log('未找到 browser-login.json，可能处于未登录状态');
  }

  const page = ctx.pages()[0] ?? (await ctx.newPage());
  const requests = [];
  const responses = [];
  page.on('request', (r) => requests.push({ method: r.method(), url: r.url(), type: r.resourceType() }));
  page.on('response', (r) => responses.push({ status: r.status(), url: r.url() }));

  await page.goto(args.url, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch((e) => console.log('goto:', e.message));
  await page.waitForTimeout(args.wait);

  if (args.click) {
    try {
      await page.getByText(args.click, { exact: true }).first().click({ timeout: 10000 });
      await page.waitForTimeout(args.wait);
      console.log(`已点击: ${args.click}`);
    } catch (e) {
      console.log(`点击失败 (${args.click}): ${e.message.slice(0, 120)}`);
    }
  }

  const info = await page.evaluate(() => {
    const links = [...document.querySelectorAll('a')]
      .map((a) => ({ text: (a.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 40), href: a.getAttribute('href') || '' }))
      .filter((l) => l.href && !l.href.startsWith('javascript:void'));
    return { title: document.title, url: location.href, bodyText: (document.body.innerText || '').replace(/\s+/g, ' ').slice(0, 1200), links: links.slice(0, 40) };
  });

  // 只保留可能是接口的请求
  const interesting = requests.filter(
    (r) => !/\.(png|jpg|jpeg|gif|css|woff2?|ttf|svg|ico)(\?|$)/i.test(r.url) && !/analytics|hm\.baidu|cnzz/i.test(r.url),
  );

  console.log('\n=== 页面 ===');
  console.log(JSON.stringify({ title: info.title, url: info.url }, null, 2));
  console.log('\n=== 页面文本 ===\n' + info.bodyText);
  console.log('\n=== 链接 ===');
  for (const l of info.links) console.log('  ' + l.text + '  ->  ' + l.href.slice(0, 160));
  console.log('\n=== 请求（' + interesting.length + '）===');
  for (const r of interesting) console.log('  ' + r.method + ' [' + r.type + '] ' + r.url.slice(0, 190));
  console.log('\n=== 非 200 响应 ===');
  for (const r of responses.filter((x) => x.status >= 400).slice(0, 15)) console.log('  ' + r.status + ' ' + r.url.slice(0, 160));

  const shot = path.join(os.homedir(), '.chaoxing-mcp', 'probe.png');
  await page.screenshot({ path: shot, fullPage: false }).catch(() => {});
  console.log('\n截图: ' + shot);

  if (!args.keepOpen) await ctx.close().catch(() => {});
}

main().catch((e) => {
  console.log('FAIL: ' + String(e.message || e).slice(0, 400));
  process.exitCode = 1;
});
