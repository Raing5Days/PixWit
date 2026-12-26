import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import {
  latestManifestUrl,
  readReleaseBase,
  releaseBaseUrl,
  releaseTag,
  updateArchiveName,
  validateReleaseVersion,
  validateUpdaterConfig,
  verifyUpdate,
} from './release-checks.mjs';

const appRoot = fileURLToPath(new URL('../', import.meta.url));
const repoRoot = resolve(appRoot, '..');
const nshMeta = JSON.parse(readFileSync(join(appRoot, 'nsh.json'), 'utf8'));
const version = nshMeta.version;
const tag = releaseTag(version);

// Resolve verification paths from the caller, without Git, build tools or the signing key.
if (process.argv.length > 2) {
  const [mode, dir, zip, ...extra] = process.argv.slice(2);
  if (mode !== '--verify' || !dir || extra.length) {
    throw new Error('用法：node app/scripts/release-package.mjs --verify <清单目录> [更新归档路径]');
  }
  verifyUpdate(nshMeta, dir, zip, tag);
  console.log(`PixWit ${version} 更新清单签名、应用 ID、版本、URL、大小和 SHA-256 验证通过。`);
  process.exit(0);
}

if (process.platform !== 'win32' || process.arch !== 'x64') {
  throw new Error('PixWit 发布包当前只支持 Windows x64');
}

validateUpdaterConfig(nshMeta);
validateReleaseVersion(nshMeta, readReleaseBase(repoRoot));

const releaseName = `PixWit-${version}-windows-x64`;
const defaultPackageDir = resolve(appRoot, 'package');
const output = resolve(process.env.PIXWIT_RELEASE_OUT_DIR || join(defaultPackageDir, releaseName));
const archive = resolve(process.env.PIXWIT_RELEASE_ARCHIVE || join(defaultPackageDir, `${releaseName}.zip`));
const desktopArchive = resolve(
  process.env.PIXWIT_RELEASE_DESKTOP_ARCHIVE || join(defaultPackageDir, updateArchiveName(version)),
);
const installer = resolve(
  process.env.PIXWIT_RELEASE_INSTALLER || join(defaultPackageDir, `PixWit-${version}-windows-x64-setup.exe`),
);
const key = resolve(
  process.env.PIXWIT_UPDATE_KEY || join(process.env.LOCALAPPDATA ?? tmpdir(), 'PixWit', 'release-keys', 'update.secret'),
);
const nshBin = process.env.NSH_BIN || 'nsh';
// Git Bash can put GNU tar first on PATH, which interprets drive letters as remote hosts.
const tar = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
const isccCandidates = [
  ...((process.env.PATH ?? '').split(';').filter(Boolean).map(dir => join(dir, 'ISCC.exe'))),
  join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Inno Setup 6', 'ISCC.exe'),
  join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Inno Setup 6', 'ISCC.exe'),
  join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Inno Setup 6', 'ISCC.exe'),
];
const iscc = isccCandidates.find(path => existsSync(path));
const updateManifestOutput = join(dirname(desktopArchive), 'latest.json');
const updateSignatureOutput = join(dirname(desktopArchive), 'latest.json.sig');

for (const path of [output, archive, desktopArchive, installer, updateManifestOutput, updateSignatureOutput]) {
  if (existsSync(path)) throw new Error(`发布产物已存在，为避免覆盖不会继续：${path}`);
}
if (!existsSync(key)) {
  throw new Error(`找不到 NSH updater 私钥：${key}。请先在仓库外执行 nsh keygen 生成私钥，或用 PIXWIT_UPDATE_KEY 指定。`);
}

const work = mkdtempSync(join(tmpdir(), 'pixwit-release-'));
const officialOutput = join(work, 'official');
const manifestOutput = join(work, 'manifest');
let retainWork = false;

function requireFile(path) {
  if (!existsSync(path)) throw new Error(`缺少构建产物：${path}`);
}

