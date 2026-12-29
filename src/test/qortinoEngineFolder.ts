/**
 * A folder as electron/scripts/build-qortino-engine.mjs leaves it, with
 * libraries that have nothing in them but the names of what they need.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  ENGINES,
  engineFiles,
  engineRecipe,
  sha256,
} from '../../electron/scripts/qortino-engine-release.mjs';
import { windowsLibrary } from './windowsLibrary';

const RELEASE = 'v0.9.0';

export function makeEngineFolder(
  dir: string,
  { engines = ENGINES, needs = ['msvcrt.dll'], recipe = engineRecipe() } = {}
): Record<string, string> {
  fs.rmSync(dir, { recursive: true, force: true });
  const names = [
    'NOTICE.txt',
    'llama.cpp-LICENSE',
    ...engines.flatMap((engine) =>
      engineFiles(engine, RELEASE).map((name) => `${engine}/${name}`)
    ),
  ];
  const files: Record<string, string> = {};
  for (const name of names) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      /\.(?:dll|node)$/.test(name) ? windowsLibrary(needs) : name
    );
    files[name] = sha256(file);
  }
  fs.writeFileSync(
    path.join(dir, 'BUILD_INFO.json'),
    JSON.stringify({
      target: 'win-x64',
      recipe,
      llamaCpp: { release: RELEASE },
      files,
    })
  );
  return files;
}
