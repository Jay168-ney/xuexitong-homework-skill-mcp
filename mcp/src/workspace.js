/**
 * 作业工作区：产物落盘 + 受限清理。
 *
 * 这个模块是唯一会写/动文件的地方，规则全部写死在代码里：
 *
 *  1. 只能在 workDir（默认 D:\homework-output）之内操作，任何越界路径直接抛错。
 *  2. 删除能力只作用于「本 MCP 自己创建、且登记在 .mcp-manifest.json 里」的文件。
 *     你原有的文件、别人创建的文件、没有登记的文件，代码层面根本没有删除入口。
 *  3. 清理默认只列出清单（dryRun），真正执行需要 confirm=true 且 confirmFolder 与文件夹名完全一致。
 *  4. 默认 mode=quarantine：把待清理文件移到该作业文件夹下的 .trash\<时间戳>\，可恢复；
 *     只有显式传 mode='delete' 才永久删除，且仍然是「一次只删一个已知文件」，没有递归删除。
 *  5. 清单文件本身永不删除。
 */

import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from './config.js';
import { audit, redactString } from './safety.js';

const MANIFEST_NAME = '.mcp-manifest.json';
const INFO_NAME = '作业信息.md';
const TRASH_NAME = '.trash';
const INVALID_FILENAME_CHARS_G = /[<>:"/\\|?*\u0000-\u001f]/g;
// 注意：带 g 标志的正则用 .test() 会保留 lastIndex，多文件连续校验时会偶发漏判，
// 所以校验用途必须用非全局版本。
const INVALID_FILENAME_CHARS = /[<>:"/\\|?*\u0000-\u001f]/;
const RESERVED_NAMES = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

export function workRoot() {
  return path.resolve(loadConfig().workDir);
}

/** 把作业名称变成安全的 Windows 文件夹名。 */
export function sanitizeName(input, fallback = '未命名作业') {
  let out = String(input ?? '')
    .replace(INVALID_FILENAME_CHARS_G, '_')
    .replace(/\s+/g, ' ')
    .trim();
  out = out.replace(/[. ]+$/g, '');
  if (!out) out = fallback;
  if (RESERVED_NAMES.test(out)) out = `_${out}`;
  if (out.length > 80) out = out.slice(0, 80).trim();
  return out;
}

/** 目标必须严格位于 root 之内（不允许 root 本身，不允许 .. 逃逸）。 */
export function assertInside(root, target) {
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.resolve(target);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`拒绝操作工作目录之外的路径：${resolvedTarget}`);
  }
  return resolvedTarget;
}

/** 文件夹标识只允许单层名字，杜绝 "../" 之类的东西。 */
export function assertFolderName(folder) {
  const name = String(folder ?? '').trim();
  if (!name) throw new Error('缺少作业文件夹名');
  if (name.includes('/') || name.includes('\\') || name.includes('..')) {
    throw new Error(`作业文件夹名只能是单层目录名：${name}`);
  }
  return name;
}

function manifestPath(dir) {
  return path.join(dir, MANIFEST_NAME);
}

export function readManifest(dir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath(dir), 'utf8'));
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.files)) return parsed;
  } catch {
    /* 没有清单 = 不是本 MCP 创建的工作区 */
  }
  return null;
}

function writeManifest(dir, manifest) {
  manifest.updatedAt = new Date().toISOString();
  fs.writeFileSync(manifestPath(dir), `${JSON.stringify(manifest, null, 2)}\n`, { encoding: 'utf8' });
}

/** 重新读取并在缺项时抛错，确保只有本 MCP 建过的工作区能被继续操作。 */
export function requireFolder(folder) {
  const cfg = loadConfig();
  if (!cfg.allowFileWrite) throw new Error('allowFileWrite=false，已禁用文件写入');
  const root = path.resolve(cfg.workDir);
  const name = assertFolderName(folder);
  const dir = assertInside(root, path.join(root, name));
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    throw new Error(`作业文件夹不存在：${dir}`);
  }
  const manifest = readManifest(dir);
  if (!manifest) {
    throw new Error(
      `该文件夹不是本 MCP 创建的工作区（缺少 ${MANIFEST_NAME}）：${dir}。` +
        '为避免误动你已有的文件，这里拒绝继续操作。请先用 cx_homework_workspace 创建作业工作区。',
    );
  }
  return { root, dir, name, manifest };
}

/**
 * 创建（或复用）一次作业的工作区。
 * 文件夹名就是作业名称，并在里面写一份“作业信息.md”作为备注。
 */
