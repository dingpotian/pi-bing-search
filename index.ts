/**
 * pi-bing-search — Pi extension: web search via a local RustXNG metasearch
 * service (SearXNG-compatible JSON API).
 *
 * Replaces the old Playwright/Chromium "human flow" collector. The browser
 * backend was unreliable: Bing throttles automated browsers (≈40% click
 * timeouts), one browser serialized every request behind a global mutex, and a
 * reused page leaked memory. RustXNG aggregates many upstream engines over
 * plain HTTP JSON.
 *
 * Wire format:  GET {base}/search?q=<query>&format=json&max_results=<N>
 * Response:     { results: [{ title, url, content, engine, engines, position }],
 *                 number_of_results, unresponsive_engines, suspended_engines }
 *
 * Server lifecycle: the extension spawns a local RustXNG process on demand and
 * reuses it across calls. If a RustXNG server is already listening on the
 * configured address (e.g. started externally), that instance is used instead.
 * The spawned process is killed on session shutdown.
 *
 * Config (all optional):
 *   PI_RUSTXNG_URL           use this existing service, never spawn one
 *                            (default: http://127.0.0.1:29483)
 *   PI_RUSTXNG_BIN           explicit path to a rustxng binary
 *                            (default: <cache>/pi-bing-search/rustxng[.exe],
 *                             auto-downloaded from the GitHub release)
 *   PI_RUSTXNG_CACHE         cache directory for the downloaded binary
 *   PI_RUSTXNG_DOWNLOAD_URL  override the download URL (mirrors / tests)
 *   PI_RUSTXNG_HOST          bind host when spawning (default 127.0.0.1)
 *   PI_RUSTXNG_PORT          bind port when spawning (default 29483)
 *   PI_BING_TIMEOUT          per-call HTTP timeout in seconds (default 30)
 *
 * There is no paging and no "up to 500 results" promise: RustXNG's
 * max_results is a post-merge truncation (clamped 1..200), not a recall
 * knob, and paging across upstream engines is unreliable.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Type } from "@earendil-works/pi-ai";
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  defineTool,
  formatSize,
  truncateHead,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";

// ── Constants ────────────────────────────────────────────────────────────────
const RUSTXNG_VERSION = "1.9.1";
const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 29483;
const DEFAULT_TIMEOUT_S = 30;
const MAX_LIMIT = 200; // matches RustXNG's own clamp(1, 200)
const STARTUP_TIMEOUT_MS = 20_000; // wait for the spawned server to answer /healthz
const DOWNLOAD_TIMEOUT_MS = 180_000;

// ── Configuration ────────────────────────────────────────────────────────────
function resolveHost(): string {
  return process.env.PI_RUSTXNG_HOST?.trim() || DEFAULT_HOST;
}

function resolvePort(): number {
  const n = Number(process.env.PI_RUSTXNG_PORT);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : DEFAULT_PORT;
}

function resolveTimeoutMs(): number {
  const n = Number(process.env.PI_BING_TIMEOUT);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 1000) : DEFAULT_TIMEOUT_S * 1000;
}

/** Base URL of an externally managed service, if PI_RUSTXNG_URL is set. */
function externalUrl(): string | null {
  const raw = process.env.PI_RUSTXNG_URL?.trim();
  return raw ? raw.replace(/\/+$/, "") : null;
}

function localBaseUrl(): string {
  return `http://${resolveHost()}:${resolvePort()}`;
}

function cacheDir(): string {
  const override = process.env.PI_RUSTXNG_CACHE?.trim();
  if (override) return override;
  if (process.platform === "win32") {
    const local = process.env.LOCALAPPDATA?.trim();
    return local ? join(local, "pi-bing-search") : join(homedir(), "AppData", "Local", "pi-bing-search");
  }
  const xdg = process.env.XDG_CACHE_HOME?.trim();
  return join(xdg || join(homedir(), ".cache"), "pi-bing-search");
}

function binaryName(): string {
  return process.platform === "win32" ? "rustxng.exe" : "rustxng";
}

function binaryPath(): string {
  const explicit = process.env.PI_RUSTXNG_BIN?.trim();
  if (explicit) return explicit;
  return join(cacheDir(), binaryName());
}

