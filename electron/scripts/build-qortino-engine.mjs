#!/usr/bin/env node
/**
 * Builds Qortino's engine for Windows (llama.cpp with node-llama-cpp's add-on)
 * from the source in the node-llama-cpp package, with free tools: mingw-w64's
 * GCC, and clang for what calculates on the processor, on Linux.
 *
 * The engine that comes ready-made with node-llama-cpp is built with
 * Microsoft's tools and starts only where three files of Microsoft's C++
 * runtime are installed, which Windows does not have by itself. This one needs
 * nothing but Windows 10: GCC's own runtime is linked in.
 *
 * It makes both engines, one for the processor and one for graphics cards, in
 * resources/qortino-engine/win-x64/, with the names node-llama-cpp looks for,
 * the licences, and BUILD_INFO.json: what they are made of.
 *
 *   node scripts/build-qortino-engine.mjs [--target win-x64] [--release]
 *     [--if-needed] [--engine win-x64|win-x64-vulkan] [--work <dir>]
 *     [--jobs <n>]
 *
 * Needs Linux with git, CMake 3.24 or newer, Ninja, Python 3, a C++ compiler,
 * clang, and the mingw-w64 cross compiler with POSIX threads, for example on
 * Ubuntu 24.04: sudo apt install build-essential git cmake ninja-build python3
 * clang-18 g++-mingw-w64-x86-64-posix
 *
 * --engine makes only one of the two, to try something out; --release, for a
 * package, needs both. --if-needed keeps what this same script made from the
 * same source.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
  ENGINES,
  ENGINE_DIRECTORY,
  SOURCE_PACKAGES,
  currentEngine,
  engineFiles,
  engineRecipe,
  nameSuffix,
  sha256,
} from './qortino-engine-release.mjs';

const require = createRequire(import.meta.url);
const { foreignLibraries } = require('./verify-qortino-windows.cjs');
const electronRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..'
);

const TARGET = 'win-x64';
const CROSS = 'x86_64-w64-mingw32-';

/**
 * For the graphics cards' part: the compiler of its shaders with what that is
 * built from, and two sets of headers. All as in Vulkan's SDK 1.4.313, which
 * the ready-made engine is built with. An older compiler builds an engine
 * without the faster ways to calculate that newer cards have. A commit's id is
 * the checksum of all that is in it.
 */
export const SOURCES = {
  shaderc: {
    version: '2025.2',
    url: 'https://github.com/google/shaderc.git',
    commit: '3362e24c42ab5bf7ad32c0fec64b0a0ddeb2fda1',
  },
  glslang: {
    url: 'https://github.com/KhronosGroup/glslang.git',
    commit: '697683e6b8871420d7d942b1a2fe233242ab5608',
  },
  'spirv-tools': {
    url: 'https://github.com/KhronosGroup/SPIRV-Tools.git',
    commit: 'a62abcb402009b9ca5975e6167c09f237f630e0e',
  },
  'spirv-headers': {
    url: 'https://github.com/KhronosGroup/SPIRV-Headers.git',
    commit: 'aa6cef192b8e693916eb713e7a9ccadf06062ceb',
  },
  'vulkan-headers': {
    version: '1.4.313',
    url: 'https://github.com/KhronosGroup/Vulkan-Headers.git',
    commit: '409c16be502e39fe70dd6fe2d9ad4842ef2c9a53',
  },
};

/** The ready-made engine's own settings, without Microsoft's compiler. */
const SETTINGS = {
  CMAKE_BUILD_TYPE: 'Release',
  CMAKE_SYSTEM_NAME: 'Windows',
  CMAKE_SYSTEM_PROCESSOR: 'x86_64',
  NLC_CURRENT_PLATFORM: 'linux-x64',
  NLC_TARGET_PLATFORM: TARGET,
  NLC_CI_MODE: 'ON',
  // One build for each kind of processor, picked when the engine starts.
  GGML_BACKEND_DL: 'ON',
  GGML_CPU_ALL_VARIANTS: 'ON',
  GGML_NATIVE: 'OFF',
  GGML_BUILD_NUMBER: '1',
  GGML_CCACHE: 'OFF',
  GGML_METAL: 'OFF',
  GGML_OPENMP: 'OFF',
  LLAMA_BUILD_BORINGSSL: 'OFF',
  LLAMA_CURL: 'OFF',
  LLAMA_OPENSSL: 'OFF',
};

