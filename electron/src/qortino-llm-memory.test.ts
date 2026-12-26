import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildQortinoMemory } from '../scripts/build-qortino-memory.mjs';
import { availableMemoryBytes } from './qortino-llm-files';
import { loadQortinoMemory, modelPlacement } from './qortino-llm-memory';

const { verifyQortinoMemory } = require('../scripts/verify-qortino-memory.cjs');

const onLinux = process.platform === 'linux';
const hasCompiler =
  onLinux && spawnSync('cc', ['--version'], { stdio: 'ignore' }).status === 0;

/** More than any computer has free. */
const FAR_TOO_MUCH = 2 ** 45;

/**
 * Asks for memory the way the engine does: through functions of its own that
 * another library may take over. Its own refuse every block and offer the AMX
 * buffer, so it loads only when they were taken over.
 */
const ENGINE = `
#include <stddef.h>
extern int napi_throw_error(void *env, const char *code, const char *message);
void *ggml_aligned_malloc(size_t size) { (void)size; return NULL; }
void ggml_aligned_free(void *block, size_t size) { (void)block; (void)size; }
void *_Z28ggml_backend_amx_buffer_typev(void) { return &ggml_aligned_free; }
void *napi_register_module_v1(void *env, void *exports) {
  size_t size = ((size_t)3 << 30) + 5;
  char *block = ggml_aligned_malloc(size);
  if (block == NULL || ((size_t)block & 63) != 0) {
    napi_throw_error(env, NULL, "no memory");
    return exports;
  }
  block[0] = 1;
  block[size - 1] = 1;
  ggml_aligned_free(block, size);
  if (ggml_aligned_malloc(0) != NULL || ggml_aligned_malloc((size_t)-1) != NULL)
    napi_throw_error(env, NULL, "memory for an impossible size");
  else if (ggml_aligned_malloc((size_t)${FAR_TOO_MUCH}) != NULL)
    napi_throw_error(env, NULL, "memory that is not there");
  else if (_Z28ggml_backend_amx_buffer_typev() != NULL)
    napi_throw_error(env, NULL, "a buffer given back with free()");
  return exports;
}
`;

let dir: string;

beforeEach(async () => {
  dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'qortino-memory-'));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.promises.rm(dir, { recursive: true, force: true });
});

it.runIf(onLinux)('loads the unpacked library in a packaged Hub', () => {
  const dlopen = vi.spyOn(process, 'dlopen').mockReturnValue(undefined);
  loadQortinoMemory('/opt/Hub/resources/app.asar/build');
  expect(dlopen.mock.calls[0][1]).toBe(
    '/opt/Hub/resources/app.asar.unpacked/build/qortino-memory.node'
  );
});

describe.runIf(hasCompiler)("Qortino's memory library", () => {
  const engine = (name: string) => {
    const source = path.join(dir, 'engine.c');
    const file = path.join(dir, name);
    fs.writeFileSync(source, ENGINE);
    const built = spawnSync('cc', ['-shared', '-fPIC', '-o', file, source], {
      encoding: 'utf8',
    });
    expect(built.stderr).toBe('');
    return () => process.dlopen({ exports: {} }, file);
  };

  it('gives an engine loaded after it blocks over 1 GiB that fit', () => {
    expect(engine('before.node')).toThrow('no memory');

    expect(buildQortinoMemory(path.join(dir, 'qortino-memory.node'))).toBe(
      null
    );
    const memory = loadQortinoMemory(dir)!;
    expect(memory.refusedBlock()).toBeUndefined();

    expect(engine('after.node')).not.toThrow();
    const [needed, free] = memory.refusedBlock()!;
    expect(needed).toBe(FAR_TOO_MUCH);
    expect(free).toBeGreaterThan(0);
    expect(free).toBeLessThanOrEqual(os.totalmem());
    // MemAvailable moves between two readings, but not by half.
    const now = availableMemoryBytes();
    expect(free / now).toBeGreaterThan(0.5);
    expect(free / now).toBeLessThan(2);
    expect(memory.refusedBlock()).toBeUndefined();
  });

  it('runs with an older glibc than the one it was built with', () => {
    const output = path.join(dir, 'qortino-memory.node');
    expect(buildQortinoMemory(output)).toBeNull();
    const versions = fs
      .readFileSync(output, 'latin1')
      .match(/GLIBC_\d+\.\d+/g)!
      .map((name) => Number(name.split('.')[1]));
    // Debian 11, which the packages are built for, has 2.31.
    expect(Math.max(...versions)).toBeLessThanOrEqual(31);
  });

  it('says why it was not built, and leaves no older file behind', () => {
    const output = path.join(dir, 'qortino-memory.node');
    fs.writeFileSync(output, 'from another build');
    vi.stubEnv('CC', 'no-such-compiler');
    try {
      expect(buildQortinoMemory(output)).toContain('no-such-compiler');
    } finally {
      vi.unstubAllEnvs();
    }
    expect(fs.existsSync(output)).toBe(false);
  });
});

