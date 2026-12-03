'use strict';

const MAX_BYTES = 3 * 1024 * 1024;
const encoder = new TextEncoder();

function hexSQL(value) {
  return Array.from(encoder.encode(value), byte => byte.toString(16).padStart(2, '0')).join('');
}

function quoteIdentifier(value) {
  return '`' + value.replaceAll('`', '``') + '`';
}

function sourcePath(path) {
  return path.startsWith('/') ? path : path.replaceAll('\\', '/');
}

function ensureResult(result) {
  if (!result || result.truncated || !Array.isArray(result.rows) || !Array.isArray(result.columns)) {
    throw new Error('数据库返回结果不完整，已停止对比');
  }
  return result;
}

async function withTimeout(promise, message, timeoutMs = 10000) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), timeoutMs); }),
    ]);
  } finally { clearTimeout(timer); }
}

function mysqlConnections(connections) {
  return connections.filter(item => {
    const type = String(item.dialect || item.dbType || item.databaseType || '').trim().toLowerCase();
    return (type === 'mysql' || type === 'mariadb') && typeof item.id === 'string' && item.id.length > 0;
  });
}

async function getDatabases(query) {
  const result = ensureResult(await query({ sql: 'SHOW DATABASES', maxRows: 5000 }));
  const databases = result.rows.map(row => {
    if (!Array.isArray(row) || typeof row[0] !== 'string' || !row[0]) throw new Error('数据库列表不完整');
    return row[0];
  });
  if (new Set(databases).size !== databases.length) throw new Error('数据库列表包含重复名称');
  const systemDatabases = new Set(['information_schema', 'mysql', 'performance_schema', 'sys']);
  return databases.filter(name => !systemDatabases.has(name.toLowerCase()));
}

function chooseDatabase(databases, previous, configured, filename) {
  if (databases.includes(previous)) return previous;
  if (databases.includes(configured)) return configured;
  const name = (filename || '').split(/[\\/]/).pop().replace(/\.sql$/i, '').toLowerCase();
  if (!name) return databases.length === 1 ? databases[0] : '';
  const exact = databases.find(db => db.toLowerCase() === name);
  if (exact) return exact;
  const matches = databases.filter(db => db.toLowerCase().includes(name));
  return matches.length === 1 ? matches[0] : databases.length === 1 ? databases[0] : '';
}

function matchFilename(databases, filename) {
  const name = (filename || '').split(/[\\/]/).pop().replace(/\.sql$/i, '').toLowerCase();
  if (!name) return '';
  const exact = databases.filter(db => db.toLowerCase() === name);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) return '';
  const matches = databases.filter(db => db.toLowerCase().includes(name));
  return matches.length === 1 ? matches[0] : '';
}

function groupFiles(files, databases) {
  const groups = new Map();
  for (const file of files.filter(item => item.enabled)) {
    if (file.error) throw new Error(`${file.path}：${file.error}`);
    if (file.mappingError) throw new Error(`${file.path}：${file.mappingError}`);
    if (file.targets?.length > 1) {
      for (const target of file.targets) {
        if (!databases.includes(target.database)) throw new Error(`${file.path}：数据库不可访问：${target.database}`);
        groups.set(target.database, `${groups.get(target.database) || ''}\n${target.desiredSql}\n;\n`);
      }
      continue;
    }
    if (!databases.includes(file.database) && (!file.autoCreate || file.explicitDatabase)) throw new Error(`${file.path}：请选择可访问的数据库`);
    if (file.explicitDatabase && file.explicitDatabase !== file.database) throw new Error(`${file.path}：SQL 中指定的数据库 ${file.explicitDatabase} 与选择不一致`);
    groups.set(file.database, `${groups.get(file.database) || ''}\n${file.text}\n${file.text.trimEnd().endsWith(';') ? '' : ';'}\n`);
  }
  if (!groups.size) throw new Error('请选择至少一个 SQL 文件');
  return [...groups].map(([database, desiredSql]) => ({ database, desiredSql }));
}

function databaseFromTemplate(template, path) {
  const filename = path.split(/[\\/]/).pop().replace(/\.sql$/i, '').toLowerCase();
  const name = template.trim().replaceAll('{fileName}', filename);
  if (!name || /[{}]/.test(name)) throw new Error('请输入库名，文件名占位符为 {fileName}');
  if (Array.from(name).length > 64 || /[.\/\\\x00-\x1f\x7f\u{10000}-\u{10ffff}]/u.test(name) || /\s$/.test(name)) throw new Error('生成的库名无效：请勿使用点、路径分隔符或超过 64 个字符');
  if (['mysql', 'information_schema', 'performance_schema', 'sys'].includes(name.toLowerCase())) throw new Error('不能将系统库作为匹配目标');
  return name;
}

function strictDatabaseMapping(databases, template, path, lowerCaseTableNames, explicitDatabase = '') {
  if (explicitDatabase) {
    if (!databases.includes(explicitDatabase)) throw new Error(`SQL 指定的数据库不可访问：${explicitDatabase}`);
    return { database: explicitDatabase, autoCreate: false };
  }
  const database = databaseFromTemplate(template, path);
  if (databases.includes(database)) return { database, autoCreate: false };
  if (lowerCaseTableNames !== 0) {
    const collision = databases.find(name => name.toLowerCase() === database.toLowerCase());
    if (collision) throw new Error(`库名与已有库 ${collision} 仅大小写不同，请修正模板`);
    if (lowerCaseTableNames === 1 && database !== database.toLowerCase()) throw new Error('当前服务器会将库名转换为小写，请使用小写模板');
  }
  return { database, autoCreate: true };
}

function splitStatements(sql) {
  const statements = []; let start = 0, quote = '', block = false, lineComment = false;
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i], next = sql[i + 1];
    if (lineComment) { if (c === '\n') lineComment = false; continue; }
    if (block) { if (c === '*' && next === '/') { block = false; i++; } continue; }
    if (quote) {
      if (c === '\\') { i++; continue; }
      if (c === quote) { if (next === quote) i++; else quote = ''; }
      continue;
    }
    if (c === '/' && next === '*') { block = true; i++; continue; }
    if (c === '#' || (c === '-' && next === '-' && (i + 2 === sql.length || /\s/.test(sql[i + 2])))) { lineComment = true; if (c === '-') i++; continue; }
    if (c === "'" || c === '"' || c === '`') { quote = c; continue; }
    if (c === ';') { statements.push(sql.slice(start, i + 1)); start = i + 1; }
  }
  if (quote || block) throw new Error('SQL 包含未结束的字符串或注释');
  if (sql.slice(start).trim()) statements.push(sql.slice(start));
  return statements;
}

