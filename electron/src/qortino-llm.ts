/**
 * Qortino AI in the desktop Hub: the main process side.
 *
 * - Files: the model parts from QDN and other models live in
 *   `<userData>/Qortino AI` (qortino-llm-files.ts).
 * - The model runs in a utility process of its own (qortino-llm-worker.ts),
 *   started on the first load, so a model that crashes llama.cpp does not
 *   take Hub down with it.
 * - Only the Hub window may call these (requireMainWindowSender); Q-Apps
 *   never see them.
 */
import { app, dialog, ipcMain, utilityProcess } from 'electron';
import type { IpcMainInvokeEvent, UtilityProcess, WebContents } from 'electron';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { myCapacitorApp } from '.';
import { requireMainWindowSender } from './main-window-policy';
import {
  checkComputer,
  isRosetta,
  wasKilledForMemory,
} from './qortino-llm-check';
import { sessionHop } from './qortino-llm-net';
import {
  loadFailedMessage,
  QORTINO_RENDERER_EVENT_CHANNEL,
  type QortinoModelPlacement,
  type QortinoRendererEventName,
  type QortinoWorkerOp,
  type QortinoWorkerReply,
} from './qortino-llm-protocol';
import {
  ABORT_KEEPING_PART,
  availableMemoryBytes,
  cleanupStorage,
  diskSpace,
  DownloadCancelledError,
  downloadToFile,
  fileSize,
  isDownloadTarget,
  isLoadableModelPath,
  OTHER_MODELS_DIR,
  QORTINO_ROOT_NAME,
  readPickedModels,
  rememberPickedModel,
  resolveInsideRoot,
  sha256File,
  toPosix,
} from './qortino-llm-files';

function qortinoRoot(): string {
  return path.join(app.getPath('userData'), QORTINO_ROOT_NAME);
}

let pickedModels: Set<string> | null = null;

/** The picked-files list lives next to Qortino's folder, in Hub's user data. */
function pickedListDir(): string {
  return app.getPath('userData');
}

function picked(): Set<string> {
  pickedModels ??= readPickedModels(pickedListDir());
  return pickedModels;
}

function mainContents() {
  const hubWindow = myCapacitorApp?.getMainWindow?.();
  // A destroyed window throws when asked for its page.
  return hubWindow && !hubWindow.isDestroyed()
    ? hubWindow.webContents
    : undefined;
}

function requireHub(event: IpcMainInvokeEvent): void {
  requireMainWindowSender(
    event,
    mainContents(),
    `${myCapacitorApp?.getCustomURLScheme?.()}://-`
  );
}

function sendToHub(event: QortinoRendererEventName, payload: unknown): void {
  const contents = mainContents();
  if (!contents || contents.isDestroyed()) return;
  contents.send(QORTINO_RENDERER_EVENT_CHANNEL, { event, payload });
}

/* ---------------------------------------------------------------- worker */

type Pending = {
  op: QortinoWorkerOp;
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
};

/** The model process ended with this call still waiting. */
class ModelProcessEnded extends Error {
  constructor(
    readonly code: number,
    /** Not ended by Hub itself. */
    readonly died: boolean,
    /** This call was the one it died in, not one waiting behind it. */
    readonly wasRunning: boolean
  ) {
    // The chat loads the model again when it hears this.
    super('Model is not loaded');
  }
}

let worker: UtilityProcess | null = null;
let nextId = 0;
/** Calls waiting for a reply, per model process. */
const pendingByWorker = new Map<UtilityProcess, Map<string, Pending>>();
/** Models that took the model process down while loading on the graphics card. */
const cpuOnlyModels = new Set<string>();
/** Processes ended because they did not let go of their model in time. */
const overdue = new WeakSet<UtilityProcess>();
let lastGpu: string | false | null = null;

function pendingFor(child: UtilityProcess): Map<string, Pending> {
  let entries = pendingByWorker.get(child);
  if (!entries) {
    entries = new Map();
    pendingByWorker.set(child, entries);
  }
  return entries;
}

/**
 * Calls run one after another: the first one still waiting (a cancel answers
 * at once) is the one under way.
 */
function runningCall(child: UtilityProcess): Pending | undefined {
  return [...pendingFor(child).values()].find((entry) => entry.op !== 'cancel');
}

