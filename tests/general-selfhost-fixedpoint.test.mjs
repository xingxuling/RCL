import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUILTINS, compileRealityToBytecode, decodeBytecode } from '../src/bytecode.mjs';
import { compileReality } from '../src/compiler.mjs';
import { runNativeCompiler } from '../src/native-vm.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = relative => fs.readFileSync(path.join(ROOT, relative), 'utf8');
const compilerSource = `${read('selfhost/compiler-core.rcl')}\n${read('selfhost/compiler-main.rcl')}`;
const MINIMUM_NATIVE_INSTRUCTION_HEADROOM = 180_000_000;
const NATIVE_COMPILER_PROCESS_TIMEOUT_MS = 180_000;

class Sequence {
  #items;

  constructor(items = []) {
    this.#items = items;
    this.length = items.length;
  }

  append(value) {
    // Each value sees a fixed prefix. Branching from a prefix copies it once.
    const items = this.length === this.#items.length ? this.#items : this.toArray();
    items.push(value);
    return new Sequence(items);
  }

  get(index) {
    return index < this.length ? this.#items[index] : undefined;
  }

  concat(other) {
    return new Sequence(this.toArray().concat(other.toArray()));
  }

  toArray() {
    return this.#items.slice(0, this.length);
  }

  toString() {
    return this.toArray().toString();
  }
}

function bytesU16(value) {
  const buffer = Buffer.alloc(2);
  buffer.writeUInt16LE(value >>> 0);
  return [...buffer];
}

function bytesU32(value) {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32LE(value >>> 0);
  return [...buffer];
}

function bytesI32(value) {
  const buffer = Buffer.alloc(4);
  buffer.writeInt32LE(value | 0);
  return [...buffer];
}

function bytesF64(value) {
  const buffer = Buffer.alloc(8);
  buffer.writeDoubleLE(Number(value));
  return [...buffer];
}

function callBuiltin(id, args) {
  switch (id) {
    case 1: return String(args[0]).includes(String(args[1]));
    case 2: return String(args[0]).startsWith(String(args[1]));
    case 3: return String(args[0]).endsWith(String(args[1]));
    case 4: return args[0].length;
    case 5: return String(args[0]).toLowerCase();
    case 6: return String(args[0]).toUpperCase();
    case 7: return String(args[0]);
    case 8: return String(args[0]).trim();
    case 9: {
      const at = String(args[0]).indexOf(String(args[1]));
      return at < 0 ? String(args[0]) : String(args[0]).slice(0, at);
    }
    case 10: {
      const source = String(args[0]);
      const marker = String(args[1]);
      const at = source.indexOf(marker);
      return at < 0 ? source : source.slice(at + marker.length);
    }
    case 11: return Number(args[0]);
    case 12: return new Sequence();
    case 13: return args[0].append(args[1]);
    case 14: return args[0].get(args[1]);
    case 15: return String(args[0]).charAt(args[1]);
    case 16: return String(args[0]).slice(args[1], args[1] + args[2]);
    case 17: return /^\s$/u.test(String(args[0]));
    case 18: return /^[0-9]$/u.test(String(args[0]));
    case 19: return /^[_\p{L}]$/u.test(String(args[0]));
    case 20: return /^[_\p{L}\p{N}]$/u.test(String(args[0]));
    case 21: return { offset: args[0], line: args[1], column: args[2], length: args[3] };
    case BUILTINS.SPAN_LINE: return args[0].line;
    case BUILTINS.SPAN_COLUMN: return args[0].column;
    case 46:
      if (!args[0]) {
        const error = new Error(`${args[1]}: ${args[2]}`);
        error.code = args[1];
        throw error;
      }
      return true;
    case 62: return args[0].concat(args[1]);
    case 63: return new Sequence([args[0] & 0xff]);
    case 64: return new Sequence(bytesU16(args[0]));
    case 65: return new Sequence(bytesU32(args[0]));
    case 66: return new Sequence(bytesI32(args[0]));
    case 67: return new Sequence(bytesF64(args[0]));
    case 68: return new Sequence([...Buffer.from(String(args[0]), 'utf8')]);
    case 69: return new Sequence([...Buffer.from(String(args[0]), 'hex')]);
    case 70: return crypto.createHash('sha256').update(String(args[0])).digest('hex');
    default: throw new Error(`Test RBC host does not implement builtin ${id}`);
  }
}

