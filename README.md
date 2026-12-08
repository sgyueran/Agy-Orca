# Agy-Orca (Antigravity Monitor for Orca)

一款用于在 **Orca** 中实时监控 **Antigravity (反重力)** 额度消耗、Token 速率（tok/s）、TTFT 首字延迟、Prompt 缓存命中率/保温倒计时以及上下文窗口占用的插件，设计灵感参考 [agy-powertools](https://github.com/WhiteBr1ck/agy-powertools)。

## 功能特性

- **状态栏实时监控**：在 Orca 底部状态栏常驻显示 `AGY 5h·周额度 | tok/s | 缓存%`，按剩余额度自动切换绿/黄/红状态色，悬停显示完整明细，点击立即刷新。
- **额度消耗（Quota）**：通过官方 `agy usage --json`（并兼容回退 `agy-powertools` 本地缓存）获取 Gemini / Claude & GPT 等模型池的 **5 小时额度**与**周额度**剩余比例和重置倒计时，无需开启反重力桌面端。
- **Token 速率 & TTFT**：只读增量解析 Antigravity SQLite + Protobuf 会话数据库，支持 **Orca (`agy-sessions`) / Antigravity Desktop / Antigravity CLI** 多端数据源切换与聚合，展示最新/均值/IQR 峰值 `tok/s` 及 `TTFT (Latest / P50 / P90)`。
- **Prompt 缓存 & 保温窗口**：实时统计缓存命中率、缓存读取 vs 新鲜输入 Token，并提供 5 分钟缓存保温倒计时条。
- **当前上下文窗口 & 请求明细**：展示活跃会话的上下文窗口占用（`used / max` 与分类分布）、模型分布表及最近 20 条请求明细。

## 开发与安装

```bash
# 1. 构建 dist/（纯 Node，零外部依赖）
npm run build

# 2. 运行测试
npm test

# 3. 使用 Orca CLI 校验插件清单
orca plugin validate .

# 4. 以开发模式加载到 Orca
orca plugin dev load .
```

也可直接将目录作为本地插件安装：

```bash
orca plugin install .
orca plugin enable agy-monitor --approve
```