/** Official release asset name for this platform/arch (see the RustXNG release page). */
function releaseAssetName(): string {
  const assets: Record<string, string> = {
    "win32-x64": "x86_64-pc-windows-msvc.exe",
    "linux-x64": "x86_64-unknown-linux-gnu",
    "linux-arm64": "aarch64-unknown-linux-gnu",
    "darwin-x64": "x86_64-apple-darwin",
    "darwin-arm64": "aarch64-apple-darwin",
  };
  const key = `${process.platform}-${process.arch}`;
  const asset = assets[key];
  if (!asset) {
    throw new Error(
      `no prebuilt RustXNG binary for ${key}; set PI_RUSTXNG_BIN to a rustxng binary or PI_RUSTXNG_URL to a running service`,
    );
  }
  return `rustxng-v${RUSTXNG_VERSION}-${asset}`;
}

function defaultDownloadUrl(): string {
  return `https://github.com/RustXNG/RustXNG/releases/download/v${RUSTXNG_VERSION}/${releaseAssetName()}`;
}

function downloadUrl(): string {
  const override = process.env.PI_RUSTXNG_DOWNLOAD_URL?.trim();
  return override || defaultDownloadUrl();
}

/** Verify against the published <url>.sha256 when available; skip if absent. */
async function verifySha256(url: string, bytes: Uint8Array, signal?: AbortSignal): Promise<void> {
  let expected = "";
  try {
    const res = await fetch(`${url}.sha256`, { signal });
    if (res.ok) {
      const token = (await res.text()).trim().split(/\s+/)[0]?.toLowerCase() ?? "";
      if (/^[0-9a-f]{64}$/.test(token)) expected = token;
    }
  } catch {
    /* checksum unavailable (mirror without .sha256, offline) — skip */
  }
  if (!expected) return;
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (actual !== expected) {
    throw new Error(`sha256 mismatch: expected ${expected}, got ${actual}`);
  }
}

// ── Binary provisioning ──────────────────────────────────────────────────────
async function ensureBinary(): Promise<string> {
  const target = binaryPath();
  if (existsSync(target)) return target;

  const url = downloadUrl();
  mkdirSync(join(target, ".."), { recursive: true });
  const tmp = `${target}.part`;

  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error(`download timed out after ${Math.round(DOWNLOAD_TIMEOUT_MS / 1000)}s`)),
    DOWNLOAD_TIMEOUT_MS,
  );
  try {
    const res = await fetch(url, { signal: controller.signal, redirect: "follow" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength < 1024) {
      throw new Error(`downloaded file is suspiciously small (${bytes.byteLength} bytes)`);
    }
    await verifySha256(url, bytes, controller.signal);
    writeFileSync(tmp, bytes);
    renameSync(tmp, target);
    if (process.platform !== "win32") chmodSync(target, 0o755);
    return target;
  } catch (err) {
    rmSync(tmp, { force: true });
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(
      `failed to download rustxng from ${url} (${msg}); install it manually and set PI_RUSTXNG_BIN, or point PI_RUSTXNG_URL at a running service`,
    );
  } finally {
    clearTimeout(timer);
  }
}

// ── Server lifecycle ─────────────────────────────────────────────────────────
let serverProc: ChildProcess | null = null;
let serverStarting: Promise<string> | null = null;

