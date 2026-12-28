// The document and its margin share one scroll area. Keep cards in normal flow so
// extra replies extend the page instead of covering the next note.
export function createNoteMargin(article: HTMLElement, margin: HTMLElement, composer: HTMLElement) {
  const marks = new Map<string, HTMLElement>()
  const lines = new Map<number, HTMLElement>()
  const narrow = window.matchMedia('(max-width: 659px)')
  let selection: Range | null = null

  function indexDocument(): void {
    lines.clear()
    marks.clear()
    article.querySelectorAll<HTMLElement>('[data-source-start]').forEach((node) => {
      lines.set(Number(node.dataset.sourceStart), node)
    })
    article.querySelectorAll<HTMLElement>('mark[data-thread-id]').forEach((mark) => {
      const id = mark.dataset.threadId!
      if (!marks.has(id)) {
        marks.set(id, mark)
        mark.tabIndex = 0
        mark.setAttribute('role', 'button')
        mark.setAttribute('aria-label', mark.title)
      }
    })
  }

  function positionCards(): void {
    if (!margin.offsetWidth) return
    const origin = margin.getBoundingClientRect().top
    const gap = parseFloat(getComputedStyle(margin).rowGap) || 0
    const nodes = margin.querySelectorAll<HTMLElement>('[data-thread-card], .composer-card:not(.hidden)')
    // Read geometry once before applying margins. Multi-line selections start
    // at the first rect; line-only notes have no mark to measure.
    const cards = Array.from(nodes, (card) => {
      const target = card === composer ? selection : marks.get(card.dataset.threadCard!)
      const rect = target?.getClientRects()[0] ?? lines.get(Number(card.dataset.line))?.getBoundingClientRect()
      return { card, top: rect ? rect.top - origin : 0, height: card.getBoundingClientRect().height }
    })
    if (!narrow.matches) cards.sort((a, b) => a.top - b.top)
    let bottom = 0
    cards.forEach(({ card, top, height }, index) => {
      const space = narrow.matches ? 0 : Math.max(0, Math.round(top - bottom))
      card.style.order = String(index)
      card.style.marginTop = space + 'px'
      bottom += space + height + gap
    })
  }

  // Observe real content, not the margin itself: the gaps we assign change its height.
  const observer = new ResizeObserver(positionCards)
  function refresh(): void {
    observer.disconnect()
    observer.observe(article)
    observer.observe(composer)
    margin.querySelectorAll('[data-thread-card]').forEach((card) => observer.observe(card))
    positionCards()
  }

  return {
    indexDocument, refresh, positionCards, narrow,
    target: (id: string, line: number) => marks.get(id) ?? lines.get(line),
    setSelection(range: Range | null) { selection = range }
  }
}
