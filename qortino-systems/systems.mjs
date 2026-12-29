/**
 * Does Qortino run on this system? For the released Hub and for this branch.
 *   node systems.mjs hub <folder>             the released Hub for this system
 *   node systems.mjs model <folder>           Qortino's own model, checked
 *   node systems.mjs branch <hub> <folder> [<engine>]
 *       the released Hub with this branch's code, and with our engine from
 *       that folder in place of the ready-made one
 *   node systems.mjs run <name> <program> <app.asar> <model> [--check <electron>] [--no-runtime]
 *   node systems.mjs weak <program> <app.asar> <folder>   lighter models, five questions
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const require = createRequire(path.join(here, 'package.json'));
const RELEASE =
  'https://github.com/Qortal/Qortal-Hub/releases/download/v3.1.0/';
const HUBS = {
  'win32-x64': [
    'Qortal-Hub-Setup-win64.exe',
    '930647e1c5dc0778d7582b240fa70c3822541026aa8fd521a04f1472b7f4886d',
  ],
  darwin: [
    'Qortal-Hub-Setup-macOS.zip',
    'b0e02be50f74c3787cdd83721d09b6ccb9306e8c37d1438e576e5a03e6e45e05',
  ],
  'linux-x64': [
    'Qortal-Hub.AppImage',
    '7c2c776204b13ab4595b819166968cd10efcbab1cf590ea48bde25b3b7f361da',
  ],
  'linux-arm64': [
    'Qortal-Hub-arm64.AppImage',
    'b23e27460cd6eeeea453ad0794ce5532291aa6e11e867069f0f7edbf0c1ac4b7',
  ],
};
const PUBLIC_NODE = 'https://ext-node.qortal.link';
const HUGGING_FACE = 'https://huggingface.co';
/** The same file, whole, that Qortino's parts are split from. */
const WHOLE_MODEL = [
  'unsloth/Qwen3-4B-Instruct-2507-GGUF',
  'Qwen3-4B-Instruct-2507-Q4_K_M.gguf',
  '3605803b982cb64aead44f6c1b2ae36e3acdb41d8e46c8a94c6533bc4c67e597',
];
const LIGHTER_MODELS = [
  WHOLE_MODEL,
  [
    'unsloth/Qwen3.5-2B-GGUF',
    'Qwen3.5-2B-Q4_K_M.gguf',
    'aaf42c8b7c3cab2bf3d69c355048d4a0ee9973d48f16c731c0520ee914699223',
  ],
  [
    'unsloth/Qwen3-1.7B-GGUF',
    'Qwen3-1.7B-Q4_K_M.gguf',
    'b139949c5bd74937ad8ed8c8cf3d9ffb1e99c866c823204dc42c0d91fa181897',
  ],
  [
    'ibm-granite/granite-4.0-1b-GGUF',
    'granite-4.0-1b-Q4_K_M.gguf',
    '22ec0f9cc99a90185312de3c882c84e7bd6789bdd050389844380a01a831d7f1',
  ],
  [
    'unsloth/Qwen3.5-0.8B-GGUF',
    'Qwen3.5-0.8B-Q4_K_M.gguf',
    'bd258782e35f7f458f8aced1adc053e6e92e89bc735ba3be89d38a06121dc517',
  ],
];

const summary = (text) => {
  console.log(text);
  const file = process.env.GITHUB_STEP_SUMMARY;
  if (file) fs.appendFileSync(file, `${text}\n`);
};

async function sha256(file) {
  const hash = createHash('sha256');
  await pipeline(fs.createReadStream(file), hash);
  return hash.digest('hex');
}

