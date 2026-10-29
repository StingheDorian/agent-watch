// Uploads the Windows installer in release/ as a GitHub Release tagged
// v<version>, pointing at the current commit. Usage: npm run release:win
// (builds first). Needs the GitHub CLI logged in and the commit pushed.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.join(__dirname, '..');
const { version } = require('../package.json');
const tag = `v${version}`;
const files = [
  `Agent-Watch-Setup-${version}.exe`,
  `Agent-Watch-Setup-${version}.exe.blockmap`,
  'latest.yml',
].map((f) => path.join(root, 'release', f));

const missing = files.filter((f) => !fs.existsSync(f));
if (missing.length) {
  console.error('Missing build output, run npm run dist:win first:\n  ' + missing.join('\n  '));
  process.exit(1);
}

const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root }).toString().trim();
execFileSync('gh', [
  'release', 'create', tag, ...files,
  '--target', sha,
  '--title', `Agent Watch ${version}`,
  '--generate-notes',
], { cwd: root, stdio: 'inherit' });
