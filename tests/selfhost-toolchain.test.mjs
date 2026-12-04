import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { compileRealityToBytecode, compileRealitySessionBytecode, decodeBytecode } from '../src/bytecode.mjs';
import { runNativeBytecode } from '../src/native-vm.mjs';
import { compileRealitySessionNative } from '../src/session-compiler.mjs';
import {
  DEFAULT_GENERAL_SELFHOST_COMPILER_ARTIFACT_PATH,
  bootstrapSelfHostedCompiler,
  compileSourceFileSelfHosted,
  compileSourceSelfHosted,
  readSelfHostedCompilerSource,
} from '../src/selfhost-compiler.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

test('checked-in self-hosted compiler artifact is its current JS bootstrap fixed point', () => {
  assert.equal(fs.existsSync(DEFAULT_GENERAL_SELFHOST_COMPILER_ARTIFACT_PATH), true);
  const source = readSelfHostedCompilerSource();
  const reference = Buffer.from(compileRealityToBytecode(source));
  assert.deepEqual(fs.readFileSync(DEFAULT_GENERAL_SELFHOST_COMPILER_ARTIFACT_PATH), reference);
});

test('self-host bootstrap protects original file inputs before starting a run', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-bootstrap-output-alias-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const corePath = path.join(dir, 'core.rcl');
  const mainPath = path.join(dir, 'main.rcl');
  const alias = path.join(dir, 'main-alias.rbc');
  fs.copyFileSync(path.join(ROOT, 'selfhost/compiler-core.rcl'), corePath);
  fs.copyFileSync(path.join(ROOT, 'selfhost/compiler-main.rcl'), mainPath);
  fs.linkSync(mainPath, alias);
  const core = fs.readFileSync(corePath);
  const main = fs.readFileSync(mainPath);
  for (const outputPath of [corePath, alias]) {
    assert.throws(() => bootstrapSelfHostedCompiler({ corePath, mainPath, outputPath }), { code: 'RCL_NATIVE_COMPILER_INPUT_COLLISION' });
  }
  assert.deepEqual(fs.readFileSync(corePath), core);
  assert.deepEqual(fs.readFileSync(mainPath), main);
  assert.deepEqual(fs.readFileSync(alias), main);
});

test('self-host compiler source loading rejects invalid UTF-8 in either input', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-selfhost-source-utf8-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const corePath = path.join(dir, 'core.rcl');
  const mainPath = path.join(dir, 'main.rcl');
  const outputPath = path.join(dir, 'compiler.rbc');
  const files = [[corePath, '\uFEFF# Legal \uFFFD\r\n'], [mainPath, '# Tail\r\n']];
  for (const [file, contents] of files) fs.writeFileSync(file, contents);
  const options = { corePath, mainPath, outputPath };
  assert.equal(readSelfHostedCompilerSource(options), files.map(([, contents]) => contents).join('\n'));
  for (const [file, contents] of files) {
    fs.appendFileSync(file, Buffer.from([0x23, 0x20, 0x80, 0x0A]));
    const diagnostic = { code: 'RCL_SOURCE_UTF8_INVALID', filePath: file };
    assert.throws(() => readSelfHostedCompilerSource(options), diagnostic);
    assert.throws(() => bootstrapSelfHostedCompiler(options), diagnostic);
    assert.equal(fs.existsSync(outputPath), false);
    fs.writeFileSync(file, contents);
  }
});

test('production self-hosted compiler compiles core and transactional rule programs', { timeout: 120_000 }, () => {
  for (const relative of [
    'examples/selfhost-core/reckon-choose.rcl',
    'examples/selfhost-core/emergence-multi.rcl',
    'examples/selfhost-core/resonance-multi.rcl',
    'examples/rcl-native-absorption-kernel.rcl',
    'examples/whole-language-parser-target.rcl',
    'examples/selfhost-core/dynamic-provider-v12.rcl',
  ]) {
    const source = fs.readFileSync(path.join(ROOT, relative), 'utf8');
    assert.deepEqual(compileSourceSelfHosted(source), compileRealityToBytecode(source), relative);
  }
});

test('self-hosted compilers use the final slot and type of a repeated parameter name', () => {
  for (const [source, value] of [
    ['reality Overlap { reckon f(a : Number, b : Number, a : Number) -> Number = a + b facet value : Number = f(1, 10, 5) }', 15],
    ['reality Overlap { reckon f(a : Number, a : Text) -> Text = a facet value : Text = f(1, "last") }', 'last'],
  ]) {
    const native = compileSourceSelfHosted(source);
    assert.deepEqual(native, compileRealityToBytecode(source));
    assert.equal(runNativeBytecode(native).state.value, value);
    assert.deepEqual(compileRealitySessionNative(source).bytecode, compileRealitySessionBytecode(source));
  }
  const badArgument = 'reality Overlap { reckon f(a : Number, a : Text) -> Text = a facet value : Text = f("wrong", "last") }';
  assert.throws(() => compileRealityToBytecode(badArgument));
  assert.throws(() => compileSourceSelfHosted(badArgument), /RCL_CALL_TYPE/u);
});

