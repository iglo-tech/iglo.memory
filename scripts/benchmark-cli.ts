// Test executable only: production CLI and transport with a controlled query
// response. Never included by scripts/build.sh or the product launcher.
// ES modules evaluate in import order: the fetch stub is installed first.
import '@/scripts/benchmark-fetch-stub';
import '@/src/cli';
