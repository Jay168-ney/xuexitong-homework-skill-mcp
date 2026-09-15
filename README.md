# 学习通自动完成作业 skill 和 mcp

一套用于学习通（超星）作业自动化的工具，分两部分：

| 目录 | 是什么 | 怎么用 |
| --- | --- | --- |
| `skill/` | Codex Skill：把整套作业流程（查待办 → 核验 → 解题 → 提交 → 归档）固化成可复用的指令 + 兜底脚本 | 放到 `~/.codex/skills/` 下，用 `$chaoxing-homework` 调用 |
| `mcp/` | MCP 服务器：14 个 `cx_*` 工具，带 schema、限流、审计日志与提交门控 | 注册到 `~/.codex/config.toml` 的 `[mcp_servers]` |

两者共用同一套浏览器自动化引擎，可以只用其中一个。

> **使用须知**：本工具用于自动化处理**你自己账号**的学习通作业流程。
> 是否使用、如何提交，请遵守你所在学校的学术规范和管理规定。

---

## 安全设计

这不是"能跑就行"的脚本，安全边界写在代码里：

1. **不做破坏性操作**：MCP 不提供任何文件删除/移动/执行命令的工具。唯一会清理文件的
   `cx_homework_cleanup` 只能处理**它自己创建、且登记在清单里标记为临时**的文件，
   默认还是移进 `.trash` 可恢复而非真删。
2. **出站域名白名单**：只允许 `*.chaoxing.com`、`*.chaoxingusercontent.com`、`*.xuexitong.com`；
   **重定向每一跳都重新校验**，杜绝"页面把我 302 到别处顺带把 Cookie 送出去"。
3. **密钥脱敏**：Cookie / 密码 / token 在任何返回内容和审计日志里都是 `[REDACTED]`。
4. **默认只读**：MCP 默认 `allowSubmit=false`，提交需要"配置开启 + `confirm` 等于 `workId`
   + `dryRun=false`"三个条件同时满足。
5. **提交前核验、提交后取证**：先回读页面确认内容真的进了表单，再提交；
   提交后必须拿到"提交成功/分数"这类证据，工具不会把"点了按钮"当成成功。
6. **本地数据不出机器**：登录凭据只写在 `%USERPROFILE%\.chaoxing-mcp\`，不外传。

## 环境要求

- **Node.js 20+**（Playwright 的要求；MCP 本体可跑在 18+）
- **Playwright**（`npm i -D playwright` 并 `npx playwright install edge`，
  或直接使用 Codex 运行时自带的版本——脚本会自动探测）
- 浏览器：Microsoft Edge（脚本用 `channel: 'msedge'` 启动独立实例，
  不会读改你日常浏览器的配置）

## 快速开始

### 1. 登录（两种方式任选）

```bash
# 方式一：扫码（推荐，不经过密码）
node skill/scripts/browser-login.cjs
# 会打开一个独立 Edge 窗口，用学习通 App 扫码；
# 成功后 Cookie 只写进 %USERPROFILE%\.chaoxing-mcp\browser-login.json，
# 终端只输出 Cookie 名字，不回显值。
```

### 2. 用 skill（推荐日常使用）

把 `skill/` 复制到 `~/.codex/skills/chaoxing-homework/`，然后：

```
用 $chaoxing-homework 检查近 7 天还没完成的作业，做完并提交
```

### 3. 用 MCP（想要工具化的 `cx_*` 接口时）

```bash
cd mcp && npm install
```

在 `~/.codex/config.toml` 里加：

```toml
[mcp_servers.chaoxing]
command = "node"
args = ["C:\\path\\to\\mcp\\src\\index.js"]

[mcp_servers.chaoxing.env]
CHAOXING_MCP_HOME = "C:\\Users\\<你的用户名>\\.chaoxing-mcp"
```

## 首次使用前请先填写自己的信息

`skill/SKILL.md` 末尾有一段"用户档案"，**默认是占位符**，填文档模板类作业时需要它：

```markdown
## 用户档案（填写文档模板时用）
- 姓名：<你的姓名>
- 学号：<你的学号>
- 班级：<你的班级>
```

这个仓库里**不含任何真实姓名、学号、账号 ID、Cookie 或令牌**。

## 仓库结构

```
.
├── README.md
├── .gitignore
├── skill/                      # Codex Skill
│   ├── SKILL.md                # 主流程 + 硬规则 + 踩坑对照表
│   ├── agents/openai.yaml      # UI 元数据
│   ├── references/
│   │   ├── chaoxing-apis.md        # 实测接口清单与结论
│   │   └── deliverable-formats.md  # 文字题/图片题/docx模板题各自怎么交
│   └── scripts/                # 7 个可独立运行的脚本
└── mcp/                        # MCP 服务器
    ├── src/                    # 8 个模块（安全层、HTTP、接口层、工作区…）
    ├── tools/                   # 8 个脚本
    ├── test/                    # 离线自检 + 端到端冒烟
    └── README.md               # MCP 详细文档
```

## 踩过的坑（都已写进 skill 的 reference）

学习通的实现细节比想象中绕，这些都实测确认过：

- 老接口 `/work/getAllWork` 已废弃；新版 Vue 课程页**没有"作业"入口**，必须走 JSON 接口
- 作业列表 URL 上的 `stuenc`/`enc` **每次刷新都变**，纯 HTTP 逆向不可靠 → 改用真实浏览器
- "确认提交？"是**自定义 HTML 弹层**，不是原生 `confirm()`，只点提交按钮不会有任何反应
- 附件上传直接 POST 会返回 `no permission`，**必须走编辑器自己的"附件"对话框**
- 判断题在页面里的取值是 `true`/`false`，不能填 A/B，要让页面自己算
- 题干正文常常在 `h3` 之外的兄弟节点，只读 `h3` 会漏掉大部分小题
- 状态码 `stuStatus=1` 只表示"打开过"，**不代表做了**——必须读答案字段内容

## 许可

MIT
