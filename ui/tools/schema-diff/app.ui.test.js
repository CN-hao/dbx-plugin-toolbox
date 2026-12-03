'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Window } = require('happy-dom');
const hljs = require('highlight.js/lib/core');
hljs.registerLanguage('sql', require('highlight.js/lib/languages/sql'));

async function waitFor(check) {
  for (let i = 0; i < 50; i++) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error('界面状态未按预期更新');
}

test('库名模板允许改选，刷新保留改选，修改模板重新预选', async () => {
  const window = new Window();
  try {
    const view = fs.readFileSync(path.join(__dirname, 'view.html'), 'utf8');
    window.document.write(`<section id="tool-view-schema-diff">${view}</section>`);
    window.Option = function (text, value) { const option = window.document.createElement('option'); option.textContent = text; option.value = value; return option; };
    const sql = 'CREATE TABLE users (id int);', root = '/schemas';
    window.dbxPlugin = {
      ready: Promise.resolve(), capabilities: { connectionsApi: true, dataApi: true, fileTransfer: {} },
      getConnections: async () => [{ id: 'conn', name: '连接', dialect: 'mysql', connected: true }],
      queryData: async ({ sql: query }) => query === 'SHOW DATABASES'
        ? { columns: ['Database'], rows: [['dev_users'], ['other']] }
        : { columns: ['lower_case_table_names'], rows: [[0]] },
      invoke: async method => {
        if (method === 'source/pick') return { root, kind: 'directory' };
        if (method === 'source/list') return { root, files: [{ path: 'users.sql', absolutePath: `${root}/users.sql`, size: sql.length }] };
        if (method === 'source/read') return { data: Buffer.from(sql).toString('base64'), eof: true };
        if (method === 'workspace/read') return { exists: false };
        return {};
      },
    };
    window.eval(fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8') + '\nmountSchemaDiff();');
    const el = id => window.document.getElementById(id);
    const selection = () => el('file-mappings').querySelector('select');
    const selectedLabel = () => selection()?.selectedOptions[0]?.textContent;
    await waitFor(() => el('connection-menu').querySelector('button'));
    el('connection-menu').querySelector('button').click();
    await waitFor(() => !el('strict-match').disabled);
    const templateInput = el('database-template');
    assert.equal(templateInput.disabled, true);
    assert.equal(templateInput.closest('[hidden]'), el('settings-template'));
    el('strict-match').checked = true;
    el('strict-match').dispatchEvent(new window.Event('change'));
    assert.equal(templateInput.disabled, false);
    assert.equal(templateInput.closest('[hidden]'), null);
    el('link-folder').click();
    await waitFor(() => selectedLabel()?.includes('users（待建库）') && !el('refresh-source').disabled);
    const toggleFiles = el('toggle-files');
    const fileCheckbox = () => el('file-mappings').querySelector('input[type="checkbox"]');
    assert.equal(toggleFiles.title, '全不选');
    toggleFiles.click();
    assert.equal(fileCheckbox().checked, false);
    assert.equal(toggleFiles.title, '全选无异常 SQL');
    toggleFiles.click();
    assert.equal(fileCheckbox().checked, true);
    assert.equal(toggleFiles.title, '全不选');
    selection().value = 'other';
    selection().dispatchEvent(new window.Event('change'));
    assert.equal(selectedLabel(), 'other');
    assert.equal(el('template-choice-dialog').open, true);
    assert.match(el('template-choice-message').textContent, /「users」.*「other」/);
    el('template-choice-close').click();
    el('refresh-source').click();
    await waitFor(() => !el('refresh-source').disabled);
    assert.equal(selectedLabel(), 'other');
    assert.equal(el('template-choice-dialog').open, false);
    el('database-template').value = 'dev_{fileName}';
    el('database-template').dispatchEvent(new window.Event('input'));
    assert.equal(selectedLabel(), 'dev_users');
    assert.equal(el('template-choice-dialog').open, false);
    el('database-template').value = '{fileName}';
    el('database-template').dispatchEvent(new window.Event('input'));
    assert.equal(selectedLabel(), 'users（待建库）');
  } finally { await window.happyDOM.abort(); }
});

test('连接状态、未连接提示、SQL 安全高亮和复制提示', async () => {
  const window = new Window();
  try {
    const template = fs.readFileSync(path.join(__dirname, 'view.html'), 'utf8').replace('<script src="./app.js"></script>', '');
    window.document.write(`<section id="tool-view-schema-diff">${template}</section>`);
    window.Option = function (text, value) { const option = window.document.createElement('option'); option.textContent = text; option.value = value; return option; };
    let queries = 0, copied = '';
    const sql = "ALTER TABLE `t` ADD COLUMN `v` varchar(30) DEFAULT '<img src=x>';\n";
    window.sqlHighlighter = hljs;
    window.dbxPlugin = {
      ready: Promise.resolve(),
      capabilities: { connectionsApi: true, dataApi: true, fileTransfer: {} },
      getConnections: async () => [
        { id: 'connected', name: '已打开', dialect: 'mysql', connected: true },
        { id: 'closed', name: '未打开', dialect: 'mysql', connected: false },
      ],
      queryData: async ({ sql: query }) => {
        queries++;
        if (query === 'SHOW DATABASES') return { columns: [{ name: 'Database' }], rows: [['db']], truncated: false };
        if (query.startsWith('SELECT @@')) return { columns: [{ name: 'lower_case_table_names' }], rows: [[0]], truncated: false };
        if (query.startsWith('SELECT TABLE_NAME')) return { columns: [{ name: 'table_name' }], rows: [], truncated: false };
        throw new Error('未预期的查询');
      },
      invoke: async () => ({ sql, statements: 1, skipped: 0 }),
      clipboard: { writeText: async value => { copied = value; } },
    };
    window.eval(fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8') + '\nmountSchemaDiff();');
    const el = id => window.document.getElementById(id);
    let filePickerOpened = 0, folderPickerOpened = 0;
    el('file-input').addEventListener('click', () => { filePickerOpened++; });
    el('folder-input').addEventListener('click', () => { folderPickerOpened++; });
    el('source-picker').click();
    assert.equal(el('source-menu').hidden, false);
    assert.equal(el('source-picker').getAttribute('aria-expanded'), 'true');
    el('pick-file').click();
    assert.equal(filePickerOpened, 1);
    assert.equal(el('source-menu').hidden, true);
    el('source-picker').click();
    el('pick-folder').click();
    assert.equal(folderPickerOpened, 1);
    assert.equal(el('source-menu').hidden, true);
    el('source-picker').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    assert.equal(window.document.activeElement, el('pick-file'));
    el('pick-file').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    assert.equal(window.document.activeElement, el('pick-folder'));
    el('pick-folder').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    assert.equal(el('source-menu').hidden, true);
    assert.equal(window.document.activeElement, el('source-picker'));
    await waitFor(() => el('connection-menu').querySelectorAll('button').length === 2);
    const options = el('connection-menu').querySelectorAll('button');
    assert.equal(options[0].querySelectorAll('.connection-dot').length, 1);
    assert.equal(options[1].querySelectorAll('.connection-dot').length, 0);
    options[1].click();
    assert.equal(el('connection').value, 'closed');
    assert.equal(el('connection').options[el('connection').selectedIndex]?.dataset.connected, 'false');
    assert.equal(el('connection-dialog').open, true);
    assert.equal(queries, 0);
    el('dialog-close').click();
    el('connection-menu').querySelectorAll('button')[0].click();
    await waitFor(() => el('database').value === 'db');
    assert.equal(el('connection-selected-dot').hidden, false);
    const transfer = new window.DataTransfer();
    transfer.items.add(new window.File(['CREATE TABLE t (id int);'], 't.sql', { type: 'text/plain' }));
    el('file-input').files = transfer.files;
    el('file-input').dispatchEvent(new window.Event('change'));
    await waitFor(() => el('file-name').textContent === 't.sql');
    el('database').value = 'db';
    el('database').dispatchEvent(new window.Event('change'));
    await waitFor(() => !el('compare').disabled);
    el('compare').click();
    await waitFor(() => !el('copy').disabled);
    assert.equal(el('result-code').textContent, sql);
    assert.equal(el('result-code').querySelector('img'), null);
    assert.ok(el('result-code').querySelector('.hljs-keyword'));
    el('copy').click();
    await waitFor(() => el('copy-feedback').textContent === '复制成功');
    assert.equal(copied, sql);
  } finally { await window.happyDOM.abort(); }
});

test('单文件切换按文件与连接恢复独立映射，重新打开后仍保留', async () => {
  const stored = {};
  async function openPlugin() {
    const window = new Window();
    window.document.write(`<section id="tool-view-schema-diff">${fs.readFileSync(path.join(__dirname, 'view.html'), 'utf8')}</section>`);
    window.Option = function (text, value) { const option = window.document.createElement('option'); option.textContent = text; option.value = value; return option; };
    window.dbxPlugin = {
      ready: Promise.resolve(), capabilities: { connectionsApi: true, dataApi: true, storage: true, fileTransfer: {} },
      storage: { get: async key => stored[key], set: async (key, value) => { stored[key] = value; } },
      getConnections: async () => ['one', 'two'].map(id => ({ id, name: id, dialect: 'mysql', connected: true })),
      queryData: async () => ({ columns: [{ name: 'Database' }], rows: [['alpha'], ['beta']], truncated: false }),
    };
    window.eval(fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8') + '\nmountSchemaDiff();');
    const el = id => window.document.getElementById(id);
    await waitFor(() => el('connection-menu').querySelectorAll('button').length === 2);
    async function connect(id) {
      el('connection').value = id; el('connection').dispatchEvent(new window.Event('change'));
      await waitFor(() => !el('source-picker').disabled);
    }
    async function selectFile(name) {
      const transfer = new window.DataTransfer();
      transfer.items.add(new window.File(['CREATE TABLE t (id int);'], name));
      el('file-input').files = transfer.files; el('file-input').dispatchEvent(new window.Event('change'));
      await waitFor(() => !el('source-picker').disabled);
    }
    function map(database) { el('database').value = database; el('database').dispatchEvent(new window.Event('change')); }
    return { window, el, connect, selectFile, map };
  }
  const plugin = await openPlugin();
  try {
    await plugin.connect('one'); await plugin.selectFile('custom.sql'); plugin.map('alpha');
    await plugin.selectFile('other.sql'); assert.equal(plugin.el('database').value, '');
    plugin.map('beta');
    await plugin.selectFile('custom.sql'); assert.equal(plugin.el('database').value, 'alpha');
    await plugin.connect('two'); assert.equal(plugin.el('database').value, '');
    plugin.map('beta');
    await plugin.connect('one'); assert.equal(plugin.el('database').value, 'alpha');
    await waitFor(() => stored['file-database-mappings-v1']?.[JSON.stringify(['two', 'files/custom.sql'])] === 'beta');
  } finally { await plugin.window.happyDOM.abort(); }
  const reopened = await openPlugin();
  try {
    await reopened.connect('one'); await reopened.selectFile('other.sql'); assert.equal(reopened.el('database').value, 'beta');
    await reopened.selectFile('custom.sql'); assert.equal(reopened.el('database').value, 'alpha');
    await reopened.connect('two'); assert.equal(reopened.el('database').value, 'beta');
  } finally { await reopened.window.happyDOM.abort(); }
});

test('目录多文件映射按连接持久化，同库合并对比且恢复缓存', async () => {
  const stored = {}, requests = [];
  async function openPlugin(mode = 'folder') {
    const window = new Window();
    const template = fs.readFileSync(path.join(__dirname, 'view.html'), 'utf8').replace('<script src="./app.js"></script>', '');
    window.document.write(`<section id="tool-view-schema-diff">${template}</section>`);
    window.Option = function (text, value) { const option = window.document.createElement('option'); option.textContent = text; option.value = value; return option; };
    window.dbxPlugin = {
      ready: Promise.resolve(), capabilities: { connectionsApi: true, dataApi: true, storage: true, fileTransfer: {} },
      storage: { get: async key => stored[key] || null, set: async (key, value) => { stored[key] = value; } },
      getConnections: async () => [{ id: 'conn', name: '连接', dialect: 'mysql', connected: true }],
      queryData: async ({ sql }) => {
        if (sql === 'SHOW DATABASES') return { columns: [{ name: 'Database' }], rows: [['app'], ['prod-users']], truncated: false };
        if (sql.startsWith('SELECT @@')) return { columns: [{ name: 'lower_case_table_names' }], rows: [[0]], truncated: false };
        if (sql.startsWith('SELECT TABLE_NAME')) return { columns: [{ name: 'table_name' }], rows: [], truncated: false };
        throw new Error('未预期的查询');
      },
      invoke: async (_method, request) => { requests.push(request); return { sql: '', statements: 0, skipped: 0 }; },
    };
    window.eval(fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8') + '\nmountSchemaDiff();');
    const el = id => window.document.getElementById(id);
    await waitFor(() => el('connection-menu').querySelectorAll('button').length === 1);
    el('connection-menu').querySelector('button').click();
    await waitFor(() => el('database').options.length === 3);
    const transfer = new window.DataTransfer();
    for (const [filename, text] of [['users.sql', 'CREATE TABLE users (id int);'], ['extra.sql', 'CREATE TABLE extra (id int);']]) {
      const file = new window.File([text], filename, { type: 'text/plain' });
      if (mode === 'folder') Object.defineProperty(file, 'webkitRelativePath', { value: `schemas/${filename}` });
      transfer.items.add(file);
    }
    if (mode === 'native') {
      const files = [...transfer.files], closed = [];
      window.dbxPlugin.capabilities.fileTransfer.pick = true;
      window.dbxPlugin.fileTransfer = {
        pick: async options => { assert.equal(options.multiple, true); return { files: files.map(item => ({ name: item.name, handleId: item.name, size: item.size })) }; },
        read: async handle => { const bytes = Buffer.from(await files.find(item => item.name === handle).arrayBuffer()); return { dataBase64: bytes.toString('base64'), length: bytes.length, eof: true }; },
        cancel: async handle => { closed.push(handle); },
      };
      el('pick-file').click();
      await waitFor(() => closed.length === 2);
    } else {
      const input = el(mode === 'folder' ? 'folder-input' : 'file-input');
      input.files = transfer.files;
      input.dispatchEvent(new window.Event('change'));
    }
    await waitFor(() => el('file-mappings').querySelectorAll('.mapping-row').length === 2);
    return { window, el };
  }
  const first = await openPlugin();
  try {
    const rows = [...first.el('file-mappings').querySelectorAll('.mapping-row')];
    const extra = rows.find(row => row.textContent.includes('extra.sql'));
    const users = rows.find(row => row.textContent.includes('users.sql'));
    assert.equal(extra.querySelector('select').value, '');
    assert.equal(users.querySelector('select').value, 'prod-users');
    assert.equal(first.el('compare').disabled, true);
    extra.querySelector('select').value = 'prod-users';
    extra.querySelector('select').dispatchEvent(new first.window.Event('change'));
    await waitFor(() => stored['file-database-mappings-v1']);
    assert.equal(first.el('compare').disabled, false);
    first.el('compare').click();
    await waitFor(() => requests.length === 1);
    assert.equal(requests[0].database, 'prod-users');
    assert.match(requests[0].desiredSql, /CREATE TABLE extra/);
    assert.match(requests[0].desiredSql, /CREATE TABLE users/);
  } finally { await first.window.happyDOM.abort(); }
  const second = await openPlugin();
  try {
    const extra = [...second.el('file-mappings').querySelectorAll('.mapping-row')].find(row => row.textContent.includes('extra.sql'));
    assert.equal(extra.querySelector('select').value, 'prod-users');
    assert.equal(second.el('compare').disabled, false);
  } finally { await second.window.happyDOM.abort(); }
  for (const mode of ['files', 'native']) {
    const plugin = await openPlugin(mode);
    try {
      const rows = [...plugin.el('file-mappings').querySelectorAll('.mapping-row')];
      assert.equal(rows.find(row => row.textContent.includes('users.sql')).querySelector('select').value, 'prod-users');
      assert.equal(rows.find(row => row.textContent.includes('extra.sql')).querySelector('select').value, '');
      assert.equal(plugin.el('compare').disabled, true);
      const select = rows.find(row => row.textContent.includes('extra.sql')).querySelector('select');
      select.value = 'app'; select.dispatchEvent(new plugin.window.Event('change'));
      assert.equal(plugin.el('compare').disabled, false);
      plugin.el('compare').click();
      const count = requests.length;
      await waitFor(() => requests.length === count + 2);
      assert.deepEqual(requests.slice(-2).map(item => item.database).sort(), ['app', 'prod-users']);
      delete stored['file-database-mappings-v1'][JSON.stringify(['conn', 'files/extra.sql'])];
    } finally { await plugin.window.happyDOM.abort(); }
  }
});
