// Release dex merging (nodejs-mobile + o1js) runs out of memory with Gradle's
// default 2 GB heap and then hangs in GC. Prebuild regenerates
// android/gradle.properties, so set the heap here.
const { withGradleProperties } = require("expo/config-plugins");
module.exports = (config) =>
  withGradleProperties(config, (c) => {
    c.modResults = c.modResults.filter((p) => p.key !== "org.gradle.jvmargs");
    c.modResults.push({ type: "property", key: "org.gradle.jvmargs", value: "-Xmx4096m -XX:MaxMetaspaceSize=1024m" });
    return c;
  });
