import { expect, test } from "bun:test"
import { _internal, XingchiPlugin } from "../index.mjs"
import { inspectStreamTurnLimit } from "../stream-limits.mjs"

const encoder = new TextEncoder()
const event = (type, payload) => `event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`
const created = event("response.created", { response: { id: "rejected", status: "in_progress", output: [] } })
const completed = event("response.completed", { response: { id: "accepted", status: "completed", output: [] } })
const added = event("response.output_item.added", { item: { type: "message", id: "message" } })
const failure = (limit, code = "session_turn_limit_exceeded") => event("response.failed", {
  response: { status: "failed", error: { code, message: `当前会话已满 ${limit} 轮对话` } },
})
const response = (body, status = 200) => new Response(body, {
  status, headers: { "content-type": "text/event-stream", "x-request-id": "preserved" },
})

async function withFetch(transport, check) {
  const original = globalThis.fetch
  globalThis.fetch = async (_url, init) => transport(JSON.parse(String(init.body)), init)
  try { await check() } finally { globalThis.fetch = original }
}

async function client(options = {}) {
  const plugin = await XingchiPlugin({ client: {} }, options)
  return await plugin.auth.loader(async () => ({ type: "api", key: "sk-stream" }))
}

function send(loader, turns = 21, stream = true) {
  const input = Array.isArray(turns) ? turns : []
  if (!Array.isArray(turns)) {
    for (let turn = 1; turn <= turns; turn++) {
      input.push({ role: "user", content: `Question ${turn}` })
      if (turn < turns) input.push({ role: "assistant", content: `Answer ${turn}` })
    }
  }
  return loader.fetch("https://api.xingchiapi.com/v1/responses", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-6.1-sol", input, stream }),
  })
}

function toolHistory(count = 105) {
  const input = [{ role: "user", content: "Continue this task without repeating completed tools." }]
  for (let turn = 1; turn <= count; turn++) {
    input.push({ type: "function_call", call_id: `call_${turn}`, name: "record", arguments: "{}" })
    input.push({ type: "function_call_output", call_id: `call_${turn}`, output: `Recorded ${turn}` })
  }
  return input
}

const modelFailure = count => event("response.failed", {
  response: { status: "failed", error: { code: "session_turn_limit_exceeded",
    message: `当前会话模型已回复 ${count} 轮，达到上限。This conversation has reached ${count} model turns.`,
  } },
})

test.each([200, 400])("SSE HTTP %s 的模型回复计数可重试，同一用户任务不会被漏过", async status => {
  const sent = []
  let cancelled = 0
  await withFetch(body => {
    sent.push(body.input.filter(item => item.type === "function_call").length)
    return sent.length > 1 ? response(added + completed) : response(new ReadableStream({
      start(controller) { controller.enqueue(encoder.encode(created + modelFailure(105))) },
      cancel() { cancelled++ },
    }), status)
  }, async () => {
    expect(await (await send(await client(), toolHistory())).text()).toBe(added + completed)
    expect(sent).toHaveLength(2)
    expect(sent[0]).toBe(105)
    expect(sent[1]).toBeLessThan(100)
    expect(cancelled).toBe(1)
  })
})

test("已经输出的模型超限流不重放，下一次请求使用模型预算", async () => {
  // 用 delta 表示「已真正输出」，此时即便后面有失败也不重放。
  const first = created + added + event("response.output_text.delta", { delta: "partial" }) + modelFailure(105)
  const sent = []
  await withFetch(body => {
    sent.push(body.input.filter(item => item.type === "function_call").length)
    return response(sent.length === 1 ? first : added + completed)
  }, async () => {
    const loader = await client()
    expect(await (await send(loader, toolHistory())).text()).toBe(first)
    expect(sent).toEqual([105])
    expect(await (await send(loader, toolHistory())).text()).toBe(added + completed)
    expect(sent).toHaveLength(2)
    expect(sent[1]).toBeLessThan(100)
  })
})

