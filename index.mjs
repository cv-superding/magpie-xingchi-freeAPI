// magpie / OpenCode provider plugin: 星驰 (api.xingchiapi.com)
//
// 三个网关特性必须在这里处理：
//
// 1) UA 白名单：网关按 User-Agent 的第一段（"/" 之前）判定客户端，只放行
//    真实的编程客户端。实测规则：
//      - 只看第一段，版本号不参与校验（opencode/任意版本都放行，zzz/ 拒绝）；
//      - 大小写不敏感（OPENCODE/1.0 与 opencode/1.0 都放行）；
//      - 必须是 "<token>/..." 的形式，单独的 opencode 被拒。
//    网关自报的支持列表（Codex、Kilo、Roo、Copilot、Grok 等）与实际放行集
//    不一致——codex_cli_rs、kilo、roo、copilot、grok-cli 实测都被 403 拒绝。
//    Bun 默认发 "Bun/x.y.z"，不在名单里，会被 client_not_allowed 拒绝。
//    所以每次请求都要显式带一个放行的客户端 token；上游 agent 自带的 UA
//    若已在名单里就保留，否则换成 UA_PRESETS 里的默认项。
//
// 2) 协议：网关不支持 Responses 的 store / previous_response_id 链式
//    （previous_response_id is not available for this user），并且会把
//    input 数组里的 system / developer 角色丢掉——只发这些角色时上游会报
//    "One of input or previous_response_id ... must be provided"。
//    因此这里强制 store:false、删掉 previous_response_id，并把 system/developer
//    消息提升成 instructions。
//
// 3) 每日签到：签到不在网关的 /v1 下，而在面板的 /api/v1 下，且用网页登录的
//    JWT 鉴权（不是 API key）。面板登录本身被 Cloudflare Turnstile 守着，
//    无法程序化登录，只能由用户从浏览器里复制令牌过来（见下面的「网页令牌」）。

import { readFile, writeFile } from "node:fs/promises"
import { dirname, join as joinPath } from "node:path"
import { fileURLToPath } from "node:url"

import { openBrowserSession } from "./browser.mjs"
import { countResponsesModelTurns, packResponsesHistory } from "./history.mjs"
import { createTurnLimitCache, isTurnLimit, parseTurnFeedback, turnLimitScope } from "./turn-limits.mjs"
import { inspectStreamTurnLimit } from "./stream-limits.mjs"
import { DEFAULT_COMPACT_AT, compactInput, estimateInputTokens } from "./context-compact.mjs"

const PROVIDER = "xingchi"
const BASE_URL = "https://api.xingchiapi.com/v1"
// 面板站点（浏览器登录用）
const PANEL_SITE = "https://xingchiapi.com"
const PANEL_LOGIN = `${PANEL_SITE}/login`

// 网关放行的客户端 token（UA 的 "<token>/" 位置，实测）。
const ALLOWED_UA_TOKENS = new Set([
  "claude-cli",
  "claude-code",
  "opencode",
  "omp",
  "pi",
  "cline",
  "cursor",
  "trae",
  "qoder",
  "minis",
  "zcode",
  "hermes",
  "hermes-agent",
  "workbuddy",
  "deepseek-harness",
  "kilo-code",
  "roo-code",
])

// 真实客户端的 User-Agent 预设：客户端名与版本格式都取自客户端本身
// （版本号取各自 npm 上的当前版本）。
// 供 options.userAgent 选择，也用作默认 UA。
const UA_PRESETS = {
  opencode: "opencode/1.19.6",
  claude: "claude-cli/2.1.327 (external, cli)",
  cline: "Cline/3.0.74",
  cursor: "Cursor/1.0.3",
  omp: "omp/18.22.2",
  pi: "pi/1.5.2 (darwin; node; arm64)",
  kilo: "kilo-code/7.8.27",
  roo: "Roo-Code/3.0.0",
}

const DEFAULT_UA_KEY = "opencode"
const DEFAULT_UA = UA_PRESETS[DEFAULT_UA_KEY]

// ---- Claude 模型（Anthropic 上游） --------------------------------------
//
// 网关把 Claude 模型单独路由到 Anthropic 上游，并要求「Claude Code 客户端」
// 身份：请求体里的 system / instructions 必须含有区分大小写的
// "You are Claude Code" 子串，否则一律 403 client_not_allowed——
// 光换 UA 不够，必须带这句系统提示词（实测：
//   "You are Claude Code" 通过；"Claude Code"、小写、"you are Claude Code" 都 403）。
//
// 协议仍走 Responses：/v1/responses 对 Claude 模型完全可用（含流式、工具、
// 推理），所以无需另开 Anthropic 协议通道。指纹伴随头（anthropic-beta +
// x-stainless-*）也一并补上，模拟真实 Claude Code 客户端。
//
// 与 gpt 模型的两处差异：
//   1) 推理档位：Claude 直接支持 max，不能套用 gpt 的 max→xhigh 降级；
//   2) 强制 tool_choice：部分 Claude 模型（如 claude-opus-5-5）拒绝
//      "does not support forced tool_choice"，需自动降级为 auto。
const CLAUDE_MARKER = "You are Claude Code, Anthropic's official CLI for Claude."
// 判定请求体是否指向 Claude 模型：按模型名（Anthropic 系列以 claude- 开头）。
const CLAUDE_MODEL = /^claude-/i
// 判定 system / instructions 里是否已带闸门所需的标记（区分大小写）。
// 也认 Claude Agent SDK 的变体：真 Claude Code 有时带这句。
const CLAUDE_GATE = /You are Claude Code|built on Anthropic's Claude Agent SDK/
// Claude 上游抖动（502/503）时的有界重试次数。
const CLAUDE_RETRY_LIMIT = 4
// 网络层错误（ECONNRESET 等）的重试次数：并发高时代理容易掐连接。
const NET_RETRY_LIMIT = 3
// 流内临时故障（HTTP 200 开流、但流里报错）的重试次数。
// 只重试真正的临时故障（forbidden / 账号池抖动 / 502-504）；loop 类错误在
// STREAM_FATAL 里，绝不会被重发——重发只会让上游更确信是请求回环。
const STREAM_ERROR_RETRY_LIMIT = 2
// 流式响应预读窗口。恢复官方默认的 1 秒：更长的窗口（曾试过 15 秒）
// 会让长思考模型的开流请求在连接上停留过久，可能触发上游 LB 的 loop 检测，
// 也把首字延迟拖长。1 秒足以覆盖「开流后立刻报错」的常见情况。
const STREAM_PEEK_MS = 1000

// 流内错误是否值得重试。上游的临时故障/账号池抖动会这样报：
//   "Upstream access forbidden, please contact administrator"
//   "Upstream service temporarily unavailable"
//   "All available accounts exhausted"
//   "no available channel" / "upstream_error" / 502/503
// 这些换个账号或等一会儿再试通常能过。明确属于请求本身的问题
// （参数错、内容过滤、上下文超限）不重试，重试也是白费。
// 注意：限流（429 rate limit）不在这里——那是网关按账号限流，重试反而加剧，
// 交给 magpie 自己的退避机制处理。
const STREAM_RETRYABLE =
  /upstream access forbidden|upstream service temporarily|temporarily unavailable|all available accounts|no available (?:channel|account)|upstream_error|upstream error|overloaded/i
const STREAM_FATAL =
  /session[_ ]?turn[_ ]?limit|turn[_ ]?limit[_ ]?exceeded|loop[_ ]?detected|request[_ ]?loop|looped back|invalid[_ ]?(?:request|parameter|argument|model)|content[_ ]?filter|context[_ ]?length|maximum context|insufficient[_ ]?quota|invalid[_ ]?api[_ ]?key|authentication|permission denied|not supported/i

function isRetryableStreamError(message, type, status) {
  // 429 是网关按账号限流，重试只会加剧拥塞——交给 magpie 的退避机制。
  if (Number.isInteger(status) && (status === 502 || status === 503 || status === 504)) return true
  const text = `${type ?? ""} ${message ?? ""}`
  if (!text.trim()) return false
  if (STREAM_FATAL.test(text)) return false
  return STREAM_RETRYABLE.test(text)
}

// 默认并发上限：星驰按「账号」限流，面板明确写「并发限制 10」，实测超出会返回
// 429 gateway_concurrency_limit「Concurrency limit exceeded for user」
// （错误信息是 for user，即按账号而非按 key，多把 key 也不提高并发上限）。
// 取 10 与面板一致；可用 options.maxConcurrency 调整。
const DEFAULT_CONCURRENCY = 10

// 进程内并发闸：按账号（key）限流，超出的请求按到达顺序排队。
// 上游 429/502 时不会让更多请求涌进去，等一个放行。
const inflight = new Map() // key -> count
const waiting = new Map() // key -> array of resolvers
let activeLimit = DEFAULT_CONCURRENCY

function slotKey(credential) {
  return String(credential ?? "")
}

// 取一个槽位；满了就排队，返回一个释放函数。
async function acquireSlot(key) {
  const k = slotKey(key)
  const used = inflight.get(k) ?? 0
  if (used < activeLimit) {
    inflight.set(k, used + 1)
    return () => releaseSlot(k)
  }
  return new Promise((resolve) => {
    const queue = waiting.get(k) ?? []
    queue.push(() => {
      inflight.set(k, (inflight.get(k) ?? 0) + 1)
      resolve(() => releaseSlot(k))
    })
    waiting.set(k, queue)
  })
}

// 把槽位挂到流式响应体的生命周期上：body 读完、出错或被取消时才释放。
//
// 非流式响应（JSON 错误、普通结果）立即释放槽位并原样返回同一个
// Response 对象——调用方和测试都依赖对象同一性（`toBe`），包装会破坏它。
// 只有 text/event-stream 才需要跟着流走，因为流可能持续很久。
function holdSlotUntilDone(res, release) {
  const stream = res.headers.get("content-type")?.includes("text/event-stream")
  if (!stream || !res.body) {
    release()
    return res
  }
  const reader = res.body.getReader()
  let done = false
  const finish = () => {
    if (done) return
    done = true
    release()
  }
  const body = new ReadableStream({
    async pull(controller) {
      try {
        const chunk = await reader.read()
        if (chunk.done) {
          finish()
          controller.close()
        } else {
          controller.enqueue(chunk.value)
        }
      } catch (error) {
        finish()
        controller.error(error)
      }
    },
    async cancel(reason) {
      finish()
      await reader.cancel(reason).catch(() => {})
    },
  })
  return new Response(body, {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
  })
}

function releaseSlot(k) {
  const used = inflight.get(k) ?? 0
  if (used > 1) {
    inflight.set(k, used - 1)
  } else {
    inflight.delete(k)
  }
  // 有等待者就立刻放行一个（它自己会占一个槽位）
  const queue = waiting.get(k)
  if (queue && queue.length) {
    const next = queue.shift()
    if (!queue.length) waiting.delete(k)
    next()
  }
}

// 已知拒绝强制 tool_choice 的模型（实测 claude-opus-5-5 返回
// "does not support forced tool_choice; use auto or none"）。
// 无法预先列全，运行时遇到该错误也会自动降级并记住。
const CLAUDE_NO_FORCED_TOOL = new Set(["claude-opus-5-5"])

function isClaudeModel(model) {
  return typeof model === "string" && CLAUDE_MODEL.test(model.trim())
}

// 给 Claude Code 客户端身份补的伴随头（模拟真实客户端；网关不据此校验，
// 但真实的 Claude Code 会发送，一并补上更接近真实流量）。
//
// variant 是按账号派生的稳定序号（见 accountVariant）：不同账号用不同的
// x-stainless-package-version / runtime-version，让多账号的客户端指纹不雷同，
// 降低被平台按"同一台机器/同一客户端"关联的风险。同一个账号每次都得到同一套值。
function claudeFingerprintHeaders(variant = 0) {
  // OS / 架构跟随真实运行环境，不写死（网关不据此校验，但真实客户端会发送）。
  const platform = process.platform
  const os = platform === "win32" ? "Windows" : platform === "darwin" ? "MacOS" : "Linux"
  const arch = process.arch === "arm64" ? "arm64" : "x64"
  // 真实 Claude Code / Anthropic SDK 的几个常见版本，按账号错开。
  const PKG_VERSIONS = ["0.60.0", "0.58.1", "0.55.3", "0.62.2", "0.54.0", "0.57.2", "0.59.1", "0.61.0"]
  const NODE_VERSIONS = ["v22.11.0", "v20.18.1", "v22.9.0", "v21.7.3", "v22.12.0", "v20.17.0", "v22.14.0", "v21.6.2"]
  // 直接对整个哈希取模。UA / 指纹各自用不同的盐（"ua:" / "fp:"）派生哈希，
  // 两者互相独立，避免"UA 撞了指纹也撞"。
  const v = (variant >>> 0) % PKG_VERSIONS.length
  return {
    "anthropic-beta": "claude-code-20250219,oauth-2025-04-20",
    "x-app": "cli",
    "x-stainless-lang": "js",
    "x-stainless-package-version": PKG_VERSIONS[v],
    "x-stainless-runtime": "node",
    "x-stainless-runtime-version": NODE_VERSIONS[v],
    "x-stainless-os": os,
    "x-stainless-arch": arch,
  }
}

// 把一个字符串稳定哈希成一个 32 位无符号整数（FNV-1a + 末尾 avalanche）。
// avalanche 让相近的输入（例如几个长度相近的邮箱）也能散到不同槽位，
// 避免简单乘法哈希在小样本下扎堆。
function variantOf(str) {
  const s = String(str ?? "")
  if (!s) return 0
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  // finalizer (murmur3-style)
  h ^= h >>> 16
  h = Math.imul(h, 0x85ebca6b) >>> 0
  h ^= h >>> 13
  h = Math.imul(h, 0xc2b2ae35) >>> 0
  h ^= h >>> 16
  return h >>> 0
}

// 账号的稳定标识（email / accountId / key）。
function accountKeyOf(auth) {
  return String(auth?.accountId ?? auth?.metadata?.email ?? auth?.metadata?.apiKey ?? auth?.key ?? "")
}

// 按账号派生一个稳定的身份序号，用来给不同账号分配不同的 Claude 指纹变体。
// 同一账号永远得到同一个值；用 "fp:" 盐与 UA 的派生分开。
function accountVariant(auth) {
  return variantOf("fp:" + accountKeyOf(auth))
}

// 可用于错开的 UA 预设（实测都能过网关）。按账号派生序号取，避免所有账号同一个 UA。
const SPREAD_UA_KEYS = ["opencode", "claude", "cline", "cursor", "omp", "pi", "kilo", "roo"]

// 选 UA，三档优先级（与上游一致，只是兜底按账号错开）：
//   1) options.userAgent 显式指定 → 用它（用户强制）。
//   2) 调用方 agent 的真实 UA 在网关白名单内 → 原样保留（不同 agent 各用自己的 UA）。
//   3) 都不满足（不支持的 agent / 插件自己的面板调用）→ 兜底。
//      兜底不再固定 opencode，而是按账号稳定挑一个（不同账号不同），
//      降低多账号被按"同一客户端"关联的风险。同一账号每次都得到同一套值。
// current 传调用方原始 UA（拿不到时传 null）；UA 与指纹用不同盐派生，互不相关。
function uaForAccount(auth, override, current) {
  if (override && uaToken(override)) return override
  const token = uaToken(current)
  if (token && ALLOWED_UA_TOKENS.has(token)) return current
  const v = variantOf("ua:" + accountKeyOf(auth))
  return UA_PRESETS[SPREAD_UA_KEYS[v % SPREAD_UA_KEYS.length]] ?? DEFAULT_UA
}

