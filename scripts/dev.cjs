const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { productName, build } = require('../package.json');

const project = path.resolve(__dirname, '..');

function renameMacBundle(bundle, original, name, identifier) {
  const contents = path.join(bundle, 'Contents');
  const plist = path.join(contents, 'Info.plist');
  fs.renameSync(path.join(contents, 'MacOS', original), path.join(contents, 'MacOS', name));
  for (const [key, value] of Object.entries({
    CFBundleExecutable: name, CFBundleName: name, CFBundleDisplayName: name, CFBundleIdentifier: identifier
  })) {
    execFileSync('plutil', ['-replace', key, '-string', value, plist]);
  }
}

function prepareMac(source, directory) {
  const bundle = path.join(directory, productName + '.app');
  execFileSync('ditto', [path.resolve(path.dirname(source), '../..'), bundle]);
  const frameworks = path.join(bundle, 'Contents', 'Frameworks');
  for (const helper of fs.readdirSync(frameworks).filter(name => /^Electron Helper.*\.app$/.test(name))) {
    const name = helper.slice(0, -4).replace(/^Electron/, productName);
    const original = path.join(frameworks, helper);
    const suffix = helper.match(/\((\w+)\)/)?.[1].toLowerCase();
    renameMacBundle(original, helper.slice(0, -4), name, build.appId + '.helper' + (suffix ? '.' + suffix : ''));
    fs.renameSync(original, path.join(frameworks, name + '.app'));
  }
  renameMacBundle(bundle, path.basename(source), productName, build.appId);
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', bundle]);
}

function prepareWindows(source, directory) {
  fs.cpSync(path.dirname(source), directory, { recursive: true });
  const { NtExecutable, NtExecutableResource, Resource } = require('resedit');
  const original = path.join(directory, path.basename(source));
  const exe = NtExecutable.from(fs.readFileSync(original), { ignoreCert: true });
  const resources = NtExecutableResource.from(exe);
  for (const info of Resource.VersionInfo.fromEntries(resources.entries)) {
    for (const lang of info.getAllLanguagesForStringValues()) {
      info.setStringValues(lang, { FileDescription: productName, ProductName: productName,
        InternalName: productName, OriginalFilename: productName + '.exe' });
    }
    info.outputToResourceEntries(resources.entries);
  }
  resources.outputResource(exe);
  fs.writeFileSync(path.join(directory, productName + '.exe'), Buffer.from(exe.generate()));
  fs.unlinkSync(original);
}

function prepareLinux(source, directory) {
  // Keep the installed sandbox helper's ownership and permissions.
  const dist = path.dirname(source);
  for (const entry of fs.readdirSync(dist)) {
    if (entry !== path.basename(source)) fs.symlinkSync(path.join(dist, entry), path.join(directory, entry));
  }
  fs.copyFileSync(source, path.join(directory, productName));
}

function devExecutable() {
  const source = fs.realpathSync(require('electron'));
  const cache = path.join(project, 'node_modules', '.cache', 'typesub-dev');
  const key = createHash('sha256').update(fs.readFileSync(__filename))
    .update(JSON.stringify([process.platform, process.arch, source, fs.statSync(source).mtimeMs,
      require('electron/package.json').version, productName, build.appId])).digest('hex').slice(0, 16);
  const directory = path.join(cache, key);
  const filename = process.platform === 'darwin' ? path.join(productName + '.app', 'Contents', 'MacOS', productName)
    : process.platform === 'win32' ? productName + '.exe' : productName;
  const executable = path.join(directory, filename);
  if (fs.existsSync(executable)) return executable;

  fs.mkdirSync(cache, { recursive: true });
  const stage = fs.mkdtempSync(path.join(cache, 'prepare-'));
  try {
    const prepare = { darwin: prepareMac, win32: prepareWindows, linux: prepareLinux }[process.platform];
    prepare(source, stage);
    try {
      fs.renameSync(stage, directory);
    } catch (error) {
      if (!fs.existsSync(executable)) throw error;
    }
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
  return executable;
}

if (require.main === module) {
  const child = spawn(devExecutable(), process.argv.slice(2), { cwd: project, stdio: 'inherit' });
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => child.kill(signal));
  child.on('exit', (code, signal) => { process.exitCode = code ?? (signal === 'SIGINT' ? 130 : 1); });
}
