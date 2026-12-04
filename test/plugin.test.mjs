import { expect, test } from "bun:test"
import { mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { _internal, XingchiPlugin } from "../index.mjs"
import {
  browserArgs,
  browserProfileDir,
  findBrowser,
  waitForBrowserSession,
} from "../browser.mjs"

const {
  normalizeResponsesBody,
  pickUserAgent,
  resolveUserAgent,
  uaToken,
  probeToolSupport,
  mapWithLimit,
  classifyCheckin,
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
  collectGroupKeys,
  groupKeysOf,
  UA_PRESETS,
  DEFAULT_UA,
} = _internal

test("uaToken 只取斜杠前的客户端名", () => {
  expect(uaToken("omp/18.22.2")).toBe("omp")
  expect(uaToken("opencode/1.0.0 (magpie)")).toBe("opencode")
  expect(uaToken("Bun/1.4.2")).toBe("bun")
  expect(uaToken("omp")).toBe(null)
  expect(uaToken(undefined)).toBe(null)
})

test("白名单内的 UA 保留，其余替换成默认客户端", () => {
  expect(pickUserAgent("claude-cli/2.0.0")).toBe("claude-cli/2.0.0")
  expect(pickUserAgent("cursor/1.0")).toBe("cursor/1.0")
  expect(pickUserAgent("Bun/1.4.2")).toBe(DEFAULT_UA)
  expect(pickUserAgent(null)).toBe(DEFAULT_UA)
})

test("显式配置的 UA 优先", () => {
  expect(pickUserAgent("claude-cli/2.0.0", "omp/18.22.2")).toBe("omp/18.22.2")
  expect(pickUserAgent("Bun/1.4.2", "omp/18.22.2")).toBe("omp/18.22.2")
})

test("UA 预设名解析成真实客户端的 UA", () => {
  expect(resolveUserAgent("opencode")).toBe(UA_PRESETS.opencode)
  expect(resolveUserAgent("Claude")).toBe(UA_PRESETS.claude)
  expect(resolveUserAgent("cline")).toBe(UA_PRESETS.cline)
})

test("UA 预设名大小写不敏感", () => {
  expect(resolveUserAgent("OMP")).toBe(UA_PRESETS.omp)
  expect(resolveUserAgent("Cursor")).toBe(UA_PRESETS.cursor)
})

test("完整 UA 字符串原样使用，未知值返回 null", () => {
  expect(resolveUserAgent("claude-cli/2.1.327 (external, cli)")).toBe("claude-cli/2.1.327 (external, cli)")
  expect(resolveUserAgent("Bun/1.4.2")).toBe("Bun/1.4.2")
  expect(resolveUserAgent("nonsense")).toBe(null)
  expect(resolveUserAgent(undefined)).toBe(null)
})

test("每个 UA 预设的第一段都在网关白名单里", () => {
  for (const [key, ua] of Object.entries(UA_PRESETS)) {
    expect(uaToken(ua)).not.toBe(null)
    expect(_internal.ALLOWED_UA_TOKENS.has(uaToken(ua))).toBe(true)
  }
})

test("删掉 previous_response_id 并关闭 store", () => {
  const out = JSON.parse(
    normalizeResponsesBody(
      JSON.stringify({ model: "gpt-5.6", previous_response_id: "resp_1", store: true, input: "hi" }),
    ),
  )
  expect(out.previous_response_id).toBeUndefined()
  expect(out.store).toBe(false)
  expect(out.input).toBe("hi")
})

test("system / developer 消息提升为 instructions", () => {
  const out = JSON.parse(
    normalizeResponsesBody(
      JSON.stringify({
        model: "gpt-5.6",
        input: [
          { role: "system", content: [{ type: "input_text", text: "sys" }] },
          { role: "developer", content: "dev" },
          { role: "user", content: [{ type: "input_text", text: "hi" }] },
        ],
      }),
    ),
  )
  expect(out.input).toEqual([{ role: "user", content: [{ type: "input_text", text: "hi" }] }])
  expect(out.instructions).toBe("sys\n\ndev")
})

test("只有 system 消息时降级成 user 消息", () => {
  const out = JSON.parse(
    normalizeResponsesBody(JSON.stringify({ model: "gpt-5.6", input: [{ role: "system", content: "only" }] })),
  )
  expect(out.input).toEqual([{ role: "user", content: [{ type: "input_text", text: "only" }] }])
  expect(out.instructions).toBeUndefined()
})

test("非法 JSON 原样返回", () => {
  expect(normalizeResponsesBody("not json")).toBe("not json")
})

test("max/ultra 落到 xhigh（上游只认 high 和 xhigh）", () => {
  const max = JSON.parse(
    normalizeResponsesBody(JSON.stringify({ model: "gpt-6.1-sol", input: "hi", reasoning: { effort: "max" } })),
  )
  expect(max.reasoning.effort).toBe("xhigh")
  expect(max.reasoning.summary).toBe("auto")

  const ultra = JSON.parse(
    normalizeResponsesBody(JSON.stringify({ model: "gpt-6.1-sol", input: "hi", reasoning: { effort: "ultra" } })),
  )
  expect(ultra.reasoning.effort).toBe("xhigh")

  // low/medium/high 保持原样
  for (const e of ["low", "medium", "high", "xhigh"]) {
    const out = JSON.parse(
      normalizeResponsesBody(JSON.stringify({ model: "gpt-6.1-sol", input: "hi", reasoning: { effort: e } })),
    )
    expect(out.reasoning.effort).toBe(e)
  }
})

// ---- Claude 模型：网关要求 "Claude Code 客户端" 身份 ----------------------

const { isClaudeModel, injectClaudeMarker, relaxForcedToolChoice, claudeFingerprintHeaders, CLAUDE_MARKER, CLAUDE_NO_FORCED_TOOL } = _internal

test("isClaudeModel 只认 claude- 前缀", () => {
  expect(isClaudeModel("claude-opus-4-8")).toBe(true)
  expect(isClaudeModel("claude-opus-5-5")).toBe(true)
  expect(isClaudeModel("Claude-Opus-5")).toBe(true)
  expect(isClaudeModel("gpt-6.1-sol")).toBe(false)
  expect(isClaudeModel("")).toBe(false)
  expect(isClaudeModel(undefined)).toBe(false)
})

test("Claude 模型补 instructions 标记", () => {
  const out = injectClaudeMarker(JSON.stringify({ model: "claude-opus-4-8", input: "hi" }))
  expect(JSON.parse(out).instructions.startsWith(CLAUDE_MARKER)).toBe(true)
})

test("Claude 模型已有 instructions 时把标记加在前面，保留原文", () => {
  const out = injectClaudeMarker(JSON.stringify({ model: "claude-opus-4-8", input: "hi", instructions: "Extra rules." }))
  const parsed = JSON.parse(out)
  expect(parsed.instructions).toContain(CLAUDE_MARKER)
  expect(parsed.instructions).toContain("Extra rules.")
})

test("已经带标记时不重复注入", () => {
  const body = JSON.stringify({ model: "claude-opus-4-8", input: "hi", instructions: CLAUDE_MARKER })
  expect(injectClaudeMarker(body)).toBe(null)
})

test("system 消息里已有标记时不重复注入", () => {
  const body = JSON.stringify({
    model: "claude-opus-4-8",
    input: [{ role: "system", content: `x ${CLAUDE_MARKER}` }, { role: "user", content: "hi" }],
  })
  expect(injectClaudeMarker(body)).toBe(null)
})

test("非 Claude 模型不注入", () => {
  expect(injectClaudeMarker(JSON.stringify({ model: "gpt-6.1-sol", input: "hi" }))).toBe(null)
})

test("chat 格式（messages）补 system 消息", () => {
  const out = JSON.parse(injectClaudeMarker(JSON.stringify({ model: "claude-opus-4-8", messages: [{ role: "user", content: "hi" }] })))
  expect(out.messages[0]).toEqual({ role: "system", content: CLAUDE_MARKER })
  expect(out.messages[1]).toEqual({ role: "user", content: "hi" })
})

test("chat 格式已有 system 标记时不重复", () => {
  const body = JSON.stringify({ model: "claude-opus-4-8", messages: [{ role: "system", content: CLAUDE_MARKER }, { role: "user", content: "hi" }] })
  expect(injectClaudeMarker(body)).toBe(null)
})

test("Claude 的 max 档不被降级成 xhigh", () => {
  const out = JSON.parse(
    normalizeResponsesBody(JSON.stringify({ model: "claude-opus-4-8", input: "hi", reasoning: { effort: "max" } })),
  )
  expect(out.reasoning.effort).toBe("max")
  expect(out.reasoning.summary).toBe("auto")
})

test("强制 tool_choice 降级成 auto", () => {
  const out = JSON.parse(
    relaxForcedToolChoice(JSON.stringify({ model: "claude-opus-5-5", tool_choice: { type: "function", name: "x" }, input: "hi" })),
  )
  expect(out.tool_choice).toBe("auto")
})

test("auto / none 的 tool_choice 保持原样", () => {
  for (const tc of ["auto", "none"]) {
    const out = JSON.parse(relaxForcedToolChoice(JSON.stringify({ model: "claude-opus-5-5", tool_choice: tc, input: "hi" })))
    expect(out.tool_choice).toBe(tc)
  }
})

test("指纹伴随头齐全且含 anthropic-beta", () => {
  const h = claudeFingerprintHeaders()
  expect(h["anthropic-beta"]).toContain("claude-code-20250219")
  expect(h["x-app"]).toBe("cli")
  expect(h["x-stainless-lang"]).toBe("js")
})

test("variantOf 对同一输入稳定，对不同输入分散", () => {
  const { variantOf } = _internal
  expect(variantOf("a@b.com")).toBe(variantOf("a@b.com"))
  expect(variantOf("a@b.com")).not.toBe(variantOf("c@d.com"))
  expect(variantOf("")).toBe(0)
  expect(variantOf(undefined)).toBe(0)
  // 相近长度邮箱不应扎堆到同一槽（FNV + avalanche）
  const slots = new Set(
    ["2943629243@qq.com", "davidciwu33@gmail.com", "158952524", "a@b.co", "x@y.co"].map(
      (s) => variantOf("ua:" + s) % 8,
    ),
  )
  expect(slots.size).toBeGreaterThanOrEqual(3)
})

test("uaForAccount 三档优先级：override > 白名单真实 UA > 按账号兜底", () => {
  const { uaForAccount, DEFAULT_UA } = _internal
  const a = { accountId: "2943629243@qq.com" }
  // 1) 显式 override 最高优先，即使同时传了白名单 current。
  expect(uaForAccount(a, "omp/18.22.2", "Cline/3.1.0")).toBe("omp/18.22.2")
  // 2) 白名单内 agent 的真实 UA 原样保留（不同 agent 各用自己的 UA）。
  expect(uaForAccount(a, null, "Cline/3.1.0")).toBe("Cline/3.1.0")
  expect(uaForAccount(a, null, "cursor/1.2.3")).toBe("cursor/1.2.3")
  // 3) 不支持的 agent 兜底，且按账号稳定（同一账号每次相同）。
  const fallback = uaForAccount(a, null, "Bun/1.4.2")
  expect(fallback).toBe(uaForAccount(a, null, "Bun/1.4.2"))
  expect(fallback).not.toBe("Bun/1.4.2")
  // 没有斜杠的字符串不是合法 UA，也走兜底。
  expect(uaForAccount(a, "not-a-ua")).toBe(fallback)
  // 兜底值来自 UA_PRESETS（不会返回空）。
  expect(typeof DEFAULT_UA).toBe("string")
})

test("多账号的兜底 UA 与指纹互不相同（账号隔离）", () => {
  const { uaForAccount, accountVariant, claudeFingerprintHeaders } = _internal
  const accts = [
    { accountId: "2943629243@qq.com" },
    { accountId: "davidciwu33@gmail.com" },
    { accountId: "158952524" },
  ]
  // 不支持的 agent（current 不在白名单）时，各账号兜底到的 UA 应不同。
  const uas = new Set(accts.map((a) => uaForAccount(a, null, "Bun/1.4.2")))
  const fps = new Set(
    accts.map((a) => {
      const h = claudeFingerprintHeaders(accountVariant(a))
      return `${h["x-stainless-package-version"]}/${h["x-stainless-runtime-version"]}`
    }),
  )
  expect(uas.size).toBe(3)
  expect(fps.size).toBe(3)
})

test("已知拒绝强制 tool_choice 的模型被记录", () => {
  expect(CLAUDE_NO_FORCED_TOOL.has("claude-opus-5-5")).toBe(true)
})

// ---- 用量展示 ----------------------------------------------------------

test("formatTokens 紧凑格式", () => {
  const { formatTokens } = _internal
  expect(formatTokens(999)).toBe("999")
  expect(formatTokens(1234)).toBe("1.2k")
  expect(formatTokens(1234567)).toBe("1.2M")
  expect(formatTokens(2_000_000_000)).toBe("2.0B")
  expect(formatTokens(NaN)).toBe("0")
})

// ---- 网络错误重试 ------------------------------------------------------

test("网络错误（ECONNRESET）会被重试，最终成功", async () => {
  const plugin = await XingchiPlugin({ directory: "" }, {})
  const auth = { type: "api", key: "sk-net-retry" }
  const loader = await plugin.auth.loader(async () => auth)
  let calls = 0
  const original = globalThis.fetch
  globalThis.fetch = async () => {
    calls++
    if (calls < 3) throw Object.assign(new Error("socket closed"), { code: "ECONNRESET" })
    return Response.json({ ok: true })
  }
  try {
    const res = await loader.fetch("https://api.xingchiapi.com/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-6.1-sol", input: "hi" }),
    })
    expect(res.status).toBe(200)
    expect(calls).toBe(3)
  } finally {
    globalThis.fetch = original
  }
})

