/**
 * Why a model did not load, in the user's language. The main process sends
 * the reason inside the error message, all that an IPC error carries
 * (loadFailedMessage in electron/src/qortino-llm-protocol.ts).
 */
import { formatBytes } from './manifest';

/** What the bridge says when the model process went away under a reply. */
export const MODEL_NOT_LOADED = 'Model is not loaded';

const LOAD_FAILED = /^qortino_load_failed:([a-z_]+)(?::(.*))?$/s;

/** Reasons that are said in full by their text alone. */
const PLAIN_REASONS = [
  'killed',
  'no_answer',
  'no_file',
  'no_room',
  'old_linux',
  'old_processor',
  'rosetta',
  'unexplained',
  'windows_runtime',
];
/** Reasons that come with what the engine or the system said. */
const EXPLAINED_REASONS = ['bad_file', 'no_engine'];

const TENTH_GB = 1024 ** 3 / 10;

type Translate = (key: string, options?: Record<string, unknown>) => string;

/** The reason in a message of the main process, or null for another one. */
export function qortinoLoadFailureReason(message: string): string | null {
  return LOAD_FAILED.exec(message)?.[1] ?? null;
}

/** Windows' numbers are known, and looked up, in this form: 0xC0000005. */
export function exitCodeText(code: string): string {
  const value = Number(code);
  if (value >= 0 && value <= 0xffff) return code;
  return `0x${(value >>> 0).toString(16).toUpperCase()}`;
}

/** The text for a model error; any other message is shown as it came. */
export function qortinoModelErrorText(message: string, t: Translate): string {
  if (message === MODEL_NOT_LOADED) {
    return t('core:qortino_agent.model_error.stopped');
  }
  const [, reason, details = ''] = LOAD_FAILED.exec(message) ?? [];
  if (!reason) return message;
  const key = `core:qortino_agent.model_error.${reason}`;
  if (PLAIN_REASONS.includes(reason)) return t(key);
  if (EXPLAINED_REASONS.includes(reason)) return t(key, { detail: details });
  if (reason === 'crashed') return t(key, { code: exitCodeText(details) });
  if (reason === 'memory') {
    const [needed, free] = details.split(':').map(Number);
    // Rounded apart: never "needs 2.5 GB, and 2.5 GB is free".
    return t(key, {
      needed: formatBytes(Math.ceil(needed / TENTH_GB) * TENTH_GB),
      free: formatBytes(Math.floor(free / TENTH_GB) * TENTH_GB),
    });
  }
  return message;
}

/** The same for the check of the computer: the user has no model there yet. */
export function qortinoComputerErrorText(
  message: string,
  t: Translate
): string {
  const [, reason, details = ''] = LOAD_FAILED.exec(message) ?? [];
  if (reason === 'crashed') {
    return t('core:qortino_agent.check.crashed', {
      code: exitCodeText(details),
    });
  }
  if (reason === 'bad_file') {
    return t('core:qortino_agent.model_error.no_engine', { detail: details });
  }
  return qortinoModelErrorText(message, t);
}
