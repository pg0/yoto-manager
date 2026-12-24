import { expect, it, vi } from 'vitest';
import { uploadAudioFile } from '../src/lib/upload';
import { yotoFetch } from '../src/lib/auth';

vi.mock('../src/lib/auth', () => ({ yotoFetch: vi.fn() }));

it('waits for complete media info even when the transcoded hash arrives first', async () => {
  const info = { format: 'opus', channels: 2, duration: 48, fileSize: 320000 };
  const result = { transcodedSha256: 'done', transcodedInfo: info };
  vi.mocked(yotoFetch)
    .mockResolvedValueOnce(Response.json({ upload: { uploadId: 'cached', uploadUrl: null } }))
    .mockResolvedValueOnce(Response.json({ transcode: { ...result, transcodedInfo: { ...info, duration: 0 } } }))
    .mockResolvedValueOnce(Response.json({ transcode: result }));
  expect(await uploadAudioFile(new File(['x'], 'song.mp3'), vi.fn())).toEqual({ ...info, trackUrl: 'yoto:#done' });
});
