/**
 * Qortino's model process with the engine Hub ships for this system, on the
 * tiny model Hub tries a computer out with. It starts a real engine, so it
 * runs only when asked to (QORTINO_ENGINE_TEST=1): the workflow "Qortino
 * engine for releases" does so on Windows, with the engine it has built.
 * The graphics card is SwiftShader, the one in software that comes with
 * Electron: enough to see whether the engine finds a card, but not to calculate
 * on it.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { tinyModel } from './qortino-llm-tiny-model';

/** Electron's side of the process: hands it one call, and prints the reply. */
const RUN = `
const { EventEmitter } = require('node:events');
const port = (process.parentPort = new EventEmitter());
port.postMessage = (message) => {
  if (message.type !== 'reply') return;
  process.stdout.write('@@' + JSON.stringify(message) + '\\n');
  process.exit(0);
};
require('./build/src/qortino-llm-worker.js');
port.emit('message', { data: JSON.parse(process.env.CALL) });
`;

const electronDist = path.resolve(__dirname, '../node_modules/electron/dist');
const searchPath = process.platform === 'win32' ? 'PATH' : 'LD_LIBRARY_PATH';
const driver = path.join(electronDist, 'vk_swiftshader_icd.json');
const SOFTWARE_CARD = {
  // An engine takes a card in software only when it is asked for by number.
  GGML_VK_VISIBLE_DEVICES: '0',
  VK_DRIVER_FILES: driver,
  VK_ICD_FILENAMES: driver,
  // Vulkan's own library, as beside Hub's program.
  [searchPath]: `${electronDist}${path.delimiter}${process.env[searchPath] ?? ''}`,
};

describe.runIf(process.env.QORTINO_ENGINE_TEST)(
  "Qortino's engine on this system",
  () => {
    let dir: string;
    let model: string;

    beforeAll(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qortino engine '));
      fs.mkdirSync(path.join(dir, 'build/src'), { recursive: true });
      for (const name of ['worker', 'engine', 'memory', 'protocol']) {
        const source = path.join(__dirname, `qortino-llm-${name}.ts`);
        fs.writeFileSync(
          path.join(dir, `build/src/qortino-llm-${name}.js`),
          ts.transpileModule(fs.readFileSync(source, 'utf8'), {
            compilerOptions: {
              esModuleInterop: true,
              module: ts.ModuleKind.CommonJS,
              target: ts.ScriptTarget.ES2022,
            },
          }).outputText
        );
      }
      fs.symlinkSync(
        path.resolve(__dirname, '../node_modules'),
        path.join(dir, 'node_modules'),
        'junction'
      );
      fs.writeFileSync(path.join(dir, 'run.cjs'), RUN);
      model = path.join(dir, 'tiny.gguf');
      fs.writeFileSync(model, tinyModel());
    });

    afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

    const call = (args: object) => {
      const { status, stderr, stdout } = spawnSync(
        process.execPath,
        ['run.cjs'],
        {
          cwd: dir,
          encoding: 'utf8',
          env: {
            ...process.env,
            ...SOFTWARE_CARD,
            CALL: JSON.stringify({ id: 'q', op: 'check', args }),
          },
        }
      );
      expect(status, stderr).toBe(0);
      const reply = stdout.split('\n').find((line) => line.startsWith('@@'));
      return JSON.parse(reply.slice(2));
    };

    it('calculates on the processor', () => {
      const { error, result } = call({ path: model, gpu: false });
      expect(error).toBeUndefined();
      expect(result).toMatchObject({ gpu: false, gpuLayers: 0 });
    });

    it('sees a graphics card, and goes on without one that fails', () => {
      const { error, result } = call({ path: model });
      expect(error).toBeUndefined();
      // It would be 'no_card' without the engine for graphics cards.
      expect(result).toMatchObject({ gpu: false, offCard: 'failed' });
    });

    it('says what is wrong with a damaged model', () => {
      const damaged = path.join(dir, 'damaged.gguf');
      fs.writeFileSync(damaged, tinyModel().subarray(0, 2000));
      expect(call({ path: damaged, gpu: false }).error).toMatch(
        /^qortino_load_failed:bad_file:/
      );
    });
  }
);
