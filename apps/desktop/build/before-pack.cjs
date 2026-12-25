const { execFileSync } = require('node:child_process');
const { join } = require('node:path');
const { Arch } = require('electron-builder');

module.exports = ({ electronPlatformName, arch }) => {
  const target = `${electronPlatformName}/${Arch[arch]}`;
  execFileSync(
    'bun',
    [join(__dirname, '../scripts/setup-tinymist.ts'), '--target', target],
    { stdio: 'inherit' },
  );
  execFileSync(
    'bun',
    [join(__dirname, '../scripts/setup-proofreader.ts'), '--target', target],
    { stdio: 'inherit' },
  );
};
