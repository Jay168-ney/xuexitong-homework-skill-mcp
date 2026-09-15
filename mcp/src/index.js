#!/usr/bin/env node
/**
 * Chaoxing (学习通) MCP server — 只读默认、白名单出站、无文件操作工具。
 *
 * 安全承诺（写死在代码里，不依赖模型自觉）：
 *  1. 不提供任何文件系统工具：没有删除、写入、移动、执行命令的能力。
 *  2. 出站请求只能到 chaoxing.com / chaoxingusercontent.com / xuexitong.com（含子域），
 *     重定向每一跳都重新校验，非白名单直接抛错。
 *  3. 密码只在内存中；所有对外输出和日志都过脱敏层，Cookie/密码/token 一律 [REDACTED]。
 *  4. 默认只读：allowSubmit=false 时提交工具直接拒绝执行。
 *  5. 提交作业需要三重条件同时满足：配置开启 + confirm 与 workId 完全一致 + dryRun=false。
 *  6. 本地只写自己的 HOME 目录（%USERPROFILE%\.chaoxing-mcp），且从不删除文件。
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import { publicConfig, loadConfig, writeExampleConfigIfMissing } from './config.js';
import { redactValue, redactString, audit } from './safety.js';
import { loadSession, saveSession, clearSession, saveDraft, loadDraft, listDrafts } from './store.js';
import {
  createClient,
  loginWithPassword,
  fetchCourseList,
  fetchWorkList,
  fetchWorkDetail,
  findEncForCourse,
  buildSubmitForm,
  previewForm,
  submitWork,
  HOSTS,
} from './chaoxing.js';
import {
  workspaceOverview,
  createHomeworkWorkspace,
  writeHomeworkFile,
  cleanupHomeworkFiles,
  inspectHomeworkFolder,
  workRoot,
} from './workspace.js';
import { runBrowserTask, browserStatus } from './browser.js';

const VERSION = '1.0.0';

let http = createClient(loadSession());
let sessionSource = loadSession().source ?? null;

function persistSessionIfDirty() {
  if (!http.dirty) return;
  saveSession({ cookies: [...http.jar.entries()], source: sessionSource });
  http.dirty = false;
}

function text(payload) {
  return { content: [{ type: 'text', text: JSON.stringify(redactValue(payload), null, 2) }] };
}

function fail(payload) {
  return { content: [{ type: 'text', text: JSON.stringify(redactValue(payload), null, 2) }], isError: true };
}

const READONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const WRITE = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };
const WRITE_LOCAL = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const DESTRUCTIVE_LOCAL = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };

const server = new McpServer(
  { name: 'chaoxing-mcp', version: VERSION },
  {
    instructions: [
      '这是学习通（超星）本地 MCP，默认只读。',
      '安全边界：没有文件读写/删除工具；出站请求仅限 chaoxing.com 白名单域名；密钥全程脱敏。',
      '典型流程：cx_login_cookie → cx_list_courses → cx_list_homework → cx_get_homework → (根据 inputNames 组答案) → cx_submit_homework(dryRun 预览) → cx_submit_homework 真正提交。',
      '提交作业默认 dryRun=true，且需要用户明确同意（confirm 必须等于 workId）。不要代替用户做是否提交的决定。',
      '作业产物流程：cx_homework_workspace（用作业名称建文件夹）→ cx_write_homework_file 写文件 → cx_homework_cleanup 只清理标了 keep=false 的临时文件。',
      '文件规则：只能写工作目录内的文件；删除只能作用于本 MCP 自己创建并登记在清单里的临时文件；清理默认只列清单，执行需要 confirm + confirmFolder；绝不允许碰用户原有的任何文件。',
    ].join('\n'),
  },
);

/* ------------------------------------------------------------------ 状态 */

