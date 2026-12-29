const fs = require('node:fs');
const path = require('node:path');

/**
 * What Windows 10 and 11 have themselves. Microsoft's C++ runtime
 * (msvcp140.dll, vcruntime140.dll) is not among them.
 */
const WINDOWS_LIBRARIES =
  /^(?:advapi32|kernel32|msvcrt|ws2_32|api-ms-win-crt-[a-z]+-l1-1-0)\.dll$/;
/** A graphics card's driver brings this one. */
const VULKAN_LIBRARY = 'vulkan-1.dll';

const X64 = 0x8664;
/** Where a Windows library lists what it needs: at once, and once called. */
const IMPORTS = { at: 120, entrySize: 20, nameAt: 12 };
const DELAYED_IMPORTS = { at: 216, entrySize: 32, nameAt: 4 };

/** The libraries a Windows x64 file needs, in lower case. */
function neededLibraries(file) {
  try {
    return readImports(fs.readFileSync(file));
  } catch (error) {
    throw new Error(`Not a whole Windows x64 library: ${file}`, {
      cause: error,
    });
  }
}

function readImports(bytes) {
  const fail = () => {
    throw new Error('No Windows x64 library');
  };
  if (bytes.length < 64 || bytes.toString('latin1', 0, 2) !== 'MZ') fail();
  const pe = bytes.readUInt32LE(60);
  if (
    pe + 264 > bytes.length ||
    bytes.toString('latin1', pe, pe + 4) !== 'PE\0\0' ||
    bytes.readUInt16LE(pe + 4) !== X64
  ) {
    fail();
  }
  const optional = pe + 24;
  const sections = optional + bytes.readUInt16LE(pe + 20);
  const sectionCount = bytes.readUInt16LE(pe + 6);
  /** Where an address of the loaded library is in the file. */
  const offsetOf = (address) => {
    for (let index = 0; index < sectionCount; index += 1) {
      const section = sections + index * 40;
      const start = bytes.readUInt32LE(section + 12);
      const size = Math.max(
        bytes.readUInt32LE(section + 8),
        bytes.readUInt32LE(section + 16)
      );
      if (address >= start && address < start + size) {
        return address - start + bytes.readUInt32LE(section + 20);
      }
    }
    return fail();
  };
  const needed = [];
  for (const { at, entrySize, nameAt } of [IMPORTS, DELAYED_IMPORTS]) {
    const table = bytes.readUInt32LE(optional + at);
    if (table === 0) continue;
    for (let entry = offsetOf(table); ; entry += entrySize) {
      const name = bytes.readUInt32LE(entry + nameAt);
      if (name === 0) break;
      const start = offsetOf(name);
      needed.push(
        bytes.toString('latin1', start, bytes.indexOf(0, start)).toLowerCase()
      );
    }
  }
  return needed;
}

/** What the files of an engine's folder need that Windows does not have. */
function foreignLibraries(folder) {
  const names = fs.readdirSync(folder);
  const here = new Set(names.map((name) => name.toLowerCase()));
  if (path.basename(folder).endsWith('-vulkan')) here.add(VULKAN_LIBRARY);
  return names
    .filter((name) => /\.(?:dll|node)$/i.test(name))
    .flatMap((name) =>
      neededLibraries(path.join(folder, name))
        .filter(
          (library) => !here.has(library) && !WINDOWS_LIBRARIES.test(library)
        )
        .map((library) => `${name} needs ${library}`)
    );
}

/**
 * Stops a Windows package without Qortino's engines, or with one that needs
 * what a new Windows does not have: he would not start there. node-llama-cpp
 * finds an engine through the npm package around it, which npm leaves out
 * without an error when it can't fetch it.
 */
function verifyQortinoWindows(resourcesDir) {
  const packages = path.join(
    resourcesDir,
    'app.asar.unpacked/node_modules/@node-llama-cpp'
  );
  for (const name of ['win-x64', 'win-x64-vulkan']) {
    const folder = path.join(packages, name, 'bins', name);
    for (const file of [
      path.join(folder, 'llama-addon.node'),
      path.join(packages, name, 'package.json'),
      path.join(packages, name, 'dist', 'index.js'),
    ]) {
      if (fs.existsSync(file)) continue;
      throw new Error(`Qortino's engine for Windows is missing: ${file}`);
    }
    const foreign = foreignLibraries(folder);
    if (foreign.length > 0) {
      throw new Error(
        "Qortino's engine for Windows needs what Windows does not have, so " +
          'it is not the one of `npm run build:qortino-engine`: ' +
          `${foreign.join(', ')} (${folder})`
      );
    }
  }
}

module.exports = { foreignLibraries, neededLibraries, verifyQortinoWindows };
