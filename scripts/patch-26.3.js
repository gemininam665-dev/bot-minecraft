// Patches Java (pc) data for 26.2 & 26.3 without overwriting newer Bedrock data.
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
  console.log('[patch-26.3] Downloading Java 26.3 data...');
  const tarUrl = `https://github.com/suisarbre/minecraft-data/archive/${COMMIT}.tar.gz`;
  execSync(`curl -fsSL "${tarUrl}" | tar -xz -C "${tmpDir}"`, { stdio: 'inherit' });

  const srcData = path.join(tmpDir, `minecraft-data-${COMMIT}`, 'data');

  console.log('[patch-26.3] Updating Java (pc) data only, preserving Bedrock data...');
  fs.cpSync(path.join(srcData, 'pc'), path.join(destData, 'pc'), { recursive: true, force: true });

  const destPathsFile = path.join(destData, 'dataPaths.json');
  const srcPathsFile = path.join(srcData, 'dataPaths.json');
  if (fs.existsSync(destPathsFile) && fs.existsSync(srcPathsFile)) {
    const destPaths = JSON.parse(fs.readFileSync(destPathsFile, 'utf8'));
    const srcPaths = JSON.parse(fs.readFileSync(srcPathsFile, 'utf8'));
    destPaths.pc = srcPaths.pc;
    fs.writeFileSync(destPathsFile, JSON.stringify(destPaths, null, 2));
  }

  console.log('[patch-26.3] Running generate_data.js...');
  execSync('node bin/generate_data.js', { cwd: mcDataPkg, stdio: 'inherit' });
  console.log('[patch-26.3] Done! Java 26.3 and Bedrock data are ready.');
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
