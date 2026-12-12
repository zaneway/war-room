# Orca 插件规范（一）：Manifest v2、执行等级与权限模型

> 整理自开源项目 stablyai/orca 官方文档（plugin-authoring、plugin-manifest、plugin-themes 与 Manifest v2 Schema），适用于 Manifest v2 与 pluginApi 1。

## 1. 插件目录与标识规则

- **目录结构**：插件为独立目录（发布时通常对应独立 Git 仓库），根目录包含清单文件 `orca-plugin.json` 及 `LICENSE` 文件（需与清单 `license` 字段一致）。
- **Schema 校验**：清单遵循 v2 Schema，可在 `orca-plugin.json` 顶部添加 `$schema` 字段获得编辑器补全。
- **插件 ID 与 Publisher 派生规则**：
  - `id` 使用 kebab-case（例如 `war-room`）。
  - 安装后的全局唯一键（Plugin Key）格式为 `publisher.id`。
  - Orca 按安装来源自动派生 `publisher`：
    - 官方或社区目录（Catalog）：仓库所有者名称（小写）。
    - Git URL 安装：URL 中的所有者名（`.` 和 `_` 转为 `-`）。
    - 本地开发目录：固定为 `local`（例如 `local.war-room`）。
  - `publisher` 字段已弃用：目录与 Git 安装会忽略该字段；省略 `publisher` 要求 `engines.orca` 至少为 `>=1.4.246`。
  - 官方保留命名空间（如官方账号及以 `orca` 开头的命名空间）仅限官方目录使用。
- **版本约束**：`manifestVersion` 为 `2`，`pluginApi` 为 `1`，`engines.orca` 声明最低宿主版本（如 `>=1.4.246` 或 `>=1.4.248`）。

## 2. 四级执行配置（Execution Profiles）

清单中的 `execution` 字段声明插件所需最高权限等级，遵循最小权限原则：

| 执行等级 | 适用场景 | 审批与运行边界 |
| :--- | :--- | :--- |
| `data` | 应用主题、终端主题、文件图标主题、语法高亮、多语言翻译包 | 纯数据，无可执行代码，支持一键安装。 |
| `declarative` | 绑定内置 Action 的命令、快捷键、VM 配方、MCP 服务声明 | 启用前需经用户审查；修改快捷键或配方文件需重新审查。 |
| `sandboxed-ui` | 侧边栏面板（Panels）与自定义编辑器（Custom Editors） | 运行在沙箱隔离 Frame 中，仅通过冻结只读的 `window.orca` 通信，只能调用 `surfaces` 包含 `panel` 或 `editor` 的 Host API。 |
| `trusted-worker` | 后台事件监听、有状态服务、Agent 状态聚合、命令处理器、状态栏轮询 | 通过 `main` 在独立 Node.js 进程中运行，可调用 `capabilities` 允许的全部 Worker 侧 Host API；每次安装必须经用户显式审批。 |

## 3. 清单扩展点（`contributes`）

`contributes` 采用严格校验（不允许未定义字段），主要扩展点包括：

1. **`panels`**：注册侧边栏/工作区 UI 面板，支持两种模式：
   - **Components TSX 面板**：使用 Orca 声明式组件模块，支持 `.tsx` 免构建直接运行（参考官方示例 `hello-tsx`、`hello-worker-panel`、`hello-components`）。
   - **隔离 HTML/TSX Frame 面板**：桌面端运行在独立进程与独立源，支持相对路径资源与 `.ts`/`.tsx` 免构建转译（直接以 `.ts`/`.tsx` 作为入口需 `engines.orca >=1.4.246`）。
2. **`customEditors`**：自定义文件编辑器，可读取打开的文件；桌面端隔离 Frame 可配置 `"frame": "isolated"`（需 `engines.orca >=1.4.248`）。
3. **`commands`**：支持声明式内置 Action、Worker 命令（`orca.commands.register`），以及通过 `replaces` 覆盖内置动作（需 `engines.orca >=1.4.248`，Worker 失败或超时 2 秒自动回退）。
4. **`keybindings`**：快捷键与命令、`when` 上下文的绑定。
5. **`events`**：声明 Worker 订阅的宿主事件（如 `workspace.created`、`agent.status.changed`），触发时按需拉起 Worker。
6. **`statusBar`**：桌面端状态栏项；含 `main` 与状态栏项的插件启用后常驻 Worker 以便轮询更新。
7. **MCP 服务扩展**：支持声明远程 URL 或本地命令类型的 MCP 服务，由用户在设置中按 Agent 与工作区选择启用；清单公开可见，严禁写入密钥或认证头。
8. **`themes` / `terminalThemes` / `iconThemes`**：每项为 `{ "id", "title", "path" }`（v2 必须使用 `title`，不再接受 v1 的 `label`）；应用/终端主题上限 16 KiB，图标主题上限 64 KiB。
9. **`languages` / `grammars` / `languagePacks` / `vmRecipes`**：语法高亮、多语言翻译包与工作区 VM 配方。

## 4. 权限门禁与隔离机制（Capability Gates）

- **显式能力声明**：必须在 `capabilities` 数组中声明并经用户授权，常用能力包括：`workspace:read`、`workspace:write`、`terminal:read`、`terminal:send`、`agent:read`、`agent:launch`、`history:read`、`automation:write`、`storage:own`、`secrets:own`、`appearance:write`。
- **严格参数校验**：所有 Host API 参数均经 JSON Schema 严格校验，未知字段直接返回 `invalid_params`。
- **审计日志**：所有状态变更调用和能力访问均以 `plugin:publisher.id` 命名空间记入系统审计日志。
- **瞬时用户激活与限流**：`shell.openExternal` 与 `files.saveAs` 需在 Frame 内有真实用户点击或按键触发，受速率限制且仅支持桌面端。
- **沙箱 CSP 隔离**：面板 Frame 默认禁止直连外部网络（`connect-src 'none'`），外部网络或跨工作区编排需经 `trusted-worker` 中转。