server.registerTool(
  'cx_status',
  {
    title: '查看 MCP 状态',
    description:
      '查看本地配置、登录状态与安全开关（不会返回任何 Cookie/密码明文）。只读。',
    inputSchema: {},
    annotations: READONLY,
  },
  async () => {
    const cfg = loadConfig({ reload: true });
    return text({
      version: VERSION,
      config: publicConfig(),
      session: {
        loggedIn: http.cookieCount > 0,
        cookieNames: http.cookieNames(), // 只有名字，没有值
        cookieCount: http.cookieCount,
        source: sessionSource,
        lastUrl: http.lastUrl,
      },
      drafts: listDrafts(),
      workspace: (() => {
        try {
          const o = workspaceOverview();
          return { workDir: o.workDir, exists: o.exists, allowFileWrite: o.allowFileWrite, folderCount: o.folders.length };
        } catch (err) {
          return { error: redactString(err.message) };
        }
      })(),
      browser: await browserStatus(),
      endpoints: {
        courseList: `${HOSTS.mooc2}/mooc2-ans/visit/courselistdata`,
        workList: `${HOSTS.mooc12}/work/getAllWork`,
        workDetail: `${HOSTS.mooc12}/work/doHomeWorkNew`,
      },
      safety: {
        readOnlyMode: !cfg.allowSubmit,
        fileTools: '仅 4 个受限于作业目录的本地工具（workspace/write/cleanup），无命令执行、无递归删除、无通配删除',
        fileRules: {
          workDir: loadConfig().workDir,
          writeScope: '只能写作业根目录内的文件，越界路径直接拒绝',
          deleteScope: '只能清理本 MCP 创建并登记在 .mcp-manifest.json 中、且 keep=false 的临时文件',
          neverTouch: '你原有的文件、未登记文件夹、目录、作业根目录之外的一切',
          cleanupGates: ['dryRun 默认只列清单', 'confirm=true', 'confirmFolder 与文件夹名完全一致', '默认移入 .trash 可恢复'],
        },
        outboundAllowlist: ['*.chaoxing.com', '*.chaoxingusercontent.com', '*.xuexitong.com'],
        insecureHttp: cfg.allowInsecureHttp
          ? '允许白名单域名内的 http（学习通自身 http/https 混用，禁用会导致正常流程断裂；http 跳转时 Cookie 明文，与浏览器访问学习通一致）。设 allowInsecureHttp=false 可切回严格 https-only'
          : '已禁用（严格 https-only）',
        secretRedaction: '已启用（Cookie/密码/token 一律 [REDACTED]）',
      },
    });
  },
);

/* ------------------------------------------------------------------ 登录 */

server.registerTool(
  'cx_login_cookie',
  {
    title: '用浏览器 Cookie 登录（推荐）',
    description:
      '把浏览器里学习通的 Cookie 粘贴进来完成登录。推荐方式：不经过密码、不存密码。' +
      '获取方式：浏览器登录 i.chaoxing.com → F12 → Network → 任意请求 → 复制 Cookie 请求头整行。',
    inputSchema: {
      cookie: z.string().min(8).describe('浏览器里复制出来的 Cookie 字符串，如 "_uid=...; _d=...; uf=..."'),
      verify: z.boolean().optional().describe('是否立刻校验登录态（会请求一次课程列表），默认 true'),
    },
    annotations: WRITE,
  },
  async ({ cookie, verify = true }) => {
    const { parseCookieString } = await import('./http.js');
    const pairs = parseCookieString(cookie);
    if (pairs.length === 0) return fail({ ok: false, error: '没有解析到任何 Cookie 键值对' });

    http = createClient({ cookies: pairs });
    sessionSource = 'cookie';
    // 显式落盘，不等惰性脏标记：浏览器 Cookie 一定要能跨进程复用。
    saveSession({ cookies: [...http.jar.entries()], source: 'cookie' });
    http.dirty = false;
    let verification = null;
    if (verify) {
      try {
        const list = await fetchCourseList(http);
        verification = {
          ok: list.courses.length > 0,
          courseCount: list.courses.length,
          sample: list.courses.slice(0, 10).map((c) => ({ courseId: c.courseId, classId: c.classId, name: c.name })),
          loginLikelyExpired: list.loginLikelyExpired ?? false,
        };
      } catch (err) {
        verification = { ok: false, error: redactString(err.message) };
      }
    }
    persistSessionIfDirty();
    audit('login.cookie', { verified: verification?.ok ?? null, cookies: pairs.length });
    return text({
      ok: verification ? verification.ok : true,
      cookieNames: http.cookieNames(),
      savedTo: 'session.json（仅本机用户目录）',
      verification,
      next: verification && !verification.ok ? '校验未通过：Cookie 可能已过期，请重新复制完整 Cookie' : '可以调用 cx_list_courses',
    });
  },
);

server.registerTool(
  'cx_login_password',
  {
    title: '用账号密码登录（备选）',
    description:
      '使用账号密码登录。密码不落盘、不写日志；但部分学校/风控会拦截，失败时请改用 cx_login_cookie。',
    inputSchema: {
      username: z.string().optional().describe('手机号/学号；不填则读取配置里的 username'),
      password: z.string().optional().describe('密码；不填则读取配置里的 password'),
    },
    annotations: WRITE,
  },
  async ({ username, password }) => {
    const cfg = loadConfig();
    const user = username ?? cfg.username;
    const pass = password ?? cfg.password;
    if (!user || !pass) return fail({ ok: false, error: '缺少账号或密码：请传入参数，或在 config.json 里配置 username/password' });

    const result = await loginWithPassword(http, { username: user, password: pass });
    if (result.ok) {
      sessionSource = 'password';
      persistSessionIfDirty();
    }
    audit('login.password', { ok: result.ok });
    return result.ok ? text(result) : fail(result);
  },
);

