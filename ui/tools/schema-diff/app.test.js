'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hexSQL, quoteIdentifier, readCurrentSchema, withTimeout, mysqlConnections, getDatabases, chooseDatabase, matchFilename, groupFiles, detectSQLTargets, isEmptySchema, strictDatabaseMapping } = require('./app');

test('只跳过空结构，其他 SQL 仍需交给解析器检查', () => {
  assert.equal(isEmptySchema('SET NAMES utf8mb4;\nSET FOREIGN_KEY_CHECKS = 0;\nSET FOREIGN_KEY_CHECKS = 1;'), true);
  assert.equal(isEmptySchema('-- 暂无建表语句\n'), true);
  assert.equal(isEmptySchema('SET NAMES utf8mb4;\nCREATE TABLE t (id int);'), false);
  assert.equal(isEmptySchema('INSERT INTO t VALUES (1);'), false);
  assert.equal(isEmptySchema('CREATE TABLE (invalid);'), false);
});

test('普通 SQL 无库名时由用户选库；USE 或库名前缀自动分库', () => {
  assert.deepEqual(detectSQLTargets('CREATE TABLE t (id int);'), []);
  const sql = "-- USE fake;\nUSE `db-one`;\nCREATE TABLE t (s varchar(20) DEFAULT 'a;b');\nUSE `db-two`; CREATE TABLE t (id int);";
  const targets = detectSQLTargets(sql);
  assert.deepEqual(targets.map(item => item.database), ['db-one', 'db-two']);
  assert.match(targets[0].desiredSql, /'a;b'/);
  assert.deepEqual(detectSQLTargets('CREATE TABLE `one`.`t` (id int); CREATE TABLE `two`.`t` (id int);').map(item => item.database), ['one', 'two']);
  assert.throws(() => detectSQLTargets('CREATE TABLE t (id int); USE `db`; CREATE TABLE u (id int);'), /未指定数据库/);
  assert.throws(() => detectSQLTargets('USE db; CREATE VIEW v AS SELECT 1;'), /暂不支持/);
});

test('自动选择默认数据库或包含结构文件名的数据库，不猜测存在歧义的数据库', () => {
  assert.equal(chooseDatabase(['mountain-player', 'mountain-match'], '', 'mountain-match', 'Player.sql'), 'mountain-match');
  assert.equal(chooseDatabase(['mountain-player', 'mountain-match'], '', '', 'Player.sql'), 'mountain-player');
  assert.equal(chooseDatabase(['prod-Player-db'], '', '', 'player.SQL'), 'prod-Player-db');
  assert.equal(chooseDatabase(['player', 'prod-player-db'], '', '', 'PLAYER.sql'), 'player');
  assert.equal(chooseDatabase(['a-player', 'b-player'], '', '', 'Player.sql'), '');
  assert.equal(chooseDatabase(['only'], '', '', ''), 'only');
  assert.equal(chooseDatabase(['a', 'b'], 'b', 'a', ''), 'b');
});

test('目录文件优先精确匹配，包含匹配不唯一或无匹配时不猜测', () => {
  assert.equal(matchFilename(['player', 'prod-player'], 'SQL/Player.sql'), 'player');
  assert.equal(matchFilename(['prod-player'], 'SQL/Player.sql'), 'prod-player');
  assert.equal(matchFilename(['prod_player'], 'SQL/Player.sql'), 'prod_player');
  assert.equal(matchFilename(['prod-player-db'], 'SQL/PLAYER.sql'), 'prod-player-db');
  assert.equal(matchFilename(['a-player', 'b-player'], 'Player.sql'), '');
  assert.equal(matchFilename(['only'], 'other.sql'), '');
});

test('严格匹配按当前模板和库列表计算，拒绝大小写冲突及不可访问的显式库名', () => {
  const databases = ['prod-users', 'dev_users', 'Users'];
  assert.deepEqual(strictDatabaseMapping(databases, '{fileName}', 'SQL/Users.sql', 0), { database: 'users', autoCreate: true });
  assert.deepEqual(strictDatabaseMapping(databases, 'dev_{fileName}', 'SQL/Users.sql', 0), { database: 'dev_users', autoCreate: false });
  assert.deepEqual(strictDatabaseMapping([...databases, 'users'], '{fileName}', 'SQL/Users.sql', 0), { database: 'users', autoCreate: false });
  assert.deepEqual(strictDatabaseMapping(databases, 'new_db', 'SQL/Users.sql', 0, 'Users'), { database: 'Users', autoCreate: false });
  assert.throws(() => strictDatabaseMapping(databases, '{fileName}', 'SQL/Users.sql', 2), /仅大小写不同/);
  assert.throws(() => strictDatabaseMapping(databases, 'NEW', 'SQL/Users.sql', 1), /使用小写模板/);
  assert.throws(() => strictDatabaseMapping(databases, '{fileName}', 'SQL/Users.sql', 0, 'missing'), /不可访问/);
});

