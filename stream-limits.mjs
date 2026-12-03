import { parseTurnFeedback } from "./turn-limits.mjs"

const MAX_PREFIX_BYTES = 64 * 1024

// 这些事件只是「准备开始」的空壳，不代表已经吐出任何内容：
//   - response.created / response.in_progress：会话/进度标记
//   - response.content_part.added：新建一个空内容块
//   - response.reasoning_summary_part.added / reasoning_part.added：推理摘要空块
//   - ping：心跳
// 真正的输出是 output_text.delta / output_item.done（带内容）等。
// 上游在 HTTP 200 开流后常常连着发这几个空壳，再发 response.failed；
// 若把空壳当成「已输出」，后面的失败就无法重试了。
// 注意 response.output_item.added 单独处理：空壳 message 不算，function_call 算。
const PRELIMINARY_EVENTS = new Set([
  "response.created",
  "response.in_progress",
  "response.content_part.added",
  "response.reasoning_summary_part.added",
  "response.reasoning_part.added",
  "ping",
])

class StreamLimits {
  decoder = new TextDecoder()
  text = ""
  started = false
  ended = false
  limit
  feedback
  errorCode
  // 流内失败事件（response.failed / error）的错误文本与 HTTP 状态。
  // 上游有时先回 200 开流、再在流里吐错误（如 "Upstream access forbidden"），
  // 调用方据此判断能不能重试。
  errorMessage
  errorType
  failedStatus

  // 一个 output 条目是否「带真实内容」。空壳 message（content: []）返回 false；
  // function_call、带 text 的 message、带 arguments 的调用都返回 true。
  outputItemHasContent(item) {
    if (!item || typeof item !== "object") return false
    if (typeof item.type === "string" && item.type.endsWith("_call")) return true
    if (Array.isArray(item.content) && item.content.length) return true
    if (typeof item.arguments === "string" && item.arguments) return true
    if (typeof item.text === "string" && item.text) return true
    return false
  }

  push(chunk, final = false) {
    this.text += this.decoder.decode(chunk, { stream: !final })
    if (final) this.text += "\n\n"
    let boundary
    while ((boundary = this.text.match(/\r?\n\r?\n/))) {
      const block = this.text.slice(0, boundary.index)
      this.text = this.text.slice(boundary.index + boundary[0].length)
      if (block.length > MAX_PREFIX_BYTES) continue
      const lines = block.split(/\r?\n/)
      const event = lines.find(line => line.startsWith("event:"))?.slice(6).trim()
      const data = lines.filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n")
      let payload
      try { payload = JSON.parse(data) } catch { continue }
      const type = payload?.type ?? event
      if (type === "response.failed" || type === "error") {
        const error = payload?.response?.error ?? payload?.error ?? payload
        if (typeof error?.code === "string") this.errorCode = error.code
        if (typeof error?.message === "string") this.errorMessage = error.message
        if (typeof error?.type === "string") this.errorType = error.type
        // 有的上游把 HTTP 状态塞进 response.status_code 或顶层 status_code。
        const status = payload?.response?.status_code ?? payload?.status_code ?? payload?.response?.status
        if (Number.isInteger(status)) this.failedStatus = status
        const feedback = parseTurnFeedback(payload)
        if (feedback !== undefined) {
          this.feedback = feedback
          this.limit = feedback.limit
        }
        this.ended = true
      } else if (type === "response.completed" || type === "response.incomplete") {
        this.ended = true
      } else if (type === "response.output_item.added") {
        // 空壳的 message 条目（content: []）不算输出；function_call / 带内容的
        // 条目一旦出现，就是模型真的开始动作，不能再重试。
        if (this.outputItemHasContent(payload?.item)) this.started = true
      } else if (type && !PRELIMINARY_EVENTS.has(type)) {
        // 其余非空壳事件（output_text.delta、output_item.done 等）都算真正输出。
        this.started = true
      }
      // response.output 里只要出现真实内容条目才算输出（空的 [] 不算）。
      if (Array.isArray(payload?.response?.output) && payload.response.output.some((it) => this.outputItemHasContent(it))) {
        this.started = true
      }
    }
    if (this.text.length > MAX_PREFIX_BYTES) this.text = ""
  }
}