export function createHomeworkWorkspace({ title, workId, courseId, classId, deadline, status, note }) {
  const cfg = loadConfig();
  if (!cfg.allowFileWrite) throw new Error('allowFileWrite=false，已禁用文件写入');
  const root = path.resolve(cfg.workDir);
  fs.mkdirSync(root, { recursive: true });

  const base = sanitizeName(title, workId ? `作业_${String(workId)}` : '未命名作业');
  let name = base;
  let dir = assertInside(root, path.join(root, name));

  // 同名文件夹若属于另一次作业（workId 不同），加后缀区分，绝不覆盖已有内容。
  if (fs.existsSync(dir)) {
    const existing = readManifest(dir);
    if (existing?.workId && workId && String(existing.workId) !== String(workId)) {
      name = `${sanitizeName(String(workId))}_${base}`;
      dir = assertInside(root, path.join(root, name));
    }
  }

  fs.mkdirSync(dir, { recursive: true });
  let manifest = readManifest(dir);
  const created = !manifest;
  if (!manifest) {
    manifest = {
      version: 1,
      createdBy: 'chaoxing-mcp',
      createdAt: new Date().toISOString(),
      title: title ?? null,
      workId: workId ? String(workId) : null,
      courseId: courseId ? String(courseId) : null,
      classId: classId ? String(classId) : null,
      files: [],
      history: [],
    };
  }
  if (deadline) manifest.deadline = String(deadline);
  if (status) manifest.status = String(status);
  writeManifest(dir, manifest);

  const info = [
    `# ${title ?? name}`,
    '',
    `- 作业名称：${title ?? name}`,
    `- 作业 ID：${workId ?? '未提供'}`,
    `- 课程 ID：${courseId ?? '未提供'}`,
    `- 班级 ID：${classId ?? '未提供'}`,
    `- 截止时间：${deadline ?? '未知'}`,
    `- 提交状态：${status ?? '未知'}`,
    `- 归档时间：${new Date().toLocaleString('zh-CN')}`,
    note ? `- 备注：${note}` : null,
    '',
    '> 本文件夹由 chaoxing-mcp 创建。清理工具只会删除清单中标记为临时（keep=false）的文件。',
    '',
  ]
    .filter((line) => line !== null)
    .join('\n');

  writeFileInto(dir, manifest, {
    file: INFO_NAME,
    content: info,
    keep: true,
    overwrite: true,
    note: '作业信息备注',
  });

  audit('workspace.create', { folder: name, workId: String(workId ?? ''), created });
  return { root, dir, name, manifest, created };
}

/** 内部写文件：校验路径、拒绝越界、登记清单。 */
function writeFileInto(dir, manifest, { file, content, keep, overwrite, note, encoding = 'utf8' }) {
  const rel = String(file ?? '').replace(/\\/g, '/').trim();
  if (!rel) throw new Error('缺少文件名');
  if (path.isAbsolute(rel) || /^[A-Za-z]:/.test(rel)) throw new Error(`文件名不允许是绝对路径：${rel}`);

  const segments = rel.split('/').filter((s) => s !== '' && s !== '.');
  if (segments.length === 0) throw new Error('文件名无效');
  if (segments.some((s) => s === '..')) throw new Error(`文件名不允许包含 ..：${rel}`);
  if (segments.some((s) => INVALID_FILENAME_CHARS.test(s))) throw new Error(`文件名含非法字符：${rel}`);
  if (segments.some((s) => RESERVED_NAMES.test(s))) throw new Error(`文件名是 Windows 保留名：${rel}`);
  if (path.basename(rel) === MANIFEST_NAME) throw new Error('不能手写清单文件');

  const target = assertInside(dir, path.join(dir, ...segments));
  const exists = fs.existsSync(target);
  if (exists && !overwrite) {
    throw new Error(`文件已存在，未覆盖（如需覆盖请传 overwrite=true）：${target}`);
  }

  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, { encoding });

  const relPath = segments.join('/');
  const entry = {
    path: relPath,
    bytes: fs.statSync(target).size,
    keep: keep !== false, // 默认保留，只有显式 keep=false 才会进入可清理列表
    note: note ?? null,
    writtenAt: new Date().toISOString(),
  };
  const idx = manifest.files.findIndex((f) => f.path === relPath);
  if (idx >= 0) manifest.files[idx] = { ...manifest.files[idx], ...entry };
  else manifest.files.push(entry);
  writeManifest(dir, manifest);

  audit('workspace.write', { folder: path.basename(dir), file: relPath, bytes: entry.bytes, keep: entry.keep });
  return { absolutePath: target, relPath, bytes: entry.bytes, keep: entry.keep, overwritten: exists };
}

