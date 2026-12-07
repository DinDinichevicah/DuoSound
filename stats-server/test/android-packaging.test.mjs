import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const manifest = JSON.parse(read('manifest.webmanifest'));
const twa = JSON.parse(read('android/twa-manifest.json'));

// размер PNG читается из заголовка файла (байты 16–23)
function pngSize(file) {
  const buf = fs.readFileSync(path.join(root, file));
  assert.equal(buf.subarray(1, 4).toString('ascii'), 'PNG', file + ' is not a PNG');
  return [buf.readUInt32BE(16), buf.readUInt32BE(20)];
}
const localPath = (src) => src.replace(/^https?:\/\/[^/]+\//, '').replace(/^\//, '');

test('web manifest has real PNG icons: 192, 512 and a maskable one', () => {
  const find = (size, purpose) => manifest.icons.find((i) => i.type === 'image/png' && i.sizes === size + 'x' + size && i.purpose === purpose);
  for (const [size, purpose] of [[192, 'any'], [512, 'any'], [512, 'maskable']]) {
    const icon = find(size, purpose);
    assert.ok(icon, 'missing ' + size + ' ' + purpose + ' icon');
    assert.deepEqual(pngSize(localPath(icon.src)), [size, size]);
  }
});

test('Android config points at existing PNG icons and the same start URL as the web manifest', () => {
  for (const key of ['iconUrl', 'maskableIconUrl']) {
    assert.match(twa[key], /\.png$/, key + ' must be PNG: Bubblewrap cannot use SVG');
    assert.deepEqual(pngSize(localPath(twa[key])), [512, 512]);
  }
  assert.equal(twa.packageId, 'com.duosound.app');
  assert.equal(twa.startUrl, manifest.start_url);
  assert.equal(twa.webManifestUrl, 'https://' + twa.host + '/manifest.webmanifest');
});

test('Android build workflow never asks questions and signs the APK', () => {
  const wf = read('.github/workflows/android-twa.yml');
  assert.ok(!/bubblewrap updateConfig/.test(wf), 'updateConfig asks interactive questions and crashes in CI');
  assert.ok(wf.includes('config.json'), 'Bubblewrap config must be written without prompts');
  assert.ok(wf.includes('BUBBLEWRAP_KEYSTORE_PASSWORD') && wf.includes('BUBBLEWRAP_KEY_PASSWORD'), 'passwords must come from the environment');
  assert.ok(!/--skipSigning/.test(wf), 'an unsigned APK cannot be installed on a phone');
});

test('server publishes Digital Asset Links for the same Android package', () => {
  const server = read('stats-server/server.js');
  assert.ok(server.includes("'/.well-known/assetlinks.json'"), 'assetlinks route is missing (express.static ignores dotfolders)');
  assert.ok(server.includes("package_name: '" + twa.packageId + "'"));
});

test('Docker image ships every file the Android app needs', () => {
  const docker = read('Dockerfile');
  for (const f of ['manifest.webmanifest', 'sw.js', 'icons/']) assert.ok(docker.includes(f), f + ' is not copied into the image');
});

test('permanent signing key is stored encrypted only and its fingerprint is published', () => {
  assert.ok(fs.existsSync(path.join(root, 'android/duosound-upload-key.keystore.enc')), 'encrypted key is missing');
  assert.ok(!fs.existsSync(path.join(root, 'android/duosound-upload-key.keystore')), 'plain keystore must never be committed');
  assert.match(read('.gitignore'), /\*\.keystore/);
  assert.match(read('stats-server/server.js'), /ANDROID_RELEASE_SHA256 = '([0-9A-F]{2}:){31}[0-9A-F]{2}'/);
  assert.match(read('.github/workflows/android-twa.yml'), /ANDROID_KEYSTORE_PASSWORD/);
});

test('APK is published to Releases only when signed with the permanent key', () => {
  const wf = read('.github/workflows/android-twa.yml');
  assert.match(wf, /contents: write/);
  assert.match(wf, /if: steps\.key\.outputs\.mode == 'release'[\s\S]*gh release create/);
  assert.ok(wf.includes('DuoSound.apk'), 'asset name must stay stable for the permanent download link');
});
