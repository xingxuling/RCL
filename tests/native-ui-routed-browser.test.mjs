import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { launchNativeUiBrowser } from '../src/ui/native-browser-driver.mjs';
import { createNativeUiWebBridge } from '../src/ui/native-web-bridge.mjs';

const fixture = readFileSync(new URL('./fixtures/native-ui-routed-modal.rcl', import.meta.url), 'utf8');
const source = fixture
  .replace('state homeVisible : Truth = true', `state homeVisible : Truth = true
    state termsVisible : Truth = false
    state termsAccepted : Truth = false`)
  .replace('text Start { value "Start page" }', `text Start { value "Start page" }
        input RouteTerms {
          property input_kind = "checkbox"
          accessibility_label "Accept route terms"
          bind value <- termsAccepted
          bind visible <- termsVisible
          on change(value : Truth) { set termsAccepted <- value }
        }
        action ToggleTerms {
          label "Toggle terms visibility"
          on activate { set termsVisible <- not termsVisible }
        }`)
  .replace('action ReturnHome {', `input HiddenSwitch {
          property input_kind = "switch"
          property visible = false
          accessibility_label "Hidden switch"
          bind value <- termsAccepted
          on change(value : Truth) { set termsAccepted <- value }
        }
        action ReturnHome {`);

test('Chromium projects routed control labels and focuses a visible modal control', {
  skip: !process.env.RCL_BROWSER_EXECUTABLE && 'Set RCL_BROWSER_EXECUTABLE to run the Chromium integration test',
}, async () => {
  const bridge = await createNativeUiWebBridge(source);
  try {
    const driver = await launchNativeUiBrowser();
    try {
      const { page } = driver;
      const node = (id) => page.locator(`[data-rcl-node="${id}"]`);
      const label = (text) => page.locator('label').filter({ hasText: text });
      const committed = (revision) => page.waitForFunction((expected) =>
        window.rclNativeBridge.snapshot.revision === expected && !window.rclNativeBridge.pending, revision);

      await page.goto(bridge.url);
      await page.waitForFunction(() => window.rclNativeBridge?.ready === true);
      assert.match(await page.title(), /Page/u);
      assert.equal(await node('Start').isVisible(), true);
      assert.equal(await node('RouteTerms').isVisible(), false);
      assert.equal(await label('Accept route terms').isVisible(), false);

      await node('ToggleTerms').click();
      await committed(1);
      assert.equal(await label('Accept route terms').isVisible(), true);
      await node('RouteTerms').check();
      await committed(2);
      assert.equal(bridge.runtime.snapshot().state.termsAccepted, true);

      await node('OpenDialog').click();
      await committed(3);
      assert.equal(await label('Accept route terms').isVisible(), false);
      assert.equal(await label('Hidden switch').isVisible(), false);
      assert.equal(await page.locator('[data-rcl-node="ReturnHome"]:focus').count(), 1);

      await node('ReturnHome').click();
      await committed(4);
      await node('ShowHome').click();
      await committed(5);
      await page.setViewportSize({ width: 414, height: 896 });
      assert.equal(await node('RouteTerms').isChecked(), true);
      await node('ToggleTerms').click();
      await committed(6);
      assert.equal(await label('Accept route terms').isVisible(), false);
      assert.equal(bridge.runtime.snapshot().state.termsAccepted, true);
      assert.deepEqual(driver.logs, []);
    } finally { await driver.dispose(); }
  } finally { await bridge.dispose(); }
});
