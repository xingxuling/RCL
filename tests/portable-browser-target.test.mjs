import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {createPortableBrowserTarget} from '../src/portable-browser-target.mjs';
import {createArtifactBrowserTarget} from '../src/portable-artifact-browser-target.mjs';
import {compileReality} from '../src/compiler.mjs';
import {compileRealityToBytecode} from '../src/bytecode.mjs';
for (const createTarget of [createPortableBrowserTarget, createArtifactBrowserTarget]) test(`${createTarget.name} compiles and runs RCL, resets its page and preserves native rejection diagnostics`, async()=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'rcl-browser-test-'));let target;
  try{
    const seed = path.join(directory, 'compiler.rbc');
    fs.copyFileSync(new URL('../selfhost/compiler.rbc', import.meta.url), seed);
    target=await createTarget({ compilerArtifactPath: seed });
    fs.writeFileSync(seed, 'RCLB');
    const source='reality BrowserControl {\n facet value : Number = 7 * 7\n}\n';
    const file=path.join(directory,'program.rcl'),artifact=file+'.rbc';fs.writeFileSync(file,source);
    await assert.rejects(target.compile(file, file), { code: 'RCL_NATIVE_COMPILER_INPUT_COLLISION' });
    assert.equal(fs.readFileSync(file, 'utf8'), source);
    fs.appendFileSync(file, Buffer.from([0x23, 0x20, 0x80, 0x0a]));
    await assert.rejects(target.compile(file, artifact), { code: 'RCL_SOURCE_UTF8_INVALID' });
    assert.equal(fs.existsSync(artifact), false);
    fs.writeFileSync(file,source);
    const compiled=await target.compile(file,artifact);assert.ok(compiled.bytecode.equals(compileRealityToBytecode(source)));
    assert.equal(compiled.browserCompileTrace.compilerArtifactHash, target.binding.compilerArtifact.sha256);
    assert.equal(fs.readFileSync(seed, 'utf8'), 'RCLB');
    assert.equal(compiled.browserCompileTrace.executionOwner,'RCL_COMPILER_RBC_BROWSER_WEBASSEMBLY');assert.equal(compiled.browserCompileTrace.wasiCalls.path_rename,1);
    const root=compileReality(source).programRoot,result=await target.execute(artifact,root);assert.equal(result.result.state.value,49);
    assert.equal(result.browserTrace.executionOwner,'RCL_C_VM_BROWSER_WEBASSEMBLY');assert.equal(target.binding.nodeWasiExecutionUsed,false);
    await assert.rejects(target.execute(artifact,'0'.repeat(64)),/SOURCE_ROOT_MISMATCH/u);
    await assert.rejects(target.execute(path.join(directory,'missing.rbc'),root),/ENOENT/u);
    assert.equal((await target.execute(artifact,root)).result.stateRoot,result.result.stateRoot);
    const updatedSource = source.replace('7 * 7', '3 * 3');
    const changed = compileRealityToBytecode(updatedSource);
    const resetting = target.verifyReset(artifact, root);
    fs.writeFileSync(artifact, changed);
    await assert.rejects(() => target.execute(artifact, root), /RCL_BROWSER_BACKPRESSURE/u);
    const reset = await resetting;
    assert.equal(reset.pageResetObserved,true);assert.equal(reset.resetInstance,1);
    assert.equal(reset.artifactHash, createHash('sha256').update(compiled.bytecode).digest('hex'));
    assert.deepEqual(fs.readFileSync(artifact), changed);
    assert.equal((await target.execute(artifact, compileReality(updatedSource).programRoot)).result.state.value, 9);
    fs.writeFileSync(artifact, compiled.bytecode);
    const corrupt=path.join(directory,'corrupt.rbc');fs.writeFileSync(corrupt,'RCLB');await assert.rejects(target.execute(corrupt,root),/RCL_NATIVE_TRUNCATED/u);
    const accepted = target.execute(artifact, root);
    const closing = target.dispose();
    assert.equal(target.dispose(), closing);
    await assert.rejects(() => target.execute(artifact, root), /RCL_BROWSER_TARGET_CLOSED/u);
    assert.equal((await accepted).result.stateRoot,result.result.stateRoot);
    await closing;
  }finally{
    await target?.dispose();const resolved=path.resolve(directory);assert.equal(path.dirname(resolved),path.resolve(os.tmpdir()));assert.ok(path.basename(resolved).startsWith('rcl-browser-test-'));
    fs.rmSync(resolved,{recursive:true,force:true});
  }
});