function buildFunctionOwners(program, functionNames) {
  const haltIndex = program.instructions.findIndex(instruction => instruction.op === 31);
  assert.ok(haltIndex >= 0, 'profiled compiler artifact must contain HALT');
  const functionStarts = [haltIndex + 1];
  for (let index = haltIndex + 1; index < program.instructions.length - 1; index += 1) {
    if (program.instructions[index].op === 34) functionStarts.push(index + 1);
  }
  assert.equal(functionStarts.length, functionNames.length, 'function profile layout must match source reckons');
  const mainOwner = functionNames.length;
  const owners = new Int32Array(program.instructions.length);
  owners.fill(mainOwner, 0, haltIndex + 1);
  for (let index = 0; index < functionStarts.length; index += 1) {
    owners.fill(index, functionStarts[index], functionStarts[index + 1] ?? program.instructions.length);
  }
  return { owners, mainOwner };
}

function runCompilerArtifact(bytecode, source, { budget = 300_000_000, profileFunctionNames = null } = {}) {
  const program = decodeBytecode(bytecode);
  const profileLayout = profileFunctionNames ? buildFunctionOwners(program, profileFunctionNames) : null;
  const functionSteps = profileLayout ? new Float64Array(profileFunctionNames.length + 1) : null;
  const stack = [];
  const state = new Map();
  const frames = [];
  let locals = [];
  let ip = 0;
  let steps = 0;

  const pop = () => {
    if (!stack.length) assert.fail(`stack underflow at instruction ${ip}`);
    return stack.pop();
  };

  while (true) {
    if (++steps > budget) assert.fail(`RBC execution exceeded ${budget} instructions`);
    if (functionSteps) functionSteps[profileLayout.owners[ip]] += 1;
    const ins = program.instructions[ip];
    if (!ins) assert.fail(`instruction pointer escaped at ${ip}`);
    ip += 1;
    switch (ins.op) {
      case 0: break;
      case 1: stack.push(program.numbers[ins.a]); break;
      case 2: stack.push(ins.a !== 0); break;
      case 3: stack.push(program.strings[ins.a]); break;
      case 4: stack.push(state.get(program.strings[ins.a])); break;
      case 5: state.set(program.strings[ins.a], pop()); break;
      case 6: {
        const right = pop(); const left = pop();
        stack.push(typeof left === 'string' || typeof right === 'string' ? String(left) + String(right) : left + right);
        break;
      }
      case 7: { const right = pop(); stack.push(pop() - right); break; }
      case 8: { const right = pop(); stack.push(pop() * right); break; }
      case 9: { const right = pop(); stack.push(pop() / right); break; }
      case 10: { const right = pop(); stack.push(pop() === right); break; }
      case 11: { const right = pop(); stack.push(pop() !== right); break; }
      case 12: { const right = pop(); stack.push(pop() < right); break; }
      case 13: { const right = pop(); stack.push(pop() <= right); break; }
      case 14: { const right = pop(); stack.push(pop() > right); break; }
      case 15: { const right = pop(); stack.push(pop() >= right); break; }
      case 16: { const right = pop(); stack.push(Boolean(pop()) && Boolean(right)); break; }
      case 17: { const right = pop(); stack.push(Boolean(pop()) || Boolean(right)); break; }
      case 18: stack.push(!pop()); break;
      case 19: stack.push(-pop()); break;
      case 20: ip = ins.a; break;
      case 21: if (!pop()) ip = ins.a; break;
      case 30: {
        const args = stack.splice(stack.length - ins.b, ins.b);
        stack.push(callBuiltin(ins.a, args));
        break;
      }
      case 31: {
        const functionProfile = functionSteps
          ? [...profileFunctionNames, '<main>']
            .map((name, index) => ({ name, steps: functionSteps[index] }))
            .filter(item => item.steps > 0)
            .sort((left, right) => right.steps - left.steps)
          : null;
        return { output: Buffer.from(state.get('compiler.output').toArray()), state, steps, functionProfile };
      }
      case 32: stack.push(locals[ins.a]); break;
      case 33: {
        const args = stack.splice(stack.length - ins.b, ins.b);
        const tailCall = program.instructions[ip]?.op === 34 && frames.length > 0;
        if (!tailCall) frames.push({ ip, locals });
        locals = args;
        ip = ins.a;
        break;
      }
      case 34: {
        const result = pop();
        const frame = frames.pop();
        assert.ok(frame, 'RETURN without CALL');
        ip = frame.ip;
        locals = frame.locals;
        stack.push(result);
        break;
      }
      case 35: {
        assert.equal(program.strings[ins.a], 'compiler_input');
        assert.equal(program.strings[ins.b], 'source');
        assert.equal(program.strings[ins.c], '{}');
        stack.push(source);
        break;
      }
      case 44: { const right = pop(); stack.push(pop() % right); break; }
      default: throw new Error(`Test RBC host does not implement opcode ${ins.op} at ${ins.index}`);
    }
  }
}