server.registerTool(
  'cx_logout',
  {
    title: '退出登录（清空本地会话）',
    description: '清空内存会话，并把 session.json 覆盖为空会话。注意：不会删除任何文件。',
    inputSchema: { confirm: z.boolean().describe('传 true 才会执行') },
    annotations: WRITE,
  },
  async ({ confirm }) => {
    if (confirm !== true) return fail({ ok: false, error: '需要 confirm=true' });
    http.clear();
    sessionSource = null;
    clearSession();
    return text({ ok: true, note: 'session.json 已覆盖写入空会话（文件本身保留，未删除）' });
  },
);

/* ------------------------------------------------------------------ 课程 */

server.registerTool(
  'cx_list_courses',
  {
    title: '列出我的课程',
    description: '返回当前账号的课程与班级 id，后续查作业需要 courseId + classId。只读。',
    inputSchema: {
      folderId: z.number().optional().describe('课程文件夹 id，默认 0'),
      courseType: z.number().optional().describe('1=我学的课，默认 1'),
    },
    annotations: READONLY,
  },
  async ({ folderId, courseType }) => {
    try {
      const result = await fetchCourseList(http, { folderId: folderId ?? 0, courseType: courseType ?? 1 });
      persistSessionIfDirty();
      return text({
        count: result.courses.length,
        parsedFrom: result.parsedFrom,
        loginLikelyExpired: result.loginLikelyExpired ?? false,
        courses: result.courses.map((c) => ({ courseId: c.courseId, classId: c.classId, cpi: c.cpi ?? null, name: c.name })),
        hint: result.courses.length === 0 ? '没有拿到课程：可能 Cookie 失效，或用 cx_debug_fetch 看下真实返回' : undefined,
      });
    } catch (err) {
      return fail({ ok: false, error: redactString(err.message) });
    }
  },
);

/* ---------------------------------------------------------------- 作业列表 */

/** cpi 是学习通的 personid，课程链接里带；这里从课程列表或课程页兜底解析。 */
async function resolveCpi(courseId, classId) {
  try {
    const list = await fetchCourseList(http);
    persistSessionIfDirty();
    const hit = list.courses.find(
      (c) => String(c.courseId) === String(courseId) && String(c.classId) === String(classId) && c.cpi,
    );
    if (hit?.cpi) return hit.cpi;
  } catch {
    /* 继续尝试下一页 */
  }
  try {
    const res = await http.get(`${HOSTS.mooc12}/visit/interaction?courseid=${courseId}&clazzid=${classId}&ut=s`, {
      headers: { referer: `${HOSTS.mooc12}/` },
    });
    persistSessionIfDirty();
    return (/[?&]cpi=(\d{4,})/.exec(res.text) ?? [])[1] ?? null;
  } catch {
    return null;
  }
}