try {
  execFileSync(nshBin, ['check'], { cwd: appRoot, stdio: 'inherit' });
  execFileSync(nshBin, ['test'], { cwd: appRoot, stdio: 'inherit' });
  execFileSync('cargo', ['test', '--locked', '--manifest-path', join(appRoot, 'ext/pixwit-native/Cargo.toml')], {
    cwd: repoRoot,
    stdio: 'inherit',
  });

  mkdirSync(officialOutput, { recursive: true });
  mkdirSync(manifestOutput, { recursive: true });
  execFileSync(nshBin, ['package', '--target', 'windows', '--out', officialOutput], {
    cwd: appRoot,
    stdio: 'inherit',
  });

  const officialDir = join(officialOutput, 'PixWit');
  const officialZip = join(officialOutput, 'PixWit.zip');
  const installerScript = join(officialOutput, 'PixWit.iss');
  const officialInstaller = join(officialOutput, 'PixWit-setup.exe');
  const updateArchive = join(officialOutput, updateArchiveName(version));
  for (const path of [officialDir, officialZip, installerScript, updateArchive]) requireFile(path);

  // `nsh package` embeds only a minimal manifest (PerMonitorV2). Re-embed the app's
  // full manifest (longPathAware + version identity) before building the installer and
  // rebuilding the updater archive, so every shipped executable carries the same manifest.
  const manifestPath = join(appRoot, 'assets', 'PixWit.manifest');
  requireFile(manifestPath);
  const kitsBin = 'C:\\Program Files (x86)\\Windows Kits\\10\\bin';
  const mtCandidates = [
    process.env.MT_EXE,
    ...((process.env.PATH ?? '').split(';').filter(Boolean).map(dir => join(dir, 'mt.exe'))),
    ...(existsSync(kitsBin)
      ? readdirSync(kitsBin)
          .map(ver => join(kitsBin, ver, 'x64', 'mt.exe'))
          .sort()
          .reverse()
      : []),
  ].filter(Boolean);
  const mt = mtCandidates.find(path => existsSync(path));
  if (!mt) throw new Error('找不到 Windows SDK mt.exe，无法内嵌 PixWit.manifest（longPathAware）。');
  execFileSync(mt, ['-nologo', '-manifest', manifestPath, `-outputresource:${join(officialDir, 'PixWit.exe')};#1`], {
    cwd: appRoot,
    stdio: 'inherit',
  });
  rmSync(updateArchive, { force: true });
  execFileSync(tar, ['-a', '-c', '-f', updateArchive, '-C', officialOutput, 'PixWit'], {
    cwd: appRoot,
    stdio: 'inherit',
  });

  // Always show the directory page so users can choose or confirm the install directory,
  // and keep PixWit's HKCU file-association uninstall cleanup.
  let generatedInstallerScript = readFileSync(installerScript, 'utf8');
  if (generatedInstallerScript.includes('DisableDirPage=auto')) {
    generatedInstallerScript = generatedInstallerScript.replace('DisableDirPage=auto', 'DisableDirPage=no');
  }
  if (!generatedInstallerScript.includes('Software\\Classes\\PixWit.Image')) {
    const uninstallBlock = [
      '',
      '[UninstallRun]',
      'Filename: "{sys}\\reg.exe"; Parameters: "delete HKCU\\Software\\PixWit /f"; Flags: runhidden',
      'Filename: "{sys}\\reg.exe"; Parameters: "delete HKCU\\Software\\Classes\\PixWit.Image /f"; Flags: runhidden',
      'Filename: "{sys}\\reg.exe"; Parameters: "delete HKCU\\Software\\Classes\\Applications\\PixWit.exe /f"; Flags: runhidden',
      'Filename: "{sys}\\reg.exe"; Parameters: "delete HKCU\\Software\\RegisteredApplications /v PixWit /f"; Flags: runhidden',
      '',
    ].join('\r\n');
    generatedInstallerScript = `${generatedInstallerScript.trimEnd()}\r\n${uninstallBlock}`;
  }
  writeFileSync(installerScript, generatedInstallerScript, 'utf8');

  if (iscc) {
    execFileSync(iscc, ['/Q', `/O${officialOutput}`, installerScript], { cwd: appRoot, stdio: 'inherit' });
    requireFile(officialInstaller);
  } else {
    console.warn('未找到 Inno Setup 6，跳过安装器 EXE。其余桌面与更新器发行物会继续生成。');
  }

  const notes = process.env.PIXWIT_RELEASE_NOTES
    ? resolve(process.env.PIXWIT_RELEASE_NOTES)
    : join(manifestOutput, 'release-notes.md');
  if (!process.env.PIXWIT_RELEASE_NOTES) {
    writeFileSync(notes, `PixWit ${version} 支持偏好设置手动检查更新与 NSH 签名安全升级。\n`);
  }
  requireFile(notes);

  execFileSync(
    nshBin,
    [
      'update-manifest',
      updateArchive,
      '--entry',
      '.',
      '--key',
      key,
      '--base-url',
      releaseBaseUrl(version, tag),
      '--notes',
      notes,
      '--out',
      manifestOutput,
    ],
    { cwd: appRoot, stdio: 'inherit' },
  );

  const updateManifest = join(manifestOutput, 'latest.json');
  const updateSignature = join(manifestOutput, 'latest.json.sig');
  try {
    requireFile(updateManifest);
    requireFile(updateSignature);
    verifyUpdate(nshMeta, manifestOutput, updateArchive, tag);
  } catch (error) {
    retainWork = true;
    console.error(`未交付发布包，临时文件保留在 ${work}。复验命令：`);
    console.error(`node app/scripts/release-package.mjs --verify "${manifestOutput}" "${updateArchive}"`);
    throw error;
  }

  if (iscc) {
    mkdirSync(dirname(installer), { recursive: true });
    copyFileSync(officialInstaller, installer);
  }

  mkdirSync(output, { recursive: true });
  cpSync(officialDir, output, { recursive: true });
  mkdirSync(dirname(desktopArchive), { recursive: true });
  copyFileSync(updateArchive, desktopArchive);
  copyFileSync(updateManifest, updateManifestOutput);
  copyFileSync(updateSignature, updateSignatureOutput);
  copyFileSync(updateManifest, join(output, 'latest.json'));
  copyFileSync(updateSignature, join(output, 'latest.json.sig'));

  execFileSync(tar, ['-a', '-c', '-f', archive, '-C', dirname(output), basename(output)], {
    cwd: appRoot,
    stdio: 'inherit',
  });

  console.log(`Built ${output}`);
  console.log(`Built ${archive}`);
  if (existsSync(installer)) console.log(`Built ${installer}`);
  console.log(`Built ${desktopArchive}`);
  console.log(`Built ${updateManifestOutput}`);
  console.log(`Built ${updateSignatureOutput}`);
  console.log(`本地打包完成。请将清单、签名和所有发行物上传到 ${tag} 的草稿 Release，核对附件后发布并设为 Latest。`);
  console.log(`发布后请确认 ${latestManifestUrl()} 可访问。`);
} finally {
  if (!retainWork) rmSync(work, { recursive: true, force: true });
}
