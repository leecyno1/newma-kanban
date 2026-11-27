// This adapter is deliberately pinned to TS 5.9.3. Its ServerHost's optional
// require/importPlugin hooks are only for language plugins, not type imports.
// Remove them before tsserver constructs its host; don't execute project plugins.
const path = require('node:path');
const server = path.join(__dirname, 'node_modules/typescript/lib/tsserver.js');
if (process.argv[1] && path.resolve(process.argv[1]) === server) {
  const ts = require('./node_modules/typescript/lib/typescript.js');
  if (ts.version !== '5.9.3') throw new Error('Unsupported Desk TypeScript version');
  ts.sys.require = undefined;
  ts.sys.importPlugin = undefined;
}
