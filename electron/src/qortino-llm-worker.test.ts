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
export class InsufficientMemoryError extends Error {}
// What the engine failed to open can be let go of only until it is garbage
// collected: whoever does so later waits forever.
const leftover = (owner) => setImmediate(() => (owner.stuck = true));
const letGo = (owner) => (owner.stuck ? new Promise(() => {}) : undefined);
let started = 0;
const engine = (gpu, logger, own = {}) => ({
  gpu: gpu === false || !pc.driver ? false : 'vulkan',
  llamaCppRelease: { release: 'v1' },
  getGpuDeviceNames: async () => (pc.driver && pc.vram ? ['A card'] : []),
  getVramState: async () => ({ total: pc.vram, free: pc.vram / 2 }),
  dispose: async () => letGo(own),
  loadModel: async ({ modelPath, gpuLayers }) => {
    const onCard = gpu !== false && pc.driver && gpuLayers !== 0;
    if (pc.fileError) throw Object.assign(new Error('x.gguf'), pc.fileError);
    if (globalThis.held) throw new Error('The last try is still in memory');
    if ((onCard ? pc.cardFails : pc.processorFails) || modelPath === 'big') {
      if (pc.refuses) globalThis.refused = pc.refuses;
      leftover(own);
      // Twice, and then that it failed, as llama.cpp does.
      for (const line of [pc.says, pc.says].filter(Boolean)) {
        logger('error', line);
        logger('error', 'load_from_file_impl: failed to load model');
      }
      throw new Error('Failed to load model');
    }
    const model = {};
    // One token for each letter.
    const read = [];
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
          getSequence: () => ({
            contextSize,
            evaluate: async function* () {
              if (pc.cannotCalculate) throw new Error('No result');
              yield 1;
            },
            get nextTokenIndex() {
              return read.length;
            },
            adaptStateToTokens: async (tokens) => {
              const other = read.findIndex((token, i) => token !== tokens[i]);
              if (other >= 0) read.length = other;
            },
            evaluateWithoutGeneratingNewTokens: async (piece) => {
              read.push(...piece);
              if (pc.stopAt <= read.length) globalThis.stop();
            },
            read,
          }),
          dispose: async () => {},
        };
      },
    };
  },
});
export class LlamaChat {
  chatWrapper = {
    generateContextState: ({ chatHistory }) => {
      const text = chatHistory
        .map(({ type, text }) => type + ':' + (text ?? ''))
        .join('\\n');
      return { contextText: { tokenize: () => [...text] } };
    },
  };
  constructor({ contextSequence }) {
    this.sequence = contextSequence;
  }
  async generateResponse(history, { signal, onResponseChunk }) {
    if (signal.aborted) return { response: '' };
    const text = this.sequence.read.join('');
    onResponseChunk({ text });
    return { response: text };
  }
}
export const getLlama = async ({ gpu, logger }) => {
  if (pc.engineError || (pc.appleChip && gpu === false)) {
    throw new Error('NoBinaryFoundError');
  }
  started += 1;
  return engine(gpu, pc.appleChip && started > 1 ? () => {} : logger);
};
`;

/** Runs the model process as Electron does, for calls one after another. */
const RUN = `
const { EventEmitter } = require('node:events');
const pc = JSON.parse(process.env.PC);
const [platform, arch] = pc.appleChip ? ['darwin', 'arm64'] : ['linux', 'x64'];
Object.defineProperty(process, 'platform', { value: platform });
Object.defineProperty(process, 'arch', { value: arch });
process.dlopen = (library, file) => {
  if (pc.engineError && /llama-addon/.test(file)) {
    throw new Error(pc.engineError);
  }
  library.exports.refusedBlock = () => {
    const { refused } = globalThis;
    globalThis.refused = undefined;
    return refused;
  };
};
globalThis.refused = [9, 9];
const port = (process.parentPort = new EventEmitter());
const calls = JSON.parse(process.env.CALLS);
const next = () => {
  const call = calls.shift();
  if (call) port.emit('message', { data: { id: 'q', ...call } });
};
globalThis.stop = () => port.emit('message', { data: { id: 's', op: 'cancel' } });
port.postMessage = (message) => {
  process.stdout.write(JSON.stringify(message) + '\\n');
  if (message.type !== 'reply' || message.id === 's') return;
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
    for (const name of ['worker', 'engine', 'memory', 'protocol']) {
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

  /** All that comes back for these calls. */
  const runAll = (pc: object, calls: object[]) => {
    const { stdout, stderr } = spawnSync(process.execPath, ['run.cjs'], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...process.env,
        PC: JSON.stringify({ driver: true, vram: 8e9, layers: 37, ...pc }),
        CALLS: JSON.stringify(calls),
      },
    });
    // What the engine said is passed on to Hub's log; nothing else is there.
    expect(stderr.replace(/^\[qortino\] error: .*\n/gm, '')).toBe('');
    return stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
  };
  /** The replies to these calls; a call that never ends has none. */
  const run = (pc: object, calls: object[]) =>
    runAll(pc, calls).filter(({ type }) => type === 'reply');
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
      'qortino_load_failed:no_room'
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
    // Where the engine only writes that into its log.
    const says = 'ggml_backend_cpu_buffer: failed to allocate buffer';
    expect(load({ ...pc, says }).error).toBe('qortino_load_failed:no_room');
    // And not when an earlier model was the one that did not fit.
    expect(load(pc).error).toBe('qortino_load_failed:unexplained');
  });

  it('takes trouble with reading a file for what it is', () => {
    expect(load({ fileError: { code: 'ENOENT' } }).error).toBe(
      'qortino_load_failed:no_file'
    );
    const message = "EACCES: permission denied, open 'x.gguf'";
    expect(load({ fileError: { code: 'EACCES', message } }).error).toBe(
      message
    );
    const cut = 'Invalid GGUF magic. Expected "GGUF" but got "".';
    expect(load({ fileError: { message: cut } }).error).toBe(
      `qortino_load_failed:bad_file:${cut}`
    );
  });

  it('says what is wrong with a file it does not know', () => {
    const reason = "unknown model architecture: 'new'";
    const says = `llama_model_load: error loading model: ${reason}`;
    for (const driver of [true, false]) {
      const pc = { cardFails: true, processorFails: true, driver, says };
      expect(load(pc).error).toBe(`qortino_load_failed:bad_file:${reason}`);
      // The second start of the same engine, for the processor, is silent.
      expect(load({ ...pc, appleChip: true }).error).toBe(
        `qortino_load_failed:bad_file:${reason}`
      );
    }
  });

  it.each([
    [
      'an old Linux',
      "libc.so.6: version `GLIBC_2.32' not found (required by x.node)",
      'old_linux',
    ],
    [
      'an old C++ library',
      'libstdc++.so.6: Version »GLIBCXX_3.4.29« nicht gefunden',
      'old_linux',
    ],
    [
      'a missing library, without the name of the user',
      `${os.homedir()}/hub/libggml.so: cannot open shared object file\nmore`,
      'no_engine:~/hub/libggml.so: cannot open shared object file',
    ],
  ])('says why the engine does not start: %s', (_, engineError, reason) => {
    expect(load({ engineError }).error).toBe(`qortino_load_failed:${reason}`);
    // And again: a failed start is not kept as a started one.
    const args = { path: 'm.gguf' };
    const replies = run({ engineError }, [
      { op: 'load', args },
      { op: 'load', args },
    ]);
    expect(replies[1]).toEqual(replies[0]);
  });

  it('goes back to the card of an Apple chip once that is allowed again', () => {
    const calls = [{ gpu: false }, {}, { gpu: false }].map((args) => ({
      op: 'load',
      args: { path: 'm', ...args },
    }));
    const layers = run({ appleChip: true }, calls).map(
      (reply) => reply.result?.gpuLayers
    );
    expect(layers).toEqual([0, 37, 0]);
  });

  it('runs on the processor of an Apple chip with the only engine there', () => {
    const appleChip = { appleChip: true };
    expect(load(appleChip, { gpu: false })).toMatchObject({
      ok: true,
      result: { gpu: false, gpuLayers: 0 },
    });
    expect(load(appleChip).result).toMatchObject({ gpuLayers: 37 });
    // Also when the graphics card would not take the model.
    expect(load({ ...appleChip, cardWindow: 0 }).result).toMatchObject({
      gpu: false,
      offCard: 'no_room',
    });
  });

  describe('trying out a computer', () => {
    const check = (pc: object, args: object = {}) =>
      run(pc, [{ op: 'check', args: { path: 'tiny.gguf', ...args } }])[0];

    it('calculates, and tells what it did that on', () => {
      expect(check({}).result).toEqual({
        gpu: 'vulkan',
        gpuLayers: 37,
        totalLayers: 37,
        cards: ['A card'],
        cardMemory: { total: 8e9, free: 4e9 },
        engine: 'v1',
        ms: expect.any(Number),
      });
      expect(check({}, { gpu: false }).result.gpu).toBe(false);
    });

    it('fails when the model opens but nothing comes out', () => {
      expect(check({ cannotCalculate: true })).toMatchObject({
        ok: false,
        error: 'No result',
      });
    });
  });

  describe('reading before the first word', () => {
    const system = 's'.repeat(300);
    const question = 'q'.repeat(200);
    const warmup = { op: 'warmup', args: { system } };
    const ask = {
      op: 'complete',
      args: { system, messages: [{ role: 'user', content: question }] },
    };
    /** How far it was said to be, by what it was doing. */
    const said = (messages: any[], stage: string) =>
      messages
        .filter(({ payload }) => payload?.stage === stage)
        .map(({ payload }) => payload.percent);
    const opened = { op: 'load', args: { path: 'm.gguf' } };

    it('says how far it is, and reads only what is new', () => {
      const all = runAll({}, [opened, warmup, ask, ask]);
      const [first, second] = [said(all, 'warmup'), said(all, 'prefill')];
      expect(first[0]).toBe(0);
      expect(first.length).toBeGreaterThan(2);
      expect([...first].sort((a, b) => a - b)).toEqual(first);
      expect(first.at(-1)).toBe(1);
      // Asked again: nothing is left to read.
      expect(second.filter((percent) => percent === 0)).toHaveLength(2);
      expect(second.at(-1)).toBe(0);
      // All of it was read, except the last bit, which the answer starts from.
      const reply = all.filter(({ type }) => type === 'reply')[2];
      expect(reply.result.text).toBe(
        `system:${system}\nuser:${question}\nmodel`
      );
    });

    it('stops while it reads', () => {
      const replies = run({ stopAt: 100 }, [opened, ask]);
      expect(replies.at(-1)).toMatchObject({ ok: false, error: 'cancelled' });
    });

    it('leaves a conversation that is too long to the engine', () => {
      const args = { path: 'm.gguf', nCtx: 512, gpu: false };
      const long = { ...opened, args };
      const all = runAll({}, [long, ask]);
      expect(said(all, 'prefill')).toEqual([0]);
      expect(all.at(-1).ok).toBe(true);
      // One that just fits takes the longest, and is read here.
      const letters = 512 - 'system:\nuser:\nmodel:'.length - 2;
      const content = question.slice(0, letters - system.length);
      const messages = [{ role: 'user', content }];
      const fits = { ...ask, args: { system, messages } };
      expect(said(runAll({}, [long, fits]), 'prefill').at(-1)).toBe(1);
    });

    it('goes by the window there was memory for', () => {
      const args = { path: 'm.gguf', nCtx: 4096, gpu: false };
      const content = 'q'.repeat(2048);
      const longer = {
        ...ask,
        args: { messages: [{ role: 'user', content }] },
      };
      const calls = [{ ...opened, args }, longer];
      const small = runAll({ processorWindow: 2048 }, calls);
      expect(said(small, 'prefill')).toEqual([0]);
      expect(said(runAll({}, calls), 'prefill').at(-1)).toBe(1);
    });
  });
});
