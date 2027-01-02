# pi-bing-search

[![license](https://img.shields.io/badge/license-MIT-4A90D9.svg)](./LICENSE)
[![node](https://img.shields.io/badge/node-%3E%3D20-43853D.svg)](https://nodejs.org)

[中文](./README.md)

**Multi-engine web search for [Pi](https://github.com/earendil-works/pi)** — a `bing_search` tool backed by a local [RustXNG](https://github.com/RustXNG/RustXNG) metasearch service (SearXNG-compatible JSON API).

> Since 2.0 the Playwright / Chromium backend is gone. The "human flow" browser approach proved unreliable: Bing throttles automated browsers (70 of 174 real queries failed, 66 of them click timeouts), a single browser + global mutex serialized every request, and it needed ~190MB of resident memory. RustXNG goes over plain HTTP JSON: 174/174 queries succeeded, 1.73s median latency, no resident browser.

## Architecture

```
Pi extension (index.ts)  --HTTP JSON-->  local RustXNG service  -->  many upstream search engines
```

The extension spawns a RustXNG process on demand (`--profile full`), reuses that single instance across calls, and kills it on `session_shutdown`. If a RustXNG server is already listening on the configured address (another pi process, or one started manually), that instance is used instead.

## Install

```bash
# from npm (recommended)
pi install npm:pi-bing-search

# from a git repository
pi install git:github.com/dingpotian/pi-bing-search

# or from a local path (registered by reference, not copied)
pi install ./pi-bing-search
```

Then run `/reload` in Pi (or restart) so the extension registers.

### RustXNG binary

**No manual install needed.** On the first search, if nothing is listening on the configured address, the extension downloads the v1.9.1 binary for this platform from the GitHub release into the user cache directory (asset chosen by `platform + arch`):

- Windows x64: `%LOCALAPPDATA%\pi-bing-search\rustxng.exe` (`x86_64-pc-windows-msvc`)
- Linux x64 / arm64: `$XDG_CACHE_HOME/pi-bing-search/rustxng` or `~/.cache/pi-bing-search/rustxng` (`x86_64-unknown-linux-gnu` / `aarch64-unknown-linux-gnu`)
- macOS x64 / arm64: `~/.cache/pi-bing-search/rustxng` (`x86_64-apple-darwin` / `aarch64-apple-darwin`)
- Other platforms: point `PI_RUSTXNG_BIN` at a binary, or `PI_RUSTXNG_URL` at a running service

The download is ~25–31MB and is **not** committed to this repo (no binaries in git); when the release publishes a `.sha256`, it is verified automatically. To pre-install manually: grab the platform binary from [RustXNG Releases](https://github.com/RustXNG/RustXNG/releases), drop it at the cache path above, or point `PI_RUSTXNG_BIN` at it.

## Tools

### `bing_search`

Search the web through RustXNG (aggregating many upstream engines) and return a ranked list of results (title, URL, description — metadata only). **There is no paging**: RustXNG's `max_results` truncates the merged result set (capped at 200); it is not a recall knob, and paging across upstream engines is unreliable.

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `query` | string | ✅ | — | Search query |
| `limit` | integer | — | `5` | How many results to collect (min `1`, max `200`) |

The number of results returned may be lower than `limit`.

### Output

The model-facing `content` is a JSON document of the shape below, truncated per Pi's conventions (≈50 KB / 2000 lines). `structuredContent` carries the same data machine-readably for programmatic callers.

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

- `description` maps from RustXNG's `results[].content`
- `position` is a 1-based rank after de-duplication, in returned order
- On 0 results the tool returns `isError` and explains why (upstream engines unavailable / rate-limited, plus `unresponsive_engines` / `suspended_engines`) — it never implies the result does not exist on the internet

## Configuration

All optional.

| Env var | Effect |
|---|---|
| `PI_RUSTXNG_URL` | Use an already-running service (e.g. `http://127.0.0.1:29483`). When set the extension does **not** spawn a process |
| `PI_RUSTXNG_BIN` | Explicit path to a rustxng binary (default: the auto-downloaded one in the cache dir) |
| `PI_RUSTXNG_CACHE` | Override the binary cache directory |
| `PI_RUSTXNG_DOWNLOAD_URL` | Override the download URL (mirrors / tests) |
| `PI_RUSTXNG_HOST` | Bind address when spawning (default `127.0.0.1`) |
| `PI_RUSTXNG_PORT` | Bind port when spawning (default `29483`) |
| `PI_BING_TIMEOUT` | Per-call HTTP timeout in seconds (default `30`) |

Code constants:

| Behavior | Value |
|---|---|
| Startup wait cap | 20 s (polls `/healthz`) |
| Download timeout | 180 s |
| `limit` ceiling | 200 (matches RustXNG's own `clamp(1, 200)`) |

## Behavior notes

- **Spawn on demand.** If nothing is listening on the target address, the extension starts `rustxng --profile full --bind <host> --port <port>`, polls `/healthz` until ready, then reuses that process.
- **Reuse existing service.** If a RustXNG is already listening on the target address (e.g. started by another pi process), it is used as-is — no second spawn.
- **Shutdown cleanup.** On `session_shutdown` the extension kills the process it spawned (an externally started one is left alone).
- **No paging, no count promise.** RustXNG's `max_results` only truncates the merged results; it does not make upstream engines return more.
- **Read-only + networked.** The tool is annotated `readOnlyHint` / `openWorldHint` so Pi knows it neither mutates state nor is deterministic.

## Requirements

- **Node >= 20**
- **Platforms with auto-download**: Windows x64, Linux x64/arm64, macOS x64/arm64; on others use `PI_RUSTXNG_BIN` or `PI_RUSTXNG_URL`
- Network access to the GitHub release (first download) and to the upstream search engines

## Uninstall

```bash
pi remove pi-bing-search
```

## License

[MIT](./LICENSE) — Copyright © 2026 dingpotian.
