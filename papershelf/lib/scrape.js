// Reads bibliographic <meta> tags from a page. This function is injected into
// tabs with chrome.scripting.executeScript, so it must stay self-contained: no
// imports, no references to anything outside its own body.

export function scrapeDoc(doc) {
  doc = doc || document;
  const metas = Array.from(doc.querySelectorAll('meta'));
  const all = (...names) => {
    const wanted = names.map((n) => n.toLowerCase());
    const out = [];
    for (const m of metas) {
      const key = (m.getAttribute('name') || m.getAttribute('property') || '').toLowerCase();
      const val = (m.getAttribute('content') || '').trim();
      if (val && wanted.includes(key)) out.push(val);
    }
    return out;
  };
  const first = (...names) => {
    for (const n of names) {
      const v = all(n)[0];
      if (v) return v;
    }
    return '';
  };
  const abs = (u) => {
    if (!u) return '';
    try { return new URL(u, doc.baseURI || doc.URL).href; } catch { return ''; }
  };

  let authors = all('citation_author');
  if (!authors.length) authors = all('dc.creator', 'dcterms.creator');
  if (authors.length === 1 && /;/.test(authors[0])) {
    authors = authors[0].split(';').map((s) => s.trim()).filter(Boolean);
  }

  let abstract = first('citation_abstract', 'dc.description', 'dcterms.abstract');
  if (!abstract) {
    const el = doc.querySelector('.acl-abstract span, blockquote.abstract, #abstract p, section.abstract p, div.abstract p');
    if (el) abstract = el.textContent.replace(/^\s*Abstract:?\s*/i, '').trim();
  }
  if (!abstract) abstract = first('og:description', 'description');

  let doi = first('citation_doi', 'prism.doi', 'bepress_citation_doi');
  if (!doi) {
    const id = all('dc.identifier', 'dcterms.identifier').find((v) => /10\.\d{4,9}\//.test(v));
    if (id) doi = id;
  }

  return {
    url: doc.URL || '',
    contentType: doc.contentType || '',
    pageTitle: doc.title || '',
    citation: {
      title: first('citation_title', 'dc.title', 'dcterms.title'),
      authors,
      date: first('citation_publication_date', 'citation_date', 'citation_online_date', 'citation_year', 'dc.date', 'prism.publicationdate'),
      venue: first('citation_journal_title', 'citation_conference_title', 'citation_conference', 'citation_inbook_title', 'citation_book_title', 'citation_technical_report_institution', 'prism.publicationname'),
      doi,
      arxivId: first('citation_arxiv_id'),
      pdfUrl: abs(first('citation_pdf_url')),
      abstract,
    },
  };
}