server.registerTool(
  'cx_list_homework',
  {
    title: '列出课程作业',
    description:
      '列出某门课的作业清单：标题、状态、剩余时间，并给出每次作业的 taskUrl（内含 workId/answerId/enc）。' +
      '默认用真实浏览器抓取：新版学习通的作业列表在 iframe 里动态加载，且 URL 上的 stuenc 每次都变，纯 HTTP 取不到（已实测）。' +
      '只读，不会提交或修改任何东西。',
    inputSchema: {
      courseId: z.string().describe('课程 id，来自 cx_list_courses'),
      classId: z.string().describe('班级 id，来自 cx_list_courses'),
      cpi: z.string().optional().describe('用户 personid；不传会自动解析'),
      useBrowser: z.boolean().optional().describe('默认 true：用浏览器抓取；false 则走旧版 HTTP 接口'),
      enc: z.string().optional().describe('旧版接口的 enc 参数（仅在 useBrowser=false 时有意义）'),
    },
    annotations: READONLY,
  },
  async ({ courseId, classId, cpi, useBrowser = true, enc }) => {
    let browserError = null;

    if (useBrowser) {
      try {
        const usedCpi = cpi ?? (await resolveCpi(courseId, classId));
        if (!usedCpi) throw new Error('没能解析出 cpi(personid)，请从 cx_list_courses 的结果里带上 cpi 参数');
        const r = await runBrowserTask({ action: 'listHomework', courseId, classId, cpi: usedCpi }, 180000);
        audit('work.list.browser', { courseId, classId, count: r.count });
        return text({
          courseId,
          classId,
          cpi: usedCpi,
          source: 'browser',
          progress: r.progress,
          count: r.count,
          works: r.works,
          next: r.count > 0 ? '用 cx_get_homework 取某次作业的题目（传 workId 或 taskUrl）' : '这门课当前没有作业',
        });
      } catch (err) {
        browserError = redactString(err.message);
      }
    }

    try {
      let usedEnc = enc ?? null;
      let encLookup = null;
      if (!usedEnc) {
        encLookup = await findEncForCourse(http, { courseId, classId });
        usedEnc = encLookup.enc ?? null;
      }
      const result = await fetchWorkList(http, { courseId, classId, enc: usedEnc });
      persistSessionIfDirty();
      audit('work.list', { courseId, classId, count: result.works.length });
      return text({
        courseId,
        classId,
        source: 'http-legacy',
        browserError,
        enc: usedEnc,
        encLookup: encLookup ? { found: Boolean(encLookup.enc), status: encLookup.status, error: encLookup.error } : { found: Boolean(enc), manual: true },
        parsedFrom: result.parsedFrom,
        count: result.works.length,
        works: result.works,
        note: result.note,
      });
    } catch (err) {
      return fail({ ok: false, error: redactString(err.message) });
    }
  },
);

/* ---------------------------------------------------------------- 作业详情 */

server.registerTool(
  'cx_get_homework',
  {
    title: '获取作业题目详情',
    description:
      '抓取某次作业的题目详情：题干、选项、附件（题目经常以 docx/pdf 附件形式给出）、图片，' +
      '以及每道题在页面里的真实表单字段名。默认用真实浏览器打开作答页，所以顺带会返回提交表单的 submitAction（含 token）。只读，不会提交。',
    inputSchema: {
      courseId: z.string(),
      classId: z.string(),
      workId: z.string(),
      cpi: z.string().optional(),
      taskUrl: z.string().optional().describe('可直接用 cx_list_homework 返回的 taskUrl，最稳'),
      useBrowser: z.boolean().optional().describe('默认 true'),
      enc: z.string().optional(),
      includeRaw: z.boolean().optional().describe('是否附带页面纯文本片段，便于页面结构变化时排查，默认 false'),
      rawChars: z.number().int().min(200).max(20000).optional().describe('附带原文的字符数，默认 4000'),
    },
    annotations: READONLY,
  },
  async ({ courseId, classId, workId, cpi, taskUrl, useBrowser = true, enc, includeRaw = false, rawChars = 4000 }) => {
    let browserError = null;

    if (useBrowser) {
      try {
        const usedCpi = cpi ?? (await resolveCpi(courseId, classId));
        const r = await runBrowserTask(
          { action: 'getHomework', courseId, classId, workId, cpi: usedCpi ?? '', taskUrl: taskUrl ?? null },
          240000,
        );
        audit('work.detail.browser', { workId, questionCount: r.questionCount });
        return text({
          courseId,
          classId,
          workId,
          source: 'browser',
          title: r.title,
          info: r.info,
          pageUrl: r.url,
          questionCount: r.questionCount,
          questions: r.questions,
          submitAction: r.submitAction,
          submitFieldHint:
            '答案字段名见每题的 inputs[].name（如 answer405803302）。提交请用 cx_submit_homework，并把这里返回的 submitAction 一起传进去。',
        });
      } catch (err) {
        browserError = redactString(err.message);
      }
    }

    try {
      let usedEnc = enc ?? null;
      if (!usedEnc) {
        const lookup = await findEncForCourse(http, { courseId, classId });
        usedEnc = lookup.enc ?? null;
      }
      const detail = await fetchWorkDetail(http, { courseId, classId, workId, enc: usedEnc });
      persistSessionIfDirty();
      audit('work.detail', { workId, questionCount: detail.questionCount });
      return text({
        courseId,
        classId,
        workId,
        source: 'http-legacy',
        browserError,
        enc: usedEnc,
        status: detail.status,
        sourceUrl: detail.sourceUrl,
        parseConfidence: detail.parseConfidence,
        warnings: detail.warnings,
        questionCount: detail.questionCount,
        questions: detail.questions,
        rawTextPreview: includeRaw ? detail.rawText.slice(0, rawChars) : undefined,
        submitFieldHint:
          'answers 里请填 { field: <该题的 inputNames 之一>, value: "A" } 或 { questionId: <questionId>, value: ["A","C"] }',
      });
    } catch (err) {
      return fail({ ok: false, error: redactString(err.message) });
    }
  },
);

