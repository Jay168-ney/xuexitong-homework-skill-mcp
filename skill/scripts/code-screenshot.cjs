/**
 * 把源码渲染成 IDE 风格的截图（等宽字体 + 行号 + 深色主题）。
 *
 * 用途：实验报告常要求"代码截图"。直接截文本文件很难看，用这个渲染成编辑器样式。
 *
 * 用法：
 *   node scripts/code-screenshot.cjs <输出目录> <标题> <文件1>[,<文件名1>] [<文件2>[,<文件名2>] ...]
 * 例：
 *   node scripts/code-screenshot.cjs out "IntelliJ IDEA — bookweb" index.jsp,index.jsp book_list.jsp
 *
 * 参数里 "路径,显示名" 可省略显示名，默认取文件名。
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

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function pageHtml(title, tabName, code) {
  const rows = String(code)
    .split('\n')
    .map((line, i) => `<tr><td class="ln">${i + 1}</td><td class="code">${esc(line) || '&nbsp;'}</td></tr>`)
    .join('');
  return `<!doctype html><meta charset="utf-8"><style>
  body{margin:0;background:#1e1e1e;font-family:Consolas,"Courier New",monospace}
  .bar{background:#323233;color:#ccc;padding:10px 16px;font-size:14px;display:flex;align-items:center;gap:10px}
  .dot{width:12px;height:12px;border-radius:50%;display:inline-block}
  .tab{background:#1e1e1e;color:#fff;padding:6px 16px;border-radius:6px 6px 0 0;font-size:13px;margin-left:6px}
  table{border-collapse:collapse;width:100%;background:#1e1e1e}
  td{vertical-align:top;font-size:15px;line-height:1.55;padding:0 4px;white-space:pre}
  .ln{width:52px;text-align:right;color:#858585;user-select:none;padding-right:14px}
  .code{color:#d4d4d4}
  </style>
  <div class="bar"><span class="dot" style="background:#ff5f56"></span><span class="dot" style="background:#ffbd2e"></span><span class="dot" style="background:#27c93f"></span><span style="margin-left:12px">${esc(title)}</span></div>
  <div class="bar" style="background:#252526;padding:0 12px"><span class="tab">${esc(tabName)}</span></div>
  <table>${rows}</table>`;
}

async function main() {
  const args = process.argv.slice(2);
  const outDir = args[0];
  const title = args[1] || 'IntelliJ IDEA';
  const files = args.slice(2);
  if (!outDir || files.length === 0) {
    throw new Error('用法: node scripts/code-screenshot.cjs <输出目录> <标题> <文件>[,<显示名>] ...');
  }
  fs.mkdirSync(outDir, { recursive: true });

  const { chromium } = loadPlaywright();
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const page = await browser.newPage({ viewport: { width: 1180, height: 800 }, deviceScaleFactor: 2 });

  let n = 0;
  for (const spec of files) {
    const [file, shown] = spec.split(',');
    if (!fs.existsSync(file)) {
      process.stderr.write(`跳过（不存在）: ${file}\n`);
      continue;
    }
    const code = fs.readFileSync(file, 'utf8');
    const name = (shown || path.basename(file)).trim();
    await page.setContent(pageHtml(title, name, code), { waitUntil: 'load' });
    await page.waitForTimeout(300);
    n += 1;
    const out = path.join(outDir, `code-${String(n).padStart(2, '0')}-${path.basename(file).replace(/\.\w+$/, '')}.png`);
    await page.screenshot({ path: out, fullPage: true });
    process.stdout.write(`${out}  (${code.split('\n').length} 行)\n`);
  }
  await browser.close();
}

main().catch((e) => {
  process.stderr.write(`渲染失败: ${e.message}\n`);
  process.exitCode = 1;
});
