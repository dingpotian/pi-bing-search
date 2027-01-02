# pi-bing-search

[![license](https://img.shields.io/badge/license-MIT-4A90D9.svg)](./LICENSE)
[![node](https://img.shields.io/badge/node-%3E%3D20-43853D.svg)](https://nodejs.org)

[English](./README.en.md)

为 [Pi](https://github.com/earendil-works/pi) 提供**多引擎聚合网页搜索**——一个 `bing_search` 工具，结果来自本地 [RustXNG](https://github.com/RustXNG/RustXNG) metasearch 服务（SearXNG 兼容 JSON API）。

> 2.0 起彻底移除了 Playwright / Chromium 后端。浏览器"真人流程"方案实测不可靠：Bing 对自动化浏览器限流（174 个真实 query 里 70 个失败、66 个是 click 超时），单浏览器 + 全局互斥把请求全部串行化，还要常驻约 190MB 内存。RustXNG 走普通 HTTP JSON：174/174 query 成功、中位延迟 1.73s、零常驻浏览器。

## 架构

```
Pi 扩展 (index.ts)  --HTTP JSON-->  RustXNG 本地服务  -->  多个上游搜索引擎
```

扩展负责：按需启动 RustXNG 进程（`--profile full`）、复用同一个实例、`session_shutdown` 时关闭；如果配置的地址上已经有 RustXNG 在监听（别的 pi 进程或手动启动的），直接用它。

## 安装

```bash
# 从 npm 安装（推荐）
pi install npm:pi-bing-search

# 从 git 仓库安装
pi install git:github.com/dingpotian/pi-bing-search

# 或从本地路径安装（按路径引用注册，不复制）
pi install ./pi-bing-search
```

然后在 Pi 里运行 `/reload`（或重启）让扩展注册。

### RustXNG 二进制

**不需要手动安装**。首次搜索时，如果配置的地址上没有 RustXNG 在跑，扩展会自动从 GitHub Release 下载 v1.9.1 的对应平台二进制到用户缓存目录（按 `platform + arch` 选资产）：

- Windows x64：`%LOCALAPPDATA%\pi-bing-search\rustxng.exe`（`x86_64-pc-windows-msvc`）
- Linux x64 / arm64：`$XDG_CACHE_HOME/pi-bing-search/rustxng` 或 `~/.cache/pi-bing-search/rustxng`（`x86_64-unknown-linux-gnu` / `aarch64-unknown-linux-gnu`）
- macOS x64 / arm64：`~/.cache/pi-bing-search/rustxng`（`x86_64-apple-darwin` / `aarch64-apple-darwin`）
- 其他平台：用 `PI_RUSTXNG_BIN` 指定二进制，或用 `PI_RUSTXNG_URL` 指向已运行的服务

下载约 25–31MB（不进本仓库，避免把二进制塞进 git）；若 release 提供 `.sha256` 会自动校验。想自己提前装：去 [RustXNG Releases](https://github.com/RustXNG/RustXNG/releases) 下载对应平台的 `rustxng` 可执行文件，放到上面那个缓存路径，或用 `PI_RUSTXNG_BIN` 指定。

## 工具

### `bing_search`

通过 RustXNG 聚合多个上游引擎搜索网页，返回排序结果列表（标题、URL、描述——仅元数据）。**没有翻页**：RustXNG 的 `max_results` 是合并后结果的截断（上限 200），不是召回量；跨引擎翻页也不可靠。

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `query` | string | ✅ | — | 搜索关键词 |
| `limit` | integer | — | `5` | 最多返回多少条（最小 `1`，最大 `200`） |

实际返回条数可能少于 `limit`。

### 输出

面向模型的 `content` 是下面结构的 JSON 文档，按 Pi 规范截断（约 50 KB / 2000 行）。`structuredContent` 以机器可读形式携带同样数据，供程序化调用方使用。

```json
{
  "backend": "rustxng",
  "query": "OpenAI latest release",
  "results": [
    {
      "title": "…",
      "url": "https://…",
      "description": "…",
      "position": 1
    }
  ]
}
```

- `description` 映射自 RustXNG 的 `results[].content`
- `position` 是 1-based 序号，按返回顺序去重后的位置
- 0 条结果时返回 `isError`，并说明原因（上游引擎不可用 / 限流，以及 `unresponsive_engines` / `suspended_engines`），**不会**暗示公网上没有这个结果

## 配置

全部可选，不配也能跑。

| 环境变量 | 作用 |
|---|---|
| `PI_RUSTXNG_URL` | 指向一个已运行的服务（如 `http://127.0.0.1:29483`）。设置后扩展**不会**自己 spawn 进程 |
| `PI_RUSTXNG_BIN` | 显式指定 rustxng 二进制路径（默认用缓存目录里自动下载的那个） |
| `PI_RUSTXNG_CACHE` | 覆盖二进制缓存目录 |
| `PI_RUSTXNG_DOWNLOAD_URL` | 覆盖下载 URL（镜像 / 测试用） |
| `PI_RUSTXNG_HOST` | spawn 时绑定的地址（默认 `127.0.0.1`） |
| `PI_RUSTXNG_PORT` | spawn 时绑定的端口（默认 `29483`） |
| `PI_BING_TIMEOUT` | 单次调用 HTTP 超时秒数（默认 `30`） |

代码里的常量：

| 行为 | 值 |
|---|---|
| 启动等待上限 | 20 s（轮询 `/healthz`） |
| 下载超时 | 180 s |
| `limit` 上限 | 200（与 RustXNG 自己的 `clamp(1, 200)` 对齐） |

## 行为说明

- **按需 spawn**：首次调用时若目标地址没有服务在监听，扩展会启动 `rustxng --profile full --bind <host> --port <port>` 并轮询 `/healthz` 直到就绪，然后复用这个进程。
- **复用已有服务**：如果目标地址上已经有 RustXNG 在跑（比如另一个 pi 进程启动的），直接用它，不再 spawn。
- **退出清理**：扩展在 `session_shutdown` 时关闭自己启动的进程（外部启动的不会动）。
- **不翻页、不承诺条数**：RustXNG 的 `max_results` 只截断合并后的结果，不会让上游多返回。
- **只读 + 联网**：工具标注 `readOnlyHint` / `openWorldHint`，Pi 据此知道它既不改变状态也非确定性。

## 要求

- **Node >= 20**
- **支持自动下载的平台**：Windows x64、Linux x64/arm64、macOS x64/arm64；其他平台用 `PI_RUSTXNG_BIN` 或 `PI_RUSTXNG_URL`
- 网络能访问 GitHub Release（首次下载）和上游搜索引擎

## 卸载

```bash
pi remove pi-bing-search
```

## License

[MIT](./LICENSE) — Copyright © 2026 dingpotian。
