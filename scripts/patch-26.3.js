// Patches node_modules/minecraft-data with full data (including 26.2 & 26.3) from suisarbre/minecraft-data PR #1345.
const { execSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const COMMIT = '312f3cada17a7d9e2e1a1834fe26f17296163096';
const mcDataPkg = path.join(__dirname, '..', 'node_modules', 'minecraft-data');
const destData = path.join(mcDataPkg, 'minecraft-data', 'data');

if (!fs.existsSync(destData)) {
  console.log('[patch-26.3] minecraft-data not found, skipping.');
  process.exit(0);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcdata-26-3-'));
try {
  console.log('[patch-26.3] Downloading minecraft-data 26.3 patch...');
  const tarUrl = `https://github.com/suisarbre/minecraft-data/archive/${COMMIT}.tar.gz`;
  execSync(`curl -fsSL "${tarUrl}" | tar -xz -C "${tmpDir}"`, { stdio: 'inherit' });

  const srcData = path.join(tmpDir, `minecraft-data-${COMMIT}`, 'data');
  console.log('[patch-26.3] Copying full minecraft-data directory...');
  fs.cpSync(srcData, destData, { recursive: true, force: true });

  console.log('[patch-26.3] Running generate_data.js...');
  execSync('node bin/generate_data.js', { cwd: mcDataPkg, stdio: 'inherit' });
  console.log('[patch-26.3] Done! Minecraft 26.3 is ready.');
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