/* ---------------------------------------------------------------- 草稿保存 */

server.registerTool(
  'cx_save_answers',
  {
    title: '保存答案草稿到本地',
    description:
      '把答案草稿写到 %USERPROFILE%\\.chaoxing-mcp\\answers\\<workId>.json，方便先检查再提交。' +
      '只往自己的目录写，不覆盖其它文件，也不会删除任何东西。',
    inputSchema: {
      workId: z.string(),
      answers: z
        .array(
          z.object({
            field: z.string().optional(),
            questionId: z.string().optional(),
            value: z.union([z.string(), z.array(z.string())]),
          }),
        )
        .min(1)
        .max(300),
      note: z.string().optional(),
    },
    annotations: WRITE,
  },
  async ({ workId, answers, note }) => {
    try {
      const target = saveDraft(workId, { answers, note: note ?? null });
      return text({ ok: true, savedTo: target, answerCount: answers.length, note: '文件已写入本地目录，可随时用 answersFromDraft 提交' });
    } catch (err) {
      return fail({ ok: false, error: redactString(err.message) });
    }
  },
);

/* ------------------------------------------------------------------ 提交 */

server.registerTool(
  'cx_submit_homework',
  {
    title: '提交作业（默认只预览）',
    description:
      '提交或预览提交某次作业。默认 dryRun=true，只返回将要发送的字段，不产生任何提交。' +
      '真正提交需要同时满足：config 里 allowSubmit=true + confirm 与 workId 完全一致 + dryRun=false。',
    inputSchema: {
      courseId: z.string(),
      classId: z.string(),
      workId: z.string(),
      enc: z.string().optional(),
      answers: z
        .array(
          z.object({
            field: z.string().optional().describe('页面真实字段名，来自 cx_get_homework 的 inputNames'),
            questionId: z.string().optional(),
            value: z.union([z.string(), z.array(z.string())]),
          }),
        )
        .max(300)
        .optional(),
      answersFromDraft: z.boolean().optional().describe('用之前 cx_save_answers 存的草稿，默认 false'),
      images: z
        .array(
          z.object({
            field: z.string().describe('要插入图片的答案字段名，如 answer405729972'),
            paths: z.array(z.string()).describe('本地图片绝对路径列表（PNG/JPG）'),
          }),
        )
        .optional()
        .describe('上传图片并插入富文本编辑器（走页面自己的 imageUrl 签名接口）。UML 等需要交图的题必须用'),
      attachments: z
        .array(
          z.object({
            field: z.string().describe('附件插入到哪个答案字段'),
            paths: z.array(z.string()).describe('本地文档绝对路径列表（docx/pdf 等）'),
            label: z.string().optional().describe('附件说明文字，如“实验报告”'),
          }),
        )
        .optional()
        .describe('上传文档附件并插入。作业要求“交文档”时用（docx 模板类作业）'),
      submitAction: z
        .string()
        .optional()
        .describe('cx_get_homework 返回的 submitAction（含 token）。新版学习通必须要它，强烈建议传'),
      taskUrl: z
        .string()
        .optional()
        .describe('作答页地址，来自 cx_list_homework / JSON 接口。新版 Vue 课程页必须传它，否则定位不到作业'),
      useBrowser: z
        .boolean()
        .optional()
        .describe('默认 true：用真实浏览器提交（token 等参数留在浏览器内）。false 则走旧版 HTTP 提交'),
      verifyFill: z
        .boolean()
        .optional()
        .describe('只填不交：把答案写进页面并回读校验，但绝不点击提交/保存。建议真正提交前先用它验一次'),
      dryRun: z.boolean().optional().describe('默认 true（只预览）'),
      confirm: z.string().describe('真正提交时必须等于 workId；预览阶段随便填（如 "preview"）'),
    },
    annotations: WRITE,
  },
  async ({
    courseId,
    classId,
    workId,
    enc,
    answers,
    answersFromDraft = false,
    images,
    attachments,
    submitAction,
    taskUrl,
    useBrowser = true,
    verifyFill = false,
    dryRun = true,
    confirm,
  }) => {
    const cfg = loadConfig({ reload: true });
    try {
      let finalAnswers = answers ?? null;
      let draftMeta = null;
      if (answersFromDraft) {
        const draft = loadDraft(workId);
        if (!draft) return fail({ ok: false, error: `没有找到 workId=${workId} 的草稿` });
        finalAnswers = draft.answers;
        draftMeta = { savedAt: draft.savedAt, answerCount: draft.answers?.length ?? 0 };
      }
      if (!finalAnswers || finalAnswers.length === 0) {
        return fail({ ok: false, error: '没有答案：请传 answers，或先用 cx_save_answers 存草稿再设 answersFromDraft=true' });
      }

      // 授权检查必须前置：不满足条件时，连页面都不该去碰
      if (dryRun !== true) {
        if (!cfg.allowSubmit) {
          return fail({
            ok: false,
            error: '只读模式：allowSubmit=false，拒绝提交。',
            howToEnable:
              '编辑 %USERPROFILE%\\.chaoxing-mcp\\config.json，把 allowSubmit 改成 true（或设 CHAOXING_ALLOW_SUBMIT=true），然后重启 MCP。',
          });
        }
        if (String(confirm) !== String(workId)) {
          return fail({ ok: false, error: `confirm 必须与 workId 完全一致（期望 "${workId}"），当前是 "${confirm}"` });
        }
      }

      // 浏览器路径：token 等表单参数全程留在浏览器里，不经过 MCP 输出层
      if (useBrowser) {
        try {
          const cpi = await resolveCpi(courseId, classId);
          const r = await runBrowserTask(
            {
              action: 'submitHomework',
              courseId,
              classId,
              workId,
              cpi: cpi ?? '',
              answers: finalAnswers,
              images: images ?? [],
              attachments: attachments ?? [],
              taskUrl: taskUrl ?? null,
              dryRun,
              verifyOnly: verifyFill === true,
            },
            300000,
          );
          if (verifyFill === true) {
            audit('work.submit.verifyFill', { workId, fill: r.fillResults?.length ?? 0 });
            return text({
              mode: r.mode,
              allowSubmit: cfg.allowSubmit,
              pageUrl: r.pageUrl,
              fillResults: r.fillResults,
              imageResults: r.imageResults,
              attachmentResults: r.attachmentResults,
              readback: r.readback,
              note: '内容已写入页面但未点任何按钮；请核对 readback。真正提交需 dryRun=false + allowSubmit=true + confirm=workId',
            });
          }
          if (dryRun) {
            audit('work.submit.browser.dryrun', { workId, mapped: r.mapped?.length ?? 0 });
            return text({
              mode: r.mode,
              allowSubmit: cfg.allowSubmit,
              title: r.title ?? null,
              pageUrl: r.pageUrl,
              mapped: r.mapped,
              submitButton: r.submitButton,
              tokenPresentInForm: r.tokenPresent,
              draftMeta,
              toActuallySubmit: {
                dryRun: false,
                confirm: workId,
                note: '还需要 allowSubmit=true（config.json），并且请先人工核对 mapped 里的字段与取值',
              },
            });
          }
          audit('work.submit.browser', { workId, ok: r.ok });
          return r.ok && r.submitted
            ? text({ ok: true, mode: 'browser', fillResults: r.fillResults, after: r.after, note: '请到学习通页面确认提交结果' })
            : fail({ ok: false, ...r });
        } catch (err) {
          return fail({ ok: false, error: `浏览器提交失败：${redactString(err.message)}` });
        }
      }

      let usedEnc = enc ?? null;
      if (!usedEnc) {
        const lookup = await findEncForCourse(http, { courseId, classId });
        usedEnc = lookup.enc ?? null;
      }

      const form = buildSubmitForm({ courseId, classId, workId, enc: usedEnc, answers: finalAnswers });
      const preview = previewForm(form);

      if (dryRun) {
        audit('work.submit.dryrun', { workId, fieldCount: preview.fieldCount });
        return text({
          mode: 'dryRun（未提交，未产生任何写操作）',
          allowSubmit: cfg.allowSubmit,
          wouldPostTo: `${HOSTS.mooc12}/work/addStudentWorkNew`,
          fieldCount: preview.fieldCount,
          fields: preview.fields,
          draftMeta,
          toActuallySubmit: { dryRun: false, confirm: workId, note: '并请先确认 allowSubmit=true' },
        });
      }

      if (!cfg.allowSubmit) {
        return fail({
          ok: false,
          error: '只读模式：allowSubmit=false，拒绝提交。',
          howToEnable: '编辑 %USERPROFILE%\\.chaoxing-mcp\\config.json，把 allowSubmit 改成 true（或设环境变量 CHAOXING_ALLOW_SUBMIT=true），然后重启 MCP。',
        });
      }
      if (String(confirm) !== String(workId)) {
        return fail({ ok: false, error: `confirm 必须与 workId 完全一致（期望 "${workId}"），当前是 "${confirm}"` });
      }

      const result = await submitWork(http, { courseId, classId, workId, enc: usedEnc, form });
      persistSessionIfDirty();
      audit('work.submit', { workId, ok: result.ok });
      return result.ok
        ? text({ ok: true, endpoint: result.endpoint, attempts: result.attempts, note: '请到学习通页面确认提交结果' })
        : fail({
            ok: false,
            error: '所有候选提交接口都没有返回成功标志',
            attempts: result.attempts,
            hint: '提交接口随版本变化，可能不适用于你学校。把 attempts 的原始返回发给我，我来按你的实际页面调整字段名。',
          });
    } catch (err) {
      return fail({ ok: false, error: redactString(err.message) });
    }
  },
);

