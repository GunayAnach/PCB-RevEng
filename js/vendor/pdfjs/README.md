# PDF.js

`pdf.mjs` and `pdf.worker.mjs` are the matching generic minified builds from the `pdfjs-dist@6.5.438` npm package (`package/build/pdf.min.mjs` and `package/build/pdf.worker.min.mjs`). `LICENSE` is from that package. Keep the main module and worker at the same version. WorkBenchy loads both from its own origin so the repair library and document names are not sent to a third party.
