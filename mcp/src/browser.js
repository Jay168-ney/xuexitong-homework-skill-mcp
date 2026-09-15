/**
 * 浏览器桥：让 MCP 通过真实浏览器完成抓取。
 *
 * 为什么需要它：新版学习通把作业列表/作答页放在 iframe + JS 动态加载里，
 * URL 上的 stuenc/enc 每次刷新都会变（已实测），纯 HTTP 逆向不可靠。
 *
 * Playwright 要求 Node 20+，而 MCP 主进程可能跑在 Node 18 上，
 * 所以这里探测一个可用的 Node（>=20）来启动 tools/browser-task.cjs 子进程。
 * 探测不到时，相关工具会返回明确的修复指引，而不是静默失败。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { redactString } from './safety.js';

const WORKER = fileURLToPath(new URL('../tools/browser-task.cjs', import.meta.url));

function candidateNodes() {
  const list = [];
  if (process.env.CHAOXING_NODE_BIN) list.push(process.env.CHAOXING_NODE_BIN);
  list.push(
    path.join(
      os.homedir(),
      '.cache',
      'codex-runtimes',
      'codex-primary-runtime',
      'dependencies',
      'node',
      'bin',
      process.platform === 'win32' ? 'node.exe' : 'node',
    ),
  );
  list.push(process.execPath);
  list.push(process.platform === 'win32' ? 'node.exe' : 'node');
  return [...new Set(list)];
}

function nodeMajor(bin) {
  return new Promise((resolve) => {
    let out = '';
    let child;
    try {
      child = spawn(bin, ['--version'], { stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      return resolve(null);
    }
    const timer = setTimeout(() => {
      child.kill();
      resolve(null);
    }, 10000);
    child.stdout.on('data', (d) => {
      out += d;
    });
    child.on('error', () => {
      clearTimeout(timer);
      resolve(null);
    });
    child.on('close', () => {
      clearTimeout(timer);
      const m = /v(\d+)\./.exec(out);
      resolve(m ? Number(m[1]) : null);
    });
  });
}

let cachedNode = null;
let probed = false;

export async function findNodeForBrowser() {
  if (probed) return cachedNode;
  probed = true;
  for (const bin of candidateNodes()) {
    if (bin.includes(path.sep) && !fs.existsSync(bin)) continue;
    const major = await nodeMajor(bin);
    if (major && major >= 20) {
      cachedNode = { bin, major };
      return cachedNode;
    }
  }
  cachedNode = null;
  return null;
}

export function browserBridgeHints() {
  return {
    workerScript: WORKER,
    needed: 'Node.js 20+（Playwright 的要求）',
    candidates: candidateNodes(),
    fix: '安装 Node 20+ 后重启 MCP，或把可用的 node 路径写进环境变量 CHAOXING_NODE_BIN',
  };
}

/**
 * 调用浏览器工作进程执行一个只读任务。
 * @param {object} task 形如 { action: 'listHomework', courseId, classId, cpi }
 * @param {number} timeoutMs
 */
export async function runBrowserTask(task, timeoutMs = 120000) {
  const node = await findNodeForBrowser();
  if (!node) {
    const err = new Error(`找不到 Node 20+，无法启动浏览器抓取。${browserBridgeHints().fix}`);
    err.code = 'NO_NODE20';
    throw err;
  }

  return new Promise((resolve, reject) => {
    const child = spawn(node.bin, [WORKER], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env },
    });

    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`浏览器任务超时（${Math.round(timeoutMs / 1000)}s）`));
    }, timeoutMs);

    child.stdout.on('data', (d) => {
      stdout += d;
    });
    child.stderr.on('data', (d) => {
      stderr += d;
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(new Error(`启动浏览器进程失败：${e.message}`));
    });
    child.on('close', () => {
      clearTimeout(timer);
      const line = stdout.trim().split('\n').filter(Boolean).pop();
      if (!line) {
        reject(new Error(`浏览器进程没有输出。${stderr ? `stderr: ${redactString(stderr).slice(0, 300)}` : ''}`));
        return;
      }
      try {
        const parsed = JSON.parse(line);
        if (parsed && parsed.ok === false && !task.allowFailure) {
          const e = new Error(parsed.error || '浏览器任务失败');
          e.browserResult = parsed;
          reject(e);
          return;
        }
        resolve(parsed);
      } catch (e) {
        reject(new Error(`浏览器输出无法解析：${redactString(line).slice(0, 200)}`));
      }
    });

    child.stdin.write(`${JSON.stringify(task)}\n`);
    child.stdin.end();
  });
}

export async function browserStatus() {
  const node = await findNodeForBrowser();
  return {
    available: Boolean(node),
    node: node ? node.bin : null,
    nodeMajor: node ? node.major : null,
    worker: WORKER,
    profile: path.join(os.homedir(), '.chaoxing-mcp', 'edge-profile'),
    loginFile: path.join(os.homedir(), '.chaoxing-mcp', 'browser-login.json'),
  };
}
