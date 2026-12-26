import { describe, expect, it } from 'vitest';
import {
  loadFailedMessage,
  type QortinoLoadFailure,
} from '../../../electron/src/qortino-llm-protocol';
import i18n from '../../i18n/i18n';
import { qortinoModelErrorText } from '../loadError';

const GB = 1024 ** 3;
const text = (message: string) => qortinoModelErrorText(message, i18n.t);

describe('why a model did not load', () => {
  it.each<[QortinoLoadFailure, string]>([
    [
      { reason: 'memory', needed: 17.3 * GB, free: 9.5 * GB },
      'This model needs about 17.3 GB of free memory on the processor, and 9.5 GB is free. Close other programs, or choose a smaller model.',
    ],
    [
      { reason: 'killed' },
      'The system stopped the model, most likely because memory ran out. Close other programs, or choose a smaller model.',
    ],
    [
      { reason: 'crashed', code: 132 },
      'The model crashed while loading (code 132).',
    ],
    [
      { reason: 'crashed', code: -1073741819 },
      'The model crashed while loading (code -1073741819).',
    ],
  ])('reads %o as the main process sends it', (failure, expected) => {
    // Whole bytes, as file sizes are.
    const sent =
      failure.reason === 'memory'
        ? {
            ...failure,
            needed: Math.round(failure.needed),
            free: Math.round(failure.free),
          }
        : failure;
    expect(text(loadFailedMessage(sent))).toBe(expected);
  });

  it('never says that as much is free as is needed', () => {
    const [needed, free] = [2_700_000_000, 2_690_000_000];
    expect(
      text(loadFailedMessage({ reason: 'memory', needed, free }))
    ).toContain('2.6 GB of free memory on the processor, and 2.5 GB is free');
  });

  it('says that the model stopped instead of "Model is not loaded"', () => {
    expect(text('Model is not loaded')).toBe(
      'The model stopped while answering. Ask again to start it.'
    );
  });

  it('shows any other message as it came', () => {
    expect(text('The model file is missing')).toBe('The model file is missing');
    expect(text('')).toBe('');
  });
});
