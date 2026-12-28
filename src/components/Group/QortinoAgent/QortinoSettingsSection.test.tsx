import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import '../../../i18n/i18n';
import { resetQortinoComputerCheckForTests } from '../../../qortinoAgent/computerCheck';
import { QORTINO_MODEL } from '../../../qortinoAgent/manifest';
import {
  ensureQortinoModel,
  resetQortinoModelSessionForTests,
} from '../../../qortinoAgent/modelSession';
import {
  getQortinoSettings,
  resetQortinoSettingsForTests,
} from '../../../qortinoAgent/settings';
import type { QortinoLoadResult } from '../../../qortinoAgent/qortinoLlm';
import { QortinoSettingsSection } from './QortinoSettingsSection';

const INSTALL = {
  installed: true,
  modelId: QORTINO_MODEL.id,
  llmPath: `/agent/models/${QORTINO_MODEL.parts[0].filename}`,
};

function renderSection(
  overrides: Partial<Parameters<typeof QortinoSettingsSection>[0]> = {}
) {
  const props = {
    install: INSTALL,
    hasChats: true,
    onDeleteAllChats: vi.fn(),
    onRemoveQortino: vi.fn(async () => undefined),
    ...overrides,
  };
  render(<QortinoSettingsSection {...props} />);
  return props;
}

describe("Qortino's settings", () => {
  afterEach(() => {
    delete window.qortinoLlm;
    delete (Element.prototype as Partial<Element>).scrollIntoView;
    resetQortinoComputerCheckForTests();
    resetQortinoModelSessionForTests();
    resetQortinoSettingsForTests();
    localStorage.clear();
  });

  it('groups the settings under their headings', () => {
    renderSection();
    for (const heading of ['Answers', 'This computer', 'Chats and storage']) {
      expect(
        screen.getByRole('heading', { name: heading })
      ).toBeInTheDocument();
    }
  });

  it('tries out the computer when asked to, and says how it went', async () => {
    const checkComputer = vi.fn(async () => ({
      ok: true,
      cardFails: false,
      rosetta: false,
      report: 'First try: works',
    }));
    window.qortinoLlm = { checkComputer } as unknown as Window['qortinoLlm'];
    const scrolledTo: string[] = [];
    // jsdom has none.
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolledTo.push(this.textContent ?? '');
    };
    renderSection();
    const button = screen.getByRole('button', {
      name: 'Check whether Qortino can run here',
    });
    expect(checkComputer).not.toHaveBeenCalled();
    fireEvent.click(button);
    expect(button).toBeDisabled();
    expect(
      await screen.findByText('Qortino can run on this computer.')
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Copy report' })
    ).toBeInTheDocument();
    expect(scrolledTo).toEqual([
      'Qortino can run on this computer.Copy report',
    ]);

    checkComputer.mockRejectedValueOnce(new Error('disk full'));
    fireEvent.click(button);
    expect(
      await screen.findByText('The check itself did not work: disk full')
    ).toBeInTheDocument();
    expect(checkComputer).toHaveBeenCalledWith({ again: true, gpu: true });
  });

  it('changes answers, text size, keep-ready, the Enter key and the graphics card', () => {
    renderSection();
    fireEvent.click(screen.getByRole('button', { name: 'Short' }));
    fireEvent.click(screen.getByRole('button', { name: 'Large' }));
    fireEvent.click(screen.getByRole('button', { name: 'While Hub is open' }));
    fireEvent.click(screen.getByRole('checkbox', { name: /Enter key sends/ }));
    fireEvent.click(
      screen.getByRole('checkbox', { name: /Use the graphics card/ })
    );
    expect(getQortinoSettings()).toEqual({
      answerLength: 'short',
      textSize: 'large',
      enterSends: false,
      keepReady: 'open',
      useGpu: false,
    });
    expect(screen.getByRole('button', { name: 'Short' })).toHaveAttribute(
      'aria-pressed',
      'true'
    );
  });

  describe('what the model runs on now', () => {
    let modelLost: () => void;
    /** Load a model with this many of its 49 layers on the graphics card. */
    const load = async (
      gpuLayers: number,
      offCard?: QortinoLoadResult['offCard']
    ) => {
      window.qortinoLlm = {
        loadModel: async () => ({
          loaded: true,
          path: '/m/a.gguf',
          gpu: gpuLayers ? 'vulkan' : false,
          gpuLayers,
          totalLayers: 49,
          offCard,
        }),
        on: (_event: string, listener: () => void) => {
          modelLost = listener;
          return () => undefined;
        },
      } as unknown as typeof window.qortinoLlm;
      await act(() => ensureQortinoModel({ path: '/m/a.gguf', nCtx: 4096 }));
    };
    const line = () => screen.getByRole('status').textContent;

    it('says nothing until a model is loaded, or once it is gone', async () => {
      renderSection();
      expect(line()).toBe('');
      await load(49);
      expect(line()).toBe('Running on the graphics card now.');
      act(() => modelLost());
      expect(line()).toBe('');
    });

    it.each([
      [
        20,
        undefined,
        'Running partly on the graphics card now, the rest on the processor.',
      ],
      [0, undefined, 'Running on the processor now.'],
      [
        0,
        'no_card',
        "Running on the processor now: Hub found no graphics card it can use. On Windows and Linux it needs the card's Vulkan driver.",
      ],
      [
        0,
        'no_room',
        'Running on the processor now: the graphics card has too little free memory for this model.',
      ],
      [
        0,
        'failed',
        'Running on the processor now: the model did not start on the graphics card. Switch this off and on to try again.',
      ],
    ] as const)(
      'with %i layers on the card (%s)',
      async (layers, why, text) => {
        renderSection();
        await load(layers, why);
        expect(line()).toBe(text);
      }
    );
  });

  it('asks before deleting every chat', () => {
    const props = renderSection();
    fireEvent.click(screen.getByRole('button', { name: 'Delete all chats' }));
    expect(props.onDeleteAllChats).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(props.onDeleteAllChats).toHaveBeenCalledTimes(1);
  });

  it('offers no remove before Qortino is downloaded', () => {
    renderSection({ install: { installed: false } });
    expect(
      screen.queryByRole('button', {
        name: "Remove Qortino's model from this computer",
      })
    ).not.toBeInTheDocument();
  });

  it('has nothing to delete when no chat has messages', () => {
    renderSection({ hasChats: false });
    expect(
      screen.getByRole('button', { name: 'Delete all chats' })
    ).toBeDisabled();
  });

  it('shows the model on this computer and removes it after a confirm', async () => {
    const props = renderSection();
    expect(
      screen.getByText('Qwen3 4B Instruct 2507 · 2.3 GB on this computer')
    ).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole('button', {
        name: "Remove Qortino's model from this computer",
      })
    );
    expect(props.onRemoveQortino).not.toHaveBeenCalled();
    expect(
      screen.getByText(/This deletes Qortino's model \(2\.3 GB\)/)
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(props.onRemoveQortino).toHaveBeenCalledTimes(1));
  });

  it('says why when removing failed, and lets the user cancel', async () => {
    renderSection({
      onRemoveQortino: vi.fn(async () => {
        throw new Error('cleanupStorage failed: busy');
      }),
    });
    fireEvent.click(
      screen.getByRole('button', {
        name: "Remove Qortino's model from this computer",
      })
    );
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    expect(
      await screen.findByText(
        'Could not remove Qortino: cleanupStorage failed: busy'
      )
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(
      screen.getByRole('button', {
        name: "Remove Qortino's model from this computer",
      })
    ).toBeInTheDocument();
  });
});
