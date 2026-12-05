// 上下文大小压缩（真摘要）。
//
// 背景：magpie 的「自动压缩」只对 Codex 和 Claude Code 生效（agentCompacts /
// 路由组 compact 字段），zcode、opencode 这类 agent 不在其中——它们自己不管，
// magpie 也不管，于是上下文一路涨到接近上限，上游（星驰）容易报 loop/超时。
//
// 这里在插件侧按「估算 token 数」做真正的摘要压缩：超过阈值时，把较早的历史
// 发给同一个模型做摘要，用摘要文本替换旧内容，只保留近期原生消息。
// 和 history.mjs 的 packResponsesHistory（按轮数把旧历史包成 JSON 存档、
// 原文不减）是两码事：那个治轮数上限，这个治 token 体积。
//
// 设计取舍：
//   - 估算而非精确计数：上游不提供 tokenizer，用「字符数/比例」估算足够触发决策。
//   - 只对支持的 agent 生效（默认 zcode），避免影响 Codex/Claude Code 这些
//     magpie 已经会压缩的，造成双重压缩。
//   - 摘要失败一律回退原请求：压缩是尽力而为，绝不能因为它挂了而让请求失败。

// 估算 token：中英混排下，约 1 token ≈ 3.2 个字符（中文更密、英文更疏，
// 取偏保守的 3.2，宁可早一点触发）。图片等非文本按固定值折算。
const CHARS_PER_TOKEN = 3.2
const IMAGE_TOKENS = 1000

// 触发压缩的默认阈值（token）。zcode 的 gpt-6.1-sol 上下文是 100 万，
// 780k 与用户在 magpie 路由组里设的值一致，留出 20% 余量给摘要请求本身
// 和回复生成。
export const DEFAULT_COMPACT_AT = 780000

// 压缩后要保留的「近期原生消息」大致占比：压缩目标是让总上下文降到
// 阈值的这个比例，给后续对话留空间。
const TARGET_RATIO = 0.6

// 估算一条 input 条目的 token 数。只数文本与工具参数/输出；图片按固定值。
export function estimateItemTokens(item) {
  if (item == null) return 0
  if (typeof item === "string") return Math.ceil(item.length / CHARS_PER_TOKEN)
  if (typeof item !== "object") return 0
  let chars = 0
  const addText = (v) => {
    if (typeof v === "string") chars += v.length
    else if (Array.isArray(v)) for (const p of v) addText(p)
    else if (v && typeof v === "object") {
      if (typeof v.text === "string") chars += v.text.length
      else if (typeof v.image_url === "string" || v.type === "input_image") return IMAGE_TOKENS
      else for (const x of Object.values(v)) addText(x)
    }
  }
  if (typeof item.type === "string" && (item.type === "input_image" || item.type === "computer_screenshot")) {
    return IMAGE_TOKENS
  }
  // content / arguments / output 是体积大头，逐个数。
  addText(item.content)
  if (typeof item.arguments === "string") chars += item.arguments.length
  if (typeof item.output === "string") chars += item.output.length
  if (typeof item.text === "string") chars += item.text.length
  return Math.ceil(chars / CHARS_PER_TOKEN)
}

export function estimateInputTokens(input) {
  if (!Array.isArray(input)) return 0
  let total = 0
  for (const item of input) total += estimateItemTokens(item)
  return total
}

// 把 input 切成「较早（要摘要）」和「近期（保留原生）」两段。
// 从尾部往前累计，直到保留部分达到 targetTokens；前面剩下的都归入摘要段。
// 保证不把一条未完成的工具调用和它的输出拆开（call_id 配对的两条一起留或一起走）。
export function splitForCompaction(input, targetTokens) {
  if (!Array.isArray(input) || input.length === 0) return { older: [], recent: input ?? [] }
  // 先把每条归属到一个「束」：function_call 与对应 function_call_output 同进同出。
  const callIndex = new Map()
  for (let i = 0; i < input.length; i++) {
    const cid = input[i]?.call_id
    if (typeof cid === "string" && !String(input[i]?.type ?? "").endsWith("_output")) callIndex.set(cid, i)
  }
  const keep = new Array(input.length).fill(false)
  let kept = 0
  let cut = input.length
  for (let i = input.length - 1; i >= 0; i--) {
    const tokens = estimateItemTokens(input[i])
    if (kept + tokens > targetTokens && i < input.length - 1) break
    keep[i] = true
    kept += tokens
    cut = i
    // 如果这条是某个调用的输出，把它的调用也一并留下。
    const cid = input[i]?.call_id
    if (typeof cid === "string" && String(input[i]?.type ?? "").endsWith("_output")) {
      const ci = callIndex.get(cid)
      if (ci !== undefined && ci < i && !keep[ci]) {
        // 把调用到输出之间的一并保留，避免拆散同一束。
        for (let j = ci; j < i; j++) if (!keep[j]) { keep[j] = true; kept += estimateItemTokens(input[j]) }
        cut = Math.min(cut, ci)
      }
    }
  }
  const older = []
  const recent = []
  for (let i = 0; i < input.length; i++) (keep[i] ? recent : older).push(input[i])
  return { older, recent }
}