const COMPILER_FLAGS = [
  // Windows 10.
  '-D_WIN32_WINNT=0x0A00',
  '-DWINVER=0x0A00',
  // Windows' own printf does not know all of C99, %zu for one.
  '-D__USE_MINGW_ANSI_STDIO=1',
  // Files with more parts than Windows' old format for them can count.
  '-Wa,-mbig-obj',
  // Node's functions are in this library itself, see nodeFunctionsSource.
  '-DNAPI_EXTERN=',
];

const LINKER_FLAGS = [
  '-static',
  '-s',
  // What is linked in stays inside, and is not offered to the other files.
  '-Wl,--exclude-libs,ALL,--exclude-symbols,abort',
  '-Wl,--dynamicbase,--high-entropy-va,--nxcompat',
  '-Wl,--no-insert-timestamp',
];

/**
 * CMake calls this with each command for GCC. What calculates on the processor
 * goes to clang instead, with mingw-w64's headers and GCC's C++ library: it
 * uses AVX, and GCC keeps such values on a stack that Windows does not align
 * for them (GCC bug 54412), where the program can end. What clang makes also
 * reads a question faster, by a third.
 */
export const launcherSource = (clang) => `\
#!/bin/sh
for source do :; done
case $source in
  */ggml/src/ggml-cpu/*)
    shift
    exec ${clang} "$@" ;;
esac
exec "$@"
`;

/**
 * Where a GCC has its C++ library, from what it says about itself. Clang would
 * take the first GCC it finds, also one with another kind of threads.
 */
