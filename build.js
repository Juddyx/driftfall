#!/usr/bin/env node
/* Inline sim.js + client.js into a single self-contained dist/index.html. */
'use strict';
const fs = require('fs');
const path = require('path');

const root = __dirname;
let html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
for (const file of ['sim.js', 'netcode.js', 'client.js']) {
  const tag = `<script src="${file}"></script>`;
  if (!html.includes(tag)) throw new Error(`index.html is missing ${tag}`);
  // escape "</script" inside the code so it can't close the inline tag early
  const code = fs.readFileSync(path.join(root, file), 'utf8').replace(/<\/script/gi, '<\\/script');
  html = html.replace(tag, () => `<script>\n${code}\n</script>`);
}
fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
const out = path.join(root, 'dist', 'index.html');
fs.writeFileSync(out, html);
console.log(`wrote ${path.relative(root, out)} (${(html.length / 1024).toFixed(1)} KB)`);
