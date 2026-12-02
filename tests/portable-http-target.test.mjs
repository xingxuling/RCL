import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createExecutionContextTarget, createPortableHttpTarget} from '../src/index.mjs';
import {compileReality} from '../src/compiler.mjs';
import {compileRealityToBytecode} from '../src/bytecode.mjs';

const linuxHost = process.platform === 'linux' && process.arch === 'x64';
const options = linuxHost ? { host: 'linux' } : undefined;
const supported = process.platform === 'win32' || linuxHost;

test('HTTP execution uses the native RCL compiler, rejects unauthorized requests and binds the result to source', { skip: !supported }, ()=>{
  const target=createExecutionContextTarget('server',options);
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'rcl-http-test-')),file=path.join(directory,'input.rcl'),artifact=path.join(directory,'input.rbc');
  const source='reality NativeHttpTest { reckon squared(n : Number) -> Number = n * n facet value : Number = squared(7) }';
  try{
    assert.equal(target.assertUnauthorizedRejected(),true);
    assert.equal(target.inspectHealth().pid,target.binding.workerPid);
    if(linuxHost) {
      assert.match(target.binding.nativeSourceRoot,/^[0-9a-f]{64}$/u);
      assert.equal(target.binding.binary.path,'native/linux/rclvm');
      assert.equal(target.binding.compilerBinary.path,'native/linux/rclc');
    }
    fs.writeFileSync(file,source);target.compile(file,artifact);
    const execution=target.execute(artifact,compileReality(source).programRoot);
    assert.equal(execution.result.state.value,49);assert.equal(execution.result.stateRootVerified,true);
    assert.throws(()=>target.execute(artifact,'0'.repeat(64)),/SOURCE_ROOT_MISMATCH/u);
  }finally{target.dispose();fs.rmSync(directory,{recursive:true,force:true});}
});

test('HTTP compiler and VM errors remain errors without returning fabricated success results', { skip: !supported }, ()=>{
  const target=createPortableHttpTarget(options);
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'rcl-http-negative-')),file=path.join(directory,'input.rcl'),artifact=path.join(directory,'input.rbc');
  try{
    fs.writeFileSync(file,'not a reality');assert.throws(()=>target.compile(file,artifact),/compil|COMPILE|reality/iu);
    fs.writeFileSync(artifact,Buffer.from('RCLB'));assert.throws(()=>target.execute(artifact),/BYTECODE|bytecode|header|truncat/iu);
  }finally{target.dispose();fs.rmSync(directory,{recursive:true,force:true});}
});

test('HTTP compilation preserves BOM and Unicode source and rejects invalid UTF-8 before replacing output', { skip: !supported }, () => {
  const target = createPortableHttpTarget(options);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-http-utf8-'));
  const file = path.join(directory, 'program.rcl');
  const output = path.join(directory, 'program.rbc');
  const source = '\ufeffreality UnicodeSource { facet text : Text = "汉字 🌱" }\r\n# comment ';
  try {
    fs.writeFileSync(file, source);
    const alias = path.join(directory, 'source-alias.rbc');
    fs.linkSync(file, alias);
    for (const destination of [file, alias]) {
      assert.throws(() => target.compile(file, destination), { code: 'RCL_NATIVE_COMPILER_INPUT_COLLISION' });
    }
    assert.equal(fs.readFileSync(alias, 'utf8'), source);
    assert.deepEqual(target.compile(file).bytecode, compileRealityToBytecode(source));
    const result = target.compile(file, output);
    assert.deepEqual(result.bytecode, compileRealityToBytecode(source));
    assert.equal(target.execute(output, compileReality(source).programRoot).result.state.text, '汉字 🌱');

    fs.appendFileSync(file, Buffer.from([0x80]));
    assert.throws(() => target.compile(file, output), { code: 'RCL_HTTP_SOURCE_UTF8_INVALID' });
    assert.deepEqual(fs.readFileSync(output), result.bytecode);
  } finally { target.dispose(); fs.rmSync(directory, {recursive:true,force:true}); }
});

test('HTTP worker reports Linux startup failure and removes its private staging directory', { skip: !linuxHost }, () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-http-startup-failure-'));
  const entry = new URL('../src/portable-http-target.mjs', import.meta.url).href;
  try {
    const script = `
      import assert from 'node:assert/strict';
      import { createPortableHttpTarget } from ${JSON.stringify(entry)};
      assert.throws(() => createPortableHttpTarget({ host: 'linux' }), /spawnSync uname ENOENT/u);
    `;
    const testProcess = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
      env: { ...process.env, PATH: directory, TMPDIR: directory }, encoding: 'utf8', timeout: 8000,
    });
    assert.ifError(testProcess.error);
    assert.equal(testProcess.status, 0, testProcess.stderr);
    assert.deepEqual(fs.readdirSync(directory), []);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
