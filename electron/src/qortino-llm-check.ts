/**
 * Can Qortino run on this computer? Tried before 2.3 GB are downloaded: a
 * process of the same kind as the model's opens the engine and calculates
 * with a tiny made-up model (qortino-llm-tiny-model.ts), first as Hub would,
 * on the graphics card, then on the processor. The answer comes with a report
 * to copy for whoever looks into it.
 */
import { execFile } from 'child_process';
import { app, utilityProcess } from 'electron';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import { errorDetail } from './qortino-llm-engine';
import { availableMemoryBytes } from './qortino-llm-files';
import {
  isLoadFailedMessage,
  loadFailedMessage,
  type QortinoCheckReply,
  type QortinoLoadFailure,
  type QortinoWorkerReply,
} from './qortino-llm-protocol';
import { tinyModel } from './qortino-llm-tiny-model';

export type QortinoComputerCheck = {
  ok: boolean;
  /** Why not, as loadFailedMessage writes it. */
  failure?: string;
  /** The processor can, the graphics card cannot. */
  cardFails: boolean;
  /** Hub for Intel Macs on a Mac with an Apple chip. */
  rosetta: boolean;
  /** For developers, in English, without a name or folder of the user. */
  report: string;
};

/** The first start on a graphics card can take a slow driver a while. */
const ANSWER_WITHIN_MS = 120_000;
const DETAILS_WITHIN_MS = 5_000;
/** Beside Qortino's folder: what cleans that one up leaves this alone. */
const MODEL_FILE = 'qortino-check.gguf';
const ILLEGAL_INSTRUCTION = 0xc000001d;

/** What one process found: a reply, or why there is none. */
type Attempt = {
  reply?: QortinoCheckReply;
  failure?: string;
  /** True of the processor too: the process tried both. */
  final?: boolean;
};

export function isRosetta(): boolean {
  return process.platform === 'darwin' && app.runningUnderARM64Translation;
}

/**
 * Ended by SIGKILL, on Linux what the system does to get memory back, or by
 * SIGTERM, which programs that do it earlier (earlyoom) send first. Electron
 * reports them as 9 and 15, not as the 137 and 143 a shell shows; a crash is
 * 128 and more (132 for SIGILL).
 */
export function wasKilledForMemory(code: number): boolean {
  return process.platform === 'linux' && (code === 9 || code === 15);
}

/**
 * Why the process ended. The tiny model needs no memory to speak of, so an
 * instruction the processor does not know can only be one of the engine's.
 */
function endedBecause(code: number): QortinoLoadFailure {
  if (wasKilledForMemory(code)) return { reason: 'killed' };
  const illegal =
    process.platform === 'win32'
      ? code >>> 0 === ILLEGAL_INSTRUCTION
      : code === 4 || code === 128 + 4;
  return illegal ? { reason: 'old_processor' } : { reason: 'crashed', code };
}

/** One try in a process of its own, which ends with it. */
function attempt(modelPath: string, onCard: boolean): Promise<Attempt> {
  return new Promise((resolve) => {
    const child = utilityProcess.fork(
      path.join(__dirname, 'qortino-llm-worker.js'),
      [],
      { serviceName: 'Qortino AI check', stdio: 'inherit' }
    );
    const finish = (result: Attempt) => {
      clearTimeout(timer);
      resolve(result);
      child.kill();
    };
    const end = (failure: QortinoLoadFailure) =>
      finish({ failure: loadFailedMessage(failure) });
    const timer = setTimeout(
      () => end({ reason: 'no_answer' }),
      ANSWER_WITHIN_MS
    );
    // `exit` follows and says why. With nobody listening, Electron throws it
    // in Hub's own process.
    child.on('error', () => undefined);
    child.on('exit', (code) => end(endedBecause(code)));
    child.on('message', (message: QortinoWorkerReply) => {
      if (message?.type !== 'reply') return;
      if (message.ok) {
        finish({ reply: message.result as QortinoCheckReply });
        return;
      }
      const error = message.error || 'no reason given';
      const final = isLoadFailedMessage(error);
      finish({
        failure: final
          ? error
          : loadFailedMessage({
              reason: 'no_engine',
              detail: errorDetail(error),
            }),
        final,
      });
    });
    child.postMessage({
      id: 'check',
      op: 'check',
      args: { path: modelPath, gpu: onCard ? undefined : false },
    });
  });
}

const gigabytes = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;

