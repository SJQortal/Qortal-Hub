/**
 * Memory for Qortino's model process (qortino-llm-worker.ts): the library
 * that lets a model run on the processor on Linux, and what a loaded model
 * runs on.
 */
import os from 'os';
import path from 'path';
import type {
  QortinoModelPlacement,
  QortinoOffCardReason,
} from './qortino-llm-protocol';

const LIBRARY = 'qortino-memory.node';

/** What native/qortino-memory/qortino_memory.c gives to JavaScript. */
export type QortinoMemory = {
  /**
   * The last block it refused because the memory was not free, as [bytes
   * asked for, bytes free]. Told once.
   */
  refusedBlock(): [number, number] | undefined;
};

/**
 * Linux: take over the engine's memory before it is loaded. Electron's own
 * malloc ends the process on a block over 1 GiB, which a model on the
 * processor can ask for (native/qortino-memory/qortino_memory.c).
 * RTLD_GLOBAL: the engine's libraries must find these functions ahead of
 * their own.
 *
 * Null when the library can't be loaded (a build made without a C
 * compiler): the graphics card still works.
 */
export function loadQortinoMemory(
  buildDir = path.join(__dirname, '..')
): QortinoMemory | null {
  if (process.platform !== 'linux') return null;
  const file = path
    .join(buildDir, LIBRARY)
    .replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
  try {
    const { RTLD_NOW, RTLD_GLOBAL } = os.constants.dlopen;
    const library = { exports: {} as QortinoMemory };
    process.dlopen(library, file, RTLD_NOW | RTLD_GLOBAL);
    return library.exports;
  } catch (error) {
    console.warn(
      `[qortino] ${LIBRARY} was not loaded, models can't run on the processor:`,
      error instanceof Error ? error.message : error
    );
    return null;
  }
}

/**
 * What a model runs on: 0 layers on the graphics card is the processor.
 * `offCard` is why, for a model that was allowed on the card.
 */
export function modelPlacement(
  gpu: string | false,
  model: { gpuLayers?: number; fileInsights?: { totalLayers?: number } },
  offCard?: QortinoOffCardReason
): QortinoModelPlacement {
  const gpuLayers = Number(model.gpuLayers) || 0;
  return {
    gpu: gpuLayers > 0 ? gpu : false,
    gpuLayers,
    totalLayers: Number(model.fileInsights?.totalLayers) || 0,
    ...(gpuLayers > 0 || !offCard ? {} : { offCard }),
  };
}
