// The Android asset packager skips directories whose names start with "_"
// (default ignoreAssetsPattern "<dir>_*"), but nodejs-mobile's copy list
// still names their files, so the first launch crashes ("Node assets copy
// failed", e.g. o1js/src/.../zod/lib/__tests__). Keep the default pattern
// minus that rule. Hidden files (".*") stay excluded, like nodejs-mobile does.
//
// NOTE: with AGP 8.5 the asset merge reads only the ANDROID_AAPT_IGNORE
// environment variable, not this setting. Build with ANDROID_AAPT_IGNORE set
// (prepare-prover.sh does); this block is kept for AGP versions that honour it.
const { withAppBuildGradle } = require("expo/config-plugins");

const MARK = "// withNodeAssetsPattern";
const BLOCK = `
${MARK}
android {
    androidResources {
        ignoreAssetsPattern '!.svn:!.git:!.ds_store:!*.scc:.*:!CVS:!thumbs.db:!picasa.ini:!*~'
    }
}
`;

module.exports = (config) =>
  withAppBuildGradle(config, (c) => {
    if (!c.modResults.contents.includes(MARK)) c.modResults.contents += BLOCK;
    return c;
  });
