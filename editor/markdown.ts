// Zero-dependency, XSS-safe Markdown renderer with 1-based source line mapping.

export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function sanitizeHref(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (trimmed.startsWith('#') || trimmed.startsWith('/') || trimmed.startsWith('./') || trimmed.startsWith('../')) {
    return trimmed
  }
  const lower = trimmed.toLowerCase()
  if (lower.startsWith('http://') || lower.startsWith('https://') || lower.startsWith('mailto:')) {
    return trimmed
  }
  return null
}

function renderInline(raw: string): string {
  // 1. Protect inline code spans first
  const codeTokens: string[] = []
  let text = raw.replace(/`([^`\n]+)`/g, (_m, code: string) => {
    const idx = codeTokens.length
    codeTokens.push(`<code>${escapeHtml(code)}</code>`)
    return `\u0000CODE${idx}\u0000`
  })

  // 2. Escape remaining HTML
  text = escapeHtml(text)

  // 3. Links [label](href)
  text = text.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+&quot;[^&]*&quot;)?\)/g, (_m, label: string, href: string) => {
    const decodedHref = href.replace(/&amp;/g, '&')
    const safe = sanitizeHref(decodedHref)
    if (!safe) return label
    const external = /^https?:\/\//i.test(safe)
    const attrs = external ? ' target="_blank" rel="noopener noreferrer"' : ''
    return `<a href="${escapeHtml(safe)}"${attrs}>${label}</a>`
  })

  // 4. Bold, italic, strikethrough
  text = text.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
  text = text.replace(/__([^_]+)__/g, '<strong>$1</strong>')
  text = text.replace(/~~([^~]+)~~/g, '<del>$1</del>')
  text = text.replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, '<em>$1</em>')

  // 5. Restore inline code tokens
  text = text.replace(/\u0000CODE(\d+)\u0000/g, (_m, idxStr: string) => codeTokens[Number(idxStr)] ?? '')

  return text
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed.includes('|') && !trimmed.includes('-')) return false
  const stripped = trimmed.replace(/^\|/, '').replace(/\|$/, '')
  const cells = stripped.split('|')
  return cells.length >= 1 && cells.every((c) => /^\s*:?-{3,}:?\s*$/.test(c))
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  return trimmed.split('|').map((c) => c.trim())
}

function isHorizontalRule(line: string): boolean {
  return /^\s*(?:[-*_]\s*){3,}$/.test(line)
}

function isHeading(line: string): RegExpMatchArray | null {
  return line.match(/^\s{0,3}(#{1,6})\s+(.*)$/)
}

function isFenceStart(line: string): RegExpMatchArray | null {
  return line.match(/^\s{0,3}(`{3,}|~{3,})\s*([^\s`]*)\s*$/)
}

function isListLine(line: string): { ordered: boolean; text: string; task?: boolean } | null {
  const unordered = line.match(/^\s*[-*+]\s+(.*)$/)
  if (unordered) {
    const rest = unordered[1]
    const task = rest.match(/^\[([ xX])\]\s+(.*)$/)
    if (task) {
      return { ordered: false, text: task[2], task: task[1].toLowerCase() === 'x' }
    }
    return { ordered: false, text: rest }
  }
  const ordered = line.match(/^\s*\d+\.\s+(.*)$/)
  if (ordered) {
    return { ordered: true, text: ordered[1] }
  }
  return null
}

// Keep soft-wrapped source lines individually addressable, including inside blockquotes.
function renderLines(lines: string[], start: number): string {
  return lines.map((line, index) => {
    const n = start + index
    return `<span data-source-start="${n}" data-source-end="${n}">${renderInline(line)}</span>`
  }).join('<br />')
}

/**
 * Renders Markdown to sanitized HTML where every block carries
 * `data-source-start` and `data-source-end` 1-based line numbers.
 */
export function renderMarkdownToHtml(markdown: string): string {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n')
  const html: string[] = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]

    // Skip blank lines
    if (!line.trim()) {
      i++
      continue
    }

    // Fenced code block
    const fence = isFenceStart(line)
    if (fence) {
      const startLine = i + 1
      const markerChar = fence[1][0]
      const markerLen = fence[1].length
      const lang = fence[2] ?? ''
      const codeLines: string[] = []
      i++
      while (i < lines.length) {
        const closeMatch = lines[i].match(new RegExp(`^\\s{0,3}${markerChar}{${markerLen},}\\s*$`))
        if (closeMatch) {
          i++
          break
        }
        codeLines.push(lines[i])
        i++
      }
      const endLine = Math.max(startLine, i)
      const langClass = lang ? ` class="lang-${escapeHtml(lang)}"` : ''
      html.push(
        `<pre data-source-start="${startLine}" data-source-end="${endLine}"><code${langClass}>${escapeHtml(codeLines.join('\n'))}</code></pre>`
      )
      continue
    }

    // Heading
    const heading = isHeading(line)
    if (heading) {
      const level = heading[1].length
      const content = heading[2].replace(/\s+#+\s*$/, '')
      const lineNo = i + 1
      html.push(
        `<h${level} data-source-start="${lineNo}" data-source-end="${lineNo}">${renderInline(content)}</h${level}>`
      )
      i++
      continue
    }

    // Horizontal rule
    if (isHorizontalRule(line)) {
      const lineNo = i + 1
      html.push(`<hr data-source-start="${lineNo}" data-source-end="${lineNo}" />`)
      i++
      continue
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const startLine = i + 1
      const quoteLines: string[] = []
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ''))
        i++
      }
      const endLine = i
      html.push(
        `<blockquote data-source-start="${startLine}" data-source-end="${endLine}"><p>${renderLines(quoteLines, startLine)}</p></blockquote>`
      )
      continue
    }

    // GFM Table
    if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const startLine = i + 1
      const headers = splitTableRow(line)
      i += 2
      const rows: { lineNo: number; cells: string[] }[] = []
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        rows.push({ lineNo: i + 1, cells: splitTableRow(lines[i]) })
        i++
      }
      const endLine = i
      const thead = `<thead><tr data-source-start="${startLine}" data-source-end="${startLine}">${headers.map((h) => `<th>${renderInline(h)}</th>`).join('')}</tr></thead>`
      const tbody = rows.length
        ? `<tbody>${rows
            .map(
              (r) =>
                `<tr data-source-start="${r.lineNo}" data-source-end="${r.lineNo}">${r.cells
                  .map((c) => `<td>${renderInline(c)}</td>`)
                  .join('')}</tr>`
            )
            .join('')}</tbody>`
        : ''
      html.push(`<div class="md-table-wrap" data-source-start="${startLine}" data-source-end="${endLine}"><table>${thead}${tbody}</table></div>`)
      continue
    }

    // List
    const listFirst = isListLine(line)
    if (listFirst) {
      const ordered = listFirst.ordered
      const tag = ordered ? 'ol' : 'ul'
      const items: string[] = []
      const listStart = i + 1
      while (i < lines.length) {
        const parsed = isListLine(lines[i])
        if (!parsed || parsed.ordered !== ordered) break
        const lineNo = i + 1
        const checkbox =
          parsed.task !== undefined
            ? `<span class="md-task-box ${parsed.task ? 'checked' : ''}">${parsed.task ? '✓' : ''}</span>`
            : ''
        items.push(
          `<li data-source-start="${lineNo}" data-source-end="${lineNo}">${checkbox}${renderInline(parsed.text)}</li>`
        )
        i++
      }
      html.push(`<${tag} data-source-start="${listStart}" data-source-end="${i}">${items.join('')}</${tag}>`)
      continue
    }

    // Paragraph
    const startLine = i + 1
    const paraLines: string[] = []
    while (
      i < lines.length &&
      lines[i].trim() &&
      !isFenceStart(lines[i]) &&
      !isHeading(lines[i]) &&
      !isHorizontalRule(lines[i]) &&
      !/^\s*>\s?/.test(lines[i]) &&
      !isListLine(lines[i]) &&
      !(lines[i].includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
    ) {
      paraLines.push(lines[i])
      i++
    }
    const endLine = i
    html.push(
      `<p data-source-start="${startLine}" data-source-end="${endLine}">${renderLines(paraLines, startLine)}</p>`
    )
  }

  return html.join('\n')
}
