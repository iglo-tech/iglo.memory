#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
mkdir -p dist
# Pinned Node-API headers from devDependencies; NODE_INCLUDE_DIR overrides them.
include=${NODE_INCLUDE_DIR:-node_modules/node-api-headers/include}
case "$(uname -s)" in
  Linux) cc -shared -fPIC -O2 -Wall -Wextra -Werror -DNAPI_VERSION=8 -I"$include" native/lock.c -o dist/lock.node ;;
  Darwin) cc -bundle -undefined dynamic_lookup -O2 -Wall -Wextra -Werror -DNAPI_VERSION=8 -I"$include" native/lock.c -o dist/lock.node ;;
  *) echo 'This build needs a POSIX flock implementation.' >&2; exit 1 ;;
esac
