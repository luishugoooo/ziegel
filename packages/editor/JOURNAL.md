# Editor journal

## 2026-12-13 — Sharing the desktop editors

Neon High's review changed where I drew the boundary. The highlight widget reached into Electron, and note links depended on a click listener in Svelte. Both could have survived a clean file move and a passing desktop test. I moved link handling into the editor and made highlight actions explicit host callbacks. Keeping Loro document ownership in the host also lets mobile reuse its existing document.

I put too much weight on matching desktop screenshots early on. The standalone fixture exposed a problem they couldn't show. A host's minimum button height stretched inline links. Testing the package inside a deliberately awkward host was the most useful check of portability, and I would start with that fixture next time.

The remaining uncertainty is input on actual phones. Before enabling editing in mobile, I would exercise composition, selection handles and keyboard dismissal in a long note with tables and highlights on both platforms.

## Follow-up review

Neon High caught the other side of the button-height fix. The reset erased swatch colors and menu padding. Our screenshot comparison had never opened either menu. I lowered the selector specificity and added checks for computed styles. I also separated Markdown list editing from desktop shortcuts and exercised prose links separately from table links. For future editor changes I would test the same operation in each presentation mode, especially when two modes use different DOM elements.