function startWorker(): UtilityProcess {
  if (worker) return worker;
  const child = utilityProcess.fork(
    path.join(__dirname, 'qortino-llm-worker.js'),
    [],
    { serviceName: 'Qortino AI', stdio: 'inherit' }
  );
  const entries = pendingFor(child);
  child.on('message', (message: QortinoWorkerReply) => {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'reply') {
      const entry = entries.get(message.id);
      if (!entry) return;
      entries.delete(message.id);
      if (message.ok) entry.resolve(message.result ?? {});
      else entry.reject(new Error(message.error || 'Qortino failed'));
      return;
    }
    if (worker === child) sendToHub(message.event, message.payload);
  });
  // What V8 could not go on from: `exit` follows and is dealt with there. With
  // nobody listening, Electron throws it in Hub's own process.
  child.on('error', (_type, location) => {
    console.warn(`[qortino] the model process fails in ${location}`);
  });
  child.on('exit', (code) => {
    const died = worker === child;
    if (died) worker = null;
    // The one the process died in.
    const running = runningCall(child);
    pendingByWorker.delete(child);
    const interrupted = entries.size > 0;
    for (const entry of entries.values()) {
      const wasRunning = entry === running;
      // Of an overdue process, Hub ended only the call it was stuck in.
      const byHub = !died || (wasRunning && overdue.has(child));
      entry.reject(new ModelProcessEnded(code, !byHub, wasRunning));
    }
    entries.clear();
    // A load under way is answered by loadModel, which may repeat it.
    if (died && running?.op !== 'load') sendToHub('modelLost', {});
    if (interrupted) {
      sendToHub('token', {
        token: '',
        done: true,
        error: 'Model is not loaded',
      });
    }
  });
  worker = child;
  return child;
}

function callWorker<T>(op: QortinoWorkerOp, args?: unknown): Promise<T> {
  if (!worker && (op === 'unload' || op === 'cancel' || op === 'info')) {
    return Promise.resolve({} as T);
  }
  const child = startWorker();
  const id = `q${(nextId += 1)}`;
  return new Promise<T>((resolve, reject) => {
    pendingFor(child).set(id, {
      op,
      resolve: resolve as (value: unknown) => void,
      reject,
    });
    child.postMessage({ id, op, args });
  });
}

type LoadResult = Partial<QortinoModelPlacement>;

/** Bumped by every load and unload, so only the newest is ever repeated. */
let loadTurn = 0;
/** Tries for one load: behind a call that crashed, on the card, without it. */
const MAX_LOAD_TRIES = 3;

/**
 * Load a model, on the graphics card when that is allowed. A model that takes
 * its process down there is loaded again on the processor, and from then on
 * only there.
 */
async function loadModel(
  modelPath: string,
  nCtx: number,
  gpuAllowed: boolean
): Promise<LoadResult> {
  const turn = (loadTurn += 1);
  // Switched off for this model: switched on again, the card gets another try.
  if (!gpuAllowed) cpuOnlyModels.delete(modelPath);
  for (let tries = 1; ; tries += 1) {
    const onCard = gpuAllowed && !cpuOnlyModels.has(modelPath);
    try {
      const result = await callWorker<LoadResult>('load', {
        path: modelPath,
        nCtx,
        gpu: onCard ? undefined : false,
      });
      // The process that loaded it was not told that the card failed.
      return gpuAllowed && !onCard ? { ...result, offCard: 'failed' } : result;
    } catch (error) {
      if (!(error instanceof ModelProcessEnded)) {
        // It fits nowhere now: the next load gives the card another try.
        cpuOnlyModels.delete(modelPath);
        // Started a second time in one process, the engine may not say what
        // is wrong.
        stopIdleWorker();
        throw error;
      }
      if (!error.died) throw error;
      const killed = wasKilledForMemory(error.code);
      const crashedOnCard = error.wasRunning && onCard && !killed;
      if (crashedOnCard) cpuOnlyModels.add(modelPath);
      // Unloaded or replaced meanwhile: nobody waits for this model.
      if (turn !== loadTurn) throw error;
      if ((crashedOnCard || !error.wasRunning) && tries < MAX_LOAD_TRIES) {
        continue;
      }
      cpuOnlyModels.delete(modelPath);
      throw new Error(
        loadFailedMessage(
          killed
            ? { reason: 'killed' }
            : isRosetta()
              ? { reason: 'rosetta' }
              : { reason: 'crashed', code: error.code }
        )
      );
    }
  }
}

/** For letting go of a model, and for the call that it waits behind. */
const UNLOAD_WAIT_MS = 15_000;

/**
 * Unload the model, and end its process when nothing else is waiting on it:
 * a load sent while the unload ran (Qortino opened again) keeps it alive.
 * A process that hangs, or is still busy with a load nobody waits for any
 * more, is ended too; a load that waits behind that starts again in a new one.
 */
async function unloadWorker(): Promise<void> {
  loadTurn += 1;
  const child = worker;
  if (!child) return;
  const timer = setInterval(() => {
    // An answer is not cut off: whoever wants it gone cancels it first.
    if (worker !== child || runningCall(child)?.op === 'complete') return;
    overdue.add(child);
    child.kill();
  }, UNLOAD_WAIT_MS);
  try {
    await callWorker('unload');
  } finally {
    clearInterval(timer);
  }
  if (worker === child) stopIdleWorker();
}

