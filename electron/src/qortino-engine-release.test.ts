/**
 * Qortino's engine for Windows: what a package takes it from, when it stops
 * instead, and the parts of the build script that need no compiler.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeEngineFolder } from '../../src/test/qortinoEngineFolder';
import {
  changed,
  CHANGES,
  launcherSource,
  libraryFolders,
  nodeFunctions,
  nodeFunctionsSource,
  usesAvx,
} from '../scripts/build-qortino-engine.mjs';
import {
  currentEngine,
  ENGINES,
  engineRecipe,
  requireEngine,
} from '../scripts/qortino-engine-release.mjs';

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qortino engine '));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("a folder with Qortino's engine for Windows", () => {
  it('goes into a package when it was built from this source', () => {
    makeEngineFolder(dir);
    expect(requireEngine(dir).recipe).toBe(engineRecipe());
  });

  it.each<[string, () => void]>([
    ['nothing in it', () => fs.rmSync(dir, { recursive: true })],
    [
      'an engine of an older script',
      () => makeEngineFolder(dir, { recipe: 'older' }),
    ],
    [
      'only the engine for the processor',
      () => makeEngineFolder(dir, { engines: ['win-x64'] }),
    ],
    [
      'a file missing',
      () => fs.rmSync(path.join(dir, 'win-x64-vulkan/ggml-vulkan.dll')),
    ],
    [
      'a file of another build',
      () => fs.writeFileSync(path.join(dir, 'win-x64/ggml-base.dll'), 'other'),
    ],
    [
      'a file left over from an older one',
      () => fs.writeFileSync(path.join(dir, 'win-x64/llama.v0.8.0.dll'), ''),
    ],
  ])('stops a package with %s, and says what to do', (_, spoil) => {
    makeEngineFolder(dir);
    spoil();
    expect(currentEngine(dir)).toBeNull();
    expect(() => requireEngine(dir)).toThrow(
      /qortino-engine-win-x64 artifact[^]*build:qortino-engine/
    );
  });
});

describe.each([
  'electron-builder.config.win.json',
  'electron-builder.config.json',
])('the settings of a Windows package, %s', (name) => {
  const { files, win } = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, '..', name), 'utf8')
  );

  it("take Hub's engines and leave the ready-made ones out", () => {
    expect(files).toContain('!node_modules/@node-llama-cpp/win-*/bins/**');
    // Folders only: with a plain pattern among them, electron-builder would
    // put all of electron/ into the package.
    expect(win.files.map(({ from }) => from)).toEqual([
      ...ENGINES.map((engine) => `resources/qortino-engine/win-x64/${engine}`),
      'resources/qortino-engine/win-x64',
    ]);
  });
});

describe("the build script's own parts", () => {
  const modules = path.resolve(__dirname, '..', 'node_modules');
  // Not where only the renderer's packages are installed.
  const withSource = it.runIf(
    fs.existsSync(path.join(modules, 'node-llama-cpp'))
  );

  withSource('changes the source that node-llama-cpp has now', () => {
    const source = fs.readFileSync(
      path.join(modules, 'node-llama-cpp/llama/CMakeLists.txt'),
      'utf8'
    );
    const [theirs, ours] = CHANGES['CMakeLists.txt'];
    expect(theirs).toContain('set(GGML_BACKEND_DL OFF)');
    const text = changed(source, 'CMakeLists.txt');
    expect(text).toContain(ours);
    expect(text).not.toContain(theirs);
    expect(() => changed(text, 'CMakeLists.txt')).toThrow('CMakeLists.txt');
  });

  withSource("looks up each of Node's functions, as its jumps do", () => {
    const names = nodeFunctions(
      fs.readFileSync(
        path.join(modules, 'node-api-headers/def/node_api.def'),
        'utf8'
      )
    );
    expect(names).toContain('napi_create_function');
    expect(names.every((name) => /^(?:napi|node)_\w+$/.test(name))).toBe(true);
    const source = nodeFunctionsSource(names);
    const list = [...source.matchAll(/^ {2}"(\w+)",$/gm)].map(
      ([, name]) => name
    );
    const jumps = [...source.matchAll(/^JUMP\("(\w+)", (\d+)\);$/gm)];
    expect(list).toEqual(names);
    expect(jumps.map(([, name]) => name)).toEqual(names);
    expect(jumps.map(([, , offset]) => Number(offset) / 8)).toEqual([
      ...names.keys(),
    ]);
  });

  it.runIf(process.platform !== 'win32')(
    'gives clang what calculates on the processor, and GCC all else',
    () => {
      const launcher = path.join(dir, 'compile');
      fs.writeFileSync(launcher, launcherSource('echo clang'));
      // As CMake calls it: GCC, which is "echo" here, then the words for it.
      const compile = (file: string) =>
        execFileSync(
          'sh',
          [launcher, 'echo', '-DTEXT="a b"', '-c', `/work/${file}`],
          { encoding: 'utf8' }
        ).trim();
      const processor = 'llama.cpp/ggml/src/ggml-cpu/arch/x86/repack.cpp';
      expect(compile(processor)).toBe(
        `clang -DTEXT="a b" -c /work/${processor}`
      );
      expect(compile('llama.cpp/ggml/src/ggml.c')).toBe(
        '-DTEXT="a b" -c /work/llama.cpp/ggml/src/ggml.c'
      );
    }
  );

  it("gives clang GCC's own C++ library", () => {
    const posix = '/usr/lib/gcc/x86_64-w64-mingw32/13-posix/include';
    const said = [
      'Thread model: posix',
      'ignoring nonexistent directory "/usr/lib/gcc/x86_64-w64-mingw32/c++"',
      '#include "..." search starts here:',
      '#include <...> search starts here:',
      ` ${posix}/c++`,
      ` ${posix}/c++/x86_64-w64-mingw32`,
      ` ${posix}/c++/backward`,
      ` ${posix}`,
      ' /usr/x86_64-w64-mingw32/include',
      'End of search list.',
    ].join('\n');
    expect(libraryFolders(said)).toEqual([
      `${posix}/c++`,
      `${posix}/c++/x86_64-w64-mingw32`,
      `${posix}/c++/backward`,
    ]);
  });

  it('knows an instruction of AVX', () => {
    expect(usesAvx('  1a:\tvmovdqu 0x20(%rsp),%ymm3')).toBe(true);
    expect(usesAvx('  1a:\tvaddps %zmm1,%zmm2,%zmm3')).toBe(true);
    expect(usesAvx('  1a:\tmovaps %xmm1,0x20(%rsp)')).toBe(false);
  });
});
