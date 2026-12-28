/**
 * Qortino AI's model runs here, in an Electron utility process of its own:
 * a model file that makes llama.cpp abort takes this process down, not Hub.
 * The main process (qortino-llm.ts) starts it on the first load and passes
 * the renderer's calls through.
 *
 * One model at a time, in one context sequence. Each reply is given the whole
 * conversation; llama.cpp keeps what it read last time, so only the new part
 * of the prompt is read again.
 */
import {
  engineFailure,
  errorDetail,
  hasProcessorEngine,
} from './qortino-llm-engine';
import { loadQortinoMemory, modelPlacement } from './qortino-llm-memory';
import {
  isLoadFailedMessage,
  loadFailedMessage,
  QORTINO_WORKER_EVENT,
  type QortinoCheckReply,
  type QortinoLoadFailure,
  type QortinoModelPlacement,
  type QortinoOffCardReason,
  type QortinoWorkerReply,
  type QortinoWorkerRequest,
} from './qortino-llm-protocol';

type ParentPort = {
  on(event: 'message', listener: (event: { data: unknown }) => void): void;
  postMessage(message: unknown): void;
};

const parentPort = (process as unknown as { parentPort?: ParentPort })
  .parentPort;

// Before the engine is imported: its libraries look their memory functions up
// as they are loaded.
const memory = loadQortinoMemory();

// node-llama-cpp is an ES module; tsc would turn a plain import() into
// require() for this CommonJS build.
const importEsm = new Function('specifier', 'return import(specifier)') as (
  specifier: string
) => Promise<any>;

type Loaded = {
  path: string;
  nCtx: number;
  model: any;
  context: any;
  sequence: any;
  chat: any;
  placement: QortinoModelPlacement;
  /** Asked for with the graphics card allowed ('auto') or not (false). */
  wantGpu: 'auto' | false;
};

let lib: any = null;
let llama: any = null;
let llamaGpu: 'auto' | false = 'auto';
let loaded: Loaded | null = null;
let running: AbortController | null = null;
/** Calls run one after another; cancel does not wait in line. */
let queue: Promise<unknown> = Promise.resolve();

function post(message: QortinoWorkerReply): void {
  parentPort?.postMessage(message);
}

