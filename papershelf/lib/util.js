// Small DOM and formatting helpers shared by the pages.

/** h('div.row', {onclick, title, dataset:{id}}, child, 'text', [more]) */
export function h(spec, attrs, ...children) {
  const [tag, ...classes] = spec.split('.');
  const el = document.createElement(tag || 'div');
  if (classes.length) el.className = classes.join(' ');
  if (attrs && (typeof attrs !== 'object' || attrs instanceof Node || Array.isArray(attrs))) {
    children.unshift(attrs);
    attrs = null;
  }
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k === 'style' && typeof v === 'object') {
      for (const [prop, val] of Object.entries(v)) {
        if (prop.startsWith('--')) el.style.setProperty(prop, val); else el.style[prop] = val;
      }
    } else if (k in el && k !== 'list') el[k] = v;
    else if (v !== false) el.setAttribute(k, v === true ? '' : v);
  }
  append(el, children);
  return el;
}

function append(el, children) {
  for (const c of children) {
    if (c == null || c === false || c === '') continue;
    if (Array.isArray(c)) append(el, c);
    else el.append(c instanceof Node ? c : String(c));
  }
}

/** replaceChildren that, like h(), flattens arrays and skips null/false. */
export function fill(el, ...children) {
  el.replaceChildren();
  append(el, children);
  return el;
}

