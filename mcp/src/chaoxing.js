/**
 * Chaoxing (xuexitong) API layer.
 *
 * 边界说明：
 *  - 使用公开可观察到的 web 接口，不同学校/版本可能有差异，因此所有解析器
 *    都是“容错 + 附带原始片段”，解析不出来时不会瞎猜，而是建议用 cx_debug_fetch 核对。
 *  - 没有任何删除操作，也不读写受管目录之外的任何文件。
 *  - 所有出站请求都走 HttpClient，只能到 chaoxing.com 白名单域名。
 */

import { HttpClient } from './http.js';
import { audit, redactString } from './safety.js';

export const HOSTS = {
  passport: 'https://passport2.chaoxing.com',
  mooc2: 'https://mooc2-ans.chaoxing.com',
  mooc1: 'https://mooc1.chaoxing.com',
  mooc12: 'https://mooc1-2.chaoxing.com',
  i: 'https://i.chaoxing.com',
  mobile: 'https://mobilelearn.chaoxing.com',
};

/** 提交作业的候选接口（按顺序尝试，成功即停）。 */
export const SUBMIT_ENDPOINTS = [
  // 实测（2026-09）新版作答页的真实表单 action 落在这个路径下，且必须带上页面里的 token
  `${HOSTS.mooc1}/mooc-ans/work/addStudentWorkNewWeb`,
  `${HOSTS.mooc12}/work/addStudentWorkNew`,
  `${HOSTS.mooc12}/work/addStudentWorkNewWeb`,
  `${HOSTS.mooc1}/work/addStudentWorkNew`,
];

const ENTITIES = {
  '&nbsp;': ' ',
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&ldquo;': '“',
  '&rdquo;': '”',
  '&hellip;': '…',
};

export function stripTags(html) {
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&nbsp;|&amp;|&lt;|&gt;|&quot;|&#39;|&ldquo;|&rdquo;|&hellip;/gi, (m) => ENTITIES[m] ?? m)
    .replace(/\s+/g, ' ')
    .trim();
}

export function formatTime(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'number' || /^\d{10,13}$/.test(String(value))) {
    const n = Number(value);
    const ms = String(value).length <= 10 ? n * 1000 : n;
    const d = new Date(ms);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  return String(value);
}

export function createClient(session) {
  return new HttpClient({ cookies: session?.cookies ?? [] });
}

/* ------------------------------------------------------------------ 登录 */

/**
 * 账号密码登录。密码只在本进程内存中使用，绝不落盘、绝不写日志。
 * 部分学校/风控策略下此接口会失败，此时请改用 cx_login_cookie。
 */
export async function loginWithPassword(http, { username, password }) {
  const params = {
    fid: '-1',
    uname: username,
    password,
    refer: HOSTS.i,
    t: 'true',
    forbidotherlogin: '0',
    validate: '',
    doubleFactorLogin: '0',
    independentId: '0',
  };

  const attempts = [];

  const postRes = await http.post(`${HOSTS.passport}/fanyalogin`, params, {
    headers: { referer: `${HOSTS.passport}/` },
  });
  const postJson = HttpClient.tryJson(postRes.text);
  attempts.push({
    via: 'POST /fanyalogin',
    status: postRes.status,
    body: postJson ?? redactString(postRes.text).slice(0, 300),
  });
  if (postJson?.status === true) {
    return { ok: true, via: 'POST /fanyalogin', message: postJson.msg ?? '登录成功' };
  }
  // POST 已经返回结构化结果（例如 {"status":false,"msg2":"用户名或密码错误"}）时，
  // 说明接口本身是好的，问题在凭据/风控，不必再发多余请求。
  if (postJson && typeof postJson === 'object' && postJson.status !== undefined) {
    return {
      ok: false,
      message: postJson.msg ?? postJson.msg2 ?? '账号密码登录失败',
      attempts,
      hint: /验证码|二次|手机|安全/.test(String(postJson.msg2 ?? postJson.msg ?? ''))
        ? '该校要求验证码/二次验证，请改用浏览器 Cookie 登录：cx_login_cookie'
        : '确认账号密码正确；若确定无误仍失败，请改用 cx_login_cookie',
    };
  }

  const qs = new URLSearchParams(params).toString();
  const getRes = await http.get(`${HOSTS.passport}/fanyalogin?${qs}`, {
    headers: { referer: `${HOSTS.passport}/` },
  });
  const getJson = HttpClient.tryJson(getRes.text);
  attempts.push({
    via: 'GET /fanyalogin',
    status: getRes.status,
    body: getJson ?? redactString(getRes.text).slice(0, 300),
  });
  if (getJson?.status === true) {
    return { ok: true, via: 'GET /fanyalogin', message: getJson.msg ?? '登录成功' };
  }

  return {
    ok: false,
    message: '账号密码登录未成功（接口可能已调整，或该校要求验证码/二次验证）',
    attempts,
    hint: '推荐改用浏览器 Cookie 登录：cx_login_cookie',
  };
}

