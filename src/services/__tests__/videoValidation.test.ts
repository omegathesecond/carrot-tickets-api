import { validateUploadedVideo } from '@services/transcode.client';

describe('direct-upload video validation', () => {
  const oldEnv = process.env;
  beforeEach(() => { process.env = { ...oldEnv, TRANSCODER_URL: 'https://worker.example', TRANSCODER_SHARED_SECRET: 'test-secret' }; });
  afterEach(() => { process.env = oldEnv; jest.restoreAllMocks(); });
  it('accepts a successful probe and forwards the raw key', async () => {
    const fetchMock = jest.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: true, status: 200 } as Response);
    await validateUploadedVideo('updates/raw/example.mp4');
    expect(JSON.parse(String((fetchMock.mock.calls[0]![1] as RequestInit).body))).toEqual({ key: 'updates/raw/example.mp4' });
  });
  it('surfaces a rejected duration and dependency failures', async () => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce({ ok: false, status: 422, json: async () => ({ error: 'Video must be 1 minute or shorter.' }) } as Response)
      .mockResolvedValueOnce({ ok: false, status: 503 } as Response);
    await expect(validateUploadedVideo('key')).rejects.toThrow('Video must be 1 minute or shorter.');
    await expect(validateUploadedVideo('key')).rejects.toThrow('Video validation failed (503)');
  });
});