test("网络错误超过重试上限后抛出", async () => {
  const plugin = await XingchiPlugin({ directory: "" }, {})
  const auth = { type: "api", key: "sk-net-fail" }
  const loader = await plugin.auth.loader(async () => auth)
  let calls = 0
  const original = globalThis.fetch
  globalThis.fetch = async () => {
    calls++
    throw Object.assign(new Error("socket closed"), { code: "ECONNRESET" })
  }
  try {
    let threw = false
    try {
      await loader.fetch("https://api.xingchiapi.com/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-6.1-sol", input: "hi" }),
      })
    } catch {
      threw = true
    }
    expect(threw).toBe(true)
    // 1 次原始 + 3 次重试
    expect(calls).toBe(4)
  } finally {
    globalThis.fetch = original
  }
})

// ---- 并发闸 ------------------------------------------------------------

test("auth 钩子声明 maxConcurrency", async () => {
  const plugin = await XingchiPlugin({ directory: "" }, {})
  expect(plugin.auth.maxConcurrency).toBeGreaterThan(0)
})

test("默认并发上限为 10（星驰面板「并发限制 10」，按账号算）", async () => {
  const { _internal: internals } = await import("../index.mjs")
  expect(internals.DEFAULT_CONCURRENCY).toBe(10)
})

test("options.maxConcurrency 可覆盖并发上限", async () => {
  const plugin = await XingchiPlugin({ directory: "" }, { maxConcurrency: 3 })
  expect(plugin.auth.maxConcurrency).toBe(3)
  // 恢复默认，避免影响其他测试
  await XingchiPlugin({ directory: "" }, {})
})

test("并发闸：同一账号同时最多 N 个在途，其余排队", async () => {
  const { _internal: internals } = await import("../index.mjs")
  // 用一个独立 key，避免与其他测试互相影响
  const k = "sk-concurrency-test"
  const limit = internals.DEFAULT_CONCURRENCY
  let peak = 0
  let running = 0
  const tasks = []
  for (let i = 0; i < limit + 8; i++) {
    tasks.push((async () => {
      const release = await internals.acquireSlot(k)
      running++
      peak = Math.max(peak, running)
      await new Promise((r) => setTimeout(r, 5))
      running--
      release()
    })())
  }
  await Promise.all(tasks)
  expect(peak).toBeLessThanOrEqual(limit)
  expect(peak).toBeGreaterThan(1)
})

test("并发闸：释放槽位后等待者按顺序放行", async () => {
  const { _internal: internals } = await import("../index.mjs")
  const k = "sk-fifo-test"
  const order = []
  // 先占满默认并发数
  const limit = internals.DEFAULT_CONCURRENCY
  const holders = []
  for (let i = 0; i < limit; i++) holders.push(await internals.acquireSlot(k))
  const waiters = []
  for (let i = 0; i < 3; i++) {
    waiters.push(internals.acquireSlot(k).then((release) => { order.push(i); release() }))
  }
  // 逐个释放，等待者应按 i=0,1,2 顺序拿到
  for (const h of holders) { h(); await new Promise((r) => setTimeout(r, 1)) }
  await Promise.all(waiters)
  expect(order).toEqual([0, 1, 2])
})

test("并发闸：槽位不会泄漏（异常路径）", async () => {
  const { _internal: internals } = await import("../index.mjs")
  const k = "sk-leak-test"
  // 反复获取释放，应始终保持可用
  for (let i = 0; i < 50; i++) {
    const release = await internals.acquireSlot(k)
    release()
  }
  const release = await internals.acquireSlot(k)
  expect(typeof release).toBe("function")
  release()
})

test("mapWithLimit 限制并发", async () => {
  let running = 0
  let peak = 0
  await mapWithLimit([1, 2, 3, 4, 5, 6, 7], 3, async () => {
    running++
    peak = Math.max(peak, running)
    await new Promise((r) => setTimeout(r, 5))
    running--
  })
  expect(peak).toBeLessThanOrEqual(3)
  expect(peak).toBeGreaterThan(1)
})

test("mapWithLimit 全部执行", async () => {
  const seen = []
  await mapWithLimit([1, 2, 3, 4], 2, async (n) => {
    seen.push(n)
  })
  expect(seen.sort()).toEqual([1, 2, 3, 4])
})

test("mapWithLimit 空数组不报错", async () => {
  await mapWithLimit([], 4, async () => {
    throw new Error("不该被调用")
  })
})

test("探测把各种网关回答归类", async () => {
  const original = globalThis.fetch
  const reply = async (status, body) => {
    globalThis.fetch = async () => new Response(body, { status })
  }
  try {
    // 成功 → 支持工具
    await reply(200, JSON.stringify({ output: [{ type: "function_call" }] }))
    expect(await probeToolSupport("https://x/v1", "k", "m", "omp/1")).toBe(true)

    // 明确不支持工具 → 不支持
    await reply(400, JSON.stringify({ error: { message: "m requires Responses for tool calls; this account only supports Chat Completions" } }))
    expect(await probeToolSupport("https://x/v1", "k", "m", "omp/1")).toBe(false)

    // 模型已不在账号池里 → 没测出来（不是"不支持工具"）
    await reply(400, JSON.stringify({ error: { message: 'Model "m" is not supported by any configured account in this group' } }))
    expect(await probeToolSupport("https://x/v1", "k", "m", "omp/1")).toBe(null)

    // 限流 → 没测出来
    await reply(429, JSON.stringify({ error: { message: "Upstream rate limit exceeded" } }))
    expect(await probeToolSupport("https://x/v1", "k", "m", "omp/1")).toBe(null)

    // 上游 5xx → 没测出来
    await reply(503, JSON.stringify({ error: { message: "Service temporarily unavailable" } }))
    expect(await probeToolSupport("https://x/v1", "k", "m", "omp/1")).toBe(null)

    // 网络异常 → 没测出来
    globalThis.fetch = async () => {
      throw new Error("boom")
    }
    expect(await probeToolSupport("https://x/v1", "k", "m", "omp/1")).toBe(null)
  } finally {
    globalThis.fetch = original
  }
})

// ---- 签到相关 ----------------------------------------------------------

test("令牌输入支持裸 token 和 JSON 块", () => {
  expect(parseTokenInput("jwt-abc")).toEqual({ accessToken: "jwt-abc", refreshToken: "" })
  expect(parseTokenInput("")).toEqual({ accessToken: "", refreshToken: "" })
  expect(parseTokenInput('{"access_token":"a","refresh_token":"r"}')).toEqual({
    accessToken: "a",
    refreshToken: "r",
  })
  // 坏掉的 JSON 当作裸 token
  expect(parseTokenInput("{oops").accessToken).toBe("{oops")
})

test("面板地址由网关地址推出来", () => {
  expect(panelBaseFrom("https://api.xingchiapi.com/v1")).toBe("https://api.xingchiapi.com")
  expect(panelBaseFrom("https://api.xingchiapi.com/v1/")).toBe("https://api.xingchiapi.com")
  expect(panelBaseFrom("https://api.xingchiapi.com")).toBe("https://api.xingchiapi.com")
  expect(panelUrl("https://api.xingchiapi.com", "/user/checkin")).toBe(
    "https://api.xingchiapi.com/api/v1/user/checkin",
  )
})

test("分页容器都能摊平成列表", () => {
  expect(extractList([{ id: 1 }])).toEqual([{ id: 1 }])
  expect(extractList({ items: [{ id: 2 }] })).toEqual([{ id: 2 }])
  expect(extractList({ list: [{ id: 3 }] })).toEqual([{ id: 3 }])
  expect(extractList({ data: [{ id: 4 }] })).toEqual([{ id: 4 }])
  expect(extractList(null)).toEqual([])
  expect(extractList(undefined)).toEqual([])
})

test("签到状态分类：未开启 / 已签 / 可签", () => {
  expect(classifyCheckin({ enabled: false }).outcome).toBe("inactive")
  expect(classifyCheckin({ enabled: true, claimed_today: true, total_count: 3 }).outcome).toBe("done")
  expect(classifyCheckin({ enabled: true, claimed_today: true, total_count: 3 }).streak).toBe(3)

  const claim = classifyCheckin({ enabled: true, claimed_today: false, total_count: 0 }, 300)
  expect(claim.outcome).toBe("claimed")
  expect(claim.credit).toBe(300)
})

// ---- 转盘抽奖 + 盲盒 ---------------------------------------------------
//
// 抽奖由 usage 钩子（magpie 每 3 分钟轮询）驱动，每次只做一个动作，
// 间隔由落盘时间戳控制。签到本身不再抽奖。

const { stepLottery, lotteryMessage, tickLottery } = _internal

function mockPanel(handler) {
  return async (url, init) => {
    const u = new URL(String(url))
    const path = u.pathname.replace(/^\/api\/v1/, "")
    const body = init?.body ? JSON.parse(init.body) : undefined
    return handler({ path, method: init?.method ?? "GET", body })
  }
}

test("stepLottery：有盒先开盒，一次只开一个", async () => {
  const original = globalThis.fetch
  try {
    let boxes = 2
    let draws = 0
    const hits = []
    globalThis.fetch = mockPanel(({ path }) => {
      hits.push(path)
      if (path === "/lottery") return Response.json({ code: 0, data: { enabled: true, available_tickets: 5, available_blind_boxes: boxes } })
      if (path === "/lottery/blind-box") return Response.json({ code: 0, data: { enabled: true, available: boxes } })
      if (path === "/lottery/blind-box/open") {
        boxes--
        return Response.json({ code: 0, data: { prize_kind: "dedicated", prize_amount: 500, available: boxes } })
      }
      if (path === "/lottery/draw") { draws++; return Response.json({ code: 0, data: {} }) }
      return Response.json({ code: 1 }, { status: 400 })
    })
    const r = await stepLottery("https://api.xingchiapi.com", "tok", "opencode/1.19.6")
    expect(r.action).toBe("box")
    expect(r.boxDedicated).toBe(500)
    expect(r.boxesLeft).toBe(1)
    expect(draws).toBe(0) // 这轮没抽转盘
    expect(hits.filter((p) => p === "/lottery/blind-box/open").length).toBe(1) // 只开一个
  } finally {
    globalThis.fetch = original
  }
})

