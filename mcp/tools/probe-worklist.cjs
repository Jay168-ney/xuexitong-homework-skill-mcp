/**
 * 探测：进入课程页 -> 点击“作业” -> 读出 iframe 里的作业列表结构。
 * 只读浏览，不点击任何提交类操作。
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
      /* next */
    }
  }
  throw new Error('找不到 playwright');
}

async function injectCookies(ctx) {
  const loginFile = path.join(os.homedir(), '.chaoxing-mcp', 'browser-login.json');
  if (!fs.existsSync(loginFile)) return 0;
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
  return pairs.length;
}

async function main() {
  const courseId = process.argv[2] || '265873091';
  const classId = process.argv[3] || '153400729';
  const cpi = process.argv[4];
  if (!cpi) {
    console.error('用法: node probe-worklist.cjs <courseId> <classId> <cpi>');
    console.error('cpi 就是课程链接里的 personid 参数，从 cx_list_courses 的结果里可以拿到。');
    process.exit(1);
  }
  const { chromium } = loadPlaywright();

  const ctx = await chromium.launchPersistentContext(path.join(os.homedir(), '.chaoxing-mcp', 'edge-profile'), {
    channel: 'msedge',
    headless: true,
    viewport: { width: 1440, height: 900 },
    args: ['--no-first-run', '--no-default-browser-check'],
  });
  const n = await injectCookies(ctx);
  console.log('注入 Cookie:', n);

  const page = ctx.pages()[0] ?? (await ctx.newPage());
  const courseUrl = `https://mooc1-2.chaoxing.com/mooc-ans/visit/stucoursemiddle?courseid=${courseId}&clazzid=${classId}&vc=1&cpi=${cpi}&ismooc2=1&v=2`;
  await page.goto(courseUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(6000);

  await page.getByText('作业', { exact: true }).first().click({ timeout: 15000 }).catch((e) => console.log('点击失败:', e.message.slice(0, 80)));
  await page.waitForTimeout(8000);

  const frames = page.frames();
  console.log('frame 数:', frames.length);
  for (const f of frames) console.log('  -', f.url().slice(0, 150));

  const target = frames.find((f) => /work\/list/.test(f.url())) || frames.find((f) => /work/.test(f.url()));
  if (!target) {
    console.log('\n没找到作业 iframe。外层页面文字:');
    console.log((await page.evaluate(() => document.body.innerText)).replace(/\s+/g, ' ').slice(0, 600));
  } else {
    console.log('\n=== 作业 iframe:', target.url().slice(0, 160));
    const info = await target.evaluate(() => {
      const rows = [...document.querySelectorAll('li, .work-list li, .workLi, [class*=work]')].slice(0, 20).map((el) => el.innerText.replace(/\s+/g, ' ').slice(0, 120));
      const links = [...document.querySelectorAll('a')].map((a) => ({ t: (a.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40), h: a.getAttribute('href') || '', oc: a.getAttribute('onclick') || '' })).filter((l) => /work|作业/i.test(l.h + l.oc + l.t)).slice(0, 12);
      return { text: (document.body.innerText || '').replace(/\s+/g, ' ').slice(0, 1500), rows, links };
    });
    console.log('\n--- iframe 文本 ---\n' + info.text);
    console.log('\n--- 候选行 ---');
    for (const r of info.rows) console.log('  ' + r);
    console.log('\n--- 相关链接 ---');
    for (const l of info.links) console.log('  ' + l.t + ' | ' + l.h.slice(0, 120) + ' | ' + l.oc.slice(0, 120));
  }

  const shot = path.join(os.homedir(), '.chaoxing-mcp', 'worklist.png');
  await page.screenshot({ path: shot }).catch(() => {});
  console.log('\n截图: ' + shot);
  await ctx.close();
}

main().catch((e) => {
  console.log('FAIL: ' + String(e.message || e).slice(0, 300));
  process.exitCode = 1;
});
