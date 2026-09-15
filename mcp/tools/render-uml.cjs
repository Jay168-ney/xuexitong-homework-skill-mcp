/**
 * 把类图渲染成图片（不依赖 PlantUML/Graphviz，纯 SVG + 浏览器截图）。
 *
 * 为什么不用 PlantUML：PlantUML 要额外的 jar 和 Graphviz，而作业只需要一张
 * 清晰、要素齐全的类图；用 SVG 精确排版 + 浏览器截图，结果可控且零依赖。
 *
 * 用法：node tools/render-uml.cjs <输出目录>
 * 输出：<输出目录>/uml-classdiagram.svg 与 .png（2 倍分辨率）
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

const FONT = 'Microsoft YaHei, PingFang SC, sans-serif';
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** 画一个类框：标题 + 属性 + 方法，返回框高 */
function classBox({ x, y, w, title, attrs = [], methods = [] }) {
  const lh = 22;
  const headH = 34;
  const pad = 8;
  const h = headH + pad + attrs.length * lh + pad + methods.length * lh + pad;
  const parts = [];
  parts.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="2" fill="#ffffff" stroke="#2b3a55" stroke-width="1.6"/>`);
  parts.push(`<rect x="${x}" y="${y}" width="${w}" height="${headH}" rx="2" fill="#e8eefb" stroke="#2b3a55" stroke-width="1.6"/>`);
  parts.push(
    `<text x="${x + w / 2}" y="${y + headH / 2 + 6}" text-anchor="middle" font-family="${FONT}" font-size="16" font-weight="700" fill="#1b2a44">${esc(title)}</text>`,
  );
  let cy = y + headH + pad + 14;
  for (const a of attrs) {
    parts.push(`<text x="${x + 10}" y="${cy}" font-family="${FONT}" font-size="13" fill="#22304a">${esc(a)}</text>`);
    cy += lh;
  }
  cy += pad - 6;
  parts.push(`<line x1="${x}" y1="${cy - 12}" x2="${x + w}" y2="${cy - 12}" stroke="#2b3a55" stroke-width="1"/>`);
  for (const m of methods) {
    parts.push(`<text x="${x + 10}" y="${cy}" font-family="${FONT}" font-size="13" fill="#22304a">${esc(m)}</text>`);
    cy += lh;
  }
  return { svg: parts.join('\n'), height: h };
}

function line(x1, y1, x2, y2, dash) {
  return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="#2b3a55" stroke-width="1.6"${dash ? ' stroke-dasharray="6 4"' : ''}/>`;
}

function label(x, y, text, anchor = 'middle', weight = '400', size = 13) {
  return `<text x="${x}" y="${y}" text-anchor="${anchor}" font-family="${FONT}" font-size="${size}" font-weight="${weight}" fill="#1b2a44">${esc(text)}</text>`;
}

function buildSvg() {
  const W = 1160;
  const H = 680;
  const out = [];

  const author = classBox({
    x: 40,
    y: 40,
    w: 320,
    title: 'Author 作者',
    attrs: ['- authorId : String', '- name : String', '- nationality : String'],
    methods: ['+ getWorks() : List<Book>'],
  });
  const book = classBox({
    x: 800,
    y: 40,
    w: 320,
    title: 'Book 书',
    attrs: ['- bookId : String', '- isbn : String', '- title : String', '- publisher : String', '- price : double', '- status : BookStatus'],
    methods: ['+ borrow(reader : Reader) : BorrowRecord', '+ returnBook(record) : void', '+ isAvailable() : boolean'],
  });
  const record = classBox({
    x: 800,
    y: 400,
    w: 320,
    title: 'BorrowRecord 借阅记录',
    attrs: ['- recordId : String', '- borrowDate : Date', '- dueDate : Date', '- returnDate : Date'],
    methods: ['+ isOverdue() : boolean', '+ renew() : void', '+ getFine() : double'],
  });
  const reader = classBox({
    x: 40,
    y: 400,
    w: 320,
    title: 'Reader 读者',
    attrs: ['- readerId : String', '- name : String', '- phone : String', '- readerType : String'],
    methods: ['+ borrow(book : Book) : BorrowRecord', '+ returnBook(record : BorrowRecord) : void', '+ getBorrowingRecords() : List<BorrowRecord>'],
  });

  // Author 0..* —— 0..* Book
  out.push(line(360, 130, 800, 130));
  out.push(label(384, 122, '0..*', 'start'));
  out.push(label(776, 122, '0..*', 'end'));
  out.push(label(580, 118, '编写', 'middle', '600'));

  // Book 1 —— 0..* BorrowRecord（竖直）
  out.push(line(1080, 300, 1080, 400));
  out.push(label(1070, 322, '1', 'end'));
  out.push(label(1070, 396, '0..*', 'end'));

  // Reader 1 —— 0..* BorrowRecord
  out.push(line(360, 500, 800, 500));
  out.push(label(384, 492, '1', 'start'));
  out.push(label(776, 492, '0..*', 'end'));
  out.push(label(580, 488, '拥有', 'middle', '600'));

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
<rect width="100%" height="100%" fill="#ffffff"/>
${label(W / 2, 26, '图书借阅系统 类图', 'middle', '700', 16)}
${author.svg}
${book.svg}
${record.svg}
${reader.svg}
${out.join('\n')}
</svg>`;
}

async function main() {
  const outDir = process.argv[2] || '.';
  fs.mkdirSync(outDir, { recursive: true });
  const svg = buildSvg();
  const svgPath = path.join(outDir, 'uml-classdiagram.svg');
  fs.writeFileSync(svgPath, svg, 'utf8');

  const { chromium } = loadPlaywright();
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const page = await browser.newPage({ viewport: { width: 1180, height: 700 }, deviceScaleFactor: 2 });
  await page.setContent(`<body style="margin:0;background:#fff">${svg}</body>`, { waitUntil: 'load' });
  await page.waitForTimeout(500);
  const pngPath = path.join(outDir, 'uml-classdiagram.png');
  await page.locator('svg').screenshot({ path: pngPath });
  await browser.close();

  const size = fs.statSync(pngPath).size;
  process.stdout.write(`SVG: ${svgPath}\nPNG: ${pngPath} (${Math.round(size / 1024)} KB)\n`);
}

main().catch((e) => {
  process.stderr.write(`渲染失败: ${e.message}\n`);
  process.exitCode = 1;
});