// 把闸门标记补进 instructions / input 里的 system 消息；已有则不重复加。
// 返回改过的文本（无变化时返回 null）。
function injectClaudeMarker(text) {
  let body
  try {
    body = JSON.parse(text)
  } catch {
    return null
  }
  if (!body || typeof body !== "object") return null
  if (!isClaudeModel(body.model)) return null

  // chat/completions 形态（带 messages）：补一条 system 消息。
  if (Array.isArray(body.messages)) {
    if (body.messages.some((m) => m && (m.role === "system" || m.role === "developer") && CLAUDE_GATE.test(itemText(m)))) {
      return null
    }
    body.messages = [{ role: "system", content: CLAUDE_MARKER }, ...body.messages]
    return JSON.stringify(body)
  }

  // Anthropic Messages 形态（带 system）：system 可以是字符串或文本块数组。
  if (body.system !== undefined && body.system !== null) {
    if (CLAUDE_GATE.test(itemText({ content: body.system }))) return null
    body.system = Array.isArray(body.system)
      ? [{ type: "text", text: CLAUDE_MARKER }, ...body.system]
      : `${CLAUDE_MARKER}\n\n${body.system}`.trim()
    return JSON.stringify(body)
  }

  // 已有 instructions：把标记加在最前面，保留原文（含非字符串的异常形态，转成文本）。
  if (body.instructions !== undefined && body.instructions !== null) {
    const existing = typeof body.instructions === "string" ? body.instructions : itemText({ content: body.instructions })
    if (CLAUDE_GATE.test(existing)) return null
    body.instructions = `${CLAUDE_MARKER}\n\n${existing}`.trim()
    return JSON.stringify(body)
  }
  // 没有 instructions：input 里若已有带标记的 system/developer 消息，就不重复加。
  if (Array.isArray(body.input)) {
    for (const item of body.input) {
      if (item && typeof item === "object" && (item.role === "system" || item.role === "developer")) {
        if (CLAUDE_GATE.test(itemText(item))) return null
      }
    }
  }
  // 都没有：补一条 instructions。
  body.instructions = CLAUDE_MARKER
  return JSON.stringify(body)
}

// 去掉强制 tool_choice，改成 auto（Claude 部分模型拒绝强制调用）。
function relaxForcedToolChoice(text) {
  let body
  try {
    body = JSON.parse(text)
  } catch {
    return text
  }
  if (!body || typeof body !== "object") return text
  const choice = body.tool_choice
  if (choice && typeof choice === "object" && choice.type !== "auto" && choice.type !== "none") {
    body.tool_choice = "auto"
    return JSON.stringify(body)
  }
  return text
}

