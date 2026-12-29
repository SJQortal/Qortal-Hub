/**
 * Our engine for Windows beside the ready-made one: what each needs, how fast
 * each is, and what each does with trouble.
 *   node engine.mjs needs <name=folder>...
 *   node engine.mjs speed <rounds> <name=app.asar>...
 *   node engine.mjs kinds <name=app.asar>...
 *   node engine.mjs trouble <name=app.asar>...
 *   node engine.mjs card <name=app.asar>...
 *   node engine.mjs end <name=app.asar>...
 *   node engine.mjs elsewhere <name=app.asar>...
 * All but the first take the packaged program from PROGRAM and Qortino's own
 * model from the folder MODEL.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const require = createRequire(path.join(here, 'package.json'));

const tell = (text) => {
  console.log(text.replace(/^/gm, '>>> '));
  const file = process.env.GITHUB_STEP_SUMMARY;
  if (file) fs.appendFileSync(file, `${text}\n`);
};
const cell = (text) =>
  String(text).replace(/\s+/g, ' ').replaceAll('|', '\\|').slice(0, 260);
const row = (...cells) => tell(`| ${cells.map(cell).join(' | ')} |`);
const table = (...titles) => {
  row(...titles);
  row(...titles.map(() => '---'));
};
const median = (numbers) =>
  [...numbers].sort((one, other) => one - other)[numbers.length >> 1];
const megabytes = (bytes) => (bytes / 1e6).toFixed(1);

function runTest(
  test,
  archive,
  settings,
  { always = false, env = {}, minutes = 10 } = {}
) {
  const program = process.env.PROGRAM;
  const result = spawnSync(
    program,
    [
      path.join(here, 'engine-process.cjs'),
      test,
      archive,
      JSON.stringify(settings),
    ],
    {
      encoding: 'utf8',
      env: { ...process.env, ...env, ELECTRON_RUN_AS_NODE: '1' },
      maxBuffer: 256 * 1024 * 1024,
      timeout: minutes * 60_000,
    }
  );
  const steps = (result.stdout ?? '')
    .split(/\r?\n/)
    .filter((line) => line.startsWith('@@'))
    .map((line) => JSON.parse(line.slice(2)));
  const code = result.signal ?? result.status;
  if (code !== 0 || always) {
    console.log(test, archive, 'ended with', code, result.error ?? '');
    console.log((result.stderr ?? '').slice(-6000));
  }
  return {
    code: Math.abs(code) > 255 ? `0x${(code >>> 0).toString(16)}` : code,
    failure: steps.find(({ step }) => step === 'failed')?.error,
    find: (name) => steps.find(({ step }) => step === name),
    all: (name) => steps.filter(({ step }) => step === name),
  };
}

const engines = (args) =>
  args.map((arg) => {
    const [, name, where] = /^([^=]+)=(.*)$/.exec(arg);
    return { name, where: path.resolve(where) };
  });

function ownModel() {
  const folder = process.env.MODEL;
  const [first] = fs
    .readdirSync(folder)
    .filter((name) => name.endsWith('.gguf'))
    .sort();
  return path.resolve(folder, first);
}

function branchModule(file) {
  const ts = require('typescript');
  const { outputText } = ts.transpileModule(
    fs.readFileSync(path.join(root, file), 'utf8'),
    {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2020,
      },
    }
  );
  const made = { exports: {} };
  new Function('module', 'exports', 'require', outputText)(
    made,
    made.exports,
    require
  );
  return made.exports;
}

const tinyModel = () =>
  branchModule('electron/src/qortino-llm-tiny-model.ts').tinyModel();
function tinyFile() {
  const file = path.join(os.tmpdir(), 'qortino-tiny.gguf');
  fs.writeFileSync(file, tinyModel());
  return file;
}
const TINY_TOKENS = [72, 101, 108, 108, 111, 33, 7, 200, 13, 90];

/** As Qwen3 is asked, with Qortino's own instructions. */
function prompt(question, length) {
  const system = branchModule('src/qortinoAgent/persona.ts')
    .buildSystemPrompt('normal')
    .slice(0, length);
  return (
    `<|im_start|>system\n${system}<|im_end|>\n` +
    `<|im_start|>user\n${question}<|im_end|>\n<|im_start|>assistant\n`
  );
}

