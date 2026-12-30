import { useCallback, useEffect, useRef, useState } from 'react';
import * as recorder from '../services/examRecorder';

export interface RecordingState {
  mode: 'none' | 'local' | 's3';
  password?: string;
  nextPartIndex?: number;
  finalized?: boolean;
}

export function useAssessmentRecording() {
  const [config, configure] = useState<RecordingState>({ mode: 'none' });
  const [lost, setLost] = useState(false);
  const [warning, setWarning] = useState('');
  const [busy, setBusy] = useState(false);
  const [finishing, setFinishing] = useState(false);
  const [retry, setRetry] = useState(false);
  const finishingRef = useRef(false);
  const enabled = config.mode !== 'none';

  const loadRecording = useCallback((state?: RecordingState) => {
    if (!state) return;
    configure(state);
    if (state.mode === 'none' && recorder.isActive()) recorder.cancelSetup();
    if (state.finalized) {
      recorder.cancelSetup();
      finishingRef.current = true;
      setFinishing(true);
      setRetry(true);
    } else if (state.mode !== 'none') {
      setLost(!recorder.isActive());
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    const stopWatching = recorder.watchRecording(setWarning);
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (recorder.isActive() || finishingRef.current) {
        event.preventDefault();
        event.returnValue = true;
      }
    };
    window.addEventListener('beforeunload', beforeUnload);
    return () => {
      stopWatching();
      window.removeEventListener('beforeunload', beforeUnload);
    };
  }, [enabled]);

  const resume = async () => {
    if (config.mode === 'none' || busy) return;
    setBusy(true);
    try {
      const setup = await recorder.requestSetup(config.mode);
      if (!setup.ok) throw new Error();
      if (!document.fullscreenElement) {
        try {
          await document.documentElement.requestFullscreen();
        } catch {
          recorder.cancelSetup();
          throw new Error('Fullscreen required');
        }
      }
      recorder.start({ ...config, mode: config.mode });
      setLost(false);
      setWarning('');
    } catch {
      setWarning('Could not restart recording. Check permissions and share the entire screen.');
    } finally {
      setBusy(false);
    }
  };

  const finish = useCallback(async (submit: () => Promise<unknown>, force: boolean) => {
    if (!enabled) return submit();
    finishingRef.current = true;
    setFinishing(true);
    setRetry(false);
    try {
      try {
        await recorder.stopAndSave();
      } catch (error) {
        // Lock/timeout must still close the answers. Keep the recording in memory for retry.
        if (force) await submit();
        throw error;
      }
      await submit();
    } catch (error) {
      setRetry(true);
      throw error;
    }
  }, [enabled]);

  function recordingNotice(onRetry: () => void) {
    if (finishing || lost) {
      return (
        <div className="fixed inset-0 z-[11000] grid place-items-center bg-slate-950/95 p-6" role="alertdialog" aria-modal="true" aria-label="Screen recording">
          <section className="max-w-md rounded-xl bg-white p-6 text-slate-900">
            <h2>{finishing ? 'Finishing submission' : 'Screen recording interrupted'}</h2>
            <p>{warning || (finishing
              ? (retry ? 'Submission needs confirmation. Keep this tab open and retry.' : 'Saving evidence. Please keep this tab open.')
              : 'Share your entire screen again to continue. The exam timer is still running.')}</p>
            {!finishing && <button className="btn btn-primary" disabled={busy} onClick={resume}>Restart Screen Recording</button>}
            {retry && <button className="btn btn-primary" onClick={onRetry}>Retry saving and submitting</button>}
          </section>
        </div>
      );
    }
    if (!warning) return null;
    return <div role="alert" className="fixed bottom-4 left-4 z-[11000] rounded-lg bg-red-800 p-4 text-white">
      {warning} <button className="underline" onClick={() => void recorder.retryPending().catch(() => undefined)}>Retry</button>
    </div>;
  }

  return { enabled, loadRecording, finish, finishingRef, blocked: lost || finishing, recordingNotice };
}
