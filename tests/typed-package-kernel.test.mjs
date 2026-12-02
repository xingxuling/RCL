import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  compileTypedPackage,
  verifyTypedPackageLock,
  runTypedPackageDemo,
  RCL_TYPED_PACKAGE_LOCK_FORMAT,
} from '../src/index.mjs';

function writePackage(dir) {
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'types'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'rcl.package.json'), JSON.stringify({
    format: 'rcl.typed-package.manifest.v0.32',
    name: 'firstlight.typed',
    version: '0.1.0',
    entry: 'src/app.rcl',
    types: ['types/core.rcltype'],
  }, null, 2));
  fs.writeFileSync(path.join(dir, 'types/core.rcltype'), `module core
export record User<T> {
  id: Text
  payload: T
}
export union LoginResult<T,E> {
  Ok(T)
  Err(E)
}
`);
  fs.writeFileSync(path.join(dir, 'src/app.rcl'), `reality TypedPackageDemo {
  facet app.user : core.User<Text> = { id: "u-1", payload: "seed" }
  facet app.login : core.LoginResult<Text, Text> = Ok("accepted")
}
`);
}

test('P3 typed package build writes a reproducible lockfile with type and program roots', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-typed-package-'));
  writePackage(dir);
  const result = compileTypedPackage(dir);
  assert.equal(result.ok, true);
  assert.equal(result.lock.format, RCL_TYPED_PACKAGE_LOCK_FORMAT);
  assert.equal(result.lock.package.name, 'firstlight.typed');
  assert.equal(result.lock.semantic.typedFacetCount, 2);
  assert.equal(result.lock.semantic.constructorCount, 2);
  assert.match(result.lock.lockRoot, /^[0-9a-f]{64}$/);
  assert.equal(fs.existsSync(path.join(dir, 'rcl.package.lock.json')), true);

  const lock = JSON.parse(fs.readFileSync(path.join(dir, 'rcl.package.lock.json'), 'utf8'));
  assert.equal(lock.lockRoot, result.lock.lockRoot);
  assert.equal(lock.roots.programRoot, result.programRoot);
  assert.ok(lock.files.some(item => item.path === 'types/core.rcltype' && item.role === 'type'));
});

test('P3 typed package verify detects source drift after lock generation', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-typed-package-drift-'));
  writePackage(dir);
  const build = compileTypedPackage(dir);
  assert.equal(build.ok, true);
  const verified = verifyTypedPackageLock(dir);
  assert.equal(verified.ok, true);

  fs.appendFileSync(path.join(dir, 'types/core.rcltype'), '\nexport alias MaybeUser = Option<User<Text>>\n');
  const drift = verifyTypedPackageLock(dir);
  assert.equal(drift.ok, false);
  assert.ok(drift.diagnostics.some(item => item.code === 'RCL_TYPED_PACKAGE_LOCK_MISMATCH'));
});

test('a partial package lock write preserves the previous lock and permits retry', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-typed-package-lock-write-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  writePackage(dir);
  const lockPath = path.join(dir, 'rcl.package.lock.json');
  assert.equal(compileTypedPackage(dir).ok, true);
  if (process.platform !== 'win32') fs.chmodSync(lockPath, 0o640);
  const lock = fs.readFileSync(lockPath);
  const packageFiles = fs.readdirSync(dir).sort();
  const freshPath = 'new.lock.json';

  const writeFile = fs.writeFileSync;
  const write = t.mock.method(fs, 'writeFileSync', (file, data) => {
    writeFile(file, Buffer.from(data).subarray(0, 4));
    throw Object.assign(new Error('injected partial package lock write'), { code: 'ENOSPC' });
  });
  try {
    for (const options of [{}, { lockPath: freshPath }]) {
      const failure = compileTypedPackage(dir, options);
      assert.equal(failure.ok, false);
      assert.equal(failure.diagnostics[0].code, 'ENOSPC');
    }
  } finally {
    write.mock.restore();
  }
  assert.deepEqual(fs.readFileSync(lockPath), lock);
  assert.deepEqual(fs.readdirSync(dir).sort(), packageFiles);
  assert.equal(verifyTypedPackageLock(dir).ok, true);
  assert.equal(compileTypedPackage(dir).ok, true);
  if (process.platform !== 'win32') assert.equal(fs.statSync(lockPath).mode & 0o777, 0o640);
  assert.equal(compileTypedPackage(dir, { lockPath: freshPath }).ok, true);
  assert.deepEqual(fs.readFileSync(path.join(dir, freshPath)), lock);
});

