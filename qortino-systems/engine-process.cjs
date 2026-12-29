// One test of Qortino's engine inside a packaged Hub's program, with
// ELECTRON_RUN_AS_NODE=1:
//   <program> engine-process.cjs <test> <path-to-app.asar> <settings as JSON>
// Prints one line of JSON for each step, so that a crash leaves what was done.
const { EventEmitter } = require('node:events');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const [, , test, given, json] = process.argv;
const archive = path.resolve(given);
const settings = JSON.parse(json);
const say = (step, outcome) =>
  process.stdout.write(`@@${JSON.stringify({ step, ...outcome })}\n`);
const megabytes = () => Math.round(process.memoryUsage().rss / 1e6);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The engine's parts in this process, and which C and C++ runtime is. */
function libraries() {
  process.report.excludeNetwork = true;
  const names = process.report
    .getReport()
    .sharedObjects.map((file) => path.win32.basename(file));
  const matching = (pattern) => names.filter((name) => pattern.test(name));
  return {
    parts: matching(/^(?:ggml|llama)/i),
    runtime: matching(/^(?:concrt|msvcp|msvcr|ucrtbase|vcomp|vcruntime)/i),
  };
}

/** node-llama-cpp itself, without Hub's code around it. */
async function getLlama(gpu = settings.gpu) {
  const lib = await import(
    pathToFileURL(
      path.join(archive, 'node_modules/node-llama-cpp/dist/index.js')
    ).href
  );
  return lib.getLlama({
    gpu: gpu ?? 'auto',
    logLevel: lib.LlamaLogLevel.error,
    logger: (level, line) => console.error(level, line),
  });
}

async function openModel() {
  const llama = await getLlama();
  const { gpuLayers, model: modelPath, nCtx = 512 } = settings;
  const model = await llama.loadModel({ modelPath, gpuLayers });
  const context = await model.createContext({ contextSize: nCtx });
  return { llama, model, sequence: context.getSequence() };
}

/** Hub's own model process, as Hub talks to it. */
function hubProcess() {
  const port = new EventEmitter();
  const waiting = new Map();
  const listeners = new Set();
  port.postMessage = (message) => {
    if (message.type === 'reply') waiting.get(message.id)?.(message);
    else for (const listener of listeners) listener(message);
  };
  process.parentPort = port;
  require(path.join(archive, 'build/src/qortino-llm-worker.js'));
  let calls = 0;
  const call = (op, args = {}) =>
    new Promise((resolve) => {
      const id = `t${(calls += 1)}`;
      waiting.set(id, resolve);
      port.emit('message', { data: { id, op, args } });
    });
  const ask = (question, maxTokens) =>
    call('complete', {
      messages: [{ role: 'user', content: question }],
      maxTokens,
      temperature: 0,
    });
  return { ask, call, listeners };
}

const short = (reply) =>
  reply.ok
    ? { ok: true, text: reply.result?.text }
    : { ok: false, error: reply.error };

