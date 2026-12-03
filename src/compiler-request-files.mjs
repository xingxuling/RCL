import fs from 'node:fs';
import path from 'node:path';

export function recordCompilerRequestCleanupError(failure, error) {
  if (failure instanceof Error && Object.isExtensible(failure)) {
    const earlier = failure.cleanupError;
    failure.cleanupError = earlier ? Object.assign(
      new AggregateError([earlier, error], 'RCL_COMPILER_REQUEST_CLEANUP_FAILED'),
      { code: 'RCL_COMPILER_REQUEST_CLEANUP_FAILED' },
    ) : error;
  }
}

function disposeAfterFailure(dispose, failure) {
  try { dispose(); }
  catch (error) { recordCompilerRequestCleanupError(failure, error); }
  throw failure;
}

function cleanupDetails(error) {
  const details = { message: error.message, code: error.code ?? null, path: error.path };
  if (error instanceof AggregateError) details.errors = error.errors.map(cleanupDetails);
  return details;
}

export function compilerRequestCleanupDetails(failure) {
  return failure.cleanupError ? cleanupDetails(failure.cleanupError) : undefined;
}

function stageCompilerRequestFiles(workspace, files) {
  const directory = fs.mkdtempSync(path.join(workspace, 'request-'));
  const dispose = () => fs.rmSync(directory, { recursive: true, force: true });
  try {
    const inputs = files.map(([name, bytes]) => {
      const file = path.join(directory, name);
      fs.writeFileSync(file, bytes);
      return file;
    });
    return { inputs, dispose };
  } catch (error) {
    disposeAfterFailure(dispose, error);
  }
}

export async function withCompilerRequestFiles(workspace, files, run) {
  const { inputs, dispose } = stageCompilerRequestFiles(workspace, files);
  let result;
  try { result = await run(...inputs); }
  catch (error) { disposeAfterFailure(dispose, error); }
  dispose();
  return result;
}

export function withCompilerRequestFilesSync(workspace, files, run) {
  const { inputs, dispose } = stageCompilerRequestFiles(workspace, files);
  let result;
  try { result = run(...inputs); }
  catch (error) { disposeAfterFailure(dispose, error); }
  dispose();
  return result;
}
