---
title: Orca × Antigravity Powertools（gee-agy-powertools）
status: candidate
updated: 2026-12-21
source: 自研设计（对标 10-Antigravity/agy-powertools）
tags: [Orca, Antigravity, 插件, 监控]
---

# Orca × Antigravity Powertools

专为 Orca 中的 **Antigravity** 会话设计的增强插件与只读监控面板（Codex 统计由 Orca 原生提供，本插件仅补齐 Antigravity 部分）。

## 架构说明

由于 Orca 插件运行在沙箱环境中（无法直接读取任意外部目录），本项目采用**两层架构**：

1. **Orca 原生插件（`plugin/`）**
   - `orca-plugin.json`：声明 `statusBarItems` 与 `panels`（`sandboxed-ui`）。
   - `panel/index.html`：独立仪表盘页面，通过 `fetch` 连接本机 Sidecar 展示实时指标。
2. **本机只读 Sidecar（`sidecar/server.mjs`）**
   - 监听 `http://127.0.0.1:18790`（零外部依赖，Node.js >= 22.13）。
   - 只读扫描 `C:\Users\张强\AppData\Roaming\orca\agy-sessions\*\brain\*\.system_generated\logs\transcript.jsonl`，聚合会话数、消息轮次、近期活跃状态与异常排查指标。

## 快速启动（Sidecar）

```powershell
node D:\GEE\12-Orca\gee-agy-powertools\sidecar\server.mjs
```

启动后访问 `http://127.0.0.1:18790/api/summary` 即可查看实时 JSON 聚合结果。

## 变更记录

| 时间 | 修改方 | 修改内容摘要 |
|---|---|---|
| 2026-12-21 18:26 | Antigravity | 初始化 Orca 原生插件清单、Panel 骨架与本机只读 Sidecar |
