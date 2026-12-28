import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../../../i18n/i18n';

const download = vi.hoisted(() => ({
  chooseQortinoModelLayout: vi.fn(),
  installQortinoModel: vi.fn(() => new Promise(() => undefined)),
  reclaimOldQortinoFiles: vi.fn(async () => 0),
  savedModelBytes: vi.fn(async () => 0),
}));
vi.mock('../../../qortinoAgent/download', async () => ({
  ...(await vi.importActual<object>('../../../qortinoAgent/download')),
  ...download,
}));

import { resetQortinoComputerCheckForTests } from '../../../qortinoAgent/computerCheck';
import {
  cancelQortinoInstallJob,
  resetQortinoInstallJobForTests,
  resumeQortinoInstallIfPending,
  startQortinoInstallJob,
} from '../../../qortinoAgent/installJob';
import { getQortinoInstallJob } from '../../../qortinoAgent/installJobStore';
import { setPendingQortinoInstall } from '../../../qortinoAgent/installPending';
import { QORTINO_MODEL } from '../../../qortinoAgent/manifest';
import type {
  QortinoComputerCheck,
  QortinoLlmBridge,
} from '../../../qortinoAgent/qortinoLlm';
import {
  getQortinoSettings,
  resetQortinoSettingsForTests,
  updateQortinoSettings,
} from '../../../qortinoAgent/settings';
import { subscribeToEvent, unsubscribeFromEvent } from '../../../utils/events';
import { QortinoAgentGate } from './QortinoAgentGate';

const works: QortinoComputerCheck = {
  ok: true,
  cardFails: false,
  rosetta: false,
  report: 'First try: works',
};
const fails = (reason: string): QortinoComputerCheck => ({
  ok: false,
  failure: `qortino_load_failed:${reason}`,
  cardFails: false,
  rosetta: reason === 'rosetta',
  report: `First try: ${reason}`,
});

