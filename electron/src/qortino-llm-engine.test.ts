import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  engineFailure,
  errorDetail,
  hasProcessorEngine,
} from './qortino-llm-engine';

const NOT_FOUND = new Error('NoBinaryFoundError');

describe("why Qortino's engine does not start", () => {
  let folder: string;
  let buildDir: string;
  let engineDir: string;
  let system32: string;
  let platform: PropertyDescriptor;
  let arch: PropertyDescriptor;
  const on = (system: string, processor: string) => {
    Object.defineProperty(process, 'platform', { ...platform, value: system });
    Object.defineProperty(process, 'arch', { ...arch, value: processor });
  };
  const put = (dir: string, ...names: string[]) => {
    for (const name of names) fs.writeFileSync(path.join(dir, name), '');
  };

  beforeEach(() => {
    platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    arch = Object.getOwnPropertyDescriptor(process, 'arch')!;
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'qortino-engine-'));
    // As in a finished Hub: the engine lies beside the archive, not in it.
    buildDir = path.join(folder, 'app.asar', 'build');
    engineDir = path.join(
      folder,
      'app.asar.unpacked/node_modules/@node-llama-cpp/win-x64/bins/win-x64'
    );
    system32 = path.join(folder, 'Windows', 'System32');
    fs.mkdirSync(engineDir, { recursive: true });
    fs.mkdirSync(system32, { recursive: true });
    vi.stubEnv('SystemRoot', path.join(folder, 'Windows'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    Object.defineProperty(process, 'platform', platform);
    Object.defineProperty(process, 'arch', arch);
    fs.rmSync(folder, { recursive: true, force: true });
  });

  it("names Microsoft's package when Windows lacks one file of it", () => {
    on('win32', 'x64');
    put(system32, 'msvcp140.dll', 'vcruntime140.dll');
    expect(engineFailure(NOT_FOUND, buildDir)).toEqual({
      reason: 'windows_runtime',
    });
  });

  it.each([
    ['in Windows', () => system32],
    ['beside the engine', () => engineDir],
  ])('looks further when the package is there, %s', (_, where) => {
    on('win32', 'x64');
    put(where(), 'msvcp140.dll', 'vcruntime140.dll', 'vcruntime140_1.dll');
    const dlopen = vi.spyOn(process, 'dlopen').mockImplementation(() => {
      throw new Error('The specified procedure could not be found.\r\nmore');
    });
    expect(engineFailure(NOT_FOUND, buildDir)).toEqual({
      reason: 'no_engine',
      detail: 'The specified procedure could not be found.',
    });
    expect(dlopen.mock.calls[0][1]).toBe(
      path.join(engineDir, 'llama-addon.node')
    );
  });

  it('gives what was said when the engine does open by itself', () => {
    on('linux', 'x64');
    vi.spyOn(process, 'dlopen').mockImplementation(() => undefined);
    expect(engineFailure(NOT_FOUND, buildDir)).toEqual({
      reason: 'no_engine',
      detail: 'NoBinaryFoundError',
    });
  });

  it('names a system there is no engine for', () => {
    on('win32', 'arm64');
    expect(engineFailure(NOT_FOUND, buildDir)).toEqual({
      reason: 'no_engine',
      detail: 'win32 arm64',
    });
  });

  it('knows that Apple chips have one engine for both', () => {
    on('darwin', 'arm64');
    expect(hasProcessorEngine()).toBe(false);
    on('darwin', 'x64');
    expect(hasProcessorEngine()).toBe(true);
  });

  it('keeps an error short and without the name of the user', () => {
    expect(errorDetail(`${os.homedir()}/hub: no\nand more`)).toBe('~/hub: no');
    expect(errorDetail('x'.repeat(1000))).toHaveLength(300);
    // Also where the home folder is written in another way.
    expect(errorDetail('C:\\Users\\OPENED~1\\hub.node: 193')).toBe(
      'C:\\Users\\…\\hub.node: 193'
    );
  });
});
