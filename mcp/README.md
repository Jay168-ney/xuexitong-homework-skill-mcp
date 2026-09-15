# 学习通 MCP（chaoxing-mcp）

本地运行的学习通（超星）MCP 服务：抓课程、抓作业清单、抓作业题目，并可在你明确同意后提交答案。

设计优先级是**安全 > 可控 > 方便**：默认只读、出站域名白名单、密钥全程脱敏、**不提供任何文件操作工具**。

---

## 1. 安全保证（写在代码里，不靠模型自觉）

| 保证 | 实现方式 | 代码位置 |
| --- | --- | --- |
| 不能乱删/乱改你的文件 | 删除能力只作用于「本 MCP 自己创建、且登记在清单里」的临时文件；没有命令执行、没有递归删除、没有通配删除 | `src/workspace.js` → `cleanupHomeworkFiles()` |
| 不能越界写文件 | 所有文件操作强制落在作业根目录内，`..` / 绝对路径 / 盘符路径 / 未登记文件夹一律拒绝 | `src/workspace.js` → `assertInside()` / `assertFolderName()` |
| 清理必须人工复核 | 默认 `dryRun` 只列清单；执行需 `confirm=true` + `confirmFolder` 与文件夹名完全一致；默认移入 `.trash` 可恢复而不是真删 | `src/workspace.js` + `cx_homework_cleanup` |
| 不泄露到第三方 | 所有出站请求强制域名白名单，重定向**每一跳**都重新校验，非白名单直接抛错 | `src/safety.js` → `assertAllowedUrl()`，`src/http.js` → `request()` |
| 不泄露凭据 | Cookie / 密码 / token 在任何对外输出与审计日志中一律 `[REDACTED]` | `src/safety.js` → `redactString()` / `redactValue()` |
| 不误提交 | 默认 `allowSubmit=false`（只读）；开启后仍需 `confirm === workId` 且 `dryRun=false` 才真正提交 | `src/index.js` → `cx_submit_homework` |
| 不打爆账号 | 令牌桶限流（默认 30 请求/分钟） | `src/safety.js` → `RateLimiter` |
| 可追溯 | 审计日志只记“做了什么”，不含任何密钥 | `~/.chaoxing-mcp/audit.log` |

白名单域名：`*.chaoxing.com`、`*.chaoxingusercontent.com`、`*.xuexitong.com`。
除此之外的任何域名（包括 `chaoxing.com.evil.com` 这类伪装域）、IP 直连、URL 内嵌账号密码、非 http/https 协议，全部拒绝。

关于 `http://`：学习通自己是 http/https 混用的（`mooc2-ans` 会 302 到 `http://passport2.chaoxing.com/...`
再 301 回 https，老域名 `fanya.chaoxing.com` 常年跑在 http 上）。如果一律禁止 http，正常流程会被自己的
安全策略掐断——这是实测出来的，不是猜的。所以现在的策略是：**默认允许白名单域名内的 http，但绝不放宽域名**。
代价是 http 跳转时 Cookie 明文传输，这与你在浏览器里访问学习通时的暴露面相同。
想切回严格 https-only：把 `config.json` 里的 `allowInsecureHttp` 改成 `false`（部分老页面会失败）。

---

## 2. 安装

需要 Node.js ≥ 18.17（本机已有 v18.20.4）。

```powershell
cd "C:\path\to\chaoxing-mcp"
npm install
npm run selftest   # 17 项离线自检：脱敏 / 白名单 / 解析器
npm run smoke      # 端到端：真起一次 stdio MCP，校验工具集与安全边界
```

---

## 3. 接入 Codex（`~/.codex/config.toml`）

```toml
[mcp_servers.chaoxing]
command = "node"
args = ["C:\\path\\to\\chaoxing-mcp\\src\\index.js"]

[mcp_servers.chaoxing.env]
CHAOXING_MCP_HOME = "C:\\Users\\<你的用户名>\\.chaoxing-mcp"
```

重启 Codex 后即可用 `cx_*` 工具。

## 4. 接入 Claude Desktop

`%APPDATA%\Claude\claude_desktop_config.json`：

```json
{
  "mcpServers": {
    "chaoxing": {
      "command": "node",
      "args": ["C:\\path\\to\\chaoxing-mcp\\src\\index.js"],
      "env": { "CHAOXING_MCP_HOME": "C:\\Users\\<你的用户名>\\.chaoxing-mcp" }
    }
  }
}
```

---

## 5. 第一次使用

### 推荐：Cookie 登录（不存密码）

1. 浏览器登录 `https://i.chaoxing.com`。
2. F12 → Network → 点任意一个请求 → 复制 **Request Headers 里的 Cookie 整行**。
3. 对模型说：

```
用 cx_login_cookie 登录，cookie 是：<粘贴>
```