test.each([200, 400])("SSE HTTP %s 开头的明确超限自动重试，拒绝帧不转发且原流被取消", async status => {
  const sent = []
  let cancelled = 0
  await withFetch(body => {
    sent.push(body.input.filter(item => item.role === "user").length)
    if (sent.length === 1) {
      return response(new ReadableStream({
        start(controller) { controller.enqueue(encoder.encode(created + failure(20))) },
        cancel() { cancelled++ },
      }), status)
    }
    return response(added + completed)
  }, async () => {
    const result = await send(await client())
    expect(result.status).toBe(200)
    expect(await result.text()).toBe(added + completed)
    expect(result.headers.get("x-request-id")).toBe("preserved")
    expect(sent).toEqual([21, 16])
    expect(cancelled).toBe(1)
  })
})

test("已输出的 SSE 不重放，晚到的上限用于下一次请求", async () => {
  const sent = []
  const first = created + added + event("response.output_text.delta", { delta: "partial" }) + failure(20)
  await withFetch(body => {
    sent.push(body.input.filter(item => item.role === "user").length)
    return response(sent.length === 1 ? first : added + completed)
  }, async () => {
    const loader = await client()
    expect(await (await send(loader)).text()).toBe(first)
    expect(sent).toEqual([21])
    expect(await (await send(loader)).text()).toBe(added + completed)
    expect(sent).toEqual([21, 16])
  })
})

test("后续块中的限轮错误也会被观察，不重新发送已经开始的工具调用", async () => {
  const sent = []
  const tool = event("response.output_item.added", { item: { type: "function_call", call_id: "tool" } })
  await withFetch(body => {
    sent.push(body.input.filter(item => item.role === "user").length)
    if (sent.length > 1) return response(completed)
    return response(new ReadableStream({ start(controller) {
      controller.enqueue(encoder.encode(created + tool))
      controller.enqueue(encoder.encode(failure(20)))
      controller.close()
    } }))
  }, async () => {
    const loader = await client()
    expect(await (await send(loader)).text()).toBe(created + tool + failure(20))
    expect(sent).toEqual([21])
    await (await send(loader)).text()
    expect(sent).toEqual([21, 16])
  })
})

test("普通 SSE 上游错误及助手文本里的伪错误不会变成轮次上限", async () => {
  for (const first of [created + failure(20, "upstream_error"),
    added + event("response.output_text.delta", { delta: failure(20) }) + completed]) {
    const sent = []
    await withFetch(body => {
      sent.push(body.input.filter(item => item.role === "user").length)
      return response(sent.length === 1 ? first : completed)
    }, async () => {
      const loader = await client()
      expect(await (await send(loader)).text()).toBe(first)
      await (await send(loader)).text()
      expect(sent).toEqual([21, 21])
    })
  }
})

test("分块 UTF-8、CRLF 及多行 data 的失败帧可以解析，字节仍完整保留", async () => {
  const raw = "event: response.failed\r\ndata: {\"response\":\r\ndata: {\"error\":{\"code\":\"session_turn_limit_exceeded\",\"message\":\"已满 20 轮 中文😀\"}}}\r\n\r\n"
  const bytes = encoder.encode(raw)
  const original = response(new ReadableStream({ start(controller) {
    for (let at = 0; at < bytes.length; at += 7) controller.enqueue(bytes.slice(at, at + 7))
    controller.close()
  } }))
  const inspected = await inspectStreamTurnLimit(original)
  expect(inspected.limit).toBe(20)
  expect(await inspected.response.text()).toBe(raw)
  expect(inspected.response.url).toBe(original.url)
  expect(inspected.response.type).toBe(original.type)
})

test("输出条目开始后立即返回，不等整个模型流完成", async () => {
  let controller
  const original = response(new ReadableStream({ start(value) {
    controller = value
    controller.enqueue(encoder.encode(created + added))
  } }))
  const inspected = await inspectStreamTurnLimit(original)
  controller.enqueue(encoder.encode(completed))
  controller.close()
  expect(await inspected.response.text()).toBe(created + added + completed)
})

