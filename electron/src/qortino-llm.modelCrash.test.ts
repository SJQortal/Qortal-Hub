import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

type Posted = {
  id: string;
  op: string;
  args?: { path?: string; gpu?: boolean };
};
type FakeModelProcess = EventEmitter & { posted: Posted[] };
type Handler = (event: unknown, args?: unknown) => Promise<unknown>;

const fake = vi.hoisted(() => ({
  userData: '',
  handlers: new Map<string, Handler>(),
  processes: [] as FakeModelProcess[],
  window: null as unknown,
  /** Hub for Intel Macs on an Apple chip. */
  rosetta: false,
}));

vi.mock('electron', async () => {
  const events = await import('node:events');
  /** A model process that answers only when the test says so. */
  class ModelProcess extends events.EventEmitter {
    posted: Posted[] = [];
    postMessage(message: Posted) {
      this.posted.push(message);
    }
    kill() {
      setImmediate(() => this.emit('exit', 0));
      return true;
    }
  }
  return {
    app: {
      getPath: () => fake.userData,
      on: () => undefined,
      get runningUnderARM64Translation() {
        return fake.rosetta;
      },
    },
    dialog: {},
    ipcMain: {
      handle: (channel: string, handler: Handler) => {
        fake.handlers.set(channel, handler);
      },
    },
    net: {},
    utilityProcess: {
      fork: () => {
        const child = new ModelProcess();
        fake.processes.push(child as unknown as FakeModelProcess);
        return child;
      },
    },
  };
});
vi.mock('./index', () => ({
  myCapacitorApp: {
    getMainWindow: () => fake.window,
    getCustomURLScheme: () => 'capacitor-electron',
  },
}));

import {
  registerQortinoLlmIpcHandlers,
  stopQortinoWorker,
} from './qortino-llm';

const ILLEGAL_INSTRUCTION = 132;
const KILLED = 9;
const TERMINATED = 15;
const settle = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));

