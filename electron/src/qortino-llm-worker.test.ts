import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/** Stands in for node-llama-cpp: a computer and a model of the given kind. */
const ENGINE = `
const pc = JSON.parse(process.env.PC);
export const LlamaLogLevel = { error: 'error' };
export class LlamaChat {}
export class InsufficientMemoryError extends Error {}
export class NoBinaryFoundError extends Error {}
// What the engine failed to open can be let go of only until it is garbage
// collected: whoever does so later waits forever.
const leftover = (owner) => setImmediate(() => (owner.stuck = true));
const letGo = (owner) => (owner.stuck ? new Promise(() => {}) : undefined);
const engine = (gpu, own = {}) => ({
  gpu: gpu === false || !pc.driver ? false : 'vulkan',
  getVramState: async () => ({ total: pc.vram }),
  dispose: async () => letGo(own),
  loadModel: async ({ modelPath, gpuLayers }) => {
    globalThis.tries += 1;
    const onCard = gpu !== false && pc.driver && gpuLayers !== 0;
    if (globalThis.held) throw new Error('The last try is still in memory');
    if ((onCard ? pc.cardFails : pc.processorFails) || modelPath === 'big') {
      if (pc.refuses) globalThis.refused = pc.refuses;
      leftover(own);
      throw new Error('Failed to load model');
    }
    const model = {};
    // What the engine takes by itself, and with room kept for fit tokens.
    const fit = onCard ? gpuLayers?.fitContext.contextSize : undefined;
    if (fit && pc.fitLayers === undefined) {
      throw new InsufficientMemoryError('Not enough VRAM');
    }
    globalThis.held = true;
    return {
      gpuLayers: onCard ? (fit ? pc.fitLayers : pc.layers) : 0,
      fileInsights: { totalLayers: 37 },
      dispose: async () => {
        await letGo(model);
        globalThis.held = false;
      },
      createContext: async ({ contextSize }) => {
        const most = onCard ? (fit ?? pc.cardWindow) : pc.processorWindow;
        if (contextSize > (most ?? Infinity)) {
          const error = onCard ? pc.driverError : pc.processorError;
          if (error) {
            leftover(model);
            throw new Error(error);
          }
          throw new InsufficientMemoryError(contextSize + ' is too large');
        }
        return {
          contextSize,
          getSequence: () => ({ contextSize }),
          dispose: async () => {},
        };
      },
    };
  },
});
export const getLlama = async ({ gpu }) => {
  if (gpu === false && pc.onlyCardEngine) throw new NoBinaryFoundError('none');
  return engine(gpu);
};
`;

/** Runs the model process as Electron does, for calls one after another. */
const RUN = `
const { EventEmitter } = require('node:events');
Object.defineProperty(process, 'platform', { value: 'linux' });
process.dlopen = (library) => {
  library.exports.refusedBlock = () => {
    const { refused } = globalThis;
    globalThis.refused = undefined;
    return refused;
  };
};
globalThis.refused = [9, 9];
globalThis.tries = 0;
const port = (process.parentPort = new EventEmitter());
const calls = JSON.parse(process.env.CALLS);
const next = () => {
  const call = calls.shift();
  if (call) port.emit('message', { data: { id: 'q', ...call } });
};
port.postMessage = (message) => {
  if (message.type !== 'reply') return;
  const { tries } = globalThis;
  process.stdout.write(JSON.stringify({ ...message, tries }) + '\\n');
  setTimeout(next, 5);
};
require('./build/src/qortino-llm-worker.js');
next();
`;

