import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createExecutionContextTarget, createPortableHttpTarget} from '../src/index.mjs';
import {compileReality} from '../src/compiler.mjs';
import {compileRealityToBytecode} from '../src/bytecode.mjs';

const linuxHost = process.platform === 'linux' && process.arch === 'x64';
const options = linuxHost ? { host: 'linux' } : undefined;
const supported = process.platform === 'win32' || linuxHost;

test('HTTP client rejects malformed UTF-8 on either side of its loopback exchange', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-http-wire-utf8-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const client = fileURLToPath(new URL('../src/portable-http-client.mjs', import.meta.url));
  const valid = Buffer.from(JSON.stringify({ ok: true, value: '\uFFFD' }));
  const replacement = Buffer.from('\uFFFD');
  const offset = valid.indexOf(replacement);
  const malformed = Buffer.concat([valid.subarray(0, offset), Buffer.from([0x80]), valid.subarray(offset + replacement.length)]);
  let body = Buffer.concat([Buffer.from('\uFEFF'), valid]);
  let requests = 0;
  const server = http.createServer((request, response) => {
    requests += 1;
    request.resume();
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(body);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const endpoint = 'http://127.0.0.1:' + server.address().port;
  const runClient = args => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [client, endpoint, 'fixture', ...args], { timeout: 5000 });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', status => resolve({ status, stdout, stderr }));
  });
  const accepted = await runClient(['/health']);
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.deepEqual(JSON.parse(accepted.stdout), { ok: true, value: '\uFFFD', httpStatus: 200 });
  body = malformed;
  const invalidReply = await runClient(['/health']);
  assert.equal(invalidReply.status, 1);
  assert.match(invalidReply.stderr, /RCL_HTTP_RESPONSE_UTF8_INVALID/u);

  const file = path.join(directory, 'request.json');
  fs.writeFileSync(file, malformed);
  body = valid;
  const invalidRequest = await runClient(['/compile', file]);
  assert.equal(invalidRequest.status, 1);
  assert.match(invalidRequest.stderr, /RCL_HTTP_REQUEST_UTF8_INVALID/u);
  assert.equal(requests, 2);
});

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

test('HTTP worker clears request files and its private directory on disposal', { skip: !supported }, (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-http-dispose-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const entry = new URL('../src/portable-http-target.mjs', import.meta.url).href;
  const script = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import path from 'node:path';
    import { createPortableHttpTarget } from ${JSON.stringify(entry)};
    const directory = ${JSON.stringify(directory)};
    const source = path.join(directory, 'input.rcl');
    const artifact = path.join(directory, 'program.rbc');
    fs.writeFileSync(source, 'reality Cleanup { facet value : Number = 19 }');
    const target = createPortableHttpTarget({ host: ${JSON.stringify(linuxHost ? 'linux' : 'windows')} });
    const workspace = path.join(directory, fs.readdirSync(directory).find(name => name.startsWith('rcl-http-target-')));
    try {
      target.compile(source, artifact);
      assert.equal(target.execute(artifact).result.state.value, 19);
      fs.writeFileSync(source, 'not a reality');
      assert.throws(() => target.compile(source, artifact));
      fs.writeFileSync(artifact, 'invalid bytecode');
      assert.throws(() => target.execute(artifact));
      assert.deepEqual(fs.readdirSync(workspace).sort(), ['ready.json', 'worker.log']);
    } finally { target.dispose(); }
    assert.equal(fs.existsSync(workspace), false);
    target.dispose();
    assert.throws(() => target.compile(source, artifact), /RCL_HTTP_TARGET_CLOSED/u);
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
    env: { ...process.env, TMPDIR: directory, TMP: directory, TEMP: directory }, encoding: 'utf8', timeout: 20_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});
