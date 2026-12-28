const { createRequire } = require('node:module');
const { join } = require('node:path');

const mainEntitlements = join(__dirname, 'entitlements.mac.plist');
const inheritEntitlements = join(__dirname, 'entitlements.mac.inherit.plist');

function entitlementsForMacBinary(filePath, appPath) {
  if (filePath === appPath) return mainEntitlements;
  // Electron's V8/Chromium helper processes require MAP_JIT under Hardened Runtime.
  if (
    filePath.includes('Helper (Renderer).app') ||
    filePath.includes('Helper (GPU).app') ||
    filePath.endsWith('Helper.app') ||
    filePath.includes('Helper.app/')
  ) {
    return mainEntitlements;
  }
  // Rust sidecars (tinymist, ziegel-proofreader), Helper (Plugin), frameworks,
  // and other nested binaries receive no JIT or library-validation relaxations.
  return inheritEntitlements;
}

async function sign(opts) {
  const fromElectronBuilder = createRequire(
    require.resolve('electron-builder'),
  );
  const { sign: defaultSign } = fromElectronBuilder(
    'app-builder-lib/out/codeSign/macCodeSign',
  );
  const baseOptionsForFile = opts.optionsForFile;
  return defaultSign({
    ...opts,
    optionsForFile(filePath) {
      const base = baseOptionsForFile ? baseOptionsForFile(filePath) : {};
      return {
        ...base,
        entitlements: entitlementsForMacBinary(filePath, opts.app),
      };
    },
  });
}

module.exports = sign;
module.exports.entitlementsForMacBinary = entitlementsForMacBinary;
module.exports.mainEntitlements = mainEntitlements;
module.exports.inheritEntitlements = inheritEntitlements;
