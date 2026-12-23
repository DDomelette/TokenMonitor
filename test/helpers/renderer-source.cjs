const fs = require('node:fs');
const path = require('node:path');
const read = name => fs.readFileSync(path.join(__dirname, '../../renderer/src', name), 'utf8');

function styles() {
  return read('styles.css').replace(/@import '([^']+)';/g, (_, file) => read(file));
}

function dashboard() {
  return ['components/Dashboard.jsx', 'grid/content-fit.js', 'grid/layout-snapshot.js'].map(read).join('\n');
}

module.exports = { styles, dashboard };
