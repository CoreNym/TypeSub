const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

function findMsBuild({ env = process.env, run = spawnSync, exists = fs.existsSync } = {}) {
  if (env.MSBUILD_PATH) {
    const executable = path.win32.resolve(env.MSBUILD_PATH);
    if (!exists(executable)) throw new Error(`MSBUILD_PATH does not exist: ${executable}`);
    return executable;
  }

  const programFilesX86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const vswhere = path.win32.join(programFilesX86, 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
  const result = run(vswhere, [
    '-products', '*', '-version', '[17.0,18.0)', '-requires', 'Microsoft.Component.MSBuild',
    '-property', 'installationPath', '-utf8'
  ], { encoding: 'utf8', windowsHide: true });
  const installations = result.status === 0 ? result.stdout.split(/\r?\n/).map(p => p.trim()).filter(Boolean) : [];
  if (env.VSINSTALLDIR && env.VisualStudioVersion === '17.0') installations.push(env.VSINSTALLDIR);
  installations.push(path.win32.join(programFilesX86, 'Microsoft Visual Studio', '2022', 'BuildTools'));

  for (const installation of installations) {
    const bin = path.win32.join(installation, 'MSBuild', 'Current', 'Bin');
    for (const subfolder of ['amd64', '']) {
      const executable = path.win32.join(bin, subfolder, 'MSBuild.exe');
      if (exists(executable)) return executable;
    }
  }
  throw new Error('Visual Studio 2022 MSBuild was not found. Install its Windows build tools or set MSBUILD_PATH.');
}

function buildUi() {
  const root = path.join(__dirname, '..');
  const project = path.join(root, 'windows', 'TypeSub.WinUI', 'TypeSub.WinUI.csproj');
  const config = path.join(root, 'windows', 'NuGet.Config');
  const output = path.join(root, 'windows', 'publish');

  const localSdk = path.join(root, '.tools', 'dotnet', 'dotnet.exe');
  const hasLocalSdk = fs.existsSync(localSdk);
  const dotnet = hasLocalSdk ? localSdk : 'dotnet';
  const msbuild = findMsBuild();
  const env = { ...process.env };

  if (hasLocalSdk) {
    env.DOTNET_CLI_HOME = path.join(root, '.tools');
    env.NUGET_PACKAGES = path.join(root, '.tools', 'nuget');
    env.DOTNET_ROOT = path.dirname(localSdk);
    env.PATH = `${env.DOTNET_ROOT}${path.delimiter}${env.PATH || ''}`;
  }

  console.log('Restoring NuGet packages...');

  const restore = spawnSync(dotnet, [
    'restore',
    project,
    '--configfile',
    config,
    '-r',
    'win-x64'
  ], {
    stdio: 'inherit',
    env
  });

  if (restore.error) {
    console.error(`Restore failed: ${restore.error.message}`);
    process.exit(1);
  }

  if (restore.status !== 0) {
    process.exit(restore.status ?? 1);
  }

  console.log(`Publishing with: ${msbuild}`);

  const publish = spawnSync(msbuild, [
    project,
    '/t:Publish',
    '/p:Configuration=Release',
    '/p:Platform=x64',
    '/p:RuntimeIdentifier=win-x64',
    '/p:SelfContained=true',
    '/p:WindowsAppSDKSelfContained=true',
    '/p:PublishReadyToRun=false',
    `/p:PublishDir=${output}${path.sep}`
  ], {
    stdio: 'inherit',
    env
  });

  if (publish.error) {
    console.error(`WinUI publish failed: ${publish.error.message}`);
  }

  return publish.status ?? 1;
}

if (require.main === module && process.platform === 'win32') {
  try {
    process.exitCode = buildUi();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { findMsBuild };
