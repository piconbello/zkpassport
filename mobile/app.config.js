// Extends app.json with values shared with the website (site/site.config.json):
// Android App Links for https://<site>/R#<request>, the links in the desktop
// page's QR code. The site serves .well-known/assetlinks.json with this app's
// signing certificate (scripts/build-site.sh), so Android opens these links in
// the app without asking.
const site = require('../site/site.config.json');

module.exports = ({ config }) => {
  if (config.android.package !== site.packageName) {
    throw new Error(`site/site.config.json packageName ${site.packageName} != app.json android.package ${config.android.package}`);
  }
  if (config.scheme !== site.appScheme) {
    throw new Error(`site/site.config.json appScheme ${site.appScheme} != app.json scheme ${config.scheme}`);
  }
  const host = new URL(site.origin).host;
  config.android.intentFilters = [
    ...(config.android.intentFilters ?? []),
    {
      action: 'VIEW',
      autoVerify: true,
      data: [{ scheme: 'https', host, pathPrefix: '/R' }],
      category: ['BROWSABLE', 'DEFAULT'],
    },
  ];
  config.extra = { ...config.extra, site: { origin: site.origin } };
  return config;
};
