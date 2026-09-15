# 学习通接口实测记录（2026-09-14）

只记录**影响实现决策**的结论。所有"实测"都是在真实账号上验证过的，不是推测。

## 登录

| 方式 | 说明 |
| --- | --- |
| 扫码（推荐） | `passport2.chaoxing.com/login?fid=&newversion=true&refer=...`，用 `scripts/browser-login.cjs` 开独立 Edge 窗口 |
| 账号密码 | `POST passport2.chaoxing.com/fanyalogin`，字段 `fid=-1&uname=&password=&refer=...&t=true`。返回 `{"status":true}` 成功，`{"status":false,"msg2":"用户名或密码错误"}` 表示凭据错。部分学校要验证码/二次验证 |

**Cookie 性质**：`_uid`/`_d`/`uf` 是**会话级 Cookie**，浏览器进程一关就不落盘。
所以不要把"浏览器 profile 里还有登录态"当成前提，必须显式保存 Cookie 字符串
（`browser-login.json`），每次注入。

## 收件箱（找待办的入口）

```
i.chaoxing.com/base  →  导航里"收件箱"元素的 dataurl 属性
  → https://notice.chaoxing.com/pc/notice/myNotice?s=<会话令牌>
```

页面按时间倒序渲染，每条 `<li>` 的文本形如
`作业:《课程名》作业标题 09-14(星期一) 16:48 发件人：学习通知`。
`s` 令牌来自基页面，不能自己拼。

## 作业列表

### 老接口（已废弃，不要用）
```
GET mooc1-2.chaoxing.com/work/getAllWork?classId=&courseId=&isdisplaytable=2&mooc=1&ut=s&enc=
  → 返回错误页「您长时间没有操作，或没有此页面访问权限，请尝试重新进入课程[3004]」
```

### 老版课程页（`mooc-ans`）
必须先进课程页建立上下文，再点"作业"，列表在 iframe 里：
```
课程页  mooc1-2.chaoxing.com/mooc-ans/visit/stucoursemiddle?courseid=&clazzid=&vc=1&cpi=&ismooc2=1&v=2
列表页  mooc1.chaoxing.com/mooc2/work/list?courseId=&classId=&cpi=&ut=s&t=&stuenc=&enc=
```
- `cpi` = 用户 personid，出现在课程链接里。
- `stuenc` / `enc` **每次页面刷新都变**，且缺参数会回 `无权限的操作`。
- 已穷举验证：`enc` 不是 `md5(courseId+classId+...)` 之类的简单派生，不要尝试自己算。
- 列表项是 `<li data="<详情页URL>" onclick="goTask(this)">`，`data` 里带 `workId`/`answerId`/`enc`。

### 新版 Vue 课程页（`mooc2-ans-vue`）—— 没有"作业"入口
课程页会跳到 `mooc2-ans.chaoxing.com/mooc2-ans-vue/fanyav3/stu?...`，
导航只有 首页/章节/课程图谱/AI工作台/学习资源库。作业列表走 JSON 接口：

```
GET mooc1-api.chaoxing.com/mooc-ans/work/api/task?courseId=&classId=&pageNum=1&pageSize=100
→ {"total":2,"status":true,"data":[{"workId","answerId","title","stuStatus","startTime","endTime","taskUrl"},...]}
```

**`stuStatus` 语义（实测）**：
- `0` = 未交
- `1` = **打开过但可能一道题都没做**（答案字段全空）——不要当已完成
- `4` = 已提交（待批阅或已批阅）

`endTime=0` 表示没有截止时间。列表顺序即发布时间倒序。

### 判断"是否真的做了"的唯一可靠方法
打开作答页，读 `textarea[name^="answer"]` / `input[name^="answer"]` 的 `value`：
**全为空 = 没做**。状态码只能作为筛选，不能作为结论。

## 作答页

```
task 页  mooc1.chaoxing.com/mooc-ans/mooc2/work/task?courseId=&classId=&cpi=&workId=&answerId=&enc=
  → 302 到 .../mooc2/work/dowork?...&standardEnc=...
```

结构：
- 题目容器：`div.questionLi[id^="question"]`，属性 `data` = questionId、`typename` = 题型
  （外层的 `div.TiMu` 是整页容器，不是单题容器）
- 题干正文可能放在容器内的兄弟节点（`H2` + `OL`）里，**只读 `h3` 会漏掉大部分小题**
- 答案字段：
  - 选择题/判断题：`input[type=hidden][name="answer<qid>"]`，**不是 radio**
  - 简答题：`textarea[name="answer<qid>"]` + EdUI 富文本编辑器
