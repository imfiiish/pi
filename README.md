# π pi web

给 [Pi coding agent](https://pi.dev) 做的本地 Web UI。基于 `@earendil-works/pi-coding-agent` SDK，在 Node 进程内直接驱动 Pi，通过 SSE 把回复、思考过程、工具调用和终端输出实时推送到浏览器。

![screenshot](docs/screenshot.png)

## 功能

- **流式对话**：文本、思考过程、工具调用、工具结果实时渲染，Markdown + 代码块 + 复制按钮。
- **工具可视化**：`read` / `write` / `edit` / `bash` / `grep` / `find` / `ls` 等工具以卡片展示，结果可折叠；`edit` 显示彩色 diff，`bash` 显示命令和输出。
- **会话管理**：侧边栏列出当前工作目录的历史会话，可新建、切换、重命名、删除（删除会移除磁盘上的 `.jsonl`）；会话持久化在 Pi 默认的 `~/.pi/agent/sessions`，CLI 里也能继续。
- **切换工作目录**：侧栏底部点文件夹图标可切换 workspace（支持相对路径和 `~`，输入时 `Tab` 补全目录并在候选间循环，方向键选择、`Enter` 确认），切换后关闭已打开会话、按新目录列出历史会话。
- **Clone（克隆）**：把当前分支复制成一个新的会话文件继续对话，原会话保持不变。
- **Tree（会话树）**：以列表展示会话的整棵树（用户/助手/工具/压缩/分支摘要等），可搜索、跳转到任意节点继续；可选让模型总结被放弃的分支。
- **模型与思考等级**：下拉框切换可用模型、thinking level（`off` / `low` / `high` / `max` 等，由模型能力决定）。
- **运行控制**：中止当前运行、手动 compact 上下文、导出会话为独立 HTML。
- **排队消息**：Pi 工作时继续发送消息，可选择 `follow up`（等当前任务结束）或 `steer`（当前回合结束后插入）。
- **图片附件**：点击 `＋`、粘贴或拖拽图片作为视觉输入。
- **统计栏**：token 用量、缓存命中、费用、上下文占用比例、工具调用次数。
- **响应式布局**：桌面双栏，移动端抽屉式侧边栏。

## 运行

需要 Node.js >= 22.19，以及已经配置好的 Pi 凭据（在 CLI 中执行过 `/login`，或设置了 provider API key）。

```bash
npm install
npm start
```

然后打开 <http://127.0.0.1:3141/>。

```bash
# 指定工作目录和端口
npm start -- --cwd /path/to/project --port 8080

# 启动后自动打开浏览器
npm start -- --open
```

| 选项 | 说明 |
| --- | --- |
| `-p, --port <port>` | 监听端口，默认 `3141` |
| `--host <host>` | 绑定地址，默认 `127.0.0.1` |
| `-C, --cwd <dir>` | Pi 的工作目录，默认当前目录 |
| `--open` | 用系统浏览器打开 |

开发时可用 `npm run dev`（`node --watch`），修改前端文件后刷新浏览器即可。

## 打包成单文件可执行（piguin）

```bash
npm run build:binary              # → dist/piguin（约 77 MB，自带 Node 运行时）
npm run build:binary -- --install # 同时安装到 ~/.local/bin/piguin
```

`dist/piguin` 是单文件可执行程序（Node SEA），内嵌了 `server.mjs`、`public/` 和 `node_modules`。
第一次运行时会把运行时解压到 `~/.cache/piguin/<build id>/`（可用 `PIGUIN_CACHE_DIR` 改位置），之后直接复用；
超过 30 天没用的旧版本会自动清理。

所以可以把它拷到任何地方，在任何目录下直接启动：

```bash
cd ~/some/project
piguin                 # 默认监听 3141，工作目录就是当前目录
piguin -p 8080 --open
```

> `--install` 会写入 `~/.local/bin`；如果该目录不在 PATH 里，在 `~/.config/fish/config.fish`（或 `~/.bashrc`）中加一行即可：
> `contains $HOME/.local/bin $PATH; or set -gx PATH $HOME/.local/bin $PATH`
> 重新构建后旧版本缓存目录会自动过期清理，无需手动删除。

## 工作原理

```
浏览器 ── HTTP/SSE ──> server.mjs ── pi SDK ──> 模型 / 工具 / 会话文件
```

- `server.mjs` 用 SDK 的 `createAgentSession()` 为每个打开的会话创建 `AgentSession`，并订阅 `AgentSessionEvent`。
- 浏览器通过 `GET /api/sessions/:key/events` 建立 SSE 连接接收事件；`POST /api/sessions/:key/prompt` 发送消息，`/abort`、`/compact`、`/model`、`/thinking` 控制运行。
- 克隆用 SDK 的 `SessionManager.createBranchedSession()` 生成新文件后重建 `AgentSession`；会话树用 `SessionManager.getTree()` 渲染，跳转走 `AgentSession.navigateTree()`（同一文件内移动 leaf）。
- 会话按需加载，10 分钟无人连接后自动从内存释放（磁盘文件保留，可随时从侧边栏重新打开）。
- 前端是零构建的原生 ES modules，`marked` 渲染 Markdown，`DOMPurify` 清洗 HTML，`highlight.js`（`public/vendor/`）做代码高亮，`express` 直接托管 `node_modules` 里的两个 ESM 文件。
- 对话区的视觉与交互沿用 pi-RPC 的样式：头像 + 消息体、用户气泡、思考卡片、带图标/状态/折叠的工具卡片、带语言栏和复制按钮的代码块。

主要文件：

```
server.mjs          HTTP API、SSE、会话生命周期
public/index.html   页面结构
public/app.js       前端逻辑：SSE、渲染、输入
public/style.css    样式
```

## 安全说明

- 默认只监听 `127.0.0.1`，没有登录鉴权。**不要**在不可信网络上用 `--host 0.0.0.0` 暴露它——拿到页面的人可以让 agent 在你的机器上读写文件、执行命令。
- 页面内容经过 DOMPurify 清洗，并设置了 CSP，避免模型输出注入脚本。
- 同一个会话文件不要同时被 Pi CLI 和 Web UI 打开写入。Web UI 默认新建会话，历史会话按需打开；CLI 正在运行的会话请等它结束后再从 Web UI 继续。

## 已知限制

- 只服务启动时指定的一个工作目录；切换项目需要重启（不同端口）。
- 扩展的交互式 UI（`ctx.ui.select/confirm/input`）在 Web 端没有对应实现；依赖对话框的扩展命令可能不可用。普通工具、skill、prompt template 和大部分扩展仍正常工作。
- 图片附件受模型视觉能力限制。

## License

MIT
