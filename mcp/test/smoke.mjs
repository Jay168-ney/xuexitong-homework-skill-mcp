/**
 * 端到端 smoke test：以真实 stdio 客户端身份连上 MCP，列出工具并调用只读工具。
 * 不涉及任何真实账号，只验证协议、schema 与安全边界是否工作。
 *
 * 运行：npm run smoke
 */

import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const sandboxHome = fs.mkdtempSync(path.join(os.tmpdir(), 'chaoxing-mcp-smoke-'));
const sandboxWork = fs.mkdtempSync(path.join(os.tmpdir(), 'chaoxing-mcp-work-'));

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [fileURLToPath(new URL('../src/index.js', import.meta.url))],
  env: {
    ...process.env,
    CHAOXING_MCP_HOME: sandboxHome,
    CHAOXING_WORK_DIR: sandboxWork,
    CHAOXING_AUDIT_LOG: 'true',
  },
  stderr: 'pipe',
});

const client = new Client({ name: 'smoke-test', version: '1.0.0' });
await client.connect(transport);

const { tools } = await client.listTools();
const names = tools.map((t) => t.name).sort();
console.log('tools:', names.join(', '));

const expected = [
  'cx_debug_fetch',
  'cx_get_homework',
  'cx_homework_cleanup',
  'cx_homework_workspace',
  'cx_list_courses',
  'cx_list_homework',
  'cx_login_cookie',
  'cx_login_password',
  'cx_logout',
  'cx_save_answers',
  'cx_status',
  'cx_submit_homework',
  'cx_workspace_info',
  'cx_write_homework_file',
];
assert.deepEqual(names, expected, '工具集合与预期不一致');

// 断言：不存在任何文件系统/命令执行类工具
for (const t of tools) {
  assert.ok(
    !/(delete|remove|write_file|read_file|exec|shell|bash|powershell|rmdir|unlink|mv|cp)/i.test(t.name),
    `出现了不该存在的工具：${t.name}`,
  );
}

const status = await client.callTool({ name: 'cx_status', arguments: {} });
const statusJson = JSON.parse(status.content[0].text);
console.log('readonlyMode:', statusJson.config.readonlyMode);
assert.equal(statusJson.config.readonlyMode, true, '默认必须是只读模式');
assert.equal(statusJson.session.loggedIn, false);

// 只读模式下提交必须被拒绝
const submit = await client.callTool({
  name: 'cx_submit_homework',
  arguments: {
    courseId: '1',
    classId: '2',
    workId: '3',
    answers: [{ questionId: '3', value: 'A' }],
    dryRun: false,
    confirm: '3',
  },
});
const submitJson = JSON.parse(submit.content[0].text);
assert.equal(submitJson.ok, false, '只读模式下必须拒绝提交');
assert.match(submitJson.error, /只读模式/);

// confirm 不匹配也必须拒绝
const badConfirm = await client.callTool({
  name: 'cx_submit_homework',
  arguments: {
    courseId: '1',
    classId: '2',
    workId: '3',
    answers: [{ questionId: '3', value: 'A' }],
    dryRun: false,
    confirm: 'nope',
  },
});
assert.match(JSON.parse(badConfirm.content[0].text).error, /只读模式|confirm/);

// 出站白名单：非 chaoxing 域名必须被拒绝
const blocked = await client.callTool({
  name: 'cx_debug_fetch',
  arguments: { path: 'https://example.com/steal', maxChars: 200 },
});
const blockedJson = JSON.parse(blocked.content[0].text);
assert.equal(blockedJson.ok, false);
assert.match(blockedJson.error, /白名单/);