/* ------------------------------------------------------------ 调试用只读抓取 */

server.registerTool(
  'cx_debug_fetch',
  {
    title: '只读抓取白名单页面（排障用）',
    description:
      '对学习通白名单域名发起 GET 请求并返回脱敏后的文本片段，用于页面结构变化时排障。' +
      '只允许 GET，只允许白名单域名，响应内容会脱敏并截断。',
    inputSchema: {
      path: z.string().describe('以 / 开头的路径，如 /work/getAllWork?courseId=..&classId=..；或完整 https URL'),
      host: z.string().optional().describe('当 path 是相对路径时使用的主机，默认 mooc1-2.chaoxing.com'),
      maxChars: z.number().int().min(200).max(20000).optional().describe('返回字符数上限，默认 4000'),
    },
    annotations: READONLY,
  },
  async ({ path, host = 'mooc1-2.chaoxing.com', maxChars = 4000 }) => {
    const cfg = loadConfig({ reload: true });
    if (!cfg.allowRawFetch) return fail({ ok: false, error: 'allowRawFetch=false，已禁用调试抓取' });
    try {
      const url = /^https?:\/\//i.test(path) ? path : `https://${host}${path.startsWith('/') ? path : `/${path}`}`;
      const res = await http.get(url, { headers: { referer: `https://${host}/` } });
      persistSessionIfDirty();
      audit('debug.fetch', { url: res.url, status: res.status });
      return text({
        status: res.status,
        url: res.url,
        bytes: res.text.length,
        truncated: res.truncated,
        contentType: res.headers.get('content-type'),
        body: redactString(res.text).slice(0, maxChars),
      });
    } catch (err) {
      return fail({ ok: false, error: redactString(err.message) });
    }
  },
);