test('production self-hosted compiler rejects invalid native-core sources', { timeout: 120_000 }, () => {
  for (const source of [
    'realty Misspelled { facet world.value : Number = 1 }',
    'reality Trailing { facet world.value : Number = 1 } trailing',
    'reality Unclosed { facet world.value : Number = 1',
    'reality UnknownTop { mystery unsupported }',
    'reality UnknownPath { facet world.value : Number = missing.value }',
    'reality UnknownCall { facet world.value : Number = missing_call(1) }',
    'reality WrongLiteral { facet world.value : Number = "one" }',
    'reality UnsupportedNative { physical universe { } }',
  ]) {
    assert.throws(() => compileRealityToBytecode(source));
    assert.throws(() => compileSourceSelfHosted(source));
  }
});

test('the Linux bytecode CLI preserves output permissions and retained bytes on failure', { skip: process.platform !== 'linux' }, () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-cli-bytecode-mode-'));
  const input = path.join(directory, 'source.rcl'), output = path.join(directory, 'program.rbc');
  const source = 'reality CliOutput { facet value : Number = 42 }';
  const run = () => spawnSync(process.execPath, [path.join(ROOT, 'src/cli.mjs'), 'bytecode', input, output], {
    encoding: 'utf8', timeout: 15_000,
  });
  try {
    fs.writeFileSync(input, source);
    fs.writeFileSync(output, 'sentinel');
    fs.chmodSync(output, 0o400);
    const result = run();
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).output, output);
    const bytecode = compileRealityToBytecode(source);
    assert.deepEqual(fs.readFileSync(output), bytecode);
    assert.equal(fs.statSync(output).mode & 0o777, 0o400);
    const api = compileSourceFileSelfHosted(input, output);
    assert.equal(api.output, output);
    assert.equal(api.outputPath, output);
    fs.writeFileSync(input, 'realty Invalid {}');
    const rejected = run();
    assert.ifError(rejected.error);
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, /RCL_SEMANTIC_ASSERT/u);
    assert.deepEqual(fs.readFileSync(output), bytecode);
    assert.equal(fs.statSync(output).mode & 0o777, 0o400);
    assert.deepEqual(fs.readdirSync(directory).sort(), ['program.rbc', 'source.rcl']);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('the source CLI rejects invalid UTF-8 without compiling a substituted character', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-cli-source-utf8-'));
  const input = path.join(directory, 'source.rcl'), output = path.join(directory, 'program.rbc');
  const run = command => spawnSync(process.execPath, [path.join(ROOT, 'src/cli.mjs'), command, input, output], {
    encoding: 'utf8', timeout: 15_000,
  });
  try {
    const prefix = '\uFEFFreality CliUnicode { facet text : Text = "x';
    const suffix = '" }';
    fs.writeFileSync(input, Buffer.concat([Buffer.from(prefix), Buffer.from([0x80]), Buffer.from(suffix)]));
    for (const command of ['compile', 'compile-typed', 'run', 'native', 'bytecode']) {
      const rejected = run(command);
      assert.ifError(rejected.error);
      assert.equal(rejected.status, 1, command);
      assert.match(rejected.stderr, /RCL_SOURCE_UTF8_INVALID/u);
      assert.equal(rejected.stdout, '');
    }
    assert.equal(fs.existsSync(output), false);
    fs.writeFileSync(input, prefix + '\uFFFD' + suffix);
    const accepted = run('native');
    assert.ifError(accepted.error);
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.equal(JSON.parse(accepted.stdout).state.text, 'x\uFFFD');
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('production self-hosted compiler selects RBC 1.2 only for feature instructions', { timeout: 120_000 }, () => {
  const dynamic = decodeBytecode(compileSourceSelfHosted(fs.readFileSync(path.join(ROOT, 'examples/selfhost-core/dynamic-provider-v12.rcl'), 'utf8')));
  assert.equal(dynamic.version.minor, 2);
  assert.ok(dynamic.instructions.some(instruction => instruction.op === 35 && instruction.flags === 1));

  const literal = decodeBytecode(compileSourceSelfHosted('reality LiteralProvider { facet provider.reply : Text = provider_call("echo", "echo.text", "request") }'));
  assert.equal(literal.version.minor, 1);
  assert.ok(literal.instructions.some(instruction => instruction.op === 35 && instruction.flags === 0));

  const mod = decodeBytecode(compileSourceSelfHosted('reality ModFeature { facet math.value : Number = 11 % 4 }'));
  assert.equal(mod.version.minor, 2);
  assert.ok(mod.instructions.some(instruction => instruction.op === 44));
});
