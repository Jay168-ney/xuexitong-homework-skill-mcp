/**
 * 本地存储：会话 Cookie 与作业草稿。
 *
 * 硬性约定：
 *  - 只写 HOME 目录内的文件，路径全部由代码常量拼接，不接受外部传入路径。
 *  - 从不删除任何文件。退出登录只是把 session.json 内容清空后覆盖写回。
 *  - 所有写入使用 0600 权限（Windows 上依赖用户目录自身 ACL）。
 */

import fs from 'node:fs';
import path from 'node:path';
import { ANSWERS_DIR, SESSION_PATH, ensureHome } from './config.js';
import { audit } from './safety.js';

export function loadSession() {
  try {
    const raw = fs.readFileSync(SESSION_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.cookies)) {
      return parsed;
    }
  } catch (err) {
    if (err && err.code !== 'ENOENT') {
      process.stderr.write(`[chaoxing-mcp] session.json 读取失败：${err.message}\n`);
    }
  }
  return { cookies: [], savedAt: null, source: null };
}

export function saveSession({ cookies, source }) {
  ensureHome();
  const payload = {
    savedAt: new Date().toISOString(),
    source: source ?? null,
    cookies: cookies.map(([name, value]) => [name, value]),
  };
  fs.writeFileSync(SESSION_PATH, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  audit('session.save', { source: payload.source, cookieCount: payload.cookies.length });
  return SESSION_PATH;
}

export function clearSession() {
  ensureHome();
  const payload = { savedAt: new Date().toISOString(), source: 'cleared', cookies: [] };
  fs.writeFileSync(SESSION_PATH, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  audit('session.clear', {});
  return SESSION_PATH;
}

function answersPath(workId) {
  const safeId = String(workId).replace(/[^0-9a-zA-Z_-]/g, '');
  if (!safeId) throw new Error('workId 非法，无法定位草稿文件');
  return path.join(ANSWERS_DIR, `${safeId}.json`);
}

export function saveDraft(workId, payload) {
  ensureHome();
  fs.mkdirSync(ANSWERS_DIR, { recursive: true, mode: 0o700 });
  const target = answersPath(workId);
  const record = {
    workId: String(workId),
    savedAt: new Date().toISOString(),
    ...payload,
  };
  fs.writeFileSync(target, `${JSON.stringify(record, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  audit('draft.save', { workId: record.workId, answerCount: Array.isArray(payload.answers) ? payload.answers.length : 0 });
  return target;
}

export function loadDraft(workId) {
  try {
    return JSON.parse(fs.readFileSync(answersPath(workId), 'utf8'));
  } catch {
    return null;
  }
}

export function listDrafts() {
  try {
    return fs
      .readdirSync(ANSWERS_DIR)
      .filter((f) => f.endsWith('.json'))
      .map((f) => f.replace(/\.json$/, ''));
  } catch {
    return [];
  }
}
