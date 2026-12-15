const { getDefaultConfig } = require('expo/metro-config');
require('node:child_process').execFileSync(
  process.execPath,
  [require.resolve('./bundle.cjs')],
  {
    stdio: 'inherit',
  },
);
const config = getDefaultConfig(__dirname);
if (!config.resolver.assetExts.includes('html'))
  config.resolver.assetExts.push('html');
module.exports = config;