test('typed package lock output cannot replace a compiler input', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-typed-package-lock-alias-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  writePackage(dir);
  const cases = [
    ['./rcl.package.json', 'rcl.package.json'],
    ['src/./app.rcl', 'src/app.rcl'],
    ['types/../types/core.rcltype', 'types/core.rcltype'],
  ];
  const alias = 'aliased.lock.json';
  fs.linkSync(path.join(dir, 'src/app.rcl'), path.join(dir, alias));
  cases.push([alias, 'src/app.rcl']);

  for (const [lockPath, inputPath] of cases) {
    const input = path.join(dir, inputPath);
    const bytes = fs.readFileSync(input);
    const build = compileTypedPackage(dir, { lockPath });
    assert.equal(build.ok, false);
    assert.equal(build.diagnostics[0].code, 'RCL_TYPED_PACKAGE_LOCK_INPUT_COLLISION');
    assert.equal(build.diagnostics[0].path, inputPath);
    assert.deepEqual(fs.readFileSync(input), bytes);
    assert.deepEqual(fs.readFileSync(path.join(dir, lockPath)), bytes);
  }
  assert.equal(compileTypedPackage(dir).ok, true);
  assert.equal(verifyTypedPackageLock(dir).ok, true);
});

test('typed packages keep inputs and lock locations inside the physical package directory', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-typed-package-real-path-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const dir = path.join(base, 'package');
  const sibling = path.join(base, 'sibling');
  fs.mkdirSync(sibling);
  writePackage(dir);
  const manifestPath = path.join(dir, 'rcl.package.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  fs.copyFileSync(manifestPath, path.join(sibling, 'rcl.package.json'));
  fs.copyFileSync(path.join(dir, 'types/core.rcltype'), path.join(sibling, 'core.rcltype'));
  const shared = path.join(dir, 'shared');
  fs.symlinkSync(sibling, shared, 'junction');

  const built = compileTypedPackage(dir);
  assert.equal(built.ok, true);
  fs.copyFileSync(path.join(dir, 'rcl.package.lock.json'), path.join(sibling, 'existing.lock.json'));
  for (const result of [
    compileTypedPackage(dir, { manifestPath: 'shared/rcl.package.json' }),
    compileTypedPackage(dir, { lockPath: 'shared/new/deeper.lock.json' }),
    verifyTypedPackageLock(dir, { lockPath: 'shared/existing.lock.json' }),
  ]) {
    assert.equal(result.ok, false);
    assert.equal(result.diagnostics[0].code, 'RCL_TYPED_PACKAGE_PATH_ESCAPE');
  }
  assert.equal(fs.existsSync(path.join(sibling, 'new')), false);

  for (const types of [['shared/core.rcltype'], []]) {
    fs.writeFileSync(manifestPath, JSON.stringify({ ...manifest, types }));
    const result = compileTypedPackage(dir, { writeLock: false });
    assert.equal(result.ok, false);
    assert.equal(result.diagnostics[0].code, 'RCL_TYPED_PACKAGE_PATH_ESCAPE');
  }

  fs.rmSync(shared);
  fs.symlinkSync(path.join(dir, 'types'), path.join(dir, 'internal'), 'junction');
  const linkedRoot = path.join(base, 'linked-package');
  fs.symlinkSync(dir, linkedRoot, 'junction');
  fs.writeFileSync(manifestPath, JSON.stringify({ ...manifest, types: ['internal/core.rcltype'] }));
  assert.equal(compileTypedPackage(linkedRoot, { lockPath: 'internal/nested.lock.json' }).ok, true);
  assert.equal(verifyTypedPackageLock(linkedRoot, { lockPath: 'internal/nested.lock.json' }).ok, true);

  fs.writeFileSync(manifestPath, JSON.stringify({ ...manifest, types: [] }));
  fs.symlinkSync(dir, path.join(dir, 'types', 'cycle'), 'junction');
  const cycle = compileTypedPackage(dir, { writeLock: false });
  assert.equal(cycle.ok, false);
  assert.equal(cycle.diagnostics[0].code, 'RCL_TYPED_PACKAGE_DIRECTORY_CYCLE');
});

