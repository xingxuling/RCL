import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { publishBytecode } from './native-bytecode-output.mjs';
import { nativeLinuxArtifactBinding } from './native-linux-build-contract.mjs';
import { ensureNativeCompilerOutputIsSeparate, validateNativeCompilerArtifact } from './native-vm.mjs';
import { compileSourceFileSelfHosted } from './selfhost-compiler.mjs';
import { verifyNativeSemanticStateRoot } from './semantic-state-root.mjs';
import { decodeUtf8 } from './utf8-file.mjs';
import { withCompilerRequestFilesSync } from './compiler-request-files.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const ALGORITHM = 'rcl.semantic-state-root.v2';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const binding = file => ({ path: path.relative(ROOT, file).replaceAll('\\', '/'), sha256: sha(fs.readFileSync(file)) });
function nativeErrorPayload(output) {
  for (const line of (output ?? '').split(/\r?\n/u)) {
    if (line[0] !== '{') continue;
    try {
      const payload = JSON.parse(line);
      if (payload?.status === 'error' && typeof payload.code === 'string') return payload;
    } catch {}
  }
  return null;
}
function invoke(command, args, options = {}) {
  const started = performance.now();
  const result = spawnSync(command, args, { timeout: options.timeout ?? 30_000,
    maxBuffer: 64 * 1024 * 1024, windowsHide: true, ...options });
  if (result.error || result.status !== 0) {
    const stdout = result.stdout?.toString('utf8') ?? '';
    const stderr = result.stderr?.toString('utf8') ?? '';
    const error = new Error(`RCL_PORTABLE_TARGET_COMMAND_FAILED:${stderr || stdout || result.error?.message}`);
    const payload = nativeErrorPayload(stderr) ?? nativeErrorPayload(stdout);
    if (payload) error.nativeError = payload;
    error.exitCode = result.status; throw error;
  }
  return { stdout: result.stdout, elapsedMs: performance.now() - started };
}
function decode(stdoutBytes, expectedSourceRoot) {
  const payload = JSON.parse(decodeUtf8(stdoutBytes, 'RCL_PORTABLE_VM_OUTPUT_UTF8_INVALID'));
  if (payload.status !== 'ok') {
    const error = new Error('RCL_PORTABLE_VM_REJECTED:' + payload.code);
    error.nativeError = payload;
    throw error;
  }
  const result = verifyNativeSemanticStateRoot(payload, { requireNativeRoot: true, expectedAlgorithm: ALGORITHM });
  if (expectedSourceRoot && result.sourceRoot !== expectedSourceRoot) throw new Error('RCL_PORTABLE_SOURCE_ROOT_MISMATCH');
  return result;
}
export function wslPath(file) {
  const absolute = path.resolve(file).replaceAll('\\', '/');
  if (!/^[A-Za-z]:\//u.test(absolute)) throw new Error('RCL_WSL_LOCAL_DRIVE_PATH_REQUIRED');
  return '/mnt/' + absolute[0].toLowerCase() + absolute.slice(2);
}

function compileStagedSource(source, output, assets, compile) {
  const sourcePath = path.resolve(source);
  const destination = path.resolve(output);
  const inputs = [sourcePath, ...assets];
  ensureNativeCompilerOutputIsSeparate(destination, inputs);
  const bytes = fs.readFileSync(sourcePath);
  const result = withCompilerRequestFilesSync(os.tmpdir(), [['source.rcl', bytes]], file => compile(file, file + '.rbc'));
  ensureNativeCompilerOutputIsSeparate(destination, inputs);
  publishBytecode(destination, result.bytecode);
  return { ...result, sourceHash: sha(bytes) };
}

function executeStagedBytecode(file, execute) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-portable-native-'));
  const artifact = path.join(directory, 'program.rbc');
  try {
    try { fs.copyFileSync(file, artifact); }
    catch (error) {
      throw new Error(`RCL_PORTABLE_TARGET_COMMAND_FAILED:Cannot open bytecode '${file}': ${error.message}`, { cause: error });
    }
    return execute(artifact);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

/** Explicit target adapters. No fallback to another environment is permitted. */
export function createPortableNativeTarget(environment, options = {}) {
  const compilerArtifact = path.resolve(options.compilerArtifact ?? path.join(ROOT, 'selfhost/compiler.rbc'));
  const compilerBinding = binding(compilerArtifact);
  if (environment === 'windows' || environment === 'wasm-vm') {
    const isWasi = environment === 'wasm-vm';
    const linuxCompiler = isWasi && process.platform === 'linux' && process.arch === 'x64';
    if (process.platform !== 'win32' && !linuxCompiler) throw new Error('RCL_WINDOWS_COMPILER_HOST_REQUIRED');
    const binary = path.join(ROOT, isWasi ? 'native/wasi/rclvm.wasm' : 'native/rclvm.exe');
    const nativeCompiler = path.join(ROOT, linuxCompiler ? 'native/linux/rclc' : 'native/rclc.exe');
    return {
      environment,
      binding: { execution: isWasi ? 'Node WASI Preview 1, wasm32 native C VM' : 'Windows native C VM',
        os: isWasi ? 'WASI' : process.platform, arch: isWasi ? 'wasm32' : process.arch,
        compilerLocation: `${linuxCompiler ? 'Linux' : 'Windows'} native host executing RCL compiler RBC`,
        binary: binding(binary), compilerBinary: binding(nativeCompiler), compilerArtifact: compilerBinding,
        nodeVersion: isWasi ? process.version : undefined, securitySandboxClaimed: false },
      compile(source, output) {
        const started = performance.now();
        const result = compileStagedSource(source, output, [binary, nativeCompiler, compilerArtifact], (file, artifact) => {
          fs.mkdirSync(path.dirname(path.resolve(output)), { recursive: true });
          const compiled = compileSourceFileSelfHosted(file, artifact, { compilerArtifactPath: compilerArtifact, compilerPath: nativeCompiler });
          return { bytecode: compiled.bytecode };
        });
        return { ...result, ms: performance.now() - started };
      },
      execute(file, expectedSourceRoot) {
        return executeStagedBytecode(file, artifact => {
          const run = isWasi
            ? invoke(process.execPath, [path.join(ROOT, 'scripts/run-native-wasi.mjs'), binary, artifact])
            : invoke(binary, [artifact], { env: { ...process.env, RCL_SEMANTIC_STATE_ROOT_ALGORITHM: ALGORITHM } });
          return { result: decode(run.stdout, expectedSourceRoot), ms: run.elapsedMs };
        });
      }, dispose() {},
    };
  }
  if (environment === 'linux') {
    const binary = path.join(ROOT, 'native/linux/rclvm'), nativeCompiler = path.join(ROOT, 'native/linux/rclc');
    const useWsl = process.platform === 'win32';
    if (!useWsl && process.platform !== 'linux') throw new Error('RCL_LINUX_HOST_REQUIRED');
    const distro = options.wslDistro ?? process.env.RCL_K400_WSL_DISTRO ?? 'RCL-K400-Alpine';
    if (useWsl && !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,80}$/u.test(distro)) throw new Error('RCL_WSL_DISTRO_NAME_INVALID');
    const toTarget = useWsl ? wslPath : file => path.resolve(file);
    const run = (command, args, extra = {}) => useWsl
      ? invoke('wsl.exe', ['-d', distro, '--', 'env', 'RCL_SEMANTIC_STATE_ROOT_ALGORITHM=' + ALGORITHM, command, ...args], extra)
      : invoke(command, args, { ...extra, env: { ...process.env, RCL_SEMANTIC_STATE_ROOT_ALGORITHM: ALGORITHM } });
    const identity = run('uname', ['-s', '-r', '-m']).stdout.toString('utf8').trim();
    if (!/^Linux /u.test(identity) || !identity.endsWith(' x86_64')) throw new Error('RCL_LINUX_TARGET_IDENTITY_MISMATCH');
    for (const file of [binary, nativeCompiler, compilerArtifact]) {
      if (run('sha256sum', [toTarget(file)]).stdout.toString('utf8', 0, 64) !== sha(fs.readFileSync(file))) throw new Error('RCL_LINUX_TARGET_BINARY_DRIFT');
    }
    const binaryBinding = binding(binary), compilerBindingRecord = binding(nativeCompiler);
    let nativeSourceRoot;
    if (options.requireSourceBinding === true) {
      const vm = nativeLinuxArtifactBinding(ROOT, 'binary'), compiler = nativeLinuxArtifactBinding(ROOT, 'compiler');
      if (vm.sourceRoot !== compiler.sourceRoot || vm.binarySha256 !== binaryBinding.sha256 || compiler.binarySha256 !== compilerBindingRecord.sha256) {
        throw new Error('RCL_LINUX_TARGET_SOURCE_BINDING_MISMATCH');
      }
      nativeSourceRoot = vm.sourceRoot;
    }
    function compileInto(source, output) {
      const nativeOutput = toTarget(output);
      const execution = run(toTarget(nativeCompiler), [toTarget(compilerArtifact), toTarget(source), nativeOutput], { timeout: 60_000 });
      const code = 'RCL_PORTABLE_COMPILER_RECEIPT_INVALID';
      const invalidReceipt = cause => Object.assign(new Error(code, { cause }), { code });
      let receipt;
      try { receipt = JSON.parse(decodeUtf8(execution.stdout, code)); }
      catch (error) { throw invalidReceipt(error); }
      if (receipt?.status !== 'ok' || receipt.output !== nativeOutput || !Number.isSafeInteger(receipt.bytes) || receipt.bytes <= 0) {
        throw invalidReceipt();
      }
      const bytecode = fs.readFileSync(output);
      if (bytecode.length !== receipt.bytes) throw invalidReceipt();
      validateNativeCompilerArtifact(bytecode);
      return { bytecode, ms: execution.elapsedMs };
    }
    return {
      environment, binding: { execution: useWsl ? 'Linux WSL2 native C process' : 'Linux native C process', os: 'Linux', arch: 'x86_64', identity,
        distribution: run('cat', ['/etc/os-release']).stdout.toString('utf8').trim(), compilerLocation: 'Linux target executing RCL compiler RBC',
        binary: binaryBinding, compilerBinary: compilerBindingRecord, compilerArtifact: compilerBinding,
        ...(nativeSourceRoot ? { nativeSourceRoot } : {}) },
      compile(source, output) {
        if (useWsl) { toTarget(source); toTarget(output); }
        return compileStagedSource(source, output, [binary, nativeCompiler, compilerArtifact], compileInto);
      },
      execute(file, expectedSourceRoot) {
        if (useWsl) toTarget(file);
        return executeStagedBytecode(file, artifact => {
          const result = run(toTarget(binary), [toTarget(artifact)]);
          return { result: decode(result.stdout, expectedSourceRoot), ms: result.elapsedMs };
        });
      }, dispose() {},
    };
  }
  if (environment === 'android') {
    const adb = options.adbPath ?? process.env.ADB ?? (process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, 'Android/Sdk/platform-tools/adb.exe') : 'adb');
    const serial = options.serial ?? process.env.RCL_ANDROID_SERIAL ?? 'emulator-5554';
    if (!/^[A-Za-z0-9_.:-]{1,100}$/u.test(serial)) throw new Error('RCL_ANDROID_SERIAL_INVALID');
    const run = args => invoke(adb, ['-s', serial, ...args]);
    if (run(['get-state']).stdout.toString('utf8').trim() !== 'device') throw new Error('RCL_ANDROID_DEVICE_UNAVAILABLE');
    const abi = run(['shell', 'getprop', 'ro.product.cpu.abi']).stdout.toString('utf8').trim();
    const arch = run(['shell', 'uname', '-m']).stdout.toString('utf8').trim();
    if (abi !== 'x86_64' || arch !== 'x86_64') throw new Error('RCL_ANDROID_X86_64_REQUIRED');
    const binary = path.join(ROOT, 'native/linux/rclvm'), nativeCompiler = path.join(ROOT, 'native/linux/rclc');
    const bindingRecord = { execution: 'Android native Linux ABI C process via ADB', os: 'Android', arch, abi,
      apiLevel: run(['shell', 'getprop', 'ro.build.version.sdk']).stdout.toString('utf8').trim(),
      emulator: run(['shell', 'getprop', 'ro.kernel.qemu']).stdout.toString('utf8').trim() === '1',
      deviceSerial: serial, physicalDeviceClaimed: false, mobileUiClaimed: false, compilerLocation: 'Android target executing RCL compiler RBC',
      binary: binding(binary), compilerBinary: binding(nativeCompiler), compilerArtifact: compilerBinding };
    const root = '/data/local/tmp/rcl-k400-' + randomUUID();
    const owned = new Set();
    let disposed = false;
    const remote = name => {
      if (!/^[A-Za-z0-9_.-]+$/u.test(name)) throw new Error('RCL_ANDROID_TRANSFER_NAME_INVALID');
      const file = root + '/' + name; owned.add(file); return file;
    };
    const removeFiles = files => {
      try {
        run(['shell', 'rm', '-f', ...files]);
        for (const file of files) owned.delete(file);
      } catch {}
    };
    const removeDirectory = () => { try { run(['shell', 'rmdir', root]); } catch {} };
    try { run(['shell', 'mkdir', root]); }
    catch (error) { removeDirectory(); throw error; }
    const remoteVm = remote('rclvm'), remoteCompiler = remote('rclc'), remoteArtifact = remote('compiler.rbc');
    const push = (local, target) => run(['push', local, target]);
    const remoteDigest = target => run(['shell', 'sha256sum', target]).stdout.toString('utf8', 0, 64);
    const pushInput = (local, target, digest) => {
      push(local, target);
      if (remoteDigest(target) !== digest) throw new Error('RCL_ANDROID_ARTIFACT_UPLOAD_MISMATCH');
    };
    try {
      const assets = [
        [binary, remoteVm, bindingRecord.binary.sha256],
        [nativeCompiler, remoteCompiler, bindingRecord.compilerBinary.sha256],
        [compilerArtifact, remoteArtifact, compilerBinding.sha256],
      ];
      for (const [local, target, expectedDigest] of assets) {
        push(local, target);
        if (remoteDigest(target) !== expectedDigest) throw new Error('RCL_ANDROID_TARGET_BINARY_DRIFT');
      }
      run(['shell', 'chmod', '755', remoteVm, remoteCompiler]);
    } catch (error) {
      removeFiles([...owned]);
      removeDirectory();
      throw error;
    }
    return {
      environment, binding: bindingRecord,
      compile(source, output) {
        if (disposed) throw new Error('RCL_ANDROID_TARGET_CLOSED');
        const destination = path.resolve(output);
        const inputs = [source, binary, nativeCompiler, compilerArtifact];
        ensureNativeCompilerOutputIsSeparate(destination, inputs);
        const started = performance.now();
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-android-compile-'));
        const localSource = path.join(directory, 'source.rcl'), localOutput = path.join(directory, 'program.rbc');
        const nonce = randomUUID();
        const remoteSource = remote(nonce + '.rcl'), remoteOutput = remote(nonce + '.rbc');
        try {
          const sourceBytes = fs.readFileSync(source);
          const sourceHash = sha(sourceBytes);
          fs.writeFileSync(localSource, sourceBytes);
          pushInput(localSource, remoteSource, sourceHash);
          const compilation = run(['shell', remoteCompiler, remoteArtifact, remoteSource, remoteOutput]);
          const receipt = JSON.parse(decodeUtf8(compilation.stdout, 'RCL_ANDROID_COMPILER_RECEIPT_INVALID'));
          if (receipt?.status !== 'ok' || receipt.output !== remoteOutput || !Number.isSafeInteger(receipt.bytes) || receipt.bytes <= 0) {
            throw new Error('RCL_ANDROID_COMPILER_RECEIPT_INVALID');
          }
          const digest = remoteDigest(remoteOutput);
          run(['pull', remoteOutput, localOutput]);
          const bytecode = fs.readFileSync(localOutput);
          if (bytecode.length !== receipt.bytes || sha(bytecode) !== digest) throw new Error('RCL_ANDROID_ARTIFACT_TRANSFER_MISMATCH');
          validateNativeCompilerArtifact(bytecode);
          ensureNativeCompilerOutputIsSeparate(destination, inputs);
          publishBytecode(destination, bytecode);
          return { bytecode, ms: performance.now() - started, sourceHash };
        } finally {
          removeFiles([remoteSource, remoteOutput]);
          fs.rmSync(directory, { recursive: true, force: true });
        }
      },
      execute(file, expectedSourceRoot) {
        if (disposed) throw new Error('RCL_ANDROID_TARGET_CLOSED');
        const started = performance.now();
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-android-execute-'));
        const staged = path.join(directory, 'program.rbc');
        const target = remote(randomUUID() + '.rbc');
        try {
          const bytecode = fs.readFileSync(file);
          fs.writeFileSync(staged, bytecode);
          pushInput(staged, target, sha(bytecode));
          const output = run(['shell', 'env', 'RCL_SEMANTIC_STATE_ROOT_ALGORITHM=' + ALGORITHM, remoteVm, target]);
          return { result: decode(output.stdout, expectedSourceRoot), ms: performance.now() - started };
        } finally {
          removeFiles([target]);
          fs.rmSync(directory, { recursive: true, force: true });
        }
      },
      dispose() {
        disposed = true;
        // Only individually tracked files in this newly created directory are removed.
        const files = [...owned];
        for (let offset = 0; offset < files.length; offset += 20) {
          removeFiles(files.slice(offset, offset + 20));
        }
        removeDirectory();
      },
    };
  }
  throw new Error('RCL_PORTABLE_TARGET_UNSUPPORTED:' + environment);
}
