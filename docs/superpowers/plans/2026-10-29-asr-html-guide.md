# ASR HTML Guide Plan

**Goal:** Add a polished Korean HTML reading experience to the existing single-folder delivery.

**Design:** An editorial documentation layout with warm paper, deep teal, restrained orange accents, a persistent sidebar, a quiet serif headline, clear model choices, and dark code blocks. The source Markdown stays authoritative.

**Delivery:** `sample/sagemaker-streaming-asr/index.html`, local `guide-assets/`, and an optional `build_guide.py` with pinned build dependencies. Opening the HTML directly must work without a server or network.

**Constraints:** Preserve deployment code and Markdown snippets; no external runtime/CDN assets; clearly distinguish on-demand endpoint recreation from native scale-to-zero; keep all assets within the existing handoff folder; do not change concurrent work elsewhere.

- [x] Build deterministic Markdown conversion with exact code preservation, local links, stable headings, and pre-rendered diagrams.
- [x] Implement the responsive documentation layout, model navigation, search, copy buttons, deployment-mode preview, and print view.
- [x] Bundle local fonts/diagrams with notices and add a clear HTML entry point to the README.
- [x] Verify file-URL use, zero external requests, model/anchor navigation, search, copy, keyboard behavior, mobile layout, and source parity.
- [x] Inspect desktop/mobile screenshots, address findings, and update the delivery manifest/verification notes.
