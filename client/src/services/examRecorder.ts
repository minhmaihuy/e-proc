// examRecorder.ts — Ghi màn hình bài thi. Hỗ trợ 2 chế độ:
//   - 's3'   : upload thẳng lên AWS S3 qua presigned PUT URL (video không nằm trên máy HV).
//   - 'local': ghi ra thư mục HV chọn, mỗi phần nén + MÃ HÓA AES-256 thành .zip. Password
//              do server cấp cho trình duyệt. Dùng File System Access API (Chrome/Edge).
//
// Singleton ngoài React: phải sống xuyên qua navigate từ /confirm sang /exam nên không
// dùng state của component.
//
// Luồng chung: mỗi ~5 phút cắt 1 phần video → (s3) xin presigned URL + PUT thẳng / (local)
// nén-mã hóa zip rồi ghi file. Upload S3 lỗi → retry queue nền, KHÔNG chặn thi.

import { studentApi } from './api';
import { ZipWriter, BlobWriter, BlobReader } from '@zip.js/zip.js';

const FPS = 5;
const VIDEO_BITRATE = 600_000;             // ~600 kbps
const PART_INTERVAL_MS = 5 * 60 * 1000;    // cắt & xử lý 1 phần mỗi 5 phút (~22MB)
const TIMESLICE_MS = 1000;                 // ondataavailable mỗi giây
const MAX_RETRY = 2;
const RETRY_BASE_MS = 1000;

type RecordMode = 's3' | 'local';

interface PendingPart {
  partIndex: number;
  blob: Blob;
  uploaded?: boolean;
}

// ── State module-level ───────────────────────────────────────────────────
let stream: MediaStream | null = null;
let recorder: MediaRecorder | null = null;

let partIndex = 0;
let partTimer: ReturnType<typeof setInterval> | null = null;
let onRecordingStopped: (() => void) | null = null;
const captureStreamListeners = new Set<(capture: MediaStream | null) => void>();
let recordingStoppedFired = false;
let active = false;

// Cấu hình chế độ ghi (đặt khi start)
let mode: RecordMode = 's3';
let dirHandle: any = null;              // FileSystemDirectoryHandle (chỉ mode 'local')
let localPassword: string | null = null; // password mã hóa zip (chỉ mode 'local')
let sessionStamp = '';

let pending: PendingPart[] = [];
let session = 0;
let saving: Promise<void> | null = null;
let stopping: Promise<void> | null = null;
let lastStop = Promise.resolve();
let warning = '';
const watchers = new Set<(message: string) => void>();

function setWarning(message: string) {
  warning = message;
  watchers.forEach(watch => watch(message));
}

export function watchRecording(watch: (message: string) => void) {
  watchers.add(watch);
  watch(warning);
  return () => { watchers.delete(watch); };
}

// ── Helpers ──────────────────────────────────────────────────────────────

/** Trình duyệt có đủ API để ghi hình cho mode tương ứng không. */
export function isSupported(forMode: RecordMode = 's3'): boolean {
  const base =
    !!navigator.mediaDevices?.getDisplayMedia &&
    typeof MediaRecorder !== 'undefined' &&
    typeof fetch === 'function';
  if (forMode === 'local') {
    return base && typeof (window as any).showDirectoryPicker === 'function';
  }
  return base;
}

export function isActive(): boolean {
  return active;
}

function notifyCaptureStreamChanged(): void {
  for (const listener of captureStreamListeners) listener(stream);
}

/** Reuses the screen-share permission already granted for recording; never asks twice. */
export function getCaptureStream(): MediaStream | null {
  return stream;
}

export function onCaptureStreamChanged(listener: (capture: MediaStream | null) => void): () => void {
  captureStreamListeners.add(listener);
  listener(stream);
  return () => captureStreamListeners.delete(listener);
}

// Cho phép StudentExam đăng ký handler thật SAU khi start() (trang /exam mount sau
// bước confirm). Nếu track đã ended trước đó, gọi handler ngay để không bỏ sót.
export function setOnRecordingStopped(cb: () => void): void {
  onRecordingStopped = cb;
  if (recordingStoppedFired) {
    recordingStoppedFired = false;
    cb();
  }
}

function makeStamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

// ── Mode S3: upload phần ───────────────────────────────────────────────────

