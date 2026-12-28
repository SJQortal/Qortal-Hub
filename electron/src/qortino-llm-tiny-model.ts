/**
 * A language model of a few hundred kilobytes that knows nothing: made up
 * numbers in the shape of Qortino's own model (Qwen3, Q4_K_M). The engine
 * opens it and calculates with it as with a real one, so it shows whether
 * Qortino can run on a computer before 2.3 GB are downloaded.
 *
 * Written as a GGUF file, version 3:
 * https://github.com/ggml-org/ggml/blob/master/docs/gguf.md
 */

const WIDTH = 256;
const HEADS = 4;
const LAYERS = 2;
const ALIGNMENT = 32;

/** Numbers of the GGUF format. */
const VALUE = { uint32: 4, int32: 5, float32: 6, string: 8, array: 9 };
const TENSOR = { f32: 0, q4k: 12, q6k: 14 };
/** Weights are packed in blocks of 256. */
const BLOCK = 256;
const BLOCK_BYTES = { [TENSOR.q4k]: 144, [TENSOR.q6k]: 210 };

/** The same numbers on every computer (xorshift32). */
function randomBytes(seed: number): (length: number) => Buffer {
  let state = seed;
  return (length) => {
    const bytes = Buffer.alloc(length);
    for (let index = 0; index < length; index += 1) {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      bytes[index] = state & 0xff;
    }
    return bytes;
  };
}

const uint32 = (value: number) => {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(value);
  return bytes;
};
const uint64 = (value: number) => {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt(value));
  return bytes;
};
const float32 = (value: number) => {
  const bytes = Buffer.alloc(4);
  bytes.writeFloatLE(value);
  return bytes;
};
/** Half precision, only for the small powers of two used here. */
const float16 = (exponent: number) => {
  const bytes = Buffer.alloc(2);
  bytes.writeUInt16LE((exponent + 15) << 10);
  return bytes;
};
const text = (value: string) => {
  const bytes = Buffer.from(value, 'utf8');
  return Buffer.concat([uint64(bytes.length), bytes]);
};

type Setting = [key: string, type: number, value: Buffer];

const setting = {
  number: (key: string, value: number): Setting => [
    key,
    VALUE.uint32,
    uint32(value),
  ],
  fraction: (key: string, value: number): Setting => [
    key,
    VALUE.float32,
    float32(value),
  ],
  text: (key: string, value: string): Setting => [
    key,
    VALUE.string,
    text(value),
  ],
  texts: (key: string, values: string[]): Setting => [
    key,
    VALUE.array,
    Buffer.concat([
      uint32(VALUE.string),
      uint64(values.length),
      ...values.map(text),
    ]),
  ],
  numbers: (key: string, values: number[]): Setting => [
    key,
    VALUE.array,
    Buffer.concat([
      uint32(VALUE.int32),
      uint64(values.length),
      ...values.map(uint32),
    ]),
  ],
};

/** The 256 bytes as the characters that GPT-2's vocabulary writes them with. */
function byteCharacters(): string[] {
  let next = 256;
  return Array.from({ length: 256 }, (_, byte) => {
    const printable =
      (byte >= 33 && byte <= 126) || (byte >= 161 && byte !== 173);
    if (printable) return String.fromCharCode(byte);
    next += 1;
    return String.fromCharCode(next - 1);
  });
}

type Tensor = { name: string; shape: number[]; type: number; data: Buffer };