test("流开头长时间没有输出时有等待上限，未完成读取不会丢块", async () => {
  let controller
  const original = response(new ReadableStream({ start(value) {
    controller = value
    controller.enqueue(encoder.encode(created))
  } }))
  const started = Date.now()
  const inspected = await inspectStreamTurnLimit(original, undefined, { startupTimeoutMs: 25 })
  expect(Date.now() - started).toBeLessThan(500)
  controller.enqueue(encoder.encode(added + completed))
  controller.close()
  expect(await inspected.response.text()).toBe(created + added + completed)
})

test("等待上限到达后的客户端取消仍取消底层挂起读取并释放锁", async () => {
  let cancelled
  const original = response(new ReadableStream({
    start(controller) { controller.enqueue(encoder.encode(created)) },
    cancel(reason) { cancelled = reason },
  }))
  const inspected = await inspectStreamTurnLimit(original, undefined, { startupTimeoutMs: 10 })
  await inspected.response.body.cancel("client-cancelled")
  expect(cancelled).toBe("client-cancelled")
  expect(original.body.locked).toBe(false)
})

test("预读发生错误时释放底层锁，不吞掉错误", async () => {
  const error = new Error("upstream aborted")
  const original = response(new ReadableStream({ start(controller) {
    controller.enqueue(encoder.encode(created))
    setTimeout(() => controller.error(error), 5)
  } }))
  await expect(inspectStreamTurnLimit(original)).rejects.toThrow("upstream aborted")
  expect(original.body.locked).toBe(false)
})

test("过大的开头受字节上限约束，正常内容仍逐字节透传", async () => {
  const raw = `event: ping\ndata: ${JSON.stringify({ note: "x".repeat(70000) })}\n\n` + added + completed
  const inspected = await inspectStreamTurnLimit(response(raw))
  expect(inspected.limit).toBeUndefined()
  expect(await inspected.response.text()).toBe(raw)
})

test.each([false, true])("HTTP 200 JSON 失败也学习上限，有输出时不重试=%s", async hasOutput => {
  const sent = []
  await withFetch(body => {
    sent.push(body.input.filter(item => item.role === "user").length)
    if (sent.length > 1) return Response.json({ status: "completed", output: [] })
    return Response.json({ status: "failed", error: {
      code: "session_turn_limit_exceeded", message: "已满 20 轮",
    }, output: hasOutput ? [{ type: "function_call", call_id: "already-produced" }] : [] })
  }, async () => {
    const loader = await client()
    const result = await send(loader, 21, false)
    expect((await result.json()).status).toBe(hasOutput ? "failed" : "completed")
    expect(sent).toEqual(hasOutput ? [21] : [21, 16])
    if (hasOutput) {
      await (await send(loader, 21, false)).json()
      expect(sent).toEqual([21, 16])
    }
  })
})

for (const [name, note] of [["ASCII", "x".repeat(70000)], ["UTF-8", "汉".repeat(24000)]]) {
  test(`64 KiB 之外同一块内的超限只用于下一次请求：${name}`, async () => {
    const raw = event("ping", { note }) + failure(20)
    const sent = []
    await withFetch(body => {
      sent.push(body.input.filter(item => item.role === "user").length)
      return response(sent.length === 1 ? raw : completed)
    }, async () => {
      const loader = await client()
      const text = await (await send(loader)).text()
      expect(sent).toEqual([21])
      expect(text).toBe(raw)
      await (await send(loader)).text()
      expect(sent).toEqual([21, 16])
    })
  })
}