export const libraryFolders = (said) =>
  said
    .replace(/^[^]*search starts here:$/m, '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /^\/.*\/c\+\+(?:\/|$)/.test(line));

/** The functions the engine calls by name; all others it asks these for. */
const VULKAN_FUNCTIONS = [
  'vkCmdCopyBuffer',
  'vkCreateInstance',
  'vkEnumerateInstanceVersion',
  'vkEnumeratePhysicalDevices',
  'vkGetDeviceProcAddr',
  'vkGetInstanceProcAddr',
  'vkGetPhysicalDeviceFeatures2',
];

/**
 * The end of a program that can't go on, as the ready-made engine has it: with
 * the code by which Hub knows it (0xC0000409). The one of Windows' older C
 * library (msvcrt.dll) opens a window first and waits for a click.
 */
export const STOP_SOURCE = `\
/* FAST_FAIL_FATAL_APP_EXIT */
__attribute__((noreturn)) void abort(void) {
  __asm__ __volatile__("int $0x29" : : "c"(7));
  __builtin_unreachable();
}
`;

/** The names in node-api-headers' list of what Node offers to add-ons. */
export function nodeFunctions(definition) {
  const [, names = ''] = definition.split(/^EXPORTS$/m);
  return names.trim().split(/\s+/).filter(Boolean);
}

/**
 * Node's functions for the add-on. They are in the program that loads it, and
 * that is called "Qortal Hub.exe", not node.exe as a usual import would say:
 * so each is looked up there when the add-on is loaded.
 */
export function nodeFunctionsSource(names) {
  return `\
#include <stdio.h>
#include <stdlib.h>
#include <windows.h>

static const char *const names[] = {
${names.map((name) => `  "${name}",`).join('\n')}
};
#define COUNT (sizeof names / sizeof names[0])
void *qortino_node_functions[COUNT];

static void missing(void) {
  fputs("This program lacks a function of Node that Qortino's engine calls\\n",
        stderr);
  abort();
}

__attribute__((constructor(101))) static void find_functions(void) {
  HMODULE program = GetModuleHandleW(NULL);
  for (size_t index = 0; index < COUNT; index += 1) {
    void *found = (void *)GetProcAddress(program, names[index]);
    qortino_node_functions[index] = found ? found : (void *)missing;
  }
}

#define JUMP(name, offset) \\
  __asm__(".text\\n.p2align 4\\n.globl " name "\\n.def " name \\
          "; .scl 2; .type 32; .endef\\n" name \\
          ":\\n\\tjmp *qortino_node_functions+" #offset "(%rip)\\n")
${names.map((name, index) => `JUMP("${name}", ${index * 8});`).join('\n')}
`;
}

/**
 * What the source leaves out for this compiler, and the ready-made engine has:
 * their words in a file, and ours.
 */
export const CHANGES = {
  // The choice between processors, and names that don't start with "lib".
  'CMakeLists.txt': [
    `\
if (MINGW)
    set(GGML_BACKEND_DL OFF)
    set(BUILD_SHARED_LIBS ON)
endif()
`,
    `\
if (MINGW)
    set(CMAKE_SHARED_LIBRARY_PREFIX "")
    set(BUILD_SHARED_LIBS ON)
endif()
`,
  ],
  // The number of cores, which it calculates with. Without this it takes half
  // of what Windows counts: too few on a processor with one thread for each.
  'llama.cpp/common/common.cpp': [
    `\
#elif defined(_WIN32) && (_WIN32_WINNT >= 0x0601) && !defined(__MINGW64__) // windows 7 and later
`,
    `\
#elif defined(_WIN32) && (_WIN32_WINNT >= 0x0601)
`,
  ],
  // Names that the headers of mingw-w64 11 (Ubuntu 24.04) lack. Those for a
  // whole process stand for the same.
  'llama.cpp/ggml/src/ggml-cpu/ggml-cpu.c': [
    `\
        THREAD_POWER_THROTTLING_STATE t;
        ZeroMemory(&t, sizeof(t));
        t.Version     = THREAD_POWER_THROTTLING_CURRENT_VERSION;
        t.ControlMask = THREAD_POWER_THROTTLING_EXECUTION_SPEED;
`,
    `\
        PROCESS_POWER_THROTTLING_STATE t;
        ZeroMemory(&t, sizeof(t));
        t.Version     = PROCESS_POWER_THROTTLING_CURRENT_VERSION;
        t.ControlMask = PROCESS_POWER_THROTTLING_EXECUTION_SPEED;
`,
  ],
  // Windows takes aligned memory back by a function of its own. Without this,
  // closing a model ends the program on processors with AMX (servers).
  'llama.cpp/ggml/src/ggml-cpu/amx/amx.cpp': [
    `\
    free(buffer->context);
`,
    `\
    ggml_aligned_free(buffer->context, buffer->size);
`,
  ],
};

export function changed(text, name) {
  const [theirs, ours] = CHANGES[name];
  if (text.split(theirs).length !== 2) {
    throw new Error(
      `${name} of node-llama-cpp no longer has the words that this script ` +
        'replaces: see CHANGES.'
    );
  }
  return text.replace(theirs, () => ours);
}

/** An instruction of AVX, which GCC may not write here: see launcherSource. */
export const usesAvx = (line) => /%[yz]mm\d/.test(line);

function parseArgs(argv) {
  const out = { target: TARGET, engines: ENGINES };
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    if (key === '--target') out.target = argv[++index];
    else if (key === '--engine') out.engines = [argv[++index]];
    else if (key === '--work') out.work = argv[++index];
    else if (key === '--jobs') out.jobs = Number(argv[++index]);
    else if (key === '--release') out.release = true;
    else if (key === '--if-needed') out.ifNeeded = true;
    else throw new Error(`Unknown option: ${key}`);
  }
  return out;
}

function run(command, args, options = {}) {
  console.info(`$ ${command} ${args.join(' ')}`);
  const result = spawnSync(command, args, { stdio: 'inherit', ...options });
  if (result.status !== 0) {
    throw new Error(`${command} failed (${result.status ?? result.error})`);
  }
}

/** What a program prints, or null when it fails or is not there. */
function output(command, args, stream = 'stdout') {
  const env = { ...process.env, LC_ALL: 'C' };
  const result = spawnSync(command, args, { encoding: 'utf8', env });
  return result.status === 0 ? result[stream].trim() : null;
}

