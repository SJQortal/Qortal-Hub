#!/usr/bin/env node
/**
 * Linux only: compile native/qortino-memory into build/qortino-memory.node,
 * which Qortino's model process loads before the engine (see the .c file for
 * why). Other systems don't need it.
 *
 * Without a C compiler the build goes on: Qortino then still runs on the
 * graphics card, but not on the processor. A Linux package without the file
 * is stopped by scripts/afterPack.js.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const electronDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..'
);
const source = path.join(
  electronDir,
  'native',
  'qortino-memory',
  'qortino_memory.c'
);

/** Compile the library to `output`; the reason when it can't be. */
export function buildQortinoMemory(output) {
  fs.mkdirSync(path.dirname(output), { recursive: true });
  // A file left from another build is not taken for this one's.
  fs.rmSync(output, { force: true });
  const [compiler, ...flags] = (process.env.CC || 'cc').trim().split(/\s+/);
  const result = spawnSync(
    compiler,
    [
      ...flags,
      '-O2',
      '-Wall',
      '-fPIC',
      '-shared',
      '-fvisibility=hidden',
      '-o',
      output,
      source,
    ],
    { stdio: ['ignore', 'inherit', 'inherit'] }
  );
  if (result.error) return `${compiler}: ${result.error.message}`;
  if (result.status !== 0) return `${compiler} ended with ${result.status}`;
  return null;
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url) &&
  process.platform === 'linux'
) {
  const problem = buildQortinoMemory(
    path.join(electronDir, 'build', 'qortino-memory.node')
  );
  if (problem) {
    console.warn(
      [
        `Qortino's memory library was not built (${problem}).`,
        'Qortino will not run on the processor in this build, and it cannot be packaged.',
        'It needs a C compiler, for example: sudo apt install build-essential',
      ].join('\n')
    );
  }
}
