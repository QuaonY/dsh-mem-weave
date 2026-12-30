import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { VENDOR_PACKAGES } from './vendor-pins.mjs';

const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const tag = process.env.RELEASE_TAG;
if (tag && tag !== `v${pkg.version}`) throw Error(`Expected tag v${pkg.version}, got ${tag}`);
const notes = readFileSync('CHANGELOG.md', 'utf8').split(/(?=^## \[)/m)
  .find(section => section.startsWith(`## [${pkg.version}]`));
if (tag && !notes?.trim().includes('\n')) throw Error(`Missing release notes for ${tag}`);

mkdirSync('release-out');
const [pack] = JSON.parse(execSync('npm pack --ignore-scripts --json --pack-destination release-out', {
  encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
}));
const filename = `${pkg.name}-${pkg.version}.tgz`;
if (pack.filename !== filename) throw Error('Unexpected package filename');
const files = new Set(pack.files.map(file => file.path));
const required = ['package.json', 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'cordis.patch.yml', 'lib/index.js', 'lib/client.js',
  ...Object.keys(VENDOR_PACKAGES).map(name => `lib/vendor/node_modules/${name}/package.json`),
  ...['win32-x64/vec0.dll', 'linux-x64/vec0.so', 'linux-arm64/vec0.so', 'darwin-x64/vec0.dylib', 'darwin-arm64/vec0.dylib'].map(file => `lib/native/${file}`)];
for (const file of required) if (!files.has(file)) throw Error(`Missing package file: ${file}`);
for (const file of files) {
  if ((!required.includes(file) && !['README.md', 'README.zh-CN.md'].includes(file) && !file.startsWith('lib/vendor/')) ||
      /(^|\/)(\.env[^/]*|\.npmrc|plans|test-data|fixtures|tmp)(\/|$)|\.(db|sqlite|pem|key|log|tgz)$/i.test(file)) {
    throw Error(`Unexpected package file: ${file}`);
  }
}
const hash = createHash('sha256').update(readFileSync(`release-out/${filename}`)).digest('hex');
writeFileSync(`release-out/${filename}.sha256`, `${hash}  ${filename}\n`);
if (tag) writeFileSync('release-out/RELEASE_NOTES.md', `${notes.trim()}\n`);
console.log(`${filename}: ${files.size} files, SHA256 ${hash}`);