export function writeHomeworkFile({ folder, file, content, keep, overwrite, note, encoding }) {
  const { dir, manifest, name } = requireFolder(folder);
  const result = writeFileInto(dir, manifest, { file, content, keep, overwrite, note, encoding });
  return { folder: name, dir, ...result };
}

/* ---------------------------------------------------------------- 清理 */

function classify(dir, manifest) {
  const keep = [];
  const removable = [];
  const missing = [];

  for (const entry of manifest.files) {
    const abs = assertInside(dir, path.join(dir, ...String(entry.path).split('/')));
    const exists = fs.existsSync(abs);
    const item = { file: entry.path, bytes: entry.bytes ?? null, keep: entry.keep !== false, note: entry.note ?? null, writtenAt: entry.writtenAt ?? null };
    if (!exists) missing.push(item);
    else if (item.keep) keep.push(item);
    else removable.push({ ...item, absolutePath: abs });
  }
  return { keep, removable, missing };
}

/**
 * 收尾：清掉因为文件被移走而变空的子目录。
 *
 * 这里是唯一会调用 rmdir 的地方，安全性来自 rmdir 本身的语义：
 * 对非空目录必然失败。也就是说，**结构上不可能删到任何数据**。
 * 同时只处理作业文件夹内部的子目录，绝不碰作业文件夹本身、也绝不碰 .trash。
 */
function pruneEmptyDirs(dir) {
  const pruned = [];
  const walk = (current) => {
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name === TRASH_NAME) continue;
      const full = path.join(current, entry.name);
      walk(full);
      try {
        if (fs.readdirSync(full).length === 0) {
          fs.rmdirSync(full);
          pruned.push(path.relative(dir, full).replace(/\\/g, '/'));
        }
      } catch {
        /* 非空或没权限，保持原样 */
      }
    }
  };
  walk(dir);
  return pruned;
}

/** 只列清单，不动任何文件。 */
export function inspectHomeworkFolder(folder) {
  const { dir, manifest, name, root } = requireFolder(folder);
  const { keep, removable, missing } = classify(dir, manifest);
  const trashDir = path.join(dir, TRASH_NAME);
  let quarantined = [];
  try {
    quarantined = fs
      .readdirSync(trashDir)
      .filter((f) => fs.statSync(path.join(trashDir, f)).isDirectory())
      .map((batch) => {
        const batchDir = path.join(trashDir, batch);
        const files = [];
        const walk = (d) => {
          for (const e of fs.readdirSync(d, { withFileTypes: true })) {
            const full = path.join(d, e.name);
            if (e.isDirectory()) walk(full);
            else files.push({ file: path.relative(trashDir, full).replace(/\\/g, '/'), bytes: fs.statSync(full).size });
          }
        };
        walk(batchDir);
        return { batch, files };
      });
  } catch {
    /* 没有回收站目录就是还没清理过 */
  }
  return { root, folder: name, dir, manifest, keep, removable, missing, quarantined };
}

/**
 * 清理：只针对清单里 keep=false 的文件。
 * 默认 dryRun 只列清单；执行需要 confirm=true + confirmFolder 完全一致。
 */
