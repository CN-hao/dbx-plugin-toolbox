module.exports = [
  {
    id: 'schema-diff',
    name: '结构对比',
    title: 'MySQL 结构对比',
    directory: 'schema-diff',
    icon: 'assets/schema-diff.svg',
    mount: () => {
      require('./schema-diff/highlight-entry');
      return require('./schema-diff/app').mountSchemaDiff();
    },
  },
];
