import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  EXIT_UAC_DECLINED,
  MAC_UPDATER_LABEL,
  WINDOWS_CANCEL_MARKER,
  buildMacUpdaterPlist,
  buildMacUpdaterScript,
  buildWindowsLaunch,
  buildWindowsUpdaterConfig,
  buildWindowsUpdaterScript,
  bundleUrl,
  describeWindowsLaunch,
  installedAppDir,
  isInstalledCopy,
  missingBundleFiles,
  parseUpdateClient,
  platformOf,
  refuseReason,
  shQuote,
  windowsRunAsUser,
} from './self-update.js';

const V = '20261207-120000-abc1234';

test('update_client parses only when every field is the expected shape', () => {
  assert.deepEqual(parseUpdateClient({ type: 'update_client', releaseId: '12', version: V }), {
    type: 'update_client', releaseId: '12', version: V,
  });
  assert.equal(parseUpdateClient({ type: 'update_client', releaseId: 12, version: V })!.releaseId, '12');
  for (const bad of [
    null,
    { type: 'update_now', releaseId: '12', version: V },
    { type: 'update_client', releaseId: '12' },
    { type: 'update_client', releaseId: '../x', version: V },
    { type: 'update_client', releaseId: '12', version: '1.0.0' },
    { type: 'update_client', releaseId: '12', version: `${V}; rm -rf /` },
  ]) {
    assert.equal(parseUpdateClient(bad), null, JSON.stringify(bad));
  }
});

test('platforms: Windows and macOS only', () => {
  assert.equal(platformOf('win32'), 'windows');
  assert.equal(platformOf('darwin'), 'macos');
  assert.equal(platformOf('linux'), null);
});

test('the download URL carries release and platform and nothing secret', () => {
  const u = bundleUrl('https://api.example.com/', '12', 'windows');
  assert.equal(u, 'https://api.example.com/rest/client-releases/runtime-bundle?release_id=12&platform=windows');
});

test('refusals, each as a sentence', () => {
  const ok = { activeRuns: 0, updating: false, platform: 'windows' as const, installed: true };
  assert.equal(refuseReason(ok), null);
  assert.match(refuseReason({ ...ok, activeRuns: 1 })!, /run is in progress/);
  assert.match(refuseReason({ ...ok, updating: true })!, /already under way/);
  assert.match(refuseReason({ ...ok, platform: null })!, /only Windows and macOS/);
  assert.match(refuseReason({ ...ok, installed: false })!, /developer copy/);
});

test('a developer checkout is never mistaken for an installation', () => {
  const win = installedAppDir('windows', { ProgramFiles: 'C:\\Program Files' }, 'C:\\Users\\x');
  assert.ok(isInstalledCopy('c:\\program files\\Ambit Agent\\app\\', 'windows', win)); // case + trailing slash
  assert.ok(!isInstalledCopy('C:\\Users\\x\\Documents\\GitHub\\ambitagent-client', 'windows', win));
  const mac = installedAppDir('macos', {}, '/Users/x');
  assert.equal(mac.replace(/\\/g, '/'), '/Users/x/Library/Application Support/Ambit Agent/app');
});

test('bundle check: the files each platform installer needs', () => {
  const zip = `ambitagent-client-${V}.zip`;
  assert.deepEqual(missingBundleFiles('windows', [zip, 'install.bat', 'install.ps1', 'run-daemon.ps1']), []);
  assert.deepEqual(missingBundleFiles('macos', [zip, 'install.sh', 'uninstall.sh']), []);
  assert.deepEqual(missingBundleFiles('windows', [zip, 'install.ps1']), ['run-daemon.ps1']);
  assert.deepEqual(missingBundleFiles('macos', ['install.sh']), ['ambitagent-client-<version>.zip']);
});