// Only the short stream prelude is held. Once output is available, every byte is forwarded in order.
export async function inspectStreamTurnLimit(response, onLimit, { peek = true, startupTimeoutMs = 1000 } = {}) {
  if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream")) {
    return { response }
  }
  const reader = response.body.getReader()
  const scanner = new StreamLimits()
  const prefix = []
  let pending
  let finished = false
  let bytes = 0
  let observed
  const remember = async () => {
    if (scanner.feedback === undefined) return
    const signature = JSON.stringify(scanner.feedback)
    if (signature === observed) return
    observed = signature
    try { await onLimit?.(scanner.feedback.limit ?? scanner.feedback.rejectedAt, scanner.feedback) } catch {}
  }
  const release = () => { try { reader.releaseLock() } catch {} }
  try {
    if (peek) {
      const deadline = Date.now() + startupTimeoutMs
      while (!scanner.started && !scanner.ended && bytes < MAX_PREFIX_BYTES) {
        const remaining = deadline - Date.now()
        if (remaining <= 0) break
        pending = reader.read()
        pending.catch(() => {})
        let timer
        const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(null), remaining) })
        let chunk
        try { chunk = await Promise.race([pending, timeout]) } finally { clearTimeout(timer) }
        if (chunk === null) break
        pending = undefined
        if (chunk.done) {
          finished = true
          scanner.push(undefined, true)
          break
        }
        const inspected = chunk.value.subarray(0, MAX_PREFIX_BYTES - bytes)
        const remainder = chunk.value.subarray(inspected.byteLength)
        prefix.push(inspected)
        bytes += inspected.byteLength
        scanner.push(inspected)
        if (remainder.byteLength) pending = Promise.resolve({ done: false, value: remainder })
      }
    }
  } catch (error) {
    await reader.cancel(error).catch(() => {})
    release()
    throw error
  }

  const limit = peek && !scanner.started ? scanner.limit : undefined
  const feedback = peek && !scanner.started ? scanner.feedback : undefined
  const errorCode = peek && !scanner.started ? scanner.errorCode : undefined
  // 只有「还没输出任何内容就失败」才把它当作可重试的流内错误；
  // 一旦已经开始吐字（started），重试会重复内容，不能动。
  const failed = peek && !scanner.started && scanner.ended && scanner.errorMessage !== undefined
  const errorMessage = failed ? scanner.errorMessage : undefined
  const errorType = failed ? scanner.errorType : undefined
  const failedStatus = failed ? scanner.failedStatus : undefined
  if (feedback !== undefined) observed = JSON.stringify(feedback) // The caller records this before deciding whether to retry.
  else await remember()
  let index = 0
  const body = new ReadableStream({
    async pull(controller) {
      try {
        if (index < prefix.length) {
          const value = prefix[index]
          prefix[index++] = undefined
          controller.enqueue(value)
          return
        }
        if (finished) {
          release()
          controller.close()
          return
        }
        const next = pending ?? reader.read()
        pending = undefined
        const chunk = await next
        if (chunk.done) {
          finished = true
          scanner.push(undefined, true)
          await remember()
          release()
          controller.close()
        } else {
          scanner.push(chunk.value)
          await remember()
          controller.enqueue(chunk.value)
        }
      } catch (error) {
        controller.error(error)
        await reader.cancel(error).catch(() => {})
        release()
      }
    },
    async cancel(reason) {
      await reader.cancel(reason).catch(() => {})
      release()
    },
  })
  const wrapped = new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers })
  for (const name of ["url", "redirected", "type"]) Object.defineProperty(wrapped, name, { value: response[name] })
  return { response: wrapped, limit, feedback, errorCode, errorMessage, errorType, failedStatus }
}
