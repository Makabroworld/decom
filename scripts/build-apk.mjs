// Builds the DeCom Android app (debug-signed APK) and copies it to apk/decom.apk,
// where the desktop app serves it to phones that scan the QR code.
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const env = { ...process.env };
if (!env.JAVA_HOME) {
  const candidates = ['C:/Program Files/Java/jdk-21', 'C:/Program Files/Android/Android Studio/jbr', 'C:/Program Files/Android/Android Studio1/jbr'];
  env.JAVA_HOME = candidates.find((p) => fs.existsSync(path.join(p, 'bin'))) ?? '';
}
if (!env.ANDROID_HOME) env.ANDROID_HOME = path.join(os.homedir(), 'AppData/Local/Android/Sdk');
if (!fs.existsSync('android/local.properties')) fs.writeFileSync('android/local.properties', `sdk.dir=${env.ANDROID_HOME.split(path.sep).join('/')}\n`);

const run = (cmd, cwd = '.') => execSync(cmd, { stdio: 'inherit', cwd, env });
run('npx vite build');
run('npx cap sync android');
run(`"${path.resolve('android', process.platform === 'win32' ? 'gradlew.bat' : 'gradlew')}" assembleDebug`, 'android');
fs.mkdirSync('apk', { recursive: true });
fs.copyFileSync('android/app/build/outputs/apk/debug/app-debug.apk', 'apk/decom.apk');
console.log(`apk/decom.apk ${(fs.statSync('apk/decom.apk').size / 1e6).toFixed(1)} MB`);
