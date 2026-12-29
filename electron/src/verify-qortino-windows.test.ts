import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AT_ONCE,
  ONCE_CALLED,
  windowsLibrary,
} from '../../src/test/windowsLibrary';
import {
  neededLibraries,
  verifyQortinoWindows,
} from '../scripts/verify-qortino-windows.cjs';

let dir: string;

const write = (file: string, contents: Buffer) => {
  const target = path.join(dir, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, contents);
  return target;
};
const npmPackage = (name: string, file: string) =>
  `package/app.asar.unpacked/node_modules/@node-llama-cpp/${name}/${file}`;
const engine = (name: string, file: string) =>
  npmPackage(name, `bins/${name}/${file}`);
const verify = () => verifyQortinoWindows(path.join(dir, 'package'));

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qortino engine '));
  for (const name of ['win-x64', 'win-x64-vulkan']) {
    write(
      engine(name, 'llama-addon.node'),
      windowsLibrary(['KERNEL32.dll', 'msvcrt.dll', 'GGML-base.dll'])
    );
    write(
      engine(name, 'ggml-base.dll'),
      windowsLibrary(['KERNEL32.dll', 'api-ms-win-crt-heap-l1-1-0.dll'])
    );
    write(npmPackage(name, 'package.json'), Buffer.from('{}'));
    write(npmPackage(name, 'dist/index.js'), Buffer.from(''));
  }
  write(
    engine('win-x64-vulkan', 'ggml-vulkan.dll'),
    windowsLibrary(['vulkan-1.dll', 'ggml-base.dll'])
  );
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("Qortino's engine in a Windows package", () => {
  it('passes with what Windows has, its own files and the graphics driver', () => {
    expect(verify).not.toThrow();
  });

  it.each([
    ['win-x64', 'MSVCP140.dll', AT_ONCE],
    ['win-x64-vulkan', 'VCRUNTIME140_1.dll', AT_ONCE],
    ['win-x64', 'VCOMP140.DLL', ONCE_CALLED],
    // Only a graphics card's driver brings it, for the other engine.
    ['win-x64', 'vulkan-1.dll', AT_ONCE],
    ['win-x64', 'libstdc++-6.dll', AT_ONCE],
  ])('stops a package whose %s needs %s', (name, library, when) => {
    write(
      engine(name, 'ggml-cpu-new.dll'),
      windowsLibrary([library], { when })
    );
    expect(verify).toThrow(`ggml-cpu-new.dll needs ${library.toLowerCase()} (`);
  });

  it('looks at what Node loads too, not only at what that needs', () => {
    write(
      engine('win-x64', 'llama-addon.node'),
      windowsLibrary(['VCRUNTIME140.dll'])
    );
    expect(verify).toThrow('llama-addon.node needs vcruntime140.dll');
  });

  it.each([
    ['the engine for the processor', engine('win-x64', 'llama-addon.node')],
    ['the one for cards', engine('win-x64-vulkan', 'llama-addon.node')],
    // npm leaves out what it can't fetch, and node-llama-cpp then finds none.
    ['the npm package around it', npmPackage('win-x64', 'package.json')],
    ["that package's code", npmPackage('win-x64-vulkan', 'dist/index.js')],
  ])('stops a package without %s', (_, file) => {
    fs.rmSync(path.join(dir, file));
    expect(verify).toThrow(
      `engine for Windows is missing: ${path.join(dir, file)}`
    );
  });

  it('refuses a file cut short, or for another processor', () => {
    const whole = windowsLibrary(['KERNEL32.dll']);
    expect(neededLibraries(write('whole.dll', whole))).toEqual([
      'kernel32.dll',
    ]);
    expect(neededLibraries(write('none.dll', windowsLibrary([])))).toEqual([]);
    for (const broken of [
      whole.subarray(0, 0x300),
      Buffer.alloc(0),
      windowsLibrary(['KERNEL32.dll'], { machine: 0xaa64 }),
    ]) {
      expect(() => neededLibraries(write('broken.dll', broken))).toThrow(
        'Not a whole Windows x64 library'
      );
    }
  });
});
