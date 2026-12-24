import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Card, Track } from '../src/types';
import type { RawCardFull } from '../src/lib/content';

// The publish path is where a delete becomes permanent, so these tests pin the
// exact JSON that goes to Yoto. Everything that talks to the network is mocked;
// the assertions are all about the payload we would have sent.

const fetchCanonicalCard = vi.fn<(id: string) => Promise<RawCardFull | null>>();
const yotoFetch = vi.fn<(path: string, init?: { body?: string }) => Promise<{ ok: boolean; json: () => Promise<unknown>; text: () => Promise<string> }>>();
const uploadDisplayIcon = vi.fn(async (_dataUrl: string) => 'yoto:#uploaded-icon');

vi.mock('../src/lib/content', () => ({ fetchCanonicalCard: (id: string) => fetchCanonicalCard(id) }));
vi.mock('../src/lib/auth', () => ({ yotoFetch: (p: string, init?: { body?: string }) => yotoFetch(p, init) }));
vi.mock('../src/lib/icons', async (orig) => ({
  sha256Hex: (await orig<typeof import('../src/lib/icons')>()).sha256Hex,
  uploadDisplayIcon: (d: string) => uploadDisplayIcon(d),
}));

const { updatePlaylist } = await import('../src/lib/publish');

/** the chapters array we would have POSTed on the last call */
function sentChapters() {
  const calls = yotoFetch.mock.calls;
  const body = JSON.parse(calls[calls.length - 1][1]!.body!);
  return body.content.chapters as {
    key: string;
    title: string;
    display?: { icon16x16?: string };
    tracks: { title: string; trackUrl?: string; display?: { icon16x16?: string } }[];
  }[];
}

const chapter = (key: string, title: string, sha: string, extra: object = {}) => ({
  key,
  title,
  display: { icon16x16: `yoto:#icon-${sha}` },
  tracks: [{ key: '01', title, trackUrl: `yoto:#${sha}`, duration: 60, fileSize: 1000, type: 'audio' }],
  ...extra,
});

const row = (key: string, title: string, over: Partial<Track> = {}): Track => ({
  key,
  uid: `card1:${key}:x`,
  title,
  duration: 60,
  size: 1000,
  icon: null,
  emoji: null,
  ...over,
});

const card = (tracks: Track[]): Card => ({
  id: 'card1',
  title: 'Bedtime',
  slug: 'bedtime',
  cover: '',
  dirty: true,
  settings: { showTrackNumbers: false, loop: false, shuffle: false },
  tracks,
});

beforeEach(() => {
  vi.clearAllMocks();
  yotoFetch.mockResolvedValue({ ok: true, json: async () => ({}), text: async () => '' });
  fetchCanonicalCard.mockResolvedValue({
    cardId: 'card1',
    title: 'Bedtime',
    content: { chapters: [chapter('00', 'One', 'aaa'), chapter('01', 'Two', 'bbb'), chapter('02', 'Three', 'ccc')] },
  } as RawCardFull);
});

describe('deleting one track', () => {
  it('removes only that chapter and leaves the other media refs untouched', async () => {
    const res = await updatePlaylist(card([row('00', 'One'), row('02', 'Three')]));

    expect(res.ok).toBe(true);
    const ch = sentChapters();
    expect(ch.map((c) => c.title)).toEqual(['One', 'Three']);
    expect(ch.map((c) => c.tracks[0].trackUrl)).toEqual(['yoto:#aaa', 'yoto:#ccc']);
  });

  it('re-keys the survivors from array position so play order matches the list', async () => {
    await updatePlaylist(card([row('02', 'Three'), row('00', 'One')]));

    const ch = sentChapters();
    expect(ch.map((c) => c.key)).toEqual(['00', '01']);
    expect(ch.map((c) => c.tracks[0].trackUrl)).toEqual(['yoto:#ccc', 'yoto:#aaa']);
  });

  it('never empties a card it was only asked to trim', async () => {
    await updatePlaylist(card([row('00', 'One'), row('01', 'Two')]));

    expect(sentChapters()).toHaveLength(2);
  });
});

describe('chapters that hold more than one track', () => {
  // A playlist built in the Yoto app can put several songs in one chapter. The
  // UI shows that chapter as a single row, so a rebuild that writes only the
  // first track would delete the rest of the songs on every save.
  it('keeps every track of a chapter, not just the one the row shows', async () => {
    fetchCanonicalCard.mockResolvedValue({
      cardId: 'card1',
      content: {
        chapters: [
          {
            key: '00',
            title: 'Side A',
            tracks: [
              { key: '01', title: 'Song 1', trackUrl: 'yoto:#s1', duration: 60, fileSize: 10, type: 'audio' },
              { key: '02', title: 'Song 2', trackUrl: 'yoto:#s2', duration: 60, fileSize: 10, type: 'audio' },
              { key: '03', title: 'Song 3', trackUrl: 'yoto:#s3', duration: 60, fileSize: 10, type: 'audio' },
            ],
          },
          chapter('01', 'Side B', 'bbb'),
        ],
      },
    } as RawCardFull);

    await updatePlaylist(card([row('00', 'Side A'), row('01', 'Side B')]));

    const ch = sentChapters();
    expect(ch[0].tracks.map((t) => t.trackUrl)).toEqual(['yoto:#s1', 'yoto:#s2', 'yoto:#s3']);
  });
});

