/**
 * Harness messages -> OpenAI-compatible wire messages for the Loomy gateway.
 *
 * Split out of the adapter so the conversion can be read and tested on its own: the
 * bugs that live here are always the same two -- a tool result that arrives as its own
 * message gets folded into a user turn (and the model loses which call it answers), or
 * a tool call whose result never came back gets sent anyway (and the gateway rejects
 * the whole request as malformed).
 *
 * The harness's vocabulary is richer than OpenAI's; everything here is a lossy
 * projection, and the places where it loses information are commented.
 */

const TOOL_RESULT_IMAGE_TEXT = 'Attached image(s) from tool result:'

/** Concatenated text of a content array, ignoring non-text blocks. */
export function contentToText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => typeof block === 'object' && block !== null && block.type === 'text')
    .map((block) => String(block.text ?? ''))
    .join('')
}

/**
 * Tool arguments must reach the gateway as a JSON **string** that parses to an object.
 * A malformed one is sent as '{}' rather than as the raw text: the gateway rejects the
 * turn otherwise, and a rejected turn is a worse outcome than a call with no arguments
 * (which the tool itself then reports).
 */
export function normalizeToolArguments(raw) {
  const trimmed = String(raw ?? '').trim()
  if (trimmed.length === 0) return '{}'
  try {
    const parsed = JSON.parse(trimmed)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? trimmed : '{}'
  } catch {
    return '{}'
  }
}

export const hasUsableToolName = (name) => typeof name === 'string' && name.trim().length > 0

/**
 * The call id a result message answers.
 *
 * The harness answers a call with a message of its own: role 'tool' plus
 * source.callId. Older transcripts put the result inside the content blocks as a
 * tool-result block carrying toolCallId. Both are read so neither shape loses its
 * pairing.
 */
export function toolResultCallId(message) {
  if (message?.role !== 'tool') return undefined
  const id = message.source?.callId ?? message.toolCallId ?? message.tool_call_id
  return id === undefined || id === null ? undefined : String(id)
}

/**
 * Keep only tool call/result pairs that are complete on **both** sides.
 *
 * A call with no result is a step that was interrupted; sending it makes the
 * conversation invalid for every later turn, because OpenAI-compatible servers require
 * every tool_calls entry to be answered before the next user message. Dropping the
 * pair loses that one step and keeps the rest of the conversation usable.
 */
export function resolveToolPairing(messages) {
  const allResultIds = new Set()
  for (const message of messages) {
    const standalone = toolResultCallId(message)
    if (standalone !== undefined) { allResultIds.add(standalone); continue }
    for (const block of Array.isArray(message.content) ? message.content : []) {
      if (block?.type === 'tool-result') allResultIds.add(String(block.toolCallId))
    }
  }
  const keepCallIds = new Set()
  for (const message of messages) {
    if (message.role !== 'assistant') continue
    const calls = (Array.isArray(message.content) ? message.content : [])
      .filter((block) => block?.type === 'tool-call' && hasUsableToolName(block.name))
    if (calls.length > 0 && calls.every((block) => allResultIds.has(String(block.id)))) {
      for (const block of calls) keepCallIds.add(String(block.id))
    }
  }
  return { keepCallIds, keepResultIds: new Set(keepCallIds) }
}

/**
 * One user-side content array in OpenAI's shape, or undefined when it holds no image
 * and should therefore be sent as a plain string.
 *
 * Images arrive as attachment references that imageUrls resolves to data URLs. A
 * reference that failed to resolve becomes '[image unavailable]' text rather than a
 * missing part -- the model then knows an image was meant to be there, which is better
 * than silently answering as if the message were text-only.
 */
function userContentParts(content, imageUrls) {
  const parts = []
  let hasImage = false
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue
    if (block.type === 'text') {
      parts.push({ type: 'text', text: String(block.text ?? '') })
      continue
    }
    if (block.type === 'image') {
      const attachmentId = block.attachment?.attachmentId
      const url = attachmentId === undefined ? undefined : imageUrls?.get(String(attachmentId))
      parts.push(url === undefined ? { type: 'text', text: '[image unavailable]' } : { type: 'image_url', image_url: { url } })
      hasImage = true
      continue
    }
    if (block.type === 'tool-result' && Array.isArray(block.content)) {
      const inner = userContentParts(block.content, imageUrls)
      if (inner !== undefined) {
        parts.push(...inner)
        hasImage = true
      } else {
        parts.push({ type: 'text', text: contentToText(block.content) })
      }
    }
  }
  return hasImage && parts.length > 0 ? parts : undefined
}

/**
 * The reasoning_content one assistant turn should send back, if any.
 *
 * **Only the newest assistant turn qualifies.** Replaying older thinking is what made a
 * long session unusable rather than what kept it coherent: the model's own prior
 * reasoning is re-derivable from the conversation it is written into, while the payload
 * cost grows linearly with the number of steps and is paid on *every* turn.
 *
 * Measured 2026-11-11 against the live gateway, replayed history with reasoning:
 *
 *     0 turns      -> first token  1.5 s, total  4.2 s
 *     30 turns     -> first token  3.5 s, total 37.6 s
 *     60 turns     -> first token  3.1 s, total 48.4 s
 *     100 turns    -> first token 14.7 s, total 61.3 s  (245 kB body)
 *
 * and an earlier 100-turn replay tripped `503 service is busy`. That curve is exactly
 * the user-visible "message sent but nothing happens for a minute".
 *
 * The newest turn still matters: during a tool round-trip the model has just said "I am
 * calling X to find Y" and needs to still be holding that plan when it reads the result.
 * Dropping every turn would make a tool-using step restart its thinking mid-flight, so
 * the newest one is kept and the cost stays flat instead of accumulating.
 */
