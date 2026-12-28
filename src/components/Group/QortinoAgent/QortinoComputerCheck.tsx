import { Box, Button, CircularProgress, Typography } from '@mui/material';
import { alpha } from '@mui/material/styles';
import ContentCopyRoundedIcon from '@mui/icons-material/ContentCopyRounded';
import OpenInNewRoundedIcon from '@mui/icons-material/OpenInNewRounded';
import { useTranslation } from 'react-i18next';
import {
  checkQortinoComputer,
  useQortinoComputerCheck,
} from '../../../qortinoAgent/computerCheck';
import {
  qortinoComputerErrorText,
  qortinoLoadFailureReason,
} from '../../../qortinoAgent/loadError';
import { executeEvent } from '../../../utils/events';
import { openHttpUrlExternally } from '../../../utils/openExternalHttp';

/** Microsoft's own page of the package, with the download for each Windows. */
const WINDOWS_RUNTIME_PAGE =
  'https://learn.microsoft.com/cpp/windows/latest-supported-vc-redist';

/** In the settings the answer opens below the button, often out of view. */
const bringIntoView = (answer: HTMLElement | null) =>
  answer?.scrollIntoView?.({ block: 'nearest' });

/**
 * Whether Qortino can run on this computer (computerCheck.ts): while it is
 * tried, or what came of it, with what to do about it. `showPassed` for the
 * settings, where the user asked; the download page says nothing then.
 */
export function QortinoComputerCheck({ showPassed }: { showPassed?: boolean }) {
  const { t } = useTranslation(['core']);
  const { checking, error, result } = useQortinoComputerCheck();

  if (checking) {
    return (
      <Box role="status" sx={{ alignItems: 'center', display: 'flex', gap: 1 }}>
        <CircularProgress size={18} />
        <Typography sx={{ fontSize: '0.82rem' }}>
          {t('core:qortino_agent.check.checking')}
        </Typography>
      </Box>
    );
  }
  if (error) {
    return showPassed ? (
      <Typography role="alert" sx={{ fontSize: '0.8rem' }}>
        {t('core:qortino_agent.check.not_checked', { reason: error })}
      </Typography>
    ) : null;
  }
  if (!result) return null;
  const note = result.rosetta || result.cardFails;
  if (result.ok && !note && !showPassed) return null;

  const failure = result.failure ?? '';
  let text: string;
  if (!result.ok) {
    text = qortinoComputerErrorText(failure, t);
  } else if (result.rosetta) {
    text = t('core:qortino_agent.check.works_rosetta');
  } else if (result.cardFails) {
    text = t('core:qortino_agent.check.works_processor', {
      setting: t('core:qortino_agent.settings.gpu.label'),
    });
  } else {
    text = t('core:qortino_agent.check.works');
  }

  const copyReport = async () => {
    const copied = await navigator.clipboard.writeText(result.report).then(
      () => true,
      () => false
    );
    executeEvent('openGlobalSnackBar', {
      type: copied ? 'success' : 'warning',
      message: t(
        copied
          ? 'core:qortino_agent.report.copied_only'
          : 'core:qortino_agent.report.copy_failed_only'
      ),
      dismissible: true,
      duration: 7_000,
    });
  };

  return (
    <Box
      // A box of its own, not the one that said it was checking.
      key="answer"
      ref={showPassed ? bringIntoView : undefined}
      role={result.ok ? 'status' : 'alert'}
      sx={(theme) => {
        const color = result.ok
          ? theme.palette.success.main
          : theme.palette.warning.main;
        return {
          background: alpha(color, 0.12),
          border: `1px solid ${alpha(color, 0.45)}`,
          borderRadius: '12px',
          display: 'flex',
          flexDirection: 'column',
          gap: 0.75,
          px: 1.25,
          py: 1.1,
        };
      }}
    >
      {!result.ok && (
        <Typography sx={{ fontSize: '0.88rem', fontWeight: 700 }}>
          {t('core:qortino_agent.check.cannot_title')}
        </Typography>
      )}
      <Typography sx={{ fontSize: '0.82rem', lineHeight: 1.45 }}>
        {text}
      </Typography>
      <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.75 }}>
        {qortinoLoadFailureReason(failure) === 'windows_runtime' && (
          <Button
            onClick={() => openHttpUrlExternally(WINDOWS_RUNTIME_PAGE)}
            size="small"
            startIcon={<OpenInNewRoundedIcon />}
            sx={{ textTransform: 'none' }}
            variant="outlined"
          >
            {t('core:qortino_agent.check.get_runtime')}
          </Button>
        )}
        {!result.ok && (
          <Button
            onClick={() => void checkQortinoComputer(true)}
            size="small"
            sx={{ textTransform: 'none' }}
            variant="outlined"
          >
            {t('core:qortino_agent.check.again')}
          </Button>
        )}
        <Button
          onClick={() => void copyReport()}
          size="small"
          startIcon={<ContentCopyRoundedIcon />}
          sx={{ textTransform: 'none' }}
        >
          {t('core:qortino_agent.check.copy_report')}
        </Button>
      </Box>
    </Box>
  );
}