export function debounce(fn, ms) {
  let t;
  const wrapped = (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
  wrapped.flush = (...args) => { clearTimeout(t); fn(...args); };
  return wrapped;
}

export function authorLine(authors, max = 3) {
  if (!authors?.length) return '';
  if (authors.length <= max) return authors.join(', ');
  return `${authors.slice(0, max).join(', ')} +${authors.length - max}`;
}

export function shortDate(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleDateString(undefined, sameYear ? { month: 'short', day: 'numeric' } : { year: 'numeric', month: 'short', day: 'numeric' });
}

/** "just now", "5 min ago", "3 h ago", or the date. */
export function ago(ts) {
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 50) return 'just now';
  if (s < 3300) return `${Math.max(1, Math.round(s / 60))} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return shortDate(ts);
}

export const STATUSES = [
  { id: 'unread', label: 'To read' },
  { id: 'reading', label: 'Reading' },
  { id: 'done', label: 'Done' },
];

export const HIGHLIGHT_COLORS = [
  { id: 'yellow', label: 'Yellow', css: '#ffd84d' },
  { id: 'green', label: 'Green', css: '#8fe08a' },
  { id: 'blue', label: 'Blue', css: '#8cc8ff' },
  { id: 'pink', label: 'Pink', css: '#ff9ec4' },
  { id: 'purple', label: 'Purple', css: '#c9a7ff' },
];

export const colorCss = (id) => (HIGHLIGHT_COLORS.find((c) => c.id === id) || HIGHLIGHT_COLORS[0]).css;

export function readerUrl(id, highlightId) {
  const u = new URL('../reader/reader.html', import.meta.url);
  u.searchParams.set('id', id);
  if (highlightId) u.searchParams.set('hl', highlightId);
  return u.href;
}

export function downloadText(filename, text, type = 'text/markdown') {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = h('a', { href: url, download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

/** Inline SVG icons (16px grid, stroke follows text color). */
const ICONS = {
  star: '<path d="M8 1.8l1.9 3.9 4.3.6-3.1 3 .7 4.3L8 11.6l-3.8 2 .7-4.3-3.1-3 4.3-.6z"/>',
  folder: '<path d="M1.8 4.2c0-.7.5-1.2 1.2-1.2h3l1.4 1.6H13c.7 0 1.2.5 1.2 1.2v6.4c0 .7-.5 1.2-1.2 1.2H3c-.7 0-1.2-.5-1.2-1.2z"/>',
  tag: '<path d="M2 2.5h5.2l6.6 6.6-4.7 4.7L2.5 7.2zM5 5.2h.01"/>',
  search: '<circle cx="7" cy="7" r="4.3"/><path d="M10.2 10.2l3.6 3.6"/>',
  plus: '<path d="M8 3v10M3 8h10"/>',
  trash: '<path d="M2.8 4.3h10.4M6.2 4.3V2.8h3.6v1.5M4.2 4.3l.6 8.9h6.4l.6-8.9M6.7 6.8v4M9.3 6.8v4"/>',
  inbox: '<path d="M2 9.2l1.8-5.7h8.4L14 9.2v3.3H2zM2 9.2h3.4l.8 1.5h3.6l.8-1.5H14"/>',
  book: '<path d="M8 4.1C6.6 3 4.6 2.7 2.3 3v9.3c2.3-.3 4.3 0 5.7 1.1 1.4-1.1 3.4-1.4 5.7-1.1V3C11.4 2.7 9.4 3 8 4.1zM8 4.1v9.3"/>',
  stack: '<path d="M8 2.2l6 3-6 3-6-3zM2 8.2l6 3 6-3M2 11.2l6 3 6-3"/>',
  chevron: '<path d="M6 3.5L10.5 8 6 12.5"/>',
  back: '<path d="M9.5 3.5L5 8l4.5 4.5"/>',
  close: '<path d="M4 4l8 8M12 4l-8 8"/>',
  more: '<circle cx="3.5" cy="8" r=".6"/><circle cx="8" cy="8" r=".6"/><circle cx="12.5" cy="8" r=".6"/>',
  panel: '<rect x="2" y="3" width="12" height="10" rx="1.5"/><path d="M10 3v10"/>',
  minus: '<path d="M3 8h10"/>',
  up: '<path d="M3.5 10L8 5.5l4.5 4.5"/>',
  down: '<path d="M3.5 6L8 10.5 12.5 6"/>',
  pen: '<path d="M9.8 3.2l3 3-7 7H2.8v-3zM8.5 4.5l3 3"/>',
  copy: '<rect x="5.5" y="5.5" width="8" height="8" rx="1.3"/><path d="M10.5 5.5V3.8c0-.7-.6-1.3-1.3-1.3H3.8c-.7 0-1.3.6-1.3 1.3v5.4c0 .7.6 1.3 1.3 1.3h1.7"/>',
  download: '<path d="M8 2.5v8M4.8 7.6L8 10.8l3.2-3.2M2.8 13.3h10.4"/>',
  upload: '<path d="M8 10.8v-8M4.8 5.7L8 2.5l3.2 3.2M2.8 13.3h10.4"/>',
  link: '<path d="M6.8 9.2a2.6 2.6 0 003.7 0l2.2-2.2a2.6 2.6 0 00-3.7-3.7l-.9.9M9.2 6.8a2.6 2.6 0 00-3.7 0L3.3 9a2.6 2.6 0 003.7 3.7l.9-.9"/>',
  check: '<path d="M3 8.5l3.2 3.2L13 4.8"/>',
  cloud: '<path d="M4.6 12.5a2.9 2.9 0 01-.4-5.8 3.9 3.9 0 017.5-.6 3.2 3.2 0 01-.2 6.4z"/>',
  sync: '<path d="M13.2 6.2A5.4 5.4 0 003.4 5M2.8 9.8a5.4 5.4 0 009.8 1.2M13.4 2.8v3.4H10M2.6 13.2V9.8H6"/>',
  phone: '<rect x="4.2" y="1.8" width="7.6" height="12.4" rx="1.6"/><path d="M7.2 12h1.6"/>',
  filter: '<path d="M2.2 3.5h11.6L9.4 8.6v4.2l-2.8 1.2V8.6z"/>',
  info: '<circle cx="8" cy="8" r="6"/><path d="M8 7.2v4M8 4.9h.01"/>',
  alert: '<path d="M8 2.2l6.3 11H1.7zM8 6.5v3.2M8 11.6h.01"/>',
};

export function icon(name, { size = 16, fill = false } = {}) {
  const span = document.createElement('span');
  span.className = `icon icon-${name}`;
  span.innerHTML = `<svg viewBox="0 0 16 16" width="${size}" height="${size}" fill="${fill ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || ''}</svg>`;
  return span;
}
