# Orca War Room

**Orca War Room** 是一个面向 [Orca](https://github.com/stablyai/orca) 桌面端的**零构建、零外部依赖**多 Bot 战情室插件（`trusted-worker`），提供多团队 Bot 实时可视化编排、任务因果依赖图（DAG）、文件化交接（File-First Handoff）省 Token 治理，以及多维度 Token 消耗与套餐额度恢复倒计时监控。

## 核心功能

### 1. 多团队 Bot 实时工作与交互拓扑画布
- **团队分类与横向 Tab 切换**：自动区分逻辑团队（Group）与独立个人 Bot，按 `L1 负责人 / 调度路由` 与 `L2 专业执行与验证成员` 分层展示。
- **富信息卡片**：展示 Bot 头像、状态、当前使用模型、任务概要、常驻提示词（`SOUL.md`）体积估算及多会话小方块（悬停查看各会话模型与任务详情）；点击卡片可直接跳转至对应 Orca 会话。
- **智能直角圆角折线**：根据卡片相对位置自动选择最优连接边（上 / 下 / 左 / 右）与箭头方向；未完成任务连线呈动态流动虚线，暂停状态自动切换为琥珀色虚线。
- **画布自由交互与草稿保护**：
  - 支持单团队内独立缩放（`40% ～ 150%`，支持工具栏按钮及 `Ctrl / ⌘ + 滚轮`），拖动 Bot 卡片向右侧或底部超出边界时自动扩展画布。
  - 支持拖拽调整卡片位置、从底部圆点拉线新建连线、点击连线关闭、新建自定义框图以及关闭/一键恢复框图。
  - 所有拓扑修改默认暂存在本地草稿中，点击 **保存** 后才持久化并生效，点击 **重置** 可一键恢复未保存的修改。
- **安全落盘暂停 / 继续与拓扑生效**：暂停、继续或保存结构性拓扑调整时，自动向相关 Bot 下发安全交接指令，要求其**先完成当前步骤并将进展写入 `HANDOFF_LATEST.md`** 后再暂停或按新拓扑继续，防止上下文丢失。

### 2. 任务因果依赖图（Causal DAG）与人工介入
- 自上而下分层展示任务依赖关系，点击任意节点高亮上游原因（Cause）与下游影响（Effect）。
- 支持按任务复杂度自动裁剪角色、动态插入临时节点，并把人工修正约束同步到执行链路。

### 3. 省 Token 实时诊断与「产物与决策」文件化交接
- **实时诊断与安全会话轮转**：自动识别高消耗膨胀会话、`SOUL.md` 偏长及负责人占比过高等问题；点击 **新开会话** 会要求 Bot 先完成当前任务并落盘结论后再在新会话续接。
- **产物与决策中心（File-First Handoff）**：
  - `01-facts.md`：一键预扫仓库技术栈与脚本写入共享事实文件，避免多个 Bot 重复全仓扫描。
  - `02-decisions.md`：统一人工拍板决策账本，终结多 Bot 来回追问。
  - `04-summary.md`：生成精简负责人摘要，减少主对话上下文膨胀。

### 4. 多维度 Token 统计与 Plan 额度恢复倒计时
- **顶部 Agent 悬浮窗 + Token 统计页**：自动汇总各 CLI Agent（Codex、Claude Code、Gemini CLI 等）在 **5 小时 / 7 天** 滚动周期内的消耗、会话数与主力模型。
- **额度恢复时间与已用百分比**：
  - 自动解析本地日志中的官方 Plan 限流快照（如 Codex `rate_limits`），直接展示套餐类型、真实已用百分比与**官方重置倒计时**。
  - 对无官方限流字段的 Agent，按当前 5h / 7d 窗口最早消耗时间自动推算**滚动预计恢复时间**。
- **1 天 / 7 天 / 30 天多维交互曲线**：支持按 **模型 / Bot / 团队 / 工作区 / Agent** 五个维度切换查看趋势折线与明细表。

## 环境要求

- **Orca**：`>= 1.4.259`
- **Node.js**：`>= 20.0.0`

## 快速开始

```bash
# 1. 克隆仓库
git clone <your-repo-url>
cd war-room

# 2. 校验插件清单与运行单元测试（零依赖，无需 npm install）
npm test
npm run validate
npm run check

# 3. 加载到 Orca 本地开发模式（支持热重载）
npm run dev:load
```

加载完成后，在 Orca 左侧栏或状态栏打开 **War Room** 面板即可使用；修改 `panel/*` 或 `src/worker/*` 后在面板点击 **刷新** 即可生效。

## 项目结构

```text
war-room/
├── orca-plugin.json          # Orca 插件清单（Manifest v2，trusted-worker）
├── package.json              # 项目元信息与校验/测试脚本
├── panel/
│   ├── index.html            # War Room 面板入口
│   ├── app.js                # 战情图、交互拓扑画布、Token 统计与产物编辑器前端逻辑
│   └── styles.css            # 面板样式（暗色主题、直角折线、缩放画布、趋势图）
├── src/
│   ├── shared/
│   │   └── policy.mjs        # 角色裁剪、派发契约校验与 File-First 规范生成
│   └── worker/
│       ├── index.mjs         # Worker 主入口、快照构建与 RPC 注册
│       ├── usage-collector.mjs # 多 Provider JSONL 日志解析、5h/7d 恢复时间与趋势聚合
│       ├── artifacts.mjs     # 统一任务产物目录、共享事实预扫与决策账本管理
│       └── orca-cli.mjs      # 安全落盘暂停/继续、会话轮转与拓扑变更指令封装
├── tests/                    # Node 原生单元测试（node:test）
└── docs/                     # 插件架构与设计文档
```

## 权限说明

插件在 `orca-plugin.json` 中仅声明以下最小必要权限：

- `workspace:read`：发现本地工作区与 Bot 目录
- `agent:read`：读取已安装 Agent 列表与实时状态
- `history:read`：关联会话历史与任务状态
- `storage:own`：持久化插件自身的拓扑草稿/保存状态与 Token 统计缓存

## 许可证

本项目基于 [MIT License](./LICENSE) 开源。