/* -------------------------------------------------------------- 课程列表 */

export async function fetchCourseList(http, { folderId = 0, courseType = 1 } = {}) {
  const res = await http.post(
    `${HOSTS.mooc2}/mooc2-ans/visit/courselistdata`,
    { courseType: String(courseType), courseFolderId: String(folderId), baseEducation: '0', superstarClass: '0' },
    { headers: { 'x-requested-with': 'XMLHttpRequest', referer: `${HOSTS.mooc2}/` } },
  );

  const json = HttpClient.tryJson(res.text);
  if (json && Array.isArray(json.courseList)) {
    return { courses: json.courseList.map(normalizeCourse).filter((c) => c.courseId), parsedFrom: 'json' };
  }

  const courses = parseCourseHtml(res.text);
  return {
    courses,
    parsedFrom: 'html',
    loginLikelyExpired: courses.length === 0 && /passport|login|登录/i.test(res.text.slice(0, 4000)),
  };
}

function normalizeCourse(item) {
  const pick = (...keys) => keys.map((k) => item?.[k]).find((v) => v !== undefined && v !== null && v !== '');
  return {
    courseId: String(pick('courseid', 'courseId', 'id') ?? ''),
    classId: String(pick('clazzid', 'classId', 'clazzId') ?? ''),
    cpi: pick('cpi', 'personId', 'personid') ? String(pick('cpi', 'personId', 'personid')) : null,
    name: pick('courseName', 'name', 'title') ?? null,
    teacher: pick('teacherName', 'teacher', 'personName') ?? null,
    raw: item,
  };
}

/** 从课程列表 HTML 里抽出 courseId / clazzid / 课程名。容错优先，抽不到就返回空数组。 */
export function parseCourseHtml(html) {
  const found = new Map();
  const linkRe = /<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]{0,300}?)<\/a>/gi;
  let m;
  while ((m = linkRe.exec(html)) !== null) {
    const href = m[1];
    if (!/courseid=/i.test(href)) continue;
    let url;
    try {
      url = new URL(href, HOSTS.mooc2);
    } catch {
      continue;
    }
    const courseId = url.searchParams.get('courseid') ?? url.searchParams.get('courseId');
    const classId =
      url.searchParams.get('clazzid') ?? url.searchParams.get('classId') ?? url.searchParams.get('clazzId');
    const cpi = url.searchParams.get('cpi');
    if (!courseId) continue;
    const key = `${courseId}:${classId ?? ''}`;
    const titleAttr = /\btitle\s*=\s*["']([^"']+)["']/i.exec(m[0])?.[1];
    const text = stripTags(m[2] ?? '');
    const name = (text || titleAttr || '').trim() || null;
    if (!found.has(key)) {
      found.set(key, {
        courseId: String(courseId),
        classId: classId ? String(classId) : '',
        cpi: cpi ? String(cpi) : null,
        name,
        teacher: null,
      });
    } else if (name && !found.get(key).name) {
      found.get(key).name = name;
    }
    if (cpi && !found.get(key).cpi) found.get(key).cpi = String(cpi);
  }

  // 备用：data-* 属性
  if (found.size === 0) {
    const blockRe = /data-courseid\s*=\s*["'](\d+)["'][^>]*data-clazzid\s*=\s*["'](\d+)["']/gi;
    while ((m = blockRe.exec(html)) !== null) {
      found.set(`${m[1]}:${m[2]}`, { courseId: m[1], classId: m[2], name: null, teacher: null });
    }
  }

  return [...found.values()];
}