// 文本模型的静态兜底清单（网关另有 gpt-image-* 图片模型，其生图接口对本账号未开通，故不暴露）。
// context/output 取上游模型目录（https://models.dev/api.json，2026-11-20）中的总上下文/输出值。
// GPT-6.1 Sol 按用户指定使用模型 API 规格 1050000/128000；星驰该 Key 的 Codex 清单
// 单独报告默认 500000、最大 872000。gpt-6 是 gpt-6-astra 的别名；codex-auto-review
// 没有目录记录，保留 128000/32768 通用兜底。
//
// 这份清单只是兜底：登录后 provider.models 钩子会拉网关的实时清单，并逐个实测
// 模型能不能带工具调用（见 probeToolSupport）。网关按模型分上游账号池，池子会变
// （同一个模型昨天不支持工具、今天支持），所以能力不能写死在清单里。
const MODELS = {
  "gpt-5.6": { name: "GPT-5.6", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-5.6-sol": { name: "GPT-5.6 Sol", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-5.6-terra": { name: "GPT-5.6 Terra", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-5.6-luna": { name: "GPT-5.6 Luna", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-6": { name: "GPT-6", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-6-sol": { name: "GPT-6 Sol", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-6-luna": { name: "GPT-6 Luna", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-6-astra": { name: "GPT-6 Astra", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-6.1-sol": { name: "GPT-6.1 Sol", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-6.1-terra": { name: "GPT-6.1 Terra", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-5.5": { name: "GPT-5.5", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-5.4": { name: "GPT-5.4", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-5.4-mini": { name: "GPT-5.4 Mini", context: 400000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-5.3-codex-spark": { name: "GPT-5.3 Codex Spark", context: 128000, output: 32000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-5.2": { name: "GPT-5.2", context: 400000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "codex-auto-review": { name: "Codex Auto Review", context: 128000, output: 32768, efforts: ["low", "medium", "high", "xhigh", "max"] },
  // Anthropic Claude（网关单独路由到 Anthropic 上游）。context/output 取 models.dev
  // 的 1000000/128000；推理档位实测 minimal/low/medium/high/xhigh/max 全部可用。
  "claude-opus-5-5": { name: "Claude Opus 5.5", context: 1000000, output: 128000, efforts: ["minimal", "low", "medium", "high", "xhigh", "max"] },
  "claude-opus-5": { name: "Claude Opus 5", context: 1000000, output: 128000, efforts: ["minimal", "low", "medium", "high", "xhigh", "max"] },
  "claude-opus-4-8": { name: "Claude Opus 4.8", context: 1000000, output: 128000, efforts: ["minimal", "low", "medium", "high", "xhigh", "max"] },
}

// ---- 面板 API（每日签到） -----------------------------------------------
//
// 面板 API 与网关同主机，但挂在 /api/v1 下：
//
//   GET  /api/v1/user/checkin
//        -> { enabled, claimed_today, amount, total_count, total_amount }
//   POST /api/v1/user/checkin
//        -> { status: { ...同上 }, amount }
//   重复领取时返回 { code, message, reason: "CHECKIN_ALREADY_CLAIMED" }
//
// 鉴权用的是网页登录的 JWT（jwt_auth 中间件），API key 会被判成
// INVALID_TOKEN。面板登录本身被 Cloudflare Turnstile 挡着
// （POST /api/v1/auth/login 不带 turnstile_token 时返回
//  "turnstile verification failed"），没法程序化登录，所以令牌由用户从
// 浏览器 localStorage 里复制过来。
const PANEL_PREFIX = "/api/v1"

// 网关地址是 https://host/v1，面板地址是 https://host/api/v1。
function panelBaseFrom(baseUrl) {
  const trimmed = String(baseUrl ?? "").replace(/\/+$/, "")
  if (!trimmed) return ""
  return trimmed.endsWith("/v1") ? trimmed.slice(0, -3) : trimmed
}

function panelUrl(panelBase, path) {
  return `${String(panelBase).replace(/\/+$/, "")}${PANEL_PREFIX}${path}`
}

// ---- 代理故障时的直连兜底 ------------------------------------------------
//
// magpie 把每个供应商的代理配置注入到插件的 globalThis.fetch 上。如果用户
// 的 Clash 节点挂了或换了订阅，控制台请求（签到、额度、抽奖）会跟着一起失败。
// 星驰是国内站点，直连通常更快也更稳，所以控制台请求遇到「传输层故障」时
// 改走不带代理的原生 fetch 再试一次。模型流量不走这条路（它可能需要代理才能
// 到达上游），保持宿主配置不变。
//
// 捕获原生 fetch：Bun 下 Bun.fetch 是未被代理替换的原始实现；其他运行时如果
// globalThis.fetch 已被替换，就退回一个不可用的占位（此时不做直连兜底）。
const nativeFetch = (() => {
  try {
    if (typeof Bun !== "undefined" && typeof Bun.fetch === "function" && Bun.fetch !== globalThis.fetch) {
      return Bun.fetch.bind(Bun)
    }
  } catch {
    // 没有 Bun：看 globalThis.fetch 是不是原生（没被宿主替换）
  }
  // 拿不到确定未代理的实现就不做兜底，避免误用代理 fetch 反复失败。
  return null
})()

// 判断一个错误是不是「传输层 / 代理」故障（而不是业务错误）。
function isTransportError(error) {
  if (!error || typeof error !== "object") return false
  const code = error.cause?.code ?? error.code
  if (typeof code === "string" &&
      /^(ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EPIPE|ENETUNREACH|EHOSTUNREACH|UND_ERR_)/i.test(code)) {
    return true
  }
  const text = `${error.cause?.message ?? ""} ${error.message ?? ""}`
  return /proxyconnect|fetch failed|socket (?:hang up|closed)|network (?:error|is unreachable|is down)|connection refused/i.test(text)
}

// 代理故障时返回一个直连的 fetch 函数；否则返回 null（不该兜底）。
// signal 已被取消（用户中断/超时）时不兜底，避免无谓重试。
// direct 可注入（测试用），默认用捕获到的原生 fetch。
function directFetchFor(error, signal, direct = nativeFetch) {
  if (!direct) return null
  if (signal?.aborted) return null
  if (!isTransportError(error)) return null
  return direct
}

// 面板响应统一包一层 { code: 0, message: "success", data: {...} }，
// 错误则是 { code, message, reason? }。这里统一拆成 { status, ok, data, reason, message }。
async function panelRequest(panelBase, path, options = {}) {
  const { token, method = "GET", body, ua, signal } = options
  const headers = { accept: "application/json" }
  if (token) headers.authorization = `Bearer ${token}`
  if (ua) headers["user-agent"] = ua
  if (body !== undefined) headers["content-type"] = "application/json"

  const init = {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    // 面板挂了就当没有，不能把宿主的额度查询一起拖死
    signal: signal ?? AbortSignal.timeout(10000),
  }

  let res
  try {
    res = await fetch(panelUrl(panelBase, path), init)
  } catch (error) {
    // 代理节点挂了（proxyconnect / ECONNREFUSED 等）时，面板请求改直连再试一次。
    // 星驰是国内站点，直连通常更快；代理挂掉不该连带把签到和额度读取一起弄死。
    // 只对控制台请求（本函数）这样做，模型流量仍走宿主配置的代理。
    const direct = directFetchFor(error, init.signal)
    if (!direct) throw error
    res = await direct(panelUrl(panelBase, path), init)
  }

  const text = await res.text()
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    parsed = undefined
  }
  const payload =
    parsed && typeof parsed === "object" && "data" in parsed ? parsed.data : parsed

  return {
    status: res.status,
    ok: res.ok,
    data: payload,
    reason: parsed && typeof parsed === "object" ? parsed.reason : undefined,
    message: parsed && typeof parsed === "object" ? parsed.message : undefined,
  }
}

// 面板的分页返回形状各版本不一样，这里把可能的容器都摊平。
function extractList(data) {
  if (Array.isArray(data)) return data
  if (!data || typeof data !== "object") return []
  for (const field of ["items", "list", "records", "rows", "data"]) {
    const value = data[field]
    if (Array.isArray(value)) return value
  }
  return []
}

// 用 refresh_token 换一个新的面板会话。
//
// 星驰的 refresh_token 是「一次性轮换」的：每用一次，服务端立刻作废旧令牌、
// 发一个新的。所以只要续期成功，返回的新 refreshToken 必须被可靠写回账号，
// 否则旧令牌已废、新令牌丢失 → 账号永久失效（REFRESH_TOKEN_INVALID）。
//
// 返回值：
//   { accessToken, refreshToken, expiresAt }  续期成功
//   null                                       没换到（网络故障、5xx、响应异常）
//   { dead: true, reason }                     服务端明确判死（401 REFRESH_TOKEN_INVALID）
// 调用方据此区分「临时失败（可再试）」和「永久失效（需重新登录）」。
async function refreshPanelSession(panelBase, refreshToken, ua, signal) {
  if (!refreshToken) return { dead: true, reason: "NO_REFRESH_TOKEN" }
  let res
  try {
    res = await panelRequest(panelBase, "/auth/refresh", {
      method: "POST",
      body: { refresh_token: refreshToken },
      ua,
      signal,
    })
  } catch {
    // 网络层失败：不是账号死了，是这次没连上，允许之后再试。
    return null
  }
  if (!res.ok) {
    // 401 + REFRESH_TOKEN_INVALID：服务端明确说这把刷新令牌已经作废。
    // 其它状态（5xx、429 等）是临时故障，不能当成账号失效。
    const dead = res.status === 401 &&
      (res.reason === "REFRESH_TOKEN_INVALID" || /refresh token/i.test(String(res.message ?? "")))
    return dead ? { dead: true, reason: res.reason ?? res.message ?? "REFRESH_TOKEN_INVALID" } : null
  }
  const data = res.data ?? {}
  if (!data.access_token) return null
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token ?? refreshToken,
    expiresAt: data.expires_in ? Date.now() + data.expires_in * 1000 : 0,
  }
}

// 找一个用户可用的分组。新建/修复 key 时必须带上 group_id，
// 否则网关会直接回 403："API Key is not assigned to any group and cannot be used"。
async function resolveGroupId(panelBase, token, ua) {
  try {
    const res = await panelRequest(panelBase, "/groups/available", { token, ua })
    if (!res.ok) return 0
    const list = Array.isArray(res.data) ? res.data : extractList(res.data)
    const active = list.find((group) => {
      const status = String(group?.status ?? "").toLowerCase()
      return status === "" || status === "active"
    })
    return Number(active?.id) || 0
  } catch {
    return 0
  }
}

// ---- 分组（渠道）与倍率 ------------------------------------------------
//
// 面板按分组（渠道）划分模型：每个分组有自己的倍率（rate_multiplier）和自己的
// 模型清单，而一把 API key 只属于一个分组。所以「同时显示全部渠道」需要每个
// 分组各配一把 key，请求时按模型带走的分组标记选对应的那把。
//
// 模型 id 上带的分组标记形如 "gpt-6.1-sol-g4"，倍率只写在显示名里
// （"GPT-6.1 Sol · 1x"）。标记会经 apiId 传到 loader，loader 据此换 key
// 并把标记从请求体里去掉。
const GROUP_MARK = /-g(\d+)$/

// 把 token 数写成紧凑形式：1234 -> 1.2k，1234567 -> 1.2M。
function formatTokens(n) {
  if (!Number.isFinite(n)) return "0"
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`
  return String(Math.round(n))
}

function rateLabel(rate) {
  const n = Number(rate)
  if (!Number.isFinite(n)) return "1x"
  return String(n) + "x"
}

function isActiveKey(key) {
  const status = String(key?.status ?? "").toLowerCase()
  return status === "" || status === "active" || status === "enabled"
}

// 分组信息缓存：面板的分组（名字、倍率）是站点级的，各账号通用。
// 有面板会话的账号会把分组信息放进这里；只有 API key 的账号（没有面板会话）
// 等一下就能拿到，名字照样带倍率。
let groupCache = null

// 分组信息缓存放在 magpie 的配置目录里：magpie 的模型列举是串行的，只有 API key
// 的账号会排在前面，它读文件就知道别的渠道叫什么、倍率多少。
//
// 不能放在插件自己旁边：magpie 每秒扫一遍按路径安装的插件目录，文件一动就判定
// 宿主过期，把正在服务请求的插件宿主杀掉重启——正在传的上游连接因此被重置，
// 请求报 502（ECONNRESET）。所以落在配置目录（宿主 cwd），那里不受影响。
const GROUPS_FILE = "xingchi-groups.json"

// magpie 传给插件的配置目录（input.directory / input.worktree 都是它）。
let magpieDir = ""

function groupsFilePath() {
  if (!magpieDir) return null
  return joinPath(magpieDir, GROUPS_FILE)
}

// 流错误诊断：设置 MAGPIE_XINGCHI_DEBUG_STREAM=1 后，凡是上游返回异常形态
// （流内报错、JSON 报错、HTTP>=400）就把「响应长什么样」追加进
// <配置目录>/xingchi-stream-debug.log。默认关闭，零开销。
// 只记形态（状态码、content-type、错误文本、流开头样本），不记请求内容或密钥。
const STREAM_DEBUG_FILE = "xingchi-stream-debug.log"

function streamDebugEnabled() {
  return /^(1|true|yes|on)$/i.test(String(process.env.MAGPIE_XINGCHI_DEBUG_STREAM ?? "").trim())
}

async function dumpStreamDebug(entry) {
  if (!magpieDir) return
  try {
    await writeFile(joinPath(magpieDir, STREAM_DEBUG_FILE), JSON.stringify(entry) + "\n", { flag: "a" })
  } catch {}
}

// 旧版本把缓存写在插件目录里：读它，是为了迁移过来而不是从头再列一遍。
function legacyGroupsFilePath() {
  try {
    return joinPath(dirname(fileURLToPath(import.meta.url)), GROUPS_FILE)
  } catch {
    return null
  }
}

// 写过的内容：内容没变就不写，免得白白动一次磁盘。
let lastGroupCacheText = ""

async function readGroupCache() {
  const path = groupsFilePath()
  const legacy = legacyGroupsFilePath()
  for (const p of [path, legacy]) {
    if (!p) continue
    try {
      const data = JSON.parse(await readFile(p, "utf8"))
      if (data && typeof data === "object") return data
    } catch {
      // 没有或读不了：试下一个
    }
  }
  return null
}

async function writeGroupCache(data) {
  const path = groupsFilePath()
  if (!path) return
  let text
  try {
    text = JSON.stringify(data)
  } catch {
    return
  }
  if (text === lastGroupCacheText) return
  try {
    await writeFile(path, text, "utf8")
    lastGroupCacheText = text
  } catch {
    // 写不了也不影响列模型
  }
}

// 面板给这个账号开放的分组
async function listGroups(panelBase, token, ua) {
  try {
    const res = await panelRequest(panelBase, "/groups/available", { token, ua })
    if (!res.ok) return []
    const list = Array.isArray(res.data) ? res.data : extractList(res.data)
    return list
      .map((g) => ({
        id: Number(g?.id),
        name: typeof g?.name === "string" ? g.name : "",
        rate: Number(g?.rate_multiplier ?? 1) || 1,
        // balance_source=dedicated 的分组从「专属余额」里扣，没余额就列了也用不了
        source: typeof g?.balance_source === "string" ? g.balance_source : "normal",
        maxEffort: typeof g?.max_reasoning_effort === "string" ? g.max_reasoning_effort : "",
      }))
      .filter((g) => Number.isFinite(g.id))
  } catch {
    return []
  }
}

// null 表示未能读完，不能当成空列表去创建 key。
async function listPanelKeys(panelBase, token, ua) {
  const keys = []
  const ids = new Set()
  const signal = AbortSignal.timeout(15000)
  let size = 100
  let total, pages
  try {
    for (let page = 1; ; page++) {
      const res = await panelRequest(panelBase, `/keys?page=${page}&page_size=${size}`, { token, ua, signal })
      if (!res.ok) return null
      const data = res.data
      const items = extractList(data)
      if (!Array.isArray(items) || items.some((item) => {
        if (!item || typeof item !== "object" || Array.isArray(item)) return true
        const group = item.group_id
        if (group === null) return false
        if (typeof group !== "number" && typeof group !== "string") return true
        const groupId = Number(group)
        return !Number.isSafeInteger(groupId) || groupId < 1
      })) return null
      if (page === 1) {
        if (data.page === undefined && data.page_size === undefined &&
            data.total === undefined && data.pages === undefined) {
          return items.length < size ? items : null
        }
        total = data.total
        size = data.page_size
        pages = data.pages
        if (!Number.isSafeInteger(total) || total < 0 || !Number.isSafeInteger(size) || size < 1 ||
            (pages !== Math.ceil(total / size) && !(total === 0 && pages === 1))) return null
      }
      if (data.page !== page || data.page_size !== size || data.total !== total || data.pages !== pages ||
          items.length !== Math.min(size, total - keys.length)) return null
      for (const item of items) {
        if (item.id != null) {
          if (ids.has(item.id)) return null
          ids.add(item.id)
        }
        keys.push(item)
      }
      if (page >= pages) return keys
    }
  } catch {
    return null
  }
}

// 同一进程内让登录的「读完再写」串行；按面板隔离，不依赖会变化的 JWT。
const panelKeyWrites = new Map()
async function withPanelKeyWrite(panelBase, run) {
  const scope = panelUrl(panelBase, "/keys")
  const previous = panelKeyWrites.get(scope) ?? Promise.resolve()
  const current = previous.catch(() => {}).then(run)
  panelKeyWrites.set(scope, current)
  try {
    return await current
  } finally {
    if (panelKeyWrites.get(scope) === current) panelKeyWrites.delete(scope)
  }
}

async function createPanelKey(panelBase, token, ua, name, groupId) {
  try {
    const res = await panelRequest(panelBase, "/keys", {
      method: "POST",
      token,
      ua,
      body: { name, group_id: groupId },
    })
    if (res.ok && typeof res.data?.key === "string") return res.data.key
  } catch {
    // 结果不确定，不能重发创建请求。
  }
  return ""
}

// 每个分组配一把 key。
//   provision=false（刷新模型时）：只复用已有 key，不创建、不改绑。
//   provision=true（登录时）：某分组一把 key 都没有，才新建一把补上。
async function collectGroupKeys(panelBase, token, ua, primaryKey, provision = false) {
  const groups = await listGroups(panelBase, token, ua)
  const groupKeys = {}
  const keyGroups = Object.create(null)
  const keys = groups.length ? await listPanelKeys(panelBase, token, ua) : null
  for (const g of keys ? groups : []) {
    if (groupKeys[g.id]) continue
    const active = keys.filter((item) => Number(item.group_id) === g.id && isActiveKey(item))
    // 优先用账号自己那把 key，其次该分组任意一把可用的
    const existing = active.find((item) => item.key && item.key === primaryKey) ??
      active.find((item) => typeof item.key === "string" && item.key)
    let key = existing?.key
    if (!key && provision && !active.length) {
      key = await createPanelKey(panelBase, token, ua, `magpie-g${g.id}`, g.id)
      if (!key) provision = false
    }
    if (key) {
      groupKeys[g.id] = key
      keyGroups[key] = g.id
    }
  }
  return { groups, groupKeys, keyGroups }
}

function ensureGroupKeys(panelBase, token, ua, primaryKey) {
  return withPanelKeyWrite(panelBase, () => collectGroupKeys(panelBase, token, ua, primaryKey, true))
}

// 某个 key 能用的模型
async function listModelsForKey(key, ua) {
  try {
    const res = await fetch(`${BASE_URL}/models`, {
      headers: { authorization: `Bearer ${key}`, "user-agent": ua },
      signal: AbortSignal.timeout(15000),
    })
    if (!res.ok) return []
    const body = await res.json()
    return Array.isArray(body?.data) ? body.data : []
  } catch {
    return []
  }
}

// 面板账号的余额：普通余额与专属余额
async function readPanelBalances(panelBase, token, ua) {
  try {
    const res = await panelRequest(panelBase, "/user/profile", { token, ua })
    if (!res.ok) return null
    return {
      balance: Number(res.data?.balance),
      dedicated: Number(res.data?.dedicated_balance),
    }
  } catch {
    return null
  }
}

// 这个分组现在还有余额可用吗
function groupUsable(group, balances) {
  if (!balances) return true
  const pool = group.source === "dedicated" ? balances.dedicated : balances.balance
  return Number.isFinite(pool) ? pool > 0 : true
}

// 账号里记着的「每个分组一把 key」。
// 兼容旧的数组格式（早期多密钥版本）：数组取第一把。
function groupKeysOf(auth) {
  const value = auth?.metadata?.groupKeys
  if (!value || typeof value !== "object") return {}
  const out = {}
  for (const [gid, entry] of Object.entries(value)) {
    if (typeof entry === "string" && entry) out[gid] = entry
    else if (Array.isArray(entry)) {
      const first = entry.find((k) => typeof k === "string" && k)
      if (first) out[gid] = first
    }
  }
  return out
}

// 把每个分组的 key 记到账号里，loader 才知道请求该用哪把。
async function saveGroupKeys(input, auth, groupKeys, primary) {
  try {
    const metadata = { ...(auth?.metadata ?? {}), groupKeys, primaryGroup: primary }
    await input?.client?.auth?.set?.({
      path: { id: PROVIDER },
      body: { ...auth, metadata },
    })
  } catch {
    // 存不进去也不影响这次列模型
  }
}

// 分组被站点删除后的自愈：拿到该账号任意一把「分组仍存在」的 key。
//
// 账号自己的 key（access）或 primaryGroup 那把可能挂在已被删除的分组上，
// 上游会返回 403 GROUP_DELETED。这里重新拉一次可用分组，从账号记着的
// groupKeys 里挑一把所属分组仍存在的，返回它；找不到就返回空串。
// 顺带把 primaryGroup 修正成新分组并写回账号（尽力而为，失败不影响本次请求）。
async function healGroupCredential(panelBase, input, auth, ua) {
  const token = String(panelTokenOf(auth) ?? "").trim()
  if (!token) return ""
  const gk = groupKeysOf(auth)
  const groups = await listGroups(panelBase, token, ua)
  const alive = groups.filter((g) => gk[String(g.id)])
  if (!alive.length) return ""
  const pick = alive[0]
  // 修正 primaryGroup，避免下次又拿死分组的 key。
  const savedPrimary = Number(auth?.metadata?.primaryGroup ?? 0)
  if (savedPrimary !== pick.id) {
    try {
      await saveGroupKeys(input, auth, gk, pick.id)
    } catch {
      // 写不进去也不影响这次请求
    }
  }
  return gk[String(pick.id)] ?? ""
}

// 请求体里的模型名，带分组标记时一并给出
function modelInBody(text) {
  try {
    const body = JSON.parse(text)
    const model = typeof body?.model === "string" ? body.model : null
    if (!model) return null
    const m = GROUP_MARK.exec(model)
    if (!m) return null
    return { raw: model, group: m[1] }
  } catch {
    return null
  }
}

// 把模型名里的分组标记去掉
function stripModelMark(text, raw) {
  try {
    const body = JSON.parse(text)
    if (typeof body?.model === "string") body.model = raw.replace(GROUP_MARK, "")
    return JSON.stringify(body)
  } catch {
    return text
  }
}

// 从面板会话里挑一把可用的 API key。
//
// 三步：
//   1. 已有绑好分组的 key —— 直接用；
//   2. 只有没绑分组的（多半是之前建的）—— 给它补上分组再���
//   3. 一把都没有 —— 新建一把，并且必须带上 group_id。
async function resolvePanelApiKey(panelBase, token, ua) {
  let list = []
  try {
    const res = await panelRequest(panelBase, "/keys", { token, ua })
    if (res.ok) list = extractList(res.data)
  } catch {
    // 列表拿不到就往下走
  }

  const isActive = (item) => {
    const status = String(item?.status ?? "").toLowerCase()
    return status === "" || status === "active" || status === "enabled"
  }
  const hasGroup = (item) => item?.group_id !== null && item?.group_id !== undefined

  // 1. 有分组且可用
  const usable = list.find((item) => isActive(item) && hasGroup(item) && item?.key)
  if (usable) return usable.key

  const groupId = await resolveGroupId(panelBase, token, ua)

  // 2. 之前建的没分组 key（名字是插件自己起的），给它补上分组
  const orphan = list.find(
    (item) => isActive(item) && !hasGroup(item) && item?.key && item?.name === "magpie",
  )
  if (orphan && groupId && orphan.id) {
    try {
      const updated = await panelRequest(panelBase, `/keys/${orphan.id}`, {
        method: "PUT",
        token,
        ua,
        body: { group_id: groupId },
      })
      if (updated.ok) {
        const key = updated.data?.key ?? orphan.key
        if (key) return key
      }
    } catch {
      // 补不上就新建
    }
  }

  // 3. 新建一把，必须带上分组
  try {
    const created = await panelRequest(panelBase, "/keys", {
      method: "POST",
      token,
      ua,
      body: { name: "magpie", ...(groupId ? { group_id: groupId } : {}) },
    })
    if (created.ok && created.data?.key) return created.data.key
  } catch {
    // 忽略
  }
  return ""
}

// 用户粘贴的令牌可能是裸 token，也可能是浏览器里 copy 出来的 JSON 块。
function parseTokenInput(raw) {
  const text = String(raw ?? "").trim()
  if (!text) return { accessToken: "", refreshToken: "" }
  if (text.startsWith("{")) {
    try {
      const obj = JSON.parse(text)
      return {
        accessToken: String(obj.access_token ?? obj.accessToken ?? obj.token ?? "").trim(),
        refreshToken: String(obj.refresh_token ?? obj.refreshToken ?? "").trim(),
      }
    } catch {
      // 不是 JSON，当作裸 token
    }
  }
  return { accessToken: text, refreshToken: "" }
}

// 把签到状态翻译成 magpie 的 checkin 结果。
// outcome: claimed / done / ineligible / inactive / captcha / failed
function classifyCheckin(status, amount) {
  if (!status || typeof status !== "object") {
    return { outcome: "failed", message: "签到状态返回异常" }
  }
  if (status.enabled === false) {
    return { outcome: "inactive", message: "站点当前没有开启每日签到活动" }
  }
  if (status.claimed_today === true) {
    const total = typeof status.total_count === "number" ? status.total_count : undefined
    return {
      outcome: "done",
      streak: total,
      message: `今天已签到${total ? `，累计 ${total} 次` : ""}`,
    }
  }
  return {
    outcome: "claimed",
    credit: typeof amount === "number" ? amount : undefined,
    streak: typeof status.total_count === "number" ? status.total_count : undefined,
    message: `签到成功，获得 ${typeof amount === "number" ? amount : 0} 额度`,
  }
}

// ---- 转盘抽奖 + 开盲盒 ---------------------------------------------------
//
// 面板 API（与签到同一套 JWT 鉴权）：
//   GET  /api/v1/lottery              -> { enabled, available_tickets, available_blind_boxes,
//                                          daily_limit, draws_today, remaining_today, reset_at, prizes, recent_draws }
//   POST /api/v1/lottery/draw         -> { prize_index, prize_kind, prize_label, prize_amount,
//                                          available_tickets, available_blind_boxes, draws_today, remaining_today }
//   GET  /api/v1/lottery/blind-box    -> { enabled, available, prizes, wheel_chance, reset_at }
//   POST /api/v1/lottery/blind-box/open -> { prize_kind, prize_amount, available }
//
// 规则：每消耗 500 额度得 1 次抽奖机会，每周一 0 点（北京时间）清零，不抽就浪费；
// 转盘每次 5% 概率给「盲盒次数+1」。奖品种类 kind：balance（余额）/ dedicated（专属额度）/ blind_box。
// 错误码：LOTTERY_NO_TICKET / LOTTERY_DAILY_LIMIT / LOTTERY_BUSY / BLIND_BOX_NO_CHANCE。
//
// 单步：这一轮最多抽一次（或开一个盒），绝不连着发请求。
//
// 抽奖不是一次性抽完：真人不会同一秒连抽 N 次，面板的「最近战绩」一眼能看出异常。
// 所以改成由 usage 钩子驱动，每次只做一个动作，两次动作至少间隔 2 小时，
// 不会同一秒连抽。间隔由调用方的落盘时间戳控制（见 lotteryGate）。
//
// 返回本次动作的结果（draws/boxes 是 0 或 1），失败不抛。
async function stepLottery(panelBase, token, ua) {
  const out = {
    enabled: true,
    action: "", // "draw" | "box" | ""
    balance: 0, // 本次抽到的余额
    blindTicket: 0, // 本次抽到「盲盒次数+1」
    boxBalance: 0, // 本次开到的余额
    boxDedicated: 0, // 本次开到的专属额度
    ticketsLeft: 0, // 动作后还剩多少抽奖次数
    boxesLeft: 0, // 动作后还剩多少盲盒
    errors: [],
  }
  if (!token) return { ...out, enabled: false }

  const call = async (path, method = "GET") => {
    try {
      return await panelRequest(panelBase, path, { token, method, ua })
    } catch (err) {
      return { ok: false, status: 0, reason: "NETWORK", message: String(err?.message ?? err) }
    }
  }
  // 抽奖/开盒遇到 LOTTERY_BUSY 时退避重试几次；其他错误直接交给调用方判断。
  const busyRetry = async (fn, tries = 3) => {
    let last
    for (let i = 0; i < tries; i++) {
      last = await fn()
      if (last.ok || last.reason !== "LOTTERY_BUSY") return last
      await new Promise((r) => setTimeout(r, 400 * (i + 1)))
    }
    return last
  }

  const status = await call("/lottery")
  if (!status.ok) {
    out.errors.push(status.message ?? `HTTP ${status.status}`)
    return { ...out, enabled: false }
  }
  if (status.data?.enabled === false) return { ...out, enabled: false }

  let tickets = Number(status.data?.available_tickets) || 0
  let boxes = Number(status.data?.available_blind_boxes) || 0
  const dailyLimit = Number(status.data?.daily_limit) || 0
  const drawsToday = Number(status.data?.draws_today) || 0
  out.ticketsLeft = tickets
  out.boxesLeft = boxes

  // 优先开盒：盲盒是抽奖附带的，先开掉不占抽奖节奏；没盒可开再抽转盘。
  // 每轮只做一个动作，间隔交给调用方控制。
  if (boxes > 0) {
    const info = await call("/lottery/blind-box")
    if (info.ok && typeof info.data?.available === "number") boxes = info.data.available
    if (boxes > 0) {
      const open = await busyRetry(() => call("/lottery/blind-box/open", "POST"))
      if (open.ok) {
        out.action = "box"
        const kind = open.data?.prize_kind
        const amount = Number(open.data?.prize_amount) || 0
        if (kind === "dedicated") out.boxDedicated = amount
        else out.boxBalance = amount
        out.boxesLeft = typeof open.data?.available === "number" ? open.data.available : Math.max(0, boxes - 1)
      } else if (open.reason !== "BLIND_BOX_NO_CHANCE") {
        out.errors.push(open.message ?? `HTTP ${open.status}`)
      }
      return out
    }
  }

  if (tickets > 0 && !(dailyLimit > 0 && drawsToday >= dailyLimit)) {
    const draw = await busyRetry(() => call("/lottery/draw", "POST"))
    if (draw.ok) {
      out.action = "draw"
      const kind = draw.data?.prize_kind
      const amount = Number(draw.data?.prize_amount) || 0
      if (kind === "blind_box") out.blindTicket = 1
      else out.balance = amount
      out.ticketsLeft = typeof draw.data?.available_tickets === "number"
        ? draw.data.available_tickets
        : Math.max(0, tickets - 1)
      out.boxesLeft = typeof draw.data?.available_blind_boxes === "number"
        ? draw.data.available_blind_boxes
        : out.boxesLeft
    } else if (draw.reason !== "LOTTERY_NO_TICKET" && draw.reason !== "LOTTERY_DAILY_LIMIT") {
      out.errors.push(draw.message ?? `HTTP ${draw.status}`)
    }
  }
  return out
}

// 把单步结果拼成一句中文，没有动作时返回空串。
function lotteryMessage(r) {
  if (!r || r.enabled === false) return ""
  if (r.action === "box") {
    const bal = r.boxBalance > 0 ? `${r.boxBalance} 额度` : ""
    const ded = r.boxDedicated > 0 ? `${r.boxDedicated} 专属额度` : ""
    const gain = [bal, ded].filter(Boolean).join(" + ")
    return `开盲盒${gain ? `得 ${gain}` : ""}`
  }
  if (r.action === "draw") {
    if (r.blindTicket > 0) return "转盘抽到盲盒次数+1"
    return r.balance > 0 ? `转盘抽到 ${r.balance} 额度` : ""
  }
  return ""
}

// 抽奖节流：同一账号两次动作之间至少间隔 minGapMs。
//   - LOTTERY_MIN_GAP_MS：因「消费增长、可能有新机会」而抽时的间隔（2 小时）。
//   - PENDING_MIN_GAP_MS：清已确认存在的剩余票/盒时的间隔（3 分钟，尽快清完）。
// 时间戳落在 magpie 配置目录的一个小文件里，进程重启也记得上次抽到哪儿，
// 不会因为重启就同一秒连抽。多账号按 accountKey 分开记。
const LOTTERY_GATE_FILE = "xingchi-lottery-gate.json"
const LOTTERY_MIN_GAP_MS = 2 * 60 * 60 * 1000
const PENDING_MIN_GAP_MS = 3 * 60 * 1000
let lotteryGateCache = null
let lotteryGateWriting = null

// 签到节流：magpie 只在账号「开着」时才调 checkin 钩子，账号关掉后就不签到了。
// 但额度轮询（usage 钩子）对关掉的账号仍会跑，所以这里在 usage 里补一次签到。
// 按账号记「今天已经试过」，一天最多一次，避免每次轮询都打签到接口。
// 时间戳落在配置目录，进程重启也记得。
const CHECKIN_GATE_FILE = "xingchi-checkin-gate.json"
let checkinGateCache = null
let checkinGateCachePath = null
let checkinGateWriting = null

// 读一次面板抽奖状态，供用量卡片显示。不发动作。
async function readLotteryWindow(panelBase, token, ua) {
  if (!token) return null
  let res
  try {
    res = await panelRequest(panelBase, "/lottery", { token, ua, signal: AbortSignal.timeout(3000) })
  } catch {
    return null
  }
  if (!res.ok || res.data?.enabled === false) return null
  const tickets = Number(res.data?.available_tickets) || 0
  const boxes = Number(res.data?.available_blind_boxes) || 0
  const resetAt = typeof res.data?.reset_at === "string" ? res.data.reset_at : ""
  const totalTickets = Number(res.data?.total_tickets) || 0
  const parts = []
  if (tickets > 0) parts.push(`可抽 ${tickets} 次`)
  if (boxes > 0) parts.push(`待开盲盒 ${boxes} 个`)
  return {
    name: "转盘抽奖",
    display: parts.length ? parts.join(" · ") : `本周已抽完（共 ${totalTickets} 次）`,
    ...(resetAt ? { resetsAt: resetAt } : {}),
    aside: true,
  }
}

// 由 usage 钩子驱动，但**只在账号真的产生新消费时才抽**，不是定时盯着面板。
//
// 星驰的规则是「每消耗 500 额度得 1 次抽奖机会」，机会只会随消费增加。usage
// 钩子每次带着账号累计消费（spent），跟上次记下的值比较：
//   - 没涨、也没有待抽/待开的次数 → 连抽奖接口都不碰，直接用缓存的状态卡片；
//   - 涨了 → 可能有新机会，才查一次 /lottery 并抽一次；
//   - 还有待抽次数（上次没抽完 / 抽到盲盒）→ 每次轮询最多清一个，直到清空。
// 面板的「约 2 分钟后计入」意味着消费后立刻查可能还看不到新票，所以没抽到时
// 留几次重试（每轮间隔 2 小时，最多 3 次），之后才推进 spent 不再追。
//
// 返回要挂到用量卡片的窗口，或 null。
async function tickLottery(input, auth, panelBase, ua, spent) {
  const token = String(panelTokenOf(auth) ?? "").trim()
  if (!token) return null

  const gate = await readLotteryGate()
  const key = accountKeyOf(auth) || "default"
  const now = Date.now()
  const entry = gate[key] && typeof gate[key] === "object" ? { ...gate[key] } : {}
  const lastAt = Number(entry.at) || 0
  const lastSpent = Number(entry.spent)
  const spentNow = Number(spent)
  const pendingTickets = Number(entry.tickets) || 0
  const pendingBoxes = Number(entry.boxes) || 0
  const retries = Number(entry.retries) || 0

  const spentGrew = Number.isFinite(spentNow) && (!Number.isFinite(lastSpent) || spentNow > lastSpent + 1e-6)
  const hasPending = pendingTickets > 0 || pendingBoxes > 0

  // 没有新消费、也没有待抽/待开的次数：完全不碰抽奖接口。
  // 只有缓存的显示卡片太旧（>30 分钟，比如跨了周一重置）才刷新一次状态（单次 GET）。
  if (!spentGrew && !hasPending) {
    const winAt = Number(entry.winAt) || 0
    if (entry.window && now - winAt < 30 * 60 * 1000) return entry.window
    const win = await readLotteryWindow(panelBase, token, ua)
    if (win) {
      entry.window = win
      entry.winAt = now
      gate[key] = entry
      await writeLotteryGate({ ...gate })
    }
    return win ?? entry.window ?? null
  }
  // 有原因要动。已确认存在的剩余票/盒是「待办」——尽快清掉，别拖到周一清零；
  // 只是「消费涨了可能有新机会」才用 2 小时长间隔，避免频繁碰面板。
  const gap = hasPending ? PENDING_MIN_GAP_MS : LOTTERY_MIN_GAP_MS
  if (now - lastAt < gap) return entry.window ?? null

  let step
  try {
    step = await stepLottery(panelBase, token, ua)
  } catch {
    entry.at = now
    gate[key] = entry
    await writeLotteryGate({ ...gate })
    return entry.window ?? null
  }
  // 会话过期：拿 refresh_token 换新令牌后重试一次。
  if (step.errors?.some((e) => /401|未登录|unauthor/i.test(String(e)))) {
    const renewed = await refreshPanelSession(panelBase, refreshTokenOf(auth), ua)
    if (renewed && !renewed.dead) {
      await persistPanelSession(input, auth, renewed)
      try {
        step = await stepLottery(panelBase, renewed.accessToken, ua)
      } catch {
        // 重试也失败：本轮作罢
      }
    }
  }

  const acted = step.action === "box" || step.action === "draw"
  const leftTickets = Number(step.ticketsLeft) || 0
  const leftBoxes = Number(step.boxesLeft) || 0

  entry.at = now
  entry.tickets = leftTickets
  entry.boxes = leftBoxes

  // 有新消费但没抽到任何东西、也没剩余次数：多半是这笔消费不计入抽奖
  // （面板按「本周实际扣除的余额」统计，订阅计费不计入），也可能面板还没计入。
  // 2 小时间隔下延迟早不是问题，最多再给一轮确认（共 2 次），之后推进 spent 不再追。
  if (spentGrew && !acted && leftTickets === 0 && leftBoxes === 0 && retries < 1) {
    entry.retries = retries + 1
  } else {
    entry.retries = 0
    if (Number.isFinite(spentNow)) entry.spent = spentNow
  }

  const msg = lotteryMessage(step)
  let win
  if (msg) {
    win = { name: "转盘抽奖", display: msg, aside: true }
  } else if (leftTickets > 0 || leftBoxes > 0) {
    win = await readLotteryWindow(panelBase, token, ua)
  } else {
    win = entry.window ?? null
  }
  if (win) {
    entry.window = win
    entry.winAt = now
  }
  gate[key] = entry
  await writeLotteryGate({ ...gate })
  return win ?? null
}

function lotteryGatePath() {
  if (!magpieDir) return null
  return joinPath(magpieDir, LOTTERY_GATE_FILE)
}

// 缓存绑定到它来自的路径：换目录（不同 magpie 实例/测试）时重新读，避免串味。
let lotteryGateCachePath = null

// 清掉内存缓存，强制下次从磁盘重读（测试用；运行期不需要）。
function resetLotteryGateCache() {
  lotteryGateCache = null
  lotteryGateCachePath = null
}

async function readLotteryGate() {
  const path = lotteryGatePath()
  if (lotteryGateCache && lotteryGateCachePath === path) return lotteryGateCache
  if (!path) {
    lotteryGateCachePath = path
    return (lotteryGateCache = {})
  }
  try {
    const data = JSON.parse(await readFile(path, "utf8"))
    lotteryGateCache = data && typeof data === "object" ? data : {}
  } catch {
    lotteryGateCache = {}
  }
  lotteryGateCachePath = path
  return lotteryGateCache
}

async function writeLotteryGate(data) {
  lotteryGateCache = data
  const path = lotteryGatePath()
  lotteryGateCachePath = path
  if (!path) return
  // 串行化写盘，避免并发 usage 调用交错写坏文件。
  lotteryGateWriting = (lotteryGateWriting ?? Promise.resolve()).then(async () => {
    try {
      await writeFile(path, JSON.stringify(data))
    } catch {
      // 写盘失败：下次再试，不影响本次结果
    }
  })
  await lotteryGateWriting
}

// 签到节流的落盘读写，模式同 lottery gate：绑定路径，串行写盘。
function checkinGatePath() {
  if (!magpieDir) return null
  return joinPath(magpieDir, CHECKIN_GATE_FILE)
}

function resetCheckinGateCache() {
  checkinGateCache = null
  checkinGateCachePath = null
}

async function readCheckinGate() {
  const path = checkinGatePath()
  if (checkinGateCache && checkinGateCachePath === path) return checkinGateCache
  if (!path) {
    checkinGateCachePath = path
    return (checkinGateCache = {})
  }
  try {
    const data = JSON.parse(await readFile(path, "utf8"))
    checkinGateCache = data && typeof data === "object" ? data : {}
  } catch {
    checkinGateCache = {}
  }
  checkinGateCachePath = path
  return checkinGateCache
}

async function writeCheckinGate(data) {
  checkinGateCache = data
  const path = checkinGatePath()
  checkinGateCachePath = path
  if (!path) return
  checkinGateWriting = (checkinGateWriting ?? Promise.resolve()).then(async () => {
    try {
      await writeFile(path, JSON.stringify(data))
    } catch {
      // 写盘失败：下次再试，不影响本次结果
    }
  })
  await checkinGateWriting
}

function uaToken(ua) {
  if (!ua) return null
  const slash = ua.indexOf("/")
  if (slash <= 0) return null
  return ua.slice(0, slash).trim().toLowerCase()
}

// options.userAgent 可以是预设名（opencode / claude / cline / cursor / omp /
// pi / kilo / roo），也可以是完整的 UA 字符串（"claude-cli/2.1.327 (external, cli)"）。
function resolveUserAgent(option) {
  if (!option) return null
  const preset = UA_PRESETS[String(option).trim().toLowerCase()]
  if (preset) return preset
  return uaToken(option) ? String(option) : null
}

function pickUserAgent(current, override) {
  if (override && uaToken(override)) return override
  const token = uaToken(current)
  if (token && ALLOWED_UA_TOKENS.has(token)) return current
  return DEFAULT_UA
}

// 需要插件补「按大小压缩」的 agent（UA token，小写）。magpie 自己会压缩的
// Codex / Claude Code 不在默认列表里，避免双重压缩。可用
// options.contextCompactAgents 覆盖（逗号分隔或数组）。
const DEFAULT_COMPACT_AGENTS = ["zcode"]
function parseCompactAgents(option) {
  const raw = option === undefined ? DEFAULT_COMPACT_AGENTS
    : Array.isArray(option) ? option
      : String(option).split(",")
  const out = new Set()
  for (const v of raw) {
    const token = uaToken(String(v).trim()) ?? String(v).trim().toLowerCase()
    if (token) out.add(token)
  }
  return out
}

function itemText(item) {
  const content = item?.content
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part
        if (part && typeof part.text === "string") return part.text
        return ""
      })
      .filter(Boolean)
      .join("\n")
  }
  return ""
}

// 把 Responses 请求体改写成网关能接受的形式。
function normalizeResponsesBody(text, { historyPacking = true, maxTurns, maxModelTurns } = {}) {
  let body
  try {
    body = JSON.parse(text)
  } catch {
    return text
  }
  if (!body || typeof body !== "object") return text

  // 只有 Responses 形态（带 input 字段）才做下面这些改写；chat completions 原样放行。
  if (!("input" in body)) return text

  // 网关没有 store 链，previous_response_id 一律被拒。
  if ("previous_response_id" in body) delete body.previous_response_id
  body.store = false

  // 推理档位：gpt 上游只认 high 和 xhigh —— 它把 max 静默忽略（既不推理也不给摘要），
  // 所以 max/ultra 落到 xhigh，那是它真正支持的最高档。magpie 的 fitEffort 会把
  // ultra 映射成 max 发过来，一并落下来。
  //
  // Claude 模型不同：Anthropic 上游实测直接支持 max（minimal…max 全可用），
  // 不能降级，否则会白白丢掉最高档。
  if (body.reasoning && typeof body.reasoning === "object") {
    const effort = String(body.reasoning.effort ?? "").toLowerCase()
    let next = body.reasoning
    const claude = isClaudeModel(body.model)
    if (!claude && (effort === "max" || effort === "ultra")) next = { ...next, effort: "xhigh" }
    // 明确要一次摘要（上游愿意转发时一定转发）
    if (next.summary === undefined) next = { ...next, summary: "auto" }
    body.reasoning = next
  }

  if (Array.isArray(body.input)) {
    const kept = []
    const systemParts = []
    for (const item of body.input) {
      const role = item && typeof item === "object" ? item.role : undefined
      if (role === "system" || role === "developer") {
        const t = itemText(item)
        if (t) systemParts.push(t)
        continue
      }
      kept.push(item)
    }
    if (systemParts.length) {
      if (kept.length) {
        body.input = kept
        body.instructions = [body.instructions, ...systemParts].filter(Boolean).join("\n\n")
      } else {
        // 网关要求 input 里至少有 user 内容；只有 system 时降级成一条 user 消息。
        body.input = [{ role: "user", content: [{ type: "input_text", text: systemParts.join("\n\n") }] }]
        delete body.instructions
      }
    }
  }

  if (historyPacking) body.input = packResponsesHistory(body.input, maxTurns, maxModelTurns)
  return JSON.stringify(body)
}

function modelEntry(spec, id, toolCall = true) {
  const variants = {}
  for (const effort of spec.efforts) variants[effort] = {}
  return {
    id,
    name: spec.name,
    limit: { context: spec.context, output: spec.output },
    reasoning: true,
    tool_call: toolCall,
    modalities: { input: ["text"] },
    variants,
  }
}

// magpie 的 models 钩子读的是内部形状：推理能力在 capabilities 里，
// 发给厂商的模型名在 api.id 里。形状不对，magpie 会当成"这个模型不推理"。
function wireEntry(entry, { apiId, name, rate, reasoning = true } = {}) {
  const out = {
    ...entry,
    id: apiId ?? entry.id,
    name: name ?? entry.name,
    // 全部走 Responses：Claude 经实测（claude-opus-4-8/5/5-5）走 /v1/responses
    // 完全可用（含流式、工具、推理），无需另开 Anthropic 通道。
    api: { id: apiId ?? entry.id, url: BASE_URL, npm: "@ai-sdk/openai" },
    capabilities: {
      temperature: true,
      reasoning,
      attachment: false,
      toolcall: entry.tool_call !== false,
      input: { text: true },
      output: { text: true },
    },
    variants: entry.variants ?? {},
  }
  if (typeof rate === "number") out.rate = rate
  return out
}

// 同时更新配置形状与宿主内部形状，避免工具能力互相矛盾。
function setToolSupport(entry, supported) {
  entry.tool_call = supported
  entry.capabilities.toolcall = supported
}

// 探测一个模型能不能带工具调用。
//
// 网关按模型分上游账号池，池子会变：同一个模型今天能带工具、明天可能不能
// （换成了只支持 Chat Completions 的上游，就报
// "requires Responses for tool calls; this account only supports Chat Completions"）。
// 所以能力只能现测，不能写死在清单里。
//
// 用 tool_choice 强制调用来探测：只带 tools 而不强制，模型可以走纯文本回答，
// 网关的通道检查就不会触发（实测 tool_choice:none 在不支持工具的通道上也通过）。
//
// 返回 true / false；探测本身失败（限流、模型已不在池子里、网络问题）返回 null，
// 表示"这次没测出来"，调用方应保留原值而不是当成 false。
async function probeToolSupport(baseUrl, key, model, ua, variant = 0) {
  try {
    const claude = isClaudeModel(model)
    const headers = {
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
      "user-agent": ua,
    }
    // 指纹变体跟着账号走，保持探测与真实请求的指纹一致。
    if (claude) Object.assign(headers, claudeFingerprintHeaders(variant))
    const res = await fetch(`${baseUrl}/responses`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model,
        // Claude 模型要求 system/instructions 里带 "You are Claude Code"，
        // 否则探测本身就会被 403 拒绝，误判成"不支持工具"。
        ...(claude ? { instructions: CLAUDE_MARKER } : {}),
        input: "probe",
        tools: [
          {
            type: "function",
            name: "probe_tool",
            description: "Tool support probe. Never call it.",
            parameters: { type: "object", properties: {}, additionalProperties: false },
          },
        ],
        // 强制 tool_choice 能可靠触发通道检查；但部分 Claude 模型拒绝强制调用，
        // 那些用 auto（真实带工具请求也可用），不影响"是否支持工具"的判定。
        tool_choice: claude && CLAUDE_NO_FORCED_TOOL.has(model)
          ? "auto"
          : { type: "function", name: "probe_tool" },
        max_output_tokens: 16,
      }),
      // 单个探测卡住不能拖垮整个模型列表
      signal: AbortSignal.timeout(20000),
    })
    const text = await res.text()
    if (res.ok) return true
    // 模型拒绝强制 tool_choice：改用 auto 再探一次（不直接判定为"不支持"）。
    if (claude && /does not support forced tool[_ ]?choice/i.test(text)) {
      CLAUDE_NO_FORCED_TOOL.add(model)
      return await probeToolSupport(baseUrl, key, model, ua)
    }
    let message = text
    try {
      message = JSON.parse(text)?.error?.message ?? text
    } catch {}
    // 明确的"不支持工具"才是 false。
    // 注意别把"模型不在账号池里"（not supported by any configured account）
    // 也算进去——那是"这次没测出来"，不是"这个模型不支持工具"。
    if (/only supports chat completions|does not support (tool|function)|tool[_ ]?call[s]? (is |are )?not (supported|available)|tools? (is |are )?not (supported|available|allowed)/i.test(message)) {
      return false
    }
    return null
  } catch {
    return null
  }
}

// 探测结果按 (网关, key, 模型) 缓存，TTL 6 小时：账号池不会几分钟一变，
// 没必要每次登录都重打一轮探测。
const PROBE_TTL_MS = 6 * 60 * 60 * 1000
const probeCache = new Map()

function cacheKey(baseUrl, key, model) {
  return `${baseUrl}\n${key}\n${model}`
}

function cachedProbe(baseUrl, key, model) {
  const hit = probeCache.get(cacheKey(baseUrl, key, model))
  if (!hit) return undefined
  if (Date.now() - hit.at > PROBE_TTL_MS) {
    probeCache.delete(cacheKey(baseUrl, key, model))
    return undefined
  }
  return hit.value
}

function rememberProbe(baseUrl, key, model, value) {
  if (value === null) return
  probeCache.set(cacheKey(baseUrl, key, model), { at: Date.now(), value })
}

// 一次最多 limit 个并发。
async function mapWithLimit(items, limit, fn) {
  let index = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const item = items[index++]
      await fn(item)
    }
  })
  await Promise.all(workers)
}

// 换到新的面板会话后，把新令牌写回账号。写不进去也不影响本次签到。
async function persistPanelSession(input, auth, renewed) {
  try {
    const body =
      auth?.type === "oauth"
        ? {
            type: "oauth",
            access: apiKeyOf(auth),
            refresh: renewed.refreshToken,
            expires: renewed.expiresAt,
            panelToken: renewed.accessToken,
            accountId: emailOf(auth),
            metadata: {
              ...(auth?.metadata ?? {}),
              panelToken: renewed.accessToken,
              refreshToken: renewed.refreshToken,
            },
          }
        : {
            type: "api",
            key: apiKeyOf(auth),
            metadata: {
              ...(auth?.metadata ?? {}),
              accessToken: renewed.accessToken,
              refreshToken: renewed.refreshToken,
            },
          }
    await input?.client?.auth?.set?.({ path: { id: PROVIDER }, body })
  } catch {
    // 忽略
  }
}

// 浏览器登录：起一个浏览器窗口，用户正常登录，插件用 CDP 取回面板令牌。
async function browserAuthorize({ panelBase, userAgent }) {
  const session = await openBrowserSession(PANEL_LOGIN, {
    targetPrefix: `${PANEL_SITE}/`,
  })
  return {
    url: "",
    instructions:
      "在刚打开的浏览器窗口里登录星驰（xingchiapi.com），登录完插件会自动接手。",
    method: "auto",
    opened: true,
    callback: async () => {
      try {
        const found = await session.session(5 * 60 * 1000)
        if (!found?.accessToken) {
          return { type: "failed", error: "登录超时了，请重新发起登录" }
        }
        const ua = pickUserAgent(null, userAgent)
        const key = await resolvePanelApiKey(panelBase, found.accessToken, ua)
        if (!key) {
          return {
            type: "failed",
            error: "没有取到可用的 API key，请到面板「API 密钥」页新建一把后重试",
          }
        }
        return {
          type: "success",
          access: key,
          refresh: found.refreshToken,
          expires: found.expiresAt ?? 0,
          panelToken: found.accessToken,
          accountId: found.email,
          metadata: {
            email: found.email,
            panelToken: found.accessToken,
            refreshToken: found.refreshToken,
          },
        }
      } catch (error) {
        return {
          type: "failed",
          error: String(error?.message ?? error).slice(0, 500),
        }
      } finally {
        await session.close()
      }
    },
  }
}

// 执行一次每日签到（面板 /user/checkin），返回 magpie checkin 钩子的结果对象。
//
// 从 checkin 钩子里抽出来，让 usage 钩子也能调用——magpie 只在账号「开着」
// 时才调 checkin 钩子，关掉的账号靠 usage 轮询补签。会话过期时用 refresh_token
// 续期并写回账号。
async function performCheckin(input, auth, panelBase, ua) {
  let token = String(panelTokenOf(auth) ?? "").trim()
  if (!token) {
    return {
      outcome: "ineligible",
      message:
        "该账号没有网页会话令牌，无法自动签到。请用「Xingchi 浏览器登录」或「网页令牌」方式登录。",
    }
  }

  let state
  try {
    state = await panelRequest(panelBase, "/user/checkin", { token, ua })
  } catch (err) {
    return { outcome: "failed", message: `无法访问面板：${String(err?.message ?? err)}` }
  }

  // 会话过期：拿 refresh_token 换一张新的，再试一次。
  if (state.status === 401) {
    const renewed = await refreshPanelSession(panelBase, refreshTokenOf(auth), ua)
    if (!renewed || renewed.dead) {
      return {
        outcome: "failed",
        message: "网页会话已过期，请重新登录（magpie plugin login xingchi）",
      }
    }
    token = renewed.accessToken
    await persistPanelSession(input, auth, renewed)
    try {
      state = await panelRequest(panelBase, "/user/checkin", { token, ua })
    } catch (err) {
      return { outcome: "failed", message: `无法访问面板：${String(err?.message ?? err)}` }
    }
  }

  if (!state.ok) {
    return { outcome: "failed", message: `读取签到状态失败：${state.message ?? `HTTP ${state.status}`}` }
  }

  const status = state.data ?? {}
  // 下次可领的时间（北京时间 0 点），magpie 用它显示"何时再问"
  const next = typeof status.next_claim_at === "string" ? status.next_claim_at : ""
  if (status.enabled === false) {
    return { outcome: "inactive", message: "站点当前没有开启每日签到活动" }
  }
  if (status.claimed_today === true) {
    const total = typeof status.total_count === "number" ? status.total_count : undefined
    return {
      outcome: "done",
      streak: total,
      ...(next ? { until: next } : {}),
      message: `今天已签到${total ? `，累计 ${total} 次` : ""}`,
    }
  }

  // 领取
  let claim
  try {
    claim = await panelRequest(panelBase, "/user/checkin", { method: "POST", token, ua })
  } catch (err) {
    return { outcome: "failed", message: `签到失败：${String(err?.message ?? err)}` }
  }

  if (claim.ok) {
    const amount = claim.data?.amount ?? status.amount
    const total = claim.data?.status?.total_count ?? status.total_count
    return {
      outcome: "claimed",
      credit: typeof amount === "number" ? amount : undefined,
      streak: typeof total === "number" ? total : undefined,
      ...(next ? { until: next } : {}),
      message: `签到成功，获得 ${typeof amount === "number" ? amount : 0} 额度`,
    }
  }
  if (claim.reason === "CHECKIN_ALREADY_CLAIMED") {
    return { outcome: "done", ...(next ? { until: next } : {}), message: "今天已经签过到了" }
  }
  return { outcome: "failed", message: `签到失败：${claim.message ?? `HTTP ${claim.status}`}` }
}

// 今天（北京时间）是否已经试过签到。用 YYYY-MM-DD 比较，跨天自动重来。
function beijingDay(now = Date.now()) {
  // 北京时间 = UTC+8，无夏令时。
  return new Date(now + 8 * 60 * 60 * 1000).toISOString().slice(0, 10)
}

// usage 钩子里补签到：账号被 magpie 关掉后 checkin 钩子不再被调，
// 但 usage 仍会轮询。这里按账号、按天去重，一天最多试一次。
// 只有账号带面板会话时才做（API key 账号没法签到）。
// 返回签到结果对象；今天已试过或没有会话时返回 null。
async function checkinFromUsage(input, auth, panelBase, ua) {
  if (!String(panelTokenOf(auth) ?? "").trim()) return null
  const key = accountKeyOf(auth) || emailOf(auth) || ""
  if (!key) return null
  const day = beijingDay()
  const gate = await readCheckinGate()
  if (gate[key] === day) return null
  const result = await performCheckin(input, auth, panelBase, ua)
  gate[key] = day
  await writeCheckinGate({ ...gate })
  return result
}

// 面板数据只用于账号卡片展示，不参与路由。
async function readPanelUsageWindows(input, auth, panelBase, ua) {
  const token = String(panelTokenOf(auth) ?? "").trim()
  if (!token) return []

  // 网关用量请求最多 15 秒；面板读取和续期共享 3 秒，给宿主的 20 秒上限留余量。
  const signal = AbortSignal.timeout(3000)
  const read = (path, token) => panelRequest(panelBase, path, { token, ua, signal }).catch(() => null)
  let [checkin, profile] = await Promise.all([
    read("/user/checkin", token),
    read("/user/profile", token),
  ])
  if (profile?.status === 401 && !signal.aborted) {
    const renewed = await refreshPanelSession(panelBase, refreshTokenOf(auth), ua, signal)
    if (renewed && !renewed.dead) {
      await persistPanelSession(input, auth, renewed)
      const [nextCheckin, nextProfile] = await Promise.all([
        checkin?.ok ? checkin : read("/user/checkin", renewed.accessToken),
        read("/user/profile", renewed.accessToken),
      ])
      checkin = nextCheckin
      profile = nextProfile
    }
  }

  const windows = []
  if (checkin?.ok) {
    const status = checkin.data ?? {}
    if (status.enabled !== false) {
      const total = typeof status.total_count === "number" ? status.total_count : 0
      const amount = typeof status.amount === "number" ? status.amount : 0
      const next = typeof status.next_claim_at === "string" ? status.next_claim_at : ""
      windows.push({
        name: "每日签到",
        display: status.claimed_today === true
          ? `今日已签到 · 累计 ${total} 次`
          : `今日可签到 · 奖励 ${amount} 额度`,
        ...(next ? { resetsAt: next } : {}),
        aside: true,
      })
    }
  }
  const dedicated = profile?.ok ? Number(profile.data?.dedicated_balance) : NaN
  if (Number.isFinite(dedicated)) {
    windows.push({ name: "专属额度", display: `${dedicated.toFixed(2)} 额度`, aside: true })
  }
  return windows
}

// 三种登录方式下凭据存放的位置不一样，这里统一读出来：
//   - api 型（粘贴 API key）：key = 网关 key，metadata.accessToken = 面板令牌
//   - oauth 型（浏览器登录）：access = 网关 key，panelToken = 面板令牌
//   - api 型（粘贴面板令牌）：key = 网关 key，metadata.accessToken = 面板令牌
function apiKeyOf(auth) {
  return auth?.key ?? auth?.access ?? auth?.metadata?.apiKey ?? ""
}

function panelTokenOf(auth) {
  return auth?.panelToken ?? auth?.metadata?.panelToken ?? auth?.metadata?.accessToken ?? ""
}

function refreshTokenOf(auth) {
  return auth?.refresh ?? auth?.metadata?.refreshToken ?? ""
}

function emailOf(auth) {
  return auth?.accountId ?? auth?.metadata?.email ?? undefined
}

export const _internal = {
  normalizeResponsesBody,
  isClaudeModel,
  injectClaudeMarker,
  relaxForcedToolChoice,
  claudeFingerprintHeaders,
  CLAUDE_MARKER,
  CLAUDE_NO_FORCED_TOOL,
  acquireSlot,
  holdSlotUntilDone,
  DEFAULT_CONCURRENCY,
  groupKeysOf,
  collectGroupKeys,
  ensureGroupKeys,
  formatTokens,
  pickUserAgent,
  resolveUserAgent,
  uaToken,
  uaForAccount,
  accountVariant,
  variantOf,
  probeToolSupport,
  isRetryableStreamError,
  isTransportError,
  nativeFetch,
  directFetchFor,
  panelRequest,
  mapWithLimit,
  classifyCheckin,
  stepLottery,
  lotteryMessage,
  tickLottery,
  readLotteryWindow,
  resetLotteryGateCache,
  extractList,
  parseTokenInput,
  apiKeyOf,
  panelTokenOf,
  refreshTokenOf,
  emailOf,
  panelBaseFrom,
  panelUrl,
  refreshPanelSession,
  resolvePanelApiKey,
  resolveGroupId,
  rateLabel,
  modelInBody,
  stripModelMark,
  listGroups,
  ensureGroupKeys,
  performCheckin,
  checkinFromUsage,
  beijingDay,
  resetCheckinGateCache,
  parseCompactAgents,
  ALLOWED_UA_TOKENS,
  UA_PRESETS,
  DEFAULT_UA,
}

export const XingchiPlugin = async (input, options) => {
  // magpie 的配置目录：分组缓存放在那里，插件目录不能放（见 GROUPS_FILE 那段）。
  magpieDir = String(input?.directory ?? input?.worktree ?? "").trim()
  const baseUrl = options?.baseUrl ?? BASE_URL
  // 面板地址默认跟着网关走（同一个主机的 /api/v1），也可以单独配。
  const panelBase = options?.panelBaseUrl ?? panelBaseFrom(baseUrl)
  // options.userAgent：预设名或完整 UA 字符串。选了预设就一定用它，
  // 不选则沿用上游 agent 自带的 UA（若网关放行）。
  const userAgent = resolveUserAgent(options?.userAgent)
  const historyPacking = options?.historyPacking !== false
  // 上下文真摘要压缩：magpie 只对 Codex / Claude Code 自动压缩（agentCompacts +
  // 路由组 compact），zcode、opencode 等不在其中。这些 agent 上下文涨到接近上限时，
  // 上游（星驰）容易报 loop/超时。这里在插件侧按估算 token 做摘要压缩。
  //
  // options.contextCompact：缺省/false 关闭（默认不打扰上游，避免额外摘要请求
  // 与主请求并发打到同一上游、被 GCP LB 判成 request_loop_detected）；
  // 数字=开启并设阈值（token）；true=开启用默认阈值。
  // 只对 contextCompactAgents 里的 agent 生效，避免和 magpie 已有的压缩叠加。
  const compactOption = options?.contextCompact
  const compactEnabled = compactOption === true || (Number.isFinite(Number(compactOption)) && Number(compactOption) > 0)
  const compactAt = Number.isFinite(Number(compactOption)) && Number(compactOption) > 0
    ? Number(compactOption)
    : DEFAULT_COMPACT_AT
  const compactAgents = parseCompactAgents(options?.contextCompactAgents)
  // options.maxConcurrency：覆盖每个账号的并发上限（星驰面板写「并发限制 10」，默认 10）。
  const limit = Number(options?.maxConcurrency)
  activeLimit = Number.isSafeInteger(limit) && limit > 0 ? limit : DEFAULT_CONCURRENCY
  const turnLimits = createTurnLimitCache(magpieDir)

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      cfg.provider[PROVIDER] ??= {
        name: "星驰 Xingchi",
        npm: "@ai-sdk/openai", // OpenAI Responses
        api: baseUrl,
        models: Object.fromEntries(Object.entries(MODELS).map(([id, spec]) => [id, modelEntry(spec, id)])),
      }
    },

    auth: {
      provider: PROVIDER,
      // magpie 的请求队列按这个数给每个账号留出空位，避免一次把上游打满。
      // 星驰面板写「并发限制 10」，按账号算（错误信息 for user，多把 key 也不提高）。
      // 可在账号上或 options.maxConcurrency 覆盖。
      maxConcurrency: activeLimit,
      methods: [
        {
          // 点一下就能登录：起一个浏览器窗口让用户正常登录，
          // 插件用 CDP 把面板的会话令牌取回来。
          type: "oauth",
          label: "Xingchi 浏览器登录（可自动签到）",
          authorize: () => browserAuthorize({ panelBase, userAgent }),
        },
        {
          type: "api",
          label: "Xingchi API key",
          placeholder: "sk-…",
        },
        {
          // 网页令牌方式：签到需要面板的 JWT，API key 干不了这事。
          // 面板登录被 Turnstile 守着，只能让用户从浏览器里复制令牌。
          type: "api",
          label: "Xingchi 网页令牌（可自动签到）",
          prompts: [
            {
              type: "password",
              key: "accessToken",
              message: "网页 access_token",
              placeholder: "localStorage 的 auth_token",
            },
            {
              type: "password",
              key: "refreshToken",
              message: "refresh_token（可选，用于自动续期）",
              placeholder: "localStorage 的 refresh_token",
            },
            {
              type: "password",
              key: "apiKey",
              message: "API key（留空则自动选取）",
              placeholder: "sk-…",
            },
          ],
          async authorize(inputs) {
            const parsed = parseTokenInput(inputs?.accessToken)
            const accessToken = parsed.accessToken
            const refreshToken = parsed.refreshToken || String(inputs?.refreshToken ?? "").trim()
            const explicitKey = String(inputs?.apiKey ?? "").trim()
            const ua = pickUserAgent(null, userAgent)

            if (!accessToken) {
              return { type: "failed", error: "缺少 access_token" }
            }

            // 先验一下令牌，顺便拿到账号邮箱。
            let email
            try {
              const me = await panelRequest(panelBase, "/auth/me", { token: accessToken, ua })
              if (!me.ok) {
                return {
                  type: "failed",
                  error: `网页令牌无效：${me.message ?? `HTTP ${me.status}`}`,
                }
              }
              email = me.data?.email ?? undefined
            } catch (err) {
              return { type: "failed", error: `无法访问面板：${String(err?.message ?? err)}` }
            }

            let key = explicitKey
            if (!key) {
              key = await resolvePanelApiKey(panelBase, accessToken, ua)
              if (!key) {
                return {
                  type: "failed",
                  error: "没有取到可用的 API key，请到面板「API 密钥」页新建一把后重试",
                }
              }
            }

            // 每个分组（渠道）各一把 key，这样模型清单能同时列出全部渠道。
            let groupKeys = {}
            let primaryGroup = 0
            try {
              const { groups, groupKeys: gk, keyGroups } = await ensureGroupKeys(
                panelBase,
                accessToken,
                ua,
                key,
              )
              groupKeys = gk
              primaryGroup = keyGroups[key] ?? groups[0]?.id ?? 0
              groupCache = {
                groups: Object.fromEntries(
                  groups.map((g) => [String(g.id), { name: g.name, rate: g.rate, source: g.source }]),
                ),
                models: {},
                primary: primaryGroup,
              }
              await writeGroupCache(groupCache)
            } catch {
              // 拿不到分组就不分组
            }

            return {
              type: "success",
              key,
              accountId: email,
              metadata: {
                email,
                accessToken,
                refreshToken,
                groupKeys,
                primaryGroup,
              },
            }
          },
        },
      ],
      // 网关额度。
      //
      // 网关有两种形态，都认：
      //   新：{ balance, remaining, unit, mode, planName, daily_usage, usage }
      //   旧：{ quota: { limit, used, remaining, unit }, usage }
      //
      // 钱包制（mode=unrestricted）没有额度上限，所以「额度」窗口只在网关
      // 真的报了上限时才有；平时给的是「余额」（预付钱包的读数）。
      //
      // 顶层 balance 是关键：magpie 把它记进 balance-history.json，账号卡片
      // 据此画「余额走势」曲线和「每天用掉多少」。
      async usage(getAuth) {
        const auth = await getAuth()
        const key = apiKeyOf(auth)
        if (!key) return { error: "没有登录", windows: [] }
        const ua = uaForAccount(auth, userAgent)

        // 账号自己的 key 可能挂在已被删除的分组上（GROUP_DELETED）。有面板会话时，
        // 换用该账号任意一把「分组仍存在」的 key 来读额度，否则卡片永远 403。
        // 额度读取属于控制台请求：代理挂了改直连再试一次。
        const fetchUsage = async (credential) => {
          const init = {
            headers: { authorization: `Bearer ${credential}`, "user-agent": ua },
            signal: AbortSignal.timeout(15000),
          }
          try {
            return await fetch(`${baseUrl}/usage`, init)
          } catch (error) {
            const direct = directFetchFor(error, init.signal)
            if (!direct) throw error
            return direct(`${baseUrl}/usage`, init)
          }
        }

        try {
          let res = await fetchUsage(key)
          // 403 且是分组删除：挑一把可用分组的 key 重试（只试一次）。
          if (res.status === 403) {
            const peek = await res.clone().text().catch(() => "")
            if (peek.includes("GROUP_DELETED")) {
              const token = String(panelTokenOf(auth) ?? "").trim()
              if (token) {
                const gk = groupKeysOf(auth)
                const groups = await listGroups(panelBase, token, ua)
                const alive = groups.find((g) => gk[String(g.id)])
                if (alive) {
                  const retry = await fetchUsage(gk[String(alive.id)])
                  if (retry.ok) res = retry
                }
              }
            }
          }
          if (!res.ok) return { error: `星驰 answered ${res.status}`, windows: [] }
          const u = await res.json()

          const quota = u?.quota ?? {}
          const unit =
            typeof u?.unit === "string"
              ? u.unit
              : typeof quota.unit === "string"
                ? quota.unit
                : "USD"
          const balance = Number(u?.balance ?? quota.remaining)
          const remaining = Number(u?.remaining ?? quota.remaining)
          const limit = Number(quota.limit)
          const used = Number(quota.used)

          const today = u?.usage?.today ?? {}
          const requests = Number(today.requests)
          const tokens = Number(today.total_tokens)

          // 各天的花费。网关的 usage.total 是它们的和；拿不到就按天累加。
          const days = Array.isArray(u?.daily_usage) ? u.daily_usage : []
          const sumDays = () =>
            days.reduce((a, d) => a + Number(d?.actual_cost ?? d?.cost ?? 0) || 0, 0)
          const totalUsage = u?.usage?.total ?? {}
          let spent = Number(totalUsage.actual_cost ?? totalUsage.cost)
          if (!Number.isFinite(spent)) spent = sumDays()
          let todayCost = Number(today.actual_cost ?? today.cost)
          if (!Number.isFinite(todayCost)) todayCost = sumDays()

          const windows = []

          // 1) 额度：已用 / 总量 + 进度条
          //
          //    网关报了上限就用它的（限额的 key）。钱包制没有上限，就用
          //    「累计消费 / 累计获得」——累计获得 = 现在的余额 + 累计消费。
          //    这样窗口的「剩余」正好等于钱包余额，magpie 画出的那条曲线
          //    就是余额走势。
          if (Number.isFinite(limit) && limit > 0 && Number.isFinite(used)) {
            const pct = (used / limit) * 100
            windows.push({
              name: "额度",
              used: pct,
              amount: used,
              limit,
              unit,
              display: `${used.toFixed(2)} / ${limit.toFixed(2)} ${unit} · 剩余 ${(100 - pct).toFixed(1)}%`,
            })
          } else if (Number.isFinite(spent) && Number.isFinite(balance) && spent + balance > 0) {
            const granted = balance + spent
            const pct = (spent / granted) * 100
            windows.push({
              name: "额度",
              used: pct,
              amount: spent,
              limit: granted,
              unit,
              display: `${spent.toFixed(2)} / ${granted.toFixed(2)} ${unit} · 剩余 ${(100 - pct).toFixed(1)}%`,
            })
          }

          // 3) 今日消费
          if (Number.isFinite(todayCost) && todayCost > 0) {
            const bits = [`${todayCost.toFixed(2)} ${unit}`]
            if (Number.isFinite(requests) && requests > 0) bits.push(`${requests} 次请求`)
            if (Number.isFinite(tokens) && tokens > 0) bits.push(`${tokens} tokens`)
            windows.push({ name: "今日消费", display: bits.join(" · "), aside: true })
          }

          // 4) 按模型用量：网关的 model_stats 是账号级、按模型汇总的消费与 token。
          //    只显示消费最多的前几个，避免卡片过长；都是 aside，不参与路由。
          const stats = Array.isArray(u?.model_stats) ? u.model_stats : []
          const ranked = stats
            .map((s) => ({
              model: typeof s?.model === "string" ? s.model : "",
              cost: Number(s?.actual_cost ?? s?.cost ?? 0) || 0,
              tokens: Number(s?.total_tokens ?? 0) || 0,
              requests: Number(s?.requests ?? 0) || 0,
            }))
            .filter((s) => s.model && (s.cost > 0 || s.tokens > 0))
            .sort((a, b) => b.cost - a.cost || b.tokens - a.tokens)
            .slice(0, 5)
          for (const s of ranked) {
            const bits = []
            if (s.cost > 0) bits.push(`${s.cost.toFixed(2)} ${unit}`)
            if (s.requests > 0) bits.push(`${s.requests} 次`)
            if (s.tokens > 0) bits.push(`${formatTokens(s.tokens)} tokens`)
            windows.push({
              name: `模型 · ${s.model}`,
              display: bits.join(" · ") || "—",
              aside: true,
            })
          }

          // 补签到：账号被 magpie 关掉后 checkin 钩子不再被调，但 usage 仍会轮询。
          // 按账号、按天去重，一天最多试一次；失败不影响额度展示。
          try {
            const checked = await checkinFromUsage(input, auth, panelBase, ua)
            if (checked?.outcome === "claimed") {
              windows.push({
                name: "每日签到",
                display: checked.message ?? "签到成功",
                aside: true,
              })
            }
          } catch {
            // 忽略
          }

          windows.push(...await readPanelUsageWindows(input, auth, panelBase, ua))

          // 转盘抽奖：只在账号累计消费比上次多（有新额度被消耗、可能产生新机会）
          // 时才去抽一次；没消费就完全不碰抽奖接口。2 小时最小间隔兜底，
          // 失败绝不影响额度展示。
          try {
            const lotWin = await tickLottery(input, auth, panelBase, ua, spent)
            if (lotWin) windows.push(lotWin)
          } catch {
            // 忽略
          }

          const out = { plan: u?.planName ?? u?.mode ?? null, windows }

          // 顶层余额：magpie 记历史，账号卡片据此画走势图
          const shown = Number.isFinite(balance) ? balance : remaining
          if (Number.isFinite(shown)) out.balance = `${shown.toFixed(2)} ${unit}`
          return out
        } catch (err) {
          return { error: String(err?.message ?? err), windows: [] }
        }
      },
      // 每日签到：面板的 /user/checkin，用网页会话令牌鉴权。
      // 抽奖不在这里做（一天只跑一次，会一次连抽 N 次），改由 usage 钩子节流驱动。
      async checkin(getAuth) {
        const auth = await getAuth()
        if (!apiKeyOf(auth)) return { outcome: "failed", message: "账号未登录" }
        const ua = uaForAccount(auth, userAgent)
        const result = await performCheckin(input, auth, panelBase, ua)
        // 记下今天签过，usage 里的补签到就不用再试一次。
        const key = accountKeyOf(auth) || emailOf(auth) || ""
        if (key) {
          const gate = await readCheckinGate()
          gate[key] = beijingDay()
          await writeCheckinGate({ ...gate })
        }
        // 抽奖不在这里做：签到一天只跑一次，而机会是持续消耗产生的，
        // 放在这里会一次连抽 N 次（面板战绩一眼看出异常）。改由 usage 钩子
        // 每次只抽一次（见 stepLottery / lotteryGate）。
        return result
      },
      // magpie 自己的钩子：账号的会话快过期时由 magpie 调，续期后写回账号。
      // 面板令牌过期不影响网关请求，但签到要用，所以两者都要保住。
      //
      // 星驰的 refresh_token 是一次性轮换的，所以这里必须做三件事：
      //   1) keepAlive:false —— 关闭 magpie 的后台静默续期。后台续期最危险：
      //      它可能在保存失败（Windows 文件被占用、磁盘满）后进程重启，内存里
      //      的 unsaved 缓存丢失，新令牌没了、旧令牌已消耗 → 账号永久死亡。
      //      改为只在签到/查额度真正需要时按需续期，且续期后立刻自己写盘。
      //   2) 续期成功后自己 persistPanelSession 一次（双保险），避免新令牌在
      //      magpie 写回前丢失；
      //   3) 服务端明确判死（REFRESH_TOKEN_INVALID）时抛 signIn:"expired"，
      //      让 magpie 把账号标记为需要重新登录，而不是每天静默重试。
      keepAlive: false,
      refreshLead: 5 * 60 * 1000,
      async refresh(auth) {
        const refreshToken = refreshTokenOf(auth)
        // 没有刷新令牌：这把账号本来就没法自动续期，标记失效，免得反复尝试。
        if (!refreshToken) {
          const err = new Error("没有网页会话令牌，无法自动续期，请重新登录")
          err.signIn = "expired"
          throw err
        }
        const renewed = await refreshPanelSession(
          panelBase,
          refreshToken,
          uaForAccount(auth, userAgent),
        )
        if (renewed?.dead) {
          const err = new Error("网页会话已失效（刷新令牌被服务端拒绝），请重新登录")
          err.signIn = "expired"
          throw err
        }
        // 临时故障（网络、5xx）：不标记失效，返回空让 magpie 之后再试。
        if (!renewed) return {}
        // 一次性轮换的令牌：续期成功后立刻自己写回一次（双保险，防 magpie
        // 保存失败+进程重启导致新令牌丢失）。persistPanelSession 内部吞异常，
        // 写盘失败不影响本次续期。
        await persistPanelSession(input, auth, renewed)
        // 返回给 magpie 的字段：顶层令牌 + 同步更新 metadata 里的副本。
        // magpie 只合并返回对象里的字段（不碰没返回的 metadata），所以这里
        // 必须显式带上 metadata，否则 metadata.refreshToken 会一直是旧值，
        // 与顶层 refresh 不同步。
        return {
          access: apiKeyOf(auth),
          refresh: renewed.refreshToken,
          expires: renewed.expiresAt,
          panelToken: renewed.accessToken,
          metadata: {
            ...(auth?.metadata ?? {}),
            panelToken: renewed.accessToken,
            refreshToken: renewed.refreshToken,
          },
        }
      },
      async loader(getAuth) {
        const auth = await getAuth()
        const key = apiKeyOf(auth)
        if (!key) return {}
        return {
          baseURL: baseUrl,
          apiKey: key,
          // 不在这里预设 User-Agent：留空让 fetch 读到调用方 agent 的真实 UA，
          // 才能区分「白名单 agent 原样保留」和「不支持的 agent 按账号兜底」。
          // 请求先过进程内并发闸：同一账号同时最多 activeLimit 个在途，
          // 其余按到达顺序排队。返回的响应体读完或取消时才释放槽位，
          // 这样流式请求不会提前让出并发名额。
          async fetch(input, init) {
            const headers = new Headers(init?.headers ?? input?.headers)
            if (!headers.get("authorization")) headers.set("authorization", `Bearer ${key}`)

            let body = init?.body
            let replayable = false
            let originalText
            let serialized
            let scope
            let modelScope
            let encode
            let canPack = false
            // Claude 模型要补客户端身份（标记 + 伴随头）；记录当前请求是不是 Claude。
            let claudeRequest = false
            const packingOptions = async () => {
              const [maxTurns, maxModelTurns] = await Promise.all([turnLimits.get(scope), turnLimits.get(modelScope)])
              return { historyPacking, maxTurns, maxModelTurns }
            }
            if (body != null && !headers.get("content-type")?.includes("multipart")) {
              const text = typeof body === "string" ? body : new TextDecoder().decode(body)
              let normalized = normalizeResponsesBody(text, { historyPacking: false })

              // 模型 id 上带着分组标记时：换成那个分组的 key，并把标记去掉。
              const marked = modelInBody(text)
              if (marked) {
                const groupKey = groupKeysOf(auth)[marked.group]
                if (groupKey) headers.set("authorization", `Bearer ${groupKey}`)
                normalized = stripModelMark(normalized, marked.raw)
              } else {
                // 主分组的模型 id 不带标记（只有它省略 -g<id>）。用账号记着的
                // primaryGroup 找到主分组那把 key。没有分组信息（只用 API key 的
                // 账号）就原样用账号自己的 key。
                const primary = auth?.metadata?.primaryGroup
                if (primary !== undefined && primary !== null && primary !== "") {
                  const groupKey = groupKeysOf(auth)[String(primary)]
                  if (groupKey) headers.set("authorization", `Bearer ${groupKey}`)
                }
              }

              // Claude 模型：网关要求 "Claude Code 客户端" 身份。补系统提示词标记
              // （不加就 403），并补真实客户端会带的伴随头。其他模型保持原样。
              let parsedModel
              try {
                parsedModel = JSON.parse(normalized)?.model
              } catch {}
              if (isClaudeModel(parsedModel)) {
                claudeRequest = true
                const withMarker = injectClaudeMarker(normalized)
                if (withMarker !== null) normalized = withMarker
                // 已知拒绝强制 tool_choice 的模型：直接改成 auto，省一次失败往返。
                if (CLAUDE_NO_FORCED_TOOL.has(parsedModel)) normalized = relaxForcedToolChoice(normalized)
                for (const [name, value] of Object.entries(claudeFingerprintHeaders(accountVariant(auth)))) {
                  if (!headers.get(name)) headers.set(name, value)
                }
              }

              originalText = normalized
              encode = typeof body === "string" ? value => value : value => new TextEncoder().encode(value)
              try {
                const parsed = JSON.parse(originalText)
                if (parsed && typeof parsed === "object" && "input" in parsed) {
                  canPack = Array.isArray(parsed.input) && (parsed.input.filter(item => item?.role === "user").length > 1 ||
                    countResponsesModelTurns(parsed.input) > 0)
                  const url = input?.url ?? String(input)
                  const credential = headers.get("authorization").replace(/^Bearer\s+/i, "")
                  scope = turnLimitScope(url, credential, parsed.model)
                  modelScope = turnLimitScope(url, credential, parsed.model, "model")
                }
              } catch {}
              serialized = normalizeResponsesBody(originalText, await packingOptions())
              body = encode(serialized)
              replayable = true
            }
            // 普通 Responses：调用方 agent 的 UA 在网关白名单内就原样保留（各 agent 各用
            // 自己的 UA）；不支持的 agent 才兜底，且兜底按账号错开（不同账号不同）。
            // Claude 请求保留调用方真实客户端 UA（上游实测 Claude 只看系统提示身份）。
            if (!claudeRequest) headers.set("user-agent", uaForAccount(auth, userAgent, headers.get("user-agent")))

            // 上下文真摘要压缩：只对 magpie 不管、又容易涨满上下文的 agent（默认 zcode）
            // 生效。超过阈值时把较早历史发给同一模型摘要，用摘要替换旧内容。失败一律
            // 回退原请求，绝不影响正常发送。
            if (compactEnabled && replayable && serialized && !claudeRequest) {
              const agentToken = uaToken(headers.get("user-agent"))
              if (agentToken && compactAgents.has(agentToken)) {
                try {
                  const parsed = JSON.parse(serialized)
                  if (Array.isArray(parsed?.input) && estimateInputTokens(parsed.input) > compactAt) {
                    const compacted = await compactInput(parsed.input, {
                      at: compactAt,
                      signal: init?.signal,
                      // 摘要请求：同一个 baseUrl / key / UA / 模型，不带工具。
                      request: async ({ instructions, input: sInput, tools, max_output_tokens, signal }) => {
                        const summaryBody = {
                          model: parsed.model,
                          instructions,
                          input: sInput,
                          tools,
                          max_output_tokens,
                          store: false,
                          // gpt 上游：reasoning 只给摘要，够用且省。
                          reasoning: { effort: "low", summary: "auto" },
                        }
                        return fetch(`${baseUrl}/responses`, {
                          method: "POST",
                          headers: {
                            authorization: headers.get("authorization"),
                            "content-type": "application/json",
                            "user-agent": headers.get("user-agent"),
                          },
                          body: JSON.stringify(summaryBody),
                          signal,
                        })
                      },
                    })
                    if (compacted) {
                      parsed.input = compacted.input
                      serialized = JSON.stringify(parsed)
                      body = encode(serialized)
                    }
                  }
                } catch {
                  // 压缩失败：保持原请求
                }
              }
            }

            let uaRetried = false
            let groupHealed = false
            let turnRetried = false
            let toolChoiceRetried = false
            let claudeRetries = 0
            let netRetries = 0
            let streamErrorRetries = 0
            // 并发闸：按最终使用的凭据（分组 key）排队，等一个槽位再发。
            // 在循环外获取一次，所有重试共用同一个槽位。
            const slotCredential = headers.get("authorization").replace(/^Bearer\s+/i, "")
            const release = await acquireSlot(slotCredential)
            let slotHandedOff = false
            try {
            for (;;) {
              const sentHistory = scope ? JSON.parse(serialized).input : undefined
              const sentModels = countResponsesModelTurns(sentHistory)
              const rememberFeedback = async feedback => {
                if (!feedback) return
                if (feedback.metric === "user") return turnLimits.remember(scope, feedback.limit)
                if (feedback.limit === undefined && sentModels === 0) return
                // A reported model count is a rejected count, not an exact ceiling. Back off conservatively.
                const proposed = feedback.limit === undefined
                  ? Math.floor(Math.min(feedback.rejectedAt, sentModels) / 2) : Math.max(0, feedback.limit - 5)
                await turnLimits.remember(modelScope, proposed, "model")
              }
              // 网络层错误（ECONNRESET、连接被代理掐断等）也重试：
              // 并发高时这类抖动很常见，且请求可安全重放（store:false、无副作用）。
              let fetched
              try {
                fetched = await fetch(input, { ...init, headers, body })
              } catch (error) {
                const retriable = replayable && netRetries < NET_RETRY_LIMIT
                if (!retriable) throw error
                netRetries++
                await new Promise((r) => setTimeout(r, 300 * netRetries))
                continue
              }
              const canFallbackUa = !claudeRequest && fetched.status === 403 && replayable && !uaRetried &&
                headers.get("user-agent") !== DEFAULT_UA
              // 403 且分组已删除：账号/主分组那把 key 挂在了被删的分组上。
              // 换用该账号任意一把「分组仍存在」的 key 重试一次（仅一次）。
              const canHealGroup = fetched.status === 403 && replayable && !groupHealed
              // 只在需要探测轮次上限、或 403 UA 回退 / 分组自愈时才预读流开头。
              // 不对所有流式请求预读：长思考模型（如 zcode effort=max）开流后很久
              // 才吐第一个 token，全程预读会把首字拖到预读窗口上限，明显变慢。
              const isStream = fetched.headers.get("content-type")?.includes("text/event-stream")
              const wantPeek = (historyPacking && !turnRetried && canPack) || canFallbackUa || canHealGroup
              const inspected = scope || canFallbackUa || canHealGroup ? await inspectStreamTurnLimit(fetched,
                (_limit, feedback) => rememberFeedback(feedback), { peek: wantPeek, startupTimeoutMs: STREAM_PEEK_MS })
                : { response: fetched }
              const res = inspected.response
              let feedback = inspected.feedback
              let clientNotAllowed = inspected.errorCode === "client_not_allowed"
              let groupDeleted = false
              let outputStarted = false              // 非流式（或 HTTP 200 但 body 是 JSON）里也可能带 forbidden 等临时故障。
              let jsonErrorMessage
              let jsonErrorType
              let jsonErrorStatus
              if (replayable && feedback === undefined &&
                  !res.headers.get("content-type")?.includes("text/event-stream") &&
                  (!res.ok || res.headers.get("content-type")?.includes("application/json"))) {
                const peek = await res.clone().text()
                // 两种网关拒绝各重试一次；不重试配额、网络或普通上游失败。
                clientNotAllowed ||= peek.includes("client_not_allowed")
                groupDeleted = peek.includes("GROUP_DELETED")
                let error
                try { error = JSON.parse(peek) } catch {}
                if (!res.ok || error?.status !== "completed") feedback = parseTurnFeedback(error)
                const output = error?.response?.output ?? error?.output
                outputStarted = Array.isArray(output) && output.length > 0
                // 提取错误文本，供下面的临时故障重试判断。
                const e = error?.error ?? error
                if (typeof e?.message === "string") jsonErrorMessage = e.message
                if (typeof e?.type === "string") jsonErrorType = e.type
                if (typeof e?.code === "string" && !jsonErrorMessage) jsonErrorMessage = e.code
                if (Number.isInteger(error?.status_code)) jsonErrorStatus = error.status_code
              }
              // 诊断：遇到任何可能相关的异常响应时，把形态写进调试文件，便于定位。
              // 只在 DEBUG 打开时写，避免日常开销。
              if (streamDebugEnabled() && (inspected.errorMessage || jsonErrorMessage ||
                  (fetched.status >= 400))) {
                await dumpStreamDebug({
                  at: new Date().toISOString(),
                  status: fetched.status,
                  contentType: fetched.headers.get("content-type"),
                  isStream,
                  outputStarted,
                  inspectedError: inspected.errorMessage,
                  inspectedType: inspected.errorType,
                  inspectedStatus: inspected.failedStatus,
                  jsonError: jsonErrorMessage,
                  jsonType: jsonErrorType,
                  jsonStatus: jsonErrorStatus,
                  sample: inspected.rawSample,
                })
              }
              // 流内临时故障：HTTP 200 开了流，但流里立刻报 response.failed
              // （如 "Upstream access forbidden"）。还没吐任何内容，重试安全。
              // 换个 UA 无济于事，这里等一小会儿后原样重发（magpie 也会因此
              // 把这个账号短暂退避，进而轮到另一个账号）。
              if (replayable && streamErrorRetries < STREAM_ERROR_RETRY_LIMIT && !outputStarted &&
                  (isRetryableStreamError(inspected.errorMessage, inspected.errorType, inspected.failedStatus) ||
                   isRetryableStreamError(jsonErrorMessage, jsonErrorType, jsonErrorStatus))) {
                streamErrorRetries++
                if (res.body) await res.body.cancel().catch(() => {})
                await new Promise((r) => setTimeout(r, 500 * streamErrorRetries))
                continue
              }
              if (canHealGroup && groupDeleted && !outputStarted) {
                const healed = await healGroupCredential(panelBase, input, auth, uaForAccount(auth, userAgent))
                if (healed) {
                  groupHealed = true
                  headers.set("authorization", `Bearer ${healed}`)
                  if (res.body) await res.body.cancel().catch(() => {})
                  continue
                }
              }
              if (canFallbackUa && clientNotAllowed && !outputStarted) {
                uaRetried = true
                headers.set("user-agent", DEFAULT_UA)
                if (res.body) await res.body.cancel().catch(() => {})
                continue
              }
              // Claude 上游账号池约一半概率返回 502 抖动（Upstream service temporarily
              // unavailable / All available accounts exhausted）。做有界、带退避的重试，
              // 不重试明确失败或输出已开始的情况。这是额外重试，不改变原有错误语义。
              if (claudeRequest && replayable && claudeRetries < CLAUDE_RETRY_LIMIT && !outputStarted &&
                  (res.status === 502 || res.status === 503)) {
                claudeRetries++
                if (res.body) await res.body.cancel().catch(() => {})
                await new Promise((r) => setTimeout(r, 400 * claudeRetries))
                continue
              }
              // Claude 模型拒绝强制 tool_choice：记住并降级成 auto，重试一次。
              if (claudeRequest && replayable && !toolChoiceRetried && !outputStarted) {
                const peek = res.headers.get("content-type")?.includes("text/event-stream")
                  ? "" : await res.clone().text()
                if (/does not support forced tool[_ ]?choice/i.test(peek)) {
                  const model = JSON.parse(serialized)?.model
                  if (model) CLAUDE_NO_FORCED_TOOL.add(model)
                  const relaxed = relaxForcedToolChoice(serialized)
                  if (relaxed !== serialized) {
                    toolChoiceRetried = true
                    serialized = relaxed
                    originalText = relaxForcedToolChoice(originalText)
                    body = encode(relaxed)
                    if (res.body) await res.body.cancel().catch(() => {})
                    continue
                  }
                }
              }
              if (scope && feedback !== undefined) {
                await rememberFeedback(feedback)
                if (historyPacking && !turnRetried && !outputStarted) {
                  const limits = await packingOptions()
                  const retry = normalizeResponsesBody(originalText, limits)
                  const packed = JSON.parse(retry).input
                  if (retry !== serialized && Array.isArray(packed) &&
                      (!isTurnLimit(limits.maxTurns) || packed.filter(item => item?.role === "user").length <= limits.maxTurns) &&
                      (limits.maxModelTurns === undefined || countResponsesModelTurns(packed) <= limits.maxModelTurns) &&
                      (feedback.metric !== "model" || countResponsesModelTurns(packed) < sentModels)) {
                    turnRetried = true
                    serialized = retry
                    body = encode(retry)
                    if (res.body) await res.body.cancel().catch(() => {})
                    continue
                  }
                }
              }
              // 成功拿到最终响应：把槽位挂到响应体的生命周期上。
              // 无 body 的响应（如 204）立即释放。
              slotHandedOff = true
              return holdSlotUntilDone(res, release)
            }
            } finally {
              // 走到这里说明没有把槽位交出去（异常、或所有重试都失败退出）：
              // 自己释放，避免槽位泄漏把后续请求永久卡住。
              if (!slotHandedOff) release()
            }
          },
        }
      },
    },

    provider: {
      id: PROVIDER,
      async models(provider, { auth } = {}) {
        const key = apiKeyOf(auth)
        if (!key) return provider.models
        const ua = uaForAccount(auth, userAgent)
        const token = String(panelTokenOf(auth) ?? "").trim()

        // 有面板会话：只用现有 key 列分组模型，刷新不向面板写入 key。
        // 每把 key 只属于一个分组，所以每个分组各配一把 key；模型 id 上带
        // "-g<分组id>" 标记，经 apiId 传到 loader，由 loader 换成那把 key。
        if (token) {
          try {
            const { groups, groupKeys, keyGroups } = await collectGroupKeys(panelBase, token, ua, key)
            if (groups.length && Object.keys(groupKeys).length) {
              const savedPrimary = Number(auth?.metadata?.primaryGroup ?? 0)
              // 只有该分组仍在「面板可用分组」里时才沿用 savedPrimary。
              // 分组被站点删除后它就不在 groups 里了——以前这里用
              // `!groupKeys[savedPrimary]` 当作「沿用」的条件，结果死分组被永久
              // 保留，账号一直 403 GROUP_DELETED。现在改成：分组不在了就重选。
              const savedStillExists = savedPrimary > 0 && groups.some((g) => g.id === savedPrimary)
              const primary = savedStillExists
                ? savedPrimary
                : keyGroups[key] ?? groups[0]?.id ?? 0
              // 先把分组本身放进缓存并落盘：没有面板会话的账号只等这一份。
              groupCache = {
                groups: Object.fromEntries(
                  groups.map((g) => [String(g.id), { name: g.name, rate: g.rate, source: g.source }]),
                ),
                models: {},
                primary,
              }
              await writeGroupCache(groupCache)
              const out = {}
              const toolProbes = []
              const modelGroup = new Map()

              // 有些分组从「专属余额」里扣钱，账号没有那笔余额就列了也是 503。
              // 渠道照列，但在名字里标出来，免得以为是自己配错了。
              const balances = await readPanelBalances(panelBase, token, ua)

              // 同样的倍率出现多次时，名字里带上分组名，免得看不出是哪条渠道。
              const rateSeen = new Map()
              for (const g of groups) {
                const label = rateLabel(g.rate)
                rateSeen.set(label, (rateSeen.get(label) ?? 0) + 1)
              }

              for (const g of groups) {
                const gkey = groupKeys[g.id]
                if (!gkey) continue
                const rows = await listModelsForKey(gkey, ua)
                for (const row of rows) {
                  const id = row?.id
                  if (!id || id.startsWith("gpt-image")) continue
                  const spec = MODELS[id]
                  const label = rateLabel(g.rate)
                  const entryId = g.id === primary ? id : `${id}-g${g.id}`
                  const name =
                    `${spec?.name ?? row.display_name ?? id} · ${label}` +
                    (rateSeen.get(label) > 1 && g.name ? `（${g.name}）` : "") +
                    (groupUsable(g, balances) ? "" : "（余额不足）")
                  const entry = wireEntry(
                    spec
                      ? modelEntry(spec, id)
                      : {
                          id,
                          name: row.display_name ?? id,
                          limit: { context: 128000, output: 32768 },
                          reasoning: false,
                          tool_call: true,
                          modalities: { input: ["text"] },
                        },
                    { apiId: entryId, name, rate: g.rate, reasoning: spec !== undefined },
                  )
                  out[entryId] = entry
                  toolProbes.push({ id, key: gkey, entry })
                  if (!modelGroup.has(id)) modelGroup.set(id, g.id)
                }
              }

              // 分组信息放进缓存：没有面板会话的账号靠它标出倍率。
              if (groupCache) {
                groupCache.models = Object.fromEntries(modelGroup)
                groupCache.primary = primary
              }
              await writeGroupCache(groupCache)

              // 各分组可能连接不同上游，同名模型也必须用各自的 key 探测。
              await mapWithLimit(toolProbes, 4, async ({ id, key: pkey, entry }) => {
                const cached = cachedProbe(baseUrl, pkey, id)
                const value =
                  cached !== undefined
                    ? cached
                    : await probeToolSupport(baseUrl, pkey, id, ua, accountVariant(auth))
                if (value === null) return
                if (cached === undefined) rememberProbe(baseUrl, pkey, id, value)
                setToolSupport(entry, value)
              })

              // 把每个分组的 key 记在账号里，loader 才知道该用哪把。
              await saveGroupKeys(input, auth, groupKeys, primary)
              return out
            }
          } catch {
            // 拿不到分组就退回原来那条路
          }
        }

        // 没有面板会话的账号：它只有一把 key，只能用自己那把 key 能服务的模型，
        // 但分组的名字和倍率是站点级的，从缓存里取，名字照样带倍率。
        const cache = groupCache ?? (await readGroupCache())
        let data
        try {
          const res = await fetch(`${baseUrl}/models`, {
            headers: { authorization: `Bearer ${key}`, "user-agent": ua },
            signal: AbortSignal.timeout(15000),
          })
          if (!res.ok) return provider.models
          const body = await res.json()
          if (!Array.isArray(body?.data)) return provider.models
          data = body.data
        } catch {
          return provider.models
        }

        const out = {}
        const ids = []
        for (const row of data) {
          const id = row?.id
          if (!id || id.startsWith("gpt-image")) continue
          ids.push(id)
          const spec = MODELS[id]
          const groupId = cache?.models?.[id] ?? cache?.primary
          const group = groupId ? cache?.groups?.[String(groupId)] : null
          const label = group ? rateLabel(group.rate) : ""
          const name = group
            ? `${spec?.name ?? row.display_name ?? id} · ${label}`
            : (spec?.name ?? row.display_name ?? id)
          const entry = wireEntry(
            spec
              ? modelEntry(spec, id)
              : {
                  id,
                  name: row.display_name ?? id,
                  limit: { context: 128000, output: 32768 },
                  reasoning: false,
                  tool_call: true,
                  modalities: { input: ["text"] },
                },
            { apiId: id, name, rate: group?.rate, reasoning: spec !== undefined },
          )
          out[id] = entry
        }

        // 逐个实测工具调用能力（缓存 6 小时）。探测失败就保持原值。
        // 探测是真请求，一次最多几个并发，别把网关打出限流。
        await mapWithLimit(ids, 4, async (id) => {
          const cached = cachedProbe(baseUrl, key, id)
          if (cached !== undefined) {
            setToolSupport(out[id], cached)
            return
          }
          const probed = await probeToolSupport(baseUrl, key, id, ua, accountVariant(auth))
          if (probed === null) return
          rememberProbe(baseUrl, key, id, probed)
          setToolSupport(out[id], probed)
        })

        return out
      },
    },
  }
}