/** The cross compiler, or null. Without POSIX threads it has no std::thread. */
function findCompiler() {
  for (const suffix of ['-posix', '']) {
    const cxx = `${CROSS}g++${suffix}`;
    const said = output(cxx, ['-v', '-E', '-x', 'c++', os.devNull], 'stderr');
    if (said && /^Thread model: posix$/m.test(said)) {
      return {
        c: `${CROSS}gcc${suffix}`,
        cxx,
        library: libraryFolders(said),
        version: /^gcc version (.*)$/m.exec(said)?.[1] ?? 'unknown',
      };
    }
  }
  return null;
}

/** Clang for Windows with the C++ library of that compiler, or null. */
function findClang(library) {
  for (const name of ['clang-18', 'clang']) {
    const said = output(name, ['--version']);
    if (!said) continue;
    return {
      command: [
        ...[name, '--target=x86_64-w64-mingw32', '-femulated-tls'],
        ...library.flatMap((folder) => ['-stdlib++-isystem', folder]),
        // C has no use for that library.
        '-Wno-unused-command-line-argument',
      ].join(' '),
      version: said.split('\n')[0],
    };
  }
  return null;
}

/** The compilers, after a look at whether all that is needed is there. */
function checkTools() {
  const missing = ['git', 'cmake', 'ninja', 'python3', 'c++'].filter(
    (command) => output(command, ['--version']) === null
  );
  const compiler = findCompiler();
  if (!compiler) missing.push(`${CROSS}g++ with POSIX threads`);
  const clang = findClang(compiler?.library ?? []);
  if (!clang) missing.push('clang');
  if (missing.length > 0) {
    throw new Error(
      `Missing: ${missing.join(', ')}. On Debian or Ubuntu: sudo apt install ` +
        'build-essential git cmake ninja-build python3 clang-18 ' +
        'g++-mingw-w64-x86-64-posix'
    );
  }
  return { ...compiler, clang };
}

/** One commit of a repository, on its own. */
function checkOut(url, commit, dir, fetchArgs = ['--depth', '1']) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const git = (...args) => run('git', ['-C', dir, ...args]);
  git('init', '-q');
  git('fetch', '-q', ...fetchArgs, url, commit);
  git('checkout', '-q', '--detach', 'FETCH_HEAD');
}

const definitions = (settings) =>
  Object.entries(settings).map(([name, value]) => `-D${name}=${value}`);

/** glslc, built for this machine; kept in the work folder. */
function shaderCompiler(tools, jobs) {
  const dir = path.join(tools, `shaderc-${SOURCES.shaderc.commit}`);
  const program = path.join(dir, 'build', 'glslc', 'glslc');
  if (fs.existsSync(program)) return program;
  for (const name of ['shaderc', 'glslang', 'spirv-tools', 'spirv-headers']) {
    const { url, commit } = SOURCES[name];
    checkOut(
      url,
      commit,
      name === 'shaderc' ? dir : path.join(dir, 'third_party', name)
    );
  }
  run('cmake', [
    ...['-S', dir, '-B', path.join(dir, 'build'), '-G', 'Ninja'],
    ...definitions({
      CMAKE_BUILD_TYPE: 'Release',
      SHADERC_ENABLE_WERROR_COMPILE: 'OFF',
      SHADERC_SKIP_COPYRIGHT_CHECK: 'ON',
      SHADERC_SKIP_EXAMPLES: 'ON',
      SHADERC_SKIP_TESTS: 'ON',
      SPIRV_WERROR: 'OFF',
    }),
  ]);
  run('cmake', [
    ...['--build', path.join(dir, 'build'), '-j', jobs],
    ...['--target', 'glslc_exe'],
  ]);
  return program;
}

