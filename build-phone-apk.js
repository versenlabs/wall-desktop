// Builds the phone app in the sibling wall-phone/ and copies the signed APK here,
// to phone-app/, which the installer carries with the Wall.
//   npm run phone:apk
// Needs JAVA_HOME (JDK 17) and the Android SDK in the environment, and your own
// release key named by wall-phone/keystore.properties.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..', 'wall-phone');
const out = path.join(__dirname, 'phone-app');

if (!process.env.JAVA_HOME) {
  console.error('Set JAVA_HOME to a JDK 17 first.');
  process.exit(1);
}
if (!fs.existsSync(path.join(root, 'keystore.properties'))) {
  console.error('wall-phone/keystore.properties is missing. The release key decides whether updates install over the app, so this refuses to build with any other.');
  process.exit(1);
}

const r = spawnSync('cmd', ['/c', '.\\gradlew.bat', '--no-daemon', 'testDebugUnitTest', 'assembleRelease'], {
  cwd: root,
  stdio: 'inherit',
});
if (r.status !== 0) process.exit(r.status || 1);

const built = path.join(root, 'app', 'build', 'outputs', 'apk', 'release');
const meta = JSON.parse(fs.readFileSync(path.join(built, 'output-metadata.json'), 'utf8')).elements[0];
fs.mkdirSync(out, { recursive: true });
fs.copyFileSync(path.join(built, meta.outputFile), path.join(out, 'wall-phone.apk'));
fs.writeFileSync(path.join(out, 'wall-phone.json'), JSON.stringify({ versionCode: meta.versionCode, versionName: meta.versionName }) + '\n');
console.log(`phone-app/wall-phone.apk: version ${meta.versionName} (${meta.versionCode})`);
