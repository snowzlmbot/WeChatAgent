const BUSY_CODES = new Set(['EBUSY', 'EPERM']);

function isBusyError(error) {
  return BUSY_CODES.has(error?.code) || /(?:EBUSY|EPERM).*tmp(?:\.exe)?/i.test(String(error?.message ?? ''));
}

function sleep(milliseconds) {
  return new Promise(resolve => setTimeout(resolve, milliseconds));
}

/**
 * Resolve the verified Agent WeChat native runtime, recovering the Windows
 * antivirus/file-handle race that can happen after installNative has already
 * renamed the executable but cannot immediately unlink its temporary .exe.
 */
export async function ensureNativeRuntime(nativeRuntime, { root, wait = sleep } = {}) {
  if (!nativeRuntime || typeof nativeRuntime.resolveNative !== 'function' || typeof nativeRuntime.installNative !== 'function') {
    throw new TypeError('nativeRuntime must expose resolveNative and installNative');
  }

  try {
    return await nativeRuntime.resolveNative({ root });
  } catch (resolveError) {
    let lastError = resolveError;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        return await nativeRuntime.installNative({ root });
      } catch (installError) {
        lastError = installError;
        if (!isBusyError(installError)) throw installError;

        // installNative may have completed its atomic rename and failed only
        // while deleting the temporary .exe. Re-resolve before downloading or
        // replacing anything again.
        await wait(250 * (attempt + 1));
        try {
          return await nativeRuntime.resolveNative({ root });
        } catch (recoveryError) {
          lastError = recoveryError;
        }
      }
    }
    throw lastError;
  }
}