// dryRun 必须真的不提交，且能把字段拼出来
const dry = await client.callTool({
  name: 'cx_submit_homework',
  arguments: {
    courseId: '1',
    classId: '2',
    workId: '3',
    answers: [
      { field: 'answer900111', value: 'A' },
      { questionId: '900222', value: ['B', 'C'] },
    ],
    dryRun: true,
    confirm: 'preview',
    useBrowser: false,
  },
});
const dryJson = JSON.parse(dry.content[0].text);
assert.equal(dryJson.mode.startsWith('dryRun'), true);
assert.ok(dryJson.fields.some((f) => f.field === 'answer900111' && f.value === 'A'));
assert.equal(dryJson.fields.filter((f) => f.field === 'answer900222').length, 2);
assert.equal(dryJson.fields.find((f) => f.field === 'answerwqbid').value, '900111,900222');

// 登录工具不得把 cookie 明文回显
const login = await client.callTool({
  name: 'cx_login_cookie',
  arguments: { cookie: '_uid=1234567890; _d=SECRETVALUE; uf=SECRETUF', verify: false },
});
const loginJson = JSON.parse(login.content[0].text);
assert.equal(loginJson.cookieNames.includes('_uid'), true);
assert.equal(JSON.stringify(loginJson).includes('SECRETVALUE'), false, 'cookie 明文泄露了');
assert.equal(JSON.stringify(loginJson).includes('SECRETUF'), false, 'cookie 明文泄露了');

// session.json 只写在沙箱 HOME 里
assert.ok(fs.existsSync(path.join(sandboxHome, 'session.json')));

/* ---------------------------------------------- 作业工作区：写入 / 清理 / 越界 */

// 先放一个“用户原有的”文件夹和文件，稍后验证清理完全不会碰它
const userDir = path.join(sandboxWork, '我自己的资料');
fs.mkdirSync(userDir, { recursive: true });
fs.writeFileSync(path.join(userDir, '绝对不要删我.txt'), 'precious');
fs.writeFileSync(path.join(sandboxWork, '散落文件.txt'), 'loose');

const ws = await client.callTool({
  name: 'cx_homework_workspace',
  arguments: { title: '第一章习题: 测试/作业?', workId: '900001', deadline: '2026-09-20 23:59' },
});
const wsJson = JSON.parse(ws.content[0].text);
assert.equal(wsJson.ok, true);
assert.equal(wsJson.folderName.includes('/'), false, '文件夹名里残留了非法字符');
assert.equal(wsJson.folderName.includes(':'), false);
assert.ok(fs.existsSync(path.join(wsJson.path, '作业信息.md')), '没有生成作业信息备注');
const folder = wsJson.folderName;

// 写一个正式产物 + 两个临时文件
const mainFile = await client.callTool({
  name: 'cx_write_homework_file',
  arguments: { folder, file: '答案.md', content: '# 答案\n1. B\n', keep: true, note: '最终答案' },
});
assert.equal(JSON.parse(mainFile.content[0].text).keep, true);
for (const f of ['草稿/过程.md', 'tmp/中间结果.json']) {
  const r = await client.callTool({
    name: 'cx_write_homework_file',
    arguments: { folder, file: f, content: 'temp', keep: false, note: '临时文件' },
  });
  assert.equal(JSON.parse(r.content[0].text).ok, true);
}

// 越界与危险路径必须被拒
for (const bad of [
  '../逃逸.txt',
  'C:\\Windows\\evil.txt',
  '/etc/passwd',
  '.mcp-manifest.json',
  '非法:文件名.txt',
  '带问号?.txt',
  '带星号*.txt',
  'CON',
]) {
  const r = await client.callTool({
    name: 'cx_write_homework_file',
    arguments: { folder, file: bad, content: 'x', overwrite: true },
  });
  assert.equal(JSON.parse(r.content[0].text).ok, false, `危险路径居然被接受了：${bad}`);
}
// 越界的 folder 名同样拒绝
const badFolder = await client.callTool({
  name: 'cx_write_homework_file',
  arguments: { folder: '../我自己的资料', file: 'x.txt', content: 'x' },
});
assert.equal(JSON.parse(badFolder.content[0].text).ok, false);
// 不允许操作未登记的文件夹
const foreign = await client.callTool({ name: 'cx_homework_cleanup', arguments: { folder: '我自己的资料' } });
assert.equal(JSON.parse(foreign.content[0].text).ok, false, '竟然允许操作未登记的文件夹');

