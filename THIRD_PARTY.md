# Third-party code

Papershelf's own code is under the MIT license (see `LICENSE`). These libraries are
bundled unmodified in `papershelf/third_party/`, each with its license file next to it.

| Library | Version | License | Files |
|---|---|---|---|
| [PDF.js](https://github.com/mozilla/pdf.js) (Mozilla) | 6.5.438 | Apache-2.0 | `pdfjs/LICENSE` |
| [KaTeX](https://github.com/KaTeX/KaTeX) | 0.16.47 | MIT | `katex/LICENSE` |
| [DOMPurify](https://github.com/cure53/DOMPurify) (Cure53) | 3.5.0 | Apache-2.0 or MPL-2.0 (your choice) | `dompurify/LICENSE`, `dompurify/LICENSE-MPL` |

PDF.js ships further components with their own licenses, all included in its folder:

- `pdfjs/standard_fonts/`: Foxit fonts from PDFium (`LICENSE_FOXIT`, BSD-style) and Liberation fonts from Red Hat (`LICENSE_LIBERATION`, GPL-2.0 with a font embedding exception).
- `pdfjs/wasm/`: JBIG2 decoder from PDFium, OpenJPEG, qcms and QuickJS, with their licenses (`LICENSE_*`).
- `pdfjs/iccs/`: ICC color profile (`LICENSE`, CC0 1.0).
- `pdfjs/cmaps/`: Adobe character maps (`LICENSE`, BSD-3-Clause style from Adobe).
