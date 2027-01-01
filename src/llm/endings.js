/**
 * Classify how a stream ended, and turn the uninteresting cases into one stable answer.
 *
 * The harness acts on the terminal `finish` chunk: `stop` ends the step, `error` fails it
 * (and the retry package may rerun it), `max-tokens` continues it. The gateway is not
 * always explicit about which it meant, so this module applies the rules once:
 *
 *   - `finish_reason: stop|end_turn|stop_sequence` -> stop
 *   - `finish_reason: length`                     -> max-tokens
 *   - `finish_reason: content_filter`             -> error, INVALID_REQUEST (do not retry)
 *   - `finish_reason: tool_calls`                 -> stop (the calls are the answer)
 *   - no `[DONE]` and no `finish_reason`          -> error, TRANSPORT (retryable)
 *   - `[DONE]` with no reason at all              -> stop
 *
 * The one judgement call is the third-from-last rule: a connection dropped mid-answer
 * looks exactly like an empty answer otherwise, and silently accepting it would hand the
 * user a truncated reply with no indication anything went wrong.
 */

/**
 * @param {object} facts
 * @param {boolean} facts.streamEnded    `[DONE]` was seen
 * @param {string|undefined} facts.finishReason
 * @param {boolean} facts.argsTruncated  a tool call's arguments were cut mid-JSON
 * @param {number} facts.orphanCalls     fragments that never carried a tool name
 * @param {number} facts.blockCount      how many blocks were delivered
 * @param {boolean} facts.hasTools       at least one complete tool call was delivered
 * @param {string} provider
 * @returns {{ kind: 'stop'|'error'|'max-tokens', failure?: object, note?: string }}
 */
export function classifyEnding(facts, provider) {
  const { streamEnded, finishReason, argsTruncated, orphanCalls, blockCount, hasTools } = facts

  // The arguments of a tool call were cut mid-JSON: the call cannot be executed, so this
  // step is really a budget truncation (the harness can continue it) rather than an answer.
  if (argsTruncated) {
    return {
      kind: 'max-tokens',
      note: 'args-budget',
      failure: undefined
    }
  }

  if (finishReason === 'length') {
    return { kind: 'max-tokens', note: blockCount === 0 ? 'empty-budget' : 'budget' }
  }

  if (finishReason === 'content_filter') {
    return {
      kind: 'error',
      note: 'filtered',
      failure: { message: `${provider}: 上游以内容审核中断了本次回答（finish_reason=content_filter）`, code: 'INVALID_REQUEST' }
    }
  }

  if (finishReason === 'tool_calls' || hasTools) return { kind: 'stop', note: 'tools' }

  if (finishReason === 'stop' || finishReason === 'end_turn' || finishReason === 'stop_sequence') {
    return { kind: 'stop', note: 'stop' }
  }

  // A call fragment whose name never arrived cannot be announced to the harness, so the
  // step would read as "the model chose to stop" while a call was in flight. That is a
  // transport problem, not an answer.
  if (orphanCalls > 0) {
    return {
      kind: 'error',
      note: 'orphan-tool',
      failure: { message: `${provider}: 收到工具调用分片但没有工具名（finish_reason=${finishReason ?? '(无)'}），可重试`, code: 'TRANSPORT' }
    }
  }

  if (streamEnded) {
    return { kind: 'stop', note: 'done-without-reason' }
  }

  return {
    kind: 'error',
    note: 'cut',
    failure: { message: `${provider}: 响应在 finish_reason/[DONE] 之前中断，可重试`, code: 'TRANSPORT' }
  }
}

/**
 * Whether a tool call's accumulated argument text is syntactically incomplete.
 *
 * Checked by parsing rather than by brace counting: the arguments are a JSON object and
 * nothing else, so "parses" is exactly the right predicate.
 */
export function isTruncatedArguments(text) {
  const trimmed = String(text ?? '').trim()
  if (trimmed.length === 0) return false
  try {
    JSON.parse(trimmed)
    return false
  } catch {
    return true
  }
}

/**
 * Normalize the argument string handed to the harness.
 *
 * The harness expects the raw JSON string; an empty or unparseable one becomes '{}' so
 * the tool sees an empty argument object instead of a parse error.
 */
export function normalizeToolArguments(raw) {
  const trimmed = String(raw ?? '').trim()
  if (trimmed.length === 0) return '{}'
  try {
    const parsed = JSON.parse(trimmed)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? JSON.stringify(parsed) : '{}'
  } catch {
    return '{}'
  }
}
