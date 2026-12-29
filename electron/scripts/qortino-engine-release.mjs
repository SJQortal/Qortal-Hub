/**
 * Qortino's engine for Windows in packaged builds: which files it has, what it
 * is made from, and whether one built earlier can go in as it is. Used by
 * build-qortino-engine.mjs and by what packages Hub for Windows.
 */
import fs from 'node:fs';
import path from 'node:path';
import { recipeOf } from './ffmpeg-release.mjs';

/** node-llama-cpp's names: for the processor, and for graphics cards. */
export const ENGINES = ['win-x64', 'win-x64-vulkan'];

/** The npm packages with the source the engine is built from. */
const SOURCE_PACKAGES = [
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

/** What an engine is made from: the build script and the packages' source. */
export function engineRecipe(electronRoot) {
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

/**
 * Whether resources/qortino-engine/win-x64 holds an engine built from this
 * recipe, with all its files. A package needs both.
 */
export function isEngineCurrent(dir, recipe, engines = ENGINES) {
  try {
    const info = JSON.parse(
      fs.readFileSync(path.join(dir, 'BUILD_INFO.json'), 'utf8')
    );
    if (info.recipe !== recipe) return false;
    return engines.every((engine) =>
      engineFiles(engine, info.llamaCpp.release).every((name) =>
        fs.statSync(path.join(dir, engine, name)).isFile()
      )
    );
  } catch {
    return false;
  }
}
