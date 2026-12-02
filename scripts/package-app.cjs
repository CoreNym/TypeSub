const { spawnSync } = require('node:child_process');
const path = require('node:path');

const root = path.join(__dirname, '..');

function runCommand(file, args) {
  const result = spawnSync(file, args, { cwd: root, stdio: 'inherit' });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

function packageApp(mode, args = [], { platform = process.platform, npm = process.env.npm_execpath, run = runCommand } = {}) {
  if (!npm || (mode !== 'pack' && mode !== 'dist')) {
    throw new Error('Run npm run pack or npm run dist.');
  }
  if (platform === 'win32' && mode === 'dist') {
    return run(process.execPath, [npm, 'run', 'dist:windows']);
  }

  for (const script of ['build:engine', 'build:ui']) {
    const status = run(process.execPath, [npm, 'run', script]);
    if (status !== 0) return status;
  }
  if (platform === 'win32') {
    return run(process.execPath, ['scripts/build-windows-setup.cjs', '--dir']);
  }
  return run('electron-builder', mode === 'pack' ? ['--dir', ...args] : args);
}

function beforePack({ electronPlatformName }) {
  if (electronPlatformName === 'win32') {
    throw new Error('TypeSub for Windows uses WinUI. Run npm run dist:windows on Windows x64.');
  }
}

if (require.main === module) {
  try {
    const [mode, ...args] = process.argv.slice(2);
    process.exitCode = packageApp(mode, args);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { packageApp, beforePack };
