# 2026-12-12 · Mobile reading workflow

I worked solo. Reusing the desktop CRDTs paid off when I tested a tablet edit against a concurrent desktop edit after a restart. The two replicas converged, and the same highlight embed worked in both.

I initially trusted the TypeScript checks too much. Metro found a missing Babel runtime and a reference to a protocol package that only resolves after compilation. Checking both dependency graphs caught those issues without a native build.

The largest remaining risk is the WebView boundary. The bundled workspace keeps the PDF worker and Loro together, but opening a large paper still transfers the complete file into the renderer. Chromium tests cannot tell me how much memory WebKit will reclaim or how the pen feels while a palm rests on the page. Those are the first things I would measure on an iPad.

## Integrating the new source model

I worked solo on the rebase. Git flagged only the lockfile, but the mobile editor still assumed one PDF and one linked note per source. Type checking exposed the removed APIs. It would have missed a metadata save that silently changed the primary file. I added a test with a second PDF whose document ID sorts first and checked that a title edit keeps both files in their original roles.