/* ------------------------------------------------- 从课程页里找 enc 参数 */

export function extractEnc(html) {
  const patterns = [
    /\benc\s*[:=]\s*["']([0-9a-zA-Z]{8,})["']/,
    /[?&]enc=([0-9a-zA-Z]{8,})/,
    /name\s*=\s*["']enc["'][^>]*value\s*=\s*["']([0-9a-zA-Z]{8,})["']/i,
  ];
  for (const re of patterns) {
    const mm = re.exec(html);
    if (mm) return mm[1];
  }
  return null;
}

export async function findEncForCourse(http, { courseId, classId }) {
  const url = `${HOSTS.mooc12}/visit/interaction?courseid=${encodeURIComponent(
    courseId,
  )}&clazzid=${encodeURIComponent(classId)}&ut=s`;
  try {
    const res = await http.get(url, { headers: { referer: `${HOSTS.mooc12}/` } });
    return { enc: extractEnc(res.text), status: res.status };
  } catch (err) {
    return { enc: null, error: redactString(err.message) };
  }
}

/* -------------------------------------------------------------- 作业列表 */

export async function fetchWorkList(http, { courseId, classId, enc }) {
  const params = new URLSearchParams({
    classId: String(classId),
    courseId: String(courseId),
    isdisplaytable: '2',
    mooc: '1',
    ut: 's',
  });
  if (enc) params.set('enc', enc);

  const res = await http.get(`${HOSTS.mooc12}/work/getAllWork?${params.toString()}`, {
    headers: { 'x-requested-with': 'XMLHttpRequest', referer: `${HOSTS.mooc12}/` },
  });

  const json = HttpClient.tryJson(res.text);
  if (json) {
    const list = json.workList ?? json.data ?? json.list;
    if (Array.isArray(list)) {
      return { works: list.map(normalizeWorkItem), parsedFrom: 'json', responseKeys: Object.keys(json) };
    }
    return {
      works: [],
      parsedFrom: 'json',
      responseKeys: Object.keys(json),
      note: '返回了 JSON，但没有 workList 字段，可用 cx_debug_fetch 查看真实结构',
    };
  }

  const works = parseWorkListHtml(res.text);
  return {
    works,
    parsedFrom: 'html',
    note: works.length === 0 ? '未解析到作业条目，可用 cx_debug_fetch 查看 /work/getAllWork 的真实返回' : undefined,
  };
}

function normalizeWorkItem(item) {
  const pick = (...keys) => keys.map((k) => item?.[k]).find((v) => v !== undefined && v !== null && v !== '');
  const workId = pick('workId', 'workid', 'id');
  const title = pick('title', 'workName', 'name');
  return {
    workId: workId !== undefined ? String(workId) : null,
    title: title ? stripTags(String(title)) : null,
    status: pick('status', 'state') ?? null,
    statusText: pick('statusText', 'statusName', 'stateText') ?? null,
    score: pick('score', 'myScore') ?? null,
    answerId: pick('answerId', 'answerid') ?? null,
    releaseTime: formatTime(pick('releaseTime', 'startTime')),
    deadline: formatTime(pick('endTime', 'endtime', 'deadline', 'endDate')),
    raw: item,
  };
}

export function parseWorkListHtml(html) {
  const works = [];
  const seen = new Set();
  const patterns = [
    /workId\s*[:=]\s*["']?(\d{4,})["']?/gi,
    /(?:openWork|openWorkWindow|toWork)\s*\(\s*["']?(\d{4,})["']?/gi,
  ];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(html)) !== null) {
      if (seen.has(m[1])) continue;
      seen.add(m[1]);
      works.push({ workId: m[1], title: null, status: null, raw: { source: 'regex' } });
    }
  }
  return works;
}

/* -------------------------------------------------------------- 作业详情 */

export async function fetchWorkDetail(http, { courseId, classId, workId, enc }) {
  const params = new URLSearchParams({
    courseId: String(courseId),
    classId: String(classId),
    workId: String(workId),
    mooc: '1',
  });
  if (enc) params.set('enc', enc);

  const candidates = [
    `${HOSTS.mooc12}/work/doHomeWorkNew?${params.toString()}`,
    `${HOSTS.mooc12}/work/phone/work?${params.toString()}`,
  ];

  let last = null;
  let lastHtml = '';
  for (const url of candidates) {
    const res = await http.get(url, { headers: { referer: `${HOSTS.mooc12}/` } });
    last = res;
    lastHtml = res.text;
    const parsed = parseWorkDetailHtml(res.text);
    if (parsed.questions.length > 0) {
      return { ...parsed, sourceUrl: res.url, status: res.status, rawText: stripTags(res.text).slice(0, 20000) };
    }
  }
  const parsed = parseWorkDetailHtml(lastHtml);
  return {
    ...parsed,
    sourceUrl: last?.url ?? null,
    status: last?.status ?? 0,
    rawText: lastHtml ? stripTags(lastHtml).slice(0, 20000) : '',
  };
}

/**
 * 解析作业页。返回的每道题都带 inputNames —— 提交时请用这些真实字段名，
 * 这样即使不同版本页面字段命名不同也能提交成功。
 */
export function parseWorkDetailHtml(html) {
  const questions = [];
  const warnings = [];

  const marker = /<div[^>]*class\s*=\s*["'][^"']*\bTiMu\b[^"']*["'][^>]*>/gi;
  const starts = [];
  let m;
  while ((m = marker.exec(html)) !== null) starts.push(m.index);

  for (let i = 0; i < starts.length; i += 1) {
    const block = html.slice(starts[i], starts[i + 1] ?? html.length);
    const openingTag = block.slice(0, block.indexOf('>') + 1);

    const idCandidates = uniq([
      attr(openingTag, 'data-questionid'),
      attr(openingTag, 'data-question-id'),
      attr(openingTag, 'id')?.match(/questionDiv_(\d+)/)?.[1],
      ...[...block.matchAll(/name\s*=\s*["']answer_?(\d{4,})["']/gi)].map((x) => x[1]),
      ...[...block.matchAll(/name\s*=\s*["']_?answer(\d{4,})["']/gi)].map((x) => x[1]),
    ]);

    const stemBlock =
      /<div[^>]*class\s*=\s*["'][^"']*Zy_TItle[^"']*["'][^>]*>([\s\S]*?)<\/div>/i.exec(block)?.[1] ??
      /<h[1-4][^>]*>([\s\S]*?)<\/h[1-4]>/i.exec(block)?.[1] ??
      null;

    const optionHtml = [...block.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)].map((x) => x[1]);
    const options = optionHtml
      .map((raw) => ({ label: null, text: stripTags(raw) }))
      .filter((o) => o.text.length > 0 && o.text.length < 500)
      .map((o, idx) => ({
        label: o.text.match(/^([A-H])[.、)]/)?.[1] ?? String.fromCharCode(65 + idx),
        text: o.text,
      }));

    const inputTags = [...block.matchAll(/<(input|textarea)\b[^>]*>/gi)].map((x) => x[0]);
    const inputNames = uniq(inputTags.map((tag) => attr(tag, 'name')));
    const inputTypes = uniq(inputTags.map((tag) => attr(tag, 'type')));
    const inputValues = inputTags
      .map((tag) => ({ name: attr(tag, 'name'), value: attr(tag, 'value'), checked: /\bchecked\b/i.test(tag) }))
      .filter((x) => x.name);

    questions.push({
      questionId: idCandidates[0] ?? null,
      idCandidates,
      type: inferType({ inputTypes, optionCount: options.length, hasTextarea: /<textarea/i.test(block) }),
      stem: stemBlock ? stripTags(stemBlock) : stripTags(block).slice(0, 400),
      options,
      inputNames,
      inputTypes,
      inputValues,
    });
  }

  if (starts.length === 0) warnings.push('没有匹配到 <div class="TiMu"> 题目块，页面结构可能已经变化');

  return {
    questions,
    questionCount: questions.length,
    warnings,
    parseConfidence:
      questions.length > 0 && questions.every((q) => q.inputNames.length > 0)
        ? 'high'
        : questions.length > 0
          ? 'medium'
          : 'low',
  };
}

function inferType({ inputTypes, optionCount, hasTextarea }) {
  if (inputTypes.includes('checkbox')) return '多选';
  if (inputTypes.includes('radio')) return '单选';
  if (hasTextarea || inputTypes.includes('text')) return '填空/简答';
  if (optionCount > 0) return '选择(类型未标明)';
  return '未知';
}

function attr(tag, name) {
  if (!tag) return null;
  const re = new RegExp(`\\b${name}\\s*=\\s*["']([^"']*)["']`, 'i');
  return re.exec(tag)?.[1] ?? null;
}

function uniq(arr) {
  return [...new Set(arr.filter((v) => v !== undefined && v !== null && v !== ''))];
}

/* --------------------------------------------------------------- 提交作业 */

/**
 * 构造提交表单。answers 支持：
 *   { field: 'answer123456', value: 'A' }        // 用页面真实字段名（推荐）
 *   { questionId: '123456', value: 'A' }         // 自动拼成 answer123456
 *   { questionId: '123456', value: ['A','C'] }   // 多选/多值
 */
export function buildSubmitForm({ courseId, classId, workId, enc, answers }) {
  const form = new URLSearchParams();
  form.set('courseId', String(courseId));
  form.set('classId', String(classId));
  form.set('workId', String(workId));
  if (enc) form.set('enc', String(enc));

  const ids = [];
  for (const a of answers) {
    const id = a.questionId ?? String(a.field ?? '').match(/(\d{4,})/)?.[1] ?? null;
    if (id) ids.push(String(id));
    const field = a.field ?? (id ? `answer${id}` : null);
    if (!field) throw new Error('answers 里每一项都需要 field 或 questionId');
    const values = Array.isArray(a.value) ? a.value : [a.value];
    form.delete(field);
    for (const v of values) form.append(field, v === undefined || v === null ? '' : String(v));
  }
  form.set('answerwqbid', ids.join(','));
  return form;
}

export function previewForm(form) {
  const fields = [...form.entries()].map(([field, value]) => ({ field, value }));
  return { fieldCount: fields.length, fields };
}

/**
 * 真正的提交。调用方必须已经通过 confirm 校验。
 * 依次尝试候选接口，遇到看起来成功的响应立即停止。
 */
export async function submitWork(http, { courseId, classId, workId, enc, form }) {
  const attempts = [];
  const query = new URLSearchParams({ courseId: String(courseId), classId: String(classId), workId: String(workId) });
  if (enc) query.set('enc', String(enc));

  for (const endpoint of SUBMIT_ENDPOINTS) {
    const url = `${endpoint}?${query.toString()}`;
    let res;
    try {
      res = await http.post(url, form, {
        headers: { referer: `${HOSTS.mooc12}/work/doHomeWorkNew`, 'x-requested-with': 'XMLHttpRequest' },
      });
    } catch (err) {
      attempts.push({ endpoint, error: redactString(err.message) });
      continue;
    }
    const json = HttpClient.tryJson(res.text);
    const looksOk =
      json?.status === true || json?.success === true || /提交成功|保存成功|success/i.test(res.text.slice(0, 600));
    attempts.push({ endpoint, status: res.status, looksOk, body: json ?? redactString(res.text).slice(0, 600) });
    audit('work.submit.attempt', { workId: String(workId), endpoint, status: res.status, looksOk });
    if (looksOk) return { ok: true, endpoint, attempts };
  }
  return { ok: false, attempts };
}
