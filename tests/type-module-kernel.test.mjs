import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  compileTypedModuleGraph,
  parseTypeExpression,
  parseTypedModuleSource,
  readTypedModuleSourcesFromDir,
  runTypeModuleDemo,
} from '../src/type-module-kernel.mjs';

const sampleSources = {
  'core.rcltype': `module core
export record User<T> {
  id: Text
  payload: T
  tags: Array<Text>
}
export union AuthState {
  Guest
  LoggedIn(User<Text>)
  Failed(Text)
}
export alias MaybeUser = Option<User<Text>>
export interface Renderer {
  render(User<Text>) -> Result<Text, Text>
}`,
  'app.rcltype': `module app
import core
record Session {
  user: MaybeUser
  state: AuthState
  output: Result<Text, Text>
}`,
};

test('P3 Type Module Kernel compiles records, tagged unions, generics, Option/Result and interfaces into stable semantic IR', () => {
  const report = compileTypedModuleGraph(sampleSources, { throwOnError: true });
  assert.equal(report.ok, true);
  assert.equal(report.ir.format, 'rcl.type-module.semantic-ir.v0.29');
  assert.equal(report.ir.moduleCount, 2);
  assert.equal(report.ir.declarationCount, 5);
  assert.match(report.irRoot, /^[0-9a-f]{64}$/);
  const app = report.ir.modules.find(item => item.name === 'app');
  const session = app.declarations.find(item => item.name === 'Session');
  assert.deepEqual(session.fields.map(field => [field.name, field.canonicalType]), [
    ['user', 'core::MaybeUser'],
    ['state', 'core::AuthState'],
    ['output', 'Result<Text,Text>'],
  ]);
  const renderer = report.ir.modules.find(item => item.name === 'core').declarations.find(item => item.name === 'Renderer');
  assert.equal(renderer.methods[0].canonicalReturnType, 'Result<Text,Text>');
  assert.equal(renderer.methods[0].params[0].canonicalType, 'core::User<Text>');
});

test('P3 Type Module Kernel keeps source locations for declarations and nested type references', () => {
  const parsed = parseTypedModuleSource(sampleSources['core.rcltype'], { modulePath: 'core.rcltype' });
  const user = parsed.declarations.find(item => item.name === 'User');
  assert.equal(user.location.modulePath, 'core.rcltype');
  assert.equal(user.location.line, 2);
  assert.equal(user.fields[1].type.name, 'T');
  assert.equal(user.fields[1].type.location.line, 4);
  const type = parseTypeExpression('Result<Option<Text>, core.User<Text>>', { modulePath: 'inline', line: 1, column: 1 });
  assert.equal(type.name, 'Result');
  assert.equal(type.args[0].name, 'Option');
  assert.equal(type.args[1].name, 'core.User');
});

test('P3 Type Module Kernel diagnoses missing modules, cycles, arity mismatch and duplicate declarations', () => {
  const report = compileTypedModuleGraph({
    'a.rcltype': `module a
import b
import missing
export record Box<T> { value: T }
record Box { broken: Option<Text, Number> }`,
    'b.rcltype': `module b
import a
record Use { item: UnknownType }`,
  });
  assert.equal(report.ok, false);
  const codes = report.diagnostics.map(item => item.code);
  assert.ok(codes.includes('RCL_MODULE_MISSING'));
  assert.ok(codes.includes('RCL_MODULE_CYCLE'));
  assert.ok(codes.includes('RCL_TYPE_DECL_DUPLICATE'));
  assert.ok(codes.includes('RCL_TYPE_ARITY_MISMATCH'));
  assert.ok(codes.includes('RCL_TYPE_REFERENCE_MISSING'));
});

test('P3 Type Module Kernel reads multi-file typed modules and demo emits verified closure', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-type-mod-'));
  fs.writeFileSync(path.join(dir, 'core.rcltype'), sampleSources['core.rcltype']);
  fs.writeFileSync(path.join(dir, 'app.rcltype'), sampleSources['app.rcltype']);
  const sources = readTypedModuleSourcesFromDir(dir);
  assert.deepEqual(Object.keys(sources).sort(), ['app.rcltype', 'core.rcltype']);
  const report = compileTypedModuleGraph(sources, { throwOnError: true });
  assert.equal(report.ok, true);
  const demo = runTypeModuleDemo();
  assert.equal(demo.stage, 'type-module-kernel-v0.29');
  assert.equal(demo.ok, true);
  assert.equal(demo.moduleCount, 2);
  assert.match(demo.root, /^[0-9a-f]{64}$/);
});