test('typed package build rejects malformed source bytes and keeps the existing lock', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-typed-package-utf8-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  writePackage(dir);
  assert.equal(compileTypedPackage(dir).ok, true);
  const lockPath = path.join(dir, 'rcl.package.lock.json');
  const lock = fs.readFileSync(lockPath);

  for (const relativePath of ['src/app.rcl', 'types/core.rcltype']) {
    const file = path.join(dir, relativePath);
    const original = fs.readFileSync(file);
    fs.appendFileSync(file, Buffer.from([0x23, 0x20, 0x80, 0x0a]));
    const build = compileTypedPackage(dir);
    assert.equal(build.ok, false);
    assert.equal(build.diagnostics[0].code, 'RCL_SOURCE_UTF8_INVALID');
    assert.equal(build.diagnostics[0].path, relativePath);
    assert.deepEqual(fs.readFileSync(lockPath), lock);
    fs.writeFileSync(file, original);
  }

  for (const [relativePath, run] of [
    ['rcl.package.json', compileTypedPackage],
    ['rcl.package.lock.json', verifyTypedPackageLock],
  ]) {
    const file = path.join(dir, relativePath);
    const original = fs.readFileSync(file);
    const extra = Buffer.concat([Buffer.from('{"description":"'), Buffer.from([0x80]), Buffer.from('",')]);
    fs.writeFileSync(file, Buffer.concat([extra, original.subarray(1)]));
    const result = run(dir);
    assert.equal(result.ok, false);
    assert.equal(result.diagnostics[0].code, 'RCL_TYPED_PACKAGE_JSON_INVALID');
    assert.equal(result.diagnostics[0].filePath, file);
    fs.writeFileSync(file, original);
  }
});

test('typed package lock and compiler use the same captured manifest and source bytes', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-typed-package-snapshot-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  writePackage(dir);
  const expected = compileTypedPackage(dir, { writeLock: false });
  assert.equal(expected.ok, true);

  const manifestPath = path.join(dir, 'rcl.package.json');
  const entryPath = path.join(dir, 'src/app.rcl');
  const typePath = path.join(dir, 'types/core.rcltype');
  const changedFiles = new Map([
    [manifestPath, fs.readFileSync(manifestPath, 'utf8').replace('0.1.0', '0.1.1')],
    [entryPath, fs.readFileSync(entryPath, 'utf8').replace('accepted', 'edited')],
    [typePath, `${fs.readFileSync(typePath, 'utf8')}\nexport alias Extra = Text\n`],
  ]);
  const readFile = fs.readFileSync;
  const read = t.mock.method(fs, 'readFileSync', (file, ...args) => {
    const content = readFile(file, ...args);
    if (changedFiles.has(file)) {
      fs.writeFileSync(file, changedFiles.get(file));
      changedFiles.delete(file);
    }
    return content;
  });
  let build;
  try {
    build = compileTypedPackage(dir);
  } finally {
    read.mock.restore();
  }
  assert.equal(changedFiles.size, 0);
  assert.equal(build.ok, true);
  assert.deepEqual(build.lock, expected.lock);
  const verified = verifyTypedPackageLock(dir);
  assert.equal(verified.ok, false);
  assert.equal(verified.diagnostics[0].code, 'RCL_TYPED_PACKAGE_LOCK_MISMATCH');
});

