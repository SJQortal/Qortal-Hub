/**
 * Qortino's engine for Windows in packaged builds: which files it has, what it
 * is made from, and whether one built earlier can go in as it is. Used by
 * build-qortino-engine.mjs and by what packages Hub for Windows.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { recipeOf } from './ffmpeg-release.mjs';

const electronRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..'
);

/** Where build-qortino-engine.mjs puts them, and packaging looks for them. */
export const ENGINE_DIRECTORY = path.join(
  electronRoot,
  'resources/qortino-engine/win-x64'
);

/** node-llama-cpp's names: for the processor, and for graphics cards. */
export const ENGINES = ['win-x64', 'win-x64-vulkan'];

/** The npm packages with the source the engine is built from. */
export const SOURCE_PACKAGES = [
  'node-llama-cpp',
  'node-addon-api',
  'node-api-headers',
];

/** One build for each of these; the engine takes the best that runs. */
const PROCESSORS = [
  'x64',
  'sse42',
  'sandybridge',
  'ivybridge',
  'piledriver',
  'haswell',
  'skylakex',
  'cannonlake',
  'cascadelake',
  'icelake',
  'cooperlake',
  'zen4',
  'alderlake',
  'sapphirerapids',
];

/** What node-llama-cpp adds to two file names, from llama.cpp's release. */
export const nameSuffix = (engine, release) =>
  engine === 'win-x64-vulkan' ? `vulkan.${release}` : release;

/** The files of an engine, the same as in the ready-made one. */
export function engineFiles(engine, release) {
  const suffix = nameSuffix(engine, release);
  return [
    '_nlcBuildMetadata.json',
    'ggml-base.dll',
    ...PROCESSORS.map((name) => `ggml-cpu-${name}.dll`),
    ...(engine === 'win-x64-vulkan' ? ['ggml-vulkan.dll'] : []),
    `ggml.${suffix}.dll`,
    'llama-addon.node',
    'llama-common.dll',
    `llama.${suffix}.dll`,
  ].sort();
}

/** What the engines are made from: the script and the packages' source. */
export function engineRecipe() {
  const read = (file) => fs.readFileSync(path.join(electronRoot, file), 'utf8');
  const { packages } = JSON.parse(read('package-lock.json'));
  return recipeOf(
    [
      read('scripts/build-qortino-engine.mjs'),
      ...SOURCE_PACKAGES.map(
        (name) => packages[`node_modules/${name}`].integrity
      ),
    ].join('\n')
  );
}

export const sha256 = (file) =>
  crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/** All that lies in a folder and in those in it, as BUILD_INFO.json names it. */
export const filesIn = (dir) =>
  fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => path.join(path.relative(dir, entry.parentPath), entry.name))
    .map((name) => name.replaceAll(path.sep, '/'))
    .sort();

/**
 * BUILD_INFO.json of a folder with these engines, built from the source of
 * this checkout, with each file as it was built and no other: all that is in
 * the folder goes into the package. Otherwise null.
 */
export function currentEngine(dir = ENGINE_DIRECTORY, engines = ENGINES) {
  try {
    const info = JSON.parse(
      fs.readFileSync(path.join(dir, 'BUILD_INFO.json'), 'utf8')
    );
    const needed = engines.flatMap((engine) =>
      engineFiles(engine, info.llamaCpp.release).map(
        (name) => `${engine}/${name}`
      )
    );
    const isWhole =
      needed.every((name) => name in info.files) &&
      filesIn(dir).every(
        (name) => name === 'BUILD_INFO.json' || name in info.files
      ) &&
      Object.entries(info.files).every(
        ([name, hash]) => sha256(path.join(dir, name)) === hash
      );
    return isWhole && info.recipe === engineRecipe() ? info : null;
  } catch {
    return null;
  }
}

/** The same for a Windows package, which goes nowhere without the engines. */
export function requireEngine(dir = ENGINE_DIRECTORY) {
  const info = currentEngine(dir);
  if (info) return info;
  throw new Error(
    [
      `No current engine for Qortino in ${dir}, and Windows can't build it.`,
      'Unzip the qortino-engine-win-x64 artifact of the "Qortino engine for releases" workflow (GitHub Actions), run on this commit, into it (delete what\'s there first).',
      'Or build it on Linux (needs clang and the mingw-w64 cross compiler): npm run build:qortino-engine -- --release',
      'and copy electron/resources/qortino-engine/win-x64 here.',
    ].join('\n')
  );
}
