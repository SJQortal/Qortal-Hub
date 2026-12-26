/** Messages between the main process and Qortino's model process. */

export const QORTINO_WORKER_EVENT = 'event';

export type QortinoWorkerOp =
  | 'load'
  | 'warmup'
  | 'complete'
  | 'cancel'
  | 'unload'
  | 'info';

export type QortinoWorkerRequest = {
  id: string;
  op: QortinoWorkerOp;
  args?: unknown;
};

export type QortinoWorkerReply =
  | {
      type: 'reply';
      id: string;
      ok: boolean;
      result?: unknown;
      error?: string;
    }
  | {
      type: typeof QORTINO_WORKER_EVENT;
      event: 'token' | 'progress';
      payload: unknown;
    };

/** Why a model that was allowed on the graphics card is not on it at all. */
export type QortinoOffCardReason =
  /** The engine found no card it can use. */
  | 'no_card'
  /** The card's memory is too full, or too small, for even one layer. */
  | 'no_room'
  /** The model failed on the card, and was loaded on the processor. */
  | 'failed';

/** What a loaded model runs on. */
export type QortinoModelPlacement = {
  /** 'vulkan', 'metal' or 'cuda'; false when it is all on the processor. */
  gpu: string | false;
  /** Layers on the graphics card, of `totalLayers` (0: not known). */
  gpuLayers: number;
  totalLayers: number;
  offCard?: QortinoOffCardReason;
};

/** Why a model did not load, for the page to put in the user's language. */
export type QortinoLoadFailure =
  /** A block for the processor bigger than what is free, in bytes. */
  | { reason: 'memory'; needed: number; free: number }
  /** Ended by the system, which does that when memory runs out. */
  | { reason: 'killed' }
  | { reason: 'crashed'; code: number };

/**
 * A load failure as an error message, all that an IPC error carries. Read
 * back by src/qortinoAgent/loadError.ts.
 */
export function loadFailedMessage(failure: QortinoLoadFailure): string {
  const details =
    failure.reason === 'memory'
      ? [failure.needed, failure.free]
      : failure.reason === 'crashed'
        ? [failure.code]
        : [];
  return ['qortino_load_failed', failure.reason, ...details].join(':');
}

/** IPC channel the main process sends Qortino's events to the Hub window on. */
export const QORTINO_RENDERER_EVENT_CHANNEL = 'qortino:event';

export type QortinoRendererEventName =
  | 'token'
  | 'progress'
  /** The model process ended on its own, and the loaded model with it. */
  | 'modelLost'
  | 'downloadProgress'
  | 'verifyProgress';
