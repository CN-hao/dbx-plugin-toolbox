'use strict';

const tools = require('./tools/registry');
const mounted = new Set();
const home = document.getElementById('toolbox-home');
const toolboxTitle = document.title;

function showHome() {
  for (const tool of tools) document.getElementById(`tool-view-${tool.id}`).hidden = true;
  home.hidden = false;
  document.title = toolboxTitle;
}

for (const tool of tools) {
  const tile = document.getElementById(`tool-tile-${tool.id}`);
  const view = document.getElementById(`tool-view-${tool.id}`);
  tile.addEventListener('click', () => {
    home.hidden = true; view.hidden = false;
    try {
      if (!mounted.has(tool.id)) { tool.mount(); mounted.add(tool.id); }
      document.getElementById('toolbox-error').textContent = '';
      document.title = `${tool.name} · ${toolboxTitle}`;
      view.querySelector('[data-tool-home]')?.focus();
    } catch (error) {
      showHome(); document.getElementById('toolbox-error').textContent = `打开${tool.name}失败：${error.message || String(error)}`;
    }
  });
  view.querySelector('[data-tool-home]').addEventListener('click', () => {
    for (const dialog of view.querySelectorAll('dialog[open]')) dialog.close();
    view.dispatchEvent(new Event('tool-hide'));
    showHome(); tile.focus();
  });
}