test("stepLottery：没盒时抽一次转盘", async () => {
  const original = globalThis.fetch
  try {
    let draws = 0
    globalThis.fetch = mockPanel(({ path }) => {
      if (path === "/lottery") return Response.json({ code: 0, data: { enabled: true, available_tickets: 3, available_blind_boxes: 0 } })
      if (path === "/lottery/draw") {
        draws++
        return Response.json({ code: 0, data: { prize_kind: "balance", prize_amount: 100, available_tickets: 2, available_blind_boxes: 0 } })
      }
      return Response.json({ code: 1 }, { status: 400 })
    })
    const r = await stepLottery("https://api.xingchiapi.com", "tok", "opencode/1.19.6")
    expect(r.action).toBe("draw")
    expect(r.balance).toBe(100)
    expect(r.ticketsLeft).toBe(2)
    expect(draws).toBe(1) // 一次只抽一个
    expect(lotteryMessage(r)).toContain("100")
  } finally {
    globalThis.fetch = original
  }
})

test("stepLottery：抽到盲盒次数+1", async () => {
  const original = globalThis.fetch
  try {
    globalThis.fetch = mockPanel(({ path }) => {
      if (path === "/lottery") return Response.json({ code: 0, data: { enabled: true, available_tickets: 1, available_blind_boxes: 0 } })
      if (path === "/lottery/draw") return Response.json({ code: 0, data: { prize_kind: "blind_box", prize_amount: 0, available_tickets: 0, available_blind_boxes: 1 } })
      return Response.json({ code: 1 }, { status: 400 })
    })
    const r = await stepLottery("https://api.xingchiapi.com", "tok", "opencode/1.19.6")
    expect(r.action).toBe("draw")
    expect(r.blindTicket).toBe(1)
    expect(r.boxesLeft).toBe(1)
    expect(lotteryMessage(r)).toContain("盲盒")
  } finally {
    globalThis.fetch = original
  }
})

test("stepLottery：没有次数时不发任何动作请求", async () => {
  const original = globalThis.fetch
  try {
    const hits = []
    globalThis.fetch = mockPanel(({ path }) => {
      hits.push(path)
      return Response.json({ code: 0, data: { enabled: true, available_tickets: 0, available_blind_boxes: 0 } })
    })
    const r = await stepLottery("https://api.xingchiapi.com", "tok", "opencode/1.19.6")
    expect(r.action).toBe("")
    expect(hits).toEqual(["/lottery"])
    expect(lotteryMessage(r)).toBe("")
  } finally {
    globalThis.fetch = original
  }
})

test("stepLottery：活动未开启返回 enabled=false", async () => {
  const original = globalThis.fetch
  try {
    globalThis.fetch = mockPanel(() => Response.json({ code: 0, data: { enabled: false } }))
    const r = await stepLottery("https://api.xingchiapi.com", "tok", "opencode/1.19.6")
    expect(r.enabled).toBe(false)
    expect(r.action).toBe("")
    expect(lotteryMessage(r)).toBe("")
  } finally {
    globalThis.fetch = original
  }
})

test("stepLottery：LOTTERY_NO_TICKET 不报错", async () => {
  const original = globalThis.fetch
  try {
    globalThis.fetch = mockPanel(({ path }) => {
      if (path === "/lottery") return Response.json({ code: 0, data: { enabled: true, available_tickets: 5, available_blind_boxes: 0 } })
      if (path === "/lottery/draw") return Response.json({ code: 1, reason: "LOTTERY_NO_TICKET", message: "没有次数" }, { status: 400 })
      return Response.json({ code: 1 }, { status: 400 })
    })
    const r = await stepLottery("https://api.xingchiapi.com", "tok", "opencode/1.19.6")
    expect(r.action).toBe("")
    expect(r.errors).toEqual([])
  } finally {
    globalThis.fetch = original
  }
})

test("stepLottery：daily_limit 到达后不抽", async () => {
  const original = globalThis.fetch
  try {
    let draws = 0
    globalThis.fetch = mockPanel(({ path }) => {
      if (path === "/lottery") return Response.json({ code: 0, data: { enabled: true, available_tickets: 10, available_blind_boxes: 0, daily_limit: 2, draws_today: 2 } })
      if (path === "/lottery/draw") { draws++; return Response.json({ code: 0, data: {} }) }
      return Response.json({ code: 1 }, { status: 400 })
    })
    const r = await stepLottery("https://api.xingchiapi.com", "tok", "opencode/1.19.6")
    expect(r.action).toBe("")
    expect(draws).toBe(0)
  } finally {
    globalThis.fetch = original
  }
})

test("tickLottery：没有新消费时只读状态，绝不抽奖", async () => {
  const original = globalThis.fetch
  try {
    const dir = await mkdtemp(join(tmpdir(), "xc-lottery-"))
    const paths = []
    globalThis.fetch = mockPanel(({ path }) => {
      paths.push(path)
      if (path === "/lottery") return Response.json({ code: 0, data: { enabled: true, available_tickets: 2, available_blind_boxes: 1, total_tickets: 5 } })
      return Response.json({ code: 1, message: "不该有动作 " + path }, { status: 400 })
    })
    await XingchiPlugin({ directory: dir, client: {} }, {})
    const auth = { type: "api", key: "sk-1", accountId: "a@b.com", metadata: { panelToken: "tok" } }
    const base = "https://api.xingchiapi.com"
    const ua = "opencode/1.19.6"
    // 消费没变（没传消费 → 视为"没有新消费"）：最多读一次状态卡片，绝不发抽奖动作。
    const win = await tickLottery(null, auth, base, ua, undefined)
    expect(paths).not.toContain("/lottery/draw")
    expect(paths).not.toContain("/lottery/blind-box/open")
    expect(win?.name).toBe("转盘抽奖")
    // 第二次：卡片有缓存，连 /lottery 都不再读了。
    const before = paths.length
    await tickLottery(null, auth, base, ua, undefined)
    expect(paths.length).toBe(before)
  } finally {
    globalThis.fetch = original
  }
})

test("tickLottery：消费增长才抽一次，之后没涨不再抽", async () => {
  const original = globalThis.fetch
  try {
    const dir = await mkdtemp(join(tmpdir(), "xc-lottery-"))
    let draws = 0
    const paths = []
    globalThis.fetch = mockPanel(({ path }) => {
      paths.push(path)
      if (path === "/lottery") return Response.json({ code: 0, data: { enabled: true, available_tickets: 3, available_blind_boxes: 0, total_tickets: 5 } })
      if (path === "/lottery/draw") {
        draws++
        return Response.json({ code: 0, data: { prize_kind: "balance", prize_amount: 20, available_tickets: 2, available_blind_boxes: 0 } })
      }
      return Response.json({ code: 1 }, { status: 400 })
    })
    await XingchiPlugin({ directory: dir, client: {} }, {})
    const auth = { type: "api", key: "sk-1", accountId: "a@b.com", metadata: { panelToken: "tok" } }
    const base = "https://api.xingchiapi.com"
    const ua = "opencode/1.19.6"
    // 首次：消费 500 → 抽一次（stepLottery 一次只抽一个，且返回 ticketsLeft=2 有剩票）
    await tickLottery(null, auth, base, ua, 500)
    expect(draws).toBe(1)
    // 消费没变：不会因为"还剩 2 张票"就继续抽吗？——有剩票时会继续清，但冷却内不动作。
    const before = paths.length
    await tickLottery(null, auth, base, ua, 500)
    // 冷却内（<3 分钟）不发动作
    expect(paths.slice(before).some((p) => p === "/lottery/draw")).toBe(false)
  } finally {
    globalThis.fetch = original
  }
})

test("tickLottery：不同账号各自独立判断消费与节流", async () => {
  const original = globalThis.fetch
  try {
    const dir = await mkdtemp(join(tmpdir(), "xc-lottery-"))
    let draws = 0
    globalThis.fetch = mockPanel(({ path }) => {
      if (path === "/lottery") return Response.json({ code: 0, data: { enabled: true, available_tickets: 5, available_blind_boxes: 0 } })
      if (path === "/lottery/draw") { draws++; return Response.json({ code: 0, data: { prize_kind: "balance", prize_amount: 20, available_tickets: 0 } }) }
      return Response.json({ code: 1 }, { status: 400 })
    })
    await XingchiPlugin({ directory: dir, client: {} }, {})
    const base = "https://api.xingchiapi.com"
    const ua = "opencode/1.19.6"
    await tickLottery(null, { type: "api", key: "k1", accountId: "a@b.com", metadata: { panelToken: "t" } }, base, ua, 500)
    await tickLottery(null, { type: "api", key: "k2", accountId: "c@d.com", metadata: { panelToken: "t" } }, base, ua, 500)
    // 两个不同账号各自都该抽一次
    expect(draws).toBe(2)
  } finally {
    globalThis.fetch = original
  }
})

test("tickLottery：消费增长但面板还没计入时，留重试", async () => {
  const original = globalThis.fetch
  try {
    const dir = await mkdtemp(join(tmpdir(), "xc-lottery-"))
    let draws = 0
    let tickets = 0 // 面板暂时还没发新票
    globalThis.fetch = mockPanel(({ path }) => {
      if (path === "/lottery") return Response.json({ code: 0, data: { enabled: true, available_tickets: tickets, available_blind_boxes: 0 } })
      if (path === "/lottery/draw") { draws++; return Response.json({ code: 0, data: { prize_kind: "balance", prize_amount: 20, available_tickets: 0 } }) }
      return Response.json({ code: 1 }, { status: 400 })
    })
    await XingchiPlugin({ directory: dir, client: {} }, {})
    const auth = { type: "api", key: "sk-1", accountId: "a@b.com", metadata: { panelToken: "tok" } }
    const base = "https://api.xingchiapi.com"
    const ua = "opencode/1.19.6"
    await tickLottery(null, auth, base, ua, 500)
    // 没票 → 没抽，但这次消费还没被"确认"，下轮应继续尝试（不是一次性推进 spent）
    expect(draws).toBe(0)
    // 直接读落盘的 gate，确认 spent 没被推进（留着重试）
    const gate = JSON.parse(await readFile(join(dir, "xingchi-lottery-gate.json"), "utf8"))
    const entry = gate["a@b.com"]
    expect(entry.retries).toBeGreaterThanOrEqual(1)
    expect(entry.spent).toBeUndefined()
  } finally {
    globalThis.fetch = original
  }
})

test("tickLottery：已确认有剩余票时用 3 分钟短间隔清空，不卡 2 小时", async () => {
  const original = globalThis.fetch
  try {
    const dir = await mkdtemp(join(tmpdir(), "xc-lottery-"))
    let draws = 0
    let tickets = 3
    globalThis.fetch = mockPanel(({ path }) => {
      if (path === "/lottery") return Response.json({ code: 0, data: { enabled: true, available_tickets: tickets, available_blind_boxes: 0 } })
      if (path === "/lottery/draw") {
        draws++
        tickets--
        return Response.json({ code: 0, data: { prize_kind: "balance", prize_amount: 20, available_tickets: tickets } })
      }
      return Response.json({ code: 1 }, { status: 400 })
    })
    await XingchiPlugin({ directory: dir, client: {} }, {})
    const auth = { type: "api", key: "sk-1", accountId: "a@b.com", metadata: { panelToken: "tok" } }
    const base = "https://api.xingchiapi.com"
    const ua = "opencode/1.19.6"
    // 首轮消费驱动：抽一次，剩 2 票
    await tickLottery(null, auth, base, ua, 500)
    expect(draws).toBe(1)
    // 模拟时间流逝：把落盘的时间戳往前拨 4 分钟（>3 分钟待办间隔，但 <2 小时消费间隔）
    const path = join(dir, "xingchi-lottery-gate.json")
    const gate = JSON.parse(await readFile(path, "utf8"))
    gate["a@b.com"].at = Date.now() - 4 * 60 * 1000
    gate["a@b.com"].tickets = 2
    await writeFile(path, JSON.stringify(gate))
    // 清掉模块内缓存，强制从磁盘重读改过的时间戳
    _internal.resetLotteryGateCache()
    await tickLottery(null, auth, base, ua, 500)
    // 有剩票 → 用 3 分钟间隔，4 分钟后应该已经清了一张
    expect(draws).toBe(2)
  } finally {
    globalThis.fetch = original
  }
})

