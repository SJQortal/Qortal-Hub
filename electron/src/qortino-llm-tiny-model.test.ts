import { describe, expect, it } from 'vitest';
import { tinyModel } from './qortino-llm-tiny-model';

/** Reads the file back as the format describes it. */
function readGguf(file: Buffer) {
  let at = 0;
  const uint32 = () => file.readUInt32LE((at += 4) - 4);
  const uint64 = () => Number(file.readBigUInt64LE((at += 8) - 8));
  const text = () => {
    const length = uint64();
    return file.toString('utf8', at, (at += length));
  };
  const value = (type: number): unknown => {
    if (type === 8) return text();
    if (type === 6) return file.readFloatLE((at += 4) - 4);
    if (type !== 9) return uint32();
    const items = uint32();
    return Array.from({ length: uint64() }, () => value(items));
  };
  expect(file.toString('latin1', 0, (at = 4))).toBe('GGUF');
  expect(uint32()).toBe(3);
  const [tensorCount, settingCount] = [uint64(), uint64()];
  const settings = Object.fromEntries(
    Array.from({ length: settingCount }, () => [text(), value(uint32())])
  );
  const tensors = Array.from({ length: tensorCount }, () => ({
    name: text(),
    shape: Array.from({ length: uint32() }, uint64),
    type: uint32(),
    offset: uint64(),
  }));
  return { settings, tensors, dataStart: Math.ceil(at / 32) * 32 };
}

describe('the tiny model that tries out a computer', () => {
  const file = tinyModel();
  const { settings, tensors, dataStart } = readGguf(file);

  it("is of the same kind as Qortino's own, and small", () => {
    expect(settings['general.architecture']).toBe('qwen3');
    // Q4_K and Q6_K, what a Q4_K_M model like Qortino's is packed in.
    expect(new Set(tensors.map(({ type }) => type))).toEqual(
      new Set([0, 12, 14])
    );
    expect(file.length).toBeLessThan(1_000_000);
  });

  it('is whole: every part follows the one before it, up to the end', () => {
    const bytesPerBlock: Record<number, number> = { 0: 1024, 12: 144, 14: 210 };
    let end = 0;
    for (const { offset, shape, type } of tensors) {
      expect(offset).toBe(end);
      const weights = shape.reduce((all, length) => all * length, 1);
      end =
        Math.ceil((offset + (weights / 256) * bytesPerBlock[type]) / 32) * 32;
    }
    expect(file.length).toBe(dataStart + end);
    const words = settings['tokenizer.ggml.tokens'] as string[];
    expect(new Set(words).size).toBe(words.length);
    expect(tensors[0].shape[1]).toBe(words.length);
  });

  it('is the same every time', () => {
    expect(tinyModel().equals(file)).toBe(true);
  });
});
