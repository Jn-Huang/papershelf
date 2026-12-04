// Markdown export of a paper's highlights.

/** "Page 3", or "Reading view" for a highlight made there and not yet placed on a PDF page. */
export const highlightPlace = (hl) => (hl.page ? `Page ${hl.page}` : 'Reading view');

export function sortHighlights(highlights) {
  return [...(highlights || [])].sort((a, b) => {
    // Highlights without a page come last, in the order they stand in the paper.
    const pa = a.page || Infinity;
    const pb = b.page || Infinity;
    if (pa !== pb) return pa - pb;
    if (!a.page) return (a.at ?? 1) - (b.at ?? 1) || (a.createdAt || 0) - (b.createdAt || 0);
    // PDF y grows upward, so the larger y is higher on the page.
    const ay = a.rects?.[0]?.[3] ?? 0;
    const by = b.rects?.[0]?.[3] ?? 0;
    if (Math.abs(ay - by) > 2) return by - ay;
    return (a.rects?.[0]?.[0] ?? 0) - (b.rects?.[0]?.[0] ?? 0);
  });
}

export function highlightsMarkdown(paper) {
  const lines = [`# ${paper.title}`, ''];
  const byline = [paper.authors?.join(', '), paper.venue, paper.year].filter(Boolean).join(' · ');
  if (byline) lines.push(byline, '');
  if (paper.url) lines.push(`Source: ${paper.url}`, '');
  if (paper.notes) lines.push('## Notes', '', paper.notes, '');
  const hs = sortHighlights(paper.highlights);
  lines.push(`## Highlights (${hs.length})`, '');
  let page = null;
  for (const hl of hs) {
    if ((hl.page || 0) !== page) {
      page = hl.page || 0;
      lines.push(`### ${highlightPlace(hl)}`, '');
    }
    lines.push(`> ${hl.text.replace(/\s*\n\s*/g, ' ')}`, '');
  }
  if (!hs.length) lines.push('_No highlights yet._', '');
  return lines.join('\n');
}

export function markdownFileName(paper) {
  const base = (paper.fileName || paper.title || 'paper').replace(/\.pdf$/i, '').replace(/[\\/:*?"<>|]/g, ' ').trim();
  return `${base} - highlights.md`;
}