/** What only the engine for graphics cards needs, as CMake settings. */
function vulkanSettings(work, jobs) {
  const tools = path.join(work, 'tools');
  const headers = {};
  for (const name of ['vulkan-headers', 'spirv-headers']) {
    const { url, commit } = SOURCES[name];
    headers[name] = path.join(work, name);
    checkOut(url, commit, headers[name]);
  }
  // Both in one folder, as in Vulkan's SDK, where ggml looks for the second.
  const sdk = path.join(work, 'vulkan');
  run('cmake', [
    ...['-S', headers['spirv-headers'], '-B', `${sdk}-build`, '-G', 'Ninja'],
    `-DCMAKE_INSTALL_PREFIX=${sdk}`,
    '-DSPIRV_HEADERS_ENABLE_TESTS=OFF',
  ]);
  run('cmake', ['--install', `${sdk}-build`]);
  const include = path.join(sdk, 'include');
  fs.cpSync(path.join(headers['vulkan-headers'], 'include'), include, {
    recursive: true,
  });
  const library = path.join(work, 'libvulkan-1.dll.a');
  const definition = path.join(work, 'vulkan-1.def');
  fs.writeFileSync(
    definition,
    ['LIBRARY vulkan-1.dll', 'EXPORTS', ...VULKAN_FUNCTIONS, ''].join('\n')
  );
  run(`${CROSS}dlltool`, ['-d', definition, '-l', library]);
  return {
    'SPIRV-Headers_DIR': path.join(sdk, 'share/cmake/SPIRV-Headers'),
    Vulkan_GLSLC_EXECUTABLE: shaderCompiler(tools, jobs),
    Vulkan_INCLUDE_DIR: include,
    Vulkan_LIBRARY: library,
  };
}

/** The packages' source in the work folder, and what it is. */
function unpackSource(work) {
  const modules = path.join(electronRoot, 'node_modules');
  const { packages } = JSON.parse(
    fs.readFileSync(path.join(electronRoot, 'package-lock.json'), 'utf8')
  );
  const versions = {};
  for (const name of SOURCE_PACKAGES) {
    const { version } = JSON.parse(
      fs.readFileSync(path.join(modules, name, 'package.json'), 'utf8')
    );
    if (version !== packages[`node_modules/${name}`].version) {
      throw new Error(`${name} ${version} is not the one of package-lock.json`);
    }
    versions[name] = version;
  }
  const dir = path.join(work, 'llama');
  fs.rmSync(dir, { recursive: true, force: true });
  const theirs = path.join(modules, 'node-llama-cpp', 'llama');
  for (const name of ['addon', 'cmake', 'CMakeLists.txt']) {
    fs.cpSync(path.join(theirs, name), path.join(dir, name), {
      recursive: true,
    });
  }
  // Where CMakeLists.txt asks Node for the first of the two.
  for (const name of ['node-addon-api', 'node-api-headers']) {
    fs.cpSync(path.join(modules, name), path.join(dir, 'node_modules', name), {
      recursive: true,
      dereference: true,
    });
  }
  const source = path.join(dir, 'llama.cpp');
  checkOut(path.join(theirs, 'gitRelease.bundle'), 'HEAD', source, []);
  const patches = path.join(theirs, 'patches');
  for (const name of fs.readdirSync(patches).sort()) {
    run('git', [
      ...['-C', source, 'apply', '--ignore-whitespace'],
      path.join(patches, name),
    ]);
  }
  for (const name of Object.keys(CHANGES)) {
    const file = path.join(dir, name);
    fs.writeFileSync(file, changed(fs.readFileSync(file, 'utf8'), name));
  }
  const { tag, llamaCppGithubRepo } = JSON.parse(
    fs.readFileSync(path.join(theirs, 'llama.cpp.info.json'), 'utf8')
  );
  return {
    dir,
    versions,
    llamaCpp: {
      repo: llamaCppGithubRepo,
      release: tag,
      commit: output('git', ['-C', source, 'rev-parse', 'HEAD']),
    },
  };
}

