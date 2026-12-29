const path = require('node:path');
const { getDefaultConfig } = require('expo/metro-config');

require('node:child_process').execFileSync(
  process.execPath,
  [require.resolve('./bundle.cjs')],
  {
    stdio: 'inherit',
  },
);

const config = getDefaultConfig(__dirname);
if (!config.resolver.assetExts.includes('html')) {
  config.resolver.assetExts.push('html');
}

const nativeLoroEntry = path.resolve(__dirname, 'modules/ziegel-loro/index.ts');
const defaultResolveRequest = config.resolver.resolveRequest;

config.resolver.resolveRequest = (context, moduleName, platform) => {
  if (moduleName === 'loro-crdt' || moduleName === 'loro-crdt/base64') {
    return {
      filePath: nativeLoroEntry,
      type: 'sourceFile',
    };
  }
  const resolve = defaultResolveRequest ?? context.resolveRequest;
  try {
    return resolve(context, moduleName, platform);
  } catch (error) {
    // Workspace packages use NodeNext `.js` import specifiers pointing to `.ts` sources.
    if (moduleName.endsWith('.js')) {
      try {
        return resolve(context, `${moduleName.slice(0, -3)}.ts`, platform);
      } catch {
        // Fall through and rethrow original error.
      }
    }
    throw error;
  }
};

module.exports = config;
