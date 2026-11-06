const fs = require('node:fs');
const path = require('node:path');

const dir = path.join(__dirname, 'ui');
const template = fs.readFileSync(path.join(dir, 'index.template.html'), 'utf8');
const css = fs.readFileSync(path.join(dir, 'style.css'), 'utf8');
const js = fs.readFileSync(path.join(dir, 'app.js'), 'utf8');
const bundled = require('esbuild').buildSync({ entryPoints: [path.join(dir, 'highlight-entry.js')], bundle: true, write: false, format: 'iife', platform: 'browser', minify: true }).outputFiles[0].text;
if (/<\/style/i.test(css) || /<\/script/i.test(js) || /<\/script/i.test(bundled)) throw new Error('UI 资源包含不安全的结束标签');
const html = template
  .replace('{{brand-icon}}', fs.readFileSync(path.join(__dirname, 'assets', 'plugin.svg'), 'utf8').trim())
  .replace(/\{\{icon:([\w-]+)\}\}/g, (_, name) => fs.readFileSync(path.join(__dirname, 'node_modules', 'lucide-static', 'icons', `${name}.svg`), 'utf8').replace(/<!--[\s\S]*?-->/g, '').trim())
  .replace('<link rel="stylesheet" href="./style.css">', `<style>\n${css}\n</style>`)
  .replace('<script src="./app.js"></script>', `<script>\n${bundled}\n${js}\n</script>`);
if (html === template || /<script[^>]+src=|<link[^>]+stylesheet/i.test(html)) throw new Error('UI 资源内嵌失败');
fs.writeFileSync(path.join(dir, 'index.html'), html);
