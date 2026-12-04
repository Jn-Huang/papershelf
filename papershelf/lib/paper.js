// What a paper record looks like, and how to tell two records describe the same paper.
// No DOM, so every context can use it.

import { newId, listPapers } from './db.js';

const normTitle = (t) => (t || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
/** A URL without its fragment or trailing slash, for comparing addresses. */
export const normUrl = (u) => (u || '').replace(/#.*$/, '').replace(/\/$/, '');

/** Finds a library entry describing the same paper. */
export async function findDuplicate(meta, papers = null) {
  papers = papers || (await listPapers());
  const title = normTitle(meta.title);
  const urls = [meta.url, meta.pdfUrl].map(normUrl).filter(Boolean);
  return papers.find((p) => {
    if (meta.arxivId && p.arxivId === meta.arxivId) return true;
    if (meta.doi && p.doi && p.doi === meta.doi) return true;
    if (urls.length && [p.url, p.pdfUrl, p.stub?.url].map(normUrl).some((u) => u && urls.includes(u))) return true;
    return title.length > 20 && normTitle(p.title) === title;
  }) || null;
}

export function isPdf(bytes) {
  const head = new TextDecoder('latin1').decode(new Uint8Array(bytes, 0, Math.min(1024, bytes.byteLength)));
  return head.includes('%PDF-');
}

export function blankPaper(meta) {
  const now = Date.now();
  return {
    id: newId(),
    title: meta.title || 'Untitled',
    authors: meta.authors || [],
    year: meta.year || null,
    venue: meta.venue || '',
    abstract: meta.abstract || '',
    doi: meta.doi || '',
    arxivId: meta.arxivId || '',
    url: meta.url || '',
    pdfUrl: meta.pdfUrl || '',
    fileName: null,
    fileLoc: null,
    fileSize: 0,
    pages: 0,
    addedAt: now,
    updatedAt: now,
    folderIds: meta.folderIds || [],
    tags: [],
    status: 'unread',
    starred: false,
    highlights: [],
    lastPage: 1,
    zoom: null,
    indexed: false,
  };
}

// --- folders and tags --------------------------------------------------------------

export const byName = (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });

export const childrenOf = (folders, id) => folders.filter((f) => (f.parentId || null) === id).sort(byName);

/** The folder and every folder inside it, at any depth. */
export function descendants(folders, id) {
  const out = new Set([id]);
  const walk = (fid) => { for (const f of folders) if (f.parentId === fid && !out.has(f.id)) { out.add(f.id); walk(f.id); } };
  walk(id);
  return out;
}

/** "Parent / Child" names of a folder. */
export function folderPath(folders, id) {
  const parts = [];
  for (let f = folders.find((x) => x.id === id), guard = 0; f && guard < 20; f = folders.find((x) => x.id === f.parentId), guard++) {
    parts.unshift(f.name);
  }
  return parts.join(' / ');
}

/** [tag, number of papers] pairs, sorted by tag. */
export function allTags(papers) {
  const counts = new Map();
  for (const p of papers) for (const t of p.tags || []) counts.set(t, (counts.get(t) || 0) + 1);
  return [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0], undefined, { sensitivity: 'base' }));
}
