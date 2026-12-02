/** Record a command and its receipt independently of the caller's objects. */
export async function recordNativeControllerInvocation(controller, ledger, input, { recordProjections = true } = {}) {
  const command = structuredClone(input);
  const index = ledger.length;
  const before = controller.snapshot();
  try {
    const result = await controller.invoke(command);
    if (recordProjections || result.status !== 'projected') {
      ledger.push({ index, command, before, result: structuredClone(result), after: controller.snapshot() });
    }
    return result;
  } catch (error) {
    ledger.push({ index, command, before, error: { code: error.code, message: error.message }, after: controller.snapshot() });
    throw error;
  }
}