function needs(args) {
  const {
    neededLibraries,
  } = require('../electron/scripts/verify-qortino-windows.cjs');
  for (const { name, where } of engines(args)) {
    const files = fs.readdirSync(where).sort();
    const size = (file) => fs.statSync(path.join(where, file)).size;
    const total = files.reduce((sum, file) => sum + size(file), 0);
    tell(`\n### ${name}: ${files.length} files, ${megabytes(total)} MB\n`);
    table('file', 'MB', 'needs');
    for (const file of files) {
      const needed = /\.(?:dll|node)$/.test(file)
        ? neededLibraries(path.join(where, file)).join(' ')
        : fs.readFileSync(path.join(where, file), 'utf8');
      row(file, megabytes(size(file)), needed);
    }
  }
}

/** The last engine is the one that the others are compared with. */
function speed([rounds, ...args]) {
  const all = engines(args);
  const settings = {
    gpu: false,
    model: ownModel(),
    nCtx: 2048,
    newTokens: 96,
    prompt: prompt('Tell a long story about a lighthouse.', 1500),
    rounds: 2,
  };
  const results = new Map(all.map(({ name }) => [name, []]));
  tell(`\n### Speed on ${os.cpus()[0].model}, ${os.cpus().length} threads\n`);
  table('engine', 'part', 'cores', 'opened', 'reads', 'writes', 'words', 'end');
  for (let round = 0; round < Number(rounds); round += 1) {
    // One first, then the other: a computer gets slower and faster in between.
    for (const { name, where } of round % 2 ? [...all].reverse() : all) {
      const { code, failure, ...test } = runTest('speed', where, settings, {
        minutes: 15,
      });
      const open = test.find('open');
      results.get(name).push(...test.all('speed'));
      const each = (key) =>
        test
          .all('speed')
          .map((result) => result[key].toFixed(1))
          .join(', ');
      row(
        name,
        open?.parts.filter((part) => part.startsWith('ggml-cpu')).join(' '),
        open?.cores,
        `${(open?.ms / 1000).toFixed(1)} s`,
        `${each('read')} tokens/s`,
        `${each('write')} tokens/s`,
        `${each('words')}/s`,
        failure ?? code
      );
    }
  }
  const middle = all.map(({ name }) => {
    const got = results.get(name);
    const of = (key) => median(got.map((result) => result[key])) ?? NaN;
    return {
      name,
      read: of('read'),
      write: of('write'),
      text: got[0]?.text,
    };
  });
  const last = middle.at(-1);
  // Each writes another text after a while: words are counted in one of them.
  const perToken =
    (last.text ?? '').trim().split(/\s+/).length / settings.newTokens;
  for (const engine of middle) engine.words = engine.write * perToken;
  const compared = (engine, key) =>
    `${engine[key].toFixed(1)} (${((engine[key] / last[key]) * 100).toFixed(0)} %)`;
  tell('\nIn the middle:\n');
  table('engine', 'reads tokens/s', 'writes tokens/s', 'words/s', 'text');
  for (const engine of middle) {
    row(
      engine.name,
      compared(engine, 'read'),
      compared(engine, 'write'),
      compared(engine, 'words'),
      engine.text
    );
  }
}

const engineFolder = (archive, engine = 'win-x64') =>
  path.join(
    `${archive}.unpacked`,
    'node_modules/@node-llama-cpp',
    engine,
    'bins',
    engine
  );
const isPart = (name) => /^ggml-cpu-.*\.dll$/.test(name);

/** The engine with the part for one kind of processor and no other. */
function withOnly(archive, part, work) {
  const folder = engineFolder(archive);
  const away = `${folder}-away`;
  fs.mkdirSync(away, { recursive: true });
  for (const name of fs.readdirSync(folder).filter(isPart)) {
    fs.renameSync(path.join(folder, name), path.join(away, name));
  }
  try {
    fs.copyFileSync(path.join(away, part), path.join(folder, part));
    return work();
  } finally {
    fs.rmSync(path.join(folder, part), { force: true, maxRetries: 5 });
    for (const name of fs.readdirSync(away)) {
      fs.renameSync(path.join(away, name), path.join(folder, name));
    }
  }
}