test('同库文件合并并拒绝未匹配、错误和显式库名冲突', () => {
  const files = [
    { path: 'one.sql', database: 'db', text: 'CREATE TABLE one (id int)', enabled: true },
    { path: 'two.sql', database: 'db', text: 'CREATE TABLE two (id int);', enabled: true },
    { path: 'three.sql', database: '', text: '', enabled: false },
  ];
  const result = groupFiles(files, ['db']);
  assert.equal(result.length, 1);
  assert.match(result[0].desiredSql, /one \(id int\)\n;\n/);
  assert.match(result[0].desiredSql, /CREATE TABLE two/);
  assert.throws(() => groupFiles([{ ...files[0], database: '' }], ['db']), /请选择可访问/);
  assert.throws(() => groupFiles([{ ...files[0], error: '错误' }], ['db']), /错误/);
  assert.throws(() => groupFiles([{ ...files[0], explicitDatabase: 'other' }], ['db']), /不一致/);
  assert.throws(() => groupFiles([files[2]], ['db']), /至少一个/);
  const pending = files.slice(0, 2).map(file => ({ ...file, autoCreate: true }));
  assert.equal(groupFiles(pending, []).length, 1);
  assert.throws(() => groupFiles([...pending, { ...files[0], targets: [{ database: 'db' }, { database: 'other' }] }], ['other']), /数据库不可访问：db/);
});

test('读取数据库清单，拒绝截断或格式错误的结果', async () => {
  let sql;
  const databases = await getDatabases(async request => { sql = request.sql; return { columns: [{ name: 'Database' }], rows: [['a'], ['b'], ['information_schema'], ['mysql'], ['performance_schema'], ['SYS'], ['mysql_app']], truncated: false }; });
  assert.equal(sql, 'SHOW DATABASES');
  assert.deepEqual(databases, ['a', 'b', 'mysql_app']);
  await assert.rejects(getDatabases(async () => ({ columns: [], rows: [], truncated: true })), /不完整/);
  await assert.rejects(getDatabases(async () => ({ columns: [], rows: [[null]], truncated: false })), /不完整/);
});

test('MySQL 连接不因宿主的已连接标志缺失或为 false 而被过滤', () => {
  const connections = [
    { id: 'a', dialect: 'MySQL', connected: false },
    { id: 'b', dbType: 'mysql', isConnected: true },
    { id: 'c', databaseType: 'mysql' },
    { id: 'd', dialect: 'postgres', connected: true },
  ];
  assert.deepEqual(mysqlConnections(connections).map(item => item.id), ['a', 'b', 'c']);
});

test('宿主请求超时会返回明确错误', async () => {
  await assert.rejects(withTimeout(new Promise(() => {}), '读取连接超时', 10), /读取连接超时/);
  assert.equal(await withTimeout(Promise.resolve('ok'), '超时', 100), 'ok');
});

test('数据库名和表名不允许注入查询', () => {
  assert.equal(hexSQL("a'b"), '612762');
  assert.equal(quoteIdentifier('a`b'), '`a``b`');
});

test('读取完整表结构和服务端大小写设置', async () => {
  const calls = [];
  const query = async request => {
    calls.push(request.sql);
    if (request.sql.startsWith('SELECT @@')) return { columns: [{ name: 'lower_case_table_names' }], rows: [['1']], truncated: false };
    if (request.sql.startsWith('SELECT TABLE_NAME')) return { columns: [{ name: 'table_name' }], rows: [['a`b']], truncated: false };
    return { columns: [{ name: 'Table' }, { name: 'Create Table' }], rows: [['a`b', 'CREATE TABLE `a``b` (`id` int)']], truncated: false };
  };
  const result = await readCurrentSchema(query, 'db');
  assert.equal(result.tableCount, 1);
  assert.equal(result.lowerCaseTableNames, 1);
  assert.match(result.currentSql, /CREATE TABLE/);
  assert.ok(calls.includes('SHOW CREATE TABLE `db`.`a``b`'));
  assert.equal(calls.filter(sql => sql.startsWith('SELECT TABLE_NAME')).length, 2);
});

test('截断、结构读取失败或表清单变化时停止对比', async () => {
  const variables = { columns: [{ name: 'lower_case_table_names' }], rows: [[0]], truncated: false };
  await assert.rejects(readCurrentSchema(async () => ({ ...variables, truncated: true }), 'db'), /不完整/);
  let lists = 0;
  const changed = async request => {
    if (request.sql.startsWith('SELECT @@')) return variables;
    if (request.sql.startsWith('SELECT TABLE_NAME')) return { columns: [{ name: 'table_name' }], rows: ++lists === 1 ? [] : [['new']], truncated: false };
  };
  await assert.rejects(readCurrentSchema(changed, 'db'), /表清单发生变化/);
  const missing = async request => {
    if (request.sql.startsWith('SELECT @@')) return variables;
    if (request.sql.startsWith('SELECT TABLE_NAME')) return { columns: [{ name: 'table_name' }], rows: [['t']], truncated: false };
    return { columns: [{ name: 'Table' }], rows: [['t']], truncated: false };
  };
  await assert.rejects(readCurrentSchema(missing, 'db'), /建表语句不完整/);
});
