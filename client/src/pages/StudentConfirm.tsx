import { useState, useEffect } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import * as examRecorder from '../services/examRecorder';
import { getExamEnvironmentSnapshot } from '../services/examEnvironment';
import { studentApi } from '../services/api';
import { UserCheck, AlertTriangle, Camera, ShieldCheck } from 'lucide-react';

function StudentConfirm() {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [environment, setEnvironment] = useState(() => getExamEnvironmentSnapshot());
  const [identityStatus, setIdentityStatus] = useState<'not_required' | 'pending' | 'captured' | 'verified' | 'rejected'>('not_required');
  const [idPhoto, setIdPhoto] = useState<File | null>(null);
  const [facePhoto, setFacePhoto] = useState<File | null>(null);
  const [identityLoading, setIdentityLoading] = useState(false);

  const navigate = useNavigate();
  const location = useLocation();
  
  const studentId = location.state?.studentId;
  const studentToken = location.state?.studentToken; // [C-4]
  const email = location.state?.email;
  const duration = location.state?.duration;
  const recordMode: 'none' | 'local' | 's3' = location.state?.recordMode || 'none';
  const examKind: 'exam' | 'practice' = location.state?.examKind === 'practice' ? 'practice' : 'exam';
  const identityMode: 'off' | 'photo' = location.state?.identityMode === 'photo' ? 'photo' : 'off';
  const identityRetentionDays: number | undefined = location.state?.identityRetentionDays;
  const recordingPassword: string | undefined = location.state?.recordingPassword; // chỉ mode 'local'

  useEffect(() => {
    // Redirect to login if no state or missing token
    if (!studentId || !email || !studentToken) {
      navigate('/');
    } else {
      localStorage.setItem('studentToken', studentToken);
      setIdentityStatus(location.state?.identityStatus || 'not_required');
    }
  }, [studentId, email, studentToken, navigate, location.state]);

  useEffect(() => {
    const interval = setInterval(() => setEnvironment(getExamEnvironmentSnapshot()), 2000);
    return () => clearInterval(interval);
  }, []);

  useEffect(() => {
    if (identityMode !== 'photo' || !studentToken || identityStatus === 'verified') return;
    const refresh = () => studentApi.getIdentityStatus()
      .then((response) => setIdentityStatus(response.data.status))
      .catch(() => undefined);
    void refresh();
    const interval = window.setInterval(refresh, 5000);
    return () => window.clearInterval(interval);
  }, [identityMode, identityStatus, studentToken]);

  const uploadIdentity = async () => {
    if (!idPhoto || !facePhoto) return setError('Choose both a government ID photo and a current face photo.');
    if (idPhoto.type !== 'image/jpeg' || facePhoto.type !== 'image/jpeg') return setError('Identity photos must be JPEG files.');
    setError('');
    setIdentityLoading(true);
    try {
      const upload = await studentApi.getIdentityUploadUrls();
      const responses = await Promise.all([
        fetch(upload.data.id_url, { method: 'PUT', headers: { 'Content-Type': 'image/jpeg' }, body: idPhoto }),
        fetch(upload.data.face_url, { method: 'PUT', headers: { 'Content-Type': 'image/jpeg' }, body: facePhoto }),
      ]);
      if (responses.some((response) => !response.ok)) throw new Error('upload_failed');
      await studentApi.completeIdentityUpload();
      setIdentityStatus('captured');
    } catch {
      setError('Could not upload both identity photos. Please try again.');
    } finally {
      setIdentityLoading(false);
    }
  };

  const handleStartExam = async () => {
    setError('');
    setLoading(true);

    if (environment.screenExtended === true) {
      setError('An external or extended display was detected. Disconnect external displays and Sidecar, then try again.');
      setLoading(false);
      return;
    }

    // Chỉ yêu cầu ghi màn hình khi batch bật record (local/s3). Mode 'none' → thi thẳng.
    if (recordMode !== 'none') {
      if (!examRecorder.isSupported(recordMode)) {
        setError('Your browser does not support screen recording. Please use a recent version of Google Chrome or Microsoft Edge to take the exam.');
        setLoading(false);
        return;
      }

      // QUAN TRỌNG — thứ tự: chia sẻ màn hình (và chọn thư mục nếu local) TRƯỚC, fullscreen SAU.
      // getDisplayMedia đòi "user activation" của cú click; nếu gọi requestFullscreen
      // trước, gesture bị tiêu thụ → getDisplayMedia bị chặn (SecurityError).
      const setup = await examRecorder.requestSetup(recordMode);
      if (!setup.ok) {
        const messages: Record<string, string> = {
          unsupported: 'Your browser does not support screen recording. Please use Chrome or Edge.',
          no_directory: 'You must choose a folder to save the exam video.',
          no_screen: 'You must allow screen sharing to start the exam.',
          not_fullscreen: 'Please share your "Entire Screen", not a single tab or window.',
        };
        setError(messages[setup.reason || ''] || 'Could not start screen recording. Please try again.');
        setLoading(false);
        return;
      }
      try {
        examRecorder.start({ mode: recordMode, password: recordingPassword, nextPartIndex: location.state?.nextRecordingPart });
      } catch {
        setError('Could not start recording. Check your browser and try again.');
        setLoading(false);
        return;
      }
    }

    // Keep fullscreen request before any network call so the original click still supplies user activation.
    try {
      await document.documentElement.requestFullscreen();
      if (!document.fullscreenElement) throw new Error('Fullscreen was not activated');
    } catch (e) {
      if (recordMode !== 'none') examRecorder.cancelSetup();
      setError('Fullscreen is required. Allow fullscreen access to start the exam.');
      setLoading(false);
      return;
    }

    localStorage.setItem('recordMode', recordMode); // để /exam biết mode (none/local/s3)
    localStorage.removeItem('recordingPassword');
    localStorage.setItem('studentId', studentId.toString());
    localStorage.setItem('studentToken', studentToken); // [C-4] Lưu JWT học viên
    localStorage.setItem('duration', duration.toString());
    localStorage.setItem('studentEmail', email); // lưu email cho watermark forensic

    navigate(examKind === 'practice' ? '/practice' : '/exam');
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-slate-50 p-4">
      <div className="max-w-md w-full bg-white rounded-2xl shadow-xl border border-slate-100 overflow-hidden">
        <div className="bg-slate-900 px-6 py-6 text-center border-b border-slate-800">
          <div className="inline-flex items-center justify-center w-12 h-12 rounded-full bg-emerald-500/10 text-emerald-400 mb-3">
            <UserCheck size={24} />
          </div>
          <h2 className="text-xl font-bold text-white">Confirm Information</h2>
        </div>
        
        <div className="p-8">
          <div className="bg-slate-50 p-6 rounded-xl border border-slate-200 mb-6 text-center">
            <p className="text-slate-500 text-sm mb-1 uppercase tracking-wider font-semibold">
              Registered email
            </p>
            <p className="text-lg font-bold text-slate-900 break-all">
              {email}
            </p>
          </div>

          <p className="text-slate-500 text-sm mb-6 text-center">
            Please confirm your email before starting the assessment.
          </p>

          {identityMode === 'photo' && (
            <div className="bg-blue-50 border border-blue-200 rounded-xl p-4 mb-6 text-sm text-blue-950">
              <div className="flex gap-2 mb-2"><ShieldCheck size={18} className="text-blue-700 shrink-0" /><strong>Identity photo review required</strong></div>
              <p className="leading-relaxed mb-3">Before the assessment, upload a clear government ID photo and a current face photo. Only authorized tenant reviewers can view them. They are stored in private tenant storage and automatically deleted after <b>{identityRetentionDays ?? 'the configured number of'} days</b>.</p>
              {identityStatus === 'verified' ? (
                <p className="font-semibold text-emerald-700">Identity approved. You may start.</p>
              ) : identityStatus === 'captured' ? (
                <p className="font-semibold text-amber-700">Photos submitted. Waiting for a tenant reviewer; this page checks automatically.</p>
              ) : (
                <div className="space-y-3">
                  {identityStatus === 'rejected' && <p className="font-semibold text-red-700">The photos were rejected. Submit clearer replacements.</p>}
                  <label className="block"><span className="font-medium">Government ID (JPEG)</span><input className="mt-1 block w-full" type="file" accept="image/jpeg" capture="environment" onChange={(event) => setIdPhoto(event.target.files?.[0] || null)} /></label>
                  <label className="block"><span className="font-medium">Current face photo (JPEG)</span><input className="mt-1 block w-full" type="file" accept="image/jpeg" capture="user" onChange={(event) => setFacePhoto(event.target.files?.[0] || null)} /></label>
                  <button type="button" onClick={uploadIdentity} disabled={identityLoading || !idPhoto || !facePhoto} className="w-full inline-flex items-center justify-center gap-2 bg-blue-700 text-white rounded-lg py-2.5 disabled:opacity-50"><Camera size={17} />{identityLoading ? 'Uploading...' : 'Submit photos for review'}</button>
                </div>
              )}
            </div>
          )}

          {environment.screenExtended === true && (
            <div className="bg-red-50 border border-red-200 rounded-xl p-4 mb-6 text-sm">
              <p className="mt-3 text-red-700 font-semibold">
                Multiple displays detected. Disconnect the additional display or Sidecar before continuing.
              </p>
            </div>
          )}

          {recordMode !== 'none' && (
            <div className="bg-amber-50 border border-amber-200 rounded-xl p-4 mb-6 text-sm text-amber-800 shadow-sm">
              <div className="flex gap-2 mb-2">
                <AlertTriangle className="text-amber-600 shrink-0" size={18} />
                <span className="font-semibold text-amber-900">Screen Recording Required</span>
              </div>
              <p className="ml-6 leading-relaxed opacity-90">
                When you start, you will be asked to
                {recordMode === 'local' && <> choose a <b>folder to save the video</b> and</>} share your <b>Entire Screen</b>.
                {recordMode === 'local'
                  ? <> The video is saved to the folder you choose. After the exam, commit this folder to GitLab as instructed.</>
                  : <> The video is uploaded automatically to the system during the exam.</>}
                <br /><br />Please use <b>Google Chrome</b> or <b>Microsoft Edge</b>. If you stop sharing during the exam, it will be locked.
              </p>
            </div>
          )}

          {error && (
            <div className="bg-red-50 border border-red-200 text-red-600 px-4 py-3 rounded-xl mb-6 text-sm font-medium text-center">
              {error}
            </div>
          )}

          <div className="space-y-3">
            <button
              onClick={handleStartExam}
              disabled={loading || environment.screenExtended === true || (identityMode === 'photo' && identityStatus !== 'verified')}
              className="w-full bg-blue-600 text-white font-medium text-base py-3 rounded-xl hover:bg-blue-700 focus:ring-4 focus:ring-blue-500/20 transition-all disabled:opacity-50 disabled:cursor-not-allowed shadow-sm"
            >
              {loading ? 'Preparing screen recording...' : 'Start Exam'}
            </button>

            <button 
              onClick={() => {
                localStorage.clear();
                navigate('/');
              }}
              className="w-full bg-white text-slate-700 border-2 border-slate-200 font-medium text-base py-3 rounded-xl hover:bg-slate-50 focus:ring-4 focus:ring-slate-100 transition-all"
            >
              Cancel
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

export default StudentConfirm;
