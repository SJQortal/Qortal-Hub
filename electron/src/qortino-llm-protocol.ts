/** Messages between the main process and Qortino's model process. */

export const QORTINO_WORKER_EVENT = 'event';

export type QortinoWorkerOp =
  | 'check'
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

/** Why Qortino can't run a model, for the page to put in the user's language. */
export type QortinoLoadFailure =
  /** A block for the processor bigger than what is free, in bytes. */
  | { reason: 'memory'; needed: number; free: number }
  /** Too little memory, and the engine does not say how much. */
  | { reason: 'no_room' }
  /** Ended by the system, which does that when memory runs out. */
  | { reason: 'killed' }
  | { reason: 'crashed'; code: number }
  /** Neither a result nor a crash, for minutes. */
  | { reason: 'no_answer' }
  | { reason: 'no_file' }
  /** The model's file is damaged, or of a kind the engine does not know. */
  | { reason: 'bad_file'; detail: string }
  /** The model did not open, and the engine did not say why. */
  | { reason: 'unexplained' }
  /** The engine asks for a newer system library than this Linux has. */
  | { reason: 'old_linux' }
  /** The processor lacks what every part of the engine uses. */
  | { reason: 'old_processor' }
  /** Windows without the parts of Microsoft's C++ runtime the engine needs. */
  | { reason: 'windows_runtime' }
  /** Hub for Intel Macs on a Mac with an Apple chip. */
  | { reason: 'rosetta' }
  /** The engine is missing or does not start, for another reason. */
  | { reason: 'no_engine'; detail: string };

const LOAD_FAILED = 'qortino_load_failed';

/**
 * A load failure as an error message, all that an IPC error carries. Read
 * back by src/qortinoAgent/loadError.ts.
 */
export function loadFailedMessage(failure: QortinoLoadFailure): string {
  const { reason, ...details } = failure;
  return [LOAD_FAILED, reason, ...Object.values(details)].join(':');
}

export function isLoadFailedMessage(message: string): boolean {
  return message.startsWith(`${LOAD_FAILED}:`);
}

/** What the model process found out about this computer with its tiny model. */
export type QortinoCheckReply = QortinoModelPlacement & {
  /** The graphics cards the engine sees, by name. */
  cards: string[];
  /** Their memory together, in bytes. */
  cardMemory: { total: number; free: number };
  /** llama.cpp's version. */
  engine: string;
  ms: number;
};

/** IPC channel the main process sends Qortino's events to the Hub window on. */
export const QORTINO_RENDERER_EVENT_CHANNEL = 'qortino:event';

export type QortinoRendererEventName =
  | 'token'
  | 'progress'
  /** The model process ended on its own, and the loaded model with it. */
  | 'modelLost'
  | 'downloadProgress'
  | 'verifyProgress';
