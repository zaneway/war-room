# Orca 插件规范（二）：Worker/Panel 架构、Host API 与开发发布流程

> 基于开源项目 [stablyai/orca](https://github.com/stablyai/orca) 官方参考文档（`docs/reference/plugin-host-api.md`、`plugin-authoring.md`、`plugin-catalog.md`）整理，适用于 Host API 1.10（`pluginApi: 1`）。

## 1. Worker、Panel 与数据通信架构

同一插件的 Worker、Panel 和 Custom Editor 共享同一份 `storage`、`settings` 与 `secrets`（遵循相同能力校验）。

### 1.1 Worker 入口（`main`）
```ts
import type { OrcaWorkerApi } from 'orca/worker'

export default async function activate(orca: OrcaWorkerApi) {
  orca.commands.register('hello', () => 'Hello from the worker')

  orca.panels.handle('getSummary', async (input) => {
    const workspaces = await orca.host.call('workspace.list', { includeStatus: true })
    return { workspaces }
  })
}

export async function deactivate() {}
```

### 1.2 Panel ↔ Worker 通信协议与限额
- **Panel → Worker（Request/Response）**：Panel 调用 `plugin.request({ name, input?, timeoutMs? })`，宿主自动路由到同插件 Worker 注册的 `orca.panels.handle(name, handler)`（若 Worker 未运行则按需启动）；未注册返回 `unknown_method`。
  - 体积上限：输入 JSON ≤ **64 KiB**，返回 JSON ≤ **1 MiB**。
- **Worker → Panel（事件推送）**：Fire-and-forget，单条 ≤ **256 KiB**，限流为每插件每 10 秒 **200 条**。
- **隔离边界**：仅同一插件的 Panel 与 Worker 之间可互访。

### 1.3 面板主题适配
- 宿主通过 CSS 变量（`--orca-background`、`--orca-foreground`、`--orca-primary` 等）与 `<html>` 的 `light`/`dark` 类注入当前主题。
- 切换主题时不重载 Frame，原地更新变量并触发 `orca.on('theme', ...)` 事件。

## 2. 核心 Host API 速查（Host API 1.10）

Worker 中调用 `await orca.host.call(name, params)`；Panel/Editor 中通过 `window.orca` 调用（仅暴露对应 `surfaces` 允许的方法）。

| 方法名 | 所需 Capability | 允许 Surface | 说明 |
| :--- | :--- | :--- | :--- |
| `workspace.readContext` | `workspace:read` | worker / panel | 获取当前聚焦工作区的 `workspaceId`、`branch`、`displayName` 及 `terminals`（无聚焦返回 `null`）。 |
| `workspace.list` | `workspace:read` | worker | 列出所有可达主机（local / ssh / runtime）的工作区与目录；`includeStatus`（1.7+）附带 Agent 状态。 |
| `project.list` | `workspace:read` | worker | 列出项目列表。 |
| `editor.open` | `workspace:write` | worker | 在桌面端编辑器标签页打开工作区文件。 |
| `commands.run` | `workspace:write` | worker | 执行命令。 |
| `terminal.create` / `terminal.sendText` | `terminal:send` | worker（`sendText` 亦支持 panel） | 新建终端或在指定 `terminalId` 输入文本（可选 `enter: true`）。 |
| `terminal.read` | `terminal:read` | worker | 读取终端最新纯文本输出（最多 2000 行）。 |
| `agents.list` | `agent:read` | worker / panel | 列出聚焦工作区或指定 `workspaceId` 的 Agent 列表、类型、状态（如 `blocked`/`waiting`）、会话与任务。 |
| `agent.launch` | `agent:launch` | worker | 在工作区新终端后台启动 Agent CLI 并发送初始 `prompt`（不直接创建原生 Chat 会话）。 |
| `agent.listSessions` | `history:read` | worker | 列出工作区的 Agent 历史会话。 |
| `automation.create` / `automation.update` | `automation:write` | worker | 创建或更新定时自动化任务（插件未运行时仍按计划执行）。 |
| `statusBar.update` | — | worker | 更新桌面端状态栏项。 |
| `notifications.show` | — | worker / panel | 发送桌面通知（`{ title, body? }`）。 |
| `storage.get` / `set` / `delete` / `keys` | `storage:own` | worker / panel / editor | 读写插件私有 JSON 键值存储。 |
| `secrets.get` / `set` / `delete` / `protection` | `secrets:own` | worker / panel / editor | 读写操作系统钥匙串加密存储的敏感信息。 |
| `settings.get` / `set` | — | worker / panel / editor | 读写插件配置项。 |
| `shell.openExternal` | — | panel / editor | 打开 `http:`/`https:`/`mailto:` 链接（需瞬时用户激活）。 |
| `files.saveAs` | — | panel / editor | 弹出保存对话框（需瞬时用户激活，≤64 MiB，不暴露保存路径）。 |
| `plugin.request` | `none` | panel / editor | 调用同插件 Worker 的 `orca.panels.handle(name)`。 |
| `appearance.read` | `appearance:write` | worker | 读取外观设置。 |

### 常用事件（Events）
- Worker 需在 `contributes.events` 声明并具备对应读权限；Panel 可直接 `orca.on(event, handler)` 订阅。
- 代表事件：`workspace.created`、`agent.status.changed`（同时覆盖终端 Agent 与原生 Chat 会话）、`theme`。

## 3. 本地开发、测试与社区发布流程

### 3.1 核心 CLI 命令
- `orca skills get orca-plugin-authoring --full`：输出与本机 Orca 版本完全匹配的完整插件开发指南。
- `orca plugin create ./my-plugin --template components --json`：创建插件脚手架。
- `orca plugin dev load .`：加载开发目录并生成 `.orca/types` 类型声明（供 `tsconfig.json` 继承）。
- `orca plugin types`：生成/更新 `orca/host`、`orca/worker`、`orca` 类型定义。
- `orca plugin validate .`：离线校验清单、权限、体积与资源。
- `orca plugin check .`：静态检查面板/编辑器语法、缺失文件、非法导入并执行单次渲染检查。
- `orca plugin test .`：在 Node 中基于 `orca/testing` 和 `mockHost()` 运行单测（模拟未声明权限、非法参数、未触发点击等宿主拒绝行为）。
- `orca plugin dev request . <name> --data '<json>'`：不打开面板直接调试 Worker Handler。
- `orca plugin dev emit . <event> --data '<json>'`：向开发插件注入模拟事件。
- `orca plugin open <key> --panel <id>` / `orca plugin shot <key>`：打开面板并截取实际渲染 PNG 到 `.orca/shots/`。

### 3.2 图形界面加载与热重载
- `Settings → Plugins` 开启插件系统 → `Development folders…` 添加本地目录 → 审查并启用。
- 主题、语法、翻译支持保存即热重载；新增权限或提升执行等级时会要求重新审批。

### 3.3 社区目录发布规则
1. 将插件托管到公开 GitHub 仓库。
2. 为仓库添加 Topic `orca-plugin`。
3. 推送语义化版本标签（如 `v1.0.0`），自动索引到 `onorca.dev/plugins`。
4. 每次修改已发布插件都必须递增 `version`；目录通过 commit 与文件哈希锁定以防供应链篡改。
