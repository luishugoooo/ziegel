const { execFileSync } = require('node:child_process');
const { join } = require('node:path');
const { Arch } = require('electron-builder');

module.exports = ({ electronPlatformName, arch }) => {
  execFileSync(
    'bun',
    [
      join(__dirname, '../scripts/setup-tinymist.ts'),
      '--target',
      `${electronPlatformName}/${Arch[arch]}`,
    ],
    { stdio: 'inherit' },
  );
};
