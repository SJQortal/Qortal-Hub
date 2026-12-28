/**
 * Whether Qortino can run on this computer, for the download page, the
 * settings and the downloads themselves: the main process tries it with a
 * tiny model (electron/src/qortino-llm-check.ts).
 */
import { useSyncExternalStore } from 'react';
import type { QortinoInstallJobError } from './installJobStore';
import QortinoLlm, { type QortinoComputerCheck } from './qortinoLlm';
import { getQortinoSettings, updateQortinoSettings } from './settings';

export type QortinoCheckState = {
  checking: boolean;
  /** The last answer; a new check keeps it until it has its own. */
  result: QortinoComputerCheck | null;
  /** The check itself did not work: that says nothing about Qortino. */
  error: string | null;
};

const IDLE: QortinoCheckState = { checking: false, result: null, error: null };

let state = IDLE;
/** Whether the graphics card was allowed for the last answer. */
let checkedGpu = true;
let running: Promise<QortinoComputerCheck | null> | null = null;
const listeners = new Set<() => void>();

function set(next: QortinoCheckState): void {
  state = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useQortinoComputerCheck(): QortinoCheckState {
  return useSyncExternalStore(subscribe, () => state);
}

/**
 * Null when it could not be checked. A computer that passed is only checked
 * `again` when asked to, or when the graphics card was switched on or off.
 * A card that fails is switched off: a real model may open on it, and then
 * end with its first answer.
 */
export function checkQortinoComputer(
  again = false
): Promise<QortinoComputerCheck | null> {
  if (running) return running;
  const gpu = getQortinoSettings().useGpu;
  if (state.result?.ok && checkedGpu === gpu && !again) {
    return Promise.resolve(state.result);
  }
  set({ ...state, checking: true, error: null });
  running = Promise.resolve()
    .then(() => QortinoLlm.checkComputer({ again, gpu }))
    .then(
      (result) => {
        const cardFails = result?.cardFails === true;
        checkedGpu = gpu && !cardFails;
        if (cardFails) updateQortinoSettings({ useGpu: false });
        set({ checking: false, result, error: null });
        return result;
      },
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        set({ checking: false, result: null, error: message });
        return null;
      }
    )
    .finally(() => {
      running = null;
    });
  return running;
}

/**
 * Why nothing is downloaded for Qortino, or null when he can run here or the
 * download is cancelled: a driver that hangs takes the check minutes.
 */
export async function qortinoCannotRun(
  signal: AbortSignal
): Promise<Extract<QortinoInstallJobError, { code: 'cannot_run' }> | null> {
  const cancelled = new Promise<null>((resolve) => {
    signal.addEventListener('abort', () => resolve(null), { once: true });
  });
  const result = await Promise.race([checkQortinoComputer(), cancelled]);
  if (!result || result.ok) return null;
  return { code: 'cannot_run', failure: result.failure ?? '' };
}

export function resetQortinoComputerCheckForTests(): void {
  state = IDLE;
  checkedGpu = true;
  running = null;
  listeners.clear();
}