it('goes on without the library when a build does not have it', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  expect(loadQortinoMemory(dir)).toBeNull();
  expect(warn).toHaveBeenCalledTimes(onLinux ? 1 : 0);
});

describe('what a model runs on', () => {
  it('tells the graphics card from the processor by the layers on it', () => {
    const model = (gpuLayers: number) => ({
      gpuLayers,
      fileInsights: { totalLayers: 37 },
    });
    expect(modelPlacement('vulkan', model(37))).toEqual({
      gpu: 'vulkan',
      gpuLayers: 37,
      totalLayers: 37,
    });
    // The engine for graphics cards, with no card it can use.
    expect(modelPlacement('vulkan', model(0)).gpu).toBe(false);
    expect(modelPlacement(false, model(0)).gpu).toBe(false);
  });

  it('says why a model is not on the graphics card, only when it is not', () => {
    const model = { gpuLayers: 0 };
    expect(modelPlacement('vulkan', model, 'no_room').offCard).toBe('no_room');
    expect(modelPlacement(false, model)).not.toHaveProperty('offCard');
    expect(
      modelPlacement('vulkan', { gpuLayers: 5 }, 'no_room')
    ).not.toHaveProperty('offCard');
  });
});

describe('the package check', () => {
  const AMX = '_Z28ggml_backend_amx_buffer_typev';
  const NAMES = `ggml_aligned_malloc ggml_aligned_free ${AMX}`;
  /** The start of an ELF file for a processor, with the names it holds. */
  const elf = (machine: number, names: string) => {
    const header = Buffer.alloc(64);
    header.write('\x7fELF', 'latin1');
    header.writeUInt16LE(machine, 18);
    return Buffer.concat([header, Buffer.from(names)]);
  };
  const pack = (file: string, contents: Buffer) => {
    const target = path.join(dir, 'app.asar.unpacked', file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, contents);
  };
  const engineFile = (target: string, name = 'libggml-base.so') =>
    `node_modules/@node-llama-cpp/${target}/bins/${target}/${name}`;
  const amxFile = engineFile('linux-x64', 'libggml-cpu-sapphirerapids.so');

  it.each([
    ['linux-x64', 62],
    ['linux-arm64', 183],
  ])('passes a %s package that has the library', (target, machine) => {
    pack('build/qortino-memory.node', elf(machine, NAMES));
    pack(engineFile(target), elf(machine, NAMES));
    if (target === 'linux-x64') pack(amxFile, elf(machine, NAMES));
    expect(() => verifyQortinoMemory(dir)).not.toThrow();
  });

  it('stops a package without the library, or with an unusable one', () => {
    pack(engineFile('linux-x64'), elf(62, NAMES));
    expect(() => verifyQortinoMemory(dir)).toThrow('memory library is missing');
    pack('build/qortino-memory.node', Buffer.alloc(0));
    expect(() => verifyQortinoMemory(dir)).toThrow('not usable');
  });

  it('stops a package whose library is for another processor', () => {
    pack('build/qortino-memory.node', elf(183, NAMES));
    pack(engineFile('linux-x64'), elf(62, NAMES));
    expect(() => verifyQortinoMemory(dir)).toThrow(
      'engine for linux-arm64 is missing'
    );
  });

  it('stops a package whose engine takes its memory another way', () => {
    pack('build/qortino-memory.node', elf(62, NAMES));
    pack(engineFile('linux-x64'), elf(62, 'ggml_new_malloc'));
    pack(amxFile, elf(62, NAMES));
    expect(() => verifyQortinoMemory(dir)).toThrow(
      'update native/qortino-memory'
    );

    pack(engineFile('linux-x64'), elf(62, NAMES));
    pack(amxFile, elf(62, 'another_amx_buffer'));
    expect(() => verifyQortinoMemory(dir)).toThrow(
      'update native/qortino-memory'
    );
  });
});