test("checkin 不再抽奖（抽奖改由 usage 钩子驱动）", async () => {
  const original = globalThis.fetch
  try {
    const paths = []
    globalThis.fetch = mockPanel(({ path, method }) => {
      paths.push(`${method} ${path}`)
      if (path === "/user/checkin" && method === "GET") {
        return Response.json({ code: 0, data: { enabled: true, claimed_today: false, amount: 300, total_count: 3 } })
      }
      if (path === "/user/checkin" && method === "POST") {
        return Response.json({ code: 0, data: { amount: 300, status: { total_count: 4 } } })
      }
      return Response.json({ code: 1, message: "unexpected " + path }, { status: 400 })
    })
    const plugin = await XingchiPlugin({ client: {} }, {})
    const auth = { type: "api", key: "sk-1", metadata: { panelToken: "panel-tok" } }
    const res = await plugin.auth.checkin(async () => auth)
    expect(res.outcome).toBe("claimed")
    expect(res.message).not.toContain("转盘")
    expect(paths.some((p) => p.includes("/lottery"))).toBe(false)
  } finally {
    globalThis.fetch = original
  }
})

test("refreshPanelSession 换新令牌", async () => {
  const original = globalThis.fetch
  try {
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({ code: 0, message: "success", data: { access_token: "new", refresh_token: "r2", expires_in: 3600 } }),
        { status: 200 },
      )
    const renewed = await refreshPanelSession("https://api.xingchiapi.com", "r1", "omp/1")
    expect(renewed.accessToken).toBe("new")
    expect(renewed.refreshToken).toBe("r2")
    expect(renewed.expiresAt).toBeGreaterThan(Date.now())

    // 没有 refresh_token：直接判死（无法续期）
    const none = await refreshPanelSession("https://api.xingchiapi.com", "", "omp/1")
    expect(none).toEqual({ dead: true, reason: "NO_REFRESH_TOKEN" })

    // 服务端明确判死（401 REFRESH_TOKEN_INVALID）→ dead
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ code: 401, message: "invalid refresh token", reason: "REFRESH_TOKEN_INVALID" }), { status: 401 })
    const dead = await refreshPanelSession("https://api.xingchiapi.com", "r1", "omp/1")
    expect(dead).toEqual({ dead: true, reason: "REFRESH_TOKEN_INVALID" })

    // 5xx 临时故障 → null（不判死，可再试）
    globalThis.fetch = async () => new Response(JSON.stringify({ code: 500, message: "boom" }), { status: 500 })
    expect(await refreshPanelSession("https://api.xingchiapi.com", "r1", "omp/1")).toBe(null)

    // 网络异常 → null（不判死）
    globalThis.fetch = async () => { throw new Error("ECONNRESET") }
    expect(await refreshPanelSession("https://api.xingchiapi.com", "r1", "omp/1")).toBe(null)
  } finally {
    globalThis.fetch = original
  }
})

test("resolvePanelApiKey 优先挑现有 key，没有就新建", async () => {
  const original = globalThis.fetch
  try {
    const calls = []
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), method: init?.method ?? "GET" })
      if (init?.method === "POST") {
        return new Response(JSON.stringify({ code: 0, data: { key: "sk-new" } }), { status: 200 })
      }
      // 绑好了分组的现有 key（没分组的不能用，网关会回 403）
      return new Response(
        JSON.stringify({ code: 0, data: { items: [{ key: "sk-old", status: "active", group_id: 3 }] } }),
        { status: 200 },
      )
    }
    expect(await resolvePanelApiKey("https://api.xingchiapi.com", "tok", "omp/1")).toBe("sk-old")
    expect(calls).toHaveLength(1)

    // 列表为空 → 新建一把（先问一次可用分组）
    globalThis.fetch = async (url, init) => {
      const u = String(url)
      if (u.endsWith("/groups/available")) {
        return new Response(JSON.stringify({ code: 0, data: [{ id: 3, status: "active" }] }), { status: 200 })
      }
      if (init?.method === "POST") {
        return new Response(JSON.stringify({ code: 0, data: { key: "sk-new" } }), { status: 200 })
      }
      return new Response(JSON.stringify({ code: 0, data: { items: [] } }), { status: 200 })
    }
    expect(await resolvePanelApiKey("https://api.xingchiapi.com", "tok", "omp/1")).toBe("sk-new")
  } finally {
    globalThis.fetch = original
  }
})

test("checkin 钩子：没有网页令牌 → ineligible", async () => {
  const plugin = await XingchiPlugin({}, {})
  const result = await plugin.auth.checkin(async () => ({ type: "api", key: "sk-x" }))
  expect(result.outcome).toBe("ineligible")
})

test("checkin 钩子：领取成功", async () => {
  const original = globalThis.fetch
  try {
    globalThis.fetch = async (url, init) => {
      const method = init?.method ?? "GET"
      if (method === "POST") {
        return new Response(
          JSON.stringify({ code: 0, data: { status: { total_count: 2 }, amount: 300 } }),
          { status: 200 },
        )
      }
      return new Response(
        JSON.stringify({
          code: 0,
          data: { enabled: true, claimed_today: false, amount: 300, total_count: 1, total_amount: 300 },
        }),
        { status: 200 },
      )
    }
    const plugin = await XingchiPlugin({}, {})
    const result = await plugin.auth.checkin(async () => ({
      type: "api",
      key: "sk-x",
      metadata: { accessToken: "jwt" },
    }))
    expect(result.outcome).toBe("claimed")
    expect(result.credit).toBe(300)
    expect(result.streak).toBe(2)
  } finally {
    globalThis.fetch = original
  }
})

test("checkin 钩子：今天已签 → done", async () => {
  const original = globalThis.fetch
  try {
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          code: 0,
          data: { enabled: true, claimed_today: true, amount: 300, total_count: 7, total_amount: 2100 },
        }),
        { status: 200 },
      )
    const plugin = await XingchiPlugin({}, {})
    const result = await plugin.auth.checkin(async () => ({
      type: "api",
      key: "sk-x",
      metadata: { accessToken: "jwt" },
    }))
    expect(result.outcome).toBe("done")
    expect(result.streak).toBe(7)
  } finally {
    globalThis.fetch = original
  }
})

test("checkin 钩子：重复领取 → done", async () => {
  const original = globalThis.fetch
  try {
    globalThis.fetch = async (url, init) => {
      if ((init?.method ?? "GET") === "POST") {
        return new Response(
          JSON.stringify({ code: 409, message: "already claimed", reason: "CHECKIN_ALREADY_CLAIMED" }),
          { status: 409 },
        )
      }
      return new Response(
        JSON.stringify({ code: 0, data: { enabled: true, claimed_today: false, amount: 300 } }),
        { status: 200 },
      )
    }
    const plugin = await XingchiPlugin({}, {})
    const result = await plugin.auth.checkin(async () => ({
      type: "api",
      key: "sk-x",
      metadata: { accessToken: "jwt" },
    }))
    expect(result.outcome).toBe("done")
  } finally {
    globalThis.fetch = original
  }
})

test("checkin 钩子：会话过期且无法续期 → failed", async () => {
  const original = globalThis.fetch
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({ code: 401, message: "unauthorized" }), { status: 401 })
    const plugin = await XingchiPlugin({}, {})
    const result = await plugin.auth.checkin(async () => ({
      type: "api",
      key: "sk-x",
      metadata: { accessToken: "jwt", refreshToken: "" },
    }))
    expect(result.outcome).toBe("failed")
    expect(result.message).toContain("会话已过期")
  } finally {
    globalThis.fetch = original
  }
})

test("checkin 钩子：会话过期时用 refresh_token 换新的再签", async () => {
  const original = globalThis.fetch
  try {
    const seen = []
    let refreshed = false
    globalThis.fetch = async (url, init) => {
      const u = String(url)
      seen.push(u)
      if (u.endsWith("/auth/refresh")) {
        refreshed = true
        return new Response(
          JSON.stringify({ code: 0, data: { access_token: "jwt2", refresh_token: "r2", expires_in: 3600 } }),
          { status: 200 },
        )
      }
      if ((init?.method ?? "GET") === "POST") {
        return new Response(JSON.stringify({ code: 0, data: { amount: 300, status: { total_count: 2 } } }), {
          status: 200,
        })
      }
      // 换令牌之前一律 401，换过之后才放行
      if (!refreshed) {
        return new Response(JSON.stringify({ code: 401, message: "unauthorized" }), { status: 401 })
      }
      return new Response(
        JSON.stringify({ code: 0, data: { enabled: true, claimed_today: false, amount: 300 } }),
        { status: 200 },
      )
    }
    const plugin = await XingchiPlugin({}, {})
    const result = await plugin.auth.checkin(async () => ({
      type: "api",
      key: "sk-x",
      metadata: { accessToken: "jwt", refreshToken: "r1" },
    }))
    expect(result.outcome).toBe("claimed")
    expect(seen.some((u) => u.endsWith("/auth/refresh"))).toBe(true)
  } finally {
    globalThis.fetch = original
  }
})

// ---- 浏览器登录与多账号 ------------------------------------------------

test("三种登录形态的凭据都能读出来", () => {
  // api 型：只粘了 API key
  const apiOnly = { type: "api", key: "sk-1" }
  expect(apiKeyOf(apiOnly)).toBe("sk-1")
  expect(panelTokenOf(apiOnly)).toBe("")
  expect(refreshTokenOf(apiOnly)).toBe("")

  // api 型：粘了面板令牌
  const pasted = {
    type: "api",
    key: "sk-2",
    accountId: "a@example.com",
    metadata: { accessToken: "jwt-2", refreshToken: "r-2" },
  }
  expect(apiKeyOf(pasted)).toBe("sk-2")
  expect(panelTokenOf(pasted)).toBe("jwt-2")
  expect(refreshTokenOf(pasted)).toBe("r-2")
  expect(emailOf(pasted)).toBe("a@example.com")

  // oauth 型：浏览器登录，access 是网关 key，panelToken 是面板令牌
  const browser = {
    type: "oauth",
    access: "sk-3",
    refresh: "r-3",
    panelToken: "jwt-3",
    accountId: "b@example.com",
  }
  expect(apiKeyOf(browser)).toBe("sk-3")
  expect(panelTokenOf(browser)).toBe("jwt-3")
  expect(refreshTokenOf(browser)).toBe("r-3")
  expect(emailOf(browser)).toBe("b@example.com")
})

test("浏览器参数带独立 profile 与调试端口", () => {
  const args = browserArgs("/tmp/profile", 9333, "https://xingchiapi.com/login")
  expect(args).toContain("--user-data-dir=/tmp/profile")
  expect(args).toContain("--remote-debugging-port=9333")
  expect(args).toContain("--remote-debugging-address=127.0.0.1")
  expect(args[args.length - 1]).toBe("https://xingchiapi.com/login")
})

test("profile 目录按平台落到 magpie 目录下", () => {
  const win = browserProfileDir({ LOCALAPPDATA: "C:\\Users\\x\\AppData\\Local" }, "win32")
  expect(win).toContain("magpie")
  expect(win).toContain("xingchi-browser")
  const linux = browserProfileDir({ HOME: "/home/x", XDG_CONFIG_HOME: "/home/x/.config" }, "linux")
  expect(linux).toBe(join("/home/x/.config", "magpie", "xingchi-browser"))
  // 环境变量优先
  expect(browserProfileDir({ XINGCHI_PROFILE: "/custom" }, "linux")).toBe("/custom")
})

test("找不到浏览器时给出空串（交给上层报错）", () => {
  expect(findBrowser("linux", {})).toBe("")
})

test("轮询到 localStorage 里的面板会话", async () => {
  let calls = 0
  const evaluate = async () => {
    calls++
    if (calls < 2) return { access: null, refresh: null, user: null }
    return {
      access: "jwt-9",
      refresh: "r-9",
      user: JSON.stringify({ email: "c@example.com" }),
      expiresAt: "1893456000000",
    }
  }
  const found = await waitForBrowserSession(evaluate, 5000, { pollMs: 1 })
  expect(found.accessToken).toBe("jwt-9")
  expect(found.refreshToken).toBe("r-9")
  expect(found.email).toBe("c@example.com")
  expect(found.expiresAt).toBe(1893456000000)
})

test("轮询超时返回 null", async () => {
  const evaluate = async () => ({ access: null, refresh: null, user: null })
  expect(await waitForBrowserSession(evaluate, 30, { pollMs: 1 })).toBe(null)
})

test("auth 钩子声明 keepAlive:false（关闭后台静默续期，防一次性令牌丢失）", async () => {
  const plugin = await XingchiPlugin({}, {})
  expect(plugin.auth.keepAlive).toBe(false)
})

