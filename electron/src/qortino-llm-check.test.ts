import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Outcome =
  | { result: object }
  | { error: string }
  | { exit: number; error?: string }
  /** Says nothing at all. */
  | 'silent';

const fake = vi.hoisted(() => ({
  userData: '',
  rosetta: false,
  /** What the processes come to, one after another. */
  outcomes: [] as unknown[],
  tried: [] as Array<{ gpu?: boolean; model: string; ended: boolean }>,
  gpuInfo: async (): Promise<unknown> => ({}),
}));

vi.mock('electron', async () => {
  const events = await import('node:events');
  const files = await import('node:fs');
  class ModelProcess extends events.EventEmitter {
    postMessage({ id, op, args }: any) {
      expect(op).toBe('check');
      const outcome = fake.outcomes.shift() as Outcome;
      const entry = {
        gpu: args.gpu,
        model: files.readFileSync(args.path).toString('latin1', 0, 4),
        ended: false,
      };
      fake.tried.push(entry);
      this.once('killed', () => (entry.ended = true));
      setImmediate(() => {
        if (outcome === 'silent') return;
        if ('exit' in outcome) {
          // Of some crashes Electron tells this first.
          if (outcome.error) this.emit('error', 'FatalError', outcome.error);
          this.emit('exit', outcome.exit);
          return;
        }
        this.emit('message', { type: 'event', event: 'progress' });
        this.emit('message', {
          type: 'reply',
          id,
          ok: 'result' in outcome,
          ...outcome,
        });
      });
    }
    kill() {
      this.emit('killed');
      // Electron says so when a process is ended by Hub, too.
      setImmediate(() => this.emit('exit', 0));
      return true;
    }
  }
  return {
    app: {
      getPath: () => fake.userData,
      getVersion: () => '1.2.3',
      getGPUInfo: () => fake.gpuInfo(),
      get runningUnderARM64Translation() {
        return fake.rosetta;
      },
    },
    utilityProcess: { fork: () => new ModelProcess() },
  };
});

vi.mock('child_process', () => {
  const execFile = (
    file: string,
    args: string[],
    _options: object,
    done: (error: null, result: { stdout: string }) => void
  ) => {
    expect([file, ...args]).toEqual(['getconf', 'GNU_LIBC_VERSION']);
    done(null, { stdout: 'glibc 2.39\n' });
  };
  return { default: { execFile }, execFile };
});

const onCard = {
  gpu: 'vulkan',
  gpuLayers: 3,
  totalLayers: 3,
  cards: ['A card'],
  cardMemory: { total: 8 * 1024 ** 3, free: 2 * 1024 ** 3 },
  engine: 'v1',
  ms: 700,
};
const onProcessor = { ...onCard, gpu: false, gpuLayers: 0, ms: 90 };