/** Fetch a file, carrying on where a transfer broke off, and check it. */
async function fetchChecked(url, file, expected, tries = 6) {
  if (fs.existsSync(file) && (await sha256(file)) === expected) return;
  fs.rmSync(file, { force: true });
  for (let attempt = 1; ; attempt += 1) {
    try {
      const have = fs.existsSync(file) ? fs.statSync(file).size : 0;
      const response = await fetch(url, {
        headers: have ? { Range: `bytes=${have}-` } : {},
        signal: AbortSignal.timeout(20 * 60_000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      await pipeline(
        Readable.fromWeb(response.body),
        fs.createWriteStream(file, {
          flags: response.status === 206 ? 'a' : 'w',
        })
      );
      const got = await sha256(file);
      if (got === expected) return;
      fs.rmSync(file, { force: true });
      throw new Error(`sha256 is ${got}`);
    } catch (error) {
      console.log(`${path.basename(file)}, try ${attempt}: ${error.message}`);
      if (attempt >= tries) throw error;
      await new Promise((resolve) => setTimeout(resolve, attempt * 10_000));
    }
  }
}

function call(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: 'inherit', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} ended with ${result.status}`);
  }
}

/** Where things are in an unpacked Hub. */
function hubPaths(folder) {
  const [program, resources] = {
    win32: ['Qortal Hub.exe', 'resources'],
    darwin: [
      'Qortal Hub.app/Contents/MacOS/Qortal Hub',
      'Qortal Hub.app/Contents/Resources',
    ],
    linux: ['squashfs-root/qortal-hub', 'squashfs-root/resources'],
  }[process.platform];
  return {
    program: path.join(folder, program),
    resources: path.join(folder, resources),
  };
}

async function getHub(folder) {
  fs.mkdirSync(folder, { recursive: true });
  const [name, digest] =
    HUBS[process.platform] ?? HUBS[`${process.platform}-${process.arch}`];
  const file = path.resolve(folder, name);
  await fetchChecked(RELEASE + name, file, digest);
  const options = { cwd: folder, stdio: ['ignore', 'ignore', 'inherit'] };
  if (process.platform === 'win32') {
    call('7z', ['x', '-y', file, '$PLUGINSDIR/app-64.7z'], options);
    call('7z', ['x', '-y', path.join('$PLUGINSDIR', 'app-64.7z')], options);
  } else if (process.platform === 'darwin') {
    call('ditto', ['-x', '-k', file, '.'], options);
  } else {
    fs.chmodSync(file, 0o755);
    call(file, ['--appimage-extract'], options);
  }
  fs.rmSync(file);
  const { program, resources } = hubPaths(folder);
  for (const needed of [program, path.join(resources, 'app.asar')]) {
    if (!fs.existsSync(needed)) throw new Error(`Not in the Hub: ${needed}`);
  }
}

function transpiled(file) {
  const ts = require('typescript');
  return ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: {
      esModuleInterop: true,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
    },
  }).outputText;
}

/** A module of the page that needs nothing else, such as the manifest. */
function pageModule(name) {
  const code = transpiled(path.join(root, 'src/qortinoAgent', `${name}.ts`));
  const module = { exports: {} };
  new Function('module', 'exports', code)(module, module.exports);
  return module.exports;
}

async function getModel(folder) {
  fs.mkdirSync(folder, { recursive: true });
  const manifest = pageModule('manifest');
  const { parts } = manifest.QORTINO_MODEL_PUBLIC_NODE;
  try {
    for (const { filename, sha256: digest } of parts) {
      const { identifier, service } = manifest.PUBLISHED_QSHARE_FILES[filename];
      await fetchChecked(
        `${PUBLIC_NODE}/arbitrary/${service}/${encodeURIComponent('Qortino AI')}/${identifier}`,
        path.join(folder, filename),
        digest,
        4
      );
    }
    summary("Qortino's own model, from QDN, as in manifest.ts");
  } catch (error) {
    // Its parts are split from this file: the same weights.
    summary(`Not from QDN (${error.message}): the whole file it was made of`);
    fs.rmSync(folder, { recursive: true });
    fs.mkdirSync(folder);
    await getLighter(folder, WHOLE_MODEL);
  }
}

async function getLighter(folder, [repo, name, digest]) {
  const file = path.join(folder, name);
  await fetchChecked(
    `${HUGGING_FACE}/${repo}/resolve/main/${name}`,
    file,
    digest
  );
  return file;
}

/** The first part of the model in a folder. */
const firstPart = (folder) =>
  path.resolve(
    folder,
    fs
      .readdirSync(folder)
      .filter((f) => f.endsWith('.gguf'))
      .sort()[0]
  );

/** This branch's model process in the released Hub's archive. */
async function makeBranch(hub, folder, engine) {
  const asar = require('@electron/asar');
  const { resources } = hubPaths(hub);
  const app = path.join(folder, 'app');
  fs.rmSync(folder, { recursive: true, force: true });
  fs.mkdirSync(folder, { recursive: true });
  asar.extractAll(path.join(resources, 'app.asar'), app);
  const source = path.join(root, 'electron/src');
  for (const name of fs.readdirSync(source)) {
    if (!/^qortino-llm.*\.ts$/.test(name) || name.includes('.test.')) continue;
    fs.writeFileSync(
      path.join(app, 'build/src', name.replace(/ts$/, 'js')),
      transpiled(path.join(source, name))
    );
  }
  if (process.platform === 'linux') {
    const { buildQortinoMemory } =
      await import('../electron/scripts/build-qortino-memory.mjs');
    const problem = buildQortinoMemory(
      path.join(app, 'build/qortino-memory.node')
    );
    if (problem) throw new Error(problem);
  }
  for (const name of engine ? ['win-x64', 'win-x64-vulkan'] : []) {
    const theirs = path.join(
      app,
      'node_modules/@node-llama-cpp',
      name,
      'bins',
      name
    );
    fs.rmSync(theirs, { recursive: true });
    const ours = path.join(engine, name);
    if (fs.existsSync(ours)) fs.cpSync(ours, theirs, { recursive: true });
    else console.log(`>>> There is no ${name} of ours.`);
  }
  const archive = path.join(folder, 'app.asar');
  await asar.createPackageWithOptions(app, archive, {
    unpack: '{*.node,*.dll,*.dylib,*.so,*.so.*,*.metal,*.metallib}',
  });
  fs.rmSync(app, { recursive: true });
}

const said = (output) =>
  output
    .split(/\r?\n/)
    .filter((line) => line.startsWith('@@'))
    .map((line) => JSON.parse(line.slice(2)));

function start(program, args, env, minutes) {
  const result = spawnSync(program, args, {
    encoding: 'utf8',
    env,
    maxBuffer: 64 * 1024 * 1024,
    timeout: minutes * 60_000,
  });
  const steps = said(result.stdout ?? '');
  const code = result.signal ?? result.status;
  console.log(JSON.stringify({ args: args.slice(1), code, steps }, null, 1));
  console.log((result.stderr ?? '').slice(-3000));
  return { code, steps, timedOut: result.error?.code === 'ETIMEDOUT' };
}

const cell = (text) =>
  String(text).replace(/\s+/g, ' ').replaceAll('|', '\\|').slice(0, 220);

function environment(noRuntime) {
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
  if (noRuntime) {
    // Other programs' folders may hold Microsoft's files too.
    const windows = process.env.SystemRoot;
    for (const name of Object.keys(env)) {
      if (/^path$/i.test(name)) delete env[name];
    }
    env.Path = `${windows}\\System32;${windows}`;
  }
  return env;
}

const HELLO = ['Say hello in one short sentence.'];

function run(name, program, archive, model, { check, noRuntime }) {
  summary(`\n### ${name}\n`);
  summary('| model | allowed | runs on | first word | words/s | outcome |');
  summary('| --- | --- | --- | --- | --- | --- |');
  const env = environment(noRuntime);
  const tiny = path.join(os.tmpdir(), 'qortino-tiny.gguf');
  const made = { exports: {} };
  new Function(
    'module',
    'exports',
    'require',
    transpiled(path.join(root, 'electron/src/qortino-llm-tiny-model.ts'))
  )(made, made.exports, require);
  fs.writeFileSync(tiny, made.exports.tinyModel());
  const system = pageModule('persona').buildSystemPrompt('normal');
  for (const [label, file] of [
    ['tiny', tiny],
    ['Qortino', firstPart(model)],
  ]) {
    for (const gpu of [undefined, false]) {
      const settings =
        label === 'tiny'
          ? { model: file, gpu, nCtx: 512, questions: HELLO, maxTokens: 8 }
          : { model: file, gpu, system, questions: HELLO, maxTokens: 60 };
      const { code, steps, timedOut } = start(
        program,
        [
          path.join(here, 'model-process.cjs'),
          path.resolve(archive),
          JSON.stringify(settings),
        ],
        env,
        15
      );
      const load = steps.find(({ step }) => step === 'load');
      const answer = steps.find(({ step }) => step === 'answer');
      const problem = [load, answer, steps.at(-1)].find((step) => step?.error);
      const outcome = answer?.ok
        ? label === 'tiny'
          ? 'works'
          : `works: ${answer.text}`
        : timedOut
          ? 'no answer in 15 minutes'
          : (problem?.error ?? `ended with ${code}`);
      summary(
        `| ${[
          label,
          gpu === false ? 'processor' : 'graphics card',
          load?.ok ? load.gpu || 'processor' : '-',
          answer?.ok ? `${(answer.firstWordMs / 1000).toFixed(1)} s` : '-',
          answer?.ok && label !== 'tiny' ? answer.wordsPerSecond : '-',
          outcome,
        ]
          .map(cell)
          .join(' | ')} |`
      );
    }
  }
  if (check) {
    const plain = { ...env };
    delete plain.ELECTRON_RUN_AS_NODE;
    const args = [path.join(here, 'check-main.cjs'), path.resolve(archive)];
    if (process.platform === 'linux') args.unshift('--no-sandbox');
    const { code, steps } = start(check, args, plain, 6);
    const [result] = steps;
    summary(
      `\nThe check before the download: **${
        result?.ok ? 'can run' : (result?.failure ?? result?.error ?? code)
      }**\n\n\`\`\`text\n${result?.report ?? ''}\n\`\`\``
    );
  }
}

const NOTES = `[Curated FAQ · qortal] Q: What is minting on Qortal?
A: On Qortal, minting replaces mining. Accounts with minting rights run a full node that stays online, and every online minter shares in each block's reward. Your share grows with your level, which rises with time spent minting.

[Curated FAQ · qortal] Q: How do I become a minter?
A: 1. Register a Qortal name and keep a little QORT for fees. 2. Run a full node in Qortal Hub that stays synced and online. 3. A Level 5+ minter who knows your work nominates you in Q-Mintership (you cannot nominate yourself). 4. Minter Admins vote.`;
const QUESTIONS = [
  `${NOTES}\n\nQuestion: Can I start minting tomorrow if I buy a fast computer?`,
  'My hand is cut and bleeding. What should I do first?',
  'Erkläre in drei Sätzen, was eine Blockchain ist.',
  'A train leaves at 14:35 and arrives at 17:10. How long is the trip, and what does it cost at 0.12 per km for 240 km?',
  'Write a friendly message to a neighbour asking them to water my plants for a week.',
];

/** How fast lighter models are on a weak computer, and how well they answer. */
async function weak(program, archive, folder) {
  fs.mkdirSync(folder, { recursive: true });
  const system = pageModule('persona').buildSystemPrompt('normal');
  for (const model of LIGHTER_MODELS) {
    const file = await getLighter(folder, model);
    const size = (fs.statSync(file).size / 1e9).toFixed(2);
    const { code, steps } = start(
      program,
      [
        path.join(here, 'model-process.cjs'),
        path.resolve(archive),
        JSON.stringify({
          model: path.resolve(file),
          gpu: false,
          system,
          questions: QUESTIONS,
          maxTokens: 300,
        }),
      ],
      environment(false),
      40
    );
    const warm = steps.find(({ step }) => step === 'warmup');
    summary(`\n### ${model[1]}, ${size} GB\n`);
    summary(
      `Ended with ${code}. Instructions read in ${warm ? (warm.warmMs / 1000).toFixed(1) : '-'} s.\n`
    );
    for (const answer of steps.filter(({ step }) => step === 'answer')) {
      const question = answer.question.split('Question: ').at(-1);
      summary(
        `**${question}** (first word after ${((answer.firstWordMs ?? 0) / 1000).toFixed(1)} s, ${answer.wordsPerSecond} words/s)\n`
      );
      summary(`> ${(answer.text ?? answer.error).replace(/\n/g, '\n> ')}\n`);
    }
    fs.rmSync(file);
  }
}

const [command, ...args] = process.argv.slice(2);
const option = (name) => {
  const at = args.indexOf(name);
  return at < 0 ? undefined : args[at + 1];
};
if (command === 'hub') await getHub(args[0]);
else if (command === 'model') await getModel(args[0]);
else if (command === 'branch') await makeBranch(args[0], args[1], args[2]);
else if (command === 'run') {
  run(args[0], args[1], args[2], args[3], {
    check: option('--check'),
    noRuntime: args.includes('--no-runtime'),
  });
} else if (command === 'weak') await weak(args[0], args[1], args[2]);
else throw new Error('hub, model, branch, run or weak');
