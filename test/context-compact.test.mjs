import { expect, test } from "bun:test"
import {
  DEFAULT_COMPACT_AT,
  buildSummaryMessage,
  compactInput,
  estimateInputTokens,
  estimateItemTokens,
  extractOutputText,
  renderHistoryForSummary,
  splitForCompaction,
  summarizeHistory,
} from "../context-compact.mjs"
import { XingchiPlugin, _internal } from "../index.mjs"

const big = (n) => "字".repeat(n)
const userMsg = (text) => ({ role: "user", content: [{ type: "input_text", text }] })
const asstMsg = (text) => ({ role: "assistant", content: [{ type: "output_text", text }] })

test("estimateItemTokens：文本按字符/3.2 估算，图片按固定值", () => {
  expect(estimateItemTokens(userMsg("abcd"))).toBeGreaterThan(0)
  expect(estimateItemTokens({ type: "input_image", image_url: "data:..." })).toBe(1000)
  expect(estimateItemTokens(null)).toBe(0)
  expect(estimateInputTokens([userMsg("abcd"), asstMsg("efgh")])).toBeGreaterThan(0)
  expect(estimateInputTokens("not array")).toBe(0)
})

test("splitForCompaction：保留尾部，不拆散 call_id 配对", () => {
  const input = [
    userMsg(big(100)),
    { type: "function_call", call_id: "c1", name: "read", arguments: "{}" },
    { type: "function_call_output", call_id: "c1", output: big(100) },
    userMsg(big(100)),
  ]
  // 目标很小，只应保留尾部一条 user；但 c1 的调用与输出必须同进同出。
  const { older, recent } = splitForCompaction(input, 40)
  const hasCall = recent.some((i) => i.call_id === "c1" && !String(i.type).endsWith("_output"))
  const hasOutput = recent.some((i) => i.call_id === "c1" && String(i.type).endsWith("_output"))
  expect(hasCall).toBe(hasOutput) // 要么都在，要么都不在
  expect(older.length + recent.length).toBe(input.length)
})

test("renderHistoryForSummary：保留角色与工具要点", () => {
  const text = renderHistoryForSummary([
    userMsg("请修复登录"),
    { type: "function_call", name: "edit", arguments: '{"file":"a.ts"}' },
    { type: "function_call_output", call_id: "c1", output: "ok" },
  ])
  expect(text).toContain("请修复登录")
  expect(text).toContain("edit")
  expect(text).toContain("ok")
})

test("extractOutputText：兼容 output_text 与 output 数组", () => {
  expect(extractOutputText({ output_text: "摘要正文" })).toBe("摘要正文")
  expect(extractOutputText({ output: [{ content: [{ text: "a" }, { text: "b" }] }] })).toBe("a\nb")
  expect(extractOutputText(null)).toBe(null)
})

test("compactInput：未超阈值返回 null", async () => {
  const input = [userMsg("小"), asstMsg("小")]
  const r = await compactInput(input, { at: 100000, request: async () => Response.json({ output_text: "x" }) })
  expect(r).toBe(null)
})

test("compactInput：超阈值时用摘要替换旧历史，近期保留", async () => {
  const input = [
    userMsg(big(4000)),
    asstMsg(big(4000)),
    userMsg(big(4000)),
    asstMsg(big(4000)),
    userMsg(big(100)),
  ]
  let called = 0
  const r = await compactInput(input, {
    at: 1000,
    request: async () => {
      called++
      return Response.json({ output_text: "这是较早对话的摘要，保留了关键决策。" })
    },
  })
  expect(called).toBe(1)
  expect(r).not.toBe(null)
  expect(r.after).toBeLessThan(r.before)
  // 第一条应是摘要消息
  expect(r.input[0].content[0].text).toContain("CONDENSED SUMMARY")
  // 近期那条小 user 消息应保留
  expect(r.input.some((i) => i.role === "user" && i.content?.[0]?.text === big(100))).toBe(true)
})

test("compactInput：摘要失败回退 null", async () => {
  const input = [userMsg(big(4000)), asstMsg(big(4000)), userMsg(big(100))]
  const r = await compactInput(input, { at: 1000, request: async () => new Response("bad", { status: 500 }) })
  expect(r).toBe(null)
})

test("compactInput：摘要几乎照抄（没变小）也算失败", async () => {
  // 原文 2 条各 3000 字，摘要给 6000 字（比原文还长）→ 不该采纳。
  const input = [userMsg(big(3000)), asstMsg(big(3000)), userMsg(big(100))]
  const r = await compactInput(input, {
    at: 1000,
    request: async () => Response.json({ output_text: big(6000) }),
  })
  expect(r).toBe(null)
})