async function uploadPart(part: PendingPart, generation: number) {
  if (!part.uploaded) {
    const { data } = await studentApi.getRecordingUploadUrl(part.partIndex, part.blob.type);
    if (generation !== session) return;
    const result = await fetch(data.url, {
      method: 'PUT', headers: { 'Content-Type': part.blob.type }, body: part.blob,
      signal: AbortSignal.timeout(60000),
    });
    if (!result.ok) throw new Error('Recording upload failed');
    part.uploaded = true;
  }
  // A lost acknowledgement must retry only the idempotent completion.
  if (generation === session) await studentApi.completeRecordingPart(part.partIndex, part.blob.size);
}

// ── Mode Local: nén + mã hóa AES rồi ghi file .zip ─────────────────────────

/**
 * Nén blob .webm thành .zip mã hóa AES-256 (password server cấp) rồi ghi vào thư mục
 * HV đã chọn. Không nén thêm (level 0) vì webm đã nén sẵn — chỉ tốn CPU vô ích.
 */
async function saveLocalPart(partIdx: number, blob: Blob): Promise<void> {
  if (!dirHandle || !localPassword) {
    throw new Error('Missing recording directory or password');
  }
  const part = String(partIdx).padStart(3, '0');
  const webmName = `exam_${sessionStamp}_part${part}.webm`;
  const zipName = `exam_${sessionStamp}_part${part}.zip`;

  const folder = dirHandle;
  // Tạo zip mã hóa AES-256 chứa 1 file .webm
  const zipWriter = new ZipWriter(new BlobWriter('application/zip'), {
    password: localPassword,
    encryptionStrength: 3, // AES-256
    level: 0,              // webm đã nén → không nén lại
  });
  await zipWriter.add(webmName, new BlobReader(blob));
  const zipBlob = await zipWriter.close();

  // Ghi file .zip vào thư mục
  const fileHandle = await folder.getFileHandle(zipName, { create: true });
  const writable = await fileHandle.createWritable();
  try {
    await writable.write(zipBlob);
    await writable.close();
  } catch (error) {
    await writable.abort().catch(() => undefined);
    throw error;
  }
}

// ── API công khai ────────────────────────────────────────────────────────

/**
 * Chuẩn bị ghi. Với mode 'local' cũng xin HV chọn thư mục lưu.
 * Trả về { ok, reason }. ok=false → KHÔNG được vào thi.
 * Gọi trong cùng user gesture của cú click (không await gì tiêu thụ gesture trước đó).
 */
export async function requestSetup(forMode: RecordMode = 's3'): Promise<{ ok: boolean; reason?: string }> {
  if (!isSupported(forMode)) {
    return { ok: false, reason: 'unsupported' };
  }

  // Mode local: chọn thư mục lưu TRƯỚC (còn gesture). getDisplayMedia gọi sau vẫn trong gesture.
  if (forMode === 'local') {
    try {
      dirHandle = await (window as any).showDirectoryPicker({ mode: 'readwrite' });
    } catch {
      return { ok: false, reason: 'no_directory' };
    }
  }

  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: FPS, displaySurface: 'monitor' } as MediaTrackConstraints,
      audio: false,
    });
  } catch (err: any) {
    console.error('[examRecorder] getDisplayMedia failed:', err?.name, err?.message);
    dirHandle = forMode === 'local' ? null : dirHandle;
    return { ok: false, reason: 'no_screen' };
  }

  const track = stream.getVideoTracks()[0];
  const surface = (track.getSettings() as any).displaySurface;
  // The browser may omit displaySurface on an unsupported capture. Treat that
  // exactly like a tab/window: both local and S3 evidence require Entire Screen.
  if (surface !== 'monitor') {
    track.stop();
    stream = null;
    notifyCaptureStreamChanged();
    dirHandle = forMode === 'local' ? null : dirHandle;
    return { ok: false, reason: 'not_fullscreen' };
  }

  notifyCaptureStreamChanged();
  return { ok: true };
}

// Each WebM has its own MediaRecorder. Timeslices alone are not standalone files.
function startSegment(): void {
  const mimeType = MediaRecorder.isTypeSupported('video/webm;codecs=vp9')
    ? 'video/webm;codecs=vp9' : 'video/webm;codecs=vp8';
  const segment = new MediaRecorder(stream!, { mimeType, videoBitsPerSecond: VIDEO_BITRATE });
  const chunks: Blob[] = [];
  const generation = session;
  const index = partIndex;
  const previousStop = lastStop;
  const finished = new Promise<void>(resolve => {
    segment.ondataavailable = event => {
      if (event.data.size) chunks.push(event.data);
    };
    segment.onstop = async () => {
      await previousStop;
      if (generation === session) {
        const blob = new Blob(chunks, { type: 'video/webm' });
        pending.push({ partIndex: index, blob });
        void drain();
      }
      resolve();
    };
  });
  segment.onerror = () => {
    if (generation === session) interrupted();
  };
  segment.start(TIMESLICE_MS);
  partIndex++;
  recorder = segment;
  lastStop = finished;
}