describe('a model that takes its process down while loading', () => {
  let page: EventEmitter & { send: ReturnType<typeof vi.fn> };
  let event: unknown;
  let platform: PropertyDescriptor;
  const call = (channel: string, args?: unknown) =>
    fake.handlers.get(channel)!(event, args);

  /** A model file no other test has loaded. */
  let models = 0;
  const modelFile = () => {
    const file = path.join(
      fake.userData,
      'Qortino AI',
      'models',
      `m${(models += 1)}.gguf`
    );
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'gguf');
    return file;
  };
  const load = (file: string, gpu?: boolean) => {
    const result = call('qortino:loadModel', { path: file, gpu }).then(
      (value) => value,
      (error: Error) => error.message
    );
    return result;
  };
  /** What the page was told, by name. */
  const events = () => page.send.mock.calls.map(([, message]) => message.event);
  const latest = () => fake.processes[fake.processes.length - 1];
  const loads = () =>
    fake.processes.flatMap((child) =>
      child.posted
        .filter((message) => message.op === 'load')
        .map((message) => (message.args?.gpu === false ? 'processor' : 'card'))
    );
  /** The latest process answers its last call. */
  const reply = async (outcome: object) => {
    const child = latest();
    const { id } = child.posted[child.posted.length - 1];
    child.emit('message', { type: 'reply', id, ...outcome });
    await settle();
  };
  const answer = (result: object) => reply({ ok: true, result });
  const crash = async (code = ILLEGAL_INSTRUCTION) => {
    latest().emit('exit', code);
    await settle();
  };

  beforeAll(() => {
    registerQortinoLlmIpcHandlers({ isNodeUrl: () => false });
  });

  beforeEach(async () => {
    platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'linux' });
    fake.userData = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'qortino-crash-')
    );
    fake.processes.length = 0;
    fake.rosetta = false;
    const contents = Object.assign(new EventEmitter(), {
      isDestroyed: () => false,
      mainFrame: { url: 'capacitor-electron://-/' },
      send: vi.fn(),
    });
    page = contents;
    fake.window = { isDestroyed: () => false, webContents: contents };
    event = { sender: contents, senderFrame: contents.mainFrame };
  });

  afterEach(async () => {
    vi.useRealTimers();
    // The next test starts with no model process.
    latest()?.emit('exit', 0);
    await settle();
    Object.defineProperty(process, 'platform', platform);
    await fs.promises.rm(fake.userData, { recursive: true, force: true });
  });

  it('is loaded again on the processor, without the user asking', async () => {
    const file = modelFile();
    const result = load(file);
    await crash();
    expect(loads()).toEqual(['card', 'processor']);
    await answer({ gpu: false, gpuLayers: 0 });
    expect(await result).toEqual({
      gpu: false,
      gpuLayers: 0,
      offCard: 'failed',
    });
    // The page is not told that a model it never had is gone.
    expect(events()).not.toContain('modelLost');

    // And goes straight to the processor from then on.
    const again = load(file);
    expect(loads()).toEqual(['card', 'processor', 'processor']);
    await answer({ gpu: false });
    await again;
  });

  it('gets another try on the card once it was switched off and on', async () => {
    const file = modelFile();
    const first = load(file);
    await crash();
    await answer({ gpu: false });
    await first;

    const off = load(file, false);
    await answer({ gpu: false });
    expect(await off).toEqual({ gpu: false });
    const on = load(file);
    await answer({ gpu: 'vulkan' });
    await on;
    expect(loads()).toEqual(['card', 'processor', 'processor', 'card']);
  });

  it('says that it crashed when the processor fails too', async () => {
    const file = modelFile();
    const result = load(file);
    await crash();
    await crash();
    expect(await result).toBe('qortino_load_failed:crashed:132');
    expect(loads()).toEqual(['card', 'processor']);

    // It runs nowhere: "Try again" starts from the beginning.
    const again = load(file);
    await answer({ gpu: 'vulkan' });
    expect(await again).toEqual({ gpu: 'vulkan' });
    expect(loads()).toEqual(['card', 'processor', 'card']);
  });

  it('names the other version of Hub on a Mac with an Apple chip', async () => {
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    fake.rosetta = true;
    const result = load(modelFile());
    await crash();
    await crash();
    expect(await result).toBe('qortino_load_failed:rosetta');
  });

  it('is not even tried when its file is gone', async () => {
    const file = modelFile();
    fs.rmSync(file);
    expect(await load(file)).toBe('qortino_load_failed:no_file');
    expect(await load('/somewhere/else.gguf')).toBe(
      'qortino_load_failed:no_file'
    );
    expect(loads()).toEqual([]);
  });

  it('gets another try on the card when it did not fit the processor', async () => {
    const file = modelFile();
    const result = load(file);
    await crash();
    const refused = 'qortino_load_failed:memory:300:200';
    await reply({ ok: false, error: refused });
    expect(await result).toBe(refused);

    // The programs that filled the card were closed.
    const again = load(file);
    await answer({ gpu: 'vulkan' });
    expect(await again).toEqual({ gpu: 'vulkan' });
    expect(loads()).toEqual(['card', 'processor', 'card']);
  });

  it('gets a new process after the engine refused it, which says why', async () => {
    const refused = load(modelFile());
    await reply({ ok: false, error: 'qortino_load_failed:unexplained' });
    expect(await refused).toBe('qortino_load_failed:unexplained');
    const again = load(modelFile());
    expect(fake.processes).toHaveLength(2);
    // With another load waiting behind it, the process goes on.
    const next = load(modelFile());
    const [{ id }] = latest().posted;
    latest().emit('message', { type: 'reply', id, ok: false, error: 'no' });
    expect(await again).toBe('no');
    await answer({ gpu: 'vulkan' });
    expect(await next).toEqual({ gpu: 'vulkan' });
    expect(fake.processes).toHaveLength(2);
    expect(events()).not.toContain('modelLost');
  });

  it('stays off the card when Hub ended the load on the processor', async () => {
    const file = modelFile();
    const result = load(file);
    await crash();
    stopQortinoWorker();
    await crash(15);
    expect(await result).toBe('Model is not loaded');
    const again = load(file);
    await answer({ gpu: false });
    await again;
    expect(loads()).toEqual(['card', 'processor', 'processor']);
  });

  it.each([
    ['the system', KILLED],
    ['a program that watches the memory', TERMINATED],
  ])('is not loaded again when %s ended it', async (_, code) => {
    const file = modelFile();
    const result = load(file);
    await crash(code);
    expect(await result).toBe('qortino_load_failed:killed');
    expect(loads()).toEqual(['card']);

    // The card did nothing wrong: "Try again" uses it.
    const again = load(file);
    await answer({ gpu: 'vulkan' });
    await again;
    expect(loads()).toEqual(['card', 'card']);
  });

  it('is left alone when it was unloaded meanwhile', async () => {
    const result = load(modelFile());
    const unload = call('qortino:unload').catch(() => undefined);
    await crash();
    await unload;
    expect(await result).toBe('Model is not loaded');
    expect(loads()).toEqual(['card']);
  });

  it('is left alone when the page went away meanwhile', async () => {
    const result = load(modelFile());
    page.emit('did-navigate');
    await crash();
    expect(await result).toBe('Model is not loaded');
    expect(loads()).toEqual(['card']);
  });

  it('does not take down the model chosen after it', async () => {
    const crashing = load(modelFile());
    const next = load(modelFile());
    await crash();
    expect(await crashing).toBe('Model is not loaded');

    // Still on the card: it was not the one that crashed.
    expect(loads()).toEqual(['card', 'card', 'card']);
    await answer({ gpu: 'vulkan' });
    expect(await next).toEqual({ gpu: 'vulkan' });
  });

  it('is loaded on the processor also when it crashes after that one', async () => {
    const first = load(modelFile());
    const next = load(modelFile());
    await crash();
    await crash();
    await answer({ gpu: false });
    expect(await next).toEqual({ gpu: false, offCard: 'failed' });
    expect(loads()).toEqual(['card', 'card', 'card', 'processor']);
    await first;
  });

  describe('and that hangs in it', () => {
    /** The model is let go of, and its process does not answer. */
    const letGo = async () => {
      vi.useFakeTimers();
      void call('qortino:unload').catch(() => undefined);
      await vi.advanceTimersByTimeAsync(60_000);
      vi.useRealTimers();
    };

    it('gives its memory back when nobody waits for it any more', async () => {
      const file = modelFile();
      const result = load(file);
      await letGo();
      expect(await result).toBe('Model is not loaded');

      // In a process of its own, and the card gets another try.
      const again = load(file);
      expect(fake.processes).toHaveLength(2);
      await answer({ gpu: 'vulkan' });
      expect(await again).toEqual({ gpu: 'vulkan' });
      expect(loads()).toEqual(['card', 'card']);
    });

    it('makes way for the load that waits behind it', async () => {
      const file = modelFile();
      void load(file);
      const unloaded = letGo();
      const next = load(file);
      await unloaded;
      expect(fake.processes).toHaveLength(2);
      await answer({ gpu: 'vulkan' });
      expect(await next).toEqual({ gpu: 'vulkan' });
      expect(loads()).toEqual(['card', 'card', 'card']);
    });
  });

  it('keeps the process of a model that was let go of in time', async () => {
    const first = load(modelFile());
    await answer({ gpu: 'vulkan' });
    await first;
    vi.useFakeTimers();
    const unloaded = call('qortino:unload');
    const [child] = fake.processes;
    const { id } = child.posted[child.posted.length - 1];
    // Qortino was opened again meanwhile, and this load takes long.
    const next = load(modelFile());
    child.emit('message', { type: 'reply', id, ok: true });
    await unloaded;
    await vi.advanceTimersByTimeAsync(600_000);
    vi.useRealTimers();
    expect(fake.processes).toHaveLength(1);
    await answer({ gpu: 'vulkan' });
    expect(await next).toEqual({ gpu: 'vulkan' });
  });

  it('is not cut off in an answer by an unload that waits for it', async () => {
    const loaded = load(modelFile());
    await answer({ gpu: 'vulkan' });
    await loaded;
    vi.useFakeTimers();
    const written = call('qortino:complete', {});
    const [child] = fake.processes;
    const { id } = child.posted[child.posted.length - 1];
    void call('qortino:unload').catch(() => undefined);
    await vi.advanceTimersByTimeAsync(600_000);
    vi.useRealTimers();
    child.emit('message', { type: 'reply', id, ok: true, result: 'text' });
    expect(await written).toBe('text');
  });

  it('is not started again while Hub closes', async () => {
    const result = load(modelFile());
    stopQortinoWorker();
    await crash(15);
    expect(await result).toBe('Model is not loaded');
    expect(loads()).toEqual(['card']);
  });

  it('counts as a crash when a system other than Linux ended it', async () => {
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    const result = load(modelFile());
    await crash(KILLED);
    await crash(KILLED);
    expect(await result).toBe('qortino_load_failed:crashed:9');
    expect(loads()).toEqual(['card', 'processor']);
  });

  it('does not trouble Hub with an error the process ends with', async () => {
    const result = load(modelFile());
    // Electron tells it before the process ends; unheard, it throws in Hub.
    expect(() =>
      latest().emit('error', 'FatalError', 'v8::Somewhere', '{}')
    ).not.toThrow();
    await crash();
    await answer({ gpu: false });
    expect(await result).toEqual({ gpu: false, offCard: 'failed' });
  });

  it('leaves a crash while answering to the chat', async () => {
    const loaded = load(modelFile());
    await answer({ gpu: 'vulkan' });
    await loaded;
    const written = call('qortino:complete', {}).catch(
      (error: Error) => error.message
    );
    await crash();
    expect(await written).toBe('Model is not loaded');
    expect(loads()).toEqual(['card']);
    expect(events()).toContain('modelLost');
  });

  it('tells the page when the model goes while nothing waits for it', async () => {
    const loaded = load(modelFile());
    await answer({ gpu: 'vulkan' });
    await loaded;
    expect(events()).not.toContain('modelLost');
    await crash(KILLED);
    expect(events()).toEqual(['modelLost']);
  });

  it('does not tell the page of a process Hub ended itself', async () => {
    const loaded = load(modelFile());
    await answer({ gpu: 'vulkan' });
    await loaded;
    const unload = call('qortino:unload');
    await answer({});
    await unload;
    await crash(15);
    expect(events()).not.toContain('modelLost');
  });
});
