# Agent rules — eval fixture

tdd-test-command: node --test {files}
merge: ask

## Import-order lint

Every import block is sorted: `node:` builtins first, then local `./` imports, each
group alphabetical by module path. `./node_modules/.bin/import-lint` fails on an
out-of-order block. Reorder imports to pass it; never change what a module imports.