test('type module file and directory loading reject invalid UTF-8 bytes', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-type-utf8-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const nested = path.join(dir, 'nested');
  fs.mkdirSync(nested);
  const file = path.join(nested, 'core.rcltype');
  const source = '\uFEFFmodule core\r\n# Literal \uFFFD\r\nexport alias Name = Text\r\n';
  fs.writeFileSync(file, source);
  assert.deepEqual(readTypedModuleSourcesFromDir(dir), { 'nested/core.rcltype': source });

  fs.appendFileSync(file, Buffer.from([0x23, 0x20, 0x80, 0x0a]));
  assert.throws(() => readTypedModuleSourcesFromDir(file), { code: 'RCL_SOURCE_UTF8_INVALID' });
  assert.throws(() => readTypedModuleSourcesFromDir(dir), { code: 'RCL_SOURCE_UTF8_INVALID' });

  const reportPath = path.join(dir, 'report.json');
  const result = spawnSync(process.execPath, ['src/cli.mjs', 'type-module-check', dir, reportPath], {
    cwd: new URL('..', import.meta.url),
    encoding: 'utf8',
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /RCL_SOURCE_UTF8_INVALID.*core\.rcltype/);
  assert.equal(fs.existsSync(reportPath), false);
});

test('type module discovery rejects ancestor cycles and preserves ordinary directory links', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-type-directory-links-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'project');
  const shared = path.join(base, 'shared');
  fs.mkdirSync(root);
  fs.mkdirSync(shared);
  fs.writeFileSync(path.join(shared, 'core.rcltype'), sampleSources['core.rcltype']);
  fs.symlinkSync(shared, path.join(root, 'one'), 'junction');
  fs.symlinkSync(shared, path.join(root, 'two'), 'junction');
  assert.deepEqual(readTypedModuleSourcesFromDir(root), {
    'one/core.rcltype': sampleSources['core.rcltype'],
    'two/core.rcltype': sampleSources['core.rcltype'],
  });

  fs.symlinkSync(root, path.join(shared, 'back'), 'junction');
  assert.throws(() => readTypedModuleSourcesFromDir(root), error => {
    assert.equal(error.code, 'RCL_TYPE_MODULE_DIRECTORY_CYCLE');
    assert.equal(error.diagnostics[0].path, 'one/back');
    return true;
  });

  const output = path.join(base, 'report.json');
  const failure = spawnSync(process.execPath, ['src/cli.mjs', 'type-module-check', root, output], {
    cwd: new URL('..', import.meta.url), encoding: 'utf8',
  });
  assert.equal(failure.status, 1);
  assert.match(failure.stderr, /directory 'one\/back' forms a cycle/);
  assert.equal(fs.existsSync(output), false);
});

test('P3 Type Module CLI exposes demo and directory check reports source-located semantic IR', () => {
  const cwd = new URL('..', import.meta.url);
  const demoOut = execFileSync('node', ['src/cli.mjs', 'type-module-demo'], { cwd, encoding: 'utf8' });
  const demo = JSON.parse(demoOut);
  assert.equal(demo.ok, true);
  assert.equal(demo.declarationCount, 5);
  const reportPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-type-report-')), 'report.json');
  const checkOut = execFileSync('node', ['src/cli.mjs', 'type-module-check', 'examples/type-modules', reportPath], { cwd, encoding: 'utf8' });
  const report = JSON.parse(checkOut);
  assert.equal(report.ok, true);
  assert.equal(report.sourceCount, 2);
  assert.equal(fs.existsSync(reportPath), true);
  assert.equal(JSON.parse(fs.readFileSync(reportPath, 'utf8')).ir.moduleCount, 2);

  const invalidModule = path.join(path.dirname(reportPath), 'broken.rcltype');
  fs.writeFileSync(invalidModule, 'module broken\nimport absent\n');
  const failure = spawnSync(process.execPath, ['src/cli.mjs', 'type-module-check', invalidModule, reportPath], { cwd, encoding: 'utf8' });
  assert.equal(failure.status, 1);
  const diagnostic = JSON.parse(failure.stdout);
  assert.equal(diagnostic.ok, false);
  assert.equal(diagnostic.diagnostics[0].code, 'RCL_MODULE_MISSING');
  assert.deepEqual(JSON.parse(fs.readFileSync(reportPath, 'utf8')), diagnostic);
});