const TESTS = {
  /** The numbers the model ends with: right ones show right calculations. */
  async numbers() {
    const { llama, model, sequence } = await openModel();
    const tokens = settings.tokens ?? model.tokenize(settings.prompt, true);
    const results = await sequence.controlledEvaluate([
      ...tokens.slice(0, -1),
      [tokens.at(-1), { generateNext: { logits: true } }],
    ]);
    const { logits } = results.at(-1).next;
    say('numbers', {
      cores: llama.cpuMathCores,
      cards: await llama.getGpuDeviceNames().catch(() => []),
      features: llama.systemInfo,
      gpu: llama.gpu,
      layers: model.gpuLayers,
      ...libraries(),
      numbers: [...logits]
        .sort(([one], [other]) => one - other)
        .map(([, number]) => +number.toFixed(4)),
    });
  },

  /** What an engine says while it starts, when node-llama-cpp gives up. */
  async start() {
    const engine = require(settings.file);
    const everything = 6;
    engine.setLogger((level, line) => console.error(level, line.trimEnd()));
    engine.setLoggerLogLevel(everything);
    for (const [name, ...given] of [
      ['loadBackends', path.dirname(settings.file)],
      ['getGpuType'],
      ['init'],
      ['getGpuDeviceInfo'],
      ['ensureGpuDeviceIsSupported'],
    ]) {
      console.error(name, await engine[name](...given));
    }
  },

  /** Tokens for each second: reading a prompt, then writing. */
  async speed() {
    const openedAt = performance.now();
    const { llama, model, sequence } = await openModel();
    const tokens = model.tokenize(settings.prompt, true);
    say('open', {
      ms: Math.round(performance.now() - openedAt),
      cores: llama.cpuMathCores,
      gpu: llama.gpu,
      ...libraries(),
    });
    for (let round = 0; round < settings.rounds; round += 1) {
      await sequence.clearHistory();
      let startedAt = performance.now();
      await sequence.evaluateWithoutGeneratingNewTokens(tokens.slice(0, -1));
      const readSeconds = (performance.now() - startedAt) / 1000;
      const written = [];
      startedAt = performance.now();
      const writing = sequence.evaluate([tokens.at(-1)], { temperature: 0 });
      for await (const token of writing) {
        written.push(token);
        if (written.length >= settings.newTokens) break;
      }
      const writeSeconds = (performance.now() - startedAt) / 1000;
      const text = model.detokenize(written);
      say('speed', {
        read: (tokens.length - 1) / readSeconds,
        write: written.length / writeSeconds,
        words: text.trim().split(/\s+/).length / writeSeconds,
        text,
      });
    }
  },

  /** Hub's check before the download, with a file that may be damaged. */
  async file() {
    const { file: path, gpu } = settings;
    const reply = await hubProcess().call('check', { path, gpu });
    say('file', { ok: reply.ok, error: reply.error });
  },

  async loads() {
    const { ask, call } = hubProcess();
    for (let time = 1; time <= settings.times; time += 1) {
      const loaded = await call('load', {
        path: settings.model,
        gpu: settings.gpu,
      });
      const answer = loaded.ok ? await ask('Say hello.', 16) : loaded;
      const during = megabytes();
      await call('unload');
      say('load', { time, ...short(answer), during, after: megabytes() });
      if (!answer.ok) return;
    }
  },

  /** Stop while it writes, stop while it reads, and an answer after each. */
  async stop() {
    const { ask, call, listeners } = hubProcess();
    const loaded = await call('load', {
      path: settings.model,
      gpu: settings.gpu,
    });
    if (!loaded.ok) return say('stop', short(loaded));
    const stopped = async (when, question) => {
      let stoppedAt = 0;
      let words = 0;
      const stop = () => {
        stoppedAt ||= performance.now();
        void call('cancel');
      };
      const listener = (message) => {
        if (message.event !== 'token') return;
        words += 1;
        if (when === 'writing' && words === 5) stop();
      };
      listeners.add(listener);
      const reply = ask(question, 400);
      if (when === 'reading') await pause(1500).then(stop);
      const outcome = short(await reply);
      const ms = Math.round(performance.now() - stoppedAt);
      listeners.delete(listener);
      say('stop', { when, ms, ...outcome });
      say('after', { when, ...short(await ask('What is 2 + 3?', 24)) });
    };
    await stopped('writing', 'Tell a long story about a lighthouse.');
    await stopped(
      'reading',
      `${'The boat went out and came back again. '.repeat(300)}\nWhat happened?`
    );
  },

  /** The setting for the graphics card turned off and on again. */
  async switches() {
    const { ask, call } = hubProcess();
    for (const gpu of [undefined, false, undefined, false]) {
      const loaded = await call('load', { path: settings.model, gpu });
      const answer = loaded.ok
        ? await ask('What is 2 + 3?', settings.maxTokens ?? 24)
        : loaded;
      say('switch', { allowed: gpu !== false, ...short(answer) });
    }
    say('switched', libraries());
  },

  /** Thrown in one library of the engine, and caught in another. */
  async thrown() {
    const bindings = (await getLlama())._bindings;
    const attempts = {
      'a right template': () =>
        new bindings.AddonJinjaRenderer('{{ a }}!').render({ a: 'yes' }),
      'a template without its end': () =>
        new bindings.AddonJinjaRenderer('{% if %}').render({}),
      'a template that gives up': () =>
        new bindings.AddonJinjaRenderer("{{ raise_exception('no') }}").render(
          {}
        ),
      'a text that a grammar allows': () =>
        new bindings.AddonGrammar('root ::= "ab"').isTextCompatible('ab'),
      'a text that a grammar does not allow': () =>
        new bindings.AddonGrammar('root ::= "ab"').isTextCompatible('xyz'),
      'a grammar without its end': () =>
        new bindings.AddonGrammar('root ::= ('),
    };
    for (const [name, attempt] of Object.entries(attempts)) {
      let outcome;
      try {
        outcome = `gives ${JSON.stringify(attempt())}`;
      } catch (error) {
        outcome = `says ${error.message}`;
      }
      say('thrown', { name, outcome });
    }
  },
};

TESTS[test]().then(
  () => {
    say('end');
    process.exit(0);
  },
  (error) => {
    say('failed', { error: String(error?.stack ?? error).slice(0, 600) });
    process.exit(4);
  }
);
