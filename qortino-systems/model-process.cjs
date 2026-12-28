// Runs a packaged Hub's own model process. With the packaged program and
// ELECTRON_RUN_AS_NODE=1:
//   <program> model-process.cjs <path-to-app.asar> <settings as JSON>
// settings: { model, gpu, nCtx, system, questions, maxTokens }
// Prints one line of JSON for each step, so that a crash leaves what was done.
const { EventEmitter } = require('node:events');
const path = require('node:path');

const archive = path.resolve(process.argv[2]);
const settings = JSON.parse(process.argv[3]);
const say = (step, outcome) =>
  process.stdout.write(`@@${JSON.stringify({ step, ...outcome })}\n`);

const port = new EventEmitter();
const waiting = new Map();
let firstAt = 0;
let pieces = 0;
port.postMessage = (message) => {
  if (message.type === 'reply') {
    waiting.get(message.id)?.(message);
  } else if (message.event === 'token' && message.payload.token) {
    firstAt ||= Date.now();
    pieces += 1;
  }
};
process.parentPort = port;
let calls = 0;
const call = (op, args) =>
  new Promise((resolve) => {
    const id = `t${(calls += 1)}`;
    waiting.set(id, resolve);
    port.emit('message', { data: { id, op, args } });
  });
const outcome = (reply) =>
  reply.ok ? { ok: true, ...reply.result } : { ok: false, error: reply.error };

(async () => {
  say('start', {
    system: `${process.platform} ${process.arch}`,
    electron: process.versions.electron,
  });
  require(path.join(archive, 'build/src/qortino-llm-worker.js'));
  const {
    gpu,
    maxTokens = 120,
    model,
    nCtx = 4096,
    questions,
    system,
  } = settings;
  const loaded = await call('load', { path: model, nCtx, gpu });
  say('load', outcome(loaded));
  if (!loaded.ok) process.exit(3);
  if (system) say('warmup', outcome(await call('warmup', { system })));
  for (const question of questions) {
    firstAt = 0;
    pieces = 0;
    const askedAt = Date.now();
    const reply = await call('complete', {
      system,
      messages: [{ role: 'user', content: question }],
      maxTokens,
      temperature: 0.7,
    });
    const seconds = (Date.now() - firstAt) / 1000;
    const text = reply.result?.text ?? '';
    say('answer', {
      ...outcome(reply),
      question,
      firstWordMs: firstAt ? firstAt - askedAt : null,
      wordsPerSecond: firstAt
        ? +(text.trim().split(/\s+/).length / seconds).toFixed(1)
        : null,
      pieces,
    });
  }
  process.exit(0);
})().catch((error) => {
  say('failed', { error: String(error?.stack ?? error).slice(0, 600) });
  process.exit(4);
});