test("HTTP 400 SSE 无可用轮数时不等待 EOF，失败帧保持完整", async () => {
  let controller
  const raw = created + event("response.failed", { response: { status: "failed", error: {
    code: "session_turn_limit_exceeded", message: "Please start a new session",
  } } })
  await withFetch(() => response(new ReadableStream({ start(value) {
    controller = value
    controller.enqueue(encoder.encode(raw))
  } }), 400), async () => {
    const pending = send(await client())
    let timer
    const returned = await Promise.race([
      pending.then(() => true),
      new Promise(resolve => { timer = setTimeout(() => resolve(false), 250) }),
    ])
    clearTimeout(timer)
    controller.close()
    const result = await pending
    const text = await result.text()
    expect(returned).toBe(true)
    expect(result.status).toBe(400)
    expect(text).toBe(raw)
  })
})

test("关闭封装时，明确的 HTTP 403 SSE UA 拒绝仍能回退一次", async () => {
  const uas = []
  await withFetch((_body, init) => {
    uas.push(new Headers(init.headers).get("user-agent"))
    return uas.length === 1 ? response(event("error", { error: { code: "client_not_allowed" } }), 403)
      : response(completed)
  }, async () => {
    const loader = await client({ historyPacking: false, userAgent: "claude" })
    expect(await (await send(loader, 2)).text()).toBe(completed)
    expect(uas).toHaveLength(2)
    expect(uas[0]).toStartWith("claude-cli/")
    expect(uas[1]).toStartWith("opencode/")
  })
})

test("HTTP 403 JSON 已有模型输出时不因 UA 拒绝重新发送", async () => {
  let calls = 0
  const output = [{ type: "function_call", call_id: "already-produced" }]
  await withFetch(() => {
    calls++
    return Response.json({ error: { code: "client_not_allowed" }, output }, { status: 403 })
  }, async () => {
    const result = await send(await client({ userAgent: "claude" }), 2)
    expect(result.status).toBe(403)
    expect((await result.json()).output).toEqual(output)
    expect(calls).toBe(1)
  })
})

// ---- 流内临时故障重试 --------------------------------------------------

const forbidden = event("response.failed", {
  response: { status: "failed", error: { code: "upstream_error", message: "Upstream access forbidden, please contact administrator" } },
})

test("流内 Upstream access forbidden（HTTP 200）会重试，第二次成功", async () => {
  let calls = 0
  await withFetch(() => {
    calls++
    return response(calls === 1 ? created + forbidden : created + added + completed)
  }, async () => {
    const result = await send(await client(), 2)
    expect(calls).toBe(2)
    expect(result.status).toBe(200)
    // 第二次的流原样透传给 agent（含 added + completed，不含第一次的失败帧）
    expect(await result.text()).toBe(created + added + completed)
  })
})

test("流内 loop detected 绝不重发（上游判的请求回环，重发只会更糟）", async () => {
  let calls = 0
  const loopEvent = event("response.failed", {
    response: { status: "failed", error: { type: "upstream_error", message: "loop detected: request looped back from upstream xc2.38-147-104-243.sslip.io (HTTP 400, request_loop_detected)" } },
  })
  await withFetch(() => {
    calls++
    return response(created + loopEvent)
  }, async () => {
    const result = await send(await client(), 2)
    // 只发一次，不重试
    expect(calls).toBe(1)
    expect(result.status).toBe(200)
    expect(await result.text()).toContain("loop detected")
  })
})

test("流内临时故障重试有上限，连续失败后不再重试并原样返回", async () => {
  let calls = 0
  await withFetch(() => {
    calls++
    return response(created + forbidden)
  }, async () => {
    const result = await send(await client(), 2)
    // 1 次原始 + 2 次重试
    expect(calls).toBe(3)
    expect(result.status).toBe(200)
    expect(await result.text()).toContain("Upstream access forbidden")
  })
})

test("流内不可重试的错误（内容过滤）不重试，直接返回", async () => {
  let calls = 0
  const blocked = event("response.failed", {
    response: { status: "failed", error: { code: "content_filter", message: "content_filter: your request was blocked" } },
  })
  await withFetch(() => {
    calls++
    return response(created + blocked)
  }, async () => {
    const result = await send(await client(), 2)
    expect(calls).toBe(1)
    expect(await result.text()).toContain("content_filter")
  })
})