/** The graphics cards and their drivers, as Hub's own window knows them. */
async function drivers(): Promise<string> {
  const info = await Promise.race([
    app.getGPUInfo('complete').catch(() => null),
    new Promise<null>((resolve) =>
      setTimeout(() => resolve(null), DETAILS_WITHIN_MS)
    ),
  ]);
  const { gpuDevice = [], auxAttributes = {} } = (info ?? {}) as {
    gpuDevice?: Array<Record<string, unknown>>;
    auxAttributes?: Record<string, unknown>;
  };
  const hex = (value: unknown) => Number(value || 0).toString(16);
  const cards = gpuDevice.map((card) =>
    [`${hex(card.vendorId)}:${hex(card.deviceId)}`, card.driverVersion]
      .filter(Boolean)
      .join(' driver ')
  );
  return [...cards, auxAttributes.glRenderer].filter(Boolean).join('; ');
}

/** "glibc 2.39", or nothing. Node's own way stops the main process for it. */
async function glibc(): Promise<string> {
  if (process.platform !== 'linux') return '';
  const { stdout } = await promisify(execFile)(
    'getconf',
    ['GNU_LIBC_VERSION'],
    { timeout: DETAILS_WITHIN_MS }
  ).catch(() => ({ stdout: '' }));
  return stdout.trim();
}

function outcome(result: Attempt | undefined): string {
  if (!result) return 'not tried';
  if (!result.reply) return result.failure ?? '';
  const { gpu, offCard, ms } = result.reply;
  const where = gpu ? `graphics card (${gpu})` : 'processor';
  return `works on the ${where}, ${ms} ms${offCard ? `, ${offCard}` : ''}`;
}

async function writeReport(
  withCard: Attempt | undefined,
  withoutCard: Attempt | undefined
): Promise<string> {
  const reply = withCard?.reply ?? withoutCard?.reply;
  const [libc, graphics] = await Promise.all([glibc(), drivers()]);
  const processors = os.cpus();
  const memory = reply?.cardMemory;
  return [
    `Qortino check, ${new Date().toISOString().slice(0, 16)}Z`,
    `Hub ${app.getVersion()}, Electron ${process.versions.electron}, ` +
      `llama.cpp ${reply?.engine || 'unknown'}`,
    `System: ${process.platform} ${os.release()} ${process.arch}` +
      (libc ? `, ${libc}` : '') +
      (isRosetta() ? ', Intel version on an Apple chip' : ''),
    `Processor: ${processors[0]?.model.trim() || 'unknown'}, ` +
      `${processors.length} threads`,
    `Memory: ${gigabytes(os.totalmem())}, ` +
      `${gigabytes(availableMemoryBytes())} free`,
    `Graphics: ${graphics || 'unknown'}`,
    `Qortino sees: ${reply ? reply.cards.join('; ') || 'no graphics card' : 'unknown'}` +
      (memory?.total
        ? `, ${gigabytes(memory.total)}, ${gigabytes(memory.free)} free`
        : ''),
    `Graphics card allowed: ${outcome(withCard)}`,
    `Processor only: ${outcome(withoutCard)}`,
  ].join('\n');
}

async function check(cardAllowed: boolean): Promise<QortinoComputerCheck> {
  const modelPath = path.join(app.getPath('userData'), MODEL_FILE);
  await fs.promises.writeFile(modelPath, tinyModel());
  try {
    const withCard = cardAllowed ? await attempt(modelPath, true) : undefined;
    // What went wrong on the card says nothing about the processor.
    const withoutCard =
      withCard?.reply || withCard?.final
        ? undefined
        : await attempt(modelPath, false);
    const { reply, failure } = withoutCard ?? withCard;
    const rosetta = isRosetta();
    return {
      ok: Boolean(reply),
      ...(reply
        ? {}
        : {
            failure: rosetta
              ? loadFailedMessage({ reason: 'rosetta' })
              : failure,
          }),
      cardFails: Boolean(withCard && withoutCard?.reply),
      rosetta,
      report: await writeReport(withCard, withoutCard),
    };
  } finally {
    await fs.promises.rm(modelPath, { force: true }).catch(() => undefined);
  }
}

let running: Promise<QortinoComputerCheck> | null = null;
/** By whether the graphics card was allowed. */
const passed = new Map<boolean, QortinoComputerCheck>();

/** Once passed it holds until Hub restarts, unless asked for `again`. */
export function checkComputer({
  again = false,
  gpu = true,
} = {}): Promise<QortinoComputerCheck> {
  if (running) return running;
  const known = passed.get(gpu);
  if (known && !again) return Promise.resolve(known);
  running = check(gpu)
    .then((result) => {
      // Allowed again after it failed, the card gets another try.
      if (result.ok && !result.cardFails) passed.set(gpu, result);
      else passed.delete(gpu);
      return result;
    })
    .finally(() => {
      running = null;
    });
  return running;
}
