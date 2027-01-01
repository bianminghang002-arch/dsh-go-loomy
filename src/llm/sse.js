/**
 * Server-sent-events reader for the Loomy gateway.
 *
 * The gateway answers with the ordinary OpenAI shape -- `data: {json}` lines, `data:
 * [DONE]` to terminate -- with one wrinkle that matters: it also sends blank separator
 * lines and, on a proxy error, an HTML page where the stream should be. Neither may be
 * allowed to throw, because a throw from the middle of a generator loses whatever had
 * already been yielded.
 */

export const SSE_DONE = Symbol('sse-done')

/**
 * Yield each `data:` payload as a string, and {SSE_DONE} once `[DONE]` arrives.
 *
 * `state` accumulates byte and timing facts the adapter uses to describe a stream that
 * was cut before its terminator -- `receivedBytes`, `lastDataAt`. Passing the object in
 * rather than returning them keeps the yield type a plain string.
 */
export async function* readSse(response, state = { receivedBytes: 0, lastDataAt: Date.now() }) {
  if (response.body === null) return
  const decoder = new TextDecoder('utf-8')
  let buffer = ''
  for await (const chunk of response.body) {
    const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk)
    state.receivedBytes += bytes.byteLength
    state.lastDataAt = Date.now()
    buffer += decoder.decode(bytes, { stream: true })
    // Events are separated by a blank line; accept a bare newline too, because the
    // gateway has emitted single-`\n` framing and a strict parser then never fires.
    let boundary
    while ((boundary = findEventBoundary(buffer)) !== -1) {
      const event = buffer.slice(0, boundary.index)
      buffer = buffer.slice(boundary.index + boundary.length)
      const payload = eventPayload(event)
      if (payload === undefined) continue
      if (payload === '[DONE]') {
        yield SSE_DONE
        return
      }
      yield payload
    }
  }
  // A stream that ends without its trailing blank line still has one final event.
  const tail = buffer.trim()
  if (tail.length > 0) {
    const payload = eventPayload(tail)
    if (payload === '[DONE]') yield SSE_DONE
    else if (payload !== undefined) yield payload
  }
}

/** Index just past the next event separator, or -1. */
function findEventBoundary(buffer) {
  const doubleNewline = buffer.indexOf('\n\n')
  const doubleCarriage = buffer.indexOf('\r\n\r\n')
  const candidates = []
  if (doubleNewline !== -1) candidates.push({ index: doubleNewline, length: 2 })
  if (doubleCarriage !== -1) candidates.push({ index: doubleCarriage, length: 4 })
  if (candidates.length === 0) return -1
  candidates.sort((left, right) => left.index - right.index)
  return candidates[0]
}

/**
 * The concatenated `data:` payload of one event block, or undefined when it has none.
 *
 * Multi-line `data:` fields are joined with a newline, per the event-stream spec; the
 * gateway does not currently split a JSON object across lines, but a proxy might.
 */
function eventPayload(event) {
  const dataLines = []
  for (const rawLine of event.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (!line.startsWith('data:')) continue
    dataLines.push(line.slice(5).replace(/^ /u, ''))
  }
  if (dataLines.length === 0) return undefined
  return dataLines.join('\n')
}
