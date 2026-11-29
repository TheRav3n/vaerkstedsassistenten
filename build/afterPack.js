/**
 * electron-builder afterPack-hook: sætter ikon + version-info på den bygget .exe manuelt via
 * rcedit — bruges i stedet for electron-builder's indbyggede "signAndEditExecutable", som kræver
 * at udpakke winCodeSign (kræver symlink-rettigheder vi ikke har i dette miljø).
 */
const path = require('path');

module.exports = async function afterPack(context) {
  if (context.electronPlatformName !== 'win32') return;

  const { rcedit } = await import('rcedit');
  const exePath = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.exe`);

  await rcedit(exePath, {
    icon: path.join(__dirname, 'icon.ico'),
    'version-string': {
      CompanyName: 'Tim Ravn',
      FileDescription: 'Værkstedsassistenten',
      ProductName: 'Værkstedsassistenten',
    },
    'file-version': context.packager.appInfo.version,
    'product-version': context.packager.appInfo.version,
  });
};