test("已开始输出后即使流内失败也不重试（避免重复内容）", async () => {
  // 用真实的输出事件（delta）表示「已经吐字」；空的 output_item.added 不算输出。
  const delta = event("response.output_text.delta", { delta: "Hello" })
  let calls = 0
  await withFetch(() => {
    calls++
    return response(created + added + delta + forbidden)
  }, async () => {
    const result = await send(await client(), 2)
    expect(calls).toBe(1)
    expect(await result.text()).toContain("Upstream access forbidden")
  })
})

test("空壳事件 output_item.added 后紧跟失败仍可重试", async () => {
  // 上游把 created + added + failed 塞进同一个 chunk（flow=1），
  // added 是空壳，不应阻止重试。
  let calls = 0
  await withFetch(() => {
    calls++
    return response(calls === 1 ? created + added + forbidden : created + added + completed)
  }, async () => {
    const result = await send(await client(), 2)
    expect(calls).toBe(2)
    expect(await result.text()).toBe(created + added + completed)
  })
})

test("inspectStreamTurnLimit 暴露流内错误文本与类型", async () => {
  const inspected = await inspectStreamTurnLimit(response(created + forbidden))
  expect(inspected.errorCode).toBe("upstream_error")
  expect(inspected.errorMessage).toContain("Upstream access forbidden")
})

test("isRetryableStreamError 正确区分临时故障与请求错误", () => {
  const { isRetryableStreamError } = _internal
  // 临时故障：值得重试
  expect(isRetryableStreamError("Upstream access forbidden, please contact administrator", "upstream_error")).toBe(true)
  expect(isRetryableStreamError("Upstream service temporarily unavailable")).toBe(true)
  expect(isRetryableStreamError("All available accounts exhausted")).toBe(true)
  expect(isRetryableStreamError("", "", 502)).toBe(true)
  expect(isRetryableStreamError("", "", 503)).toBe(true)
  // 429 是账号限流，重试会加剧拥塞 → 不重试
  expect(isRetryableStreamError("", "", 429)).toBe(false)
  expect(isRetryableStreamError("rate limit exceeded", "rate_limit_exceeded")).toBe(false)
  // 请求本身的问题：不重试
  expect(isRetryableStreamError("content_filter: your request was blocked", "content_filter")).toBe(false)
  expect(isRetryableStreamError("maximum context length exceeded", "invalid_request_error")).toBe(false)
  expect(isRetryableStreamError("invalid api key", "authentication_error")).toBe(false)
  // 轮次超限：即便 type 是 upstream_error 也不重试
  expect(isRetryableStreamError("session_turn_limit_exceeded: 20 turns", "upstream_error")).toBe(false)
  // loop / 请求回环：上游 LB 判的，重发只会更糟 → 绝不重试（哪怕 type 是 upstream_error）
  expect(isRetryableStreamError("loop detected: request looped back from upstream xc2.38-147-104-243.sslip.io", "upstream_error")).toBe(false)
  expect(isRetryableStreamError("request_loop_detected", "upstream_error")).toBe(false)
  expect(isRetryableStreamError("loop detected: request looped back from upstream", "")).toBe(false)
  expect(isRetryableStreamError("", "", 200)).toBe(false)
})

test("错误在开流数秒后才到达，长窗口仍能捕获并重试", async () => {
  // 真实上游的 Upstream access forbidden 常在 6~8 秒后才作为首个失败事件出现，
  // 1 秒窗口看不到。这里用 300ms 模拟延迟，验证长窗口能等到。
  let calls = 0
  await withFetch(() => {
    calls++
    if (calls > 1) return response(created + added + completed)
    const body = new ReadableStream({ start(c) {
      c.enqueue(encoder.encode(created))
      setTimeout(() => { c.enqueue(encoder.encode(forbidden)); c.close() }, 300)
    } })
    return response(body)
  }, async () => {
    const result = await send(await client(), 2)
    expect(calls).toBe(2)
    expect(await result.text()).toBe(created + added + completed)
  })
})

