/**
 * 浏览器工作进程（worker）：MCP 通过它用真实浏览器完成抓取与提交。
 *
 * 为什么要走浏览器：新版学习通把作业列表和作答页都放在 iframe + JS 动态加载里，
 * 而且 URL 上的 stuenc/enc 每次刷新都会变（已实测），纯 HTTP 逆向不可靠。
 * 浏览器做的就是页面真实行为，改版也不容易失效。
 *
 * 协议：stdin 读一行 JSON -> 执行 -> stdout 输出一行 JSON。
 * 需要 Node 20+（Playwright 的要求），由 MCP 自动探测可用的 Node。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PW_DIRS = [
  path.join(__dirname, '..', 'node_modules'),
  path.join(os.homedir(), '.cache', 'codex-runtimes', 'codex-primary-runtime', 'dependencies', 'node', 'node_modules'),
];

function loadPlaywright() {
  const errs = [];
  for (const dir of PW_DIRS) {
    try {
      return require(path.join(dir, 'playwright'));
    } catch (e) {
      errs.push(`${dir}: ${e.message.split('\n')[0]}`);
    }
  }
  throw new Error('找不到 playwright。已尝试：\n' + errs.join('\n'));
}

function readStdin() {
  return new Promise((resolve, reject) => {
    let buf = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => {
      buf += c;
    });
    process.stdin.on('end', () => resolve(buf));
    process.stdin.on('error', reject);
  });
}

function cookiePairsFromFile(file) {
  if (!fs.existsSync(file)) return [];
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  return String(saved.cookie || '')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const i = s.indexOf('=');
      return { name: s.slice(0, i), value: s.slice(i + 1) };
    })
    .filter((p) => p.name);
}

async function launch(profileDir, headless) {
  const { chromium } = loadPlaywright();
  const ctx = await chromium.launchPersistentContext(profileDir, {
    channel: 'msedge',
    headless,
    viewport: { width: 1440, height: 900 },
    args: ['--no-first-run', '--no-default-browser-check'],
  });
  const loginFile = path.join(os.homedir(), '.chaoxing-mcp', 'browser-login.json');
  const pairs = cookiePairsFromFile(loginFile);
  if (pairs.length) {
    await ctx.addCookies(
      pairs.map((p) => ({ ...p, domain: '.chaoxing.com', path: '/', httpOnly: false, secure: false, expires: -1 })),
    );
  }
  return ctx;
}

/** 进入课程页并打开“作业”标签，返回作业列表 iframe。 */
async function openWorkList(ctx, { courseId, classId, cpi }) {
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  const url = `https://mooc1-2.chaoxing.com/mooc-ans/visit/stucoursemiddle?courseid=${courseId}&clazzid=${classId}&vc=1&cpi=${cpi}&ismooc2=1&v=2`;

  const findIframe = () => page.frames().find((f) => /\/work\/list/.test(f.url()));

  for (let attempt = 0; attempt < 2; attempt += 1) {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(attempt === 0 ? 3000 : 5000);
    if (findIframe()) return findIframe();

    // 三种点击策略依次尝试
    const clicked = await page
      .evaluate(() => {
        const nodes = [...document.querySelectorAll('a,li,span,div')].filter(
          (el) => (el.textContent || '').trim() === '作业' && el.children.length === 0,
        );
        if (!nodes.length) return false;
        nodes[0].click();
        return true;
      })
      .catch(() => false);
    if (!clicked) {
      await page.getByText('作业', { exact: true }).first().click({ timeout: 8000 }).catch(() => {});
    }

    for (let i = 0; i < 12; i += 1) {
      await page.waitForTimeout(700);
      if (findIframe()) return findIframe();
    }
  }
  return null;
}