function reasoningOf(message, newestAssistantId) {
  if (message.id !== newestAssistantId) return ''
  const content = Array.isArray(message.content) ? message.content : []
  return content
    .filter((block) => block?.type === 'reasoning')
    .map((block) => String(block.text ?? ''))
    .join('')
}

/** The id (or index fallback) of the last assistant message in the request. */
function newestAssistantIdOf(messages) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role === 'assistant') return message.id ?? `@index:${index}`
  }
  return ''
}

/**
 * Convert harness messages into the wire array.
 *
 * Reasoning is carried back for the newest assistant turn only; see {@link reasoningOf}
 * for the measurement behind that rule.
 */
export function toWireMessages(messages, imageUrls) {
  const wire = []
  let pendingToolImages = []
  const flushToolImages = () => {
    if (pendingToolImages.length === 0) return
    wire.push({ role: 'user', content: [{ type: 'text', text: TOOL_RESULT_IMAGE_TEXT }, ...pendingToolImages] })
    pendingToolImages = []
  }
  const { keepCallIds, keepResultIds } = resolveToolPairing(messages)
  const newestAssistantId = newestAssistantIdOf(messages)

  // The identity used above falls back to a positional key when a synthetic message
  // carries no id, so the same fallback has to be applied when reading it back.
  const reasoningFor = (message, index) => reasoningOf(
    { ...message, id: message.id ?? `@index:${index}` },
    newestAssistantId
  )

  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]
    if (message.role === 'assistant') {
      const content = Array.isArray(message.content) ? message.content : []
      const toolCalls = content
        .filter((block) => block?.type === 'tool-call' && keepCallIds.has(String(block.id)))
        .map((block) => ({
          id: String(block.id),
          type: 'function',
          function: { name: String(block.name), arguments: normalizeToolArguments(block.arguments) }
        }))
      const textContent = contentToText(content)
      if (textContent.trim().length === 0 && toolCalls.length === 0) continue
      flushToolImages()
      const reasoning = reasoningFor(message, index)
      wire.push({
        role: 'assistant',
        content: textContent.length === 0 && toolCalls.length > 0 ? null : textContent,
        ...(reasoning.length > 0 ? { reasoning_content: reasoning } : {}),
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {})
      })
      continue
    }
    if (message.role === 'system' || message.role === 'developer') {
      flushToolImages()
      wire.push({ role: 'system', content: contentToText(message.content) })
      continue
    }
    // A tool result arrives as a message of its own and must stay a tool message.
    const resultCallId = toolResultCallId(message)
    if (resultCallId !== undefined) {
      if (!keepResultIds.has(resultCallId)) continue
      let resultText = '(no output)'
      if (imageUrls !== undefined && Array.isArray(message.content)) {
        const resultParts = userContentParts(message.content, imageUrls)
        if (resultParts !== undefined) {
          pendingToolImages.push(...resultParts.filter((part) => part.type !== 'text'))
          const joined = resultParts.filter((part) => part.type === 'text').map((part) => String(part.text)).join('')
          if (joined.length > 0) resultText = joined
        } else {
          resultText = contentToText(message.content) || '(no output)'
        }
      } else {
        resultText = contentToText(message.content) || '(no output)'
      }
      wire.push({ role: 'tool', tool_call_id: resultCallId, content: resultText })
      continue
    }

    const content = Array.isArray(message.content) ? message.content : []
    const toolResults = content.filter((block) => block?.type === 'tool-result')
    const regular = content.filter((block) => block?.type !== 'tool-result')
    const text = contentToText(message.content)
    const parts = userContentParts(regular, imageUrls)
    if (parts !== undefined) {
      flushToolImages()
      wire.push({ role: 'user', content: parts })
    } else if (text.trim().length > 0) {
      flushToolImages()
      wire.push({ role: 'user', content: text })
    }
    for (const result of toolResults) {
      if (!keepResultIds.has(String(result.toolCallId))) continue
      let resultText = '(no output)'
      if (imageUrls !== undefined && Array.isArray(result.content)) {
        const resultParts = userContentParts(result.content, imageUrls)
        if (resultParts !== undefined) {
          pendingToolImages.push(...resultParts.filter((part) => part.type !== 'text'))
          const joined = resultParts.filter((part) => part.type === 'text').map((part) => String(part.text)).join('')
          if (joined.length > 0) resultText = joined
        } else {
          resultText = contentToText(result.content) || '(no output)'
        }
      } else {
        resultText = contentToText(result.content) || '(no output)'
      }
      wire.push({ role: 'tool', tool_call_id: String(result.toolCallId), content: resultText })
    }
  }
  flushToolImages()
  return wire
}