describe("Qortino's download page, before anything is downloaded", () => {
  const checkComputer = vi.fn<QortinoLlmBridge['checkComputer']>();
  const openExternal = vi.fn();
  const open = () =>
    render(
      <QortinoAgentGate
        onCancel={vi.fn()}
        onInstalled={vi.fn()}
        onOpenModels={vi.fn()}
      />
    );
  const assemble = () =>
    screen.getByRole('button', { name: 'Assemble Qortino' });

  beforeEach(() => {
    vi.clearAllMocks();
    download.chooseQortinoModelLayout.mockResolvedValue(QORTINO_MODEL);
    window.qortinoLlm = {
      checkComputer,
      getDeviceTier: async () => ({
        totalRamBytes: 16 * 1024 ** 3,
        availRamBytes: 8 * 1024 ** 3,
        availStorageBytes: 99 * 1024 ** 3,
        totalStorageBytes: 99 * 1024 ** 3,
        lowMemory: false,
      }),
      on: () => () => undefined,
    } as unknown as QortinoLlmBridge;
    vi.stubGlobal('electronAPI', { openExternal });
  });

  afterEach(() => {
    resetQortinoInstallJobForTests();
    resetQortinoComputerCheckForTests();
    resetQortinoSettingsForTests();
    setPendingQortinoInstall(false);
    delete window.qortinoLlm;
    vi.unstubAllGlobals();
  });

  it('waits for the check, then offers the download without a word', async () => {
    let answer!: (result: QortinoComputerCheck) => void;
    checkComputer.mockReturnValue(new Promise((done) => (answer = done)));
    open();
    expect(await screen.findByText(/Trying out whether/)).toBeInTheDocument();
    expect(assemble()).toBeDisabled();
    await act(async () => answer(works));
    await waitFor(() => expect(assemble()).toBeEnabled());
    expect(screen.queryByText(/Trying out whether/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Copy report' })).toBeNull();
  });

  it('offers no download where Qortino cannot run, and says why', async () => {
    checkComputer.mockResolvedValue(fails('old_linux'));
    open();
    expect(await screen.findByRole('alert')).toHaveTextContent(
      /can't run on this computer as it is.*This Linux is too old/
    );
    expect(assemble()).toBeDisabled();
    // A bigger model would not run either.
    expect(screen.queryByRole('button', { name: 'Other models' })).toBeNull();
  });

  it('gives the way to what Windows is missing, and checks again', async () => {
    checkComputer.mockResolvedValueOnce(fails('windows_runtime'));
    open();
    fireEvent.click(
      await screen.findByRole('button', { name: 'Get it from Microsoft' })
    );
    expect(openExternal).toHaveBeenCalledWith(
      expect.stringMatching(/^https:\/\/learn\.microsoft\.com\//)
    );
    checkComputer.mockResolvedValueOnce(works);
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    await waitFor(() => expect(assemble()).toBeEnabled());
    expect(checkComputer).toHaveBeenLastCalledWith({ again: true, gpu: true });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each([
    [true, 'Report copied.'],
    [false, 'The report could not be copied.'],
  ])('copies the report (allowed: %s)', async (allowed, notice) => {
    const writeText = vi.fn(async (_text: string) => {
      if (!allowed) throw new Error('not allowed');
    });
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    const notices: string[] = [];
    const listen = (event: CustomEvent) => notices.push(event.detail.message);
    subscribeToEvent('openGlobalSnackBar', listen);
    checkComputer.mockResolvedValue(fails('crashed:3221225477'));
    open();
    expect(
      await screen.findByText(/crashes on this computer \(code 0xC0000005\)/)
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Copy report' }));
    await waitFor(() => expect(notices).toEqual([notice]));
    expect(writeText).toHaveBeenCalledWith('First try: crashed:3221225477');
    unsubscribeFromEvent('openGlobalSnackBar', listen);
  });

  it('says that the Mac version for Apple chips is faster, and lets him run', async () => {
    checkComputer.mockResolvedValue({ ...works, rosetta: true });
    open();
    expect(await screen.findByText(/but slowly/)).toBeInTheDocument();
    expect(assemble()).toBeEnabled();
  });

  it('switches a graphics card off that fails, and offers the download', async () => {
    checkComputer.mockResolvedValue({ ...works, cardFails: true });
    open();
    expect(
      await screen.findByText(
        /not on its graphics card.*switched off “Use the graphics card”/
      )
    ).toBeInTheDocument();
    expect(assemble()).toBeEnabled();
    expect(getQortinoSettings().useGpu).toBe(false);
    fireEvent.click(assemble());
    await waitFor(() =>
      expect(download.installQortinoModel).toHaveBeenCalled()
    );
    expect(checkComputer).toHaveBeenCalledTimes(1);
  });

  it('tries what the settings say, and again when they change', async () => {
    updateQortinoSettings({ useGpu: false });
    checkComputer.mockResolvedValue(works);
    const { unmount } = open();
    await waitFor(() => expect(assemble()).toBeEnabled());
    expect(checkComputer).toHaveBeenLastCalledWith({
      again: false,
      gpu: false,
    });
    unmount();
    updateQortinoSettings({ useGpu: true });
    open();
    await waitFor(() => expect(checkComputer).toHaveBeenCalledTimes(2));
    expect(checkComputer).toHaveBeenLastCalledWith({ again: false, gpu: true });
    await waitFor(() => expect(assemble()).toBeEnabled());
  });

  it('is cancelled at once while a driver keeps the check waiting', async () => {
    checkComputer.mockReturnValue(new Promise(() => undefined));
    startQortinoInstallJob();
    cancelQortinoInstallJob();
    await waitFor(() =>
      expect(getQortinoInstallJob().status).toBe('cancelled')
    );
    expect(download.installQortinoModel).not.toHaveBeenCalled();
  });

  it('offers the download when the check itself did not work', async () => {
    checkComputer.mockRejectedValue(new Error('disk full'));
    open();
    await waitFor(() => expect(checkComputer).toHaveBeenCalled());
    await waitFor(() => expect(assemble()).toBeEnabled());
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('downloads nothing either when Hub carries on with an old download', async () => {
    checkComputer.mockResolvedValue(fails('old_processor'));
    setPendingQortinoInstall(true);
    await resumeQortinoInstallIfPending();
    await waitFor(() => expect(getQortinoInstallJob().status).toBe('failed'));
    expect(download.installQortinoModel).not.toHaveBeenCalled();
    // The page says it once.
    open();
    expect(
      await screen.findAllByText(/processor lacks something/)
    ).toHaveLength(1);
  });

  it('leaves a running download alone', async () => {
    checkComputer.mockResolvedValue(works);
    startQortinoInstallJob();
    await waitFor(() =>
      expect(download.installQortinoModel).toHaveBeenCalled()
    );
    open();
    await screen.findByRole('button', { name: 'Hide' });
    expect(checkComputer).toHaveBeenCalledTimes(1);
  });
});