test('browser WASI rejects corrupt VM and compiler receipts before publishing', async t => {
  const require = createRequire(import.meta.url);
  const { chromium } = require(process.env.RCL_PLAYWRIGHT_MODULE ?? 'playwright-core');
  const connect = chromium.connect;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-browser-output-'));
  const source = 'reality BrowserReceipt { facet value : Text = "�" }';
  const root = compileReality(source).programRoot;
  const file = path.join(directory, 'source.rcl');
  const artifact = path.join(directory, 'program.rbc');
  const bytecode = compileRealityToBytecode(source);
  let target, page;
  try {
    t.mock.method(chromium, 'connect', async function (...args) {
      const browser = await connect.apply(this, args);
      const newContext = browser.newContext;
      browser.newContext = async function (...contextArgs) {
        const context = await newContext.apply(this, contextArgs);
        await context.addInitScript(() => {
          const decode = TextDecoder.prototype.decode;
          TextDecoder.prototype.decode = function (input, ...args) {
            const fault = globalThis.rclOutputFault;
            if ((fault === 'execute' || fault === 'compile') && input instanceof Uint8Array) {
              const needle = new TextEncoder().encode(fault === 'execute' ? '�' : 'compiler.output');
              const index = input.findIndex((_, offset) => needle.every((byte, step) => input[offset + step] === byte));
              if (index >= 0) {
                globalThis.rclOutputFault = null;
                const changed = new Uint8Array(input.length - needle.length + 1);
                changed.set(input.subarray(0, index));
                changed[index] = 0x80;
                changed.set(input.subarray(index + needle.length), index + 1);
                input = changed;
              }
            }
            return decode.call(this, input, ...args);
          };
        });
        const newPage = context.newPage;
        context.newPage = async function (...pageArgs) {
          page = await newPage.apply(this, pageArgs);
          return page;
        };
        return context;
      };
      return browser;
    });
    target = await createPortableBrowserTarget();
    fs.writeFileSync(file, source);
    fs.writeFileSync(artifact, bytecode);
    assert.equal((await target.execute(artifact, root)).result.state.value, '�');

    await page.evaluate(() => { globalThis.rclOutputFault = 'execute'; });
    await assert.rejects(() => target.execute(artifact, root), { code: 'RCL_BROWSER_WASI_OUTPUT_UTF8_INVALID' });
    assert.equal(await page.evaluate(() => globalThis.rclOutputFault), null);

    const retained = Buffer.from('keep previous output');
    fs.writeFileSync(artifact, retained);
    await page.evaluate(() => { globalThis.rclOutputFault = 'compile'; });
    await assert.rejects(() => target.compile(file, artifact), { code: 'RCL_BROWSER_WASI_OUTPUT_UTF8_INVALID' });
    assert.equal(await page.evaluate(() => globalThis.rclOutputFault), null);
    assert.deepEqual(fs.readFileSync(artifact), retained);

    await page.evaluate(() => {
      const runtime = globalThis.rclBrowserRuntime;
      const compile = runtime.compile;
      runtime.compile = async input => {
        const result = await compile(input);
        const fault = globalThis.rclOutputFault;
        globalThis.rclOutputFault = null;
        if (fault === 'output-path') {
          const metrics = JSON.parse(result.stdout);
          metrics.output = '/work/other.rbc';
          result.stdout = JSON.stringify(metrics);
        } else if (fault === 'artifact') {
          result.bytecode[0] = 0;
          const digest = await crypto.subtle.digest('SHA-256', Uint8Array.from(result.bytecode));
          result.artifactHash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
        }
        return result;
      };
    });
    await page.evaluate(() => { globalThis.rclOutputFault = 'output-path'; });
    await assert.rejects(() => target.compile(file, artifact), { code: 'RCL_BROWSER_COMPILER_METRICS' });
    assert.deepEqual(fs.readFileSync(artifact), retained);

    await page.evaluate(() => { globalThis.rclOutputFault = 'artifact'; });
    await assert.rejects(() => target.compile(file, artifact), { code: 'RCL_BROWSER_COMPILER_OUTPUT_INVALID' });
    assert.deepEqual(fs.readFileSync(artifact), retained);
    assert.deepEqual((await target.compile(file, artifact)).bytecode, bytecode);
  } finally {
    t.mock.restoreAll();
    try { await target?.dispose(); }
    finally { fs.rmSync(directory, { recursive: true, force: true }); }
  }
});