test('repeated manifest paths share a type source read and retain the lock inventory', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-typed-package-repeated-path-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  writePackage(dir);
  const manifestPath = path.join(dir, 'rcl.package.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.types.push('./types/core.rcltype');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  const expected = compileTypedPackage(dir, { writeLock: false });
  assert.equal(expected.ok, true);
  const typeEntries = expected.lock.files.filter(entry => entry.role === 'type');
  assert.equal(typeEntries.length, 2);
  assert.deepEqual(typeEntries[0], typeEntries[1]);

  const typePath = path.join(dir, 'types/core.rcltype');
  const readFile = fs.readFileSync;
  let reads = 0;
  const read = t.mock.method(fs, 'readFileSync', (file, ...args) => {
    const captured = readFile(file, ...args);
    if (file === typePath && ++reads === 1) fs.appendFileSync(typePath, '\nexport alias Added = Text\n');
    return captured;
  });
  let result;
  try {
    result = compileTypedPackage(dir);
  } finally {
    read.mock.restore();
  }
  assert.equal(reads, 1);
  assert.equal(result.ok, true);
  assert.deepEqual(result.lock, expected.lock);
  assert.equal(verifyTypedPackageLock(dir).diagnostics[0].code, 'RCL_TYPED_PACKAGE_LOCK_MISMATCH');
});

test('P3 typed package diagnostics reject unsafe or invalid manifests', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-typed-package-bad-'));
  fs.writeFileSync(path.join(dir, 'rcl.package.json'), JSON.stringify({
    format: 'rcl.typed-package.manifest.v0.32',
    name: 'bad package name',
    version: 'draft',
    entry: '../escape.rcl',
    types: [],
  }, null, 2));
  const result = compileTypedPackage(dir);
  assert.equal(result.ok, false);
  assert.ok(result.diagnostics.some(item => item.code === 'RCL_TYPED_PACKAGE_NAME_INVALID'));
  assert.ok(result.diagnostics.some(item => item.code === 'RCL_TYPED_PACKAGE_VERSION_INVALID'));
});

test('P3 typed package demo and CLI expose build and verify reports', () => {
  const demo = runTypedPackageDemo();
  assert.equal(demo.ok, true);
  assert.equal(demo.typedFacetCount, 2);
  assert.equal(demo.constructorCount, 2);
  assert.match(demo.lockRoot, /^[0-9a-f]{64}$/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-typed-package-cli-'));
  writePackage(dir);
  const cwd = new URL('..', import.meta.url);
  const buildOut = execFileSync('node', ['src/cli.mjs', 'type-package-build', dir], { cwd, encoding: 'utf8' });
  const build = JSON.parse(buildOut);
  assert.equal(build.ok, true);
  assert.equal(build.lock.semantic.constructorCount, 2);

  const verifyOut = execFileSync('node', ['src/cli.mjs', 'type-package-verify', dir], { cwd, encoding: 'utf8' });
  const verify = JSON.parse(verifyOut);
  assert.equal(verify.ok, true);
  assert.equal(verify.expectedLockRoot, build.lock.lockRoot);

  const demoOut = execFileSync('node', ['src/cli.mjs', 'type-package-demo'], { cwd, encoding: 'utf8' });
  const cliDemo = JSON.parse(demoOut);
  assert.equal(cliDemo.ok, true);
  assert.equal(cliDemo.verifyOk, true);

  fs.appendFileSync(path.join(dir, 'types/core.rcltype'), '\nexport alias Extra = Text\n');
  const drift = spawnSync(process.execPath, ['src/cli.mjs', 'type-package-verify', dir], { cwd, encoding: 'utf8' });
  assert.equal(drift.status, 1);
  const stale = JSON.parse(drift.stdout);
  assert.equal(stale.ok, false);
  assert.equal(stale.diagnostics[0].code, 'RCL_TYPED_PACKAGE_LOCK_MISMATCH');

  fs.appendFileSync(path.join(dir, 'types/core.rcltype'), Buffer.from([0x23, 0x20, 0x80, 0x0a]));
  const failure = spawnSync(process.execPath, ['src/cli.mjs', 'type-package-build', dir], { cwd, encoding: 'utf8' });
  assert.equal(failure.status, 1);
  const invalid = JSON.parse(failure.stdout);
  assert.equal(invalid.ok, false);
  assert.equal(invalid.diagnostics[0].code, 'RCL_SOURCE_UTF8_INVALID');
});
