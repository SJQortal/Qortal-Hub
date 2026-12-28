import { describe, expect, it } from 'vitest';
import {
  loadFailedMessage,
  type QortinoLoadFailure,
} from '../../../electron/src/qortino-llm-protocol';
import i18n from '../../i18n/i18n';
import { qortinoComputerErrorText, qortinoModelErrorText } from '../loadError';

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
    // Windows' own numbers, as people look them up.
    [
      { reason: 'crashed', code: -1073741819 },
      'The model crashed while loading (code 0xC0000005).',
    ],
    [
      { reason: 'crashed', code: 3221225477 },
      'The model crashed while loading (code 0xC0000005).',
    ],
    [
      { reason: 'no_room' },
      'There is too little free memory for this model. Close other programs, or choose a smaller model.',
    ],
    [
      { reason: 'no_file' },
      "The model's file is not there any more. Download or add it again.",
    ],
    [
      { reason: 'bad_file', detail: "unknown: 'a:b'" },
      "The model's file is damaged, or of a kind Qortino can't use (unknown: 'a:b'). Remove the model, then download or add it again.",
    ],
    [
      { reason: 'no_engine', detail: 'C:\\hub\\x.node: 193' },
      "Qortino's engine does not start on this computer: C:\\hub\\x.node: 193",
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

  it.each<QortinoLoadFailure['reason']>([
    'no_answer',
    'old_linux',
    'old_processor',
    'rosetta',
    'unexplained',
    'windows_runtime',
  ])('has a text for %s', (reason) => {
    const said = text(`qortino_load_failed:${reason}`);
    expect(said).toMatch(/^[A-Z].* .*\.$/);
    expect(said).not.toMatch(/qortino_/);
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
    expect(text('Something else')).toBe('Something else');
    expect(text('qortino_load_failed:new_reason')).toBe(
      'qortino_load_failed:new_reason'
    );
    expect(text('')).toBe('');
  });

  it('does not send anybody to a model he does not have yet', () => {
    expect(
      qortinoComputerErrorText('qortino_load_failed:bad_file:why', i18n.t)
    ).toBe("Qortino's engine does not start on this computer: why");
  });
});
