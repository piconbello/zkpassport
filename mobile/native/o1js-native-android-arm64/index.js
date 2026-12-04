// o1js's native backend for Android (o1js requires `@o1js/native-${platform}-${arch}`).
//
// The addon is proof-systems' kimchi-napi at the commit o1js 3.1.0 ships,
// cross-compiled for aarch64-linux-android and linked against nodejs-mobile's
// libnode.so (mobile/native/build-kimchi-napi.sh). Android only loads code from
// the app's nativeLibraryDir, so the APK ships it there as libkimchi_napi.so
// and the app passes that path in O1JS_NATIVE_LIB.
const lib = process.env.O1JS_NATIVE_LIB;
if (!lib) throw new Error('O1JS_NATIVE_LIB is not set (path to libkimchi_napi.so)');
const m = { exports: {} };
process.dlopen(m, lib);
module.exports = m.exports;
