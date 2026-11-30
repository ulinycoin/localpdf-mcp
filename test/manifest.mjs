// The MCP Registry manifest, the npm package and the README must name the same
// version; 0.1.5 shipped while server.json still said 0.1.4.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (name) => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');
const pkg = JSON.parse(read('package.json'));
const server = JSON.parse(read('server.json'));
const readme = read('README.md');

assert.equal(server.version, pkg.version, 'server.json version differs from package.json');
assert.equal(server.packages?.[0]?.version, pkg.version, 'server.json package version differs from package.json');
assert.ok(
  readme.includes(`Status: **${pkg.version}`),
  `README status line does not mention ${pkg.version}`,
);
console.log(`manifest: ok (${pkg.version} in package.json, server.json and README)`);
