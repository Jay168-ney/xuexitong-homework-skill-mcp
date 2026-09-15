/**
 * 读取 .docx / .xlsx / .pptx 里的文字（纯 Node，无需解压软件）。
 *
 * 用途：学习通作业的题目要求经常放在 docx 附件里（如“实验一.docx”），
 * 需要先把文字取出来才能作答。
 *
 * 用法：node tools/read-docx.cjs <文件路径> [最大字符数]
 */

const fs = require('node:fs');
const zlib = require('node:zlib');

/** 解析 ZIP 中央目录，返回 { 文件名 -> 解压后的 Buffer } */
function readZip(file) {
  const buf = fs.readFileSync(file);
  // 从尾部向前找 End of Central Directory (0x06054b50)
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0 && i > buf.length - 66000; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('不是有效的 zip/docx：找不到 EOCD');

  const count = buf.readUInt16LE(eocd + 10);
  let offset = buf.readUInt32LE(eocd + 16);
  const entries = {};

  for (let n = 0; n < count; n += 1) {
    if (buf.readUInt32LE(offset) !== 0x02014b50) break;
    const method = buf.readUInt16LE(offset + 10);
    const compressedSize = buf.readUInt32LE(offset + 20);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const localOffset = buf.readUInt32LE(offset + 42);
    const name = buf.toString('utf8', offset + 46, offset + 46 + nameLen);

    // 本地头：重新取一次长度（中央目录里的 extra 可能不同）
    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const raw = buf.subarray(dataStart, dataStart + compressedSize);

    try {
      entries[name] = method === 0 ? raw : zlib.inflateRawSync(raw);
    } catch {
      /* 跳过无法解压的条目（图片等） */
    }
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

/** 把 OOXML 片段变成纯文本，尽量保留段落和表格结构 */
function xmlToText(xml) {
  return xml
    .replace(/<w:tab[^>]*\/>/g, '\t')
    .replace(/<\/w:p>/g, '\n')
    .replace(/<\/w:tc>/g, '\t')
    .replace(/<\/w:tr>/g, '\n')
    .replace(/<w:br[^>]*\/>/g, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .split('\n')
    .map((l) => l.replace(/[ \t]+$/g, ''))
    .filter((l, i, arr) => l.trim() !== '' || (i > 0 && arr[i - 1].trim() !== ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function main() {
  const file = process.argv[2];
  const limit = Number(process.argv[3] || 12000);
  if (!file) throw new Error('用法: node tools/read-docx.cjs <文件路径> [最大字符数]');
  const entries = readZip(file);

  // --images <目录>：把 docx 内嵌的图片导出，便于查看“示例代码/预期效果”这类以图片给出的要求
  const imgIdx = process.argv.indexOf('--images');
  if (imgIdx > 0) {
    const outDir = process.argv[imgIdx + 1];
    if (!outDir) throw new Error('--images 后面要跟输出目录');
    fs.mkdirSync(outDir, { recursive: true });
    const media = Object.keys(entries).filter((n) => /^word\/media\//.test(n));
    for (const name of media) {
      const out = `${outDir}/${name.split('/').pop()}`;
      fs.writeFileSync(out, entries[name]);
      process.stderr.write(`[read-docx] 导出图片 ${out} (${entries[name].length} bytes)\n`);
    }
    process.stderr.write(`[read-docx] 共导出 ${media.length} 张图片\n`);
  }

  const targets = Object.keys(entries).filter(
    (n) => /^word\/document\.xml$/.test(n) || /^ppt\/slides\/slide\d+\.xml$/.test(n) || /^xl\/sharedStrings\.xml$/.test(n),
  );
  if (!targets.length) throw new Error('这个文件里没有找到文档正文（可能不是 docx/xlsx/pptx）');

  const parts = [];
  for (const name of targets.sort()) {
    parts.push(`--- ${name} ---`);
    parts.push(xmlToText(entries[name].toString('utf8')));
  }
  const text = parts.join('\n');
  process.stdout.write(`${text.slice(0, limit)}\n`);
  process.stderr.write(`[read-docx] 共 ${text.length} 字符，已输出前 ${Math.min(limit, text.length)} 字符\n`);
}

main();