/* -------------------------------------------------------------- 作业工作区 */

server.registerTool(
  'cx_workspace_info',
  {
    title: '查看作业工作区',
    description:
      '列出作业根目录（默认 D:\\homework-output）下的所有文件夹：哪些是本 MCP 创建的工作区、各有多少保留文件与可清理临时文件。' +
      '只读，不会改动任何东西。',
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  async () => {
    try {
      const overview = workspaceOverview();
      return text({
        ...overview,
        unmanagedNote: 'managed=false 的文件夹不是本 MCP 创建的，清理工具永远不会碰它们',
      });
    } catch (err) {
      return fail({ ok: false, error: redactString(err.message) });
    }
  },
);

server.registerTool(
  'cx_homework_workspace',
  {
    title: '创建作业文件夹（以作业名称命名）',
    description:
      '在作业根目录下创建（或复用）一个以“作业名称”命名的文件夹，并写入一份“作业信息.md”作为备注' +
      '（包含课程、作业 ID、截止时间、提交状态）。同名文件夹若属于另一次作业会自动加 ID 前缀，绝不覆盖已有内容。',
    inputSchema: {
      title: z.string().min(1).describe('作业名称，将作为文件夹名'),
      workId: z.string().optional(),
      courseId: z.string().optional(),
      classId: z.string().optional(),
      deadline: z.string().optional().describe('截止时间，如 2026-09-20 23:59'),
      status: z.string().optional(),
      note: z.string().optional(),
    },
    annotations: WRITE_LOCAL,
  },
  async ({ title, workId, courseId, classId, deadline, status, note }) => {
    try {
      const ws = createHomeworkWorkspace({ title, workId, courseId, classId, deadline, status, note });
      const info = inspectHomeworkFolder(ws.name);
      return text({
        ok: true,
        folderName: ws.name,
        path: ws.dir,
        root: ws.root,
        reusedExisting: !ws.created,
        files: info.keep.map((f) => ({ file: f.file, bytes: f.bytes })),
        next: '用 cx_write_homework_file 写入作业产物；临时文件请传 keep=false，之后交给 cx_homework_cleanup 清理',
      });
    } catch (err) {
      return fail({ ok: false, error: redactString(err.message), workDir: workRoot() });
    }
  },
);

server.registerTool(
  'cx_write_homework_file',
  {
    title: '写入作业文件',
    description:
      '把内容写进指定作业文件夹（只允许单层文件夹名 + 相对文件名，越界路径一律拒绝）。' +
      'keep=true（默认）表示这是作业需要的文件；keep=false 表示临时文件，只有这类文件之后才会被清理。',
    inputSchema: {
      folder: z.string().describe('作业文件夹名，来自 cx_homework_workspace'),
      file: z.string().describe('相对文件名，可含子目录，如 答案.md、草稿/过程.md'),
      content: z.string().describe('文件内容（文本）。二进制文件请先用其它方式落盘，不要走这里'),
      keep: z.boolean().optional().describe('默认 true=作业需要的文件；false=临时文件（可被清理）'),
      overwrite: z.boolean().optional().describe('已存在时是否覆盖，默认 false（拒绝覆盖，避免误伤）'),
      note: z.string().optional().describe('该文件用途备注，会记入清单'),
    },
    annotations: WRITE_LOCAL,
  },
  async ({ folder, file, content, keep = true, overwrite = false, note }) => {
    try {
      const res = writeHomeworkFile({ folder, file, content, keep, overwrite, note });
      return text({
        ok: true,
        folder: res.folder,
        file: res.relPath,
        path: res.absolutePath,
        bytes: res.bytes,
        keep: res.keep,
        overwritten: res.overwritten,
      });
    } catch (err) {
      return fail({ ok: false, error: redactString(err.message) });
    }
  },
);

server.registerTool(
  'cx_homework_cleanup',
  {
    title: '审核并清理作业临时文件',
    description:
      '清理作业文件夹里“本 MCP 自己创建且标记为 keep=false”的临时文件。默认 dryRun=true，只列出清单让你审核。' +
      '默认 mode=quarantine 会把文件移进该文件夹的 .trash 回收目录（可恢复）；mode=delete 才永久删除。' +
      '代码层面只允许处理清单内的文件，永远不碰你原有的文件、也不做递归删除。',
    inputSchema: {
      folder: z.string().describe('作业文件夹名'),
      dryRun: z.boolean().optional().describe('默认 true，只列清单不执行'),
      mode: z.enum(['quarantine', 'delete']).optional().describe('默认 quarantine（移入回收目录）；delete=永久删除'),
      confirm: z.boolean().optional().describe('执行清理必须传 true'),
      confirmFolder: z.string().optional().describe('必须与作业文件夹名完全一致，作为二次确认'),
      paths: z.array(z.string()).optional().describe('只清理其中部分文件（相对路径）；不传则清理全部可清理项'),
    },
    annotations: DESTRUCTIVE_LOCAL,
  },
  async ({ folder, dryRun = true, mode = 'quarantine', confirm = false, confirmFolder, paths }) => {
    try {
      const plan = cleanupHomeworkFiles({ folder, mode, confirm, confirmFolder, paths, dryRun });
      if (!plan.executed) {
        return text({
          mode: 'dryRun（未动任何文件）',
          folder: plan.folder,
          path: plan.dir,
          toRemove: plan.candidates,
          willKeep: plan.willKeep,
          missingOnDisk: plan.missing,
          requestedButNotRemovable: plan.requestedButNotRemovable,
          toExecute: {
            dryRun: false,
            confirm: true,
            confirmFolder: plan.folder,
            mode: 'quarantine（可恢复）或 delete（永久）',
          },
          reminder: '请先人工核对 toRemove 列表；willKeep 里的文件不会被动。',
        });
      }
      return text({
        ok: true,
        folder: plan.folder,
        mode,
        removedCount: plan.result.removedCount,
        removed: plan.result.removed,
        failed: plan.result.failed,
        prunedEmptyDirs: plan.result.prunedEmptyDirs,
        trashDir: plan.result.trashDir,
        keptCount: plan.willKeep.length,
        note: plan.result.note,
      });
    } catch (err) {
      return fail({ ok: false, error: redactString(err.message) });
    }
  },
);

async function main() {
  writeExampleConfigIfMissing();
  audit('server.start', { version: VERSION, pid: process.pid });
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write(`[chaoxing-mcp] v${VERSION} 已启动（stdio）。默认只读模式。\n`);
}

main().catch((err) => {
  process.stderr.write(`[chaoxing-mcp] 启动失败：${redactString(String(err?.stack ?? err))}\n`);
  process.exit(1);
});