function isEmptySchema(sql) {
  return splitStatements(sql).every(statement => {
    const code = statement.replace(/^(?:\s+|--[^\n]*(?:\n|$)|#[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*/, '').trim();
    return !code || /^SET\s+[\s\S]*;?$/i.test(code);
  });
}

function detectSQLTargets(sql) {
  const mapping = new Map(); let active = '', hasExplicit = false, hasUnbound = false, hasTable = false;
  for (const statement of splitStatements(sql)) {
    const code = statement.replace(/^(?:\s+|--[^\n]*(?:\n|$)|#[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*/, '');
    const use = /^USE\s+(?:`((?:``|[^`])+)`|([\w$-]+))\s*;?\s*$/i.exec(code);
    if (use) { active = (use[1] || use[2]).replaceAll('``', '`'); hasExplicit = true; continue; }
    if (/^USE\b/i.test(code)) throw new Error('无法识别 SQL 中的 USE 语句');
    const table = /^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:(?:`((?:``|[^`])+)`|([\w$-]+))\s*\.\s*)?(?:`(?:``|[^`])+`|[\w$-]+)/i.exec(code);
    const index = /^CREATE\s+(?:UNIQUE\s+)?INDEX\b/i.test(code);
    if (!table && !index) {
      if (/^(?:CREATE|ALTER|DROP|TRUNCATE|RENAME)\b/i.test(code)) throw new Error('结构文件包含暂不支持的数据库对象或变更语句');
      continue;
    }
    if (table) hasTable = true;
    const database = table && (table[1] || table[2]) ? (table[1] || table[2]).replaceAll('``', '`') : active;
    if (table && (table[1] || table[2])) hasExplicit = true;
    if (!database) { hasUnbound = true; continue; }
    mapping.set(database, `${mapping.get(database) || ''}\n${statement}`);
  }
  if (!hasTable) throw new Error('SQL 中未找到可对比的建表语句');
  if (!hasExplicit) return [];
  if (hasUnbound) throw new Error('存在未指定数据库的表，请为其添加 USE 或库名前缀');
  if (!mapping.size) throw new Error('SQL 中未找到可对比的建表语句');
  return [...mapping].map(([database, desiredSql]) => ({ database, desiredSql }));
}

async function getTables(query, database) {
  const sql = `SELECT TABLE_NAME AS table_name FROM information_schema.TABLES WHERE TABLE_SCHEMA = CONVERT(X'${hexSQL(database)}' USING utf8mb4) AND TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_NAME`;
  const result = ensureResult(await query({ database, sql, maxRows: 5000 }));
  const tables = result.rows.map(row => {
    if (!Array.isArray(row) || typeof row[0] !== 'string' || !row[0]) throw new Error('表名读取失败');
    return row[0];
  });
  if (new Set(tables).size !== tables.length) throw new Error('表清单包含重复名称，已停止对比');
  return tables;
}

async function readLowerCaseTableNames(query, database) {
  const variables = ensureResult(await query({ database, sql: 'SELECT @@lower_case_table_names AS lower_case_table_names', maxRows: 1 }));
  const raw = variables.rows[0]?.[0];
  if (raw === null || raw === undefined || !['0', '1', '2'].includes(String(raw))) throw new Error('无法读取 MySQL 表名大小写设置');
  return Number(raw);
}

async function readCurrentSchema(query, database, progress = () => {}) {
  const lowerCaseTableNames = await readLowerCaseTableNames(query, database);
  const tables = await getTables(query, database);
  let current = '';
  for (let index = 0; index < tables.length; index++) {
    progress(index + 1, tables.length);
    const result = ensureResult(await query({ database, sql: `SHOW CREATE TABLE ${quoteIdentifier(database)}.${quoteIdentifier(tables[index])}`, maxRows: 1 }));
    const column = result.columns.findIndex(item => String(item.name).toLowerCase() === 'create table');
    const ddl = result.rows[0]?.[column];
    if (column < 0 || result.rows.length !== 1 || typeof ddl !== 'string' || !/^\s*CREATE\s+TABLE\b/i.test(ddl)) {
      throw new Error(`表 ${tables[index]} 的建表语句不完整`);
    }
    current += ddl.replace(/;\s*$/, '') + ';\n\n';
    if (encoder.encode(current).length > MAX_BYTES) throw new Error('数据库结构超过 3 MiB，原型暂不支持');
  }
  const finalTables = await getTables(query, database);
  if (JSON.stringify(tables) !== JSON.stringify(finalTables)) throw new Error('读取期间表清单发生变化，请重新对比');
  return { currentSql: current, lowerCaseTableNames, tableCount: tables.length };
}

if (typeof module !== 'undefined') module.exports = { mountSchemaDiff, hexSQL, quoteIdentifier, ensureResult, getTables, getDatabases, chooseDatabase, matchFilename, groupFiles, readCurrentSchema, withTimeout, mysqlConnections, splitStatements, detectSQLTargets, isEmptySchema, strictDatabaseMapping };

function mountSchemaDiff() {
  const el = id => document.getElementById(id);
  const controls = ['connection-picker', 'refresh', 'source-picker'];
  let file = null, result = null, busy = false, ready = false, databases = [];
  let folderFiles = null, batch = [], copyTimer, savedMappings = {}, storageAvailable = false, storageQueue = Promise.resolve();
  const workspaces = new Map();
  let currentWorkspaceId = '';
  let workspaceSettings = {}, settings = { strictMatch: false, template: '{fileName}', enableDrops: false }, databasesLoaded = false, lowerCaseTableNames = null;
  let knownConnectionIds = null, workspaceSaveQueue = Promise.resolve(), restoringWorkspace = true, workspaceSaveScheduled = false;
  const saveRevisions = new Map();
  const failedWorkspaceLoads = new Set();
  let linkedSource = null, sourceError = '';
  const choiceButtons = new WeakMap();
  let openChoice = null;

  function closeChoice(restoreFocus = false) {
    if (!openChoice) return;
    const { menu, button } = openChoice;
    openChoice = null; menu.remove(); button.setAttribute('aria-expanded', 'false');
    if (restoreFocus && button.isConnected) button.focus();
  }
  function syncChoice(select, compact = false) {
    let button = choiceButtons.get(select);
    if (!button) {
      select.hidden = true; select.classList.add('choice-native');
      button = document.createElement('button'); button.type = 'button';
      button.className = `choice-trigger${compact ? ' branch-trigger' : ''}`;
      button.setAttribute('role', 'combobox'); button.setAttribute('aria-haspopup', 'listbox'); button.setAttribute('aria-expanded', 'false');
      const label = document.createElement('span'); label.className = 'choice-label'; button.append(label, el('choice-chevron').content.cloneNode(true));
      select.after(button); choiceButtons.set(select, button);
      button.addEventListener('click', () => { if (openChoice?.button === button) closeChoice(); else showChoice(select, button, compact); });
      button.addEventListener('keydown', event => {
        if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(event.key)) { event.preventDefault(); showChoice(select, button, compact); }
      });
    }
    const text = select.options[select.selectedIndex]?.textContent || '选择数据库';
    button.querySelector('.choice-label').textContent = compact ? `（${text}）` : text;
    button.disabled = select.disabled; button.hidden = select.dataset.choiceVisible === 'false';
    button.title = select.title || text;
    button.setAttribute('aria-label', select.getAttribute('aria-label') || text);
    button.setAttribute('aria-invalid', select.getAttribute('aria-invalid') || 'false');
    button.dataset.choiceKey = select.dataset.choiceKey || select.id;
    return button;
  }
  function showChoice(select, button, compact) {
    if (select.disabled || busy) return;
    closeChoice(); closeConnectionMenu(); closeSourceMenu();
    const menu = document.createElement('div'); menu.className = 'choice-menu'; menu.setAttribute('popover', 'manual');
    const search = document.createElement('input'); search.type = 'search'; search.className = 'choice-search';
    search.placeholder = compact ? '搜索分支' : '搜索数据库'; search.setAttribute('aria-label', search.placeholder); search.autocomplete = 'off'; search.spellcheck = false;
    const list = document.createElement('div'); list.className = 'choice-options'; list.setAttribute('role', 'listbox'); list.setAttribute('aria-label', select.getAttribute('aria-label') || search.placeholder);
    list.id = 'active-choice-options'; button.setAttribute('aria-controls', list.id);
    menu.append(search, list); document.body.append(menu);
    openChoice = { menu, button }; button.setAttribute('aria-expanded', 'true');
    const choose = option => {
      const key = button.dataset.choiceKey;
      select.value = option.value; closeChoice(); syncChoice(select, compact);
      select.dispatchEvent(new Event('change'));
      const next = [...document.querySelectorAll('.choice-trigger')].find(item => item.dataset.choiceKey === key);
      if (next && !next.disabled) next.focus();
    };
    const render = () => {
      list.replaceChildren(); const filter = search.value.trim().toLowerCase();
      for (const option of select.options) {
        if (option.disabled || !option.textContent.toLowerCase().includes(filter)) continue;
        const item = document.createElement('button'); item.type = 'button'; item.className = 'choice-option'; item.setAttribute('role', 'option');
        item.setAttribute('aria-selected', String(option.value === select.value));
        const label = document.createElement('span'); label.className = 'choice-option-label';
        label.textContent = option.textContent;
        item.title = option.textContent; item.append(label);
        const check = document.createElement('span'); check.className = 'choice-check';
        if (option.value === select.value) check.append(el('choice-check').content.cloneNode(true));
        item.append(check); item.addEventListener('click', () => choose(option)); list.append(item);
      }
      if (!list.children.length) { const empty = document.createElement('p'); empty.className = 'choice-empty'; empty.textContent = '没有匹配项'; list.append(empty); }
    };
    render();
    search.addEventListener('input', render);
    menu.addEventListener('keydown', event => {
      const options = [...list.querySelectorAll('button')], index = options.indexOf(document.activeElement);
      if (event.key === 'Escape') { event.preventDefault(); closeChoice(true); }
      else if (event.key === 'Tab') { closeChoice(true); }
      else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) && !(document.activeElement === search && ['Home', 'End'].includes(event.key))) {
        event.preventDefault();
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1 : event.key === 'ArrowDown' ? (index + 1) % options.length : (index < 0 ? options.length - 1 : (index - 1 + options.length) % options.length);
        options[next]?.focus();
      }
    });
    if (typeof menu.showPopover === 'function') menu.showPopover();
    const rect = button.getBoundingClientRect(), width = Math.min(Math.max(rect.width, compact ? 280 : 260), window.innerWidth - 16);
    const below = window.innerHeight - rect.bottom - 8, above = rect.top - 8, height = Math.min(320, Math.max(below, above));
    menu.style.width = `${width}px`; menu.style.maxHeight = `${height}px`;
    menu.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - width - 8))}px`;
    menu.style.top = `${below >= Math.min(240, height) ? rect.bottom + 4 : Math.max(8, rect.top - Math.min(menu.getBoundingClientRect().height, height) - 4)}px`;
    search.focus();
  }
  document.addEventListener('pointerdown', event => { if (openChoice && !openChoice.menu.contains(event.target) && !openChoice.button.contains(event.target)) closeChoice(); });
  document.addEventListener('scroll', event => { if (openChoice && !openChoice.menu.contains(event.target)) closeChoice(); }, true);
  window.addEventListener('resize', () => closeChoice());
  document.getElementById('tool-view-schema-diff').addEventListener('tool-hide', () => {
    closeChoice(); closeConnectionMenu(); closeSourceMenu(); void persistWorkspace();
  });

  function renderLinkedSource() {
    el('linked-source').hidden = !linkedSource;
    el('linked-source-path').textContent = linkedSource?.root || '';
    el('linked-source-path').title = linkedSource?.root || '';
    el('linked-source-path').classList.toggle('mapping-error', !!sourceError);
    const select = el('source-branch'), git = linkedSource?.git;
    select.dataset.choiceVisible = String(!!linkedSource && (!!git?.available || !!linkedSource.branch));
    select.replaceChildren(new Option(`工作目录${git?.current ? ` · ${git.current}` : ''}`, ''));
    for (const branch of git?.branches || []) select.add(new Option(branch.name.replace(/（远程引用）$/, ' · 远程'), branch.ref));
    if (linkedSource?.branch && ![...select.options].some(option => option.value === linkedSource.branch)) select.add(new Option(`${linkedSource.branch.replace(/^refs\/(heads|remotes)\//, '')} · 不可用`, linkedSource.branch));
    select.value = linkedSource?.branch || '';
    select.disabled = busy;
    syncChoice(select, true);
  }
  async function updateSourceGit() {
    if (!linkedSource) return;
    const info = await window.dbxPlugin.invoke('source/git', { connectionId: currentWorkspaceId }, { timeoutMs: 60000 });
    const previous = linkedSource.branch || '';
    linkedSource.git = info; linkedSource.branch = info.selected || '';
    if (previous !== linkedSource.branch) invalidate();
    renderLinkedSource();
  }
  async function refreshLinkedSource(relink = false) {
    if (!linkedSource) return;
    const connectionId = currentWorkspaceId;
    status('正在刷新本地 SQL…');
    try {
      await updateSourceGit();
      const listing = await window.dbxPlugin.invoke('source/list', { connectionId }, { timeoutMs: 60000 });
      if (listing.root !== linkedSource.root) throw new Error('来源已变更，请重新关联');
      const prefix = linkedSource.prefix;
      const parentParts = listing.files.map(entry => sourcePath(entry.absolutePath).split('/').slice(0, -1));
      const commonParent = [...(parentParts[0] || [])];
      const windowsSource = !linkedSource.root.startsWith('/');
      const parentKey = parts => windowsSource ? parts.join('/').toLowerCase() : parts.join('/');
      while (commonParent.length && parentParts.some(parts => parentKey(parts.slice(0, commonParent.length)) !== parentKey(commonParent))) commonParent.pop();
      const excluded = new Set(linkedSource.removed || []);
      const byPath = new Map((relink ? [] : folderFiles || []).map(item => [item.path, item]));
      const legacySourcePath = entry => linkedSource.kind === 'files' ? `files/${sourcePath(entry.absolutePath).split('/').pop()}` : `${prefix}/${entry.path}`;
      const availablePaths = new Set(listing.files.filter(item => !item.missing).flatMap(item => [sourcePath(item.absolutePath), legacySourcePath(item)]));
      const missing = [...byPath.keys()].filter(path => !excluded.has(path) && !availablePaths.has(path));
      if (missing.length && !linkedSource.branch && (linkedSource.loadedBranch || '') === '') throw new Error(`源文件已不存在：${missing.join('、')}。请移除对应文件后重试`);
      const loaded = [];
      for (const entry of listing.files) {
        const path = sourcePath(entry.absolutePath);
        const legacyPath = legacySourcePath(entry);
        if (excluded.has(path) || excluded.has(legacyPath)) { excluded.delete(legacyPath); excluded.add(path); continue; }
        if (entry.missing) {
          if (!linkedSource.git?.available) throw new Error(`源文件已不存在：${path}`);
          loaded.push({ path, relativePath: linkedSource.kind === 'files' ? path.split('/').slice(commonParent.length).join('/') : entry.path, text: '', enabled: false, error: linkedSource.branch ? '所选分支中没有此 SQL 文件' : '工作目录中没有此 SQL 文件', explicitDatabase: '' });
          continue;
        }
        let offset = 0; const chunks = [];
        for (;;) {
          const part = await window.dbxPlugin.invoke('source/read', { connectionId, path: entry.path, offset, size: entry.size, modified: entry.modified, commit: listing.commit || '' });
          const bytes = Uint8Array.from(atob(part.data), char => char.charCodeAt(0));
          chunks.push(bytes); offset += bytes.length;
          if (part.eof) break;
          if (!bytes.length || offset > MAX_BYTES) throw new Error(`SQL 文件读取失败：${path}`);
        }
        if (offset !== entry.size) throw new Error(`SQL 文件读取不完整：${path}`);
        const bytes = new Uint8Array(offset); let position = 0;
        for (const chunk of chunks) { bytes.set(chunk, position); position += chunk.length; }
        const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        const old = byPath.get(path) || byPath.get(legacyPath);
        if (old && old.path === legacyPath && !relink) {
          const legacyKey = JSON.stringify([currentWorkspaceId, legacyPath]);
          const key = mappingKey(path);
          if (!savedMappings[key] && savedMappings[legacyKey]) saveMapping(path, savedMappings[legacyKey]);
        }
        const relativePath = linkedSource.kind === 'files' ? path.split('/').slice(commonParent.length).join('/') : entry.path;
        const item = { path, relativePath, text, enabled: old?.enabled ?? true, autoExcluded: old?.autoExcluded, issueSignature: old?.issueSignature, error: '', explicitDatabase: '' };
        try {
          if (isEmptySchema(text)) { item.enabled = false; item.error = '没有表结构，已排除'; }
          else {
            item.targets = detectSQLTargets(text);
            if (item.targets.length === 1) { item.explicitDatabase = item.targets[0].database; item.text = item.targets[0].desiredSql; }
          }
        } catch (error) { item.error = error.message || String(error); }
        loaded.push(item);
      }
      folderFiles = loaded; file = null; batch = []; sourceError = '';
      linkedSource.removed = [...excluded];
      linkedSource.loadedBranch = listing.branch || '';
      linkedSource.commit = listing.commit || '';
      el('source-summary').hidden = true; el('remove-file').hidden = true;
      el('folder-source').hidden = false;
      renderSettings(); remapFiles(); invalidate(); renderLinkedSource();
      status(`已刷新 ${loaded.length} 个 SQL 文件${listing.commit ? ` · ${listing.commit.slice(0, 8)}` : ''}`);
      await persistWorkspace();
    } catch (error) {
      sourceError = error.message || String(error); invalidate(); renderLinkedSource();
      throw new Error(`本地 SQL 刷新失败：${sourceError}`);
    }
  }

  function workspaceSnapshot() {
    const prefix = JSON.stringify([currentWorkspaceId]).slice(0, -1) + ',';
    return {
      version: 1, connectionId: currentWorkspaceId, file, folderFiles, batch, result, linkedSource, databases: [...databases],
      sourceName: el('file-name').textContent, sourceMeta: el('file-meta').textContent,
      sourceVisible: !el('source-summary').hidden, output: el('result-code').textContent,
      summary: el('summary').textContent, settings: { ...settings },
      mappings: Object.fromEntries(Object.entries(savedMappings).filter(([key]) => key.startsWith(prefix))),
    };
  }
  function scheduleWorkspaceSave() {
    if (restoringWorkspace || workspaceSaveScheduled || !currentWorkspaceId) return;
    workspaceSaveScheduled = true;
    queueMicrotask(() => { workspaceSaveScheduled = false; void persistWorkspace(); });
  }
  async function persistWorkspace() {
    const connectionId = currentWorkspaceId;
    if (restoringWorkspace || !connectionId || !knownConnectionIds?.has(connectionId)) return;
    if (failedWorkspaceLoads.has(connectionId)) { el('workspace-save-state').textContent = '恢复失败，未覆盖'; return; }
    const snapshot = workspaceSnapshot(); workspaces.set(connectionId, snapshot);
    const serialized = JSON.stringify(snapshot);
    const revision = (saveRevisions.get(connectionId) || 0) + 1; saveRevisions.set(connectionId, revision);
    el('workspace-save-state').textContent = '正在保存…';
    const task = workspaceSaveQueue.then(async () => {
      if (!knownConnectionIds.has(connectionId)) return;
      const bytes = encoder.encode(serialized);
      if (bytes.length > 64 * 1024 * 1024) throw new Error('工作区快照超过 64 MiB，未保存');
      const { uploadId } = await window.dbxPlugin.invoke('workspace/begin', { connectionId, size: bytes.length });
      try {
        for (let offset = 0; offset < bytes.length; offset += 128 * 1024) {
          const chunk = bytes.subarray(offset, offset + 128 * 1024); let binary = '';
          for (let index = 0; index < chunk.length; index += 8192) binary += String.fromCharCode(...chunk.subarray(index, index + 8192));
          await window.dbxPlugin.invoke('workspace/write', { connectionId, uploadId, offset, data: btoa(binary) });
        }
        await window.dbxPlugin.invoke('workspace/commit', { connectionId, uploadId });
      } catch (error) {
        try { await window.dbxPlugin.invoke('workspace/cancel', { connectionId, uploadId }); } catch {}
        throw error;
      }
    });
    workspaceSaveQueue = task.catch(() => {});
    try {
      await task;
      if (currentWorkspaceId === connectionId && saveRevisions.get(connectionId) === revision) el('workspace-save-state').textContent = '已保存';
    } catch (error) {
      if (currentWorkspaceId === connectionId) {
        el('workspace-save-state').textContent = '保存失败';
        el('storage-hint').hidden = false; el('storage-hint').textContent = `工作区保存失败：${error.message || String(error)}`;
      }
    }
  }
  async function readWorkspace(connectionId) {
    let offset = 0, total = null, revision = ''; const chunks = [];
    for (;;) {
      const part = await window.dbxPlugin.invoke('workspace/read', { connectionId, offset, revision });
      if (!part.exists) { if (offset) throw new Error('工作区快照读取中断'); return null; }
      if (!Number.isInteger(part.size) || part.size <= 0 || part.size > 64 * 1024 * 1024 || (total !== null && total !== part.size)) throw new Error('工作区快照大小无效');
      total = part.size;
      if (typeof part.revision !== 'string' || (revision && revision !== part.revision)) throw new Error('工作区快照在读取期间发生变化');
      revision = part.revision;
      const data = Uint8Array.from(atob(part.data), char => char.charCodeAt(0));
      if (!data.length || offset + data.length > total) throw new Error('工作区快照不完整');
      chunks.push(data); offset += data.length;
      if (part.eof) break;
    }
    if (offset !== total) throw new Error('工作区快照不完整');
    const bytes = new Uint8Array(total); offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    const saved = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (saved.version !== 1 || saved.connectionId !== connectionId || !Array.isArray(saved.batch) || !Array.isArray(saved.databases) || (saved.folderFiles !== null && !Array.isArray(saved.folderFiles))) throw new Error('工作区快照格式无效');
    if ((saved.file !== null && (!saved.file || typeof saved.file.name !== 'string' || typeof saved.file.text !== 'string')) || (saved.folderFiles && (saved.folderFiles.length > 1000 || saved.folderFiles.some(item => !item || typeof item.path !== 'string' || typeof item.text !== 'string' || typeof item.enabled !== 'boolean'))) || saved.batch.some(item => !item || typeof item.database !== 'string' || typeof item.desiredSql !== 'string') || (saved.result && (typeof saved.result.sql !== 'string' || typeof saved.output !== 'string'))) throw new Error('工作区文件或结果格式无效');
    return saved;
  }

  function status(message, error = false) { el('status').textContent = message; el('status-dot').classList.toggle('error', error); }
  function setBusy(value) { busy = value; controls.forEach(id => { el(id).disabled = value; }); if (value) { closeConnectionMenu(); closeSourceMenu(); closeChoice(); } update(); }
  function update() {
    let validInput;
    if (folderFiles) {
      try { groupFiles(folderFiles, databases); validInput = true; } catch { validInput = false; }
    } else validInput = batch.length ? batch.every(item => isEmptySchema(item.desiredSql) || databases.includes(item.database)) : !!file?.database && !file.mappingError;
    el('compare').disabled = busy || !ready || !databasesLoaded || !el('connection').value || !validInput;
    el('source-picker').disabled = busy || !ready || !el('connection').value;
    el('workspace-empty').hidden = !!file || !!folderFiles?.length || !!linkedSource;
    el('remove-file').disabled = busy;
    el('refresh-source').disabled = busy || !linkedSource;
    el('source-branch').disabled = busy || !linkedSource;
    el('database').disabled = busy || !databases.length;
    el('strict-match').disabled = busy || !ready || !currentWorkspaceId;
    el('enable-drops').disabled = el('strict-match').disabled;
    el('open-settings').disabled = busy || !ready || !currentWorkspaceId;
    el('database-template').disabled = busy || !ready || !currentWorkspaceId || !settings.strictMatch;
    el('refresh-databases').disabled = busy || !ready || !el('connection').value;
    el('refresh-detected').disabled = busy || !ready || !el('connection').value;
    const validFiles = (folderFiles || []).filter(item => databasesLoaded && !mappingIssue(item));
    el('select-valid-files').disabled = busy || !validFiles.some(item => !item.enabled) && !(folderFiles || []).some(item => item.enabled && mappingIssue(item));
    el('deselect-files').disabled = busy || !(folderFiles || []).some(item => item.enabled);
    el('file-mappings').querySelectorAll('input, select').forEach(control => { control.disabled = busy || (control.tagName === 'SELECT' && (control.options.length <= 1 || control.dataset.readonly === 'true')); });
    el('file-mappings').querySelectorAll('button').forEach(control => { control.disabled = busy; });
    document.querySelectorAll('select.choice-native').forEach(select => syncChoice(select, select.id === 'source-branch'));
    el('copy').disabled = busy || !result?.sql;
    el('save').disabled = busy || !result?.sql || !window.dbxPlugin?.capabilities?.fileTransfer?.beginSave;
  }
  function invalidate() {
    result = null; el('summary').textContent = '尚未对比'; el('editor-state').textContent = '待生成';
    el('result-code').textContent = ''; el('result').hidden = true; el('empty-state').hidden = false;
    clearTimeout(copyTimer); el('copy-feedback').textContent = ''; update();
    scheduleWorkspaceSave();
  }
  function clearSources() {
    linkedSource = null; sourceError = ''; renderLinkedSource();
    file = null; folderFiles = null; batch = [];
    el('file-name').textContent = '未选择 SQL'; el('file-name').title = '';
    el('file-meta').textContent = '';
    el('source-summary').hidden = true; el('remove-file').hidden = true;
    el('folder-source').hidden = true; el('file-mappings').replaceChildren();
    el('database').value = '';
    invalidate(); updateBatchHint();
  }
  function renderSQL(text) {
    if (text.length <= 512 * 1024 && window.sqlHighlighter) {
      try { el('result-code').innerHTML = window.sqlHighlighter.highlight(text, { language: 'sql' }).value; }
      catch { el('result-code').textContent = text; }
    } else el('result-code').textContent = text;
    el('result').hidden = false; el('empty-state').hidden = true;
  }
  async function activateWorkspace() {
    const nextConnectionId = el('connection').value;
    setBusy(true);
    await persistWorkspace();
    restoringWorkspace = true;
    currentWorkspaceId = nextConnectionId;
    let saved = workspaces.get(currentWorkspaceId);
    try {
      if (!saved && currentWorkspaceId) {
        saved = await readWorkspace(currentWorkspaceId);
        failedWorkspaceLoads.delete(currentWorkspaceId);
        if (saved) {
          const prefix = JSON.stringify([currentWorkspaceId]).slice(0, -1) + ',';
          for (const key of Object.keys(savedMappings)) if (key.startsWith(prefix)) delete savedMappings[key];
          for (const [key, value] of Object.entries(saved.mappings || {})) if (key.startsWith(prefix) && typeof value === 'string') savedMappings[key] = value;
          if (saved.settings) workspaceSettings[currentWorkspaceId] = saved.settings;
          workspaces.set(currentWorkspaceId, saved);
        }
      }
    } catch (error) {
      failedWorkspaceLoads.add(currentWorkspaceId);
      el('storage-hint').hidden = false; el('storage-hint').textContent = `工作区恢复失败：${error.message || String(error)}`;
      el('workspace-save-state').textContent = '恢复失败';
    }
    const stored = workspaceSettings[currentWorkspaceId];
    settings = { strictMatch: (stored?.strictMatch ?? stored?.autoCreate) === true, template: typeof stored?.template === 'string' ? stored.template : '{fileName}', enableDrops: stored?.enableDrops === true };
    databasesLoaded = false; lowerCaseTableNames = null;
    clearSources();
    if (saved) {
      linkedSource = saved.linkedSource || null; sourceError = ''; renderLinkedSource();
      file = saved.file; folderFiles = saved.folderFiles; batch = saved.batch;
      if (file && !folderFiles) {
        const targets = detectSQLTargets(file.text);
        folderFiles = [{ path: `files/${file.name}`, text: targets.length === 1 ? targets[0].desiredSql : file.text, targets, explicitDatabase: targets.length === 1 ? targets[0].database : '', enabled: true, error: '' }];
        file = null; batch = [];
      }
      el('file-name').textContent = saved.sourceName; el('file-name').title = saved.sourceName;
      el('file-meta').textContent = saved.sourceMeta;
      el('source-summary').hidden = true;
      el('remove-file').hidden = !file;
      el('folder-source').hidden = !folderFiles;
    }
    renderSettings(); setDatabases([]);
    const savedDrops = saved?.settings?.enableDrops === true;
    const savedColumnOnly = !savedDrops && saved?.settings?.enableDropColumn === true;
    if (saved?.result && (!settings.strictMatch || saved.settings?.strictMatch === true) && settings.enableDrops === savedDrops && !savedColumnOnly) {
      result = saved.result; renderSQL(saved.output);
      el('summary').textContent = saved.summary; el('editor-state').textContent = '上次结果';
    }
    el('workspace-save-state').textContent = failedWorkspaceLoads.has(currentWorkspaceId) ? '恢复失败，未覆盖' : saved ? '已恢复' : '';
    if (linkedSource) {
      try { await updateSourceGit(); }
      catch (error) { sourceError = error.message || String(error); renderLinkedSource(); status(`读取分支信息失败：${sourceError}`, true); }
    }
    restoringWorkspace = false; setBusy(false);
    const connection = el('connection'), selected = connection.options[connection.selectedIndex];
    el('connection-hint').hidden = !!selected?.value;
    if (selected?.dataset.connected === 'false') {
      status('连接尚未打开，请先在 DBX 中双击连接', true); showConnectionNotice(); return;
    }
    await loadDatabases();
  }
  function closeConnectionMenu() {
    el('connection-menu').hidden = true;
    el('connection-picker').setAttribute('aria-expanded', 'false');
  }
  function closeSourceMenu() {
    el('source-menu').hidden = true;
    el('source-picker').setAttribute('aria-expanded', 'false');
  }
  function showConnectionNotice() {
    const dialog = el('connection-dialog');
    if (!dialog.open) {
      if (typeof dialog.showModal === 'function') dialog.showModal();
      else status('请先在 DBX 中双击连接，连接成功后刷新数据库', true);
    }
  }
  function renderConnections() {
    const select = el('connection'), selected = select.options[select.selectedIndex];
    el('connection-label').textContent = selected?.textContent || '选择 MySQL 连接';
    el('connection-selected-dot').hidden = !selected?.value || selected.dataset.connected !== 'true';
    const menu = el('connection-menu'); menu.replaceChildren();
    for (const option of [...select.options].filter(item => item.value)) {
      const button = document.createElement('button'); button.type = 'button'; button.className = 'connection-option';
      button.setAttribute('role', 'option'); button.setAttribute('aria-selected', String(option.value === select.value));
      const name = document.createElement('span'); name.className = 'connection-name'; name.textContent = option.textContent;
      button.append(name);
      if (option.dataset.connected === 'true') {
        const dot = document.createElement('span'); dot.className = 'connection-dot'; dot.setAttribute('aria-label', '已连接'); button.append(dot);
      }
      button.addEventListener('click', () => {
        select.value = option.value; closeConnectionMenu(); renderConnections();
        select.dispatchEvent(new Event('change'));
      });
      button.addEventListener('keydown', event => {
        const options = [...menu.querySelectorAll('.connection-option')], index = options.indexOf(button);
        if (event.key === 'Escape') { event.preventDefault(); closeConnectionMenu(); el('connection-picker').focus(); }
        else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
          event.preventDefault();
          const next = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1 : event.key === 'ArrowDown' ? (index + 1) % options.length : (index - 1 + options.length) % options.length;
          options[next]?.focus();
        }
      });
      menu.append(button);
    }
    if (!menu.children.length) { const item = document.createElement('div'); item.className = 'connection-option'; item.textContent = '没有可用连接'; menu.append(item); }
  }
  function updateBatchHint() {
    if (folderFiles) {
      const selected = folderFiles.filter(item => item.enabled);
      const missing = selected.filter(item => mappingIssue(item));
      el('single-database').hidden = true; el('detected-databases').hidden = true;
      el('batch-hint').textContent = `已选 ${selected.length}/${folderFiles.length} 个文件${missing.length ? `，${missing.length} 个需要处理` : ''}`;
      return;
    }
    const missing = batch.filter(item => !isEmptySchema(item.desiredSql) && !databases.includes(item.database));
    const empty = batch.filter(item => isEmptySchema(item.desiredSql));
    el('single-database').hidden = !file || batch.length > 0;
    el('detected-databases').hidden = batch.length === 0;
    el('detected-hint').textContent = batch.length ? (!el('connection').value ? `已识别 ${batch.length} 个库，请选择连接` : missing.length ? `已识别 ${batch.length} 个库；不可访问：${missing.map(item => item.database).join('、')}` : `已识别 ${batch.length} 个库${empty.length ? `；空结构跳过：${empty.map(item => item.database).join('、')}` : ''}`) : '';
  }
  function mappingKey(path, templateOverride = false) {
    let normalized = sourcePath(path);
    if (/^(?:[a-z]:\/|\/\/)/i.test(normalized)) normalized = normalized.toLowerCase();
    return JSON.stringify([currentWorkspaceId || el('connection').value, normalized, ...(templateOverride ? ['template-override'] : [])]);
  }
  function existingDatabase(name) {
    if (databases.includes(name)) return name;
    if (lowerCaseTableNames === 1 || lowerCaseTableNames === 2) return databases.find(database => database.toLowerCase() === name?.toLowerCase()) || '';
    return '';
  }
  function renderSettings() {
    const connection = el('connection');
    el('settings-connection').textContent = connection.options[connection.selectedIndex]?.textContent || '';
    el('strict-match').checked = settings.strictMatch;
    el('enable-drops').checked = settings.enableDrops;
    const templateInput = el('database-template'), templateStatus = el('database-template-status');
    templateInput.value = settings.template;
    let message = '开启后可编辑。{fileName} 代表 SQL 文件名。', invalid = false;
    if (settings.strictMatch) {
      const path = file?.name || folderFiles?.[0]?.path || 'example.sql';
      try {
        const name = databaseFromTemplate(settings.template, path);
        message = `${path.split('/').pop()} → ${name}`;
      } catch (error) {
        message = error.message;
        invalid = true;
      }
    }
    templateInput.setAttribute('aria-invalid', String(invalid));
    templateStatus.textContent = message;
    templateStatus.title = message;
  }
  function resolveMapping(path, explicitDatabase) {
    const mapping = { database: '', autoCreate: false, mappingError: '', savedMissing: '', templateMapping: null };
    if (settings.strictMatch) {
      if (databasesLoaded) {
        try { Object.assign(mapping, strictDatabaseMapping(databases, settings.template, path, lowerCaseTableNames, explicitDatabase)); }
        catch (error) { mapping.mappingError = error.message; }
        if (!explicitDatabase) {
          mapping.templateMapping = { database: mapping.database, autoCreate: mapping.autoCreate };
          const saved = savedMappings[mappingKey(path, true)];
          if (saved) {
            mapping.database = databases.includes(saved) ? saved : '';
            mapping.savedMissing = mapping.database ? '' : saved;
            mapping.autoCreate = false;
            mapping.mappingError = '';
          }
        }
      }
    } else {
      const saved = savedMappings[mappingKey(path)];
      mapping.database = saved ? existingDatabase(saved) : matchFilename(databases, path);
      if (saved && databasesLoaded && !mapping.database) mapping.savedMissing = saved;
    }
    return mapping;
  }
  function changeSettings() {
    if (!currentWorkspaceId) return;
    const previousTemplate = settings.template.trim();
    settings = { strictMatch: el('strict-match').checked, template: el('database-template').value, enableDrops: el('enable-drops').checked };
    if (settings.template.trim() !== previousTemplate) {
      const prefix = JSON.stringify([currentWorkspaceId]).slice(0, -1) + ',';
      const overrides = Object.keys(savedMappings).filter(key => key.startsWith(prefix) && key.endsWith(',"template-override"]'));
      for (const key of overrides) delete savedMappings[key];
      if (overrides.length) persistMappings();
    }
    workspaceSettings[currentWorkspaceId] = { ...settings };
    if (storageAvailable) {
      const snapshot = { ...workspaceSettings };
      storageQueue = storageQueue.then(() => window.dbxPlugin.storage.set('workspace-settings-v1', snapshot)).catch(error => {
        el('storage-hint').hidden = false; el('storage-hint').textContent = `工作区设置保存失败：${error.message || String(error)}`;
      });
    }
    renderSettings(); restoreSingleMapping(); remapFiles(); invalidate(); updateBatchHint();
  }
  function saveMapping(path, database, templateOverride = false) {
    const key = mappingKey(path, templateOverride);
    if (database) savedMappings[key] = database;
    else delete savedMappings[key];
    persistMappings();
  }
  function persistMappings() {
    scheduleWorkspaceSave();
    if (storageAvailable) {
      const snapshot = { ...savedMappings };
      storageQueue = storageQueue.then(() => window.dbxPlugin.storage.set('file-database-mappings-v1', snapshot)).catch(error => {
        el('storage-hint').hidden = false; el('storage-hint').textContent = `映射保存失败：${error.message || String(error)}`;
      });
    }
  }
  function setMappingOptions(select, item, placeholder) {
    const template = item.templateMapping;
    select.replaceChildren(new Option(placeholder, ''));
    select.options[0].disabled = !!template?.database;
    for (const name of databases) select.add(new Option(name, name));
    if (template?.autoCreate) select.add(new Option(`${template.database}（待建库）`, template.database));
    select.value = item.database;
  }
  function chooseMapping(path, item, database) {
    const templateDatabase = item.templateMapping?.database;
    saveMapping(path, database === templateDatabase ? '' : database, settings.strictMatch);
    if (settings.strictMatch && database && database !== templateDatabase && database !== item.database) {
      el('template-choice-message').textContent = templateDatabase
        ? `模板目标库为「${templateDatabase}」，本文件将使用你选择的「${database}」。`
        : `库名模板未能确定目标库，本文件将使用你选择的「${database}」。`;
      el('template-choice-dialog').showModal();
    }
  }
  function restoreSingleMapping() {
    if (!file) return;
    Object.assign(file, resolveMapping(`files/${file.name}`));
    const select = el('database');
    select.title = '';
    setMappingOptions(select, file, '选择数据库');
    el('single-mapping-error').hidden = !file.mappingError && !file.savedMissing;
    el('single-mapping-error').textContent = file.mappingError || (file.savedMissing ? `已保存的数据库 ${file.savedMissing} 不可访问，请重新选择` : '');
  }
  function mappingIssue(item) {
    if (item.error) return item.error;
    if (!item.path.replaceAll('\\', '/').split('/').pop().replace(/\.sql$/i, '').trim()) return 'SQL 文件名无效';
    if (!databasesLoaded) return '';
    if (item.targets?.length > 1) {
      const missing = item.targets.filter(target => !databases.includes(target.database));
      return missing.length ? `数据库不可访问：${missing.map(target => target.database).join('、')}` : '';
    }
    return item.mappingError || (item.savedMissing ? `已保存的数据库 ${item.savedMissing} 不可访问，请重新选择` : '') || (item.explicitDatabase && item.database && item.explicitDatabase !== item.database ? `SQL 指定了 ${item.explicitDatabase}，请保持一致` : '') || (!item.database ? '请选择目标数据库' : '');
  }
  function renderMappings() {
    if (!folderFiles) return;
    closeChoice();
    if (!el('source-summary').hidden) el('file-meta').textContent = `${folderFiles.length} 个 SQL 文件`;
    const list = el('file-mappings'); list.replaceChildren();
    for (const item of folderFiles) {
      const row = document.createElement('div'); row.className = `mapping-row${item.enabled ? '' : ' excluded'}`;
      if (item.autoCreate) row.classList.add('auto-create-selected');
      const label = document.createElement('label'); label.className = 'mapping-label';
      const check = document.createElement('input'); check.type = 'checkbox'; check.checked = item.enabled;
      const name = document.createElement('span'); name.className = 'mapping-name'; name.textContent = item.relativePath || item.path.replaceAll('\\', '/').split('/').pop(); name.title = item.path;
      label.append(check, name); row.append(label);
      const remove = document.createElement('button'); remove.type = 'button'; remove.className = 'icon-button remove-file';
      remove.title = `移除 ${name.textContent}`; remove.setAttribute('aria-label', remove.title);
      remove.append(el('remove-icon').content.cloneNode(true));
      remove.addEventListener('click', () => {
        if (linkedSource) linkedSource.removed = [...new Set([...(linkedSource.removed || []), item.path])];
        folderFiles = folderFiles.filter(entry => entry !== item);
        invalidate(); renderMappings();
        status(`已移除 ${name.textContent}`);
      });
      const select = document.createElement('select'); select.setAttribute('aria-label', `${item.path} 的目标数据库`);
      select.dataset.choiceKey = item.path;
      setMappingOptions(select, item, databases.length ? '选择数据库' : '没有可用数据库');
      select.addEventListener('change', () => {
        if (settings.strictMatch && item.explicitDatabase) return;
        chooseMapping(item.path, item, select.value);
        remapFiles(); invalidate();
      });
      check.addEventListener('change', () => { item.enabled = check.checked; item.autoExcluded = false; invalidate(); renderMappings(); });
      if (item.targets?.length > 1) {
        select.replaceChildren(new Option(item.targets.map(target => `${target.database}${databases.includes(target.database) ? '' : '（不可访问）'}`).join('、'), ''));
        select.dataset.readonly = 'true'; select.title = 'SQL 中明确指定了多个数据库';
      } else if (settings.strictMatch && item.explicitDatabase) {
        select.replaceChildren(new Option(item.explicitDatabase, item.database));
        select.dataset.readonly = 'true';
      }
      row.append(select);
      select.title ||= select.options[select.selectedIndex]?.textContent || '选择数据库';
      row.append(remove);
      const issue = mappingIssue(item);
      if (issue) { row.classList.add('has-error'); row.title = issue; select.title = issue; name.title = `${item.path}\n${issue}`; select.setAttribute('aria-invalid', 'true'); }
      syncChoice(select);
      list.append(row);
    }
    updateBatchHint(); update();
  }
  function remapFiles() {
    if (!folderFiles) return;
    for (const item of folderFiles) {
      if (item.targets?.length > 1) { item.autoCreate = false; item.mappingError = ''; }
      else Object.assign(item, resolveMapping(item.path, item.explicitDatabase));
      const issue = mappingIssue(item);
      if (issue && issue !== item.issueSignature && (!settings.strictMatch || item.error) && item.enabled) {
        item.enabled = false;
        item.autoExcluded = true;
      } else if (settings.strictMatch && databasesLoaded && !issue && item.autoExcluded) {
        item.enabled = true;
        item.autoExcluded = false;
      }
      if (databasesLoaded || item.error) item.issueSignature = issue;
    }
    renderMappings();
  }
  function setDatabases(list, previous = '') {
    databases = list;
    const select = el('database');
    select.replaceChildren(new Option(list.length ? '选择数据库' : '没有可用数据库', ''));
    for (const name of list) select.add(new Option(name, name));
    const connection = el('connection');
    const configured = connection.options[connection.selectedIndex]?.dataset.database || '';
    select.value = chooseDatabase(list, previous, configured, file?.name);
    restoreSingleMapping();
    remapFiles();
    updateBatchHint();
    update();
  }
  async function loadDatabases(previous = '') {
    const connectionId = el('connection').value;
    databasesLoaded = false;
    if (!connectionId) { setDatabases([]); el('database').replaceChildren(new Option('请先选择连接', '')); return; }
    setBusy(true); status('正在读取数据库列表，首次访问需要授权');
    try {
      const query = options => window.dbxPlugin.queryData({ ...options, connectionId, timeoutMs: 60000 });
      const list = await getDatabases(query);
      lowerCaseTableNames = await readLowerCaseTableNames(query);
      databasesLoaded = true;
      const connection = el('connection');
      if (connection.value === connectionId && connection.options[connection.selectedIndex]) { connection.options[connection.selectedIndex].dataset.connected = 'true'; renderConnections(); }
      setDatabases(list, previous);
      if (!list.length) status(settings.strictMatch ? '未发现业务数据库，可按模板生成建库脚本' : '未发现可访问的数据库，请检查连接权限', !settings.strictMatch);
      else status(`已读取 ${list.length} 个数据库`);
    } catch (error) {
      databasesLoaded = false;
      setDatabases([]);
      el('database').replaceChildren(new Option('读取失败，请刷新', ''));
      const message = error?.message || String(error);
      status(/Connection is not open/i.test(message) ? '连接尚未打开，请先在 DBX 中打开连接，再刷新数据库' : `读取数据库失败：${message}`, true);
      if (/Connection is not open/i.test(message)) showConnectionNotice();
    } finally { setBusy(false); }
  }
  async function loadConnections() {
    const bridge = window.dbxPlugin;
    if (!bridge?.capabilities?.connectionsApi || !bridge?.capabilities?.dataApi) throw new Error('当前 DBX 不支持连接列表或只读查询接口');
    const connections = await withTimeout(bridge.getConnections(), '读取连接超时，请关闭插件工作台后重试');
    if (!Array.isArray(connections) || connections.some(item => !item || typeof item.id !== 'string' || !item.id)) throw new Error('获取连接列表失败');
    knownConnectionIds = new Set(connections.map(item => item.id));
    try {
      await workspaceSaveQueue;
      await bridge.invoke('workspace/prune', { connectionIds: [...knownConnectionIds] });
      for (const id of workspaces.keys()) if (!knownConnectionIds.has(id)) { workspaces.delete(id); saveRevisions.delete(id); failedWorkspaceLoads.delete(id); }
      let changed = false;
      for (const id of Object.keys(workspaceSettings)) if (!knownConnectionIds.has(id)) { delete workspaceSettings[id]; changed = true; }
      for (const key of Object.keys(savedMappings)) {
        let id;
        try { id = JSON.parse(key)[0]; } catch { id = null; }
        if (!knownConnectionIds.has(id)) { delete savedMappings[key]; changed = true; }
      }
      if (changed && storageAvailable) {
        const values = [['workspace-settings-v1', { ...workspaceSettings }], ['file-database-mappings-v1', { ...savedMappings }]];
        storageQueue = storageQueue.then(async () => { for (const [key, value] of values) await bridge.storage.set(key, value); });
        await storageQueue;
      }
    } catch (error) {
      storageQueue = storageQueue.catch(() => {});
      el('storage-hint').hidden = false; el('storage-hint').textContent = `工作区清理未完成：${error.message || String(error)}`;
    }
    const select = el('connection'), previous = select.value;
    select.replaceChildren(new Option('选择 MySQL 连接', ''));
    const candidates = mysqlConnections(connections);
    for (const item of candidates) {
      const option = new Option(item.name || item.id, item.id);
      option.dataset.database = item.database || '';
      const connected = item.connected ?? item.isConnected;
      if (typeof connected === 'boolean') option.dataset.connected = String(connected);
      select.add(option);
    }
    if ([...select.options].some(option => option.value === previous)) select.value = previous;
    renderConnections();
    if (!connections.length) status('DBX 未返回任何连接，请确认已保存连接后刷新', true);
    else if (!candidates.length) status(`DBX 返回 ${connections.length} 个连接，但没有 MySQL 类型连接`, true);
    else status(`找到 ${candidates.length} 个 MySQL 连接；首次对比时将请求只读授权`);
    if (select.value !== currentWorkspaceId) await activateWorkspace();
    else update();
  }
  async function saveFile() {
    const transfer = window.dbxPlugin.fileTransfer, bytes = encoder.encode(result.sql);
    const target = await transfer.beginSave({ name: `schema-diff-${new Date().toISOString().slice(0, 10)}.sql`, contentType: 'application/sql', size: bytes.length });
    if (!target) return;
    try {
      const chunkSize = Math.min(target.chunkBytes || 256 * 1024, 256 * 1024);
      for (let offset = 0; offset < bytes.length; offset += chunkSize) await transfer.write(target.handleId, offset, bytes.slice(offset, offset + chunkSize));
      await transfer.finish(target.handleId); status('SQL 文件已保存');
    } catch (error) { await transfer.cancel(target.handleId); throw error; }
  }
  el('connection-picker').addEventListener('click', () => {
    if (!el('connection-menu').hidden) { closeConnectionMenu(); return; }
    renderConnections(); el('connection-menu').hidden = false; el('connection-picker').setAttribute('aria-expanded', 'true');
  });
  el('connection-picker').addEventListener('keydown', event => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault(); renderConnections(); el('connection-menu').hidden = false; el('connection-picker').setAttribute('aria-expanded', 'true');
      const options = el('connection-menu').querySelectorAll('button'); options[event.key === 'ArrowDown' ? 0 : options.length - 1]?.focus();
    } else if (event.key === 'Escape') closeConnectionMenu();
  });
  document.addEventListener('click', event => { if (!event.target.closest('.connection-control')) closeConnectionMenu(); });
  document.addEventListener('focusin', event => { if (!event.target.closest('.connection-control')) closeConnectionMenu(); });
  el('source-picker').addEventListener('click', () => {
    if (!el('source-menu').hidden) { closeSourceMenu(); return; }
    el('source-menu').hidden = false; el('source-picker').setAttribute('aria-expanded', 'true');
  });
  el('source-picker').addEventListener('keydown', event => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault(); el('source-menu').hidden = false; el('source-picker').setAttribute('aria-expanded', 'true');
      const options = el('source-menu').querySelectorAll('button'); options[event.key === 'ArrowDown' ? 0 : options.length - 1].focus();
    } else if (event.key === 'Escape') closeSourceMenu();
  });
  el('source-menu').addEventListener('keydown', event => {
    const options = [...el('source-menu').querySelectorAll('button')], index = options.indexOf(document.activeElement);
    if (event.key === 'Escape') { event.preventDefault(); closeSourceMenu(); el('source-picker').focus(); }
    else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault();
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1 : event.key === 'ArrowDown' ? (index + 1) % options.length : (index - 1 + options.length) % options.length;
      options[next].focus();
    }
  });
  document.addEventListener('click', event => { if (!event.target.closest('.source-actions')) closeSourceMenu(); });
  document.addEventListener('focusin', event => { if (!event.target.closest('.source-actions')) closeSourceMenu(); });
  el('dialog-close').addEventListener('click', () => el('connection-dialog').close());
  el('template-choice-close').addEventListener('click', () => el('template-choice-dialog').close());
  el('open-settings').addEventListener('click', () => {
    closeChoice(); closeConnectionMenu(); closeSourceMenu(); renderSettings();
    el('settings-dialog').showModal();
  });
  el('close-settings').addEventListener('click', () => el('settings-dialog').close());
  el('done-settings').addEventListener('click', () => el('settings-dialog').close());
  el('dialog-retry').addEventListener('click', async () => { el('connection-dialog').close(); await loadDatabases(); });
  el('connection').addEventListener('change', activateWorkspace);
  el('strict-match').addEventListener('change', changeSettings);
  el('enable-drops').addEventListener('change', changeSettings);
  el('database-template').addEventListener('input', changeSettings);
  el('remove-file').addEventListener('click', () => { const name = file?.name; clearSources(); status(`已移除 ${name || 'SQL 文件'}`); });
  const sourcePathDialog = el('source-path-dialog'), sourcePaths = el('source-paths'), sourcePathError = el('source-path-error');
  let sourcePathKind;
  async function linkLocalSource(kind, paths) {
    closeSourceMenu(); if (!currentWorkspaceId || busy) return;
    setBusy(true);
    sourcePathError.hidden = true;
    sourcePaths.disabled = el('confirm-source-path').disabled = el('cancel-source-path').disabled = true;
    try {
      const selection = await window.dbxPlugin.invoke(kind === 'files' ? 'source/pick-files' : 'source/pick', { connectionId: currentWorkspaceId, paths }, { timeoutMs: 300000 });
      if (!selection) return;
      if (selection.requiresPaths) {
        sourcePathKind = kind;
        el('source-path-title').textContent = kind === 'files' ? '关联本地文件' : '关联本地目录';
        el('source-path-label').textContent = kind === 'files' ? 'SQL 文件绝对路径（每行一个）' : '目录绝对路径';
        sourcePaths.value = '';
        sourcePaths.rows = kind === 'files' ? 4 : 2;
        sourcePathDialog.showModal();
        return;
      }
      if (sourcePathDialog.open) sourcePathDialog.close();
      linkedSource = { root: selection.root, kind: selection.kind, prefix: kind === 'files' ? 'files' : sourcePath(selection.root).replace(/\/$/, '').split('/').pop() || 'SQL', removed: [] };
      await refreshLinkedSource(true);
    } catch (error) {
      if (sourcePathDialog.open) { sourcePathError.textContent = error.message || String(error); sourcePathError.hidden = false; }
      else status(error.message || String(error), true);
    } finally {
      setBusy(false);
      sourcePaths.disabled = el('confirm-source-path').disabled = el('cancel-source-path').disabled = false;
      if (sourcePathDialog.open) sourcePaths.focus();
    }
  }
  el('source-path-form').addEventListener('submit', event => {
    event.preventDefault();
    const paths = sourcePaths.value.split('\n').filter(path => path.trim());
    if (paths.length) void linkLocalSource(sourcePathKind, paths);
    else { sourcePathError.textContent = '请输入绝对路径'; sourcePathError.hidden = false; sourcePaths.focus(); }
  });
  el('cancel-source-path').addEventListener('click', () => sourcePathDialog.close());
  sourcePathDialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
  el('link-files').addEventListener('click', () => linkLocalSource('files'));
  el('link-folder').addEventListener('click', () => linkLocalSource('directory'));
  el('refresh-source').addEventListener('click', async () => {
    if (!linkedSource || busy) return;
    setBusy(true);
    try { await refreshLinkedSource(); } catch (error) { status(error.message || String(error), true); }
    finally { setBusy(false); }
  });
  el('source-branch').addEventListener('change', async () => {
    if (!linkedSource || busy) return;
    const branch = el('source-branch').value;
    setBusy(true);
    try {
      const info = await window.dbxPlugin.invoke('source/branch', { connectionId: currentWorkspaceId, branch }, { timeoutMs: 60000 });
      linkedSource.git = info; linkedSource.branch = info.selected || '';
      invalidate(); renderLinkedSource();
      await persistWorkspace();
      await refreshLinkedSource();
    } catch (error) { status(error.message || String(error), true); renderLinkedSource(); }
    finally { setBusy(false); }
  });
  el('database').addEventListener('change', () => {
    if (file && !folderFiles && !batch.length && el('connection').value) {
      chooseMapping(`files/${file.name}`, file, el('database').value);
      restoreSingleMapping();
    }
    invalidate();
  });
  el('refresh-databases').addEventListener('click', async () => { const previous = el('database').value; invalidate(); await loadDatabases(previous); });
  el('refresh-detected').addEventListener('click', async () => { invalidate(); await loadDatabases(); });
  el('select-valid-files').addEventListener('click', () => {
    if (busy || !databasesLoaded || !folderFiles) return;
    remapFiles();
    for (const item of folderFiles) { item.enabled = !mappingIssue(item); item.autoExcluded = false; }
    invalidate(); renderMappings();
    status(`已选择 ${folderFiles.filter(item => item.enabled).length} 个无异常 SQL`);
  });
  el('deselect-files').addEventListener('click', () => {
    if (busy || !folderFiles) return;
    for (const item of folderFiles) { item.enabled = false; item.autoExcluded = false; }
    invalidate(); renderMappings(); status('已取消全选');
  });
  el('refresh').addEventListener('click', async () => { setBusy(true); try { if (!window.dbxPlugin) throw new Error('请在 DBX 插件工作台中打开'); await withTimeout(window.dbxPlugin.ready, 'DBX 插件初始化超时，请关闭工作台后重试'); ready = true; await loadConnections(); } catch (error) { status(error.message || String(error), true); } finally { setBusy(false); } });
  let lastConnectionRefresh = 0;
  async function refreshVisibleConnections() {
    if (document.getElementById('tool-view-schema-diff').hidden || !ready || busy || document.visibilityState === 'hidden' || Date.now() - lastConnectionRefresh < 5000) return;
    lastConnectionRefresh = Date.now(); setBusy(true);
    try { await loadConnections(); } catch (error) { status(`连接刷新失败：${error.message || String(error)}`, true); }
    finally { setBusy(false); }
  }
  window.addEventListener('focus', refreshVisibleConnections);
  document.addEventListener('visibilitychange', refreshVisibleConnections);
  el('compare').addEventListener('click', async () => {
    const connectionId = el('connection').value;
    if (linkedSource) {
      setBusy(true);
      try { await refreshLinkedSource(); }
      catch (error) { status(error.message || String(error), true); setBusy(false); return; }
      setBusy(false);
    }
    invalidate(); setBusy(true); status('正在读取数据库结构...');
    try {
      const query = options => window.dbxPlugin.queryData({ ...options, connectionId, timeoutMs: 60000 });
      const collectTargets = () => folderFiles ? groupFiles(folderFiles, databases) : batch.length ? batch : [{ database: file.database, desiredSql: file.text }];
      let targets = settings.strictMatch ? null : collectTargets();
      const available = await getDatabases(query);
      if (settings.strictMatch) lowerCaseTableNames = await readLowerCaseTableNames(query);
      databasesLoaded = true; setDatabases(available);
      targets ??= collectTargets();
      const plannedCreates = new Set((folderFiles || (file ? [file] : [])).filter(item => item.autoCreate && item.enabled !== false).map(item => item.database));
      let statements = 0, skipped = 0, tableCount = 0, created = 0; const parts = [], emptyDatabases = [];
      for (const [position, target] of targets.entries()) {
        const database = settings.strictMatch ? target.database : existingDatabase(target.database) || target.database;
        const { desiredSql } = target;
        if (batch.length && isEmptySchema(desiredSql)) { emptyDatabases.push(database); continue; }
        const createDatabase = !databases.includes(database) && settings.strictMatch && plannedCreates.has(database);
        if (!databases.includes(database) && !createDatabase) throw new Error(`数据库不可访问：${database}`);
        const current = createDatabase ? { currentSql: '', tableCount: 0, lowerCaseTableNames } : await readCurrentSchema(query, database, (index, count) => status(`正在读取 ${database}（${position + 1}/${targets.length}）：${index}/${count} 张表`));
        if (encoder.encode(current.currentSql).length + encoder.encode(desiredSql).length > MAX_BYTES) throw new Error(`${database} 的结构 SQL 总大小超过 3 MiB`);
        status(`正在对比 ${database}（${position + 1}/${targets.length}）`);
        const request = { database, desiredSql, currentSql: current.currentSql, lowerCaseTableNames: current.lowerCaseTableNames, enableDrops: settings.enableDrops };
        if (encoder.encode(JSON.stringify(request)).length > 1900 * 1024) throw new Error(`${database} 的结构数据超过 DBX 消息大小限制`);
        let difference;
        try { difference = await window.dbxPlugin.invoke('schema/diff', request, { timeoutMs: 60000 }); }
        catch (error) { throw new Error(`${database}：${error.message || String(error)}`); }
        if (!difference || typeof difference.sql !== 'string') throw new Error(`${database} 的差异计算返回无效结果`);
        tableCount += current.tableCount; statements += difference.statements; skipped += difference.skipped;
        if (createDatabase) {
          parts.push(`CREATE DATABASE IF NOT EXISTS ${quoteIdentifier(database)};\n\n${difference.sql.trimEnd()}`);
          statements++; created++;
        } else if (difference.sql) parts.push(difference.sql.trimEnd());
      }
      result = { sql: parts.join('\n\n') + (parts.length ? '\n' : ''), statements, skipped };
      const text = result.sql || (emptyDatabases.length === targets.length ? '-- 未对比：所有目标均未定义表结构 --' : '-- 已对比的数据库未发现结构差异 --');
      renderSQL(text);
      el('summary').textContent = `${targets.length - emptyDatabases.length} 个库 · ${tableCount} 张表 · ${result.statements} 条变更 · ${result.skipped} 条跳过${created ? ` · ${created} 个待建库` : ''}${emptyDatabases.length ? ` · ${emptyDatabases.length} 个库未对比` : ''}`;
      el('editor-state').textContent = result.sql ? '待审核' : emptyDatabases.length === targets.length ? '未对比' : '无差异';
      status(emptyDatabases.length ? `空结构未对比：${emptyDatabases.join('、')}${result.skipped ? '；存在被跳过的变更，请审核' : ''}` : result.skipped ? '对比完成，存在被跳过的变更，请审核' : '对比完成');
      scheduleWorkspaceSave();
    } catch (error) { status(error.message || String(error), true); } finally { setBusy(false); }
  });
  el('save').addEventListener('click', async () => { try { await saveFile(); } catch (error) { status(error.message || String(error), true); } });
  el('copy').addEventListener('click', async () => {
    try {
      await window.dbxPlugin.clipboard.writeText(result.sql);
      clearTimeout(copyTimer); el('copy-feedback').textContent = '复制成功'; status('SQL 已复制到剪贴板');
      copyTimer = setTimeout(() => { el('copy-feedback').textContent = ''; }, 4000);
    } catch (error) { el('copy-feedback').textContent = ''; status(`复制失败：${error.message || String(error)}`, true); }
  });
  (async () => { try {
    if (!window.dbxPlugin) throw new Error('请在 DBX 插件工作台中打开');
    await withTimeout(window.dbxPlugin.ready, 'DBX 插件初始化超时，请关闭工作台后重试');
    storageAvailable = !!window.dbxPlugin.capabilities?.storage && !!window.dbxPlugin.storage;
    if (storageAvailable) {
      try {
        const stored = await withTimeout(window.dbxPlugin.storage.get('file-database-mappings-v1'), '读取映射缓存超时');
        if (stored && typeof stored === 'object' && !Array.isArray(stored)) savedMappings = Object.fromEntries(Object.entries(stored).filter(([, value]) => typeof value === 'string'));
        const storedSettings = await withTimeout(window.dbxPlugin.storage.get('workspace-settings-v1'), '读取工作区设置超时');
        if (storedSettings && typeof storedSettings === 'object' && !Array.isArray(storedSettings)) {
          workspaceSettings = Object.fromEntries(Object.entries(storedSettings).filter(([, value]) => value && typeof value === 'object'));
        }
      } catch (error) { storageAvailable = false; el('storage-hint').hidden = false; el('storage-hint').textContent = `无法读取映射缓存：${error.message || String(error)}`; }
    } else { el('storage-hint').hidden = false; el('storage-hint').textContent = 'DBX 前端存储不可用，工作区配置将随本地快照保存。'; }
    ready = true; await loadConnections();
  } catch (error) { el('connection').replaceChildren(new Option('读取连接失败', '')); status(error.message || String(error), true); } finally { update(); } })();
}