describe("Qortino's model process", () => {
  let dir: string;

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qortino-worker-'));
    const write = (file: string, text: string) => {
      const target = path.join(dir, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, text);
    };
    for (const name of ['worker', 'memory', 'protocol']) {
      const source = path.join(__dirname, `qortino-llm-${name}.ts`);
      write(
        `build/src/qortino-llm-${name}.js`,
        ts.transpileModule(fs.readFileSync(source, 'utf8'), {
          compilerOptions: {
            esModuleInterop: true,
            module: ts.ModuleKind.CommonJS,
            target: ts.ScriptTarget.ES2022,
          },
        }).outputText
      );
    }
    write(
      'node_modules/node-llama-cpp/package.json',
      '{"type":"module","exports":"./index.js"}'
    );
    write('node_modules/node-llama-cpp/index.js', ENGINE);
    write('run.cjs', RUN);
  });

  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  /** The replies to these calls; a call that never ends has none. */
  const run = (pc: object, calls: object[]) => {
    const { stdout, stderr } = spawnSync(process.execPath, ['run.cjs'], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...process.env,
        PC: JSON.stringify({ driver: true, vram: 8e9, layers: 37, ...pc }),
        CALLS: JSON.stringify(calls),
      },
    });
    expect(stderr).toBe('');
    return stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
  };
  const load = (pc: object, args: object = {}) =>
    run(pc, [{ op: 'load', args: { path: 'm.gguf', ...args } }])[0];

  it.each([
    ['a card that takes it all', {}, 'vulkan', 37, undefined],
    ['no driver', { driver: false }, false, 0, 'no_card'],
    ['a driver without a card', { vram: 0, layers: 0 }, false, 0, 'no_card'],
    ['a full card', { layers: 0 }, false, 0, 'no_room'],
    ['a card that fails', { cardFails: true }, false, 0, 'failed'],
  ])('says what a model runs on with %s', (_, pc, gpu, gpuLayers, offCard) => {
    const { result } = load(pc);
    expect(result).toMatchObject({ loaded: true, gpu, gpuLayers });
    expect(result.offCard).toBe(offCard);
  });

  it.each([
    [
      'fewer layers when all of them leave no room for the conversation',
      { cardWindow: 1024, fitLayers: 20 },
      { gpu: 'vulkan', gpuLayers: 20 },
    ],
    [
      'the processor when the card has no room for the conversation at all',
      { cardWindow: 0 },
      { gpu: false, gpuLayers: 0, offCard: 'no_room' },
    ],
    [
      'the processor when the card runs out while it makes the conversation',
      { cardWindow: 0, driverError: 'ErrorOutOfDeviceMemory' },
      { gpu: false, gpuLayers: 0, offCard: 'failed' },
    ],
  ])('takes %s', (_, pc, placement) => {
    const { ok, result } = load(pc);
    expect(ok).toBe(true);
    const { gpu, gpuLayers, offCard } = result;
    expect({ gpu, gpuLayers, offCard }).toEqual({
      offCard: undefined,
      ...placement,
    });
  });

  it('answers with a smaller window when the processor lacks the memory', () => {
    const args = { gpu: false, nCtx: 4096 };
    expect(load({ processorWindow: 2048 }, args).ok).toBe(true);
    expect(load({ processorWindow: 1024 }, args).error).toBe(
      '2048 is too large'
    );
  });

  it.each([
    [
      'after a model that was too big',
      {},
      [{ path: 'big', gpu: false }, { path: 'm', gpu: false }, { path: 'm' }],
      [false, true, true],
    ],
    [
      'after a card and a processor that both failed',
      {},
      [{ path: 'big' }, { path: 'm' }, { path: 'm', gpu: false }],
      [false, true, true],
    ],
    [
      'after a conversation that only fit smaller',
      { processorWindow: 2048, processorError: 'Failed to create context' },
      [
        { path: 'm', gpu: false },
        { path: 'other', gpu: false },
      ],
      [true, true],
    ],
  ])('still lets go of a model %s', (_, pc, loads, ok) => {
    const calls = loads.map((args) => ({ op: 'load', args }));
    const replies = run(pc, [...calls, { op: 'unload' }]);
    expect(replies.map((reply) => reply.ok)).toEqual([...ok, true]);
  });

  // As on a Mac with an Apple chip.
  describe('with an engine that comes only for the graphics card', () => {
    const pc = { onlyCardEngine: true };

    it('still runs a model on the processor', () => {
      const { ok, result } = load(pc, { gpu: false });
      expect(ok).toBe(true);
      expect(result).toMatchObject({ gpu: false, gpuLayers: 0 });
      expect(result).not.toHaveProperty('offCard');
    });

    it.each([
      ['has no room for the conversation', { cardWindow: 0 }, 'no_room'],
      ['fails', { cardFails: true }, 'failed'],
    ])('takes the processor when the card %s', (_, more, offCard) => {
      const { ok, result } = load({ ...pc, ...more });
      expect(ok).toBe(true);
      expect(result).toMatchObject({ gpu: false, gpuLayers: 0, offCard });
    });

    it('goes back to the card once that is allowed again', () => {
      const calls = [{ gpu: false }, {}, { gpu: false }].map((args) => ({
        op: 'load',
        args: { path: 'm', ...args },
      }));
      const layers = run(pc, calls).map((reply) => reply.result?.gpuLayers);
      expect(layers).toEqual([0, 37, 0]);
    });

    it('says why a model fits nowhere, without starting over', () => {
      const tooLong = { ...pc, processorWindow: 1024 };
      const { error, tries } = load(tooLong, { gpu: false });
      expect(error).toBe('2048 is too large');
      // The whole conversation, then a smaller one.
      expect(tries).toBe(2);
    });
  });

  it('gives no reason when the card was not allowed', () => {
    const { result } = load({}, { gpu: false });
    expect(result.gpu).toBe(false);
    expect(result).not.toHaveProperty('offCard');
  });

  it('says that the memory was not enough when that is why it failed', () => {
    const pc = { cardFails: true, processorFails: true };
    expect(load({ ...pc, refuses: [300, 200] }).error).toBe(
      'qortino_load_failed:memory:300:200'
    );
    // And not when an earlier model was the one that did not fit.
    expect(load(pc).error).toBe('Failed to load model');
  });
});
