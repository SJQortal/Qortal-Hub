/**
 * Which engine for Qortino a Windows package gets. The real packaging runs on
 * a tiny app here: run-electron-package.mjs in a copy of the scripts folder,
 * with npm and electron-builder as stubs that only write down how they were
 * called, and electron-builder itself with the settings of the real packages.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeEngineFolder } from '../../src/test/qortinoEngineFolder';
import { recipeOf } from '../scripts/ffmpeg-release.mjs';
import { ENGINES, sha256 } from '../scripts/qortino-engine-release.mjs';

const require = createRequire(import.meta.url);
const { listPackage, statFile } = require('@electron/asar');

const electronRoot = path.resolve(__dirname, '..');
const builder = path.join(electronRoot, 'node_modules/electron-builder/cli.js');

let root: string;

const write = (file: string, contents: string) => {
  const target = path.join(root, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, contents);
  return target;
};

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'qortino package '));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

/** Stubs that stand in for npm and electron-builder on Windows. */
describe.runIf(process.platform === 'linux')(
  "electron:make-win and Qortino's engine",
  () => {
    let calls: string;

    beforeEach(() => {
      const scripts = path.join(root, 'electron/scripts');
      fs.mkdirSync(scripts, { recursive: true });
      for (const name of [
        'scripts/run-electron-package.mjs',
        'scripts/ffmpeg-release.mjs',
        'scripts/build-ffmpeg.mjs',
        'scripts/qortino-engine-release.mjs',
        'scripts/build-qortino-engine.mjs',
        'package-lock.json',
      ]) {
        fs.copyFileSync(
          path.join(electronRoot, name),
          path.join(root, 'electron', name)
        );
      }
      const ffmpeg = 'electron/resources/ffmpeg/win-x64';
      write(
        `${ffmpeg}/BUILD_INFO.json`,
        JSON.stringify({
          target: 'win-x64',
          recipe: recipeOf(
            fs.readFileSync(path.join(scripts, 'build-ffmpeg.mjs'), 'utf8')
          ),
          sources: { svtav1: {}, opus: {}, dav1d: {} },
        })
      );
      write(`${ffmpeg}/ffmpeg.exe`, '');
      write(`${ffmpeg}/ffprobe.exe`, '');
      calls = path.join(root, 'calls.log');
      for (const name of ['npm.cmd', 'electron-builder.cmd']) {
        const stub = write(
          `bin/${name}`,
          `#!/bin/sh\necho "${name} $*" >> "${calls}"\n`
        );
        fs.chmodSync(stub, 0o755);
      }
      write(
        'windows.mjs',
        "Object.defineProperty(process, 'platform', { value: 'win32' });"
      );
    });

    const make = () => {
      const { status, stderr } = spawnSync(
        process.execPath,
        [
          '--import',
          pathToFileURL(path.join(root, 'windows.mjs')).href,
          path.join(root, 'electron/scripts/run-electron-package.mjs'),
          'win',
        ],
        {
          cwd: path.join(root, 'electron'),
          encoding: 'utf8',
          env: {
            ...process.env,
            comspec: '/bin/sh',
            PATH: `${path.join(root, 'bin')}:${process.env.PATH}`,
            QORTAL_SKIP_FFMPEG: '',
          },
        }
      );
      return {
        status,
        stderr,
        calls: fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8') : '',
      };
    };

    it('stops before anything is built when the engine is not there', () => {
      const made = make();
      expect(made.status).toBe(1);
      expect(made.stderr).toContain('npm run build:qortino-engine');
      expect(made.calls).toBe('');
    });

    it('packages the one that was built from this source', () => {
      makeEngineFolder(
        path.join(root, 'electron/resources/qortino-engine/win-x64')
      );
      const made = make();
      expect(made.status, made.stderr).toBe(0);
      expect(made.calls).toMatch(/^npm\.cmd run build\n/);
      expect(made.calls).toContain('electron-builder.config.win.json');
    });

    const anotherPackage = (name: string) => {
      const lock = path.join(root, 'electron/package-lock.json');
      const { packages } = JSON.parse(fs.readFileSync(lock, 'utf8'));
      packages[`node_modules/${name}`].integrity = 'sha512-newer';
      fs.writeFileSync(lock, JSON.stringify({ packages }));
    };
    it.each<[string, () => void]>([
      [
        'the build script',
        () =>
          fs.appendFileSync(
            path.join(root, 'electron/scripts/build-qortino-engine.mjs'),
            '// newer'
          ),
      ],
      ['node-llama-cpp', () => anotherPackage('node-llama-cpp')],
      ['node-addon-api', () => anotherPackage('node-addon-api')],
      ['node-api-headers', () => anotherPackage('node-api-headers')],
    ])('asks for a new one when %s is another one since', (_, change) => {
      makeEngineFolder(
        path.join(root, 'electron/resources/qortino-engine/win-x64')
      );
      change();
      const made = make();
      expect(made.status).toBe(1);
      expect(made.stderr).toContain('npm run build:qortino-engine');
      expect(made.calls).toBe('');
    });
  }
);