工具会把 Cookie 存到 `%USERPROFILE%\.chaoxing-mcp\session.json`（600 权限），并且**只回显 Cookie 的名字，不回显值**。Cookie 过期后重新复制即可。

### 备选：账号密码登录

```
用 cx_login_password 登录，账号 xxx，密码 xxx
```

密码只在本进程内存里用于一次请求，不落盘、不写日志。已实测 `passport2.chaoxing.com/fanyalogin` 可达并返回结构化结果；但部分学校要求验证码/二次验证，这种情况下请改用 Cookie 方式。

---

## 6. 完成作业的标准流程

```
cx_status                 →  看是否已登录、当前是否只读模式
cx_list_courses           →  拿到 courseId + classId
cx_list_homework          →  作业清单：标题 / 状态 / 剩余时间 + 每次作业的 taskUrl
cx_get_homework           →  题目 + 选项 + 附件/图片 + 每道题的真实字段名
cx_homework_workspace     →  在 D:\homework-output 下用作业名称建文件夹，写“作业信息.md”备注
cx_write_homework_file    →  把答案/过程写进去（keep=false 的标为临时文件）
cx_homework_cleanup       →  先 dryRun 审核清单，确认后再清理临时文件
cx_save_answers           →  把答案草稿存到本地，先自己检查一遍
cx_submit_homework(dryRun) → 浏览器里预检字段映射，不修改页面、不点任何按钮
cx_submit_homework        →  确认无误后才真正提交（需 allowSubmit + confirm=workId）
```

### 6.1 为什么作业这块走浏览器

实测（2026-09-14）结论：

- 老接口 `mooc1-2.chaoxing.com/work/getAllWork` 现在返回 `[3004] 请尝试重新进入课程`，已经不可用。
- 新版作业列表在课程页的 **iframe** 里动态加载，地址是
  `mooc1.chaoxing.com/mooc2/work/list?courseId=..&classId=..&cpi=..&stuenc=..&enc=..`，
  其中 `stuenc`/`enc` **每次刷新都变**（实测两次值不同），而且缺参数会直接回 `无权限的操作`。
- `enc` 不是 `md5(courseId+classId+...)` 之类的简单派生（已用排列组合穷举验证过，无命中）。
- 作答页地址是 `mooc1.chaoxing.com/mooc-ans/mooc2/work/task?...`，会跳到 `/mooc2/work/dowork`；
  题目容器是 `div.questionLi[id^=question]`；提交表单是
  `/mooc-ans/work/addStudentWorkNewWeb?...&token=..`，**token 只有页面里有**。

所以作业列表、题目、提交三件事都交给真实浏览器完成（`tools/browser-task.cjs`），
好处是：改版不容易失效、`token` 这类参数全程留在浏览器里、不经过 MCP 的输出层。
课程列表仍然走 HTTP（快，且实测稳定）。

Playwright 需要 Node 20+，而 MCP 主进程可能跑在 Node 18 上，所以 MCP 会自动探测一个
Node 20+ 来启动浏览器子进程（顺序：环境变量 `CHAOXING_NODE_BIN` → Codex 运行时自带的 Node → PATH 里的 node）。
探测不到时工具会明确告诉你怎么修。

### 6.2 会话过期后怎么重新登录

```
node tools/browser-login.cjs          # 打开独立 Edge 窗口，登录后自动把 Cookie 写到本地文件
```

然后让模型调用 `cx_login_cookie`（Cookie 值从 `%USERPROFILE%\.chaoxing-mcp\browser-login.json` 读取，
不会出现在终端或对话里）。也可以自己 F12 复制 Cookie 手动调用 `cx_login_cookie`。

`cx_get_homework` 返回的 `inputNames` 是关键：不同学校/版本页面字段命名不同，提交时请用这些真实字段名，例如：

```json
[
  { "field": "answer900123456", "value": "A" },
  { "questionId": "900123457", "value": ["B", "C"] }
]
```

---

## 7. 工具清单

