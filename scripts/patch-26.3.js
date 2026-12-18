// Patches Java (pc) data for 26.2 & 26.3 and restores latest Bedrock data (including 1.26.70 / protocol 2259).
const { execSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const JAVA_COMMIT = '312f3cada17a7d9e2e1a1834fe26f17296163096';
const rootDir = path.join(__dirname, '..');

const targets = [
  path.join(rootDir, 'node_modules', 'minecraft-data'),
  path.join(rootDir, 'node_modules', 'bedrock-protocol', 'node_modules', 'minecraft-data'),
].filter((dir) => fs.existsSync(path.join(dir, 'minecraft-data', 'data')));

if (!targets.length) {
  console.log('[patch-26.3] minecraft-data not found, skipping.');
  process.exit(0);
}

function hasBedrock2259(dataDir) {
  try {
    const raw = fs.readFileSync(path.join(dataDir, 'bedrock', 'common', 'protocolVersions.json'), 'utf8');
    return raw.includes('2259');
  } catch {
    return false;
  }
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcdata-patch-'));
try {
  const needBedrockRestore = targets.some((dir) => !hasBedrock2259(path.join(dir, 'minecraft-data', 'data')));

  let upstreamData = null;
  if (needBedrockRestore) {
    console.log('[patch-26.3] Restoring latest Bedrock data (1.26.70 / protocol 2259)...');
    const upstreamTar = 'https://github.com/PrismarineJS/minecraft-data/archive/refs/heads/master.tar.gz';
    execSync(`curl -fsSL "${upstreamTar}" | tar -xz -C "${tmpDir}"`, { stdio: 'inherit' });
    upstreamData = path.join(tmpDir, 'minecraft-data-master', 'data');
  }

  console.log('[patch-26.3] Downloading Java 26.3 data...');
  const javaTar = `https://github.com/suisarbre/minecraft-data/archive/${JAVA_COMMIT}.tar.gz`;
  execSync(`curl -fsSL "${javaTar}" | tar -xz -C "${tmpDir}"`, { stdio: 'inherit' });
  const javaSrcData = path.join(tmpDir, `minecraft-data-${JAVA_COMMIT}`, 'data');

  for (const mcDataPkg of targets) {
    const destData = path.join(mcDataPkg, 'minecraft-data', 'data');
    const destPathsFile = path.join(destData, 'dataPaths.json');

    if (upstreamData && !hasBedrock2259(destData)) {
      fs.cpSync(path.join(upstreamData, 'bedrock'), path.join(destData, 'bedrock'), { recursive: true, force: true });
      const upPathsFile = path.join(upstreamData, 'dataPaths.json');
      if (fs.existsSync(destPathsFile) && fs.existsSync(upPathsFile)) {
        const destPaths = JSON.parse(fs.readFileSync(destPathsFile, 'utf8'));
        const upPaths = JSON.parse(fs.readFileSync(upPathsFile, 'utf8'));
        destPaths.bedrock = upPaths.bedrock;
        fs.writeFileSync(destPathsFile, JSON.stringify(destPaths, null, 2));
      }
    }

    fs.cpSync(path.join(javaSrcData, 'pc'), path.join(destData, 'pc'), { recursive: true, force: true });
    const javaPathsFile = path.join(javaSrcData, 'dataPaths.json');
    if (fs.existsSync(destPathsFile) && fs.existsSync(javaPathsFile)) {
      const destPaths = JSON.parse(fs.readFileSync(destPathsFile, 'utf8'));
      const javaPaths = JSON.parse(fs.readFileSync(javaPathsFile, 'utf8'));
      destPaths.pc = javaPaths.pc;
      fs.writeFileSync(destPathsFile, JSON.stringify(destPaths, null, 2));
    }

    console.log('[patch-26.3] Running generate_data.js...');
    execSync('node bin/generate_data.js', { cwd: mcDataPkg, stdio: 'inherit' });
  }

  console.log('[patch-26.3] Done! Java 26.3 and Bedrock 1.26.70 are ready.');
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
