# Orca 插件本地初始化与验证速查清单

> 用于在 `/Users/zaneway/SynologyDrive-Code/orca-plugs/war-room` 中快速启动插件开发、拉取本机 Orca 精确版本文档与类型声明。

## 1. 从本机 Orca CLI 导出当前版本的精确规则（推荐第一步）

Orca 把与当前安装包严格匹配的插件开发指南和 API 参考内置在二进制中。在你的本机终端运行：

```bash
# 查看本机 Orca CLI 版本
orca --version

# 导出与你本机 Orca 版本完全一致的插件开发全量指南到本地
orca skills get orca-plugin-authoring --full > docs/local-orca-plugin-guide.md
```

> 如果 `orca` 不在当前 shell 的 `PATH` 中，可先检查 `/opt/homebrew/bin/orca` 或在 Orca 内置终端中直接执行。

## 2. 最小 `orca-plugin.json`（Manifest v2）结构参考

设计新插件时，按最小权限原则选择 `execution`：

- 仅需侧边栏展示面板 → `"execution": "sandboxed-ui"`
- 需要后台聚合多工作区 / 多 Agent 状态、轮询或执行命令 → `"execution": "trusted-worker"`

```json
{
  "$schema": "https://raw.githubusercontent.com/stablyai/orca/main/docs/schemas/plugins/orca-plugin.v2.schema.json",
  "manifestVersion": 2,
  "id": "war-room",
  "name": "War Room",
  "version": "0.1.0",
  "description": "Multi-agent war room panel for Orca.",
  "license": "MIT",
  "engines": {
    "orca": ">=1.4.248"
  },
  "pluginApi": 1,
  "execution": "trusted-worker",
  "main": "src/worker.ts",
  "capabilities": [
    "workspace:read",
    "agent:read",
    "storage:own"
  ],
  "contributes": {
    "panels": [
      {
        "id": "war-room",
        "title": "War Room",
        "entry": "src/panel.tsx"
      }
    ],
    "events": [
      "agent.status.changed",
      "workspace.created"
    ]
  }
}
```

> 注：不同 Orca 小版本的 `panels` 字段细节（如是否需要显式 `kind: "components"`、图标字段等）请以本机运行 `orca plugin validate .` 或 `orca plugin create --template components` 生成的模板为准。

## 3. 推荐开发闭环命令

```bash
# 1) 生成类型定义并加载开发目录（会写入 .orca/types）
orca plugin dev load .

# 2) 离线校验清单、权限、体积与资源
orca plugin validate .

# 3) 面板/编辑器静态与单次渲染检查
orca plugin check .

# 4) 运行基于 orca/testing + mockHost() 的单元测试
orca plugin test .

# 5) 直接调用 Worker 的 orca.panels.handle 处理器做联调
orca plugin dev request . <handlerName> --data '{}'

# 6) 在 Orca 中打开面板并截图验收
orca plugin open local.war-room --panel war-room
orca plugin shot local.war-room
```

## 4. 关键避坑提醒

1. **不要写 `publisher` 字段**：新版本（`>=1.4.246`）由 Orca 自动派生（本地开发目录为 `local`），手写会触发警告或校验冲突。
2. **Panel 无法直接调外部网络**：受 `connect-src 'none'` CSP 限制，所有网络请求或跨工作区聚合逻辑应放在 `trusted-worker`，由 Panel 通过 `plugin.request` 调用。
3. **Host API 严格校验参数**：多传未定义字段会直接报 `invalid_params`，务必使用 `orca plugin types` 生成的 TypeScript 类型约束调用。
4. **不要在清单中放密钥**：密钥一律通过 `secrets.set` / `secrets.get`（配合 `secrets:own` 能力）存入系统钥匙串。