describe('whether Qortino can run on this computer', () => {
  let checkComputer: typeof import('./qortino-llm-check').checkComputer;
  let platform: PropertyDescriptor;
  const on = (value: string) =>
    Object.defineProperty(process, 'platform', { ...platform, value });

  beforeEach(async () => {
    platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    on('linux');
    fake.userData = fs.mkdtempSync(path.join(os.tmpdir(), 'qortino check ü '));
    fake.rosetta = false;
    fake.outcomes = [];
    fake.tried = [];
    fake.gpuInfo = async () => ({
      gpuDevice: [{ vendorId: 0x10de, deviceId: 0x1db4, driverVersion: '9.1' }],
    });
    vi.resetModules();
    ({ checkComputer } = await import('./qortino-llm-check'));
  });

  afterEach(() => {
    vi.useRealTimers();
    Object.defineProperty(process, 'platform', platform);
    fs.rmSync(fake.userData, { recursive: true, force: true });
  });

  it('can when the engine calculates on the graphics card', async () => {
    fake.outcomes = [{ result: onCard }];
    const { report, ...result } = await checkComputer();
    expect(result).toEqual({ ok: true, cardFails: false, rosetta: false });
    expect(fake.tried).toEqual([
      { gpu: undefined, model: 'GGUF', ended: true },
    ]);
    expect(report).toMatch(/^Hub 1\.2\.3, .*llama\.cpp v1$/m);
    expect(report).toMatch(/^Graphics: 10de:1db4 driver 9\.1$/m);
    expect(report).toMatch(/^Qortino sees: A card, 8\.0 GB, 2\.0 GB free$/m);
    expect(report).toMatch(/^System: linux .*, glibc 2\.39$/m);
    expect(report).toMatch(/^Graphics card allowed: works on the graphics/m);
    expect(report).toMatch(/^Processor only: not tried$/m);
    // The tiny model is not left behind.
    expect(fs.readdirSync(fake.userData)).toEqual([]);
  });

  it.each<[string, Outcome, string]>([
    ['crashed', { exit: 139 }, 'crashed:139'],
    [
      'opened the model, but could not calculate',
      { error: 'Eval has failed' },
      'no_engine:Eval has failed',
    ],
  ])('can on the processor when the card %s', async (_, onTheCard, reason) => {
    fake.outcomes = [onTheCard, { result: onProcessor }];
    const { report, ...result } = await checkComputer();
    expect(result).toEqual({ ok: true, cardFails: true, rosetta: false });
    expect(fake.tried.map(({ gpu }) => gpu)).toEqual([undefined, false]);
    expect(report.split('\n').slice(-2)).toEqual([
      `Graphics card allowed: qortino_load_failed:${reason}`,
      'Processor only: works on the processor, 90 ms',
    ]);

    // Allowed on the card again, with a new driver say: it is tried again.
    fake.outcomes = [{ result: onCard }];
    expect(await checkComputer()).toMatchObject({ ok: true, cardFails: false });
  });

  it('leaves the card alone when it is switched off', async () => {
    fake.outcomes = [{ result: onProcessor }, { result: onCard }];
    const { report, ...result } = await checkComputer({ gpu: false });
    expect(result).toEqual({ ok: true, cardFails: false, rosetta: false });
    expect(report).toMatch(/^Graphics card allowed: not tried$/m);
    // That says nothing of the card, for when it is switched on.
    await checkComputer();
    await checkComputer({ gpu: false });
    expect(fake.tried.map(({ gpu }) => gpu)).toEqual([false, undefined]);
  });

  it.each<[string, string, Outcome[], string]>([
    [
      'crashes both ways',
      'win32',
      [{ exit: 3221225477 }, { exit: 3221225477 }],
      'crashed:3221225477',
    ],
    [
      'uses what an old processor does not have',
      'linux',
      [{ exit: 132 }, { exit: 132 }],
      'old_processor',
    ],
    [
      'uses what an old processor does not have, on Windows',
      'win32',
      [{ exit: 3221225501 }, { exit: -1073741795 }],
      'old_processor',
    ],
    [
      'does not start, which another process would not change',
      'linux',
      [{ error: 'qortino_load_failed:old_linux' }],
      'old_linux',
    ],
    [
      'gives an error nobody knows',
      'linux',
      [
        { error: 'Eval has failed' },
        { error: `EACCES: ${os.homedir()}/x\nat somewhere` },
      ],
      'no_engine:EACCES: ~/x',
    ],
    [
      'is ended for the memory it takes',
      'linux',
      [{ exit: 9 }, { exit: 9 }],
      'killed',
    ],
    [
      'is ended by a program that watches the memory',
      'linux',
      [{ exit: 15 }, { exit: 15 }],
      'killed',
    ],
  ])('cannot when the engine %s', async (_, system, outcomes, reason) => {
    on(system);
    fake.outcomes = [...outcomes];
    const { ok, failure } = await checkComputer();
    expect({ ok, failure }).toEqual({
      ok: false,
      failure: `qortino_load_failed:${reason}`,
    });
    expect(fake.outcomes).toEqual([]);
  });

  it('does not trouble Hub with an error the engine ends with', async () => {
    on('linux');
    const crash = { exit: 134, error: 'v8::Somewhere' };
    fake.outcomes = [crash, crash];
    const { failure } = await checkComputer();
    expect(failure).toBe('qortino_load_failed:crashed:134');
  });

  it('does not wait forever for an engine that hangs', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    fake.outcomes = ['silent', 'silent'];
    const checked = checkComputer();
    await vi.waitFor(() => expect(fake.tried).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(120_000);
    await vi.waitFor(() => expect(fake.tried).toHaveLength(2));
    await vi.advanceTimersByTimeAsync(120_000);
    expect((await checked).failure).toBe('qortino_load_failed:no_answer');
    expect(fake.tried.every(({ ended }) => ended)).toBe(true);
  });

  it('names the other version of Hub on a Mac with an Apple chip', async () => {
    on('darwin');
    fake.rosetta = true;
    fake.outcomes = [{ exit: 132 }, { exit: 132 }, { result: onProcessor }];
    const failed = await checkComputer();
    expect(failed).toMatchObject({
      ok: false,
      failure: 'qortino_load_failed:rosetta',
      rosetta: true,
    });
    expect(failed.report).toContain('Intel version on an Apple chip');
    // Nobody got to look for one.
    expect(failed.report).toMatch(/^Qortino sees: unknown$/m);
    // Slow is still better than not at all.
    expect(await checkComputer()).toMatchObject({ ok: true, rosetta: true });
  });

  it('tries once for all who ask, and again only when it failed', async () => {
    fake.outcomes = [{ error: 'qortino_load_failed:no_room' }];
    const [one, two] = await Promise.all([checkComputer(), checkComputer()]);
    expect(two).toBe(one);
    expect(one.ok).toBe(false);

    fake.outcomes = [{ result: onCard }, { result: onProcessor }];
    expect((await checkComputer()).ok).toBe(true);
    expect((await checkComputer()).report).toContain('graphics card (vulkan)');
    expect(fake.outcomes).toHaveLength(1);
    // The button in the settings asks for a new one.
    expect((await checkComputer({ again: true })).report).toContain(
      'on the processor'
    );
  });

  it('answers without what is known of the graphics card', async () => {
    fake.gpuInfo = () => Promise.reject(new Error('GPU access not allowed'));
    fake.outcomes = [{ result: onProcessor }];
    expect((await checkComputer()).report).toMatch(/^Graphics: unknown$/m);
  });

  it('fails when the tiny model cannot be written', async () => {
    fs.rmSync(fake.userData, { recursive: true });
    await expect(checkComputer()).rejects.toThrow('ENOENT');
  });
});