export function tinyModel(): Buffer {
  const random = randomBytes(20_261_228);
  const vocabulary = [...byteCharacters(), 'Ġt', '<|endoftext|>'];
  const headWidth = WIDTH / HEADS;

  /** Weights around zero, in the packing most of Qortino's model is in. */
  const q4k = (name: string, columns: number, rows: number): Tensor => {
    const blocks = (columns * rows) / BLOCK;
    const data = Buffer.concat(
      Array.from({ length: blocks }, () =>
        Buffer.concat([float16(-12), float16(-9), random(140)])
      )
    );
    return { name, shape: [columns, rows], type: TENSOR.q4k, data };
  };
  /** The packing of the weights that matter most. */
  const q6k = (name: string, columns: number, rows: number): Tensor => {
    const blocks = (columns * rows) / BLOCK;
    const data = Buffer.concat(
      Array.from({ length: blocks }, () =>
        Buffer.concat([random(208), float16(-14)])
      )
    );
    return { name, shape: [columns, rows], type: TENSOR.q6k, data };
  };
  const ones = (name: string, length: number): Tensor => ({
    name,
    shape: [length],
    type: TENSOR.f32,
    data: Buffer.concat(Array.from({ length }, () => float32(1))),
  });

  const tensors: Tensor[] = [
    q4k('token_embd.weight', WIDTH, vocabulary.length),
    ones('output_norm.weight', WIDTH),
  ];
  for (let layer = 0; layer < LAYERS; layer += 1) {
    const name = (part: string) => `blk.${layer}.${part}.weight`;
    tensors.push(
      ones(name('attn_norm'), WIDTH),
      ones(name('attn_q_norm'), headWidth),
      ones(name('attn_k_norm'), headWidth),
      q4k(name('attn_q'), WIDTH, WIDTH),
      q4k(name('attn_k'), WIDTH, WIDTH),
      q6k(name('attn_v'), WIDTH, WIDTH),
      q4k(name('attn_output'), WIDTH, WIDTH),
      ones(name('ffn_norm'), WIDTH),
      q4k(name('ffn_gate'), WIDTH, WIDTH),
      q4k(name('ffn_up'), WIDTH, WIDTH),
      q6k(name('ffn_down'), WIDTH, WIDTH)
    );
  }

  const settings: Setting[] = [
    setting.text('general.architecture', 'qwen3'),
    setting.text('general.name', 'Qortino check'),
    setting.number('qwen3.block_count', LAYERS),
    setting.number('qwen3.context_length', 512),
    setting.number('qwen3.embedding_length', WIDTH),
    setting.number('qwen3.feed_forward_length', WIDTH),
    setting.number('qwen3.attention.head_count', HEADS),
    setting.number('qwen3.attention.head_count_kv', HEADS),
    setting.number('qwen3.attention.key_length', headWidth),
    setting.number('qwen3.attention.value_length', headWidth),
    setting.fraction('qwen3.attention.layer_norm_rms_epsilon', 1e-6),
    setting.fraction('qwen3.rope.freq_base', 1_000_000),
    setting.text('tokenizer.ggml.model', 'gpt2'),
    setting.text('tokenizer.ggml.pre', 'qwen2'),
    setting.texts('tokenizer.ggml.tokens', vocabulary),
    // Every one an ordinary token (1), the last one a control token (3).
    setting.numbers(
      'tokenizer.ggml.token_type',
      vocabulary.map((_, index) => (index === vocabulary.length - 1 ? 3 : 1))
    ),
    setting.texts('tokenizer.ggml.merges', ['Ġ t']),
    setting.number('tokenizer.ggml.eos_token_id', vocabulary.length - 1),
  ];

  const padded = (bytes: Buffer) =>
    Buffer.concat([
      bytes,
      Buffer.alloc((ALIGNMENT - (bytes.length % ALIGNMENT)) % ALIGNMENT),
    ]);
  let offset = 0;
  const contents = tensors.map((tensor) => {
    const data = padded(tensor.data);
    const entry = Buffer.concat([
      text(tensor.name),
      uint32(tensor.shape.length),
      ...tensor.shape.map(uint64),
      uint32(tensor.type),
      uint64(offset),
    ]);
    offset += data.length;
    return { entry, data };
  });

  return Buffer.concat([
    padded(
      Buffer.concat([
        Buffer.from('GGUF'),
        uint32(3),
        uint64(tensors.length),
        uint64(settings.length),
        ...settings.flatMap(([key, type, value]) => [
          text(key),
          uint32(type),
          value,
        ]),
        ...contents.map(({ entry }) => entry),
      ])
    ),
    ...contents.map(({ data }) => data),
  ]);
}
