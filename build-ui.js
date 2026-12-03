const fs = require('fs');
const path = require('path');
const tools = require('./ui/tools/registry');

const dir = path.join(__dirname, 'ui');
const read = filename => fs.readFileSync(path.join(__dirname, filename), 'utf8');
const escape = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
if (new Set(tools.map(tool => tool.id)).size !== tools.length) throw new Error('工具 ID 重复');
for (const tool of tools) if (!/^[a-z][a-z0-9-]*$/.test(tool.id) || !/^[a-z][a-z0-9-]*$/.test(tool.directory)) throw new Error('工具目录或 ID 无效');
const css = [read('ui/fonts/noto-sans-sc.css'), ...tools.map(tool => read(`ui/tools/${tool.directory}/style.css`)), read('ui/style.css')].join('\n');
const bundled = require('esbuild').buildSync({ entryPoints: [path.join(dir, 'app.js')], bundle: true, write: false, format: 'iife', platform: 'browser', minify: false }).outputFiles[0].text;
if (/<\/style/i.test(css) || /<\/script/i.test(bundled)) throw new Error('UI 资源包含不安全的结束标签');
const html = read('ui/index.template.html')
  .replace('{{tool-tiles}}', tools.map(tool => `<button id="tool-tile-${tool.id}" class="tool-tile" type="button" title="${escape(tool.title)}"><span class="tool-tile-icon">${read(tool.icon).trim()}</span><span class="tool-tile-name">${escape(tool.name)}</span></button>`).join('\n'))
  .replace('{{tool-views}}', tools.map(tool => `<section id="tool-view-${tool.id}" class="tool-view" aria-label="${escape(tool.name)}" hidden>${read(`ui/tools/${tool.directory}/view.html`)}</section>`).join('\n'))
  .replaceAll('{{brand-icon}}', read('assets/plugin.svg').trim())
  .replace(/\{\{tool-icon:([\w-]+)\}\}/g, (_, id) => read(tools.find(tool => tool.id === id).icon).trim())
  .replace(/\{\{icon:([\w-]+)\}\}/g, (_, name) => read(`node_modules/lucide-static/icons/${name}.svg`).replace(/<!--[\s\S]*?-->/g, '').trim())
  .replace('<link rel="stylesheet" href="./style.css">', () => `<style>\n${css}\n</style>`)
  .replace('<script src="./app.js"></script>', () => `<script>\n${bundled}\n</script>`);
if (/<script[^>]+src=|<link[^>]+stylesheet|\{\{(?:brand-icon|tool-tiles|tool-views|icon:|tool-icon:)/.test(html)) throw new Error('UI 资源内嵌失败');
fs.writeFileSync(path.join(dir, 'index.html'), html);