/** 抓作业列表：每条 li[data] 里带 workId / answerId / enc 与详情页地址。 */
async function listHomework(args) {
  const ctx = await launch(path.join(os.homedir(), '.chaoxing-mcp', 'edge-profile'), true);
  try {
    const frame = await openWorkList(ctx, args);
    if (!frame) return { ok: false, error: '没有找到作业列表 iframe（课程页可能改版或该课不可访问）' };

    const data = await frame.evaluate(() => {
      const parse = (href) => {
        try {
          const u = new URL(href);
          return {
            workId: u.searchParams.get('workId'),
            answerId: u.searchParams.get('answerId'),
            enc: u.searchParams.get('enc'),
          };
        } catch {
          return {};
        }
      };
      const items = [...document.querySelectorAll('li[data]')].map((li) => {
        const href = li.getAttribute('data') || '';
        const q = parse(href);
        return {
          title: (li.querySelector('.right-content p')?.textContent || '').trim() || null,
          status: (li.querySelector('.status')?.textContent || '').trim() || null,
          remaining: (li.querySelector('.time')?.textContent || '').trim() || null,
          // notOver = 未结束（未过期）；过期时 class 会变，用它判断比读中文更稳
          timeClass: (li.querySelector('.time')?.className || '').trim() || null,
          ariaLabel: li.getAttribute('aria-label') || null,
          taskUrl: href || null,
          ...q,
        };
      });
      const progress = (document.querySelector('.work-progress-box')?.textContent || '').replace(/\s+/g, ' ').trim();
      const className = (document.querySelector('.bottomList, .main')?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80);
      return { items, progress, className, frameUrl: location.href };
    });

    return {
      ok: true,
      courseId: args.courseId,
      classId: args.classId,
      count: data.items.length,
      progress: data.progress,
      source: 'browser',
      frameUrl: data.frameUrl,
      works: data.items,
    };
  } finally {
    await ctx.close().catch(() => {});
  }
}

/** 抓作业题目详情。 */
/**
 * 定位某次作业的作答地址。
 * 优先用课程页“作业”标签（老版页面）；失败则回退到 JSON 接口
 * mooc1-api.chaoxing.com/mooc-ans/work/api/task —— 新版 Vue 课程页没有“作业”入口，
 * 必须走接口才能找到作业（实测）。
 */
async function resolveTaskUrl(ctx, { courseId, classId, workId, cpi }) {
  const frame = await openWorkList(ctx, { courseId, classId, cpi: cpi ?? '' }).catch(() => null);
  if (frame) {
    const url = await frame.evaluate((wid) => {
      const li = [...document.querySelectorAll('li[data]')].find((el) => (el.getAttribute('data') || '').includes(`workId=${wid}`));
      return li ? li.getAttribute('data') : null;
    }, String(workId));
    if (url) return { taskUrl: url, via: 'course-page' };
  }

  // 回退：JSON 接口
  try {
    const page = ctx.pages()[0] ?? (await ctx.newPage());
    const apiUrl = `https://mooc1-api.chaoxing.com/mooc-ans/work/api/task?courseId=${courseId}&classId=${classId}&pageNum=1&pageSize=100`;
    const data = await page.evaluate(async (u) => {
      const res = await fetch(u, { credentials: 'include' });
      return await res.json();
    }, apiUrl);
    const hit = (data?.data || []).find((w) => String(w.workId) === String(workId));
    if (hit?.taskUrl) return { taskUrl: hit.taskUrl, via: 'api', meta: { title: hit.title, stuStatus: hit.stuStatus, endTime: hit.endTime } };
  } catch (e) {
    /* 继续失败就返回 null */
  }
  return { taskUrl: null, via: 'none' };
}

