// Check the actual publisher and test host against the same inventory used for advisory queries.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { parse } from 'yaml';
import { npmQueries } from '../scripts/stability-gates/dependency-lock-parser.mjs';

const root = createRequire(new URL('../package.json', import.meta.url));
const publisher = createRequire(root.resolve('@vscode/vsce/package.json'));
const host = createRequire(root.resolve('@vscode/test-electron'));
const lock = parse(readFileSync(new URL('../pnpm-lock.yaml', import.meta.url), 'utf8'),
  { uniqueKeys: true, maxAliasCount: 0 });
const queries = npmQueries(lock);

function checkDependency(name, version, expectedConsumers) {
  const versions = queries.filter(query => query.package.name === name).map(query => query.version);
  assert.deepEqual(versions, [version]);
  const consumers = Object.entries(lock.snapshots)
    .filter(([, snapshot]) => Object.hasOwn(snapshot.dependencies ?? {}, name));
  assert.deepEqual(consumers.map(([key]) => key).sort(), expectedConsumers);
  for (const [, snapshot] of consumers) assert.equal(snapshot.dependencies[name], version);
}

test('the publisher uses the reviewed HTML parser and its matching entity decoder', () => {
  checkDependency('parse5', '8.1.1', ['@vscode/vsce@4.0.0']);
  checkDependency('entities', '9.0.0', ['parse5@8.1.1']);
  const parser = createRequire(publisher.resolve('parse5'));
  assert.equal(parser('../package.json').version, '8.1.1');
  const html = publisher('parse5');
  const fragment = html.parseFragment('<b>A &amp; B</b>');
  assert.equal(fragment.childNodes[0].childNodes[0].value, 'A & B');
  assert.equal(html.serialize(fragment), '<b>A &amp; B</b>');
});

test('publisher, test host and token library resolve one reviewed semver release', () => {
  checkDependency('semver', '7.8.6', ['@vscode/test-electron@3.1.0', '@vscode/vsce@4.0.0', 'jsonwebtoken@9.0.3']);
  const identity = createRequire(publisher.resolve('@azure/identity'));
  const msal = createRequire(identity.resolve('@azure/msal-node'));
  const tokens = createRequire(msal.resolve('jsonwebtoken'));
  for (const consumer of [publisher, host, tokens]) {
    assert.equal(consumer('semver/package.json').version, '7.8.6');
    assert.equal(consumer('semver').satisfies('1.2.3', '^1.0.0'), true);
    assert.equal(consumer('semver').satisfies('2.0.0', '^1.0.0'), false);
  }
});
