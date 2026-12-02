const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { findMsBuild } = require('../scripts/build-ui.cjs');
const { packageApp } = require('../scripts/package-app.cjs');
const { publishUnpacked } = require('../scripts/build-windows-setup.cjs');

test('finds Windows MSBuild in VS 2022 editions and custom locations', () => {
  const executable = 'D:\\Development Tools\\VS Community\\MSBuild\\Current\\Bin\\amd64\\MSBuild.exe';
  const found = findMsBuild({
    env: { 'ProgramFiles(x86)': 'C:\\Tools' },
    run: (file, args) => {
      assert.equal(file, 'C:\\Tools\\Microsoft Visual Studio\\Installer\\vswhere.exe');
      assert.deepEqual(args.slice(0, 4), ['-products', '*', '-version', '[17.0,18.0)']);
      return { status: 0, stdout: 'C:\\Unused\\BuildTools\r\nD:\\Development Tools\\VS Community\r\n' };
    },
    exists: (file) => file === executable
  });
  assert.equal(found, executable);
});

test('uses the explicit MSBUILD_PATH without searching Visual Studio', () => {
  const executable = 'D:\\Tools\\MSBuild.exe';
  assert.equal(findMsBuild({
    env: { MSBUILD_PATH: executable },
    run: assert.fail,
    exists: (file) => file === executable
  }), executable);
  assert.throws(() => findMsBuild({
    env: { MSBUILD_PATH: executable },
    run: assert.fail,
    exists: () => false
  }), /MSBUILD_PATH does not exist/);
});

test('Windows dist builds the WinUI installer and pack builds the unpacked WinUI app', () => {
  assert.equal(packageApp('dist', [], {
    platform: 'win32',
    npm: 'npm-cli.js',
    run: (file, args) => {
      assert.equal(file, process.execPath);
      assert.deepEqual(args, ['npm-cli.js', 'run', 'dist:windows']);
      return 4;
    }
  }), 4);
  const calls = [];
  assert.equal(packageApp('pack', [], {
    platform: 'win32',
    npm: 'npm-cli.js',
    run: (...call) => { calls.push(call); return 0; }
  }), 0);
  assert.deepEqual(calls, [
    [process.execPath, ['npm-cli.js', 'run', 'build:engine']],
    [process.execPath, ['npm-cli.js', 'run', 'build:ui']],
    [process.execPath, ['scripts/build-windows-setup.cjs', '--dir']]
  ]);
});

test('Electron Builder rejects explicit Windows targets and allows other targets', () => {
  const { build } = require('../package.json');
  const { beforePack } = require(path.resolve(__dirname, '..', build.beforePack));
  assert.throws(() => beforePack({ electronPlatformName: 'win32' }), /npm run dist:windows/);
  assert.doesNotThrow(() => beforePack({ electronPlatformName: 'linux' }));
  assert.doesNotThrow(() => beforePack({ electronPlatformName: 'darwin' }));
});

function makePackFixture(t) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'typesub-winpack-')));
  t.after(() => {
    assert.equal(fs.realpathSync(directory), directory);
    fs.rmSync(directory, { recursive: true });
  });
  const stage = () => fs.mkdtempSync(path.join(directory, 'stage-'));
  return { directory, stage, target: path.join(directory, 'win-unpacked') };
}

test('WinUI pack replaces its own unpacked output and leaves other release files alone', (t) => {
  const { directory, stage, target } = makePackFixture(t);
  const installer = path.join(directory, 'TypeSub-Setup-0.1.2-x64.exe');
  fs.writeFileSync(installer, 'previous installer');
  for (const version of ['first build', 'second build']) {
    const app = stage();
    fs.writeFileSync(path.join(app, 'TypeSub.WinUI.exe'), version);
    assert.equal(publishUnpacked(app, directory), target);
    assert.equal(fs.readFileSync(path.join(target, 'TypeSub.WinUI.exe'), 'utf8'), version);
  }
  assert.equal(fs.readFileSync(installer, 'utf8'), 'previous installer');
  assert.deepEqual(fs.readdirSync(directory).sort(), ['TypeSub-Setup-0.1.2-x64.exe', 'win-unpacked']);
});

test('WinUI pack preserves an existing directory it did not create', (t) => {
  const { directory, stage, target } = makePackFixture(t);
  fs.mkdirSync(target);
  const userFile = path.join(target, 'notes.txt');
  fs.writeFileSync(userFile, 'keep me');
  assert.throws(() => publishUnpacked(stage(), directory), /Move the existing/);
  assert.equal(fs.readFileSync(userFile, 'utf8'), 'keep me');
});

test('non-Windows packaging still uses Electron and forwards flags', () => {
  for (const [platform, mode, builderArgs] of [
    ['linux', 'dist', ['--x64']],
    ['darwin', 'pack', ['--dir', '--x64']]
  ]) {
    const calls = [];
    assert.equal(packageApp(mode, ['--x64'], {
      platform,
      npm: 'npm-cli.js',
      run: (...call) => { calls.push(call); return 0; }
    }), 0);
    assert.deepEqual(calls, [
      [process.execPath, ['npm-cli.js', 'run', 'build:engine']],
      [process.execPath, ['npm-cli.js', 'run', 'build:ui']],
      ['electron-builder', builderArgs]
    ]);
  }
});