test("auth.refresh 钩子用 refresh_token 换新会话", async () => {
  const original = globalThis.fetch
  try {
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({ code: 0, data: { access_token: "jwt-new", refresh_token: "r-new", expires_in: 3600 } }),
        { status: 200 },
      )
    const plugin = await XingchiPlugin({}, {})
    const renewed = await plugin.auth.refresh({
      type: "oauth",
      access: "sk-3",
      refresh: "r-3",
      panelToken: "jwt-3",
    })
    expect(renewed.access).toBe("sk-3")
    expect(renewed.refresh).toBe("r-new")
    expect(renewed.panelToken).toBe("jwt-new")
    expect(renewed.expires).toBeGreaterThan(Date.now())

    // 没有 refresh_token → 无法自动续期，标记账号失效（抛 signIn=expired），
    // 免得 magpie 每天静默重试。
    let thrown
    try { await plugin.auth.refresh({ type: "oauth", access: "sk-3" }) } catch (e) { thrown = e }
    expect(thrown?.signIn).toBe("expired")
  } finally {
    globalThis.fetch = original
  }
})

test("checkin 钩子也认 oauth 型账号", async () => {
  const original = globalThis.fetch
  try {
    globalThis.fetch = async (url, init) => {
      if ((init?.method ?? "GET") === "POST") {
        return new Response(JSON.stringify({ code: 0, data: { amount: 300, status: { total_count: 5 } } }), {
          status: 200,
        })
      }
      return new Response(
        JSON.stringify({ code: 0, data: { enabled: true, claimed_today: false, amount: 300 } }),
        { status: 200 },
      )
    }
    const plugin = await XingchiPlugin({}, {})
    const result = await plugin.auth.checkin(async () => ({
      type: "oauth",
      access: "sk-3",
      refresh: "r-3",
      panelToken: "jwt-3",
      accountId: "c@example.com",
    }))
    expect(result.outcome).toBe("claimed")
    expect(result.credit).toBe(300)
    expect(result.streak).toBe(5)
  } finally {
    globalThis.fetch = original
  }
})

test("三种登录方式都在 methods 里", async () => {
  const plugin = await XingchiPlugin({}, {})
  const labels = plugin.auth.methods.map((m) => m.label)
  expect(labels.length).toBe(3)
  expect(labels[0]).toContain("浏览器登录")
  expect(plugin.auth.methods[0].type).toBe("oauth")
  expect(plugin.auth.methods[0].authorize).toBeDefined()
  // 浏览器登录没有 prompts（自己开浏览器），另外两种有
  expect(plugin.auth.methods[0].prompts).toBeUndefined()
})


test("新建 key 必须带分组：没分组的 key 要先补上", async () => {
  const original = globalThis.fetch
  try {
    const calls = []
    globalThis.fetch = async (url, init) => {
      const u = String(url)
      const method = init?.method ?? "GET"
      calls.push(method + " " + u)
      if (u.endsWith("/groups/available")) {
        return new Response(
          JSON.stringify({ code: 0, data: [{ id: 3, name: "GPT公益", status: "active" }] }),
          { status: 200 },
        )
      }
      if (u.endsWith("/keys/47165")) {
        return new Response(JSON.stringify({ code: 0, data: { id: 47165, key: "sk-fixed", group_id: 3 } }), {
          status: 200,
        })
      }
      if (u.endsWith("/keys")) {
        // 列表里只有一把没分组的（插件之前建的）
        return new Response(
          JSON.stringify({ code: 0, data: { items: [{ id: 47165, name: "magpie", status: "active", group_id: null, key: "sk-old" }] } }),
          { status: 200 },
        )
      }
      return new Response("{}", { status: 200 })
    }
    const key = await resolvePanelApiKey("https://api.xingchiapi.com", "tok", "omp/1")
    expect(key).toBe("sk-fixed")
    // 是 PUT 补分组，不是新建
    expect(calls.some((c) => c.startsWith("PUT") && c.includes("/keys/47165"))).toBe(true)
    expect(calls.some((c) => c.startsWith("POST") && c.endsWith("/keys"))).toBe(false)
  } finally {
    globalThis.fetch = original
  }
})

test("新建 key 时带上 group_id", async () => {
  const original = globalThis.fetch
  try {
    let body = null
    globalThis.fetch = async (url, init) => {
      const u = String(url)
      if (u.endsWith("/groups/available")) {
        return new Response(
          JSON.stringify({ code: 0, data: [{ id: 7, name: "GPT公益", status: "active" }] }),
          { status: 200 },
        )
      }
      if (u.endsWith("/keys")) {
        if ((init?.method ?? "GET") === "POST") {
          body = JSON.parse(String(init.body))
          return new Response(JSON.stringify({ code: 0, data: { key: "sk-new", group_id: 7 } }), { status: 200 })
        }
        return new Response(JSON.stringify({ code: 0, data: { items: [] } }), { status: 200 })
      }
      return new Response("{}", { status: 200 })
    }
    const key = await resolvePanelApiKey("https://api.xingchiapi.com", "tok", "omp/1")
    expect(key).toBe("sk-new")
    expect(body.group_id).toBe(7)
  } finally {
    globalThis.fetch = original
  }
})

test("已有绑好分组的 key 直接用，不新建", async () => {
  const original = globalThis.fetch
  try {
    const calls = []
    globalThis.fetch = async (url, init) => {
      calls.push(String(url))
      if (String(url).endsWith("/keys")) {
        return new Response(
          JSON.stringify({ code: 0, data: { items: [{ id: 1, name: "mine", status: "active", group_id: 3, key: "sk-good" }] } }),
          { status: 200 },
        )
      }
      return new Response("{}", { status: 200 })
    }
    expect(await resolvePanelApiKey("https://api.xingchiapi.com", "tok", "omp/1")).toBe("sk-good")
    expect(calls.some((c) => c.includes("/groups/available"))).toBe(false)
  } finally {
    globalThis.fetch = original
  }
})

test("resolveGroupId 取第一个可用分组", async () => {
  const original = globalThis.fetch
  try {
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          code: 0,
          data: [
            { id: 3, name: "GPT公益", status: "active" },
            { id: 4, name: "Astra-专属余额", status: "active" },
          ],
        }),
        { status: 200 },
      )
    expect(await resolveGroupId("https://api.xingchiapi.com", "tok", "omp/1")).toBe(3)
  } finally {
    globalThis.fetch = original
  }
})


test("usage 钩子认新版 /v1/usage：顶层余额 + 余额窗口 + 今日消费", async () => {
  const original = globalThis.fetch
  try {
    globalThis.fetch = async (url) => {
      const u = String(url)
      if (u.endsWith("/v1/usage")) {
        return new Response(
          JSON.stringify({
            balance: 297.45,
            remaining: 297.45,
            unit: "USD",
            mode: "unrestricted",
            planName: "钱包余额",
            usage: {
              today: { actual_cost: 5.1, requests: 98, total_tokens: 2330799 },
              total: { actual_cost: 42.5 },
            },
          }),
          { status: 200 },
        )
      }
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            enabled: true,
            claimed_today: true,
            amount: 300,
            total_count: 1,
            next_claim_at: "2026-11-21T00:00:00+08:00",
          },
        }),
        { status: 200 },
      )
    }
    const plugin = await XingchiPlugin({}, {})
    const usage = await plugin.auth.usage(async () => ({
      type: "api",
      key: "sk-x",
      metadata: { accessToken: "jwt" },
    }))
    expect(usage.plan).toBe("钱包余额")
    // 顶层余额：magpie 记进 balance-history.json，账号卡片据此画走势图
    expect(usage.balance).toBe("297.45 USD")
    // 额度窗口：已用=累计消费，总量=余额+累计消费，剩余正好是余额
    const quota = usage.windows.find((w) => w.name === "额度")
    expect(quota.amount).toBe(42.5)
    expect(quota.limit).toBe(339.95)
    expect(quota.unit).toBe("USD")
    expect(quota.display).toContain("42.50 / 339.95 USD")
    // 窗口的剩余 = 余额，magpie 画出的曲线就是余额走势
    expect(quota.limit - quota.amount).toBe(297.45)
    const today = usage.windows.find((w) => w.name === "今日消费")
    expect(today.display).toContain("5.10 USD")
    expect(today.display).toContain("98 次请求")
    const checkin = usage.windows.find((w) => w.name === "每日签到")
    expect(checkin.display).toContain("今日已签到")
    expect(checkin.resetsAt).toBe("2026-11-21T00:00:00+08:00")
  } finally {
    globalThis.fetch = original
  }
})

test("账号用量卡片显示各自的专属额度", async () => {
  const original = globalThis.fetch
  try {
    globalThis.fetch = async (url, init = {}) => {
      const path = new URL(String(url)).pathname
      if (path.endsWith("/v1/usage")) {
        return Response.json({ balance: 20, remaining: 20, unit: "USD", usage: { today: {}, total: {} } })
      }
      if (path.endsWith("/user/checkin")) {
        return Response.json({ code: 0, data: { enabled: true, claimed_today: true } })
      }
      if (path.endsWith("/user/profile")) {
        const bearer = new Headers(init.headers).get("authorization")
        expect(["Bearer jwt-a", "Bearer jwt-b"]).toContain(bearer)
        return Response.json({ code: 0, data: { balance: 20, dedicated_balance: bearer === "Bearer jwt-a" ? 31 : 47 } })
      }
      throw new Error(`Unexpected URL: ${url}`)
    }

    const plugin = await XingchiPlugin({}, {})
    const authFor = (email, key, panelToken) => ({
      type: "oauth",
      access: key,
      panelToken,
      accountId: email,
    })
    const usageA = await plugin.auth.usage(async () => authFor("a@example.test", "sk-a", "jwt-a"))
    const usageB = await plugin.auth.usage(async () => authFor("b@example.test", "sk-b", "jwt-b"))

    expect(usageA.windows.find((window) => window.name === "专属额度")).toMatchObject({
      display: "31.00 额度",
      aside: true,
    })
    expect(usageB.windows.find((window) => window.name === "专属额度")).toMatchObject({
      display: "47.00 额度",
      aside: true,
    })
  } finally {
    globalThis.fetch = original
  }
})

test("专属额度超时仍能在宿主截止前返回普通余额和签到状态", async () => {
  const originalFetch = globalThis.fetch
  const originalTimeout = AbortSignal.timeout
  const deadlines = new WeakMap()
  let elapsed = 0
  let profileRequested = false
  try {
    AbortSignal.timeout = (ms) => {
      const { signal } = new AbortController()
      deadlines.set(signal, elapsed + ms)
      return signal
    }
    globalThis.fetch = async (url, init = {}) => {
      const path = new URL(String(url)).pathname
      if (path.endsWith("/v1/usage")) {
        elapsed += 14_000
        return Response.json({ balance: 20, remaining: 20, unit: "USD", usage: { today: {}, total: {} } })
      }
      if (path.endsWith("/user/checkin")) {
        return Response.json({ code: 0, data: { enabled: true, claimed_today: true } })
      }
      if (path.endsWith("/user/profile")) {
        profileRequested = true
        elapsed = deadlines.get(init.signal) ?? Infinity
        throw new DOMException("Profile timed out", "TimeoutError")
      }
      throw new Error(`Unexpected URL: ${url}`)
    }

    const plugin = await XingchiPlugin({}, {})
    const usage = await plugin.auth.usage(async () => ({
      type: "oauth", access: "sk-a", panelToken: "jwt-a",
    }))
    expect(profileRequested).toBe(true)
    expect(usage.balance).toBe("20.00 USD")
    expect(usage.windows.find((window) => window.name === "每日签到")?.display).toContain("今日已签到")
    expect(usage.windows.some((window) => window.name === "专属额度")).toBe(false)
    expect(elapsed).toBeLessThan(20_000)
  } finally {
    globalThis.fetch = originalFetch
    AbortSignal.timeout = originalTimeout
  }
})