describe('refusing to write a card that would lose audio', () => {
  it('aborts when a local track key is gone from the card on Yoto', async () => {
    // keys drift when a publish succeeds but the refetch behind it fails
    const res = await updatePlaylist(card([row('00', 'One'), row('09', 'Ghost')]));

    expect(res.ok).toBe(false);
    expect(res.stale).toBe(true);
    expect(yotoFetch).not.toHaveBeenCalled();
  });

  it('still allows a freshly uploaded track, which brings its own ref', async () => {
    const res = await updatePlaylist(
      card([row('00', 'One'), row('99', 'New upload', { trackUrl: 'yoto:#fresh' })]),
    );

    expect(res.ok).toBe(true);
    expect(sentChapters()[1].tracks[0].trackUrl).toBe('yoto:#fresh');
  });

  it('aborts before any write when the canonical read is forbidden', async () => {
    fetchCanonicalCard.mockResolvedValue(null);

    const res = await updatePlaylist(card([row('00', 'One')]));

    expect(res).toMatchObject({ ok: false, needScope: true });
    expect(yotoFetch).not.toHaveBeenCalled();
  });
});

describe('media refs', () => {
  it('sends the canonical yoto: ref, never the signed https URL used for playback', async () => {
    await updatePlaylist(card([row('00', 'One', { trackUrl: 'https://secure-media.yotoplay.com/x.mp3?sig=1' })]));

    expect(sentChapters()[0].tracks[0].trackUrl).toBe('yoto:#aaa');
  });

  it('does not save a partial playlist when one icon upload fails', async () => {
    uploadDisplayIcon.mockRejectedValueOnce(new Error('upload 429'));
    const result = await updatePlaylist(card([
      row('00', 'One', { icon: 'data:image/png;base64,AAA' }),
      row('01', 'Two', { icon: 'data:image/png;base64,BBB' }),
      row('02', 'Three'),
    ]));
    expect(result).toMatchObject({ ok: false, reason: expect.stringContaining('upload 429') });
    expect(yotoFetch).not.toHaveBeenCalled();
  });

  it('reports an unrecognized icon rather than silently restoring the original', async () => {
    const result = await updatePlaylist(card([row('00', 'One', { icon: 'https://example.org/icon.png' })]));
    expect(result).toMatchObject({ ok: false, reason: expect.stringContaining('One') });
    expect(yotoFetch).not.toHaveBeenCalled();
  });

  it('uploads a generated data: icon and sends the returned ref', async () => {
    await updatePlaylist(card([row('00', 'One', { icon: 'data:image/png;base64,AAA' })]));

    expect(uploadDisplayIcon).toHaveBeenCalledOnce();
    expect(sentChapters()[0].display?.icon16x16).toBe('yoto:#uploaded-icon');
  });
});

describe('cover image', () => {
  const lastBody = () => JSON.parse(yotoFetch.mock.calls[yotoFetch.mock.calls.length - 1][1]!.body!);
  const withCover = (cover: string) => ({ ...card([row('00', 'One')]), cover });

  it('uploads a newly picked cover and sends its hosted URL', async () => {
    yotoFetch.mockImplementation(async (path) => ({
      ok: true,
      json: async () => (path.startsWith('media/coverImage') ? { coverImage: { mediaUrl: 'https://cdn.test/new.jpg' } } : {}),
      text: async () => '',
    }));
    await updatePlaylist(withCover('data:image/png;base64,AAA'));

    expect(yotoFetch.mock.calls[0][0]).toMatch(/^media\/coverImage\/user\/me\/upload/);
    expect(lastBody().metadata.cover.imageL).toBe('https://cdn.test/new.jpg');
  });

  it('names each upload after its content, so two covers never share a file', async () => {
    yotoFetch.mockImplementation(async (path) => ({
      ok: true,
      json: async () => (path.startsWith('media/coverImage') ? { coverImage: { mediaUrl: 'https://cdn.test/x.jpg' } } : {}),
      text: async () => '',
    }));
    await updatePlaylist(withCover('data:image/png;base64,AAA'));
    await updatePlaylist(withCover('data:image/png;base64,BBB'));

    const names = yotoFetch.mock.calls
      .map(([p]) => p)
      .filter((p) => p.startsWith('media/coverImage'))
      .map((p) => new URLSearchParams(p.split('?')[1]).get('filename'));
    expect(names).toHaveLength(2);
    expect(names[0]).toMatch(/^cover-[0-9a-f]{16}$/);
    expect(names[0]).not.toBe(names[1]);
  });

  it('keeps the cover Yoto already has when it was not changed', async () => {
    fetchCanonicalCard.mockResolvedValue({
      cardId: 'card1',
      title: 'Bedtime',
      metadata: { cover: { imageL: 'https://cdn.test/old.jpg' } },
      content: { chapters: [chapter('00', 'One', 'aaa')] },
    } as RawCardFull);
    await updatePlaylist(withCover('https://cdn.test/old.jpg'));

    expect(yotoFetch).toHaveBeenCalledOnce(); // the content POST only, no upload
    expect(lastBody().metadata.cover.imageL).toBe('https://cdn.test/old.jpg');
  });

  it('refuses to publish when the cover upload fails, instead of dropping it', async () => {
    yotoFetch.mockResolvedValueOnce({ ok: false, status: 413, json: async () => ({}), text: async () => '' } as never);
    const res = await updatePlaylist(withCover('data:image/png;base64,AAA'));

    expect(res.ok).toBe(false);
    expect(res.reason).toMatch(/cover image/);
    expect(yotoFetch).toHaveBeenCalledOnce(); // nothing written to the card
  });
});