/** How far the numbers of two engines are from each other. */
function difference(one, other) {
  if (!one || !other || one.length !== other.length) return '-';
  const largest = Math.max(...one.map((n, at) => Math.abs(n - other[at])));
  const range = Math.max(...other) - Math.min(...other);
  return `${((largest / range) * 100).toFixed(2)} %`;
}

function kinds(args) {
  const both = engines(args);
  const tiny = tinyFile();
  const parts = fs.readdirSync(engineFolder(both[0].where)).filter(isPart);
  tell(`\n### Each kind of processor, on ${os.cpus()[0].model}\n`);
  table('part', 'numbers apart', 'engine', 'reads', 'writes', 'text');
  const reference = {};
  for (const part of parts) {
    const results = both.map(({ name, where }) =>
      withOnly(where, part, () => {
        const { code, failure, find } = runTest('numbers', where, {
          gpu: false,
          model: tiny,
          tokens: TINY_TOKENS,
        });
        const numbers = find('numbers');
        if (!numbers) return { name, outcome: failure ?? `ended: ${code}` };
        const real = runTest(
          'speed',
          where,
          {
            gpu: false,
            model: ownModel(),
            nCtx: 1024,
            newTokens: 24,
            prompt: prompt('Name three colours of the sea.', 60),
            rounds: 1,
          },
          { minutes: 12 }
        );
        return {
          name,
          numbers: numbers.numbers,
          speed: real.find('speed'),
          outcome: real.failure ?? `ended: ${real.code}`,
        };
      })
    );
    reference.numbers ??= results.at(-1).numbers;
    const apart =
      `${difference(results[0].numbers, results.at(-1).numbers)}, ` +
      `theirs from their first ${difference(results.at(-1).numbers, reference.numbers)}`;
    for (const { name, outcome, speed: got } of results) {
      row(
        part,
        apart,
        name,
        got ? got.read.toFixed(1) : '-',
        got ? got.write.toFixed(1) : '-',
        got?.text ?? outcome
      );
    }
  }
}