function assertRbcEqual(actual, expected, label) {
  if (actual.equals(expected)) return;
  const left = decodeBytecode(actual);
  const right = decodeBytecode(expected);
  const stringIndex = left.strings.findIndex((value, index) => value !== right.strings[index]);
  const numberIndex = left.numbers.findIndex((value, index) => !Object.is(value, right.numbers[index]));
  const instructionIndex = left.instructions.findIndex((value, index) => {
    const other = right.instructions[index];
    return !other || value.op !== other.op || value.flags !== other.flags || value.a !== other.a || value.b !== other.b || value.c !== other.c;
  });
  const instructionDifferences = [];
  for (let index = 0; index < Math.max(left.instructions.length, right.instructions.length) && instructionDifferences.length < 20; index += 1) {
    const value = left.instructions[index];
    const other = right.instructions[index];
    if (!value || !other || value.op !== other.op || value.flags !== other.flags || value.a !== other.a || value.b !== other.b || value.c !== other.c) {
      instructionDifferences.push([index, value, other]);
    }
  }
  assert.fail(`${label}: ${JSON.stringify({
    bytes: [actual.length, expected.length],
    roots: [left.sourceRoot, right.sourceRoot],
    stringCounts: [left.strings.length, right.strings.length],
    firstStringDifference: stringIndex < 0 ? null : [stringIndex, left.strings[stringIndex], right.strings[stringIndex]],
    numberCounts: [left.numbers.length, right.numbers.length],
    firstNumberDifference: numberIndex < 0 ? null : [numberIndex, left.numbers[numberIndex], right.numbers[numberIndex]],
    instructionCounts: [left.instructions.length, right.instructions.length],
    firstInstructionDifference: instructionIndex < 0 ? null : [instructionIndex, left.instructions[instructionIndex], right.instructions[instructionIndex]],
    instructionDifferences,
  })}`);
}

let fixedPointEvidence;

function getFixedPointEvidence() {
  if (fixedPointEvidence) return fixedPointEvidence;
  const c0 = compileRealityToBytecode(compilerSource);
  const functionNames = compileReality(compilerSource).reckons.map(reckon => reckon.name);
  const first = runCompilerArtifact(c0, compilerSource, { profileFunctionNames: functionNames });
  const c1 = first.output;
  assertRbcEqual(c1, c0, 'the RCL compiler must reproduce its bootstrap artifact');
  const second = runCompilerArtifact(c1, compilerSource);
  const c2 = second.output;
  assertRbcEqual(c2, c1, 'C1 and C2 must be byte-identical');
  fixedPointEvidence = { c0, c1, c2, first, second };
  return fixedPointEvidence;
}