test("空壳 output_item.added(message, content:[]) 不阻止流内错误重试", () => {
  // 真实故障：上游在 HTTP 200 开流后，把 created + output_item.added(message,
  // content: []) + response.failed 塞进同一个 chunk（flow=1）。message 的 added
  // 是空壳，不算「已输出」，否则紧随其后的 failed 会被当成「已输出后失败」丢弃。
  const msgAdded = event("response.output_item.added", {
    item: { type: "message", id: "m1", content: [] },
  })
  return (async () => {
    const inspected = await inspectStreamTurnLimit(response(created + msgAdded + forbidden))
    expect(inspected.errorMessage).toContain("Upstream access forbidden")
  })()
})

test("function_call 的 output_item.added 算已输出，失败不再重试", async () => {
  const callAdded = event("response.output_item.added", {
    item: { type: "function_call", call_id: "c1", arguments: "" },
  })
  const inspected = await inspectStreamTurnLimit(response(created + callAdded + forbidden))
  expect(inspected.errorMessage).toBeUndefined()
})

test("HTTP 200 + JSON 的 forbidden 错误也会重试", async () => {
  // 上游有时用 HTTP 200 + application/json 返回错误（不是 SSE）。
  let calls = 0
  await withFetch(() => {
    calls++
    if (calls === 1) {
      return Response.json(
        { error: { code: "upstream_error", message: "Upstream access forbidden, please contact administrator", type: "upstream_error" } },
        { status: 200 },
      )
    }
    return response(created + added + completed)
  }, async () => {
    const result = await send(await client(), 2)
    expect(calls).toBe(2)
    expect(await result.text()).toBe(created + added + completed)
  })
})

// ---- 非标准错误形态：不能只认 type === "response.failed" / "error" ----------

test.each([
  ["response.error 事件", 'event: response.error\ndata: {"type":"response.error","error":{"message":"Upstream access forbidden, please contact administrator"}}\n\n'],
  ["无 type 的裸错误对象", 'data: {"error":{"message":"Upstream access forbidden, please contact administrator"}}\n\n'],
  ["error 为字符串", 'event: error\ndata: {"type":"error","error":"Upstream access forbidden, please contact administrator"}\n\n'],
  ["事件类型为 failure", 'event: failure\ndata: {"type":"failure","message":"Upstream access forbidden, please contact administrator"}\n\n'],
  ["无 event 行、仅 data", 'data: {"type":"response.failed","response":{"error":{"message":"Upstream access forbidden, please contact administrator"}}}\n\n'],
])("非标准错误形态（%s）仍能被识别为可重试的流内错误", async (_label, frame) => {
  const inspected = await inspectStreamTurnLimit(response(created + frame))
  expect(inspected.errorMessage).toContain("Upstream access forbidden")
  expect(_internal.isRetryableStreamError(inspected.errorMessage, inspected.errorType, inspected.failedStatus)).toBe(true)
})

test("非标准错误形态在真实请求里触发重试并成功", async () => {
  const bare = 'data: {"error":{"message":"Upstream access forbidden, please contact administrator"}}\n\n'
  let calls = 0
  await withFetch(() => {
    calls++
    return response(calls === 1 ? created + bare : created + added + completed)
  }, async () => {
    const result = await send(await client(), 2)
    expect(calls).toBe(2)
    expect(await result.text()).toBe(created + added + completed)
  })
})

test("正常完成事件不会被误判为错误", async () => {
  const inspected = await inspectStreamTurnLimit(response(created + added + completed))
  expect(inspected.errorMessage).toBeUndefined()
  expect(inspected.errorCode).toBeUndefined()
})

test("失败事件缺少错误对象时仍标记结束（保持旧语义）", async () => {
  const empty = event("response.failed", { response: { status: "failed" } })
  const inspected = await inspectStreamTurnLimit(response(created + empty))
  expect(inspected.errorMessage).toBeUndefined()
})