async function getHomework(args) {
  const ctx = await launch(path.join(os.homedir(), '.chaoxing-mcp', 'edge-profile'), true);
  try {
    let taskUrl = args.taskUrl || null;
    if (!taskUrl) {
      const resolved = await resolveTaskUrl(ctx, args);
      taskUrl = resolved.taskUrl;
      if (!taskUrl && resolved.via === 'none') {
        return { ok: false, error: '没能定位这次作业：课程页没有“作业”入口（可能是新版 Vue 课程页），JSON 接口也没查到' };
      }
      if (!taskUrl) return { ok: false, error: `在作业列表里没有找到 workId=${args.workId}` };
    }

    const page = await ctx.newPage();
    // 学习通点“提交”通常会弹 confirm 对话框；Playwright 默认会 dismiss（等于取消提交），
    // 所以这里必须显式接受，否则会出现“点了提交但没反应”。
    const dialogs = [];
    page.on('dialog', async (d) => {
      dialogs.push({ type: d.type(), message: (d.message() || '').slice(0, 200) });
      await d.accept().catch(() => {});
    });
    await page.goto(taskUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(4000);

    const detail = await page.evaluate(() => {
      const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();
      const form = document.querySelector('form#submitForm');
      // 题目容器实测有 .questionLi（外层 .TiMu 是整页容器），两种都兜住
      const questionEls = [
        ...document.querySelectorAll('div.questionLi[id^="question"], div[id^="question"][typename], .TiMu[id^="question"]'),
      ].filter((el, i, arr) => arr.indexOf(el) === i);

      const questions = questionEls.map((el, idx) => {
        const qid = el.getAttribute('data') || (el.id || '').replace(/^question/, '');
        const typeName = el.getAttribute('typename') || null;
        const h3 = el.querySelector('h3.mark_name') || el.querySelector('h3');
        const stem = clean(h3 ? h3.innerText : '').slice(0, 800);
        const images = [...el.querySelectorAll('img')]
          .map((i) => i.getAttribute('data-original') || i.getAttribute('src') || '')
          .filter((u) => u && !/icon|loading|blank|\.gif$/i.test(u))
          .slice(0, 6);
        // 题目正文经常是附件（docx/pdf/图片），例如“实验一.docx”里才是真正的题目要求
        const attachments = [...el.querySelectorAll('iframe.attach-iframe, .editor-iframe iframe, iframe[filename]')].map((fr) => {
          const src = fr.getAttribute('src') || '';
          const objectId = fr.getAttribute('objectid') || null;
          let downloadUrl = null;
          try {
            const doc = fr.contentDocument;
            const a = doc && doc.querySelector('a[href]');
            if (a) downloadUrl = a.href;
            if (!downloadUrl && doc && doc.body) {
              const html = doc.body.innerHTML || '';
              const m = html.match(/https?:\/\/[^"'\s]+(?:download|objectid|objectId)[^"'\s]*/i);
              if (m) downloadUrl = m[0];
            }
          } catch {
            /* 跨域就跳过 */
          }
          return {
            fileName: fr.getAttribute('filename') || null,
            fileType: fr.getAttribute('filetype') || null,
            objectId,
            frameSrc: src ? new URL(src, location.origin).href : null,
            downloadUrl,
          };
        });
        // 题干正文经常放在 h3 之外的兄弟节点里（如 H2 + OL 列表），
        // 只读 h3 会漏掉大部分题目——所以这里取整个题目容器的文本。
        const bodyText = clean(el.innerText).slice(0, 6000);
        const options = [...el.querySelectorAll('ol > li, ul > li')]
          .map((li) => clean(li.innerText))
          .filter((t) => t && t.length < 500);
        // 把题干里的分区标题也算出来，便于确认没有漏题
        const sections = [...el.querySelectorAll('h2, h1, h3 + div, .mark_name')]
          .map((h) => clean(h.innerText))
          .filter((t) => /^[一二三四五六七八九十]+[、.]/.test(t));
        const inputs = [...el.querySelectorAll('input,textarea')].map((i) => ({
          name: i.getAttribute('name'),
          id: i.getAttribute('id'),
          type: i.getAttribute('type') || i.tagName.toLowerCase(),
          value: i.getAttribute('value'),
        }));
        const answerType = el.querySelector(`input[name="answertype${qid}"]`)?.getAttribute('value') || null;
        const isRichText = Boolean(el.querySelector('.edui-editor, .edui-editor-iframeholder'));
        return {
          index: idx + 1,
          questionId: qid,
          typeName,
          answerType,
          stem,
          bodyText,
          sections,
          images,
          attachments,
          options,
          inputs: inputs.filter((i) => i.name || i.type !== 'hidden'),
          isRichText,
        };
      });

      return {
        title: clean(document.querySelector('h2.mark_title')?.innerText) || document.title,
        info: clean(document.querySelector('.infoHead')?.innerText).slice(0, 200),
        questionCount: questions.length,
        submitAction: form ? form.getAttribute('action') : null,
        formId: form ? form.getAttribute('id') : null,
        url: location.href,
        questions,
      };
    });

    return { ok: true, source: 'browser', taskUrl, ...detail };
  } finally {
    await ctx.close().catch(() => {});
  }
}

/**
 * 在页面里填答案（在浏览器上下文里执行）。
 * 支持：单选/多选（按 value 或选项文字匹配）、textarea（同时写入富文本编辑器正文）、文本框。
 */
function fillAnswersInPage(answerList) {
  const log = [];
  const fire = (el, type) => el.dispatchEvent(new Event(type, { bubbles: true }));

  for (const a of answerList) {
    const raw = a.value;
    const values = Array.isArray(raw) ? raw.map(String) : [String(raw ?? '')];
    const qid = a.questionId ? String(a.questionId) : (String(a.field || '').match(/(\d{4,})/) || [])[1];
    const field = a.field || `answer${qid}`;
    const els = [...document.querySelectorAll(`[name="${field}"]`)];
    if (!els.length) {
      log.push({ field, ok: false, error: '找不到字段' });
      continue;
    }
    const type = els[0].tagName.toLowerCase() === 'textarea' ? 'textarea' : els[0].getAttribute('type') || 'text';
    try {
      // 学习通选择题：真正存答案的是 hidden input，必须点选项 div 让页面自己的
      // addChoice() 去写值——这样格式（A/B、true/false、多选顺序）永远和页面一致。
      const qid = field.replace(/^answer/, '');
      const optionDivs = [...document.querySelectorAll(`[qid="${qid}"][onclick]`)];
      if (optionDivs.length > 0) {
        const want = values.map((x) => x.trim().toUpperCase());
        let clicked = 0;
        for (const div of optionDivs) {
          const span = div.querySelector('span[data]');
          const label = (span?.textContent || '').trim().toUpperCase();
          const dataVal = (span?.getAttribute('data') || '').trim().toUpperCase();
          if (want.includes(label) || want.includes(dataVal)) {
            div.click();
            clicked += 1;
          }
        }
        const hidden = document.querySelector(`input[name="${field}"]`);
        log.push({
          field,
          ok: clicked > 0,
          type: 'choice-div',
          clicked,
          pageValue: hidden ? hidden.value : null,
        });
      } else if (type === 'radio' || type === 'checkbox') {
        let hit = 0;
        const want = values.map((x) => x.trim().toUpperCase());
        for (const el of els) {
          const v = (el.getAttribute('value') || '').trim().toUpperCase();
          const label = ((el.closest('label') || el.parentElement || {}).textContent || '').trim().toUpperCase();
          if (want.includes(v) || want.some((w) => label.startsWith(w))) {
            el.click();
            hit += 1;
          }
        }
        log.push({ field, ok: hit > 0, type, clicked: hit });
      } else if (type === 'textarea') {
        els[0].value = values.join('\n');
        fire(els[0], 'input');
        fire(els[0], 'change');
        const wrap = els[0].closest('.questionLi, .TiMu') || document;
        const ifr = wrap.querySelector('.edui-editor iframe, .edui-editor-iframeholder iframe, iframe.edui-body-iframe');
        let editorFilled = false;
        try {
          if (ifr && ifr.contentDocument && ifr.contentDocument.body) {
            ifr.contentDocument.body.innerHTML = values.join('<br>').replace(/\n/g, '<br>');
            editorFilled = true;
          }
        } catch {
          /* 跨域就算了 */
        }
        log.push({ field, ok: true, type, chars: els[0].value.length, editorFilled });
      } else {
        els[0].value = values[0];
        fire(els[0], 'input');
        fire(els[0], 'change');
        log.push({ field, ok: true, type, value: els[0].value.slice(0, 60) });
      }
    } catch (e) {
      log.push({ field, ok: false, error: String(e.message || e).slice(0, 120) });
    }
  }
  return log;
}

/**
 * 提交作业。
 *
 * dryRun=true（默认）：只读取页面表单、把答案映射到真实字段并回报，
 *   **完全不改 DOM、不点任何按钮**。
 * dryRun=false：按映射把答案填进页面，然后点击提交按钮。
 *
 * 这样 token 之类的表单参数始终留在浏览器里，不需要经过 MCP 的输出层。
 */
async function submitHomework(args) {
  const { answers, dryRun = true } = args;
  if (!Array.isArray(answers) || answers.length === 0) return { ok: false, error: '缺少 answers' };

  const ctx = await launch(path.join(os.homedir(), '.chaoxing-mcp', 'edge-profile'), true);
  try {
    let taskUrl = args.taskUrl || null;
    if (!taskUrl) {
      const resolved = await resolveTaskUrl(ctx, args);
      taskUrl = resolved.taskUrl;
      if (!taskUrl) {
        return { ok: false, error: `没能定位 workId=${args.workId} 的作答页（via=${resolved.via}）` };
      }
    }

    const page = await ctx.newPage();
    // 点“提交”会弹 confirm 对话框；Playwright 默认 dismiss = 取消提交，
    // 所以必须显式接受。这个处理器必须注册在真正提交的那个 page 上。
    const dialogs = [];
    page.on('dialog', async (d) => {
      dialogs.push({ type: d.type(), message: (d.message() || '').slice(0, 200) });
      await d.accept().catch(() => {});
    });
    await page.goto(taskUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(4500);

    const mapped = await page.evaluate((answerList) => {
      const norm = (a) => {
        const raw = a.value;
        return Array.isArray(raw) ? raw.map((v) => String(v)) : [String(raw ?? '')];
      };
      const out = [];
      for (const a of answerList) {
        const qid = a.questionId ? String(a.questionId) : (String(a.field || '').match(/(\d{4,})/) || [])[1];
        const field = a.field || (qid ? `answer${qid}` : null);
        if (!field) {
          out.push({ ok: false, error: '缺少 field 或 questionId', raw: a });
          continue;
        }
        const values = norm(a);
        const els = [...document.querySelectorAll(`[name="${field}"]`)];
        if (!els.length) {
          out.push({ ok: false, error: `页面上找不到字段 ${field}`, field, questionId: qid, values });
          continue;
        }
        const primary = els[0];
        const type = primary.tagName.toLowerCase() === 'textarea' ? 'textarea' : primary.getAttribute('type') || 'text';
        const choices = els.map((e) => ({ value: e.getAttribute('value'), label: (e.closest('label') || e.parentElement || {}).textContent?.trim().slice(0, 60) || null }));
        out.push({
          ok: true,
          field,
          questionId: qid,
          type,
          elementCount: els.length,
          choices: type === 'radio' || type === 'checkbox' ? choices : undefined,
          values,
        });
      }
      const submitBtn = [...document.querySelectorAll('a,button,input[type=button],input[type=submit],div')].find(
        (el) => ['提交', '交作业'].includes((el.textContent || '').trim()) || el.id === 'submitBtn' || el.getAttribute('onclick') === 'submitWork()',
      );
      return {
        mapped: out,
        submitButton: submitBtn
          ? { tag: submitBtn.tagName, id: submitBtn.id || null, text: (submitBtn.textContent || '').trim().slice(0, 20), onclick: (submitBtn.getAttribute('onclick') || '').slice(0, 60) }
          : null,
        formAction: document.querySelector('form#submitForm')?.getAttribute('action') || null,
      };
    }, answers);

    // verifyOnly 优先：它是“填进去并回读”，比只读预检更进一步，但同样绝不提交
    if (dryRun && !args.verifyOnly) {
      return {
        ok: true,
        mode: 'dryRun-浏览器预检（没有修改页面，没有点击任何按钮）',
        taskUrl,
        pageUrl: page.url(),
        mapped: mapped.mapped,
        submitButton: mapped.submitButton,
        tokenPresent: /token=/.test(mapped.formAction || ''),
        note: 'token 等表单参数只在浏览器内部使用，不会经过 MCP 输出',
      };
    }

    const bad = mapped.mapped.filter((m) => !m.ok);
    if (bad.length) return { ok: false, error: '有答案无法映射到页面字段，已中止（未填写任何内容）', problems: bad, mapped: mapped.mapped };

    const fillResults = await page.evaluate(fillAnswersInPage, answers);

    // 上传图片并插入编辑器：走页面自己的 imageUrl（含 enc2/uid 签名），字段名 upfile
    const imageResults = [];
    for (const item of Array.isArray(args.images) ? args.images : []) {
      for (const p of item.paths || []) {
        if (!fs.existsSync(p)) {
          imageResults.push({ field: item.field, path: p, ok: false, error: '文件不存在' });
          continue;
        }
        const b64 = fs.readFileSync(p).toString('base64');
        const fileName = path.basename(p);
        const r = await page.evaluate(
          async ({ b64, fileName, field }) => {
            const bin = atob(b64);
            const arr = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i += 1) arr[i] = bin.charCodeAt(i);
            const file = new File([arr], fileName, { type: fileName.endsWith('.png') ? 'image/png' : 'image/jpeg' });
            const fd = new FormData();
            fd.append('upfile', file);
            const res = await fetch(window.UEDITOR_CONFIG.imageUrl, { method: 'POST', body: fd, credentials: 'include' });
            const json = await res.json().catch(() => null);
            if (!json || json.state !== 'SUCCESS' || !json.url) {
              return { ok: false, error: '上传失败: ' + JSON.stringify(json).slice(0, 150) };
            }
            // 找到该题对应的编辑器实例（UEditor 实例的 id 就是 textarea 的 name）
            const insts = (window.UE && window.UE.instants) || {};
            let ed = null;
            for (const k of Object.keys(insts)) {
              const cand = insts[k];
              if (cand && (cand.key === field || cand.options?.id === field || cand.container?.id === field)) { ed = cand; break; }
            }
            let inserted = false;
            if (ed) {
              try {
                ed.focus();
                ed.execCommand('insertimage', { src: json.url, _src: json.url });
                ed.sync();
                inserted = true;
              } catch {
                inserted = false;
              }
              // 确认真的插进去了；没成功才回退到直接写编辑器 body（避免重复插入）
              let hasImg = false;
              try {
                hasImg = (ed.getContent() || '').includes(json.url);
              } catch {
                hasImg = false;
              }
              if (!hasImg) {
                try {
                  const wrap = ed.container.querySelector('iframe');
                  if (wrap && wrap.contentDocument && wrap.contentDocument.body) {
                    wrap.contentDocument.body.innerHTML += `<p><img src="${json.url}"></p>`;
                  }
                  ed.sync();
                } catch {
                  /* ignore */
                }
              }
            }
            const ta = document.querySelector(`textarea[name="${field}"]`);
            if (ta && !ta.value.includes(json.url)) {
              ta.value = `${ta.value}<p><img src="${json.url}"></p>`;
            }
            return { ok: true, url: json.url, inserted, textareaHasUrl: ta ? ta.value.includes(json.url) : false };
          },
          { b64, fileName, field: item.field },
        );
        imageResults.push({ field: item.field, path: fileName, ...r });
      }
    }

    // 上传附件（docx/pdf 等文档）：作业要求“交文档”时用。
    //
    // 坑：直接用 fetch 往 attachment 接口传文件会返回 {"state":"no permission"}，
    // 因为服务端校验请求来源。只有走编辑器自己的“附件”对话框（webuploader 在
    // 独立 iframe 里发起请求）才会被接受。所以这里完全复用真实 UI 流程：
    // 点附件按钮 → 往对话框的 file 输入框塞文件 → 等上传成功 → 点“确定”。
    const attachmentResults = [];
    for (const item of Array.isArray(args.attachments) ? args.attachments : []) {
      for (const p of item.paths || []) {
        if (!fs.existsSync(p)) {
          attachmentResults.push({ field: item.field, path: p, ok: false, error: '文件不存在' });
          continue;
        }
        const fileName = path.basename(p);
        try {
          await page.locator('.edui-for-attachment_new').first().click({ timeout: 10000 });
          let dlgFrame = null;
          for (let i = 0; i < 30 && !dlgFrame; i += 1) {
            await page.waitForTimeout(500);
            dlgFrame = page.frames().find((fr) => /attachment_new\/attachment\.html/.test(fr.url()));
          }
          if (!dlgFrame) throw new Error('附件对话框没有打开');

          const respPromise = page.waitForResponse((r) => /ueditorupload\/attachment/.test(r.url()), { timeout: 180000 });
          await dlgFrame.locator('input[name="file"]').first().setInputFiles(p);
          const resp = await respPromise;
          const json = await resp.json().catch(() => null);
          if (!json || json.state !== 'SUCCESS') {
            throw new Error(`上传未成功: ${JSON.stringify(json).slice(0, 150)}`);
          }

          // 点对话框里的“确定”把附件插入编辑器
          const dialogEl = await dlgFrame.frameElement().then((h) =>
            h.evaluate((el) => {
              let p = el;
              while (p && !/edui-dialog/.test(p.className || '')) p = p.parentElement;
              return p ? p.id : null;
            }),
          );
          let inserted = false;
          if (dialogEl) {
            const btns = page.locator(`#${dialogEl} .edui-button-body, #${dialogEl} .edui-dialog-foot a, #${dialogEl} button`);
            const n = await btns.count().catch(() => 0);
            for (let i = 0; i < n; i += 1) {
              const t = ((await btns.nth(i).innerText().catch(() => '')) || '').trim();
              if (t === '确定' || t === '插入') {
                await btns.nth(i).click({ timeout: 8000 }).catch(() => {});
                inserted = true;
                break;
              }
            }
          }
          await page.waitForTimeout(1500);
          const full = 'https://mooc1.chaoxing.com/mooc-ans' + json.url;
          await page.evaluate(
            ({ field, html }) => {
              const ta = document.querySelector(`textarea[name="${field}"]`);
              if (ta && !ta.value.includes('objectId=')) ta.value += html;
            },
            { field: item.field, html: `<p>${item.label || '附件'}：<a href="${full}">${fileName}</a></p>` },
          );
          attachmentResults.push({ field: item.field, path: fileName, ok: true, objectId: json.objectId, url: full, clickedConfirm: inserted });
        } catch (e) {
          attachmentResults.push({ field: item.field, path: fileName, ok: false, error: String(e.message).slice(0, 180) });
          await page.keyboard.press('Escape').catch(() => {});
        }
      }
    }

    // 只填不交：用于在真正提交前确认“内容、图片和附件确实进了页面”
    if (args.verifyOnly) {
      const readback = await page.evaluate(() => {
        const ta = [...document.querySelectorAll('textarea[name^="answer"]')].map((e) => ({
          name: e.getAttribute('name'),
          chars: (e.value || '').length,
          head: (e.value || '').slice(0, 120),
          imgCount: (e.value || '').split('<img').length - 1,
        }));
        const editors = [...document.querySelectorAll('.edui-body-iframe, .edui-editor iframe')].map((fr) => {
          try {
            const body = fr.contentDocument?.body;
            return {
              text: (body?.innerText || '').replace(/\s+/g, ' ').slice(0, 100),
              imgCount: body ? body.querySelectorAll('img').length : null,
            };
          } catch {
            return { text: '(跨域)', imgCount: null };
          }
        });
        const form = document.querySelector('form#submitForm');
        let serialized = [];
        if (form) {
          try {
            serialized = [...new FormData(form).entries()]
              .filter(([k]) => /^answer/.test(k))
              .map(([k, v]) => ({ field: k, chars: String(v).length, imgCount: String(v).split('<img').length - 1, head: String(v).slice(0, 70) }));
          } catch {
            /* ignore */
          }
        }
        return { textareas: ta, editors, formAnswerFields: serialized };
      });
      return {
        ok: true,
        mode: 'verifyFill（只填不交：内容与图片已写入页面，但未点击任何提交/保存按钮）',
        taskUrl,
        pageUrl: page.url(),
        fillResults,
        imageResults,
        attachmentResults,
        readback,
      };
    }

    const fillOk = fillResults.filter((f) => f.ok).length;
    if (fillOk === 0) return { ok: false, error: '一个字段都没填进去，已中止，未提交', fillResults };

    // 取证：把作业相关的请求/响应都记下来，避免“自以为提交成功”
    const netLog = [];
    page.on('request', (req) => {
      if (/addStudentWork|submitWork|saveWork|dowork/i.test(req.url())) {
        netLog.push({ dir: 'req', method: req.method(), url: req.url().slice(0, 180) });
      }
    });
    page.on('response', async (res) => {
      if (/addStudentWork|submitWork|saveWork/i.test(res.url())) {
        let body = '';
        try {
          body = (await res.text()).replace(/\s+/g, ' ').slice(0, 400);
        } catch {
          /* ignore */
        }
        netLog.push({ dir: 'res', status: res.status(), url: res.url().slice(0, 180), body });
      }
    });

    // 提交：优先直接调用页面自己的 submitValidate()，与点按钮等价，但不受选择器变化影响
    let clicked = await page
      .evaluate(() => {
        try {
          if (typeof submitValidate === 'function') {
            submitValidate();
            return true;
          }
        } catch {
          return false;
        }
        return false;
      })
      .catch(() => false);
    if (!clicked) {
      clicked = await page
        .getByText(/^(提交|交作业)$/)
        .first()
        .click({ timeout: 8000 })
        .then(() => true)
        .catch(() => false);
    }
    if (!clicked) return { ok: false, error: '填好了但没找到提交按钮，已中止（页面里仍是你填的内容，请人工确认）', fillResults };

    // 学习通的“确认提交？”是自定义 HTML 弹层，不是原生 confirm()，
    // 必须再点弹层里的“提交”按钮，否则请求根本不会发出（实测踩过）。
    await page.waitForTimeout(2500);
    const confirmLayer = await page.evaluate(() => {
      const isSubmitText = (el) => /^\s*提交\s*$/.test(el.textContent || '') && el.children.length === 0;
      const containers = [
        ...document.querySelectorAll('[class*=layer],[class*=popup],[class*=mask],[class*=dialog],[class*=tips],[id*=popup],[id*=layer]'),
      ];
      for (const c of containers) {
        const btns = [...c.querySelectorAll('a,button,div,span')].filter(isSubmitText);
        if (btns.length) {
          btns[btns.length - 1].click();
          return { ok: true, where: 'layer', container: (c.className || c.id || '').toString().slice(0, 60) };
        }
      }
      // 兜底：全页找“提交”，排除主按钮（主按钮的 onclick 是 submitValidate）
      const all = [...document.querySelectorAll('a,button,div,span')].filter(
        (el) => isSubmitText(el) && !/submitValidate/.test(el.getAttribute('onclick') || ''),
      );
      if (all.length) {
        all[all.length - 1].click();
        return { ok: true, where: 'fallback' };
      }
      return { ok: false };
    });
    if (confirmLayer.ok) await page.waitForTimeout(3000);

    await page.waitForTimeout(9000);
    const after = await page.evaluate(() => {
      const txt = (document.body.innerText || '').replace(/\s+/g, ' ');
      return {
        url: location.href,
        text: txt.slice(0, 600),
        tail: txt.slice(-400),
        layers: [...document.querySelectorAll('.layui-layer-content, .popup, .toast, .tips, .maskBox, #popup_content')]
          .map((e) => (e.textContent || '').trim())
          .filter(Boolean)
          .join(' | ')
          .slice(0, 400),
        stillEditable: Boolean(document.querySelector('textarea[name^="answer"], .edui-editor')),
      };
    });

    const submitRes = netLog.filter((n) => n.dir === 'res');
    const looksSubmitted =
      submitRes.some((r) => /"status"\s*:\s*true|success|提交成功|保存成功/i.test(r.body || '')) ||
      /提交成功|已完成|已提交/.test(after.text + after.layers) ||
      after.stillEditable === false;

    return {
      ok: looksSubmitted,
      submitted: looksSubmitted,
      fillResults,
      after,
      dialogs,
      confirmLayer,
      netLog,
      warning: looksSubmitted ? undefined : '页面没有给出成功标志，提交很可能没生效——请勿只信工具返回的 ok',
    };
  } finally {
    await ctx.close().catch(() => {});
  }
}

/**
 * 批量扫描多门课程的作业（复用同一个浏览器实例，避免每门课都重启浏览器）。
 * 只读：只进课程页、点“作业”标签、读列表。
 */
async function scanHomework(args) {
  const courses = Array.isArray(args.courses) ? args.courses : [];
  const cpi = String(args.cpi || '');
  const ctx = await launch(path.join(os.homedir(), '.chaoxing-mcp', 'edge-profile'), true);
  const results = [];
  try {
    for (const co of courses) {
      const entry = { courseId: String(co.courseId), classId: String(co.classId), name: co.name ?? null };
      try {
        const frame = await openWorkList(ctx, { courseId: entry.courseId, classId: entry.classId, cpi });
        if (!frame) {
          entry.error = '没找到作业列表 iframe';
        } else {
          const data = await frame.evaluate(() => {
            const parse = (href) => {
              try {
                const u = new URL(href);
                return { workId: u.searchParams.get('workId'), answerId: u.searchParams.get('answerId') };
              } catch {
                return {};
              }
            };
            return {
              progress: (document.querySelector('.work-progress-box')?.textContent || '').replace(/\s+/g, ' ').trim(),
              works: [...document.querySelectorAll('li[data]')].map((li) => {
                const href = li.getAttribute('data') || '';
                return {
                  title: (li.querySelector('.right-content p')?.textContent || '').trim() || null,
                  status: (li.querySelector('.status')?.textContent || '').trim() || null,
                  remaining: (li.querySelector('.time')?.textContent || '').trim() || null,
                  timeClass: (li.querySelector('.time')?.className || '').trim() || null,
                  taskUrl: href || null,
                  ...parse(href),
                };
              }),
            };
          });
          entry.progress = data.progress;
          entry.works = data.works;
        }
      } catch (e) {
        entry.error = String(e.message || e).slice(0, 150);
      }
      results.push(entry);
    }
    return { ok: true, scanned: results.length, results };
  } finally {
    await ctx.close().catch(() => {});
  }
}

const ACTIONS = { listHomework, getHomework, submitHomework, scanHomework };

async function main() {
  const raw = (process.argv[2] || (await readStdin()) || '').trim();
  if (!raw) throw new Error('缺少任务 JSON');
  const task = JSON.parse(raw);
  const fn = ACTIONS[task.action];
  if (!fn) throw new Error(`未知 action: ${task.action}`);

  const result = await fn(task);
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

main().catch((err) => {
  process.stdout.write(`${JSON.stringify({ ok: false, error: String(err.message || err).slice(0, 500) })}\n`);
  process.exitCode = 1;
});
