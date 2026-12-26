/*
 * Linux: memory for Qortino's model engine (llama.cpp), straight from the
 * system.
 *
 * Electron's program brings its own malloc family, and every library it loads
 * gets that one. It ends the process when asked for one aligned block over
 * 1 GiB, however much memory is free. llama.cpp asks for such a block when it
 * rearranges a model's weights for the processor, as it does with Qortino's
 * own (1.6 GiB for the 4B model).
 *
 * Loaded with RTLD_GLOBAL before the engine, the functions here are found
 * ahead of the engine's own.
 *
 * Built by scripts/build-qortino-memory.mjs, loaded by
 * src/qortino-llm-memory.ts.
 */
#include <stddef.h>
#include <stdio.h>
#include <string.h>
#include <sys/mman.h>
#include <unistd.h>

#define EXPORTED __attribute__((visibility("default")))

/* The part of Node-API used here; Electron's program provides it. */
typedef void *(*napi_callback)(void *env, void *info);
extern int napi_create_function(void *env, const char *name, size_t length,
                                napi_callback callback, void *data,
                                void **result);
extern int napi_set_named_property(void *env, void *object, const char *name,
                                   void *value);
extern int napi_create_array(void *env, void **result);
extern int napi_create_double(void *env, double value, void **result);
extern int napi_set_element(void *env, void *array, unsigned index,
                            void *value);

/* Blocks up to here are left to the system, as Electron's malloc does. */
#define LARGE ((size_t)1 << 30)

/* The last block refused for want of memory, and what was free then. */
static size_t refused_size;
static size_t refused_free;

static size_t whole_pages(size_t size) {
  size_t page = (size_t)sysconf(_SC_PAGESIZE);
  return (size + page - 1) & ~(page - 1);
}

/*
 * What programs can still take without swapping; the most when not known.
 * Read digit by digit: sscanf and strtoull would tie a build to the glibc of
 * the computer it was made on.
 */
static size_t available_memory(void) {
  static const char name[] = "MemAvailable:";
  FILE *file = fopen("/proc/meminfo", "r");
  char line[128];
  size_t available = (size_t)-1;
  if (file == NULL) return available;
  while (fgets(line, sizeof line, file) != NULL) {
    const char *at = line + sizeof name - 1;
    size_t kib = 0;
    if (strncmp(line, name, sizeof name - 1) != 0) continue;
    while (*at == ' ') at++;
    while (*at >= '0' && *at <= '9') kib = kib * 10 + (size_t)(*at++ - '0');
    available = kib * 1024;
    break;
  }
  fclose(file);
  return available;
}

/*
 * The system hands out more memory than it has, and ends programs once it is
 * used: not only this one, the user's node can be the first to go. So a block
 * that does not fit is refused here, and the engine reports a failed load.
 */
static int has_room(size_t length) {
  size_t available;
  if (length <= LARGE) return 1;
  available = available_memory();
  if (length <= available) return 1;
  refused_size = length;
  refused_free = available;
  return 0;
}

EXPORTED void *ggml_aligned_malloc(size_t size) {
  size_t length = whole_pages(size);
  void *block;
  /* Nothing asked for, or so much that rounding it up overflowed. */
  if (size == 0 || length < size || !has_room(length)) return NULL;
  block = mmap(NULL, length, PROT_READ | PROT_WRITE,
               MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  return block == MAP_FAILED ? NULL : block;
}

EXPORTED void ggml_aligned_free(void *block, size_t size) {
  if (block != NULL) munmap(block, whole_pages(size));
}

/*
 * ggml_backend_amx_buffer_type(), a C++ function: the engine's way to use the
 * AMX units of newer Intel server processors, NULL where there are none. It
 * takes its block with ggml_aligned_malloc but gives it back with free(),
 * which ends the process for memory that is not from malloc. Without it the
 * engine uses the same processor's AVX-512 units.
 */
EXPORTED void *_Z28ggml_backend_amx_buffer_typev(void) { return NULL; }

/* [bytes asked for, bytes free then] of the last refusal, told once. */
static void *refused_block(void *env, void *info) {
  void *result = NULL, *size, *available;
  (void)info;
  if (refused_size == 0) return NULL;
  if (napi_create_array(env, &result) != 0 ||
      napi_create_double(env, (double)refused_size, &size) != 0 ||
      napi_create_double(env, (double)refused_free, &available) != 0 ||
      napi_set_element(env, result, 0, size) != 0 ||
      napi_set_element(env, result, 1, available) != 0)
    return NULL;
  refused_size = 0;
  return result;
}

EXPORTED void *napi_register_module_v1(void *env, void *exports) {
  void *function;
  if (napi_create_function(env, "refusedBlock", (size_t)-1, refused_block,
                           NULL, &function) == 0)
    napi_set_named_property(env, exports, "refusedBlock", function);
  return exports;
}
