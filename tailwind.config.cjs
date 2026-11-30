// Tailwind 3 configuration. `content` is supplied by scripts/build-css.mjs (it scans index.html without its
// own generated block, plus js/*.js), so this file only needs to hold theme customisation. There is none:
// the app uses stock utilities and arbitrary values, with colours remapped in css/style.css.
module.exports = { content: [], theme: { extend: {} }, plugins: [] };