test("读取专属额度遇到过期令牌时续期并保存到当前账号，同轮返回签到状态", async () => {
  const original = globalThis.fetch
  const saves = []
  try {
    globalThis.fetch = async (url, init = {}) => {
      const path = new URL(String(url)).pathname
      const bearer = new Headers(init.headers).get("authorization")
      if (path.endsWith("/v1/usage")) {
        return Response.json({ balance: 20, remaining: 20, unit: "USD", usage: { today: {}, total: {} } })
      }
      if (path.endsWith("/user/checkin")) {
        return bearer === "Bearer jwt-new"
          ? Response.json({ code: 0, data: { enabled: true, claimed_today: true } })
          : Response.json({ code: 401, message: "expired" }, { status: 401 })
      }
      if (path.endsWith("/user/profile")) {
        return bearer === "Bearer jwt-new"
          ? Response.json({ code: 0, data: { balance: 20, dedicated_balance: 88 } })
          : Response.json({ code: 401, message: "expired" }, { status: 401 })
      }
      if (path.endsWith("/auth/refresh")) {
        expect(JSON.parse(init.body)).toEqual({ refresh_token: "refresh-old" })
        return Response.json({ code: 0, data: { access_token: "jwt-new", refresh_token: "refresh-new", expires_in: 3600 } })
      }
      throw new Error(`Unexpected URL: ${url}`)
    }

    const plugin = await XingchiPlugin({ client: { auth: { set: async (value) => saves.push(value) } } }, {})
    const usage = await plugin.auth.usage(async () => ({
      type: "api",
      key: "sk-a",
      accountId: "a@example.test",
      metadata: { accessToken: "jwt-old", refreshToken: "refresh-old" },
    }))
    expect(usage.windows.find((window) => window.name === "专属额度").display).toBe("88.00 额度")
    expect(saves).toHaveLength(1)
    expect(saves[0].path.id).toBe("xingchi")
    expect(saves[0].body.metadata.accessToken).toBe("jwt-new")
    expect(saves[0].body.metadata.refreshToken).toBe("refresh-new")
    expect(usage.windows.find((window) => window.name === "每日签到")?.display).toContain("今日已签到")
  } finally {
    globalThis.fetch = original
  }
})

test("usage 钩子认旧版 quota 格式：给出已用/总量的额度窗口", async () => {
  const original = globalThis.fetch
  try {
    globalThis.fetch = async (url) => {
      if (String(url).endsWith("/v1/usage")) {
        return new Response(
          JSON.stringify({ quota: { limit: 100, used: 25, remaining: 75, unit: "USD" }, usage: {} }),
          { status: 200 },
        )
      }
      return new Response(JSON.stringify({ code: 0, data: { enabled: true, claimed_today: true } }), {
        status: 200,
      })
    }
    const plugin = await XingchiPlugin({}, {})
    const usage = await plugin.auth.usage(async () => ({ type: "api", key: "sk-x" }))
    const quota = usage.windows.find((w) => w.name === "额度")
    expect(quota.used).toBe(25)
    expect(quota.amount).toBe(25)
    expect(quota.limit).toBe(100)
    expect(quota.display).toContain("25.00 / 100.00 USD")
    expect(usage.balance).toBe("75.00 USD")
  } finally {
    globalThis.fetch = original
  }
})

test("usage：账号 key 所在分组被删时，换用可用分组的 key 读额度", async () => {
  const original = globalThis.fetch
  try {
    const seenAuth = []
    globalThis.fetch = async (url, init) => {
      const u = String(url)
      if (u.includes("/groups/available")) {
        return new Response(JSON.stringify({ code: 0, data: [
          { id: 3, name: "GPT公益", rate_multiplier: 0.5 },
          { id: 4, name: "Astra", rate_multiplier: 1 },
        ] }), { status: 200 })
      }
      if (u.endsWith("/v1/usage")) {
        const auth = String(init?.headers?.authorization ?? "")
        seenAuth.push(auth)
        // 死分组的 key 一律 403 GROUP_DELETED
        if (auth.includes("sk-g6-dead")) {
          return new Response(JSON.stringify({ code: "GROUP_DELETED", message: "API Key 所属分组已删除" }), { status: 403 })
        }
        return new Response(JSON.stringify({ balance: 669.67, remaining: 669.67, unit: "USD" }), { status: 200 })
      }
      // 面板 checkin/profile/lottery 一律当没开
      return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 })
    }
    const plugin = await XingchiPlugin({ client: { auth: { set: async () => {} } } }, {})
    const usage = await plugin.auth.usage(async () => ({
      type: "api",
      key: "sk-g6-dead",
      metadata: { accessToken: "jwt", primaryGroup: 6, groupKeys: { 3: "sk-g3", 4: "sk-g4", 6: "sk-g6-dead" } },
    }))
    // 第一次用死 key → 403，换 sk-g3 重试成功
    expect(seenAuth[0]).toContain("sk-g6-dead")
    expect(seenAuth.some((a) => a.includes("sk-g3"))).toBe(true)
    expect(usage.error).toBeUndefined()
    expect(usage.balance).toBe("669.67 USD")
  } finally {
    globalThis.fetch = original
  }
})

test("checkin 钩子回报下次可领时间", async () => {
  const original = globalThis.fetch
  try {
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          code: 0,
          data: {
            enabled: true,
            claimed_today: true,
            amount: 300,
            total_count: 1,
            next_claim_at: "2026-11-21T00:00:00+08:00",
          },
        }),
        { status: 200 },
      )
    const plugin = await XingchiPlugin({}, {})
    const result = await plugin.auth.checkin(async () => ({
      type: "api",
      key: "sk-x",
      metadata: { accessToken: "jwt" },
    }))
    expect(result.outcome).toBe("done")
    expect(result.until).toBe("2026-11-21T00:00:00+08:00")
    expect(result.streak).toBe(1)
  } finally {
    globalThis.fetch = original
  }
})


test("倍率标签与分组标记", () => {
  expect(rateLabel(0.5)).toBe("0.5x")
  expect(rateLabel(1)).toBe("1x")
  expect(rateLabel(0.25)).toBe("0.25x")
  const marked = modelInBody(JSON.stringify({ model: "gpt-6.1-sol-g4" }))
  expect(marked.group).toBe("4")
  expect(marked.raw).toBe("gpt-6.1-sol-g4")
  // 没标记就不是分组模型
  expect(modelInBody(JSON.stringify({ model: "gpt-6.1-sol" }))).toBe(null)
  expect(modelInBody("not json")).toBe(null)
  // 去掉标记
  expect(JSON.parse(stripModelMark(JSON.stringify({ model: "gpt-6.1-sol-g4" }), "gpt-6.1-sol-g4")).model).toBe(
    "gpt-6.1-sol",
  )
})

test("分组清单读出倍率", async () => {
  const original = globalThis.fetch
  try {
    globalThis.fetch = async (url) => {
      if (String(url).endsWith("/groups/available")) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: [
              { id: 3, name: "GPT公益", rate_multiplier: 0.5 },
              { id: 4, name: "Astra-专属余额", rate_multiplier: 1 },
            ],
          }),
          { status: 200 },
        )
      }
      return new Response(JSON.stringify({ code: 0, data: [] }), { status: 200 })
    }
    const groups = await listGroups("https://api.xingchiapi.com", "tok", "omp/1")
    expect(groups.length).toBe(2)
    expect(groups[0].id).toBe(3)
    expect(groups[0].rate).toBe(0.5)
    expect(groups[1].rate).toBe(1)
  } finally {
    globalThis.fetch = original
  }
})

test("每个分组配一把 key：优先复用已有，缺了才建", async () => {
  const original = globalThis.fetch
  try {
    const created = []
    globalThis.fetch = async (url, init) => {
      const u = String(url)
      if (u.includes("/groups/available")) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: [
              { id: 3, name: "A", rate_multiplier: 0.5 },
              { id: 4, name: "B", rate_multiplier: 1 },
            ],
          }),
          { status: 200 },
        )
      }
      if (u.includes("/keys")) {
        if (init?.method === "POST") {
          const body = JSON.parse(String(init.body))
          created.push(body)
          return new Response(
            JSON.stringify({ code: 0, data: { id: 99 + created.length, key: `sk-new-${body.group_id}`, group_id: body.group_id } }),
            { status: 200 },
          )
        }
        // 分页格式（listPanelKeys 要求 total/pages 一致）
        return new Response(
          JSON.stringify({ code: 0, data: { items: [
            { id: 1, name: "mine", status: "active", group_id: 3, key: "sk-old-3" },
          ], page: 1, page_size: 100, total: 1, pages: 1 } }),
          { status: 200 },
        )
      }
      return new Response("{}", { status: 200 })
    }
    const { groups, groupKeys } = await ensureGroupKeys("https://api.xingchiapi.com", "tok", "omp/1", "sk-old-3")
    expect(groups.length).toBe(2)
    // 分组 3 已有 key，复用
    expect(groupKeys["3"]).toBe("sk-old-3")
    // 分组 4 一把都没有，建一把
    expect(groupKeys["4"]).toBe("sk-new-4")
    expect(created.length).toBe(1)
    expect(created[0].group_id).toBe(4)
  } finally {
    globalThis.fetch = original
  }
})

test("刷新模型（collectGroupKeys）只复用已有 key，不建新 key", async () => {
  const original = globalThis.fetch
  try {
    const created = []
    globalThis.fetch = async (url, init) => {
      const u = String(url)
      if (u.includes("/groups/available")) {
        return new Response(
          JSON.stringify({ code: 0, data: [
            { id: 3, name: "A", rate_multiplier: 0.5 },
            { id: 4, name: "B", rate_multiplier: 1 },
          ] }),
          { status: 200 },
        )
      }
      if (u.includes("/keys")) {
        if (init?.method === "POST") { created.push(JSON.parse(String(init.body))); return new Response("{}", { status: 200 }) }
        return new Response(
          JSON.stringify({ code: 0, data: { items: [
            { id: 1, name: "mine", status: "active", group_id: 3, key: "sk-old-3" },
          ], page: 1, page_size: 100, total: 1, pages: 1 } }),
          { status: 200 },
        )
      }
      return new Response("{}", { status: 200 })
    }
    const { groupKeys } = await collectGroupKeys("https://api.xingchiapi.com", "tok", "omp/1", "sk-old-3")
    expect(groupKeys["3"]).toBe("sk-old-3")
    // 分组 4 没 key，刷新时不建
    expect(groupKeys["4"]).toBeUndefined()
    expect(created.length).toBe(0)
  } finally {
    globalThis.fetch = original
  }
})

test("groupKeysOf 兼容旧的数组格式（取第一把）", () => {
  const auth = { metadata: { groupKeys: { 3: "sk-one", 4: ["a", "b"] } } }
  const out = groupKeysOf(auth)
  expect(out["3"]).toBe("sk-one")
  expect(out["4"]).toBe("a")
})

test("primaryGroup 指向已删除分组时，models 自动重选可用分组", async () => {
  const original = globalThis.fetch
  try {
    let saved = null
    globalThis.fetch = async (url, init) => {
      const u = String(url)
      if (u.includes("/groups/available")) {
        // 分组 6 已被删除，只剩 3、4
        return new Response(JSON.stringify({ code: 0, data: [
          { id: 3, name: "GPT公益", rate_multiplier: 0.5 },
          { id: 4, name: "Astra", rate_multiplier: 1 },
        ] }), { status: 200 })
      }
      if (u.includes("/keys")) {
        return new Response(JSON.stringify({ code: 0, data: {
          items: [
            { id: 1, name: "g3", status: "active", group_id: 3, key: "sk-g3" },
            { id: 2, name: "g4", status: "active", group_id: 4, key: "sk-g4" },
          ],
          page: 1, page_size: 100, total: 2, pages: 1,
        } }), { status: 200 })
      }
      if (u.endsWith("/models")) {
        return new Response(JSON.stringify({ data: [{ id: "gpt-6.1-sol", display_name: "GPT-6.1 Sol" }] }), { status: 200 })
      }
      return new Response("{}", { status: 200 })
    }
    const plugin = await XingchiPlugin({ client: { auth: { set: async (arg) => { saved = arg } } } }, {})
    const models = await plugin.provider.models(
      { models: {} },
      { auth: {
        type: "api",
        key: "sk-g6-dead", // 账号自己的 key 挂在已删除的分组 6 上
        metadata: { accessToken: "jwt", primaryGroup: 6, groupKeys: { 3: "sk-g3", 4: "sk-g4", 6: "sk-g6-dead" } },
      } },
    )
    const ids = Object.keys(models)
    // 主分组应该是重选出来的（3 或 4），不能再有死分组 6
    expect(ids).toContain("gpt-6.1-sol") // 主分组无标记
    // 写回账号的 primaryGroup 不能再是 6
    expect(saved?.body?.metadata?.primaryGroup).not.toBe(6)
    expect([3, 4]).toContain(saved?.body?.metadata?.primaryGroup)
  } finally {
    globalThis.fetch = original
  }
})