async function isUp(base: string): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1500);
  try {
    const res = await fetch(`${base}/healthz`, { signal: controller.signal });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function stopSpawnedServer(): void {
  const proc = serverProc;
  serverProc = null;
  if (!proc) return;
  try {
    proc.kill();
  } catch {
    /* already gone */
  }
}

/** Return the base URL of a usable service, spawning one if needed. */
async function ensureServer(): Promise<string> {
  const external = externalUrl();
  if (external) return external;

  const base = localBaseUrl();
  if (serverProc && !serverProc.killed && serverProc.exitCode === null) {
    if (await isUp(base)) return base;
    // Our child is alive but not answering — start over.
    stopSpawnedServer();
  }
  // Someone else (another pi process, a manual start) may already serve it.
  if (await isUp(base)) return base;

  if (serverStarting) return serverStarting;

  serverStarting = (async () => {
    try {
      const bin = await ensureBinary();
      const proc = spawn(bin, ["--profile", "full", "--bind", resolveHost(), "--port", String(resolvePort())], {
        stdio: "ignore",
        windowsHide: true,
      });
      let spawnError: Error | null = null;
      proc.on("error", (err) => {
        spawnError = err instanceof Error ? err : new Error(String(err));
      });
      proc.on("exit", () => {
        if (serverProc === proc) serverProc = null;
      });
      serverProc = proc;

      const deadline = Date.now() + STARTUP_TIMEOUT_MS;
      while (Date.now() < deadline) {
        if (spawnError) throw spawnError;
        if (proc.exitCode !== null) {
          throw new Error(
            `rustxng exited with code ${proc.exitCode} before becoming ready (is port ${resolvePort()} in use?)`,
          );
        }
        if (await isUp(base)) return base;
        await new Promise((r) => setTimeout(r, 250));
      }
      stopSpawnedServer();
      throw new Error(`rustxng did not become ready within ${STARTUP_TIMEOUT_MS / 1000}s at ${base}`);
    } finally {
      serverStarting = null;
    }
  })();
  return serverStarting;
}

// ── Result mapping ───────────────────────────────────────────────────────────
// Note: `type` (not `interface`) so the object literal type gets an implicit
// index signature and satisfies `JsonValue` in `structuredContent`.
type SearchResult = {
  title: string;
  url: string;
  description: string;
  position: number;
};

interface UpstreamStatus {
  unresponsiveEngines: string[];
  suspendedEngines: string[];
}

function asArray<T>(v: unknown): T[] {
  return Array.isArray(v) ? (v as T[]) : [];
}

/** Normalize the raw JSON payload into ranked results + upstream engine state. */
function mapResults(payload: any, limit: number): { results: SearchResult[]; upstream: UpstreamStatus } {
  const raw = asArray<any>(payload?.results);
  const out: SearchResult[] = [];
  const seen = new Set<string>();

  for (const item of raw) {
    const url = String(item?.url ?? "").trim();
    if (!url || seen.has(url)) continue;
    seen.add(url);
    out.push({
      title: String(item?.title ?? "").trim(),
      url,
      description: String(item?.content ?? "").trim(),
      position: out.length + 1,
    });
    if (out.length >= limit) break;
  }

  // Diagnostic fields: only used to explain an empty result set honestly.
  const unresponsiveEngines = asArray<any>(payload?.unresponsive_engines)
    .map((e) => (Array.isArray(e) ? String(e[0] ?? "") : String(e ?? "")))
    .filter(Boolean);
  const suspendedEngines = asArray<any>(payload?.suspended_engines)
    .map((e) => String(e?.engine ?? ""))
    .filter(Boolean);

  return { results: out, upstream: { unresponsiveEngines, suspendedEngines } };
}

function describeUpstream(upstream: UpstreamStatus): string {
  const parts: string[] = [];
  if (upstream.unresponsiveEngines.length) {
    parts.push(`unresponsive: ${upstream.unresponsiveEngines.join(", ")}`);
  }
  if (upstream.suspendedEngines.length) {
    parts.push(`suspended: ${upstream.suspendedEngines.join(", ")}`);
  }
  return parts.join("; ");
}

// ── HTTP client ──────────────────────────────────────────────────────────────
async function search(
  query: string,
  limit: number,
  signal?: AbortSignal,
): Promise<{ results: SearchResult[]; upstream: UpstreamStatus }> {
  const base = await ensureServer();
  const url = `${base}/search?q=${encodeURIComponent(query)}&format=json&max_results=${limit}`;

  const timeoutMs = resolveTimeoutMs();
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason);
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  const timer = setTimeout(
    () => controller.abort(new Error(`request timed out after ${Math.round(timeoutMs / 1000)}s`)),
    timeoutMs,
  );

  let res: Response;
  try {
    res = await fetch(url, { signal: controller.signal, headers: { accept: "application/json" } });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(
      `search service unreachable at ${base} (${msg}); set PI_RUSTXNG_URL to your RustXNG service or PI_RUSTXNG_BIN to a binary`,
    );
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", onAbort);
  }

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    const detail = body.trim().slice(0, 200);
    throw new Error(`search service returned HTTP ${res.status}${detail ? `: ${detail}` : ""}`);
  }

  let payload: any;
  try {
    payload = await res.json();
  } catch {
    throw new Error("search service returned invalid JSON");
  }

  return mapResults(payload, limit);
}