function emit(event: 'token' | 'progress', payload: unknown): void {
  post({ type: QORTINO_WORKER_EVENT, event, payload });
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/**
 * What the engine said during this load, each line once: it tries a model
 * several times, and its errors only say that it failed.
 */
const engineSaid = new Set<string>();

function listenToEngine(level: string, message: string): void {
  const line = message.trim();
  if (!line) return;
  engineSaid.add(line);
  console.error(`[qortino] ${level}: ${line}`);
}

async function getLlama(): Promise<any> {
  if (llama) return llama;
  try {
    lib ??= await importEsm('node-llama-cpp');
    llama = await lib.getLlama({
      gpu: llamaGpu === false && !hasProcessorEngine() ? 'auto' : llamaGpu,
      logLevel: lib.LlamaLogLevel?.error ?? 'error',
      logger: listenToEngine,
    });
  } catch (error) {
    throw new Error(loadFailedMessage(engineFailure(error)));
  }
  return llama;
}

/** Runs models on the processor: its own engine, or the card not allowed. */
function isOnProcessor(instance: any): boolean {
  return instance.gpu === false || llamaGpu === false;
}

/**
 * At once when a model did not open: the engine waits forever for what it
 * failed to open, once that was garbage collected.
 */
async function disposeLlama(): Promise<void> {
  const current = llama;
  llama = null;
  await current?.dispose?.().catch(() => undefined);
}

async function disposeLoaded(): Promise<void> {
  const current = loaded;
  loaded = null;
  if (!current) return;
  await current.context?.dispose?.().catch(() => undefined);
  await current.model?.dispose?.().catch(() => undefined);
}

/** Why this engine puts none of a model on the graphics card. */
async function reasonOffCard(instance: any): Promise<QortinoOffCardReason> {
  if (instance.gpu === false) return 'no_card';
  // The engine for graphics cards also starts on a computer without one.
  const vram = await instance.getVramState().catch(() => null);
  return vram?.total === 0 ? 'no_card' : 'no_room';
}

type Opened = { model: any; context: any };

/** Tokens of conversation when the memory is short. */
const SMALL_WINDOW = 2048;

/** The engine measured what is free, and it is not enough. */
function isOutOfRoom(error: unknown): boolean {
  return error instanceof lib.InsufficientMemoryError;
}

function loadFile(
  instance: any,
  modelPath: string,
  options: object = {}
): Promise<any> {
  return instance.loadModel({
    modelPath,
    onLoadProgress: (percent: number) =>
      emit('progress', { stage: 'load', detail: '', percent }),
    ...options,
  });
}

/** A model without its conversation is let go of: another try needs the room. */
async function withContext(model: any, contextSize: number): Promise<Opened> {
  try {
    return { model, context: await model.createContext({ contextSize }) };
  } catch (error) {
    await model.dispose().catch(() => undefined);
    throw error;
  }
}

/**
 * The engine puts as many layers on the card as its free memory takes, also
 * when that leaves too little for the conversation: fewer layers then. Other
 * programs' share of the card is not counted as free.
 */
async function openOnCard(
  instance: any,
  modelPath: string,
  nCtx: number
): Promise<Opened> {
  try {
    return await withContext(await loadFile(instance, modelPath), nCtx);
  } catch (error) {
    if (!isOutOfRoom(error)) throw error;
    const gpuLayers = { fitContext: { contextSize: nCtx } };
    return withContext(
      await loadFile(instance, modelPath, { gpuLayers }),
      nCtx
    );
  }
}

/** With too little memory for the whole window, a smaller one still answers. */
async function openOnProcessor(
  instance: any,
  modelPath: string,
  nCtx: number
): Promise<Opened> {
  const load = () =>
    loadFile(
      instance,
      modelPath,
      instance.gpu === false ? {} : { gpuLayers: 0 }
    );
  const model = await load();
  try {
    return await withContext(model, nCtx);
  } catch (error) {
    if (nCtx <= SMALL_WINDOW) throw error;
    return withContext(await load(), SMALL_WINDOW);
  }
}

type LoadArgs = { path: string; nCtx?: number; gpu?: boolean };
type LoadReply = {
  loaded: boolean;
  path: string;
  loadMs: number;
} & QortinoModelPlacement;

/** The engine only says that the model failed to load. */
function loadFailure(error: unknown): QortinoLoadFailure | null {
  const refused = memory?.refusedBlock();
  if (refused) {
    const [needed, free] = refused;
    return { reason: 'memory', needed, free };
  }
  const log = [...engineSaid];
  if (isOutOfRoom(error) || log.some((line) => /\ballocat/i.test(line))) {
    return { reason: 'no_room' };
  }
  // A part of the model that is gone. Any other trouble with reading a file
  // (no permission, a broken disk) is told as the system tells it.
  const { code } = (error ?? {}) as { code?: string };
  if (code) return code === 'ENOENT' ? { reason: 'no_file' } : null;
  const said = errorMessage(error);
  const unexplained = /^Failed to load model/i.test(said);
  if (unexplained && !log.length) return { reason: 'unexplained' };
  if (unexplained || /\bGGUF\b/i.test(said)) {
    // "llama_model_load: error loading model: unknown …", and then once more
    // that it failed.
    const [cause = said] = log;
    return {
      reason: 'bad_file',
      detail: errorDetail(cause.replace(/^.*error loading model: /, '')),
    };
  }
  return null;
}

async function loadModel(args: LoadArgs): Promise<LoadReply> {
  // What an earlier load got around is not this one's.
  memory?.refusedBlock();
  engineSaid.clear();
  try {
    return await openModel(args);
  } catch (error) {
    const failure = isLoadFailedMessage(errorMessage(error))
      ? null
      : loadFailure(error);
    throw failure ? new Error(loadFailedMessage(failure)) : error;
  }
}

/** Tokens of the tiny model: any will do. */
const CHECK_TOKENS = [72, 101, 108, 108, 111];

/** Open a model and calculate with it, to see whether that works here. */
async function check(args: LoadArgs): Promise<QortinoCheckReply> {
  const startedAt = Date.now();
  const {
    loaded: _loaded,
    path: _path,
    loadMs: _ms,
    ...placement
  } = await loadModel({ ...args, nCtx: 512 });
  const { sequence } = requireLoaded();
  for await (const token of sequence.evaluate(CHECK_TOKENS)) {
    if (token !== undefined) break;
  }
  const instance = llama;
  const vram = await instance.getVramState().catch(() => null);
  return {
    ...placement,
    cards: await instance.getGpuDeviceNames().catch(() => []),
    cardMemory: { total: vram?.total ?? 0, free: vram?.free ?? 0 },
    engine: String(instance.llamaCppRelease?.release ?? ''),
    ms: Date.now() - startedAt,
  };
}

async function openModel(args: LoadArgs): Promise<LoadReply> {
  const nCtx = Math.max(512, Math.min(32_768, args.nCtx ?? 4096));
  const wantGpu = args.gpu === false ? false : 'auto';
  if (
    loaded &&
    loaded.path === args.path &&
    loaded.nCtx === nCtx &&
    loaded.wantGpu === wantGpu
  ) {
    return {
      loaded: true,
      path: args.path,
      loadMs: 0,
      ...loaded.placement,
    };
  }
  const startedAt = Date.now();
  await disposeLoaded();
  if (llamaGpu !== wantGpu) await disposeLlama();
  llamaGpu = wantGpu;
  emit('progress', { stage: 'load', detail: '', percent: 0 });

  let instance = await getLlama();
  let offCard: QortinoOffCardReason | undefined;
  let opened: Opened;
  try {
    try {
      opened = isOnProcessor(instance)
        ? await openOnProcessor(instance, args.path, nCtx)
        : await openOnCard(instance, args.path, nCtx);
    } catch (error) {
      // Not enough graphics memory, or a driver that would not take it: the
      // processor can still run it.
      if (isOnProcessor(instance)) throw error;
      const saidOnCard = [...engineSaid];
      engineSaid.clear();
      await disposeLlama();
      llamaGpu = false;
      offCard = isOutOfRoom(error) ? 'no_room' : 'failed';
      instance = await getLlama();
      try {
        opened = await openOnProcessor(instance, args.path, nCtx);
      } catch (second) {
        // On an Apple chip both are one engine, which may lose its voice when
        // it is started again.
        if (!engineSaid.size) {
          for (const line of saidOnCard) engineSaid.add(line);
        }
        throw second;
      }
    }
  } catch (error) {
    await disposeLlama();
    throw error;
  }
  if (wantGpu === 'auto') offCard ??= await reasonOffCard(instance);
  const { model, context } = opened;
  const sequence = context.getSequence();
  const chat = new lib.LlamaChat({ contextSequence: sequence });
  loaded = {
    path: args.path,
    nCtx,
    model,
    context,
    sequence,
    chat,
    placement: modelPlacement(instance.gpu, model, offCard),
    wantGpu,
  };
  return {
    loaded: true,
    path: args.path,
    loadMs: Date.now() - startedAt,
    ...loaded.placement,
  };
}

function requireLoaded(): Loaded {
  if (!loaded) throw new Error('Model is not loaded');
  return loaded;
}

/** How much is read at once: less costs speed, more is over the engine's batch. */
const MIN_PIECE = 64;
const MAX_PIECE = 512;

/**
 * Read a conversation ahead of the answer, in pieces of a second or a few: on a
 * processor this takes a while, so the page is told how far it is, and Stop
 * ends it before an answer. The engine goes on from what is read here.
 */
async function readAhead(
  { chat, context, model, sequence }: Loaded,
  chatHistory: any[],
  stage: 'warmup' | 'prefill',
  signal?: AbortSignal
): Promise<void> {
  emit('progress', { stage, detail: '', percent: 0 });
  const { contextText } = chat.chatWrapper.generateContextState({
    chatHistory,
  });
  const tokens: number[] = contextText.tokenize(model.tokenizer);
  // The engine makes a conversation shorter before it reads it, when this
  // window, which can be smaller than the one asked for, does not hold it.
  if (tokens.length + 1 >= context.contextSize) return;
  // It reads the last token itself, to go on from there.
  if (stage === 'prefill') tokens.pop();
  await sequence.adaptStateToTokens(tokens, false);
  const start: number = sequence.nextTokenIndex;
  let size = MIN_PIECE;
  for (let at = start; at < tokens.length && !signal?.aborted; ) {
    const piece = tokens.slice(at, at + size);
    const startedAt = Date.now();
    await sequence.evaluateWithoutGeneratingNewTokens(piece);
    const seconds = Math.max(1, Date.now() - startedAt) / 1000;
    at += piece.length;
    size = Math.round(piece.length / seconds);
    size = Math.max(MIN_PIECE, Math.min(MAX_PIECE, size));
    emit('progress', {
      stage,
      detail: '',
      percent: (at - start) / (tokens.length - start),
    });
  }
}

/** Read the system prompt ahead of the first question. */
async function warmup(args: {
  system: string;
}): Promise<{ ok: boolean; warmMs: number }> {
  const current = requireLoaded();
  if (!args.system) return { ok: true, warmMs: 0 };
  const startedAt = Date.now();
  await readAhead(current, [{ type: 'system', text: args.system }], 'warmup');
  return { ok: true, warmMs: Date.now() - startedAt };
}

type CompleteArgs = {
  system?: string;
  messages: Array<{ role: string; content: string }>;
  maxTokens?: number;
  temperature?: number;
  topK?: number;
  topP?: number;
  minP?: number;
  repeatPenalty?: number;
  presencePenalty?: number;
};

async function complete(
  args: CompleteArgs
): Promise<{ ok: boolean; text: string }> {
  const current = requireLoaded();
  const controller = new AbortController();
  running = controller;
  const history: any[] = [];
  if (args.system) history.push({ type: 'system', text: args.system });
  for (const message of args.messages || []) {
    if (message.role === 'assistant') {
      history.push({ type: 'model', response: [message.content] });
    } else if (message.role === 'system') {
      history.push({ type: 'system', text: message.content });
    } else {
      history.push({ type: 'user', text: message.content });
    }
  }
  history.push({ type: 'model', response: [] });

  let writing = false;
  let text = '';
  try {
    await readAhead(current, history, 'prefill', controller.signal);
    const penalty = args.repeatPenalty ?? 1;
    const result = await current.chat.generateResponse(history, {
      maxTokens: Math.max(16, Math.min(8192, args.maxTokens ?? 1024)),
      temperature: args.temperature ?? 0.7,
      topK: args.topK ?? 20,
      topP: args.topP ?? 0.8,
      minP: args.minP ?? 0,
      repeatPenalty:
        penalty > 1 || (args.presencePenalty ?? 0) > 0
          ? {
              penalty: Math.max(1, penalty),
              presencePenalty: args.presencePenalty ?? 0,
            }
          : false,
      // A model that thinks first (DeepSeek R1, Qwen3 hybrid): its thoughts
      // stay out of the answer, and do not get the whole window.
      budgets: { thoughtTokens: Math.max(256, Math.floor(current.nCtx / 3)) },
      signal: controller.signal,
      stopOnAbortSignal: true,
      onResponseChunk: (chunk: any) => {
        if (chunk.type === 'segment') {
          if (!writing) {
            emit('progress', { stage: 'thinking', detail: '', percent: 0 });
          }
          return;
        }
        if (!chunk.text) return;
        if (!writing) {
          writing = true;
          emit('progress', { stage: 'generate', detail: '', percent: 1 });
        }
        text += chunk.text;
        emit('token', { token: chunk.text, done: false });
      },
    });
    const response =
      typeof result?.response === 'string' ? result.response : text;
    emit('token', { token: '', done: true });
    if (controller.signal.aborted && !response.trim()) {
      throw new Error('cancelled');
    }
    return { ok: true, text: response };
  } catch (error) {
    const message = controller.signal.aborted
      ? 'cancelled'
      : errorMessage(error);
    emit('token', { token: '', done: true, error: message });
    throw new Error(message);
  } finally {
    if (running === controller) running = null;
  }
}

async function unload(): Promise<void> {
  running?.abort();
  await disposeLoaded();
}

function info(): Record<string, unknown> {
  return {
    loadedPath: loaded?.path ?? null,
    gpu: loaded?.placement.gpu ?? llama?.gpu ?? null,
    gpuLayers: loaded?.placement.gpuLayers ?? 0,
  };
}

/** Bumped by every cancel: a reply still waiting in line when Stop was pressed never starts. */
let cancelEpoch = 0;

function handle(request: QortinoWorkerRequest): void {
  if (request.op === 'cancel') {
    cancelEpoch += 1;
    running?.abort();
    post({ type: 'reply', id: request.id, ok: true, result: {} });
    return;
  }
  const epoch = cancelEpoch;
  const run = async () => {
    switch (request.op) {
      case 'check':
        return check(request.args as LoadArgs);
      case 'load':
        return loadModel(request.args as Parameters<typeof loadModel>[0]);
      case 'warmup':
        return warmup(request.args as { system: string });
      case 'complete':
        if (epoch !== cancelEpoch) {
          emit('token', { token: '', done: true, error: 'cancelled' });
          throw new Error('cancelled');
        }
        return complete(request.args as CompleteArgs);
      case 'unload':
        await unload();
        return {};
      case 'info':
        return info();
      default:
        throw new Error(`Unknown Qortino call: ${String(request.op)}`);
    }
  };
  const next = queue.then(run, run);
  queue = next.catch(() => undefined);
  next.then(
    (result) => post({ type: 'reply', id: request.id, ok: true, result }),
    (error) =>
      post({
        type: 'reply',
        id: request.id,
        ok: false,
        error: errorMessage(error),
      })
  );
}

parentPort?.on('message', (event) => {
  const request = event?.data as QortinoWorkerRequest;
  if (!request || typeof request !== 'object' || !request.id) return;
  handle(request);
});
