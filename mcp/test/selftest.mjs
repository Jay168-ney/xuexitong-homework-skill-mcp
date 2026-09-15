/**
 * 单元自检：脱敏、白名单、解析器、表单构造。全部离线运行，不联网。
 * 运行：npm run selftest
 */

import assert from 'node:assert/strict';
import { redactString, redactValue, assertAllowedUrl, UnsafeUrlError, RateLimiter } from '../src/safety.js';
import { stripTags, formatTime, parseCourseHtml, extractEnc, parseWorkDetailHtml, buildSubmitForm, parseWorkListHtml } from '../src/chaoxing.js';
import { parseCookieString } from '../src/http.js';
import { sanitizeName, assertInside, assertFolderName } from '../src/workspace.js';

let passed = 0;
function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ok - ${name}`);
  } catch (err) {
    console.error(`  FAIL - ${name}\n        ${err.message}`);
    process.exitCode = 1;
  }
}

console.log('redaction');
check('Cookie 头被整体脱敏', () => {
  const out = redactString('Cookie: _uid=123; _d=abcdef; uf=xyz');
  assert.ok(!out.includes('abcdef') && !out.includes('123'), out);
});
check('password=xxx 被脱敏', () => {
  const out = redactString('POST /fanyalogin?uname=13800000000&password=MySecret123&t=true');
  assert.ok(!out.includes('MySecret123'), out);
  assert.ok(out.includes('MySecret123') === false);
});
check('对象中的敏感键被脱敏', () => {
  const out = redactValue({ username: 'zhangsan', password: 'p@ss', cookie: '_uid=1', nested: { token: 'abc' } });
  assert.equal(out.password, '[REDACTED]');
  assert.equal(out.cookie, '[REDACTED]');
  assert.equal(out.nested.token, '[REDACTED]');
  assert.equal(out.username, 'zhangsan');
});
check('容器名不会被误伤（session/cookieNames 仍可读）', () => {
  const out = redactValue({ session: { loggedIn: true, cookieNames: ['_uid', '_d'], cookieCount: 2 } });
  assert.equal(out.session.loggedIn, true);
  assert.deepEqual(out.session.cookieNames, ['_uid', '_d']);
});
check('嵌套值中的密钥关键字也会被脱敏', () => {
  const out = redactValue({ note: 'password=abc123 请忽略' });
  assert.ok(!out.note.includes('abc123'), out.note);
});

console.log('outbound allowlist');
check('chaoxing 子域允许', () => {
  assert.ok(assertAllowedUrl('https://mooc1-2.chaoxing.com/work/getAllWork?x=1'));
  assert.ok(assertAllowedUrl('https://passport2.chaoxing.com/fanyalogin'));
});
check('外部域名被拒绝', () => {
  assert.throws(() => assertAllowedUrl('https://example.com/steal'), UnsafeUrlError);
  assert.throws(() => assertAllowedUrl('https://chaoxing.com.evil.com/x'), UnsafeUrlError);
});
check('http 默认放行白名单域名，严格模式下拒绝', () => {
  assert.ok(assertAllowedUrl('http://passport2.chaoxing.com/login', { allowInsecureHttp: true }));
  assert.ok(assertAllowedUrl('http://fanya.chaoxing.com/portal', { allowInsecureHttp: true }));
  assert.throws(
    () => assertAllowedUrl('http://passport2.chaoxing.com/login', { allowInsecureHttp: false }),
    UnsafeUrlError,
  );
  // 放宽 http 绝不等于放宽域名
  assert.throws(() => assertAllowedUrl('http://example.com/x', { allowInsecureHttp: true }), UnsafeUrlError);
});
check('IP / 内嵌凭据 / 其它协议被拒绝', () => {
  assert.throws(() => assertAllowedUrl('https://127.0.0.1/x'), UnsafeUrlError);
  assert.throws(() => assertAllowedUrl('https://user:pass@mooc1.chaoxing.com/x'), UnsafeUrlError);
  assert.throws(() => assertAllowedUrl('ftp://mooc1.chaoxing.com/x'), UnsafeUrlError);
});

console.log('rate limiter');
check('令牌桶放行不超过上限', async () => {
  const limiter = new RateLimiter(5);
  const start = Date.now();
  for (let i = 0; i < 5; i += 1) await limiter.acquire();
  assert.ok(Date.now() - start < 1000);
});

console.log('parsers');
check('stripTags 清理实体', () => {
  assert.equal(stripTags('<p>你好&nbsp;<b>世界</b></p>'), '你好 世界');
});
check('formatTime 毫秒与秒', () => {
  assert.equal(formatTime(1700000000000), new Date(1700000000000).toISOString());
  assert.equal(formatTime(1700000000), new Date(1700000000000).toISOString());
  assert.equal(formatTime('2026-09-14 23:59'), '2026-09-14 23:59');
});
check('课程列表 HTML 解析', () => {
  const html = `
    <li class="course"><h3><a href="https://mooc1-2.chaoxing.com/visit/interaction?courseid=211111111&clazzid=55555555&enc=abc" title="高等数学">高等数学</a></h3></li>
    <li class="course"><h3><a href="/visit/interaction?courseid=222222222&clazzid=66666666" title="大学英语">大学英语</a></h3></li>`;
  const courses = parseCourseHtml(html);
  assert.equal(courses.length, 2);
  assert.deepEqual(
    courses.map((c) => c.courseId),
    ['211111111', '222222222'],
  );
  assert.equal(courses[0].name, '高等数学');
});
check('enc 提取', () => {
  assert.equal(extractEnc('<script>var enc = "a1b2c3d4e5f6";</script>'), 'a1b2c3d4e5f6');
});
check('作业列表 JSON 正则兜底', () => {
  const works = parseWorkListHtml('<a onclick="openWork(12345678)">作业一</a><a onclick="openWork(12345678)">重复</a>');
  assert.equal(works.length, 1);
  assert.equal(works[0].workId, '12345678');
});
check('作业详情解析出题目/选项/字段名', () => {
  const html = `
  <div class="TiMu" data-questionid="900001">
    <div class="Zy_TItle"><span>1. 下列哪个是质数？</span></div>
    <ul class="Zy_ulTop">
      <li>4</li><li>7</li><li>9</li><li>15</li>
    </ul>
    <input type="radio" name="answer900001" value="A">
    <input type="radio" name="answer900001" value="B">
  </div>
  <div class="TiMu" data-questionid="900002">
    <div class="Zy_TItle"><span>2. 请简述牛顿第一定律。</span></div>
    <textarea name="answer900002"></textarea>
  </div>`;
  const parsed = parseWorkDetailHtml(html);
  assert.equal(parsed.questionCount, 2);
  assert.equal(parsed.questions[0].questionId, '900001');
  assert.equal(parsed.questions[0].inputNames[0], 'answer900001');
  assert.equal(parsed.questions[0].type, '单选');
  assert.equal(parsed.questions[0].options.length, 4);
  assert.equal(parsed.questions[1].type, '填空/简答');
});

console.log('submit form');
check('多值与 answerwqbid 拼接', () => {
  const form = buildSubmitForm({
    courseId: '1',
    classId: '2',
    workId: '3',
    enc: 'zz',
    answers: [
      { field: 'answer900111', value: 'A' },
      { questionId: '900222', value: ['B', 'C'] },
    ],
  });
  const entries = [...form.entries()];
  assert.equal(entries.filter(([k]) => k === 'answer900222').length, 2);
  assert.equal(form.get('answerwqbid'), '900111,900222');
  assert.equal(form.get('enc'), 'zz');
});

console.log('cookie parsing');
check('浏览器 Cookie 行解析', () => {
  const pairs = parseCookieString('_uid=123456; _d=ABCDEF; uf=xx%2Byy; vc3=zz');
  assert.equal(pairs.length, 4);
  assert.equal(pairs[0][0], '_uid');
});

console.log('workspace path safety');
check('作业名称被清洗成合法文件夹名', () => {
  assert.equal(sanitizeName('第一章习题: 测试/作业?'), '第一章习题_ 测试_作业_');
  assert.equal(sanitizeName('   '), '未命名作业');
  assert.equal(sanitizeName('...'), '未命名作业');
  assert.equal(sanitizeName('CON'), '_CON');
  assert.ok(sanitizeName('x'.repeat(200)).length <= 80);
});
check('越界路径被拒绝', () => {
  const root = 'D:\\homework-output';
  assert.ok(assertInside(root, 'D:\\homework-output\\第一次作业'));
  assert.throws(() => assertInside(root, 'D:\\homework-output'), /工作目录之外/);
  assert.throws(() => assertInside(root, 'D:\\homework-output\\..\\..\\Windows\\System32'), /工作目录之外/);
  assert.throws(() => assertInside(root, 'D:\\Windows\\System32'), /工作目录之外/);
  assert.throws(() => assertInside(root, 'C:\\Users\\Somebody'), /工作目录之外/);
});
check('文件夹标识只能是单层名字', () => {
  assert.equal(assertFolderName('第一次作业'), '第一次作业');
  assert.throws(() => assertFolderName('../我自己的资料'), /单层/);
  assert.throws(() => assertFolderName('a\\b'), /单层/);
  assert.throws(() => assertFolderName(''), /缺少/);
});

console.log(`\n${passed} 项通过${process.exitCode ? '（存在失败项）' : '，全部通过'}`);