const canPack = describe.runIf(fs.existsSync(builder));
canPack('a package for Windows', { timeout: 60_000 }, () => {
  const modules = 'node_modules/@node-llama-cpp';
  const ours = () => path.join(root, 'resources/qortino-engine/win-x64');

  const APP = [
    'build/main.js',
    'build/foreign-wallet-engine.cjs',
    'build/src/foreign-wallet-signer.js',
  ];
  /** As in electron/, where nothing of it is meant for a package. */
  const OTHERS = [
    '.env',
    'native/memory.c',
    'scripts/build.mjs',
    'src/index.ts',
  ];

  /** A tiny app with the ready-made engine, and the settings of a package. */
  const pack = (config: string) => {
    write(
      'package.json',
      JSON.stringify({
        name: 'tiny',
        version: '1.0.0',
        description: 'tiny',
        author: 'tiny',
        main: 'build/main.js',
        dependencies: Object.fromEntries(
          ENGINES.map((engine) => [`@node-llama-cpp/${engine}`, '1.0.0'])
        ),
      })
    );
    for (const file of [...APP, ...OTHERS]) write(file, '// tiny');
    write('electron-dist/electron.exe', '');
    for (const engine of ENGINES) {
      write(
        `${modules}/${engine}/package.json`,
        JSON.stringify({ name: `@node-llama-cpp/${engine}`, version: '1.0.0' })
      );
      write(`${modules}/${engine}/dist/index.js`, '');
      for (const file of ['llama-addon.node', 'theirs.dll']) {
        write(`${modules}/${engine}/bins/${engine}/${file}`, 'ready-made');
      }
    }
    const { afterPack, ...settings } = JSON.parse(
      fs.readFileSync(path.join(electronRoot, config), 'utf8')
    );
    write(
      'tiny.json',
      JSON.stringify({
        ...settings,
        afterPack: path.join(electronRoot, afterPack),
        directories: { ...settings.directories, output: 'dist' },
        disableAsarIntegrity: true,
        electronDist: 'electron-dist',
        electronVersion: '1.0.0',
        extraResources: [],
        npmRebuild: false,
        publish: null,
        win: {
          ...settings.win,
          icon: null,
          signAndEditExecutable: false,
          target: ['dir'],
        },
      })
    );
    const { status, stderr, stdout } = spawnSync(
      process.execPath,
      [builder, 'build', '--win', '--x64', '-c', 'tiny.json'],
      {
        cwd: root,
        encoding: 'utf8',
        // Nothing may be fetched.
        env: {
          ...process.env,
          ELECTRON_BUILDER_BINARIES_MIRROR: 'http://127.0.0.1:9/',
          ELECTRON_MIRROR: 'http://127.0.0.1:9/',
          npm_config_registry: 'http://127.0.0.1:9/',
        },
      }
    );
    return { status, said: `${stdout}${stderr}` };
  };

  it.each(['electron-builder.config.win.json', 'electron-builder.config.json'])(
    "has our engine, and nothing of the ready-made one's (%s)",
    (config) => {
      const files = makeEngineFolder(ours());
      const { said, status } = pack(config);
      expect(status, said).toBe(0);
      const archive = path.join(root, 'dist/win-unpacked/resources/app.asar');
      /** Where each of our files goes, beside the archive. */
      const places = Object.entries({
        ...files,
        'BUILD_INFO.json': sha256(path.join(ours(), 'BUILD_INFO.json')),
      }).map(([name, hash]) => {
        const [engine, file] = name.split('/');
        const place = file
          ? `${engine}/bins/${engine}/${file}`
          : `win-x64/licenses/${name}`;
        return [`${modules}/${place}`, hash];
      });
      for (const [place, hash] of places) {
        expect(sha256(path.join(`${archive}.unpacked`, place))).toBe(hash);
      }
      const packed = listPackage(archive, { isPack: false })
        .map((name: string) => name.slice(1))
        .filter((name: string) => !('files' in statFile(archive, name)))
        .map((name: string) => name.replaceAll('\\', '/'))
        .sort();
      expect(packed).toEqual(
        [
          'package.json',
          ...APP,
          ...ENGINES.flatMap((engine) => [
            `${modules}/${engine}/package.json`,
            `${modules}/${engine}/dist/index.js`,
          ]),
          ...places.map(([place]) => place),
        ].sort()
      );
    }
  );

  it.each<[string, () => unknown, string]>([
    ['is not there', () => undefined, 'engine for Windows is missing'],
    [
      "needs Microsoft's runtime",
      () => makeEngineFolder(ours(), { needs: ['MSVCP140.dll'] }),
      'ggml-base.dll needs msvcp140.dll',
    ],
  ])('is not made when the engine %s', (_, prepare, reason) => {
    prepare();
    const { said, status } = pack('electron-builder.config.win.json');
    expect(status).not.toBe(0);
    expect(said).toContain(reason);
  });
});
