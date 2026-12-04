// A `node` executable for Android: nodejs-mobile ships Node only as a library
// (libnode.so), so the app has no binary to start a child Node process with.
// This is that binary. Shipped as lib/arm64-v8a/libnodeproc.so (Android only
// runs executables from the app's native library directory) and used to run
// each proving step in its own process, so its memory is returned to the
// system when the step exits.
namespace node { int Start(int argc, char** argv); }

int main(int argc, char** argv) { return node::Start(argc, argv); }
