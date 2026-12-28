/**
 * Why Qortino's engine does not start on this computer. node-llama-cpp tries
 * its parts one after another and in the end only says that it found none, so
 * the model process (qortino-llm-worker.ts) looks for the reason itself.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { QortinoLoadFailure } from './qortino-llm-protocol';

/** The engine that runs on the processor, by system and processor. */
const ENGINES: Record<string, string> = {
  'darwin-arm64': 'mac-arm64-metal',
  'darwin-x64': 'mac-x64',
  'linux-arm64': 'linux-arm64',
  'linux-x64': 'linux-x64',
  'win32-x64': 'win-x64',
};

/** Not part of Windows; scripts/qortino-msvc-runtime.cjs puts them in. */
const WINDOWS_RUNTIME = [
  'msvcp140.dll',
  'vcruntime140.dll',
  'vcruntime140_1.dll',
];

/**
 * There is no engine for the processor alone on Apple chips: the one for the
 * graphics card runs a model on the processor too.
 */
export function hasProcessorEngine(): boolean {
  return !(process.platform === 'darwin' && process.arch === 'arm64');
}

const MAX_DETAIL = 300;

/** One line of an error, without the name in the home folder's path. */
export function errorDetail(message: string): string {
  const line = message.trim().split(/\r?\n/)[0];
  return line
    .split(os.homedir())
    .join('~')
    .replace(/([\\/](?:Users|home)[\\/])[^\\/]+/gi, '$1…')
    .slice(0, MAX_DETAIL);
}

export function engineFailure(
  error: unknown,
  buildDir = path.join(__dirname, '..')
): QortinoLoadFailure {
  const said = error instanceof Error ? error.message : String(error);
  const target = ENGINES[`${process.platform}-${process.arch}`];
  if (!target) {
    return {
      reason: 'no_engine',
      detail: `${process.platform} ${process.arch}`,
    };
  }
  const folder = path
    .join(buildDir, '../node_modules/@node-llama-cpp', target, 'bins', target)
    .replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
  if (process.platform === 'win32') {
    const system = path.join(
      process.env.SystemRoot || 'C:\\Windows',
      'System32'
    );
    const missing = WINDOWS_RUNTIME.some(
      (name) =>
        !fs.existsSync(path.join(folder, name)) &&
        !fs.existsSync(path.join(system, name))
    );
    if (missing) return { reason: 'windows_runtime' };
  }
  try {
    process.dlopen({ exports: {} }, path.join(folder, 'llama-addon.node'));
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    // "version `GLIBC_2.34' not found", in the system's language.
    if (/\bGLIBC(?:XX)?_\d/.test(message)) return { reason: 'old_linux' };
    return { reason: 'no_engine', detail: errorDetail(message) };
  }
  return { reason: 'no_engine', detail: errorDetail(said) };
}