test('general RCL compiler reaches a byte-identical C1/C2 fixed point after one JS bootstrap', { timeout: 300_000 }, t => {
  const { c1, first, second } = getFixedPointEvidence();
  assert.equal(decodeBytecode(c1).program, 'RCLGeneralSelfHostCompiler');
  assert.ok(first.steps > 0);
  assert.ok(second.steps > 0);
  assert.ok(first.functionProfile?.length > 0);
  t.diagnostic(JSON.stringify({
    executedInstructions: first.steps,
    topFunctions: first.functionProfile.slice(0, 20),
  }));
});

test('general RCL compiler reaches a byte-identical C1/C2 fixed point through native rclc', { timeout: 420_000 }, t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-general-native-fixedpoint-'));
  try {
    const sourcePath = path.join(directory, 'compiler.rcl');
    const c0Path = path.join(directory, 'compiler-c0.rbc');
    const c1Path = path.join(directory, 'compiler-c1.rbc');
    const c2Path = path.join(directory, 'compiler-c2.rbc');
    const c0 = compileRealityToBytecode(compilerSource);
    fs.writeFileSync(sourcePath, compilerSource);
    fs.writeFileSync(c0Path, c0);

    const startedAt = Date.now();
    const firstStartedAt = Date.now();
    const first = runNativeCompiler(c0Path, sourcePath, c1Path, {
      outputState: 'compiler.output',
      timeout: NATIVE_COMPILER_PROCESS_TIMEOUT_MS,
      maxBuffer: 64 * 1024 * 1024,
    });
    const firstElapsedMs = Date.now() - firstStartedAt;
    assertRbcEqual(first.bytecode, c0, 'native C0 must reproduce C1 byte-for-byte');

    const secondStartedAt = Date.now();
    const second = runNativeCompiler(c1Path, sourcePath, c2Path, {
      outputState: 'compiler.output',
      timeout: NATIVE_COMPILER_PROCESS_TIMEOUT_MS,
      maxBuffer: 64 * 1024 * 1024,
    });
    const secondElapsedMs = Date.now() - secondStartedAt;
    const totalElapsedMs = Date.now() - startedAt;
    assertRbcEqual(second.bytecode, first.bytecode, 'native C1 and C2 must be byte-identical');
    assert.ok(first.peakStackDepth > 0 && second.peakStackDepth > 0);
    assert.ok(first.peakCallFrames > 0 && second.peakCallFrames > 0);
    assert.ok(first.executedInstructions > 0 && first.executedInstructions <= first.instructionBudget);
    assert.ok(second.executedInstructions > 0 && second.executedInstructions <= second.instructionBudget);
    assert.ok(first.instructionBudget - first.executedInstructions >= MINIMUM_NATIVE_INSTRUCTION_HEADROOM);
    assert.ok(second.instructionBudget - second.executedInstructions >= MINIMUM_NATIVE_INSTRUCTION_HEADROOM);
    const evidenceDirectory = path.join(ROOT, 'output', 'v2.0');
    fs.mkdirSync(evidenceDirectory, { recursive: true });
    fs.writeFileSync(path.join(evidenceDirectory, 'native-compiler-fixed-point.json'), JSON.stringify({
      format: 'rcl.native-compiler-fixed-point.v1', status: 'PASS',
      compilerSourceSha256: crypto.createHash('sha256').update(compilerSource).digest('hex'),
      bytes: c0.length, generations: [c0, first.bytecode, second.bytecode].map(bytes => crypto.createHash('sha256').update(bytes).digest('hex')),
      byteIdentical: true, firstElapsedMs, secondElapsedMs,
      instructionBudget: first.instructionBudget,
      executedInstructions: [first.executedInstructions, second.executedInstructions],
    }, null, 2) + '\n');
    t.diagnostic(JSON.stringify({
      firstElapsedMs,
      secondElapsedMs,
      totalElapsedMs,
      wallClockGate: 'dedicated-evidence-script-only',
      c0Bytes: c0.length,
      c1Bytes: first.bytecode.length,
      c2Bytes: second.bytecode.length,
      firstPeakStackDepth: first.peakStackDepth,
      secondPeakStackDepth: second.peakStackDepth,
      firstPeakCallFrames: first.peakCallFrames,
      secondPeakCallFrames: second.peakCallFrames,
      firstExecutedInstructions: first.executedInstructions,
      secondExecutedInstructions: second.executedInstructions,
      instructionBudget: first.instructionBudget,
      minimumInstructionHeadroom: MINIMUM_NATIVE_INSTRUCTION_HEADROOM,
      firstInstructionHeadroom: first.instructionBudget - first.executedInstructions,
      secondInstructionHeadroom: second.instructionBudget - second.executedInstructions,
    }));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('self-hosted C1 matches JS RBC for core and rule fixtures', { timeout: 300_000 }, () => {
  const { c1 } = getFixedPointEvidence();
  const fixtures = [
    'examples/selfhost-core/literal.rcl',
    'examples/selfhost-core/text-truth.rcl',
    'examples/selfhost-core/reckon-choose.rcl',
    'examples/selfhost-core/subject-warrants.rcl',
    'examples/selfhost-core/emergence-multi.rcl',
    'examples/selfhost-core/resonance-multi.rcl',
    'examples/rcl-native-absorption-kernel.rcl',
    'examples/whole-language-parser-target.rcl',
    'examples/selfhost-core/dynamic-provider-v12.rcl',
    'examples/selfhost-core/native-ui-minimal.rcl',
    'examples/native-ui/navigation.rcl',
    'examples/native-ui/device-adaptation.rcl',
  ];

  for (const fixture of fixtures) {
    const source = read(fixture);
    const selfHosted = runCompilerArtifact(c1, source).output;
    const bootstrapOracle = compileRealityToBytecode(source);
    assert.deepEqual(selfHosted, bootstrapOracle, `${fixture} must match JS RBC byte-for-byte`);
  }
});

test('self-hosted compiler rejects the native-core sources rejected by JS', { timeout: 300_000 }, () => {
  const { c1 } = getFixedPointEvidence();
  const rejected = [
    'realty Misspelled { facet world.value : Number = 1 }',
    'reality Trailing { facet world.value : Number = 1 } trailing',
    'reality Unclosed { facet world.value : Number = 1',
    'reality UnknownTop { mystery unsupported }',
    'reality UnknownPath { facet world.value : Number = missing.value }',
    'reality UnknownCall { facet world.value : Number = missing_call(1) }',
    'reality WrongLiteral { facet world.value : Number = "one" }',
    'reality UnsupportedNative { physical universe { } }',
    'reality MissingUIView { ui App { } }',
  ];

  for (const source of rejected) {
    assert.throws(() => compileRealityToBytecode(source), undefined, `JS must reject: ${source}`);
    assert.throws(() => runCompilerArtifact(c1, source), undefined, `self-host must reject: ${source}`);
  }
});

test('self-hosted compiler owns minimal, Counter, parameterized, governed, fixed-size, navigation and device-adaptation UI semantic-root slices', { timeout: 300_000 }, () => {
  const { c1 } = getFixedPointEvidence();
  const minimalSource = read('examples/selfhost-core/native-ui-minimal.rcl');
  const selfHosted = runCompilerArtifact(c1, minimalSource).output;
  const bootstrapOracle = compileRealityToBytecode(minimalSource);
  assertRbcEqual(selfHosted, bootstrapOracle, 'minimal Native UI RBC and program root must match JS exactly');

  const expandedSource = read('examples/native-ui/counter.rcl');
  const expandedSelfHosted = runCompilerArtifact(c1, expandedSource).output;
  const expandedOracle = compileRealityToBytecode(expandedSource);
  assertRbcEqual(expandedSelfHosted, expandedOracle, 'Counter Native UI RBC and semantic root must match JS exactly');

  const baselineRoot = decodeBytecode(expandedOracle).sourceRoot;
  const mutations = [
    ['derived text', '"计数：" + count', '"数量：" + count'],
    ['layout gap', 'gap 12', 'gap 13'],
    ['theme color', '"#172033" inherit', '"#172034" inherit'],
    ['event increment', 'count + 1', 'count + 2'],
  ];
  for (const [label, before, after] of mutations) {
    assert.ok(expandedSource.includes(before), `${label} mutation anchor must exist`);
    const source = expandedSource.replace(before, after);
    const oracle = compileRealityToBytecode(source);
    const selfHosted = runCompilerArtifact(c1, source).output;
    assertRbcEqual(selfHosted, oracle, `${label} mutation must remain byte-identical`);
    assert.notEqual(decodeBytecode(oracle).sourceRoot, baselineRoot, `${label} mutation must change the reality root`);
  }

  const typedEventParameter = read('examples/selfhost-core/native-ui-parameterized.rcl');
  const typedOracle = compileRealityToBytecode(typedEventParameter);
  const typedSelfHosted = runCompilerArtifact(c1, typedEventParameter).output;
  assertRbcEqual(typedSelfHosted, typedOracle, 'explicit typed event parameters must be byte-identical');

  const inferredEventParameter = typedEventParameter.replace('on input(value : Text)', 'on input(value)');
  const inferredOracle = compileRealityToBytecode(inferredEventParameter);
  const inferredSelfHosted = runCompilerArtifact(c1, inferredEventParameter).output;
  assertRbcEqual(inferredSelfHosted, inferredOracle, 'standard event parameter inference must be byte-identical');
  assertRbcEqual(inferredOracle, typedOracle, 'explicit and inferred standard signatures must normalize identically');

  for (const invalidSource of [
    typedEventParameter.replace('on input(value : Text)', 'on input(value : Number)'),
    typedEventParameter.replace('on input(value : Text)', 'on input(other : Text)'),
    typedEventParameter.replace('on input(value : Text)', 'on input(value : Text, value : Text)'),
  ]) {
    assert.throws(() => compileRealityToBytecode(invalidSource));
    assert.throws(() => runCompilerArtifact(c1, invalidSource), undefined,
      'invalid event parameters must fail closed in both compilers');
  }

  const governedSource = read('examples/selfhost-core/native-ui-governed.rcl');
  const governedOracle = compileRealityToBytecode(governedSource);
  const governedSelfHosted = runCompilerArtifact(c1, governedSource).output;
  assertRbcEqual(governedSelfHosted, governedOracle,
    'reality-transaction UI event RBC and semantic root must match JS exactly');
  const governedProgram = compileReality(governedSource);
  assert.equal(governedProgram.nativeUis[0].eventGraph.events[0].authority, 'reality-transaction');

  const renamedRuleSource = governedSource
    .replace('emergence publish {', 'emergence publish_v2 {')
    .replace('realize publish', 'realize publish_v2');
  const renamedOracle = compileRealityToBytecode(renamedRuleSource);
  const renamedSelfHosted = runCompilerArtifact(c1, renamedRuleSource).output;
  assertRbcEqual(renamedSelfHosted, renamedOracle, 'governed rule mutation must remain byte-identical');
  assert.notEqual(
    compileReality(renamedRuleSource).nativeUis[0].semanticRoot,
    governedProgram.nativeUis[0].semanticRoot,
    'governed event rule mutation must change the Native UI semantic root',
  );

  const unknownRule = governedSource.replace('realize publish', 'realize missing_rule');
  const mixedAuthority = governedSource
    .replace('ui Console {', 'ui Console { state local : Truth = false')
    .replace('realize publish', 'set local <- true realize publish');
  for (const invalidSource of [unknownRule, mixedAuthority]) {
    assert.throws(() => compileRealityToBytecode(invalidSource));
    assert.throws(() => runCompilerArtifact(c1, invalidSource), undefined,
      'unknown reality rules and mixed-authority handlers must fail closed in both compilers');
  }

  const fixedSource = read('examples/selfhost-core/native-ui-fixed.rcl');
  const fixedOracle = compileRealityToBytecode(fixedSource);
  const fixedSelfHosted = runCompilerArtifact(c1, fixedSource).output;
  assertRbcEqual(fixedSelfHosted, fixedOracle, 'fixed width/height RBC and semantic root must match JS exactly');
  const fixedProgram = compileReality(fixedSource);
  const fixedPanel = fixedProgram.nativeUis[0].viewTree.children[0];
  assert.deepEqual(fixedPanel.layout.width, { mode: 'fixed', value: 320 });
  assert.deepEqual(fixedPanel.layout.height, { mode: 'fixed', value: 180 });

  const changedFixedSource = fixedSource.replace('width fixed 320', 'width fixed 321');
  assertRbcEqual(
    runCompilerArtifact(c1, changedFixedSource).output,
    compileRealityToBytecode(changedFixedSource),
    'fixed-size mutation must remain byte-identical',
  );
  assert.notEqual(
    compileReality(changedFixedSource).nativeUis[0].semanticRoot,
    fixedProgram.nativeUis[0].semanticRoot,
    'fixed-size mutation must change the Native UI semantic root',
  );

  const normalizedFixedSource = fixedSource.replace('width fixed 320', 'width fixed 320.0');
  assertRbcEqual(
    runCompilerArtifact(c1, normalizedFixedSource).output,
    fixedOracle,
    'equivalent fixed-size number spelling must normalize to the same RBC',
  );

  const invalidFixedSources = [
    fixedSource.replace('width fixed 320', 'width fixed -1'),
    fixedSource.replace('width fixed 320', 'width fixed true'),
    fixedSource.replace('width fixed 320', 'width elastic'),
    fixedSource.replace('height fixed 180', 'height fixed app.size'),
  ];
  for (const invalidSource of invalidFixedSources) {
    assert.throws(() => compileRealityToBytecode(invalidSource));
    assert.throws(() => runCompilerArtifact(c1, invalidSource), undefined,
      'invalid fixed sizes and size modes must fail closed in both compilers');
  }

  const navigationSource = read('examples/native-ui/navigation.rcl');
  const navigationOracle = compileRealityToBytecode(navigationSource);
  const navigationSelfHosted = runCompilerArtifact(c1, navigationSource).output;
  assertRbcEqual(navigationSelfHosted, navigationOracle,
    'canonical navigation RBC and semantic root must match JS exactly');
  const navigationProgram = compileReality(navigationSource);
  assert.deepEqual(navigationProgram.nativeUis[0].extensionPoints.navigation, {
    format: 'rcl.native-ui.navigation.v0.1',
    initialRoute: 'home',
    routes: [
      { id: 'home', target: 'HomeScreen' },
      { id: 'settings', target: 'SettingsScreen' },
    ],
  });

  const changedNavigationSource = navigationSource.replace('initial home', 'initial settings');
  assertRbcEqual(
    runCompilerArtifact(c1, changedNavigationSource).output,
    compileRealityToBytecode(changedNavigationSource),
    'navigation initial-route mutation must remain byte-identical',
  );
  assert.notEqual(
    compileReality(changedNavigationSource).nativeUis[0].semanticRoot,
    navigationProgram.nativeUis[0].semanticRoot,
    'navigation initial-route mutation must change the Native UI semantic root',
  );

  const invalidNavigationSources = [
    navigationSource.replace(/\s+navigation \{[\s\S]*?\n\s+\}\n\n\s+view Root/u, '\n    view Root'),
    navigationSource.replace('route settings -> SettingsScreen', 'route home -> SettingsScreen'),
    navigationSource.replace('route settings -> SettingsScreen', 'route settings -> HomeScreen'),
    navigationSource.replace('route settings -> SettingsScreen', 'route settings -> MissingScreen'),
    navigationSource.replace('navigate settings', 'navigate missing'),
    navigationSource.replace('navigate settings', 'navigate settings navigate home'),
  ];
  for (const invalidSource of invalidNavigationSources) {
    assert.throws(() => compileRealityToBytecode(invalidSource));
    assert.throws(() => runCompilerArtifact(c1, invalidSource), undefined,
      'invalid navigation declarations and statements must fail closed in both compilers');
  }

  const adaptationSource = read('examples/native-ui/device-adaptation.rcl');
  const adaptationOracle = compileRealityToBytecode(adaptationSource);
  const adaptationSelfHosted = runCompilerArtifact(c1, adaptationSource).output;
  assertRbcEqual(adaptationSelfHosted, adaptationOracle,
    'canonical device adaptation RBC and semantic root must match JS exactly');
  const adaptationProgram = compileReality(adaptationSource);
  assert.equal(adaptationProgram.nativeUis[0].extensionPoints.deviceAdaptation.defaultProfile, 'compact');
  assert.deepEqual(adaptationProgram.nativeUis[0].viewTree.adaptiveLayouts, [{ profile: 'expanded', mode: 'horizontal' }]);

  for (const [before, after] of [
    ['max_width 599', 'max_width 598'],
    ['adapt expanded layout horizontal', 'adapt expanded layout vertical'],
  ]) {
    const mutated = adaptationSource.replace(before, after);
    assertRbcEqual(runCompilerArtifact(c1, mutated).output, compileRealityToBytecode(mutated),
      'device adaptation mutation must remain byte-identical');
    assert.notEqual(compileReality(mutated).nativeUis[0].semanticRoot,
      adaptationProgram.nativeUis[0].semanticRoot, 'device adaptation mutation must change the Native UI semantic root');
  }

  const invalidAdaptationSources = [
    adaptationSource.replace(/\s+adaptation \{[\s\S]*?\n\s+\}\n\n\s+view Root/u, '\n    view Root'),
    adaptationSource.replace('adapt expanded layout horizontal', 'adapt missing layout horizontal'),
    adaptationSource.replace('adapt expanded layout horizontal', 'adapt expanded layout horizontal\n      adapt expanded layout vertical'),
    adaptationSource.replace('profile expanded min_width 600', 'profile expanded min_width 599'),
    adaptationSource.replace('default compact', 'default missing'),
  ];
  for (const invalidSource of invalidAdaptationSources) {
    assert.throws(() => compileRealityToBytecode(invalidSource));
    assert.throws(() => runCompilerArtifact(c1, invalidSource), undefined,
      'invalid device adaptation declarations and references must fail closed in both compilers');
  }
});

test('dynamic provider lowering is exact RBC v1.2 with expression operands', { timeout: 300_000 }, () => {
  const { c1 } = getFixedPointEvidence();
  const source = read('examples/selfhost-core/dynamic-provider-v12.rcl');
  const selfHosted = runCompilerArtifact(c1, source).output;
  const bootstrapOracle = compileRealityToBytecode(source);
  assertRbcEqual(selfHosted, bootstrapOracle, 'dynamic provider RBC must match JS exactly');
  const decoded = decodeBytecode(selfHosted);
  assert.equal(decoded.version.minor, 2);
  const provider = decoded.instructions.find(instruction => instruction.op === 35);
  assert.ok(provider);
  assert.equal(provider.flags, 1);
  assert.deepEqual([provider.a, provider.b, provider.c], [0, 0, 0]);

  const literalSource = 'reality LiteralProvider { facet provider.reply : Text = provider_call("echo", "echo.text", "request") }';
  const literalBytes = runCompilerArtifact(c1, literalSource).output;
  assertRbcEqual(literalBytes, compileRealityToBytecode(literalSource), 'literal provider RBC must match JS exactly');
  const literalDecoded = decodeBytecode(literalBytes);
  assert.equal(literalDecoded.version.minor, 1);
  const literalProvider = literalDecoded.instructions.find(instruction => instruction.op === 35);
  assert.ok(literalProvider);
  assert.equal(literalProvider.flags, 0);

  const modSource = 'reality ModFeature { facet math.value : Number = 11 % 4 }';
  const modBytes = runCompilerArtifact(c1, modSource).output;
  assertRbcEqual(modBytes, compileRealityToBytecode(modSource), 'MOD RBC must match JS exactly');
  const modDecoded = decodeBytecode(modBytes);
  assert.equal(modDecoded.version.minor, 2);
  assert.ok(modDecoded.instructions.some(instruction => instruction.op === 44));
});
