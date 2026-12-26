/**
 * Why a model did not load, in the user's language. The main process sends
 * the reason inside the error message, all that an IPC error carries
 * (loadFailedMessage in electron/src/qortino-llm-protocol.ts).
 */
import { formatBytes } from './manifest';

/** What the bridge says when the model process went away under a reply. */
export const MODEL_NOT_LOADED = 'Model is not loaded';

const LOAD_FAILED =
  /^qortino_load_failed:(?:memory:(\d+):(\d+)|(killed)|crashed:(-?\d+))$/;

const TENTH_GB = 1024 ** 3 / 10;

type Translate = (key: string, options?: Record<string, unknown>) => string;

/** The text for a model error; any other message is shown as it came. */
export function qortinoModelErrorText(message: string, t: Translate): string {
  if (message === MODEL_NOT_LOADED) {
    return t('core:qortino_agent.model_error.stopped');
  }
  const failure = LOAD_FAILED.exec(message);
  if (!failure) return message;
  const [, needed, free, killed, code] = failure;
  if (needed !== undefined) {
    // Rounded apart: never "needs 2.5 GB, and 2.5 GB is free".
    return t('core:qortino_agent.model_error.memory', {
      needed: formatBytes(Math.ceil(Number(needed) / TENTH_GB) * TENTH_GB),
      free: formatBytes(Math.floor(Number(free) / TENTH_GB) * TENTH_GB),
    });
  }
  if (killed) return t('core:qortino_agent.model_error.killed');
  return t('core:qortino_agent.model_error.crashed', { code });
}