test("parseCompactAgents：默认只有 zcode，可覆盖", () => {
  const { parseCompactAgents } = _internal
  expect([...parseCompactAgents(undefined)]).toEqual(["zcode"])
  expect([...parseCompactAgents("zcode,opencode")].sort()).toEqual(["opencode", "zcode"])
  expect([...parseCompactAgents(["zcode"])]).toEqual(["zcode"])
})

// ---- loader 集成：zcode 请求超阈值时触发摘要 --------------------------

test("zcode 请求超过上下文阈值时，插件补一次摘要再发正式请求", async () => {
  const original = globalThis.fetch
  const calls = []
  try {
    globalThis.fetch = async (url, init = {}) => {
      const u = new URL(String(url))
      const body = init.body ? JSON.parse(init.body) : undefined
      calls.push({ path: u.pathname, body })
      if (u.pathname.endsWith("/responses")) {
        // 摘要请求：带 instructions 且 tools 为空
        if (body?.instructions && Array.isArray(body?.tools) && body.tools.length === 0) {
          return Response.json({ output_text: "较早对话摘要：已完成 A，待做 B。" })
        }
        // 正式请求
        return Response.json({ output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }] })
      }
      return Response.json({})
    }

    const plugin = await XingchiPlugin({ directory: "", client: {} }, { contextCompact: 200 })
    const client = await plugin.auth.loader(async () => ({ type: "api", key: "sk-z" }))
    const huge = "x".repeat(2000) // ≈625 tokens，超过 200
    const res = await client.fetch("https://api.xingchiapi.com/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "zcode/1.0.0" },
      body: JSON.stringify({
        model: "gpt-6.1-sol",
        input: [
          { role: "user", content: [{ type: "input_text", text: huge }] },
          { role: "assistant", content: [{ type: "output_text", text: huge }] },
          { role: "user", content: [{ type: "input_text", text: "继续" }] },
        ],
      }),
    })
    expect(res.status).toBe(200)
    // 至少有一次摘要请求 + 一次正式请求
    const summaries = calls.filter((c) => c.path.endsWith("/responses") && c.body?.tools?.length === 0)
    expect(summaries.length).toBe(1)
    const formal = calls.filter((c) => c.path.endsWith("/responses") && !(c.body?.tools?.length === 0))
    expect(formal.length).toBe(1)
    // 正式请求的 input 第一条是摘要消息
    expect(formal[0].body.input[0].content[0].text).toContain("CONDENSED SUMMARY")
  } finally {
    globalThis.fetch = original
  }
})

test("非 zcode agent（如 opencode）即使超阈值也不触发插件压缩", async () => {
  const original = globalThis.fetch
  let summaryCalls = 0
  try {
    globalThis.fetch = async (url, init = {}) => {
      const body = init.body ? JSON.parse(init.body) : undefined
      if (body?.instructions && Array.isArray(body?.tools) && body.tools.length === 0) {
        summaryCalls++
        return Response.json({ output_text: "不该发生" })
      }
      return Response.json({ output: [] })
    }
    const plugin = await XingchiPlugin({ directory: "", client: {} }, { contextCompact: 200 })
    const client = await plugin.auth.loader(async () => ({ type: "api", key: "sk-o" }))
    const huge = "x".repeat(2000)
    await client.fetch("https://api.xingchiapi.com/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "opencode/1.19.6" },
      body: JSON.stringify({ model: "gpt-6.1-sol", input: [
        { role: "user", content: [{ type: "input_text", text: huge }] },
        { role: "assistant", content: [{ type: "output_text", text: huge }] },
        { role: "user", content: [{ type: "input_text", text: "继续" }] },
      ] }),
    })
    expect(summaryCalls).toBe(0)
  } finally {
    globalThis.fetch = original
  }
})

test("contextCompact:false 关闭压缩", async () => {
  const original = globalThis.fetch
  let summaryCalls = 0
  try {
    globalThis.fetch = async (_url, init = {}) => {
      const body = init.body ? JSON.parse(init.body) : undefined
      if (body?.instructions && Array.isArray(body?.tools) && body.tools.length === 0) summaryCalls++
      return Response.json({ output: [] })
    }
    const plugin = await XingchiPlugin({ directory: "", client: {} }, { contextCompact: false })
    const client = await plugin.auth.loader(async () => ({ type: "api", key: "sk-z" }))
    const huge = "x".repeat(2000)
    await client.fetch("https://api.xingchiapi.com/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "zcode/1.0.0" },
      body: JSON.stringify({ model: "gpt-6.1-sol", input: [
        { role: "user", content: [{ type: "input_text", text: huge }] },
        { role: "assistant", content: [{ type: "output_text", text: huge }] },
        { role: "user", content: [{ type: "input_text", text: "继续" }] },
      ] }),
    })
    expect(summaryCalls).toBe(0)
  } finally {
    globalThis.fetch = original
  }
})
