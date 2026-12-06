import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { Readable } from 'node:stream';
import test from 'node:test';
import { startInferenceWorkbench } from '../examples/native-ui/inference-workbench.mjs';

async function inject(bridge, { method, url, headers = {}, body }) {
  const request = Object.assign(Readable.from(body ? [Buffer.from(body)] : []), { method, url, headers });
  const response = {};
  await bridge.handleRequest(request, {
    writeHead(status, headers) { Object.assign(response, { status, headers }); },
    end(body) { response.body = body ?? ''; },
  });
  return response;
}

test('native workbench preserves admission, inference provenance and receipt compatibility', {
  skip: process.platform !== 'win32',
}, async () => {
  const bridge = await startInferenceWorkbench();
  const headers = { 'x-rcl-ui-token': bridge.token };
  const read = async () => JSON.parse((await inject(bridge, { method: 'GET', url: '/api/state', headers })).body);
  const send = (event, state, receiptMode) => inject(bridge, {
    method: 'POST', url: '/api/event', headers,
    body: JSON.stringify({ event, expectedRevision: state.revision, expectedStateRoot: state.stateRoot, receiptMode }),
  });
  try {
    const initial = await read();
    const early = await send({ nodeId: 'ConfirmReview', type: 'activate' }, initial);
    assert.equal(early.status, 400);
    assert.equal(JSON.parse(early.body).code, 'RCL_UI_INFERENCE_REVIEW_UNAVAILABLE');

    const edit = await send({ nodeId: 'RunLabel', type: 'change', payload: { value: '' } }, initial);
    assert.equal(edit.status, 200);
    assert.ok(JSON.parse(edit.body).receipt.nativeResult);
    const invalid = await send({ nodeId: 'RunInference', type: 'activate' }, await read(), 'summary');
    assert.equal(invalid.status, 400);
    assert.deepEqual(JSON.parse(invalid.body), { code: 'RCL_UI_FORM_INVALID', field: 'RunLabel' });
    assert.equal((await read()).state.request_id, 0);

    await send({ nodeId: 'RunLabel', type: 'change', payload: { value: 'Native trial' } }, await read());
    const run = await send({ nodeId: 'RunInference', type: 'activate' }, await read(), 'summary');
    assert.equal(run.status, 200, run.body);
    const { snapshot, receipt } = JSON.parse(run.body);
    assert.deepEqual(snapshot.advisory.samples, [0, 1]);
    assert.equal(snapshot.advisory.classification, 1);
    assert.equal(snapshot.navigation.currentRoute, 'review');
    assert.equal(snapshot.state.reviewed_id, 0);
    assert.equal(receipt.stateRoot, snapshot.stateRoot);
    for (const field of ['sourceRoot', 'stateRoot', 'modelRoot', 'artifactHash']) {
      assert.match(snapshot.advisory[field], /^[a-f0-9]{64}$/u);
    }
    assert.equal(Object.hasOwn(receipt, 'nativeResult'), false);
    const complete = bridge.runtime.ledger().at(-1);
    assert.equal(complete.projection.stateRoot, receipt.stateRoot);
    assert.equal(complete.artifactHash, receipt.artifactHash);

    await send({ nodeId: 'OpenReview', type: 'activate' }, snapshot);
    const blocked = await send({ nodeId: 'ConfigureTab', type: 'activate' }, await read());
    assert.equal(JSON.parse(blocked.body).code, 'RCL_UI_MODAL_BLOCKED');
    const accepted = await send({ nodeId: 'ConfirmReview', type: 'activate' }, await read());
    assert.equal(JSON.parse(accepted.body).snapshot.state.reviewed_id, 1);

    await send({ nodeId: 'ConfigureTab', type: 'activate' }, await read());
    await send({ nodeId: 'ChannelB', type: 'change', payload: { value: false } }, await read());
    assert.equal((await read()).advisory, null);
    const second = JSON.parse((await send({ nodeId: 'RunInference', type: 'activate' }, await read(), 'summary')).body);
    assert.deepEqual(second.snapshot.advisory.samples, [0, 0]);
    assert.equal(second.snapshot.advisory.classification, 0);
    assert.notEqual(second.snapshot.advisory.stateRoot, snapshot.advisory.stateRoot);

    const navigate = async (nodeId) => JSON.parse((await send({ nodeId, type: 'activate' }, await read(), 'summary')).body).receipt;
    const first = await navigate('ConfigureTab');
    await navigate('ReviewTab');
    const repeated = await navigate('ConfigureTab');
    assert.equal(first.compileCacheHit, false);
    assert.equal(repeated.compileCacheHit, true);
    assert.equal(repeated.compileMs, 0);
    assert.equal(repeated.artifactHash, first.artifactHash);
    assert.equal(repeated.stateRoot, first.stateRoot);
    assert.ok(repeated.index > first.index);

    for (const [nodeId, expectedSamples, expectedClassification] of [
      ['ChannelA', [1, 0], 1],
      ['ChannelB', [1, 1], 0],
    ]) {
      await send({ nodeId, type: 'change', payload: { value: true } }, await read());
      const result = JSON.parse((await send({ nodeId: 'RunInference', type: 'activate' }, await read(), 'summary')).body);
      assert.deepEqual(result.snapshot.advisory.samples, expectedSamples);
      assert.equal(result.snapshot.advisory.classification, expectedClassification);
      await navigate('ConfigureTab');
    }
  } finally {
    await bridge.dispose();
  }
});

