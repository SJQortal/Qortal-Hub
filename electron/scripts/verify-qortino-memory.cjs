const fs = require('node:fs');
const path = require('node:path');

/** What libggml-base.so calls for its memory, and the library takes over. */
const FUNCTIONS = ['ggml_aligned_malloc', 'ggml_aligned_free'];
/**
 * And its function for Intel's AMX units, which can't do with that memory
 * (native/qortino-memory/qortino_memory.c). Only in the x64 engine.
 */
const AMX_FUNCTION = '_Z28ggml_backend_amx_buffer_typev';
const AMX_ENGINE = 'libggml-cpu-sapphirerapids.so';
/** The processor in an ELF file's header (e_machine). */
const ELF_MACHINES = { 62: 'x64', 183: 'arm64' };

function read(file, what) {
  try {
    return fs.readFileSync(file);
  } catch (error) {
    throw new Error(`${what} is missing: ${file}`, { cause: error });
  }
}

/**
 * Fail a Linux package whose Qortino would crash on the processor: one
 * without the memory library, or whose engine no longer has the functions
 * the library takes over by those names (after an engine upgrade, say).
 */
function verifyQortinoMemory(resourcesDir) {
  const unpacked = path.join(resourcesDir, 'app.asar.unpacked');
  const file = path.join(unpacked, 'build', 'qortino-memory.node');
  const library = read(file, "Qortino's memory library");
  const arch =
    library.length > 20 && library.subarray(1, 4).toString() === 'ELF'
      ? ELF_MACHINES[library.readUInt16LE(18)]
      : undefined;
  if (
    !arch ||
    ![...FUNCTIONS, AMX_FUNCTION].every((name) => library.includes(name))
  ) {
    throw new Error(`Qortino's memory library is not usable: ${file}`);
  }
  const target = `linux-${arch}`;
  const engine = (name) =>
    read(
      path.join(
        unpacked,
        'node_modules',
        '@node-llama-cpp',
        target,
        'bins',
        target,
        name
      ),
      `Qortino's engine for ${target}`
    );
  const base = engine('libggml-base.so');
  if (
    !FUNCTIONS.every((name) => base.includes(name)) ||
    (arch === 'x64' && !engine(AMX_ENGINE).includes(AMX_FUNCTION))
  ) {
    throw new Error(
      "Qortino's engine no longer has the functions its memory library " +
        'takes over: update native/qortino-memory'
    );
  }
}

module.exports = { verifyQortinoMemory };