- 选项：`div[qid="<qid>"][onclick="addChoice(this)"]`，内部 `span[data]` 才是真实取值
  - 选择题 `data` = `A`/`B`/...
  - 判断题 `data` = `true`/`false`（页面上显示的是 A 对 / B 错）
  - **正确做法是点选项 div，让页面的 `addChoice()` 自己写值**，不要手填 hidden
- 提交按钮：`<a onclick="submitValidate()">提交</a>`；`onclick="saveWork()"` 是暂时保存
- 提交次数限制在隐藏域 `#limitWorkSubmitTimes`（实测见过 100）

## 提交

1. 调用页面自己的 `submitValidate()`（等价于点按钮，且不受选择器变化影响）。
2. **"确认提交？"是自定义 HTML 弹层**，不是原生 `confirm()`。
   必须再点弹层里的"提交"按钮，否则请求根本不发出（Playwright 对原生 dialog 的默认 dismiss
   也会导致同样后果，所以两条路径都要处理）。
3. 成功后页面跳到 `.../mooc2/work/prompt?...`，正文出现"提交成功 等待教师批阅 提交时间"，
   自动判分的作业直接显示分数。
4. **取证**：监听 `/addStudentWork|submitWork/` 的请求与响应，配合页面文本判断。
   只凭"点击成功"就返回 ok 会产生假阳性（实测踩过：返回成功但作业仍是未交）。

## 上传：图片与附件

### 下载老师给的附件（docx / zip）
附件卡片在页面里是 `<iframe filename="实验二.docx" objectid="...">`——
**文件名在 iframe 元素上，不在 iframe 内部**（内部只有 objectid）。

下载走"点开预览页 → 拿预览页的下载链接"：

1. `page.$$('iframe[filename]')` 找到目标附件，`await handle.contentFrame()` 进它的 frame，
   对内部 `.attach` 调 `.click()` → 弹出预览页（用 `ctx.waitForEvent('page')` 接住）。
2. 预览页里找文字为"下载"的 `<a href>`，那就是 `d0.cldisk.com/download/<objectId>?at_=&ak_=&ad_=&fn=` 签名直链。
3. **用 `ctx.request.get(href, { headers: { referer: preview.url() } })` 取文件**，
   然后 `fs.writeFileSync(名字, await res.body())`。

不要用这两种方式，都会失败：
- 直接 `fetch` 那个 cldisk 直链 → 403（签名与请求来源绑定）
- 监听 `download` 事件再 `saveAs` → 预览页会自行关闭，下载被取消
  （`Target page, context or browser has been closed`）

另外：点 **zip** 附件的卡片会让主页面直接消失，此时连 `page.waitForTimeout` 都会抛错，
记得用 try/catch 兜住，或改用上面的预览页方式（预览页 URL 形如
`/mooc-ans/ueditorupload/read?objectId=<id>&fileOriName=<urlencoded 文件名>`，
可以直接 `page.goto` 打开）。

签名参数来自页面脚本，每次加载都不同：
```js
window.uploadEnc            // 签名
window.uid                  // 用户 uid
window.UEDITOR_CONFIG.imageUrl  // 图片上传地址（已带 enc2/uid）
window.UEDITOR_CONFIG.fileUrl   // 附件上传地址
```

### 图片（可用，适合 UML 图等）
```
POST mooc1.chaoxing.com/upload-ans/ueditorupload/upload?t=<ts>&enc2=<uploadEnc>&uid=<uid>&uploadtype=work
字段名 upfile → {"state":"SUCCESS","url":"https://p.ananas.chaoxing.com/star3/origin/xxx.png"}
```
上传成功后用编辑器自己的 API 插入：`UE.instants[...].execCommand('insertimage', {src})` 然后 `sync()`。
**注意**：`execCommand` 成功后再直接改编辑器内部 `body.innerHTML` 会插入两次，要回读确认后跳过。

### 附件（必须走 UI，不能直接 fetch）
直接 POST 到 `.../ueditorupload/attachment?uploadtype=work&source=1&enc2=&t=` 会返回
`{"state":"no permission","status":false}`——服务端校验请求来源。

唯一可行路径是复用编辑器的"附件"对话框：
1. 点 `.edui-for-attachment_new`（用真实鼠标事件，`element.click()` 不一定触发）
2. 对话框是 iframe：`.../dialogs/attachment_new/attachment.html`
3. 对 iframe 内的 `input[name="file"]` 调用 Playwright 的 `setInputFiles`（webuploader 的隐藏输入）
4. 等 `ueditorupload/attachment` 的响应 `state=SUCCESS`
5. 附件会自动插入编辑器；回读确认答案字段里出现 `attach-iframe` / `objectid`

## 撤回/修改
提交后页面提供"修改答案"入口，作业通常允许多次提交（实测 `limitWorkSubmitTimes=100`），
所以内容有误可以重交，不必担心一次定生死——但仍应先核验再提交。