/** The same noise each time (mulberry32). */
function random(seed) {
  let state = seed;
  return (limit) => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return Math.floor((((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296) * limit);
  };
}

function damagedFiles(folder) {
  const model = tinyModel();
  const pick = random(20_261_229);
  const renamed = (from, to) => {
    const copy = Buffer.from(model);
    for (let at = copy.indexOf(from); at >= 0; at = copy.indexOf(from, at)) {
      at += copy.write(to, at);
    }
    return copy;
  };
  const files = {
    'right one': model,
    empty: Buffer.alloc(0),
    'ten bytes': model.subarray(0, 10),
    'cut in its list': model.subarray(0, 3000),
    'cut in half': model.subarray(0, model.length >> 1),
    'its end gone': model.subarray(0, model.length - 100),
    'only noise': Buffer.from(Array.from({ length: 100_000 }, () => pick(256))),
    'another file': Buffer.from('hello\n'.repeat(1000)),
    'unknown model': renamed('qwen3', 'qwen9'),
    'a part missing': renamed('blk.1.ffn_up', 'blk.1.ffn_uq'),
  };
  for (let count = 1; count <= 60; count += 1) {
    const copy = Buffer.from(model);
    const at = pick(8000);
    for (let byte = 0; byte < 8; byte += 1) copy[at + byte] = pick(256);
    files[`noise ${count}`] = copy;
  }
  fs.mkdirSync(folder, { recursive: true });
  return Object.entries(files).map(([name, bytes]) => {
    const file = path.join(folder, `${name}.gguf`);
    fs.writeFileSync(file, bytes);
    return file;
  });
}

/** What each file ends in, in a process of its own, as in Hub. */
const outcomes = (archive, files) =>
  files.map((file) => {
    const { code, find } = runTest('file', archive, { file, gpu: false });
    const { error, ok } = find('file') ?? { error: 'nothing said' };
    return `${ok ? 'opens' : error}${code === 0 ? '' : `, ended: ${code}`}`;
  });

function trouble(args) {
  const both = engines(args);
  const model = ownModel();
  const tiny = tinyFile();

  // A folder as the one of somebody with such a name.
  const files = damagedFiles(path.join(os.tmpdir(), 'Jürgen Ł 灯台'));
  // A real file whose download broke off.
  const broken = path.join(path.dirname(files[0]), 'a real one, cut.gguf');
  const start = Buffer.alloc(Math.min(3e8, fs.statSync(model).size >> 1));
  const from = fs.openSync(model, 'r');
  fs.readSync(from, start, 0, start.length, 0);
  fs.closeSync(from);
  fs.writeFileSync(broken, start);
  files.push(broken);
  const found = both.map(({ where }) => outcomes(where, files));
  tell('\n### Damaged files\n');
  table('file', ...both.map(({ name }) => name));
  let same = 0;
  files.forEach((file, at) => {
    const each = found.map((list) => list[at]);
    const isSame = each.every((outcome) => outcome === each[0]);
    if (isSame) same += 1;
    const name = path.basename(file, '.gguf');
    if (!isSame || !name.startsWith('noise')) row(name, ...each);
  });
  const ending = found.map(
    (list) => list.filter((outcome) => outcome.includes(', ended: ')).length
  );
  tell(
    `\n${same} of ${files.length} end the same way. Processes ended: ` +
      `${both.map(({ name }, at) => `${name} ${ending[at]}`).join(', ')}.`
  );

  tell('\n### Thrown in one library, caught in another\n');
  table('what', ...both.map(({ name }) => name));
  const thrown = both.map(({ where }) => {
    const { all, code } = runTest('thrown', where, { gpu: false });
    return [...all('thrown'), { name: 'the end', outcome: String(code) }];
  });
  thrown[0].forEach(({ name }, at) =>
    row(name, ...thrown.map((list) => list[at]?.outcome))
  );

  for (const { name, where } of both) {
    again(name, where, model, tiny);
    // The ready-made one ends when a model is closed, where it calculates with
    // AMX: only servers have that.
    withOnly(where, 'ggml-cpu-haswell.dll', () =>
      again(`${name}, as on a usual PC`, where, model, tiny)
    );
  }
}

function again(name, where, model, tiny) {
  tell(`\n### ${name}: stop, twenty loads, the card on and off\n`);
  const stop = runTest('stop', where, { gpu: false, model });
  for (const { step, when, ms, ...outcome } of [
    ...stop.all('stop'),
    ...stop.all('after'),
  ]) {
    tell(
      `- ${step} (${when ?? ''}) ${ms ?? '-'} ms: ${cell(outcome.text ?? outcome.error)}`
    );
  }
  tell(`- ended: ${stop.failure ?? stop.code}`);
  for (const [file, times] of [
    [model, 20],
    [tiny, 20],
  ]) {
    const loads = runTest(
      'loads',
      where,
      { gpu: false, model: file, times },
      { minutes: 20 }
    );
    const each = loads.all('load');
    tell(
      `- ${path.basename(file)}: ${each.filter(({ ok }) => ok).length} of ` +
        `${times} loads answer; MB after each: ` +
        `${each.map(({ after }) => after).join(' ')}; ended: ` +
        `${loads.failure ?? each.find(({ ok }) => !ok)?.error ?? loads.code}`
    );
  }
  const switches = runTest('switches', where, { model });
  for (const { allowed, error, text } of switches.all('switch')) {
    tell(`- card ${allowed ? 'on' : 'off'}: ${cell(text ?? error)}`);
  }
  tell(
    `- ended: ${switches.failure ?? switches.code}; in the process: ` +
      `${switches.find('switched')?.parts.join(' ')} and ` +
      `${switches.find('switched')?.runtime.join(' ') || 'no C++ runtime'}`
  );
}

/**
 * With the driver of a graphics card. Vulkan's loader takes none from the
 * environment in a program with an administrator's rights, and on GitHub's
 * Windows all have those: there it finds the driver in the registry.
 */
function withDriver(file, work) {
  if (!file || process.platform !== 'win32') return work();
  const registry = (...args) =>
    spawnSync(
      'reg.exe',
      [args[0], 'HKLM\\SOFTWARE\\Khronos\\Vulkan\\Drivers', '/v', file].concat(
        args.slice(1),
        '/f'
      ),
      { stdio: 'inherit' }
    );
  registry('add', '/t', 'REG_DWORD', '/d', '0');
  try {
    return work();
  } finally {
    registry('delete');
  }
}

/** Without a graphics card, and with programs that play one. */
function card(args) {
  const both = engines(args);
  const tiny = tinyFile();
  const model = ownModel();
  const drivers = { 'no card': null };
  for (const file of (process.env.DRIVERS ?? '').split(path.delimiter)) {
    if (file) drivers[path.basename(file, '.json')] = file;
  }
  tell('\n### The engine for graphics cards\n');
  table('driver', 'engine', 'model', 'runs on', 'layers', 'apart', 'outcome');
  for (const [driver, file] of Object.entries(drivers)) {
    const env = file && {
      GGML_VK_VISIBLE_DEVICES: '0',
      VK_DRIVER_FILES: file,
      VK_ICD_FILENAMES: file,
    };
    for (const [label, settings] of [
      ['tiny', { model: tiny, tokens: TINY_TOKENS }],
      [
        'Qortino',
        { model, prompt: prompt('Name three colours of the sea.', 60) },
      ],
    ]) {
      const results = both.map(({ where }) =>
        withDriver(file, () =>
          runTest(
            'numbers',
            where,
            { ...settings, gpu: 'vulkan' },
            { env: env ?? {}, minutes: 15 }
          )
        )
      );
      const processor = runTest('numbers', both.at(-1).where, {
        ...settings,
        gpu: false,
      }).find('numbers')?.numbers;
      const numbers = results.map(({ find }) => find('numbers'));
      both.forEach(({ name, where }, at) => {
        if (numbers[at] || !file) return;
        console.log(`${driver}, ${name}: what its engine says by itself`);
        withDriver(file, () =>
          runTest(
            'start',
            where,
            {
              file: path.join(
                engineFolder(where, 'win-x64-vulkan'),
                'llama-addon.node'
              ),
            },
            {
              env: { ...env, VK_LOADER_DEBUG: 'error,warn,driver' },
              always: true,
            }
          )
        );
      });
      both.forEach(({ name }, at) =>
        row(
          driver,
          name,
          label,
          `${numbers[at]?.gpu} ${numbers[at]?.cards}`,
          numbers[at]?.layers,
          `from the other ${difference(numbers[0]?.numbers, numbers.at(-1)?.numbers)}, from the processor ${difference(numbers[at]?.numbers, processor)}`,
          results[at].failure ??
            `ended: ${results[at].code}, ${numbers[at]?.parts.join(' ')}`
        )
      );
    }
  }
}

/**
 * The end of a program that can't go on: no window that waits for a click. The
 * function gets a number from rundll32 that stands for no kind of file.
 */
function end(args) {
  tell('\n### The end of a program that can not go on\n');
  for (const { name, where } of engines(args)) {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'end-'));
    const file = path.join(folder, 'ggml-base.dll');
    fs.copyFileSync(path.join(engineFolder(where), 'ggml-base.dll'), file);
    const { error, signal, status } = spawnSync(
      'rundll32.exe',
      [`${file},ggml_ftype_to_ggml_type`],
      { timeout: 60_000 }
    );
    tell(
      `- ${name}: ${
        status === null
          ? `${error?.code ?? signal} after a minute`
          : `0x${(status >>> 0).toString(16)}`
      }`
    );
  }
}

/** The engine in a folder with spaces and with letters of other languages. */
function elsewhere(args) {
  const tiny = tinyFile();
  tell('\n### In the folder of somebody with such a name\n');
  table('engine', 'asked for', 'runs on', 'parts', 'outcome');
  for (const { name, where } of engines(args)) {
    const folder = path.dirname(where);
    const moved = path.join(folder, '..', 'Jürgen Ł 灯台', 'Qortal Hub');
    fs.mkdirSync(path.dirname(moved), { recursive: true });
    fs.renameSync(folder, moved);
    try {
      for (const gpu of [false, 'vulkan']) {
        const { code, failure, find } = runTest(
          'numbers',
          path.join(moved, path.basename(where)),
          { gpu, model: tiny, tokens: TINY_TOKENS }
        );
        const got = find('numbers');
        row(
          name,
          gpu || 'processor',
          got?.gpu,
          got?.parts.join(' '),
          failure ?? `ended: ${code}`
        );
      }
    } finally {
      fs.renameSync(moved, folder);
    }
  }
}

const [command, ...args] = process.argv.slice(2);
const commands = { card, elsewhere, end, kinds, needs, speed, trouble };
commands[command](args);