test("模型清单合并全部分组，名字后面带倍率", async () => {
  const original = globalThis.fetch
  try {
    globalThis.fetch = async (url, init) => {
      const u = String(url)
      if (u.includes("/groups/available")) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: [
              { id: 3, name: "GPT公益", rate_multiplier: 0.5 },
              { id: 4, name: "Astra", rate_multiplier: 1 },
            ],
          }),
          { status: 200 },
        )
      }
      if (u.includes("/keys")) {
        if (init?.method === "POST") {
          const body = JSON.parse(String(init.body))
          return new Response(
            JSON.stringify({ code: 0, data: { id: 99, key: "sk-g" + body.group_id, group_id: body.group_id } }),
            { status: 200 },
          )
        }
        return new Response(
          JSON.stringify({ code: 0, data: {
            items: [
              { id: 1, name: "g3", status: "active", group_id: 3, key: "sk-g3" },
              { id: 2, name: "g4", status: "active", group_id: 4, key: "sk-g4" },
            ],
            page: 1, page_size: 100, total: 2, pages: 1,
          } }),
          { status: 200 },
        )
      }
      if (u.endsWith("/models")) {
        const key = init?.headers?.authorization ?? ""
        if (key.includes("sk-g3")) {
          return new Response(
            JSON.stringify({ data: [{ id: "gpt-6.1-sol", display_name: "GPT-6.1 Sol" }] }),
            { status: 200 },
          )
        }
        return new Response(
          JSON.stringify({
            data: [
              ...[
                "gpt-5.6",
                "gpt-5.6-sol",
                "gpt-5.6-terra",
                "gpt-5.6-luna",
                "gpt-6",
                "gpt-6-sol",
                "gpt-6-luna",
                "gpt-6-astra",
                "gpt-6.1-sol",
                "gpt-6.1-terra",
                "gpt-5.5",
                "gpt-5.4",
                "gpt-5.4-mini",
                "gpt-5.3-codex-spark",
                "codex-auto-review",
                "gpt-5.2",
              ].map((id) => ({ id, display_name: id })),
              { id: "gpt-image-1", display_name: "Image" },
            ],
          }),
          { status: 200 },
        )
      }
      return new Response("{}", { status: 200 })
    }
    const plugin = await XingchiPlugin({ client: { auth: { set: async () => {} } } }, {})
    const models = await plugin.provider.models(
      { models: {} },
      {
        auth: {
          type: "api",
          key: "sk-g3",
          metadata: { accessToken: "jwt", primaryGroup: 3, groupKeys: { 3: "sk-g3", 4: "sk-g4" } },
        },
      },
    )
    const ids = Object.keys(models)
    // 主分组保持原 id，其它分组带 -g<分组id> 标记
    expect(ids).toContain("gpt-6.1-sol")
    expect(ids).toContain("gpt-6.1-sol-g4")
    expect(ids).toContain("gpt-5.6-sol-g4")
    // 图片模型不列
    expect(ids.some((id) => id.startsWith("gpt-image"))).toBe(false)
    // 名字后面带倍率
    expect(models["gpt-6.1-sol"].name).toBe("GPT-6.1 Sol · 0.5x")
    expect(models["gpt-6.1-sol-g4"].name).toBe("GPT-6.1 Sol · 1x")
    expect(models["gpt-5.6-sol-g4"].name).toBe("GPT-5.6 Sol · 1x")
    // api.id 带着分组标记，loader 据此换 key
    expect(models["gpt-6.1-sol-g4"].api.id).toBe("gpt-6.1-sol-g4")
    expect(models["gpt-5.6-sol-g4"].rate).toBe(1)
    // 内部形状：推理能力在 capabilities 里，否则 magpie 当成"这模型不推理"
    expect(models["gpt-6.1-sol"].capabilities.reasoning).toBe(true)
    // 所有目录匹配项都应同步为上游总上下文与输出规格。
    for (const [id, context, output] of [
      ["gpt-5.6", 1050000, 128000],
      ["gpt-5.6-sol", 1050000, 128000],
      ["gpt-5.6-terra", 1050000, 128000],
      ["gpt-5.6-luna", 1050000, 128000],
      ["gpt-6", 1050000, 128000],
      ["gpt-6-sol", 1050000, 128000],
      ["gpt-6-luna", 1050000, 128000],
      ["gpt-6-astra", 1050000, 128000],
      ["gpt-6.1-sol", 1050000, 128000],
      ["gpt-6.1-terra", 1050000, 128000],
      ["gpt-5.5", 1050000, 128000],
      ["gpt-5.4", 1050000, 128000],
      ["gpt-5.4-mini", 400000, 128000],
      ["gpt-5.3-codex-spark", 128000, 32000],
      ["gpt-5.2", 400000, 128000],
    ]) {
      expect(models[id + "-g4"].limit).toEqual({ context, output })
    }
    expect(models["codex-auto-review-g4"].limit).toEqual({ context: 128000, output: 32768 })
    expect(models["gpt-6.1-sol"].limit).toEqual({ context: 1050000, output: 128000 })
    expect(models["gpt-6.1-sol-g4"].limit).toEqual({ context: 1050000, output: 128000 })
    expect(Object.keys(models["gpt-6.1-sol"].variants)).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ])
  } finally {
    globalThis.fetch = original
  }
})

test("单 key 的工具能力与宿主字段同步，缓存结果也保持一致", async () => {
  const original = globalThis.fetch
  let probes = 0
  try {
    globalThis.fetch = async (url) => {
      if (String(url).endsWith("/models")) {
        return Response.json({ data: [{ id: "test-tool-capability" }] })
      }
      if (String(url).endsWith("/responses")) {
        probes++
        return Response.json({ error: { message: "This account does not support tools" } }, { status: 400 })
      }
      throw new Error(`Unexpected URL: ${url}`)
    }
    const plugin = await XingchiPlugin({ client: {} }, {})
    const auth = { type: "api", key: "sk-test-capability-sync" }
    for (let i = 0; i < 2; i++) {
      const models = await plugin.provider.models({ models: {} }, { auth })
      expect(models["test-tool-capability"].tool_call).toBe(false)
      expect(models["test-tool-capability"].capabilities.toolcall).toBe(false)
    }
    expect(probes).toBe(1)
  } finally {
    globalThis.fetch = original
  }
})

test("工具探测限流时保留能力并允许下次重试", async () => {
  const original = globalThis.fetch
  let probes = 0
  try {
    globalThis.fetch = async (url) => {
      if (String(url).endsWith("/models")) {
        return Response.json({ data: [{ id: "test-tool-probe-retry" }] })
      }
      if (String(url).endsWith("/responses")) {
        probes++
        return probes === 1
          ? Response.json({ error: { message: "Upstream rate limit exceeded" } }, { status: 429 })
          : Response.json({ error: { message: "This account does not support tools" } }, { status: 400 })
      }
      throw new Error(`Unexpected URL: ${url}`)
    }
    const plugin = await XingchiPlugin({ client: {} }, {})
    const auth = { type: "api", key: "sk-test-capability-retry" }
    const first = await plugin.provider.models({ models: {} }, { auth })
    expect(first["test-tool-probe-retry"].tool_call).toBe(true)
    expect(first["test-tool-probe-retry"].capabilities.toolcall).toBe(true)
    const second = await plugin.provider.models({ models: {} }, { auth })
    expect(second["test-tool-probe-retry"].tool_call).toBe(false)
    expect(second["test-tool-probe-retry"].capabilities.toolcall).toBe(false)
    expect(probes).toBe(2)
  } finally {
    globalThis.fetch = original
  }
})

test("同名模型按各分组的 key 分别探测并缓存工具能力", async () => {
  const original = globalThis.fetch
  const probes = []
  try {
    globalThis.fetch = async (url, init) => {
      const path = new URL(String(url)).pathname
      const bearer = new Headers(init?.headers).get("authorization")
      if (path.endsWith("/groups/available")) {
        return Response.json({ code: 0, data: [
          { id: 31, name: "支持工具", rate_multiplier: 1 },
          { id: 32, name: "纯文本", rate_multiplier: 2 },
        ] })
      }
      if (path.endsWith("/keys")) {
        return Response.json({ code: 0, data: [
          { id: 31, key: "sk-test-group-tools-31", group_id: 31, status: "active" },
          { id: 32, key: "sk-test-group-tools-32", group_id: 32, status: "active" },
        ] })
      }
      if (path.endsWith("/user/profile")) {
        return Response.json({ code: 0, data: { balance: 100, dedicated_balance: 100 } })
      }
      if (path.endsWith("/models")) {
        return Response.json({ data: [{ id: "test-group-tool-capability" }] })
      }
      if (path.endsWith("/responses")) {
        probes.push(bearer)
        return bearer === "Bearer sk-test-group-tools-31"
          ? Response.json({ output: [{ type: "function_call" }] })
          : Response.json({ error: { message: "This account only supports Chat Completions" } }, { status: 400 })
      }
      throw new Error(`Unexpected URL: ${url}`)
    }
    const plugin = await XingchiPlugin({ client: { auth: { set: async () => {} } } }, {})
    const auth = {
      type: "api",
      key: "sk-test-group-tools-31",
      metadata: { accessToken: "jwt-test-groups", primaryGroup: 31 },
    }
    for (let i = 0; i < 2; i++) {
      const models = await plugin.provider.models({ models: {} }, { auth })
      expect(models["test-group-tool-capability"].tool_call).toBe(true)
      expect(models["test-group-tool-capability"].capabilities.toolcall).toBe(true)
      expect(models["test-group-tool-capability-g32"].tool_call).toBe(false)
      expect(models["test-group-tool-capability-g32"].capabilities.toolcall).toBe(false)
    }
    expect(probes.sort()).toEqual([
      "Bearer sk-test-group-tools-31",
      "Bearer sk-test-group-tools-32",
    ])
  } finally {
    globalThis.fetch = original
  }
})

test("loader 保留白名单 agent 的真实 UA，不支持的 agent 按账号兜底", async () => {
  const original = globalThis.fetch
  try {
    const seenUas = []
    globalThis.fetch = async (input, init) => {
      const h = new Headers(init?.headers)
      seenUas.push(h.get("user-agent"))
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }
    const plugin = await XingchiPlugin({ client: {} }, {})
    const auth = { type: "api", key: "sk-ua", accountId: "2943629243@qq.com" }
    const loader = await plugin.auth.loader(async () => auth)

    // 白名单 agent：原样保留（不按账号改写）。
    await loader.fetch("https://api.xingchiapi.com/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "Cline/3.1.0" },
      body: JSON.stringify({ model: "gpt-6.1-sol", input: "hi" }),
    })
    expect(seenUas[0]).toBe("Cline/3.1.0")

    // 不支持的 agent：兜底成按账号派生的 UA（不是 Bun，也不是调用方原值）。
    await loader.fetch("https://api.xingchiapi.com/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "Bun/1.4.2" },
      body: JSON.stringify({ model: "gpt-6.1-sol", input: "hi" }),
    })
    expect(seenUas[1]).not.toBe("Bun/1.4.2")
    expect(seenUas[1]).toBe(_internal.uaForAccount(auth, null, "Bun/1.4.2"))

    // 没带 UA：也兜底，且同一账号稳定。
    await loader.fetch("https://api.xingchiapi.com/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-6.1-sol", input: "hi" }),
    })
    expect(seenUas[2]).toBe(seenUas[1])
  } finally {
    globalThis.fetch = original
  }
})

