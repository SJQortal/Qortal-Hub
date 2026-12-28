import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  addMsvcRuntime,
  findMsvcRuntime,
  neededLibraries,
  verifyQortinoWindowsEngine,
} from '../scripts/qortino-msvc-runtime.cjs';

const RUNTIME = ['msvcp140.dll', 'vcruntime140.dll', 'vcruntime140_1.dll'];

/** A Windows library with nothing in it but the names of what it needs. */
function windowsLibrary(needs: string[], machine = 0x8664): Buffer {
  const file = Buffer.alloc(0x1000);
  const pe = 0x80;
  const optional = pe + 24;
  const section = optional + 240;
  file.write('MZ', 'latin1');
  file.writeUInt32LE(pe, 60);
  file.write('PE\0\0', pe, 'latin1');
  file.writeUInt16LE(machine, pe + 4);
  file.writeUInt16LE(1, pe + 6);
  file.writeUInt16LE(240, pe + 20);
  // One section: at 0x5000 once loaded, at 0x400 in the file.
  file.writeUInt32LE(0xc00, section + 8);
  file.writeUInt32LE(0x5000, section + 12);
  file.writeUInt32LE(0xc00, section + 16);
  file.writeUInt32LE(0x400, section + 20);
  if (needs.length > 0) file.writeUInt32LE(0x5000, optional + 120);
  let name = 0x400 + 20 * (needs.length + 1);
  needs.forEach((library, index) => {
    file.writeUInt32LE(name - 0x400 + 0x5000, 0x400 + index * 20 + 12);
    file.write(`${library}\0`, name, 'latin1');
    name += library.length + 1;
  });
  return file;
}

let dir: string;

const write = (file: string, contents: Buffer | string) => {
  const target = path.join(dir, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, contents);
  return target;
};
const engine = (name: string, file: string) =>
  `package/app.asar.unpacked/node_modules/@node-llama-cpp/${name}/bins/${name}/${file}`;
const packageDir = () => path.join(dir, 'package');

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qortino runtime '));
  for (const name of ['win-x64', 'win-x64-vulkan']) {
    write(
      engine(name, 'llama-addon.node'),
      windowsLibrary(['KERNEL32.dll', 'ggml-base.dll', 'MSVCP140.dll'])
    );
    write(
      engine(name, 'ggml-base.dll'),
      windowsLibrary([
        'api-ms-win-crt-heap-l1-1-0.dll',
        'VCRUNTIME140.dll',
        'VCRUNTIME140_1.dll',
      ])
    );
  }
  for (const name of RUNTIME) {
    write(`runtime/${name}`, windowsLibrary(['KERNEL32.dll']));
  }
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("the Windows package's C++ runtime", () => {
  const env = () => ({ QORTAL_MSVC_RUNTIME_DIR: path.join(dir, 'runtime') });

  it('goes beside each engine, where Windows looks first', () => {
    expect(() => verifyQortinoWindowsEngine(packageDir())).toThrow(
      /can't start without .*140/
    );
    addMsvcRuntime(packageDir(), { env: env() });
    for (const name of ['win-x64', 'win-x64-vulkan']) {
      for (const file of RUNTIME) {
        expect(fs.existsSync(path.join(dir, engine(name, file)))).toBe(true);
      }
    }
    expect(() => verifyQortinoWindowsEngine(packageDir())).not.toThrow();
  });

  it('stops a package whose engine needs yet another library', () => {
    write(
      engine('win-x64', 'ggml-cpu-new.dll'),
      windowsLibrary(['VCOMP140.DLL'])
    );
    expect(() => addMsvcRuntime(packageDir(), { env: env() })).toThrow(
      "can't start without vcomp140.dll"
    );
  });

  it('stops a package without the engine', () => {
    fs.rmSync(
      path.join(
        packageDir(),
        'app.asar.unpacked/node_modules/@node-llama-cpp/win-x64'
      ),
      { recursive: true }
    );
    expect(() => addMsvcRuntime(packageDir(), { env: env() })).toThrow(
      'engine for Windows is missing'
    );
  });

  it('stops a build that does not have the files, and says what to do', () => {
    fs.rmSync(path.join(dir, 'runtime/msvcp140.dll'));
    expect(() => addMsvcRuntime(packageDir(), { env: env() })).toThrow(
      /needs msvcp140\.dll .*Visual Studio Build Tools/
    );
    expect(() => findMsvcRuntime({ env: {} })).toThrow(
      'needs msvcp140.dll, vcruntime140.dll, vcruntime140_1.dll'
    );
  });

  it("takes the newest files of the computer's Visual Studio", () => {
    const old = write(
      'VC/Redist/MSVC/14.9.1/x64/Microsoft.VC143.CRT/msvcp140.dll',
      ''
    );
    const newest = path.dirname(
      write('VC/Redist/MSVC/14.44.3/x64/Microsoft.VC143.CRT/msvcp140.dll', '')
    );
    for (const name of RUNTIME) fs.writeFileSync(path.join(newest, name), '');
    const run = vi.fn(
      () => `${old}\r\n${path.join(newest, 'msvcp140.dll')}\r\n`
    );
    expect(findMsvcRuntime({ env: { 'ProgramFiles(x86)': dir }, run })).toBe(
      newest
    );
    expect(run).toHaveBeenCalledWith(
      expect.stringContaining('vswhere.exe'),
      expect.arrayContaining(['-products', '*'])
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
      windowsLibrary(['KERNEL32.dll'], 0xaa64),
    ]) {
      expect(() => neededLibraries(write('broken.dll', broken))).toThrow(
        'Not a whole Windows x64 library'
      );
    }
  });
});