/** Our own pieces, and the settings that put them in. */
function ownSource(work, source, compiler) {
  const headers = path.join(source.dir, 'node_modules', 'node-api-headers');
  const functions = path.join(work, 'node-functions.c');
  fs.writeFileSync(
    functions,
    nodeFunctionsSource(
      nodeFunctions(
        fs.readFileSync(path.join(headers, 'def', 'node_api.def'), 'utf8')
      )
    )
  );
  const stop = path.join(work, 'stop');
  fs.writeFileSync(`${stop}.c`, STOP_SOURCE);
  run(compiler.c, ['-O2', '-c', `${stop}.c`, '-o', `${stop}.o`]);
  const launcher = path.join(work, 'compile');
  fs.writeFileSync(launcher, launcherSource(compiler.clang.command));
  fs.chmodSync(launcher, 0o755);
  const compile = [...COMPILER_FLAGS, `-ffile-prefix-map=${work}=.`].join(' ');
  const link = [...LINKER_FLAGS, `${stop}.o`].join(' ');
  return {
    CMAKE_C_COMPILER: compiler.c,
    CMAKE_CXX_COMPILER: compiler.cxx,
    CMAKE_C_COMPILER_LAUNCHER: launcher,
    CMAKE_CXX_COMPILER_LAUNCHER: launcher,
    CMAKE_RC_COMPILER: `${CROSS}windres`,
    CMAKE_C_FLAGS: compile,
    CMAKE_CXX_FLAGS: compile,
    CMAKE_MODULE_LINKER_FLAGS: link,
    CMAKE_SHARED_LINKER_FLAGS: link,
    CMAKE_JS_INC: path.join(headers, 'include'),
    CMAKE_JS_SRC: functions,
  };
}

/** node-llama-cpp reads this beside the engine, in the ready-made's form. */
const metadata = (engine, { repo, release }) => ({
  buildOptions: {
    customCmakeOptions: {},
    progressLogs: true,
    platform: 'win',
    platformInfo: { name: 'Windows', version: '10' },
    arch: 'x64',
    gpu: engine === 'win-x64-vulkan' ? 'vulkan' : false,
    llamaCpp: { repo, release },
  },
});