test("loader 用分组那把 key，并把标记从请求体去掉", async () => {
  const original = globalThis.fetch
  try {
    let seenAuth = null
    let seenBody = null
    globalThis.fetch = async (input, init) => {
      seenAuth = init?.headers?.authorization ?? init?.headers?.get?.("authorization")
      seenBody = init?.body
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }
    const plugin = await XingchiPlugin({ client: {} }, {})
    const loader = await plugin.auth.loader(async () => ({
      type: "api",
      key: "sk-main",
      metadata: { groupKeys: { 4: "sk-group4" } },
    }))
    await loader.fetch("https://api.xingchiapi.com/v1/responses", {
      method: "POST",
      headers: { authorization: "Bearer sk-main", "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-5.6-sol-g4", input: "hi" }),
    })
    expect(seenAuth).toBe("Bearer sk-group4")
    expect(JSON.parse(seenBody).model).toBe("gpt-5.6-sol")

    // 没有标记就用账号自己的 key
    seenAuth = null
    await loader.fetch("https://api.xingchiapi.com/v1/responses", {
      method: "POST",
      headers: { authorization: "Bearer sk-main", "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-6.1-sol", input: "hi" }),
    })
    expect(seenAuth).toBe("Bearer sk-main")
    expect(JSON.parse(seenBody).model).toBe("gpt-6.1-sol")
  } finally {
    globalThis.fetch = original
  }
})

test("主分组的模型（无标记）用 primaryGroup 那把 key", async () => {
  const original = globalThis.fetch
  try {
    const seen = []
    globalThis.fetch = async (input, init) => {
      seen.push(init?.headers?.authorization ?? init?.headers?.get?.("authorization"))
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }
    const plugin = await XingchiPlugin({ client: {} }, {})
    const loader = await plugin.auth.loader(async () => ({
      type: "api",
      key: "sk-main",
      metadata: { primaryGroup: 7, groupKeys: { 7: "sk-primary" } },
    }))
    for (let i = 0; i < 3; i++) {
      await loader.fetch("https://api.xingchiapi.com/v1/responses", {
        method: "POST",
        headers: { authorization: "Bearer sk-main", "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-6.1-sol", input: "hi" }),
      })
    }
    // 主分组无标记：用 primaryGroup 那把 key
    expect(seen.every((a) => a === "Bearer sk-primary")).toBe(true)
  } finally {
    globalThis.fetch = original
  }
})

// ---- refresh 钩子：一次性轮换令牌的健壮性 --------------------------------

test("refresh：刷新令牌被服务端拒绝时抛 signIn=expired", async () => {
  const original = globalThis.fetch
  try {
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ code: 401, message: "invalid refresh token", reason: "REFRESH_TOKEN_INVALID" }), { status: 401 })
    const plugin = await XingchiPlugin({ client: {} }, {})
    const auth = { type: "oauth", access: "sk-x", refresh: "rt-dead", metadata: { email: "a@b.c" } }
    let thrown
    try { await plugin.auth.refresh(auth) } catch (e) { thrown = e }
    expect(thrown).toBeTruthy()
    expect(thrown.signIn).toBe("expired")
  } finally {
    globalThis.fetch = original
  }
})

test("refresh：没有刷新令牌时抛 signIn=expired", async () => {
  const plugin = await XingchiPlugin({ client: {} }, {})
  const auth = { type: "oauth", access: "sk-x", metadata: { email: "a@b.c" } }
  let thrown
  try { await plugin.auth.refresh(auth) } catch (e) { thrown = e }
  expect(thrown?.signIn).toBe("expired")
})

test("refresh：网络临时故障不判死，返回空对象", async () => {
  const original = globalThis.fetch
  try {
    globalThis.fetch = async () => { throw new Error("ECONNRESET") }
    const plugin = await XingchiPlugin({ client: {} }, {})
    const auth = { type: "oauth", access: "sk-x", refresh: "rt-alive", metadata: { email: "a@b.c" } }
    const out = await plugin.auth.refresh(auth)
    expect(out).toEqual({})
  } finally {
    globalThis.fetch = original
  }
})

test("refresh：续期成功时返回新令牌并同步 metadata，同时写回账号", async () => {
  const original = globalThis.fetch
  try {
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ code: 0, message: "success", data: { access_token: "panel-new", refresh_token: "rt-new", expires_in: 86400 } }), { status: 200 })
    let saved = null
    const plugin = await XingchiPlugin({ client: { auth: { set: async ({ body }) => { saved = body } } } }, {})
    const auth = { type: "oauth", access: "sk-x", refresh: "rt-old", metadata: { email: "a@b.c", refreshToken: "rt-old", panelToken: "panel-old" } }
    const out = await plugin.auth.refresh(auth)
    // 顶层字段更新
    expect(out.refresh).toBe("rt-new")
    expect(out.panelToken).toBe("panel-new")
    // metadata 同步（关键：magpie 只合并返回的字段，不碰未返回的 metadata）
    expect(out.metadata.refreshToken).toBe("rt-new")
    expect(out.metadata.panelToken).toBe("panel-new")
    // 插件自己也写回了一次（双保险）
    expect(saved?.refresh).toBe("rt-new")
  } finally {
    globalThis.fetch = original
  }
})

// ---- 代理故障时的直连兜底 ------------------------------------------------

test("isTransportError 识别代理/传输层故障，不误判业务错误", () => {
  const { isTransportError } = _internal
  // 传输层故障 → true
  expect(isTransportError(Object.assign(new Error("fetch failed"), { cause: { code: "ECONNREFUSED" } }))).toBe(true)
  expect(isTransportError(Object.assign(new Error("x"), { cause: { code: "ECONNRESET" } }))).toBe(true)
  expect(isTransportError(Object.assign(new Error("x"), { code: "UND_ERR_SOCKET" }))).toBe(true)
  expect(isTransportError(new Error("proxyconnect tcp: dial tcp 127.0.0.1:9: connect: connection refused"))).toBe(true)
  expect(isTransportError(new Error("fetch failed"))).toBe(true)
  expect(isTransportError(Object.assign(new Error("x"), { cause: { code: "EAI_AGAIN" } }))).toBe(true)
  // 业务错误 → false
  expect(isTransportError(Object.assign(new Error("x"), { code: "INVALID_TOKEN" }))).toBe(false)
  expect(isTransportError(new Error("HTTP 401"))).toBe(false)
  expect(isTransportError(null)).toBe(false)
  expect(isTransportError("oops")).toBe(false)
})


test("directFetchFor 只在传输层故障时给出直连，且 signal 已取消时不兜底", () => {
  const { directFetchFor, isTransportError } = _internal
  const fakeDirect = async () => new Response("{}")
  const transportErr = Object.assign(new Error("fetch failed"), { cause: { code: "ECONNREFUSED" } })
  // 传输层故障 → 返回直连函数
  expect(directFetchFor(transportErr, undefined, fakeDirect)).toBe(fakeDirect)
  // 业务错误 → null
  expect(directFetchFor(new Error("HTTP 401"), undefined, fakeDirect)).toBe(null)
  // signal 已取消 → null（不无谓重试）
  const aborted = AbortSignal.abort()
  expect(directFetchFor(transportErr, aborted, fakeDirect)).toBe(null)
  // 没有原生 fetch → null
  expect(directFetchFor(transportErr, undefined, null)).toBe(null)
  expect(isTransportError(transportErr)).toBe(true)
})

// ---- 关掉的账号也要自动签到：usage 钩子补签到 --------------------------

test("关掉的账号：usage 轮询会补签到，当天只签一次", async () => {
  const original = globalThis.fetch
  try {
    const dir = await mkdtemp(join(tmpdir(), "xc-checkin-"))
    _internal.resetCheckinGateCache()
    const paths = []
    let claimed = false
    globalThis.fetch = mockPanel(({ path, method }) => {
      paths.push(`${method} ${path}`)
      if (path.endsWith("/usage")) return Response.json({ balance: 20, remaining: 20, unit: "USD", usage: { today: {}, total: {} } })
      if (path === "/user/checkin" && method === "GET") {
        return Response.json({ code: 0, data: { enabled: true, amount: 300, claimed_today: claimed, total_count: 4 } })
      }
      if (path === "/user/checkin" && method === "POST") {
        claimed = true
        return Response.json({ code: 0, data: { amount: 300, status: { total_count: 5 } } })
      }
      if (path === "/user/profile") return Response.json({ code: 0, data: { dedicated_balance: 0 } })
      if (path === "/lottery") return Response.json({ code: 0, data: { enabled: true, available_tickets: 0, available_blind_boxes: 0 } })
      return Response.json({ code: 1 }, { status: 400 })
    })

    const plugin = await XingchiPlugin({ directory: dir, client: {} }, {})
    const auth = { type: "oauth", access: "sk-a", panelToken: "jwt-a", accountId: "a@b.com" }
    const usage = await plugin.auth.usage(async () => auth)
    expect(paths).toContain("POST /user/checkin")
    expect(usage.windows.find((w) => w.name === "每日签到" && w.display.includes("签到成功"))).toBeTruthy()

    // 当天第二次轮询：gate 已记，不再打签到接口。
    const before = paths.filter((p) => p.includes("/user/checkin")).length
    await plugin.auth.usage(async () => auth)
    const after = paths.filter((p) => p.includes("/user/checkin")).length
    // 第二次最多读一次状态（readPanelUsageWindows 的 GET），不再 POST。
    expect(paths.slice(before).some((p) => p === "POST /user/checkin")).toBe(false)
    expect(after).toBeLessThanOrEqual(before + 1)
  } finally {
    globalThis.fetch = original
    _internal.resetCheckinGateCache()
  }
})

test("没有面板会话的账号（纯 API key）usage 不会尝试签到", async () => {
  const original = globalThis.fetch
  try {
    const dir = await mkdtemp(join(tmpdir(), "xc-checkin-"))
    _internal.resetCheckinGateCache()
    const paths = []
    globalThis.fetch = mockPanel(({ path }) => {
      paths.push(path)
      if (path.endsWith("/usage")) return Response.json({ balance: 20, remaining: 20, unit: "USD", usage: { today: {}, total: {} } })
      return Response.json({ code: 1 }, { status: 400 })
    })
    const plugin = await XingchiPlugin({ directory: dir, client: {} }, {})
    await plugin.auth.usage(async () => ({ type: "api", key: "sk-only" }))
    expect(paths).not.toContain("/user/checkin")
  } finally {
    globalThis.fetch = original
    _internal.resetCheckinGateCache()
  }
})

test("checkin 钩子与 usage 补签到共享当天 gate，不会重复领取", async () => {
  const original = globalThis.fetch
  try {
    const dir = await mkdtemp(join(tmpdir(), "xc-checkin-"))
    _internal.resetCheckinGateCache()
    let posts = 0
    globalThis.fetch = mockPanel(({ path, method }) => {
      if (path.endsWith("/usage")) return Response.json({ balance: 20, remaining: 20, unit: "USD", usage: { today: {}, total: {} } })
      if (path === "/user/checkin" && method === "GET") return Response.json({ code: 0, data: { enabled: true, amount: 300, claimed_today: false, total_count: 4 } })
      if (path === "/user/checkin" && method === "POST") { posts++; return Response.json({ code: 0, data: { amount: 300, status: { total_count: 5 } } }) }
      if (path === "/user/profile") return Response.json({ code: 0, data: {} })
      if (path === "/lottery") return Response.json({ code: 0, data: { enabled: true, available_tickets: 0, available_blind_boxes: 0 } })
      return Response.json({ code: 1 }, { status: 400 })
    })
    const plugin = await XingchiPlugin({ directory: dir, client: {} }, {})
    const auth = { type: "oauth", access: "sk-a", panelToken: "jwt-a", accountId: "a@b.com" }
    // 先跑 checkin 钩子（模拟账号开着时 magpie 的每日签到）
    const r = await plugin.auth.checkin(async () => auth)
    expect(r.outcome).toBe("claimed")
    expect(posts).toBe(1)
    // 随后 usage 轮询：gate 已记，不该再 POST。
    await plugin.auth.usage(async () => auth)
    expect(posts).toBe(1)
  } finally {
    globalThis.fetch = original
    _internal.resetCheckinGateCache()
  }
})

test("beijingDay 按 UTC+8 跨天", () => {
  const { beijingDay } = _internal
  // 2026-12-04T15:59:59Z = 北京时间 12-04 23:59:59
  expect(beijingDay(Date.parse("2026-12-04T15:59:59Z"))).toBe("2026-12-04")
  // 2026-12-04T16:00:00Z = 北京时间 12-05 00:00:00
  expect(beijingDay(Date.parse("2026-12-04T16:00:00Z"))).toBe("2026-12-05")
})