test('Windows launch: elevated via RunAs, no -Wait, and a declined prompt is its own exit code', () => {
  const { file, args } = buildWindowsLaunch("C:\\Users\\Jo O'Neil\\AppData\\Local\\Temp\\ambit-update-x\\bundle\\ambit-update.ps1");
  assert.equal(file, 'powershell.exe');
  const i = args.indexOf('-EncodedCommand');
  assert.ok(i > 0);
  const script = Buffer.from(args[i + 1], 'base64').toString('utf16le');
  assert.match(script, /Start-Process .* -Verb RunAs /);
  assert.ok(!/-Wait/.test(script), 'must return as soon as the elevated process exists');
  assert.match(script, /NativeErrorCode -eq 1223\) \{ exit 12 \}/);
  // The apostrophe in the user name is doubled inside the PowerShell literal,
  // and the path stays one argument for the elevated PowerShell.
  assert.ok(script.includes(`-File "C:\\Users\\Jo O''Neil\\AppData`), script);
});

test('Windows launch outcomes become sentences', () => {
  assert.equal(describeWindowsLaunch(0, '', V), null);
  assert.match(describeWindowsLaunch(EXIT_UAC_DECLINED, '', V)!, /prompt .* was declined.*still on/);
  assert.match(describeWindowsLaunch(13, 'boom\nmore', V)!, /Could not start the installer \(boom\)/);
});

test('Windows updater: waits for this daemon, backs up, re-runs install.ps1, always restarts the task', () => {
  const s = buildWindowsUpdaterScript();
  assert.ok(/^[\x00-\x7f]*$/.test(s), 'ASCII only for PowerShell 5.1');
  assert.match(s, /Get-Process -Id \$cfg\.daemonPid/);
  assert.match(s, /Rename-Item -LiteralPath \$AppDir -NewName 'app\.previous'/);
  assert.match(s, /\$env:AMBIT_RUN_AS_USER = \$cfg\.runAsUser/);
  assert.match(s, /install\.ps1/);
  assert.match(s, /Start-ScheduledTask -TaskName \$TaskName/);
  assert.ok(s.includes(WINDOWS_CANCEL_MARKER));
  // No enrollment token, no admin URL: install.ps1 reuses the existing config.
  assert.ok(!/ENROLLMENT_TOKEN|ADMIN_URL/.test(s));
  const cfg = JSON.parse(buildWindowsUpdaterConfig({ daemonPid: 42, runAsUser: 'PC\\jo', version: V }));
  assert.deepEqual(Object.keys(cfg).sort(), ['daemonPid', 'runAsUser', 'version']);
});

test('run-as user is this process\'s DOMAIN\\user', () => {
  assert.equal(windowsRunAsUser({ USERDOMAIN: 'DESKTOP-1', USERNAME: 'jo' }), 'DESKTOP-1\\jo');
});

test('macOS updater: a one-shot job outside the daemon, removed when done', () => {
  assert.ok(!MAC_UPDATER_LABEL.includes('com.ambitllc.agent'), 'install.sh greps launchctl list for the daemon label');
  const plist = buildMacUpdaterPlist({ scriptPath: '/tmp/a & b/ambit-update.sh', logPath: '/l/update.log', pathEnv: '/usr/bin' });
  assert.match(plist, /<key>RunAtLoad<\/key><true\/>/);
  assert.match(plist, /<key>KeepAlive<\/key><false\/>/);
  assert.ok(plist.includes('/tmp/a &amp; b/ambit-update.sh'));
  const sh = buildMacUpdaterScript({ workDir: "/tmp/it's", bundleDir: "/tmp/it's/bundle", version: V });
  assert.ok(sh.includes(`WORK=${shQuote("/tmp/it's")}`));
  assert.match(sh, /bash \.\/install\.sh <\/dev\/null/);
  assert.match(sh, /launchctl load "\$DAEMON_PLIST"/);
  // Removing its own job must be the last thing it does.
  const lines = sh.trim().split('\n');
  assert.match(lines[lines.length - 2], /launchctl remove "\$LABEL"/);
  assert.ok(!/ENROLLMENT_TOKEN|ADMIN_URL/.test(sh));
});