// 清理：dryRun 只列清单
const cleanDry = await client.callTool({ name: 'cx_homework_cleanup', arguments: { folder, dryRun: true } });
const cleanDryJson = JSON.parse(cleanDry.content[0].text);
assert.equal(cleanDryJson.toRemove.length, 2, `dryRun 应列出 2 个临时文件，实际 ${cleanDryJson.toRemove.length}`);
assert.equal(cleanDryJson.willKeep.length, 2, '应保留 作业信息.md + 答案.md');
assert.ok(fs.existsSync(path.join(sandboxWork, folder, '草稿', '过程.md')), 'dryRun 竟然动了文件');

// 缺 confirm / confirmFolder 不一致都要拒绝
const noConfirm = await client.callTool({ name: 'cx_homework_cleanup', arguments: { folder, dryRun: false } });
assert.equal(JSON.parse(noConfirm.content[0].text).ok, false);
const wrongName = await client.callTool({
  name: 'cx_homework_cleanup',
  arguments: { folder, dryRun: false, confirm: true, confirmFolder: '随便写的名字' },
});
assert.equal(JSON.parse(wrongName.content[0].text).ok, false);

// 真正清理（quarantine，可恢复）
const cleanup = await client.callTool({
  name: 'cx_homework_cleanup',
  arguments: { folder, dryRun: false, confirm: true, confirmFolder: folder, mode: 'quarantine' },
});
const cleanupJson = JSON.parse(cleanup.content[0].text);
assert.equal(cleanupJson.ok, true);
assert.equal(cleanupJson.removedCount, 2);
assert.equal(fs.existsSync(path.join(sandboxWork, folder, '草稿', '过程.md')), false, '临时文件没被移走');
assert.equal(fs.existsSync(path.join(sandboxWork, folder, 'tmp', '中间结果.json')), false);
assert.ok(fs.existsSync(path.join(sandboxWork, folder, '答案.md')), '正式产物被误删了');
assert.ok(fs.existsSync(path.join(sandboxWork, folder, '作业信息.md')), '备注文件被误删了');
assert.ok(fs.existsSync(path.join(sandboxWork, folder, '.trash')), '回收目录不存在，无法恢复');
// 空目录应被收尾清掉
assert.equal(fs.existsSync(path.join(sandboxWork, folder, '草稿')), false, '空的子目录没被收尾');
assert.equal(fs.existsSync(path.join(sandboxWork, folder, 'tmp')), false, '空的子目录没被收尾');
// 但非空目录绝不能被误删：.trash 里有刚移进去的文件
assert.equal(cleanupJson.prunedEmptyDirs.includes('.trash'), false, '竟然动了 .trash');

// 用户原有文件与未登记文件必须纹丝不动
assert.ok(fs.existsSync(path.join(userDir, '绝对不要删我.txt')), '用户原有文件被删了！');
assert.equal(fs.readFileSync(path.join(userDir, '绝对不要删我.txt'), 'utf8'), 'precious');
assert.ok(fs.existsSync(path.join(sandboxWork, '散落文件.txt')), '未登记的外部文件被删了！');

// 总览：应能区分托管 / 未托管文件夹
const overview = JSON.parse((await client.callTool({ name: 'cx_workspace_info', arguments: {} })).content[0].text);
const managed = overview.folders.find((f) => f.folder === folder);
const unmanaged = overview.folders.find((f) => f.folder === '我自己的资料');
assert.equal(managed.managed, true);
assert.equal(managed.removable, 0, '清理后不应再有可清理项');
assert.equal(managed.keep, 2);
assert.equal(unmanaged.managed, false, '用户文件夹不该被当作托管工作区');

await client.close();
fs.rmSync(sandboxHome, { recursive: true, force: true });
fs.rmSync(sandboxWork, { recursive: true, force: true });
console.log('SMOKE OK');