async function countAvx(file) {
  const program = spawn(`${CROSS}objdump`, ['-d', '--no-show-raw-insn', file], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const ended = new Promise((resolve) => {
    program.on('close', resolve);
    program.on('error', resolve);
  });
  let instructions = 0;
  let found = 0;
  for await (const line of readline.createInterface(program.stdout)) {
    if (/^\s+[0-9a-f]+:\t/.test(line)) instructions += 1;
    if (usesAvx(line)) found += 1;
  }
  if ((await ended) !== 0 || instructions === 0) {
    throw new Error(`${file} could not be read again`);
  }
  return found;
}

/** An engine that would not start, or crash, on some computer goes nowhere. */
async function checkEngine(dir, engine, release) {
  const expected = engineFiles(engine, release);
  const got = fs.readdirSync(dir).sort();
  if (got.join() !== expected.join()) {
    throw new Error(
      `${engine} should have these files:\n${expected.join(' ')}\nbut has ` +
        `these:\n${got.join(' ')}`
    );
  }
  const foreign = foreignLibraries(dir);
  if (foreign.length > 0) {
    throw new Error(`Windows does not have all of it: ${foreign.join(', ')}`);
  }
  for (const name of got) {
    if (!/\.(?:dll|node)$/.test(name) || name.startsWith('ggml-cpu-')) continue;
    const avx = await countAvx(path.join(dir, name));
    if (avx > 0) {
      throw new Error(
        `${name}, which GCC compiled, has ${avx} instructions of AVX, and ` +
          'those can end the program on Windows: see launcherSource.'
      );
    }
  }
}

/** The versions of what comes from this machine, on Debian and Ubuntu. */
function machinePackages() {
  const names = [
    'g++-mingw-w64-x86-64-posix',
    'binutils-mingw-w64-x86-64',
    'mingw-w64-x86-64-dev',
    'clang-18',
  ];
  return Object.fromEntries(
    names.flatMap((name) => {
      const version = output('dpkg-query', ['-W', '-f=${Version}', name]);
      return version ? [[name, version]] : [];
    })
  );
}

/** Each part's licence, and NOTICE.txt with what they are. */
function writeLicences(dir, work, source, engines) {
  const modules = path.join(electronRoot, 'node_modules');
  const llama = path.join(source.dir, 'llama.cpp');
  const { release, repo, commit } = source.llamaCpp;
  const parts = [
    {
      title: `llama.cpp ${release} (with ggml)`,
      licence: 'MIT',
      from: `https://github.com/${repo}, commit ${commit}`,
      file: [path.join(llama, 'LICENSE'), 'llama.cpp-LICENSE'],
    },
    {
      title: `The add-on of node-llama-cpp ${source.versions['node-llama-cpp']}`,
      licence: 'MIT',
      from: 'https://github.com/withcatai/node-llama-cpp',
      file: [
        path.join(modules, 'node-llama-cpp', 'LICENSE'),
        'node-llama-cpp-LICENSE',
      ],
    },
    {
      title: `node-addon-api ${source.versions['node-addon-api']}`,
      licence: 'MIT',
      from: 'https://github.com/nodejs/node-addon-api',
      file: [
        path.join(modules, 'node-addon-api', 'LICENSE.md'),
        'node-addon-api-LICENSE.md',
      ],
    },
    {
      title: `node-api-headers ${source.versions['node-api-headers']}`,
      licence: 'MIT',
      from: 'https://github.com/nodejs/node-api-headers',
      file: [
        path.join(modules, 'node-api-headers', 'LICENSE'),
        'node-api-headers-LICENSE',
      ],
    },
    {
      title: 'JSON for Modern C++',
      licence: 'MIT',
      from: 'https://github.com/nlohmann/json, in llama.cpp',
      file: [
        path.join(llama, 'licenses', 'LICENSE-jsonhpp'),
        'nlohmann-json-LICENSE',
      ],
    },
    {
      title: 'cpp-httplib',
      licence: 'MIT',
      from: 'https://github.com/yhirose/cpp-httplib, in llama.cpp',
      file: [
        path.join(llama, 'vendor', 'cpp-httplib', 'LICENSE'),
        'cpp-httplib-LICENSE',
      ],
    },
    ...(engines.includes('win-x64-vulkan')
      ? [
          {
            title: `Vulkan-Headers ${SOURCES['vulkan-headers'].version}`,
            licence: 'Apache-2.0 or MIT',
            from: SOURCES['vulkan-headers'].url,
            file: [
              path.join(work, 'vulkan-headers', 'LICENSE.md'),
              'vulkan-headers-LICENSE.md',
            ],
          },
          {
            title: 'SPIRV-Headers',
            licence: 'MIT',
            from: SOURCES['spirv-headers'].url,
            file: [
              path.join(work, 'spirv-headers', 'LICENSE'),
              'spirv-headers-LICENSE',
            ],
          },
        ]
      : []),
  ];
  for (const { file } of parts) {
    fs.copyFileSync(file[0], path.join(dir, file[1]));
  }
  // Debian's and Ubuntu's list of what mingw-w64's runtime is made of.
  const runtime = '/usr/share/doc/mingw-w64-x86-64-dev/copyright';
  const hasRuntime = fs.existsSync(runtime);
  if (hasRuntime) {
    fs.copyFileSync(runtime, path.join(dir, 'mingw-w64-copyright'));
  }
  fs.writeFileSync(
    path.join(dir, 'NOTICE.txt'),
    [
      "Qortino's engine in Qortal Hub for Windows",
      '',
      'Qortal Hub (GPL-3.0) runs its AI helper with it. It was built by',
      "electron/scripts/build-qortino-engine.mjs, in Qortal Hub's source code,",
      'from the source below; BUILD_INFO.json has the versions and settings.',
      ...parts.flatMap(({ title, licence, from, file }) => [
        '',
        title,
        `  Licence: ${licence}, in ${file[1]}`,
        `  Source: ${from}`,
      ]),
      '',
      "Also linked in, from the build machine's packages:",
      '- the C++ library and libgcc of GCC: GPL-3.0 with the GCC Runtime',
      '  Library Exception, which allows this',
      '- parts of the mingw-w64 runtime with winpthreads: permissive licences' +
        (hasRuntime ? ',' : ''),
      ...(hasRuntime ? ['  in mingw-w64-copyright'] : []),
      '',
    ].join('\n')
  );
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.target !== TARGET) {
    throw new Error(
      `Only ${TARGET} is built here: for other systems node-llama-cpp's ` +
        'ready-made engine goes into the package.'
    );
  }
  if (args.engines.some((name) => !ENGINES.includes(name))) {
    throw new Error(`--engine is one of ${ENGINES.join(', ')}`);
  }
  if (args.release && args.engines !== ENGINES) {
    throw new Error('A package needs both engines: leave --engine out.');
  }
  if (args.ifNeeded && currentEngine(ENGINE_DIRECTORY, args.engines)) {
    console.info(`Qortino's engine is up to date in ${ENGINE_DIRECTORY}`);
    return;
  }
  if (process.platform !== 'linux') {
    throw new Error(
      "Qortino's engine for Windows is built on Linux: build it there and " +
        `copy electron/resources/qortino-engine/${TARGET} here.`
    );
  }
  const compiler = checkTools();
  const jobs = String(args.jobs || Math.max(1, os.cpus().length));
  const work = path.resolve(
    args.work ||
      path.join(os.homedir(), '.cache', 'qortal-hub-qortino-engine-build')
  );
  // The compilers' flags are split at spaces.
  if (/\s/.test(work)) {
    throw new Error(`The build folder can't contain spaces: ${work}`);
  }
  fs.mkdirSync(work, { recursive: true });

  const source = unpackSource(work);
  const settings = { ...SETTINGS, ...ownSource(work, source, compiler) };
  const env = {
    ...process.env,
    PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH}`,
  };
  const build = path.join(work, 'build');
  const made = path.join(work, 'made');
  for (const dir of [build, made]) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  // The second engine takes over what it has in common with the first.
  for (const engine of args.engines) {
    const vulkan = engine === 'win-x64-vulkan';
    const bin = path.join(build, 'bin');
    fs.rmSync(bin, { recursive: true, force: true });
    run(
      'cmake',
      [
        ...['-S', source.dir, '-B', build, '-G', 'Ninja'],
        ...definitions({
          ...settings,
          // Where llama.cpp's build file puts all the rest.
          CMAKE_RUNTIME_OUTPUT_DIRECTORY: bin,
          GGML_VULKAN: vulkan ? 'ON' : 'OFF',
          NLC_VARIANT: nameSuffix(engine, source.llamaCpp.release),
          ...(vulkan ? vulkanSettings(work, jobs) : {}),
        }),
      ],
      { env }
    );
    run(
      'cmake',
      [
        ...['--build', build, '-j', jobs, '--target', 'llama-addon'],
        // Every error, not only the first.
        ...['--', '-k', '0'],
      ],
      { env }
    );
    const dir = path.join(made, engine);
    fs.mkdirSync(dir, { recursive: true });
    for (const name of fs.readdirSync(bin)) {
      // Not the program that writes the shaders, which runs on this machine.
      if (!/\.(dll|node)$/.test(name)) continue;
      fs.copyFileSync(path.join(bin, name), path.join(dir, name));
    }
    fs.writeFileSync(
      path.join(dir, '_nlcBuildMetadata.json'),
      JSON.stringify(metadata(engine, source.llamaCpp))
    );
    await checkEngine(dir, engine, source.llamaCpp.release);
  }
  writeLicences(made, work, source, args.engines);
  const withoutWork = (value) => value.replaceAll(work, '.');
  const files = fs
    .readdirSync(made, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .sort();
  fs.writeFileSync(
    path.join(made, 'BUILD_INFO.json'),
    `${JSON.stringify(
      {
        target: TARGET,
        recipe: engineRecipe(),
        llamaCpp: source.llamaCpp,
        packages: source.versions,
        sources: args.engines.includes('win-x64-vulkan') ? SOURCES : {},
        compilers: {
          gcc: compiler.version,
          clang: compiler.clang.version,
        },
        machinePackages: machinePackages(),
        settings: Object.fromEntries(
          Object.entries(settings).map(([name, value]) => [
            name,
            withoutWork(value),
          ])
        ),
        files: Object.fromEntries(
          files.map((file) => [path.relative(made, file), sha256(file)])
        ),
      },
      null,
      2
    )}\n`
  );
  fs.rmSync(ENGINE_DIRECTORY, { recursive: true, force: true });
  fs.cpSync(made, ENGINE_DIRECTORY, { recursive: true });
  console.info(`Qortino's engine is in ${ENGINE_DIRECTORY}`);
}

if (
  process.argv[1] &&
  fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    await main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