test('Chromium reviews a live native inference with keyboard and responsive layout', {
  skip: (process.platform !== 'win32' || !process.env.RCL_BROWSER_EXECUTABLE) && 'Set RCL_BROWSER_EXECUTABLE on Windows',
}, async () => {
  const require = createRequire(import.meta.url);
  const { chromium } = require(process.env.RCL_PLAYWRIGHT_MODULE ?? 'playwright-core');
  const bridge = await startInferenceWorkbench();
  let browser;
  try {
    browser = await chromium.launch({ executablePath: process.env.RCL_BROWSER_EXECUTABLE });
    const page = await browser.newPage({ viewport: { width: 1280, height: 850 } });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.route('http://rcl-workbench.test/**', async (route) => {
      const request = route.request();
      const response = await inject(bridge, {
        method: request.method(), url: new URL(request.url()).pathname,
        headers: request.headers(), body: request.postData(),
      });
      await route.fulfill(response);
    });
    await page.goto('http://rcl-workbench.test/');
    const idle = () => page.waitForFunction(() => window.rclNativeBridge?.ready && !window.rclNativeBridge.pending);
    const node = (id) => page.locator(`[data-rcl-node="${id}"]`);
    await idle();
    assert.match(await page.title(), /推理审阅台/u);
    assert.equal(await node('Configuration').evaluate((element) => getComputedStyle(element).flexDirection), 'row');
    assert.equal(await node('Review').isVisible(), false);
    if (process.env.RCL_WORKBENCH_SCREENSHOTS) {
      await page.screenshot({ path: `${process.env.RCL_WORKBENCH_SCREENSHOTS}/rcl-desktop.png` });
    }

    await node('RunLabel').fill('');
    await node('RunLabel').press('Tab');
    await idle();
    await node('RunInference').click();
    await idle();
    assert.equal(await node('RunLabel').getAttribute('aria-invalid'), 'true');
    assert.equal(await node('RunLabel').evaluate((el) => el === document.activeElement), true);
    await node('RunLabel').fill('实验 01');
    await node('RunLabel').press('Tab');
    await idle();
    await node('RunInference').click();
    await idle();
    await page.locator('.inference-result').getByText(/分类 1/u).waitFor();
    assert.equal(await page.locator('dd').count(), 6);
    await node('OpenReview').click();
    await idle();
    assert.equal(await node('CancelReview').evaluate((el) => el === document.activeElement), true);
    await page.keyboard.press('Shift+Tab');
    assert.equal(await node('ConfirmReview').evaluate((el) => el === document.activeElement), true);
    await page.keyboard.press('Escape');
    await idle();
    assert.equal(await node('OpenReview').evaluate((el) => el === document.activeElement), true);
    await node('OpenReview').click();
    await idle();
    await node('ConfirmReview').click();
    await idle();
    assert.equal(bridge.runtime.snapshot().state.reviewed_id, 1);

    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await node('Review').evaluate((element) => getComputedStyle(element).flexDirection), 'column');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    if (process.env.RCL_WORKBENCH_SCREENSHOTS) {
      await page.screenshot({ path: `${process.env.RCL_WORKBENCH_SCREENSHOTS}/rcl-mobile.png`, fullPage: true });
    }
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    await bridge.dispose();
  }
});
