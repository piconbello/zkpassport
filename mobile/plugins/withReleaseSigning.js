// Release builds signed with the company's upload/release key instead of the
// debug key. The key never enters the repository: Gradle reads its location
// and passwords from ~/.gradle/gradle.properties (or ORG_GRADLE_PROJECT_*
// environment variables):
//
//   ZKP_UPLOAD_STORE_FILE=/absolute/path/zkpassport-release.jks
//   ZKP_UPLOAD_STORE_PASSWORD=...
//   ZKP_UPLOAD_KEY_ALIAS=release
//   ZKP_UPLOAD_KEY_PASSWORD=...
//
// Without these properties the
// release build is signed with the debug key and Gradle prints a warning.
const { withAppBuildGradle } = require('@expo/config-plugins');

const MARK = '// withReleaseSigning';

const SIGNING = `
        release {  ${MARK}
            if (project.hasProperty('ZKP_UPLOAD_STORE_FILE')) {
                storeFile file(ZKP_UPLOAD_STORE_FILE)
                storePassword ZKP_UPLOAD_STORE_PASSWORD
                keyAlias ZKP_UPLOAD_KEY_ALIAS
                keyPassword ZKP_UPLOAD_KEY_PASSWORD
            }
        }`;

module.exports = (config) =>
  withAppBuildGradle(config, (config) => {
    let g = config.modResults.contents;
    if (g.includes(MARK)) return config;
    // add a "release" signing config next to the debug one
    g = g.replace(/(signingConfigs\s*\{\s*\n\s*debug\s*\{[^}]*\})/, `$1${SIGNING}`);
    // and use it for release builds when the key is configured
    g = g.replace(
      /(buildTypes\s*\{[\s\S]*?release\s*\{[\s\S]*?)signingConfig signingConfigs\.debug/,
      `$1signingConfig project.hasProperty('ZKP_UPLOAD_STORE_FILE') ? signingConfigs.release : signingConfigs.debug  ${MARK}`,
    );
    if (!g.includes(`signingConfigs.release : signingConfigs.debug  ${MARK}`) || !g.includes(`release {  ${MARK}`)) {
      throw new Error('withReleaseSigning: could not patch android/app/build.gradle (template changed?)');
    }
    g += `
if (!project.hasProperty('ZKP_UPLOAD_STORE_FILE')) {  ${MARK}
    logger.warn('zkPassport: ZKP_UPLOAD_STORE_FILE is not set; release builds are signed with the DEBUG key (not for distribution)')
}
`;
    config.modResults.contents = g;
    return config;
  });