function stopIdleWorker(): void {
  if (worker && pendingFor(worker).size === 0) stopQortinoWorker();
}

export function stopQortinoWorker(): void {
  const child = worker;
  worker = null;
  child?.kill();
}

/* ------------------------------------------------------------- downloads */

const downloads = new Map<string, AbortController>();

/** Left free on the disk by a part of another model, as by Qortino's own. */
const OTHER_MODEL_HEADROOM_BYTES = 300 * 1024 ** 2;

function cancelDownloads(relativePath?: string): void {
  for (const [key, controller] of downloads) {
    if (!relativePath || key === relativePath) controller.abort();
  }
}

/* -------------------------------------------------------------- the page */

const watchedPages = new WeakSet<WebContents>();

/**
 * The Hub page that asked is gone (reloaded, crashed or closed). Its timer
 * that unloads the model went with it, and nothing follows its downloads:
 * the model is let go of, and the downloads stop where they are, keeping
 * their `.part` for the page that comes next.
 */
function releaseForLostPage(): void {
  for (const controller of downloads.values()) {
    controller.abort(ABORT_KEEPING_PART);
  }
  void callWorker('cancel').catch(() => undefined);
  void unloadWorker().catch(() => undefined);
}

function watchHubPage(contents: WebContents): void {
  if (watchedPages.has(contents)) return;
  watchedPages.add(contents);
  contents.on('did-navigate', releaseForLostPage);
  contents.on('render-process-gone', releaseForLostPage);
  contents.on('destroyed', releaseForLostPage);
}

/* -------------------------------------------------------------- handlers */

type Handler = (event: IpcMainInvokeEvent, args: any) => unknown;

function handle(channel: string, handler: Handler): void {
  ipcMain.handle(channel, async (event, args) => {
    requireHub(event);
    watchHubPage(event.sender);
    return handler(event, args ?? {});
  });
}

let registered = false;

