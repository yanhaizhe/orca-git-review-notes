import type { AnchorMatchResult, TextAnchor } from './types'

const CONTEXT_WINDOW = 36

/** Build 1-based line start offsets for fast offset <-> line conversion. */
export function buildLineStarts(text: string): number[] {
  const starts: number[] = [0]
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      starts.push(i + 1)
    }
  }
  return starts
}

export function offsetToLine(lineStarts: number[], offset: number): number {
  if (lineStarts.length === 0) return 1
  const clamped = Math.max(0, offset)
  let lo = 0
  let hi = lineStarts.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (lineStarts[mid] <= clamped) {
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return Math.max(1, hi + 1)
}

export function createAnchorFromRange(
  sourceText: string,
  startOffset: number,
  endOffset: number,
  baseCommit?: string
): TextAnchor {
  const safeStart = Math.max(0, Math.min(startOffset, sourceText.length))
  const safeEnd = Math.max(safeStart, Math.min(endOffset, sourceText.length))
  const exact = sourceText.slice(safeStart, safeEnd)
  const prefix = sourceText.slice(Math.max(0, safeStart - CONTEXT_WINDOW), safeStart)
  const suffix = sourceText.slice(safeEnd, Math.min(sourceText.length, safeEnd + CONTEXT_WINDOW))
  const lineStarts = buildLineStarts(sourceText)
  const startLine = offsetToLine(lineStarts, safeStart)
  const endLine = offsetToLine(lineStarts, Math.max(safeStart, safeEnd - 1))

  return {
    exact,
    ...(prefix ? { prefix } : {}),
    ...(suffix ? { suffix } : {}),
    startLine,
    startColumn: safeStart - lineStarts[startLine - 1] + 1,
    endLine,
    ...(baseCommit ? { baseCommit } : {})
  }
}

function suffixSimilarity(a: string, b: string): number {
  if (!a || !b) return 0
  let matched = 0
  const maxLen = Math.min(a.length, b.length)
  for (let i = 1; i <= maxLen; i++) {
    if (a.charCodeAt(a.length - i) === b.charCodeAt(b.length - i)) {
      matched++
    } else {
      break
    }
  }
  return matched / Math.max(a.length, b.length)
}

function prefixSimilarity(a: string, b: string): number {
  if (!a || !b) return 0
  let matched = 0
  const maxLen = Math.min(a.length, b.length)
  for (let i = 0; i < maxLen; i++) {
    if (a.charCodeAt(i) === b.charCodeAt(i)) {
      matched++
    } else {
      break
    }
  }
  return matched / Math.max(a.length, b.length)
}

// Only remove balanced inline delimiters as a last resort. Source offsets
// always refer to the original Markdown, including after collapsed spaces.
function normalizeWithMap(input: string, rendered = false) {
  // When a selection spans an entire formatted run at either edge, include
  // its paired markers as well. Avoid a dangling ** or ](url) in a proposal.
  const opening = new Map<number, { start: number; until: number }>()
  const closing = new Map<number, { from: number; end: number }>()
  const skip = rendered ? new Uint8Array(input.length) : null
  if (skip) {
    // Ordinary inline links keep their visible label and map back to source offsets.
    for (const link of input.matchAll(/(?<![!\\])\[([^\[\]\r\n]+)\]\((?:[^()\r\n]|\([^()\r\n]*\))*\)/g)) {
      const from = link.index + 1
      const until = from + link[1].length
      opening.set(from, { start: link.index, until })
      closing.set(until, { from, end: link.index + link[0].length })
      skip[link.index] = 1
      skip.fill(1, link.index + 1 + link[1].length, link.index + link[0].length)
    }
    for (const span of input.matchAll(/(?<!\\)(\*\*|__|~~|`)(?=\S)([^\n\r]+?)(?<![\s\\])\1/g)) {
      const start = span.index
      const end = start + span[0].length
      const width = span[1].length
      opening.set(start + width, { start, until: end - width })
      closing.set(end - width, { from: start + width, end })
      skip.fill(1, start, start + width)
      skip.fill(1, end - width, end)
    }
  }
  let normalized = ''
  const indexMap: number[] = []
  let prevWasSpace = false
  for (let i = 0; i < input.length; i++) {
    if (skip?.[i]) continue
    const ch = input[i]
    if (/\s/.test(ch)) {
      if (!prevWasSpace && normalized.length > 0) {
        normalized += ' '
        indexMap.push(i)
        prevWasSpace = true
      }
    } else {
      normalized += ch
      indexMap.push(i)
      prevWasSpace = false
    }
  }
  if (normalized.endsWith(' ')) {
    normalized = normalized.slice(0, -1)
    indexMap.pop()
  }
  return { normalized, indexMap, opening, closing }
}

/** The line index and optional whitespace map are shared by every annotation in a document. */
export function createAnchorLocator(text: string, digest?: () => string) {
  const lines = buildLineStarts(text)
  let normalizedText: ReturnType<typeof normalizeWithMap> | undefined
  let renderedText: ReturnType<typeof normalizeWithMap> | undefined

  function match(start: number, end: number, confidence: AnchorMatchResult['confidence']): AnchorMatchResult {
    return {
      matched: true,
      startOffset: start,
      endOffset: end,
      startLine: offsetToLine(lines, start),
      endLine: offsetToLine(lines, Math.max(start, end - 1)),
      confidence
    }
  }

  return (anchor: TextAnchor, onCandidate?: (start: number, end: number) => void): AnchorMatchResult => {
    const exact = anchor.exact
    const line = Math.max(1, anchor.startLine || 1)
    if (!exact) {
      const index = Math.min(lines.length, line) - 1
      return match(lines[index], lines[index + 1] === undefined ? text.length : lines[index + 1] - 1, 'line-fallback')
    }

    // A nearby line is a useful suggestion, but cannot disambiguate a repeated
    // passage by itself. Only a unique context or a verified occurrence can.
    const prefix = (anchor.prefix ?? '').slice(-CONTEXT_WINDOW)
    const suffix = (anchor.suffix ?? '').slice(0, CONTEXT_WINDOW)
    const confirmed = anchor.confirmedDigest && anchor.confirmedDigest === digest?.()
      ? (lines[line - 1] ?? -1) + (anchor.startColumn ?? 1) - 1 : -1
    let best = -1
    let bestEnd = -1
    let context = -1
    let nearest = Infinity
    let ties = 0
    let hits = 0
    function consider(start: number, end: number) {
      onCandidate?.(start, end)
      hits++
      const before = text.slice(Math.max(0, start - prefix.length), start)
      const after = text.slice(end, end + suffix.length)
      const weight = start === confirmed ? 3 :
        suffixSimilarity(before, prefix) + prefixSimilarity(after, suffix)
      if (weight < context) return
      const actualLine = offsetToLine(lines, start)
      const column = start - lines[actualLine - 1] + 1
      const delta = anchor.startColumn ? Math.abs(anchor.startColumn - column) : 0
      const distance = Math.abs(actualLine - line) + delta / (delta + 1)
      ties = weight > context ? 1 : ties + 1
      if (weight > context || distance < nearest) {
        context = weight
        best = start
        bestEnd = end
        nearest = distance
      }
    }

    for (let pos = text.indexOf(exact); pos >= 0; pos = text.indexOf(exact, pos + 1)) {
      consider(pos, pos + exact.length)
    }
    if (hits) {
      const full = context >= (prefix ? 1 : 0) + (suffix ? 1 : 0)
      return match(best, bestEnd, ties > 1 ? 'ambiguous' :
        full && (hits === 1 || prefix || suffix || best === confirmed) ? 'exact' : 'context')
    }

    const needle = normalizeWithMap(exact).normalized
    if (needle.length >= 2) {
      const findNormalized = ({ normalized, indexMap, opening, closing }: ReturnType<typeof normalizeWithMap>) => {
        for (let pos = normalized.indexOf(needle); pos >= 0; pos = normalized.indexOf(needle, pos + 1)) {
          let start = indexMap[pos]
          let end = indexMap[pos + needle.length - 1] + 1
          for (let span = opening.get(start); span && end >= span.until; span = opening.get(start)) start = span.start
          for (let span = closing.get(end); span && start <= span.from; span = closing.get(end)) end = span.end
          consider(start, end)
        }
        return hits ? match(best, bestEnd, ties > 1 ? 'ambiguous' : 'normalized') : null
      }
      const whitespace = findNormalized(normalizedText ??= normalizeWithMap(text))
      if (whitespace) return whitespace
      if (/\*\*|__|~~|`|\]\(/.test(text)) {
        const rendered = findNormalized(renderedText ??= normalizeWithMap(text, true))
        if (rendered) return rendered
      }
    }
    return {
      matched: false,
      startOffset: -1,
      endOffset: -1,
      startLine: line,
      endLine: Math.max(line, anchor.endLine || line),
      confidence: 'orphaned'
    }
  }
}

export function locateAnchorInText(text: string, anchor: TextAnchor): AnchorMatchResult {
  return createAnchorLocator(text)(anchor)
}
