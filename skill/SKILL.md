---
name: chaoxing-homework
description: 完成学习通（超星）作业：查收件箱待办、核验真实状态、解题、按题型要求提交（文字/图片/文档）、归档产物。当用户要求检查、完成或提交学习通作业时使用。不适用于考试、签到、讨论区等其他学习通功能。
---

# 学习通作业自动化

目标：把学习通里的作业**真正做完并提交**，产物归档到本地，全程不碰用户原有文件与开发环境。

## 前置检查（缺什么先修什么）

1. **登录态**：`%USERPROFILE%\.chaoxing-mcp\browser-login.json` 是否存在且未过期。
   过期就运行 `scripts/browser-login.cjs`——它会打开一个独立 Edge 窗口让用户扫码，
   取到的 Cookie 只写进该文件（stdout 只输出 Cookie 名字，不回显值）。
2. **Node 20+**：Playwright 的要求。若系统 Node 是 18，用运行时自带的
   `%USERPROFILE%\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe`
   执行 `scripts/` 下所有脚本。
3. 脚本已内置 Playwright 的候选路径，找不到会明确报错，不要静默失败。

## 硬规则（每次都适用，不由任务大小放宽）

- **产物只写到 `./xuexitong-output\<作业名称>\`**。临时文件标记为临时并在收尾时清理，
  且只清理自己创建的文件；用户原有的文件一律不动。
- **不动用户的开发环境**。需要 JDK、Tomcat 等环境时，先试本机版本是否兼容；
  兼容就用本机版本。必须另装时解压到独立目录，不改 PATH、不改系统环境变量。
- **提交是不可逆的外部动作**：先核验内容真的进了页面，再提交；提交后必须拿到成功证据。
  工具返回 `ok: true` 不算成功（历史上出现过假阳性）。
- **交文档或图片的作业，答题框里不要留多余文字**。

## 主流程

### 1. 找出近期待办
收件箱就是作业通知流：在 `i.chaoxing.com/base` 的导航里找"收件箱"的 `dataurl` 属性，
形如 `notice.chaoxing.com/pc/notice/myNotice?s=<令牌>`。列表按时间倒序，
取近 N 天内形如 `作业:《课程名》作业标题` 的条目。这比逐门课扫描快得多，不要遍历全部课程。

### 2. 核验真实状态（最容易搞错的一步）
**不要只看状态码**。打开作答页，读 `textarea/input[name^="answer"]` 的 value：

- 列表 `status=未交` → 没做
- 接口 `stuStatus=0` → 没做；`1` → **只是打开过，答案字段可能全空**；`4` → 已提交
- 所有答案字段 value 长度为 0 → 实际没做，要补做

### 3. 取题目
用 `scripts/browser-task.cjs` 的 `getHomework`。**题面经常不在题干里**：

- `attachments[]` 有 docx/pdf → 下载后用 `read-docx.cjs` 读正文；
  加 `--images <目录>` 导出内嵌图片——很多题目的"示例代码/预期效果"就是图片，
  不导出就只能看到"1. (简答题)"这种空壳。
- `images[]` → 下载后直接看图（需要 Cookie 时带 Referer 取）。

### 4. 作答
答案必须落到页面**真实的字段名**上（`inputs[].name`）。字段类型、图片题、文档题、
环境截图题的处理方式见 [references/deliverable-formats.md](references/deliverable-formats.md)。

### 5. 提交并取证
- 提交前用 `verifyOnly` 回读页面，确认文字/图片/附件真的进了表单。
- 提交后检查页面是否出现"提交成功""分数"等成功标志；没有证据就当作失败并报告。
- 实际提交需要用户明确同意（本环境默认只读，提交靠配置开关或环境变量临时打开）。

## 最容易踩的坑

| 现象 | 真实原因 |
| --- | --- |
| 课程页找不到"作业"入口 / 点击超时 | 新版 Vue 课程页（`mooc2-ans-vue`），没有该入口，必须走 JSON 接口 |
| "无权限的操作" / `[3004]` | 老接口 `/work/getAllWork` 已废弃，或缺少 `stuenc`/`enc`（每次刷新都变） |
| 点了提交但状态没变 | "确认提交？"是自定义 HTML 弹层，不是原生 `confirm()` |
| 附件上传返回 `no permission` | 直接 fetch 会被服务端拒；必须走编辑器自己的"附件"对话框 |
| 判断题填 A/B 无效 | 页面 `data` 是 `true`/`false`，应点选项让页面自己算 |
| 只抓到了部分小题 | 题干正文在 `h3` 之外的兄弟节点（`H2`+`OL`），要读整个题目容器 |

接口细节与实测结论见 [references/chaoxing-apis.md](references/chaoxing-apis.md)。

## 脚本清单

| 脚本 | 用途 |
| --- | --- |
| `browser-task.cjs` | 核心引擎：`listHomework` / `getHomework` / `submitHomework` / `scanHomework`，支持图片与附件 |
| `browser-login.cjs` | 扫码登录，写 `browser-login.json` |
| `read-docx.cjs` | 读 docx 正文；`--images` 导出内嵌图片 |
| `make-docx.cjs` | 用 JSON 规格生成 docx 报告（标题/正文/表格/代码块/插图） |
| `render-uml.cjs` | 把类图渲染成 PNG（纯 SVG + 浏览器截图，无需 PlantUML） |
| `tomcat-run.cjs` | 便携启停 Tomcat，用于产出真实运行截图 |
| `code-screenshot.cjs` | 把源码渲染成 IDE 风格截图（等宽字体+行号），用于"代码截图"要求 |

调用方式（用 Node 20+ 执行，任务 JSON 从 stdin 传入）：

```bash
echo '{"action":"listHomework","courseId":"...","classId":"...","cpi":"..."}' \
  | "<node20>" scripts/browser-task.cjs
```

## 用户档案（填写文档模板时用）

把这里改成你自己的信息，填文档模板时会用到：

- 姓名：<你的姓名>
- 学号：<你的学号>
- 班级：<你的班级>
