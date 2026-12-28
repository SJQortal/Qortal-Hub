/**
 * Qortino's engine for Windows (@node-llama-cpp/win-x64*) needs three files of
 * Microsoft's C++ runtime. Windows does not come with them, and without them
 * no model starts, so they go into the package beside the engine: the folder
 * Windows looks in first for what a library needs.
 */
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const RUNTIME_FILES = [
  'msvcp140.dll',
  'vcruntime140.dll',
  'vcruntime140_1.dll',
];

/** What Windows 10 and 11 have themselves, or the graphics card's driver. */
const SYSTEM_LIBRARIES =
  /^(?:advapi32|kernel32|ws2_32|vulkan-1|api-ms-win-crt-[a-z]+-l1-1-0)\.dll$/;

const X64 = 0x8664;

/** The libraries a Windows file needs to start, in lower case. */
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
    pe + 136 > bytes.length ||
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
  const imports = bytes.readUInt32LE(optional + 120);
  const needed = [];
  if (imports === 0) return needed;
  for (let entry = offsetOf(imports); ; entry += 20) {
    const name = bytes.readUInt32LE(entry + 12);
    if (name === 0) return needed;
    const start = offsetOf(name);
    needed.push(
      bytes.toString('latin1', start, bytes.indexOf(0, start)).toLowerCase()
    );
  }
}

/** The newest folder with the files of a Visual Studio on this computer. */
function visualStudioRuntime(env, run) {
  const programs = env['ProgramFiles(x86)'];
  if (!programs) return null;
  const vswhere = path.join(
    programs,
    'Microsoft Visual Studio/Installer/vswhere.exe'
  );
  let found;
  try {
    found = String(
      run(vswhere, [
        '-latest',
        '-products',
        '*',
        '-utf8',
        '-find',
        'VC\\Redist\\MSVC\\*\\x64\\Microsoft.VC*.CRT\\msvcp140.dll',
      ])
    );
  } catch {
    return null;
  }
  const version = (file) =>
    (/[\\/](\d+)\.(\d+)\.(\d+)[\\/]/.exec(file) ?? []).slice(1).map(Number);
  const newestFirst = found
    .split(/\r?\n/)
    .filter(Boolean)
    .sort((a, b) => {
      const [left, right] = [version(a), version(b)];
      return (
        right[0] - left[0] || right[1] - left[1] || right[2] - left[2] || 0
      );
    });
  return newestFirst[0] ? path.dirname(newestFirst[0]) : null;
}

/**
 * Where the files come from: QORTAL_MSVC_RUNTIME_DIR (the Docker build's
 * image has them), or the Visual Studio Build Tools of a Windows computer.
 */
function findMsvcRuntime({ env = process.env, run = execFileSync } = {}) {
  const folder = env.QORTAL_MSVC_RUNTIME_DIR || visualStudioRuntime(env, run);
  const missing = folder
    ? RUNTIME_FILES.filter((name) => !fs.existsSync(path.join(folder, name)))
    : RUNTIME_FILES;
  if (missing.length > 0) {
    throw new Error(
      `Qortino's engine needs ${missing.join(', ')} of Microsoft's C++ ` +
        'runtime. Install the Visual Studio Build Tools with "Desktop ' +
        'development with C++", or set QORTAL_MSVC_RUNTIME_DIR to a folder ' +
        'with these files.'
    );
  }
  return folder;
}

/** The folders of Qortino's engines for Windows in a package. */
function engineFolders(resourcesDir) {
  const packages = path.join(
    resourcesDir,
    'app.asar.unpacked/node_modules/@node-llama-cpp'
  );
  const folders = (fs.existsSync(packages) ? fs.readdirSync(packages) : [])
    .filter((name) => /^win-x64(?:-|$)/.test(name))
    .map((name) => path.join(packages, name, 'bins', name))
    .filter((folder) => fs.existsSync(folder));
  if (!folders.some((folder) => path.basename(folder) === 'win-x64')) {
    throw new Error(`Qortino's engine for Windows is missing: ${packages}`);
  }
  return folders;
}

/** Fail a Windows package whose Qortino can't start for want of a library. */
function verifyQortinoWindowsEngine(resourcesDir) {
  for (const folder of engineFolders(resourcesDir)) {
    const names = fs.readdirSync(folder);
    const here = new Set(names.map((name) => name.toLowerCase()));
    for (const name of names) {
      if (!/\.(?:dll|node)$/i.test(name)) continue;
      const missing = neededLibraries(path.join(folder, name)).filter(
        (library) => !here.has(library) && !SYSTEM_LIBRARIES.test(library)
      );
      if (missing.length > 0) {
        throw new Error(
          `Qortino's engine can't start without ${missing.join(', ')}: ` +
            path.join(folder, name)
        );
      }
    }
  }
}

function addMsvcRuntime(resourcesDir, options) {
  const from = findMsvcRuntime(options);
  for (const folder of engineFolders(resourcesDir)) {
    for (const name of RUNTIME_FILES) {
      fs.copyFileSync(path.join(from, name), path.join(folder, name));
    }
  }
  verifyQortinoWindowsEngine(resourcesDir);
}

module.exports = {
  addMsvcRuntime,
  findMsvcRuntime,
  neededLibraries,
  verifyQortinoWindowsEngine,
};
