import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { createNativeUiWebBridge } from '../../src/ui/native-web-bridge.mjs';
import { createPortableAiTarget } from '../../src/portable-ai-target.mjs';

const source = readFileSync(new URL('./inference-workbench.rcl', import.meta.url), 'utf8');
const style = readFileSync(new URL('./inference-workbench.css', import.meta.url), 'utf8');
const fail = (code) => Object.assign(new Error(code), { code });

function renderEvidence() {
  const bridge = window.rclNativeBridge;
  for (const id of ['Heading', 'InputTitle', 'RuntimeTitle', 'ResultTitle', 'EvidenceTitle', 'DialogTitle']) {
    const heading = document.querySelector(`[data-rcl-node="${id}"]`);
    heading.setAttribute('role', 'heading');
    heading.setAttribute('aria-level', id === 'Heading' ? '1' : '2');
  }
  const card = document.querySelector('[data-rcl-node="ResultCard"]');
  const evidenceCard = document.querySelector('[data-rcl-node="EvidenceCard"]');
  const reviewButton = document.querySelector('[data-rcl-node="OpenReview"]');
  const result = document.createElement('div');
  result.className = 'inference-result';
  const evidence = document.createElement('dl');
  evidence.className = 'inference-evidence';
  card.insertBefore(result, reviewButton);
  evidenceCard.append(evidence);
  let lastResult, lastEvidence;

  function update() {
    const { advisory, state } = bridge.snapshot ?? {};
    const valid = advisory?.status === 'ready';
    const current = valid && state.reviewed_id !== advisory.requestId;
    const summary = valid
      ? `分类 ${advisory.classification} · 原生输出 ${advisory.output.toFixed(6)}`
      : advisory?.status === 'failed' ? '运行未完成。返回配置后可以重试。' : '运行推理后，这里会显示分类结果。';
    if (lastResult !== summary) {
      result.textContent = summary;
      lastResult = summary;
    }
    reviewButton.disabled = !current;
    const evidenceKey = valid ? advisory.requestId : null;
    if (lastEvidence === evidenceKey) return;
    lastEvidence = evidenceKey;
    evidence.replaceChildren();
    if (!valid) return;
    for (const [key, value] of [
      ['运行名称', advisory.label],
      ['输入通道', advisory.samples.join(' / ')],
      ['模型根', advisory.modelRoot],
      ['源码根', advisory.sourceRoot],
      ['字节码 SHA-256', advisory.artifactHash],
      ['推理状态根', advisory.stateRoot],
    ]) {
      const label = document.createElement('dt');
      const data = document.createElement('dd');
      label.textContent = key;
      data.textContent = value;
      evidence.append(label, data);
    }
  }

  document.addEventListener('rcl:bridge-status', update);
  update();
}

export async function startInferenceWorkbench() {
  let advisory, model, running = false;
  const isCurrent = (state) => advisory?.requestId === state.request_id && advisory.inputEpoch === state.input_epoch;
  try {
    const bridge = await createNativeUiWebBridge(source, {
      target: { title: '推理审阅台 · RCL', language: 'zh-Hans' },
      page: (html) => html
        .replace('</style>', `\n${style}</style>`)
        .replace('</body>', `<script>(${renderEvidence.toString()})();</script></body>`),
      client: { cancelAction: 'CancelReview', statusLanguage: 'zh-Hans' },
      project: (snapshot) => ({ ...snapshot, advisory: isCurrent(snapshot.state) ? advisory : null }),
      async dispatch(runtime, event, options) {
        if (running) throw fail('RCL_UI_NATIVE_BACKPRESSURE');
        const { state } = runtime.snapshot();
        if (['OpenReview', 'ConfirmReview'].includes(event?.nodeId) &&
            (!isCurrent(state) || advisory.status !== 'ready' || state.reviewed_id === state.request_id)) {
          throw fail('RCL_UI_INFERENCE_REVIEW_UNAVAILABLE');
        }
        const launchesInference = event?.nodeId === 'RunInference' && event.type === 'activate';
        if (!launchesInference) return runtime.dispatch(event, options);

        running = true;
        try {
          const receipt = await runtime.dispatch(event, options);
          const value = receipt.projection.state;
          const info = { requestId: value.request_id, inputEpoch: value.input_epoch, label: value.run_label };
          try {
            model ??= await createPortableAiTarget();
            const samples = [Number(value.channel_a), Number(value.channel_b)];
            const inference = await model.infer(samples);
            const output = inference.result.state['inference.output']?.[0];
            if (!Number.isFinite(output) || !inference.advisoryOnly || inference.authorityGranted) {
              throw fail('RCL_UI_INFERENCE_RESULT_INVALID');
            }
            advisory = {
              ...info, status: 'ready', samples, output, classification: Number(output >= 0.5),
              modelRoot: inference.modelRoot, sourceRoot: inference.sourceRoot,
              artifactHash: inference.artifactHash, stateRoot: inference.result.stateRoot,
            };
          } catch (error) {
            advisory = { ...info, status: 'failed', code: error.code ?? 'RCL_UI_INFERENCE_FAILED' };
          }
          return receipt;
        } finally {
          running = false;
        }
      },
    });
    return {
      ...bridge,
      async dispose() {
        try { await bridge.dispose(); }
        finally { await model?.dispose(); }
      },
    };
  } catch (error) {
    await model?.dispose();
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.platform !== 'win32') throw new Error('RCL_UI_WORKBENCH_WINDOWS_REQUIRED');
  const workbench = await startInferenceWorkbench();
  console.log(`RCL 推理审阅台  ${workbench.url}`);
  if (process.argv.includes('--open')) {
    const opener = spawn('explorer.exe', [workbench.url], { stdio: 'ignore', detached: true, windowsHide: true });
    opener.on('error', () => process.stderr.write('请在浏览器打开上方地址。\n'));
    opener.unref();
  }
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => workbench.dispose());
}