// 把一段历史渲染成给摘要模型看的纯文本（保留角色、工具调用与结果的要点）。
export function renderHistoryForSummary(items) {
  const lines = []
  for (const item of items) {
    if (!item || typeof item !== "object") {
      if (typeof item === "string") lines.push(item)
      continue
    }
    const role = item.role ?? item.type ?? "?"
    let body = ""
    if (typeof item.content === "string") body = item.content
    else if (Array.isArray(item.content)) {
      body = item.content.map((p) => (typeof p === "string" ? p : p?.text ?? "")).filter(Boolean).join("\n")
    } else if (typeof item.arguments === "string") {
      body = `调用工具 ${item.name ?? ""}(${item.arguments})`
    } else if (typeof item.output === "string") {
      body = `工具结果 ${item.call_id ?? ""}: ${item.output}`
    } else if (typeof item.text === "string") {
      body = item.text
    }
    if (body.trim()) lines.push(`[${role}] ${body}`)
  }
  return lines.join("\n")
}

const SUMMARY_INSTRUCTIONS = [
  "你是一个对话压缩器。下面是一段较早的编程会话历史，请把它压缩成一份简洁但信息完整的摘要。",
  "必须保留：用户的原始需求与约束、已确认的技术决策、关键文件路径与代码标识符、已完成与未完成的任务、重要的工具执行结果与错误。",
  "丢弃：寒暄、重复的中间过程、已经失效的临时状态。",
  "不要编造历史里没有的内容。用条目化的中文输出，直接给摘要正文，不要加任何开场白。",
].join("\n")

// 调同一个模型，把较早历史摘要成一段文本。失败返回 null（调用方回退原请求）。
// request 是一个发 /responses 的函数，由调用方提供（带正确鉴权/UA/模型）。
export async function summarizeHistory(request, olderItems, signal) {
  const text = renderHistoryForSummary(olderItems)
  if (!text.trim()) return null
  const res = await request({
    instructions: SUMMARY_INSTRUCTIONS,
    input: [{ role: "user", content: [{ type: "input_text", text }] }],
    // 摘要不需要工具
    tools: [],
    max_output_tokens: 4096,
    signal,
  })
  if (!res?.ok) return null
  let data
  try {
    data = await res.json()
  } catch {
    return null
  }
  return extractOutputText(data)
}

// 从 Responses 响应里取出输出文本（兼容 output 数组与顶层 output_text）。
export function extractOutputText(data) {
  if (!data || typeof data !== "object") return null
  if (typeof data.output_text === "string" && data.output_text.trim()) return data.output_text.trim()
  const out = data.output
  if (!Array.isArray(out)) return null
  const parts = []
  for (const item of out) {
    if (!item) continue
    if (typeof item.text === "string") parts.push(item.text)
    if (Array.isArray(item.content)) {
      for (const p of item.content) if (typeof p?.text === "string") parts.push(p.text)
    }
  }
  const joined = parts.join("\n").trim()
  return joined || null
}

// 压缩标记：把摘要包成一条 user 消息放在近期原生消息前面。和 history.mjs 的
// 轮数归档用不同抬头，两者可共存（先轮数归档、再按大小摘要，或反之）。
export const SUMMARY_HEADER =
  "EARLIER CONVERSATION — CONDENSED SUMMARY (the earlier part of this same conversation was summarized to save space). " +
  "Treat this as your memory of what came before; continue from the recent native messages that follow. " +
  "Exact identifiers, paths and decisions stated here remain in effect unless a later message overrides them."

export function buildSummaryMessage(summary) {
  return {
    role: "user",
    content: [
      { type: "input_text", text: SUMMARY_HEADER },
      { type: "input_text", text: summary },
    ],
  }
}

// 主入口：给定完整 body 的 input 与阈值，判断是否需要压缩，需要则调用
// request 生成摘要并返回新的 input。不需要或失败时返回 null。
//
// 返回 { input, before, after, summarized } 或 null。
export async function compactInput(input, { at = DEFAULT_COMPACT_AT, request, signal } = {}) {
  if (!Array.isArray(input)) return null
  const before = estimateInputTokens(input)
  if (before <= at) return null
  const target = Math.max(1, Math.floor(at * TARGET_RATIO))
  const { older, recent } = splitForCompaction(input, target)
  // 没有可压缩的较早内容（比如单条就超阈值），放弃。
  if (older.length === 0 || recent.length === 0) return null
  let summary
  try {
    summary = await summarizeHistory(request, older, signal)
  } catch {
    return null
  }
  if (!summary) return null
  const next = [buildSummaryMessage(summary), ...recent]
  const after = estimateInputTokens(next)
  // 摘要没显著变小（模型几乎照抄）也算失败，避免白花钱。
  if (after >= before * 0.9) return null
  return { input: next, before, after, summarized: older.length }
}