export function registerQortinoLlmIpcHandlers(options: {
  /**
   * Whether `url` is on one of Hub's nodes. Qortino downloads models from
   * QDN through the node only, never from elsewhere on the web.
   */
  isNodeUrl: (url: string) => boolean;
}): void {
  if (registered) return;
  registered = true;

  handle('qortino:getDeviceTier', async () => {
    const { availBytes, totalBytes } = await diskSpace(qortinoRoot());
    const totalRam = os.totalmem();
    const availRam = availableMemoryBytes();
    return {
      totalRamBytes: totalRam,
      availRamBytes: availRam,
      availStorageBytes: availBytes,
      totalStorageBytes: totalBytes,
      lowMemory: availRam < 1024 ** 3,
      cpuThreads: os.cpus().length,
      gpu: lastGpu,
    };
  });

  handle('qortino:checkComputer', async (_event, args) =>
    checkComputer({ again: args.again === true, gpu: args.gpu !== false })
  );

  handle('qortino:getStoragePaths', async () => {
    const rootDir = qortinoRoot();
    return {
      rootDir,
      modelsDir: path.join(rootDir, 'models'),
      knowledgeDir: path.join(rootDir, 'knowledge'),
      otherModelsDir: path.join(rootDir, OTHER_MODELS_DIR),
    };
  });

  handle('qortino:fileExists', async (_event, args) => {
    const target = resolveInsideRoot(qortinoRoot(), args.relativePath);
    const size = await fileSize(target);
    return { exists: size !== null, path: target, size: size ?? 0 };
  });

  handle('qortino:sha256File', async (_event, args) => {
    const relativePath = String(args.relativePath);
    const target = resolveInsideRoot(qortinoRoot(), relativePath);
    return sha256File(target, (bytesRead, bytesTotal) =>
      sendToHub('verifyProgress', { relativePath, bytesRead, bytesTotal })
    );
  });

  handle('qortino:cleanupStorage', async (_event, args) => {
    const keep = Array.isArray(args.keep)
      ? args.keep.filter((item: unknown) => typeof item === 'string')
      : [];
    return cleanupStorage(qortinoRoot(), keep);
  });

  handle('qortino:downloadUrl', async (_event, args) => {
    const relativePath = toPosix(String(args.relativePath || ''));
    if (!isDownloadTarget(relativePath)) {
      throw new Error('Only model files can be downloaded here');
    }
    const url = String(args.url || '');
    if (!options.isNodeUrl(url)) {
      throw new Error('Models are downloaded only from your node');
    }
    const target = resolveInsideRoot(qortinoRoot(), relativePath);
    const isOtherModel = relativePath.startsWith(`${OTHER_MODELS_DIR}/`);
    if (downloads.has(relativePath)) {
      throw new Error('This file is already downloading');
    }
    const controller = new AbortController();
    downloads.set(relativePath, controller);
    // Through the Hub window's own network session: it trusts the local
    // node's HTTPS certificate (local-https-cert.ts) and uses the system's
    // proxy settings, which Node's fetch does not.
    const hubSession = mainContents()?.session;
    try {
      const result = await downloadToFile({
        url,
        apiKey: typeof args.apiKey === 'string' ? args.apiKey : undefined,
        target,
        signal: controller.signal,
        fetchImpl: hubSession
          ? (((input, init) =>
              hubSession.fetch(input as string, {
                ...init,
                credentials: 'omit',
                cache: 'no-store',
              })) as typeof fetch)
          : undefined,
        // With the node's API key: redirects one by one, the key only on
        // the node's own origin.
        hop: hubSession ? sessionHop(hubSession) : undefined,
        // Qortino's own parts are checked against the free space before
        // each try; a part of another model, which may download beside
        // them, is checked here too.
        reserveBytes: isOtherModel ? OTHER_MODEL_HEADROOM_BYTES : undefined,
        events: {
          onProgress: (bytesReceived, bytesTotal) =>
            sendToHub('downloadProgress', {
              relativePath,
              bytesReceived,
              bytesTotal,
              done: false,
            }),
        },
      });
      sendToHub('downloadProgress', {
        relativePath,
        bytesReceived: result.bytesWritten,
        bytesTotal: result.bytesWritten,
        done: true,
      });
      return result;
    } catch (error) {
      const message =
        error instanceof DownloadCancelledError
          ? 'cancelled'
          : error instanceof Error
            ? error.message
            : String(error);
      sendToHub('downloadProgress', {
        relativePath,
        bytesReceived: 0,
        bytesTotal: 0,
        done: true,
        error: message,
      });
      throw new Error(message);
    } finally {
      if (downloads.get(relativePath) === controller) {
        downloads.delete(relativePath);
      }
    }
  });

  handle('qortino:cancelDownload', async (_event, args) => {
    cancelDownloads(
      typeof args.relativePath === 'string' ? args.relativePath : undefined
    );
  });

  handle('qortino:removeOtherModel', async (_event, args) => {
    const relativePath = toPosix(String(args.relativePath || ''));
    if (!relativePath.startsWith(`${OTHER_MODELS_DIR}/`)) {
      throw new Error('Only models Hub downloaded can be deleted here');
    }
    const target = resolveInsideRoot(qortinoRoot(), relativePath);
    const size = (await fileSize(target)) ?? 0;
    await fs.promises.rm(target, { force: true });
    await fs.promises.rm(`${target}.part`, { force: true });
    // The model's own folder, once empty.
    const folder = path.dirname(target);
    if (path.basename(path.dirname(folder)) === OTHER_MODELS_DIR) {
      await fs.promises.rmdir(folder).catch(() => undefined);
    }
    return { freedBytes: size };
  });

  handle('qortino:pickModelFile', async (_event, args) => {
    const owner = myCapacitorApp?.getMainWindow?.();
    const options = {
      title: typeof args.title === 'string' ? args.title : undefined,
      properties: ['openFile' as const],
      filters: [
        {
          name: typeof args.filterName === 'string' ? args.filterName : 'GGUF',
          extensions: ['gguf'],
        },
      ],
    };
    const { canceled, filePaths } = owner
      ? await dialog.showOpenDialog(owner, options)
      : await dialog.showOpenDialog(options);
    if (canceled || !filePaths[0]) return null;
    const size = (await fileSize(filePaths[0])) ?? 0;
    // Only files picked here (or Qortino's own) may be loaded later.
    await rememberPickedModel(pickedListDir(), picked(), filePaths[0]);
    return { path: filePaths[0], size, name: path.basename(filePaths[0]) };
  });

  handle('qortino:loadModel', async (_event, args) => {
    const modelPath = String(args.path || '');
    if (!isLoadableModelPath(qortinoRoot(), picked(), modelPath)) {
      throw new Error(loadFailedMessage({ reason: 'no_file' }));
    }
    // Checked without waiting, so an unload sent after this load can never
    // reach the model process before it.
    if (!fs.existsSync(modelPath)) {
      throw new Error(loadFailedMessage({ reason: 'no_file' }));
    }
    const result = await loadModel(
      modelPath,
      Number(args.nCtx) || 4096,
      args.gpu !== false
    );
    lastGpu = result?.gpu ?? null;
    return result;
  });

  handle('qortino:warmup', async (_event, args) =>
    callWorker('warmup', { system: String(args.system || '') })
  );

  handle('qortino:complete', async (_event, args) =>
    callWorker('complete', args)
  );

  handle('qortino:cancel', async () => callWorker('cancel'));

  // The memory goes back to the system with the process.
  handle('qortino:unload', async () => unloadWorker());

  handle('qortino:info', async () => callWorker('info'));

  app.on('will-quit', () => {
    cancelDownloads();
    stopQortinoWorker();
  });
}
