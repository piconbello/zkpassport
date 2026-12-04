// Package only arm64-v8a native libraries. The prover (libkimchi_napi), the
// Mina node (libmina) and the proving processes (libnodeproc) exist for arm64
// only, so the app cannot work on other ABIs; their libraries (x86, x86_64,
// armeabi-v7a copies of libnode, tesseract, ...) only made the APK ~50 MB bigger.
// Android Studio's emulator images for Apple silicon and current phones are arm64.
const { withAppBuildGradle } = require('@expo/config-plugins');

const MARK = '// withArm64Only';

module.exports = (config) =>
  withAppBuildGradle(config, (config) => {
    let g = config.modResults.contents;
    if (g.includes(MARK)) return config;
    const next = g.replace(/(defaultConfig\s*\{)/, `$1\n        ndk { abiFilters "arm64-v8a" }  ${MARK}`);
    if (next === g) throw new Error('withArm64Only: no defaultConfig in android/app/build.gradle');
    config.modResults.contents = next;
    return config;
  });