// ── Tool definition ──────────────────────────────────────────────────────────
const BingSearchParams = Type.Object({
  query: Type.String({ description: "The search query." }),
  limit: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: MAX_LIMIT,
      description: "How many results to collect (default 5, max 200).",
    }),
  ),
});

const SearchResultSchema = Type.Object({
  title: Type.String(),
  url: Type.String(),
  description: Type.String(),
  position: Type.Integer(),
});

const BingSearchOutputSchema = Type.Object({
  backend: Type.String(),
  query: Type.String(),
  results: Type.Array(SearchResultSchema),
});

interface BingSearchDetails {
  backend: string;
  query: string;
  limit: number;
  resultCount: number;
  elapsedMs: number;
  truncated?: boolean;
}

const bingSearchTool = defineTool({
  name: "bing_search",
  label: "Bing Search",
  description:
    "Search the web via a local RustXNG metasearch service (aggregates many upstream engines and returns a ranked list of results — title, URL, description, metadata only). Choose how many results to collect via `limit` (default 5, max 200). The number of results may be lower than `limit`; a single call is bounded by a request timeout. Use a fetch/read tool to retrieve the full content of a specific URL.",
  promptSnippet: "Web search via RustXNG metasearch (title, URL, description).",
  promptGuidelines: [
    "Use bing_search to discover current web pages; then use a fetch/read tool on the returned URLs to get full page content.",
  ],
  parameters: BingSearchParams,
  outputSchema: BingSearchOutputSchema,
  annotations: {
    readOnlyHint: true,
    openWorldHint: true,
  },

  async execute(_toolCallId, params, signal, _onUpdate, _ctx) {
    const query = String(params.query ?? "").trim();
    if (!query) {
      return {
        content: [{ type: "text", text: "Error: query must not be empty." }],
        details: { backend: "rustxng", query: "", limit: 0, resultCount: 0, elapsedMs: 0 } as BingSearchDetails,
        isError: true,
      };
    }
    const limit = Math.min(params.limit ?? 5, MAX_LIMIT);
    const started = Date.now();

    try {
      const { results, upstream } = await search(query, limit, signal);
      const elapsedMs = Date.now() - started;

      // 0 results is not "nothing exists on the internet" — surface why.
      if (results.length === 0) {
        const why = describeUpstream(upstream);
        const msg = `search returned 0 results for "${query}" (upstream engines may be unavailable or rate-limited${why ? `; ${why}` : ""})`;
        return {
          content: [{ type: "text", text: msg }],
          details: { backend: "rustxng", query, limit, resultCount: 0, elapsedMs } as BingSearchDetails,
          isError: true,
        };
      }

      const json = JSON.stringify({ backend: "rustxng", query, results }, null, 2);
      const truncation = truncateHead(json, {
        maxLines: DEFAULT_MAX_LINES,
        maxBytes: DEFAULT_MAX_BYTES,
      });
      let text = truncation.content;
      if (truncation.truncated) {
        text += `\n\n[Output truncated: ${truncation.outputLines} of ${truncation.totalLines} lines (${formatSize(truncation.outputBytes)} of ${formatSize(truncation.totalBytes)}).]`;
      }

      const details: BingSearchDetails = {
        backend: "rustxng",
        query,
        limit,
        resultCount: results.length,
        elapsedMs,
        truncated: truncation.truncated,
      };
      return {
        content: [{ type: "text", text }],
        details,
        structuredContent: { backend: "rustxng", query, results },
      };
    } catch (err) {
      if (signal?.aborted) {
        return {
          content: [{ type: "text", text: "Search aborted." }],
          details: { backend: "rustxng", query, limit, resultCount: 0, elapsedMs: Date.now() - started } as BingSearchDetails,
          isError: true,
        };
      }
      const msg = err instanceof Error ? err.message : String(err);
      return {
        content: [{ type: "text", text: `Error searching: ${msg}` }],
        details: { backend: "rustxng", query, limit, resultCount: 0, elapsedMs: Date.now() - started } as BingSearchDetails,
        isError: true,
      };
    }
  },
});

export default function (pi: ExtensionAPI) {
  pi.registerTool(bingSearchTool);
  pi.on("session_shutdown", () => {
    stopSpawnedServer();
  });
  process.once("exit", () => stopSpawnedServer());
}