| 工具 | 作用 | 是否写操作 |
| --- | --- | --- |
| `cx_status` | 配置、登录态、安全开关（无密钥明文） | 只读 |
| `cx_login_cookie` | 用浏览器 Cookie 登录（推荐） | 写本机 session |
| `cx_login_password` | 账号密码登录 | 写本机 session |
| `cx_logout` | 清空会话（覆盖写空文件，**不删文件**） | 写本机 session |
| `cx_list_courses` | 列出课程与班级 id | 只读 |
| `cx_list_homework` | 列出课程作业（浏览器抓取）+ taskUrl | 只读 |
| `cx_get_homework` | 题目、选项、附件、图片、真实字段名 | 只读 |
| `cx_save_answers` | 保存答案草稿到本地 | 写本机草稿 |
| `cx_submit_homework` | 预检/提交作业（默认浏览器预检） | 可能提交 |
| — | 另有 `tools/browser-login.cjs`（扫码登录）、`tools/browser-task.cjs`（浏览器工作进程）、`tools/probe-page.cjs`（改版排障） | 工具脚本 |
| `cx_debug_fetch` | 白名单域名的只读 GET，页面改版时排障 | 只读 |
| `cx_workspace_info` | 列出作业目录下的文件夹（区分托管/未托管、保留/可清理文件） | 只读 |
| `cx_homework_workspace` | 用作业名称建文件夹 + 写“作业信息.md”备注 | 写本地 |
| `cx_write_homework_file` | 把作业产物写进该文件夹（可标记 `keep=false` 为临时文件） | 写本地 |
| `cx_homework_cleanup` | 审核并清理临时文件（默认只列清单，默认移入 `.trash` 可恢复） | 受限清理 |

---

## 7.1 作业产物与清理规则（重要）

作业产物统一放在 `D:\homework-output\<作业名称>\`，文件夹名就是作业名称，里面还会自动生成一份
`作业信息.md` 作为备注（课程 ID、作业 ID、截止时间、提交状态、归档时间）。

一次作业的标准动作：

```
cx_homework_workspace   →  用作业名称建文件夹（同名不同作业会自动加 ID 前缀，绝不覆盖）
cx_write_homework_file  →  写产物：keep=true 是要保留的（默认），keep=false 是临时文件
cx_workspace_info       →  随时审核：哪些文件夹是托管的、各有多少保留/可清理文件
cx_homework_cleanup     →  默认 dryRun：只列出“将清理”和“将保留”两份清单给你核对
cx_homework_cleanup     →  确认后 dryRun=false + confirm=true + confirmFolder=<文件夹名>
```

清理这一环有四道锁，任何一道不满足都不动文件：

1. **只认清单**：只有登记在 `.mcp-manifest.json` 且 `keep=false` 的文件才可能被清理。
   你原有的文件、别人建的文件、没有登记的文件，代码里根本没有删除入口。
2. **只在自己家里**：目标路径必须严格位于该作业文件夹内，且只处理常规文件，目录一律跳过。
3. **双重确认**：`confirm=true` 且 `confirmFolder` 必须与文件夹名逐字一致。
4. **默认可恢复**：默认 `mode=quarantine`，文件被移进 `<作业文件夹>\.trash\<时间戳>\`；
   只有显式 `mode=delete` 才永久删除，而且是一次只删一个已知文件，没有递归。

清理结束后会顺手收掉「因为文件被移走而变空的子目录」。这一步只会对空目录调用 rmdir——
rmdir 对非空目录必然失败，所以**结构上不可能删到数据**；`.trash` 和作业文件夹本身永不参与。

另外，`cx_workspace_info` 会把「不是本 MCP 创建的文件夹」标成 `managed=false`——那些目录里的东西，
清理工具永远不会碰。清理动作全部记进审计日志。

---

## 7.2 交图 / 交文档 / 跑环境（2026-09 实测补充）

### 怎么定位"最近要交哪些作业"
学习通个人空间的**收件箱**就是作业通知流，地址在 `i.chaoxing.com/base` 的导航里（`dataurl` 属性）：

```
https://notice.chaoxing.com/pc/notice/myNotice?s=<会话令牌>
```

列表按时间倒序，每条形如 `作业:《课程名》作业标题 09-14(星期一) 16:48`，
只需取近 N 天的"作业"条目，再按课程查作业状态，比逐门课扫描快得多。

### 交图片（UML 等需要画图的题）
编辑器上传接口（带页面签名）：

```
POST https://mooc1.chaoxing.com/upload-ans/ueditorupload/upload?t=<ts>&enc2=<window.uploadEnc>&uid=<uid>&uploadtype=work
字段名 upfile，返回 {"state":"SUCCESS","url":"https://p.ananas.chaoxing.com/star3/origin/xxx.png"}
```

拿到 URL 后用编辑器自己的 `execCommand('insertimage')` 插入即可。
`cx_submit_homework` 的 `images` 参数已经封装好这一步。

类图渲染用 `tools/render-uml.cjs`（纯 SVG + 浏览器截图，不需要 PlantUML/Graphviz）：
`node tools/render-uml.cjs <输出目录>` → 生成 `uml-classdiagram.png`。

### 交文档（docx 模板类作业）
**坑**：直接用 fetch 往 `ueditorupload/attachment` 传文件会返回 `{"state":"no permission"}`，
服务端校验请求来源。只有走编辑器自己的"附件"对话框（webuploader 在独立 iframe 里发起请求）
才会被接受。所以实现是复用真实 UI 流程：点"附件"按钮 → 往对话框的 `input[name=file]` 塞文件
→ 等上传成功 → 点"确定"，然后把附件标记写进答案字段。`cx_submit_homework` 的 `attachments` 参数已封装。

生成 docx 报告用 `tools/make-docx.cjs`（零依赖，自己写 OOXML + ZIP，支持标题/正文/表格/代码块/插图）：

```
node tools/make-docx.cjs <spec.json> <输出.docx>
```

读取 docx 附件（题目常以 docx 给出）用 `tools/read-docx.cjs`，加 `--images <目录>` 还能导出内嵌图片
（很多题目的"示例代码/预期效果"就是图片，不导出就看不懂题）。

### 跑真实环境截图
`tools/tomcat-run.cjs` 便携启停 Tomcat（不安装、不改 PATH、不动系统环境变量）：

```
node tools/tomcat-run.cjs start <CATALINA_HOME> <JAVA_HOME>
node tools/tomcat-run.cjs stop  <CATALINA_HOME>
```

实测：本机 JDK 26 + Tomcat 9.0.121 完全兼容（文档要求 JDK 1.8 及以上），
无需为了作业降级或另装 JDK；部署到 `webapps/<项目名>/` 后即可用浏览器截图作为报告证据。

---

## 8. 关于“自动完成作业”的实话

抓取题目、整理答案、预览提交，这些都已经打通。但**提交接口是随版本变化的**：本题实现按经验尝试
`/work/addStudentWorkNew` 系列接口，如果返回不符合预期，工具会把每次尝试的原始响应带回来，
配合 `cx_get_homework` 的 `inputNames` 和 `cx_debug_fetch`，通常一两次就能对齐到你学校的实际页面。

另外两点建议：

- **别跳过 dryRun**。先看一遍要提交的字段，确认没问题再提交；答案质量请自己把关。
- **遵守你学校的学术规范**。把作业答案交给模型代写可能违反校规，请按你学校的要求使用。工具只负责把“你确认过的答案”送达页面。

---

## 9. 数据落在哪里 / 怎么彻底清理

```
%USERPROFILE%\.chaoxing-mcp\
├── config.json     # 开关与可选账号（示例文件自动生成）
├── session.json    # 登录 Cookie（0600）
├── audit.log       # 审计日志（无密钥）
└── answers\        # 你主动保存的答案草稿

