const { spawnSync } = require('node:child_process');
const path = require('node:path');

const root = path.join(__dirname, '..');
const args = process.argv.slice(2);
const windows = process.platform === 'win32';
const executable = windows ? path.join(root, 'windows', 'publish', 'TypeSub.WinUI.exe') : require('electron');
const result = spawnSync(executable, windows ? args : ['.', ...args], { cwd: root, stdio: 'inherit' });

if (result.error) console.error(`TypeSub could not start: ${result.error.message}`);
process.exitCode = result.status ?? 1;