describe('when the card changed on Yoto since it was opened', () => {
  const canon = (updatedAt: string) =>
    ({
      cardId: 'card1',
      title: 'Bedtime',
      updatedAt,
      content: { chapters: [chapter('00', 'One', 'aaa'), chapter('01', 'Two', 'bbb')] },
    }) as RawCardFull;

  it('refuses the write, so edits made in the Yoto app are not wiped', async () => {
    fetchCanonicalCard.mockResolvedValue(canon('2026-09-10T12:00:00Z'));
    const res = await updatePlaylist({ ...card([row('00', 'One')]), updatedAt: '2026-09-10T11:00:00Z' });
    expect(res.ok).toBe(false);
    expect(res.stale).toBe(true);
    expect(yotoFetch).not.toHaveBeenCalled();
  });

  it('saves when the timestamp is unchanged, or when either side has none', async () => {
    fetchCanonicalCard.mockResolvedValue(canon('2026-09-10T11:00:00Z'));
    expect((await updatePlaylist({ ...card([row('00', 'One')]), updatedAt: '2026-09-10T11:00:00Z' })).ok).toBe(true);
    expect((await updatePlaylist(card([row('00', 'One')]))).ok).toBe(true);
  });

  it('hands back the new updatedAt so the next save has the right baseline', async () => {
    yotoFetch.mockResolvedValue({ ok: true, json: async () => ({ card: { cardId: 'card1', updatedAt: 'T2' } }), text: async () => '' });
    const res = await updatePlaylist(card([row('00', 'One')]));
    expect(res.updatedAt).toBe('T2');
  });
});

describe('the safety copy', () => {
  beforeEach(() => localStorage.clear());

  it('is taken right before every write, with the card as Yoto had it', async () => {
    const { listSnapshots } = await import('../src/lib/snapshots');
    await updatePlaylist(card([row('00', 'One')]));
    const snaps = listSnapshots('card1');
    expect(snaps).toHaveLength(1);
    expect(snaps[0].card.content?.chapters?.map((c) => c.title)).toEqual(['One', 'Two', 'Three']);
  });

  it('is not taken when the write is refused', async () => {
    const { listSnapshots } = await import('../src/lib/snapshots');
    await updatePlaylist(card([row('99', 'Gone')]));
    expect(listSnapshots('card1')).toHaveLength(0);
  });

  it('restores by posting the saved card back, after copying the current one', async () => {
    const { listSnapshots, saveSnapshot } = await import('../src/lib/snapshots');
    const { restoreCard } = await import('../src/lib/publish');
    const old = {
      cardId: 'card1',
      title: 'Bedtime',
      createdAt: 'x',
      updatedAt: 'y',
      content: { chapters: [chapter('00', 'One', 'aaa'), chapter('01', 'Two', 'bbb'), chapter('02', 'Three', 'ccc'), chapter('03', 'Four', 'ddd')] },
    } as RawCardFull;
    saveSnapshot(old);
    const snap = listSnapshots('card1')[0];

    const res = await restoreCard(snap);
    expect(res.ok).toBe(true);
    const body = JSON.parse(yotoFetch.mock.calls[0][1]!.body!);
    expect(body.content.chapters.map((c: { title: string }) => c.title)).toEqual(['One', 'Two', 'Three', 'Four']);
    expect(body.content.chapters[0].tracks[0].trackUrl).toBe('yoto:#aaa');
    expect(body).not.toHaveProperty('createdAt');
    expect(body).not.toHaveProperty('updatedAt');
    // the 3-chapter card that was current is now the newest snapshot
    expect(listSnapshots('card1')[0].card.content?.chapters).toHaveLength(3);
  });
});