D:\homework-output\                      # 作业产物根目录（可在 config.json 里改 workDir）
└── <作业名称>\                      # 每次作业一个文件夹，名字就是作业名称
    ├── 作业信息.md                  # 自动生成的备注：课程/作业 ID/截止时间/状态
    ├── 答案.md ...                  # 你标记为 keep=true 的产物（不会被清理）
    ├── .mcp-manifest.json           # 文件清单：只有这里登记且 keep=false 的才会被清理
    └── .trash\<时间戳>\             # 清理时移进来的回收目录，可手动恢复或删除
```

MCP 自己**从不删除**任何文件。要彻底清理，请你自己手动删除上面的目录；退出登录用 `cx_logout` 只会把 `session.json` 覆盖成空会话。

唯一的例外是 `cx_homework_cleanup`：它只会清理 `.mcp-manifest.json` 里登记且标了 `keep=false` 的临时文件，
默认移进 `.trash` 而不是真删，并且需要你双重确认。

---

## 10. 排障

| 现象 | 处理 |
| --- | --- |
| 课程列表为空、`loginLikelyExpired: true` | Cookie 过期，重新复制；或先浏览器访问一次学习通 |
| 作业清单解析不到 | 用 `cx_debug_fetch` 抓 `/work/getAllWork?...` 看真实返回，把内容发给我来适配 |
| 题目 `parseConfidence: low` | 页面结构变化或该作业是特殊题型，用 `cx_debug_fetch` 抓作业页 |
| 提交返回不像成功 | 把工具回传的 `attempts` 原始响应发给我，按你学校页面调整字段 |
| 想临时禁用提交 | `config.json` 里 `allowSubmit: false`，或环境变量 `CHAOXING_ALLOW_SUBMIT=false` |

## 11. 已知限制

- 不同学校的学习通版本差异较大，解析器为容错实现；遇到改版需要按实际页面微调。
- 验证码、滑块、二次验证、手机确认类登录无法自动化，请用 Cookie 方式。
- 只实现“作业”相关能力，不含考试、签到、讨论区等功能。
- 学习通自身 http/https 混用，因此默认允许白名单域名内的 http；需要严格 https 请设 `allowInsecureHttp: false`。
- 端点有效性已实测：`/work/getAllWork`、`/work/doHomeWorkNew`、`/visit/interaction` 在未登录时都正确 302 到登录页，
  说明路径是对的；但**带你自己账号的真实返回结构还没有验证过**，首次使用可能需要对解析器做微调。
- 本机 Python 仅 Windows 占位符，因此实现使用 Node.js。