function interrupted() {
  if (!active || recordingStoppedFired) return;
  active = false;
  recordingStoppedFired = true;
  if (partTimer) clearInterval(partTimer);
  notifyCaptureStreamChanged();
  if (onRecordingStopped) {
    recordingStoppedFired = false;
    onRecordingStopped();
  }
}

function releaseCapture() {
  if (partTimer) clearInterval(partTimer);
  partTimer = null;
  active = false;
  stream?.getTracks().forEach(track => {
    track.onended = null;
    track.stop();
  });
  stream = null;
  recorder = null;
  notifyCaptureStreamChanged();
}

export function cancelSetup() {
  session++;
  partIndex = 0;
  releaseCapture();
  dirHandle = null;
  localPassword = null;
  pending = [];
  stopping = null;
  saving = null;
  onRecordingStopped = null;
  recordingStoppedFired = false;
  setWarning('');
}

export function start(opts: { mode: RecordMode; password?: string | null; nextPartIndex?: number }): void {
  if (!stream || active) throw new Error('Screen capture is unavailable.');
  mode = opts.mode;
  localPassword = opts.password || null;
  if (mode === 'local' && (!localPassword || !dirHandle)) {
    cancelSetup();
    throw new Error('Recording folder or password is missing.');
  }
  session++;
  partIndex = opts.nextPartIndex ?? 0;
  pending = [];
  saving = null;
  stopping = null;
  lastStop = Promise.resolve();
  recordingStoppedFired = false;
  setWarning('');
  sessionStamp = makeStamp() + '-' + crypto.randomUUID().slice(0, 8);
  const track = stream.getVideoTracks()[0];
  track.onended = interrupted;
  try {
    if (track.readyState === 'ended') throw new Error('Screen sharing stopped.');
    startSegment();
  } catch (error) {
    cancelSetup();
    throw error;
  }
  active = true;
  partTimer = setInterval(() => {
    if (!active || recorder?.state !== 'recording') return;
    const previous = recorder;
    try {
      startSegment();
    } catch {
      interrupted();
    } finally {
      previous.stop();
    }
  }, PART_INTERVAL_MS);
}

// Keep failed parts in order. A later rotation or a manual retry resumes the queue.
function drain(): Promise<void> {
  if (saving) return saving;
  const generation = session;
  saving = (async () => {
    while (pending.length && generation === session) {
      const part = pending[0];
      if (!part.blob.size) throw new Error('Empty recording');
      if (mode === 'local') {
        await saveLocalPart(part.partIndex, part.blob);
      } else {
        for (let attempt = 0; ; attempt++) {
          try {
            await uploadPart(part, generation);
            break;
          } catch (error) {
            if (generation !== session || attempt >= MAX_RETRY) throw error;
            await new Promise(resolve => setTimeout(resolve, RETRY_BASE_MS * 2 ** attempt));
            if (generation !== session) return;
          }
        }
      }
      if (generation !== session) return;
      pending.shift();
      setWarning('');
    }
  })().catch(() => {
    if (generation === session) setWarning(mode === 'local'
      ? 'Video could not be saved. Check disk space and folder permissions, then retry.'
      : 'Video upload failed. Check your connection and retry.');
  }).finally(() => {
    if (generation === session) saving = null;
  });
  return saving;
}

export async function retryPending(): Promise<void> {
  await drain();
  if (pending.length) throw new Error(warning);
}

// All segments, including the one being closed on a timer tick, must finish first.
export function stopAndSave(): Promise<void> {
  if (stopping) return stopping;
  if (!recorder && !pending.length && !partIndex) return Promise.resolve();
  stopping = (async () => {
    active = false;
    if (partTimer) clearInterval(partTimer);
    if (recorder && recorder.state !== 'inactive') recorder.stop();
    await lastStop;
    releaseCapture();
    await retryPending();
    if (mode === 's3' && partIndex > 0) await studentApi.finalizeRecording(partIndex - 1);
    dirHandle = null;
    localPassword = null;
    partIndex = 0;
    onRecordingStopped = null;
    recordingStoppedFired = false;
    setWarning('');
  })().catch(error => {
    stopping = null;
    if (!warning) setWarning('Recording is incomplete. Check the connection and retry.');
    throw error;
  });
  return stopping;
}