export function cleanupHomeworkFiles({ folder, mode = 'quarantine', confirm, confirmFolder, paths, dryRun = true }) {
  const { dir, manifest, name, root } = requireFolder(folder);
  const { keep, removable, missing } = classify(dir, manifest);

  const selected = Array.isArray(paths) && paths.length > 0 ? removable.filter((r) => paths.includes(r.file)) : removable;
  const notFound = Array.isArray(paths) && paths.length > 0 ? paths.filter((p) => !removable.some((r) => r.file === p)) : [];

  const plan = {
    folder: name,
    dir,
    root,
    mode,
    candidates: selected.map((r) => ({ file: r.file, bytes: r.bytes, note: r.note })),
    willKeep: keep.map((k) => ({ file: k.file, bytes: k.bytes, note: k.note })),
    missing: missing.map((m) => ({ file: m.file, note: m.note })),
    requestedButNotRemovable: notFound,
  };

  if (dryRun) {
    audit('workspace.cleanup.dryrun', { folder: name, candidates: plan.candidates.length });
    return { ...plan, executed: false, result: null };
  }
  if (confirm !== true) throw new Error('真正清理需要 confirm=true');
  if (String(confirmFolder ?? '') !== name) {
    throw new Error(`confirmFolder 必须与作业文件夹名完全一致（期望 "${name}"）`);
  }
  if (!['quarantine', 'delete'].includes(mode)) throw new Error(`mode 只能是 quarantine 或 delete，收到 ${mode}`);

  const batch = new Date().toISOString().replace(/[:.]/g, '-');
  const trashDir = path.join(dir, TRASH_NAME, batch);
  const removed = [];
  const failed = [];

  for (const item of selected) {
    const abs = assertInside(dir, item.absolutePath);
    try {
      // 再确认一次：只处理常规文件，目录一律不碰
      const st = fs.lstatSync(abs);
      if (!st.isFile()) {
        failed.push({ file: item.file, reason: '不是常规文件，已跳过' });
        continue;
      }

      if (mode === 'quarantine') {
        const destRel = item.file.split('/').filter(Boolean);
        const dest = assertInside(dir, path.join(trashDir, ...destRel));
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.renameSync(abs, dest);
        removed.push({ file: item.file, bytes: item.bytes, movedTo: path.relative(dir, dest).replace(/\\/g, '/') });
      } else {
        fs.rmSync(abs, { force: false }); // 单文件删除，非递归
        removed.push({ file: item.file, bytes: item.bytes, movedTo: null });
      }
      manifest.history.push({
        file: item.file,
        action: mode,
        at: new Date().toISOString(),
        bytes: item.bytes,
      });
    } catch (err) {
      failed.push({ file: item.file, reason: redactString(err.message) });
    }
  }

  const removedSet = new Set(removed.map((r) => r.file));
  manifest.files = manifest.files.filter((f) => !(removedSet.has(f.path) && f.keep === false));
  const prunedEmptyDirs = pruneEmptyDirs(dir);
  writeManifest(dir, manifest);

  audit('workspace.cleanup', {
    folder: name,
    mode,
    removed: removed.length,
    failed: failed.length,
    prunedEmptyDirs: prunedEmptyDirs.length,
  });
  return {
    ...plan,
    executed: true,
    result: {
      mode,
      removedCount: removed.length,
      removed,
      failed,
      prunedEmptyDirs,
      trashDir: mode === 'quarantine' ? path.relative(dir, trashDir).replace(/\\/g, '/') : null,
      note:
        mode === 'quarantine'
          ? '文件已移入 .trash 回收目录，可恢复；确认不需要后你可以自己删除该目录。'
          : '文件已永久删除（仅限清单中 keep=false 的临时文件）。',
    },
  };
}

/** 工作区总览：让模型/用户随时审核“到底有哪些文件、哪些可清理”。 */
export function workspaceOverview() {
  const cfg = loadConfig();
  const root = path.resolve(cfg.workDir);
  const result = { workDir: root, allowFileWrite: cfg.allowFileWrite, exists: fs.existsSync(root), folders: [] };
  if (!result.exists) return result;

  for (const dirent of fs.readdirSync(root, { withFileTypes: true })) {
    if (!dirent.isDirectory()) {
      result.folders.push({ folder: dirent.name, managed: false, kind: 'loose-file' });
      continue;
    }
    const dir = path.join(root, dirent.name);
    const manifest = readManifest(dir);
    if (!manifest) {
      let count = 0;
      const walk = (d) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          if (e.isDirectory()) walk(path.join(d, e.name));
          else count += 1;
        }
      };
      try {
        walk(dir);
      } catch {
        /* ignore */
      }
      result.folders.push({
        folder: dirent.name,
        managed: false,
        fileCount: count,
        note: '不是本 MCP 创建的工作区，清理工具永远不会碰它',
      });
      continue;
    }
    let stats = { keep: 0, keepBytes: 0, removable: 0, removableBytes: 0, missing: 0 };
    try {
      const c = classify(dir, manifest);
      stats = {
        keep: c.keep.length,
        keepBytes: c.keep.reduce((a, b) => a + (b.bytes ?? 0), 0),
        removable: c.removable.length,
        removableBytes: c.removable.reduce((a, b) => a + (b.bytes ?? 0), 0),
        missing: c.missing.length,
      };
    } catch (err) {
      stats = { error: redactString(err.message) };
    }
    result.folders.push({
      folder: dirent.name,
      managed: true,
      title: manifest.title ?? dirent.name,
      workId: manifest.workId ?? null,
      createdAt: manifest.createdAt ?? null,
      ...stats,
    });
  }
  return result;
}
