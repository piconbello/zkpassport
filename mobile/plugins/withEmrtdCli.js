// Ship the Android build of emrtd-cli (passport scan -> provable bundle) as a
// native library. Android only lets an app execute files from its
// nativeLibraryDir, and only extracts them there with legacy JNI packaging
// (expo-build-properties android.useLegacyPackaging in app.json). Built by
// scripts/prepare-prover.sh into prover-bin/<abi>/libemrtd_cli.so.
const { withDangerousMod } = require("expo/config-plugins");
const fs = require("fs");
const path = require("path");

module.exports = (config) =>
  withDangerousMod(config, [
    "android",
    async (c) => {
      const src = path.join(c.modRequest.projectRoot, "prover-bin");
      if (!fs.existsSync(src)) {
        throw new Error("prover-bin/ is missing: build the prover binaries before prebuild");
      }
      // Every lib*.so in prover-bin/<abi>/: libemrtd_cli.so and libmina.so
      // (the Mina node, see nodejs-project/minaNode.js).
      for (const abi of fs.readdirSync(src)) {
        const dst = path.join(c.modRequest.platformProjectRoot, "app", "src", "main", "jniLibs", abi);
        fs.mkdirSync(dst, { recursive: true });
        for (const f of fs.readdirSync(path.join(src, abi)).filter((f) => /^lib.*\.so$/.test(f))) {
          fs.copyFileSync(path.join(src, abi, f), path.join(dst, f));
        }
      }
      return c;
    },
  ]);
