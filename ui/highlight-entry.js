const hljs = require('highlight.js/lib/core');
hljs.registerLanguage('sql', require('highlight.js/lib/languages/sql'));
window.sqlHighlighter = hljs;
