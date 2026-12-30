// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BlobReader, BlobWriter, ZipReader } from '@zip.js/zip.js';
import * as recorder from './examRecorder';
import { studentApi } from './api';

vi.mock('./api', () => ({
  studentApi: {
    getRecordingUploadUrl: vi.fn(async () => ({ data: { url: 'https://upload.invalid' } })),
    completeRecordingPart: vi.fn(async () => ({})),
    finalizeRecording: vi.fn(async () => ({})),
  },
}));

let instances = 0;
class Segment {
  static isTypeSupported() { return true; }
  state = 'inactive';
  onstop?: () => void;
  ondataavailable?: (e: { data: Blob }) => void;
  index = instances++;
  start() { this.state = 'recording'; }
  stop() {
    this.state = 'inactive';
    Promise.resolve().then(() => {
      this.ondataavailable?.({ data: new Blob(['part-' + this.index]) });
      this.onstop?.();
    });
  }
}
const track = { getSettings: () => ({ displaySurface: 'monitor' }), stop: vi.fn(), onended: null as null | (() => void) };
const write = vi.fn(async (_blob: Blob) => {});
const close = vi.fn(async () => {});
const put = vi.fn(async () => ({ ok: true }));

describe('recording segments', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    instances = 0;
    vi.stubGlobal('MediaRecorder', Segment);
    vi.stubGlobal('navigator', { mediaDevices: { getDisplayMedia: async () => ({
      getVideoTracks: () => [track], getTracks: () => [track],
    }) } });
    vi.stubGlobal('window', { showDirectoryPicker: async () => ({
      getFileHandle: async () => ({ createWritable: async () => ({ write, close, abort: async () => {} }) }),
    }) });
    vi.stubGlobal('fetch', put);
  });
  afterEach(() => {
    recorder.cancelSetup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('starts a new recorder every 5 minutes and waits for ordered uploads before finalizing', async () => {
    vi.useFakeTimers();
    await recorder.requestSetup('s3');
    recorder.start({ mode: 's3', nextPartIndex: 4 });
    await vi.advanceTimersByTimeAsync(600000);
    await Promise.all([recorder.stopAndSave(), recorder.stopAndSave()]);
    expect(instances).toBe(3);
    expect(vi.mocked(studentApi.getRecordingUploadUrl).mock.calls.map(([i]) => i)).toEqual([4, 5, 6]);
    expect(studentApi.finalizeRecording).toHaveBeenCalledTimes(1);
    expect(studentApi.finalizeRecording).toHaveBeenCalledWith(6);
    expect(recorder.isActive()).toBe(false);
    expect(track.stop).toHaveBeenCalledTimes(1);
  });

  it('retries a lost completion response without another PUT or URL', async () => {
    vi.useFakeTimers();
    vi.mocked(studentApi.completeRecordingPart).mockRejectedValueOnce(new Error('offline'));
    await recorder.requestSetup();
    recorder.start({ mode: 's3' });
    const save = recorder.stopAndSave();
    await vi.advanceTimersByTimeAsync(1500);
    await save;
    expect(put).toHaveBeenCalledTimes(1);
    expect(studentApi.completeRecordingPart).toHaveBeenCalledTimes(2);
    expect(studentApi.finalizeRecording).toHaveBeenCalledWith(0);
  });

  it('keeps a failed ZIP until retry and never sends it to S3', async () => {
    const warnings: string[] = [];
    const remove = recorder.watchRecording(message => warnings.push(message));
    write.mockRejectedValueOnce(new Error('full'));
    await recorder.requestSetup('local');
    recorder.start({ mode: 'local', password: 'fixture' });
    await expect(recorder.stopAndSave()).rejects.toThrow(/disk space/);
    expect(warnings.some(message => message.includes('disk space'))).toBe(true);
    await recorder.stopAndSave();
    expect(close).toHaveBeenCalledTimes(1);
    expect(studentApi.getRecordingUploadUrl).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ method: 'PUT' }));
    const reader = new ZipReader(new BlobReader(write.mock.calls[1][0]));
    const [entry] = await reader.getEntries();
    expect(entry.encrypted).toBe(true);
    if (entry.directory) throw new Error('Expected recording');
    const video = await entry.getData(new BlobWriter(), { password: 'fixture' });
    expect(await video.text()).toBe('part-0');
    await reader.close();
    remove();
  });

  it('keeps the stop-sharing callback when the page registers before resume', async () => {
    const stopped = vi.fn();
    recorder.setOnRecordingStopped(stopped);
    await recorder.requestSetup('s3');
    recorder.start({ mode: 's3', nextPartIndex: 1 });
    track.onended?.();
    track.onended?.();
    expect(stopped).toHaveBeenCalledTimes(1);
    await recorder.stopAndSave();
    expect(studentApi.finalizeRecording).toHaveBeenCalledWith(1);
  });

  it('requires a local password and stops capture on setup failure', async () => {
    await recorder.requestSetup('local');
    expect(() => recorder.start({ mode: 'local' })).toThrow(/password/);
    expect(track.stop).toHaveBeenCalledTimes(1);
    expect(recorder.isActive()).toBe(false);
  });
});
