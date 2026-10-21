import { afterEach, describe, expect, it, vi } from 'vitest';
import { PauseResumeController, decryptSegment, runDownloadJob } from './m3u8-downloader';
import { parseM3u8Playlist } from './m3u8-parse';

const KEY = crypto.getRandomValues(new Uint8Array(16));
const asBuf = (v: Uint8Array): BufferSource => v.buffer as ArrayBuffer;
const PLAINTEXT = crypto.getRandomValues(new Uint8Array(188 * 3));

async function encryptForIv(plaintext: BufferSource, iv: Uint8Array): Promise<ArrayBuffer> {
  const cryptoKey = await crypto.subtle.importKey('raw', asBuf(KEY), 'AES-CBC', false, ['encrypt']);
  return crypto.subtle.encrypt({ name: 'AES-CBC', iv: asBuf(iv) }, cryptoKey, plaintext);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('decryptSegment', () => {
  it('显式 IV：密文往返还原明文', async () => {
    const cipher = await encryptForIv(PLAINTEXT, new Uint8Array(16).fill(0xab));
    const out = await decryptSegment(cipher, asBuf(KEY), 'ab'.repeat(16), 0, 0);
    expect(new Uint8Array(out)).toEqual(PLAINTEXT);
  });

  it('无 IV 属性：IV = mediaSequence + 分片序号（16 字节大端），逐分片递增', async () => {
    // 分片 0（媒体序列号 5 → IV=5）与分片 1（IV=6）用各自正确的 IV 加密
    const ivOf = (seq: number) => {
      const iv = new Uint8Array(16);
      iv[15] = seq;
      return iv;
    };
    const cipher0 = await encryptForIv(PLAINTEXT, ivOf(5));
    const cipher1 = await encryptForIv(PLAINTEXT, ivOf(6));

    const out0 = await decryptSegment(cipher0, asBuf(KEY), undefined, 5, 0);
    expect(new Uint8Array(out0)).toEqual(PLAINTEXT);
    const out1 = await decryptSegment(cipher1, asBuf(KEY), undefined, 5, 1);
    expect(new Uint8Array(out1)).toEqual(PLAINTEXT);
  });

  it('回归：旧实现恒用零向量 IV——对非零序列号分片解密必然失败', async () => {
    // 分片按正确 IV=6 加密；旧实现对无 IV 属性的 KEY 恒用零向量 → 解不出明文
    const cipher = await encryptForIv(PLAINTEXT, ivOf6());
    const zeroIv = '00'.repeat(16);
    const out = await decryptSegment(cipher, asBuf(KEY), zeroIv, 5, 1).catch(
      () => new ArrayBuffer(0)
    );
    const same =
      out.byteLength === PLAINTEXT.byteLength &&
      new Uint8Array(out).every((b, i) => b === PLAINTEXT[i]);
    expect(same).toBe(false);
  });
});

function ivOf6(): Uint8Array {
  const iv = new Uint8Array(16);
  iv[15] = 6;
  return iv;
}

describe('runDownloadJob · 失败/取消时清理部分文件', () => {
  const makeTarget = () => ({
    kind: 'fs' as const,
    write: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    abort: vi.fn(async () => {}),
  });

  it('下载失败（解析不通）：抛错前调用 target.abort() 清理残file', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('网络断开');
      })
    );
    const target = makeTarget();
    await expect(
      runDownloadJob({
        taskId: 't-fail',
        url: 'https://cdn.example.com/live/index.m3u8',
        title: '测试',
        format: 'TS',
        signal: new AbortController().signal,
        pause: new PauseResumeController(),
        onProgress: () => {},
        target,
      })
    ).rejects.toThrow(/播放列表解析失败/);
    expect(target.abort).toHaveBeenCalledTimes(1);
    expect(target.close).not.toHaveBeenCalled();
  });

  it('取消（signal 中止）：收尾调用 target.abort() 清理残file，不 close 不写文件', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('#EXTM3U\n#EXTINF:4,\nseg0.ts\n', { status: 200 }))
    );
    // Cache Storage 在 node 环境不存在：桩一个空缓存（无已存分片）
    vi.stubGlobal('caches', {
      open: async () => ({
        match: async () => undefined,
        put: async () => {},
        keys: async () => [],
        delete: async () => {},
      }),
    });
    const target = makeTarget();
    const controller = new AbortController();
    controller.abort(); // 预置中止：解析正常，但分片循环与写出一律跳过
    await runDownloadJob({
      taskId: 't-abort',
      url: 'https://cdn.example.com/live/index.m3u8',
      title: '测试',
      format: 'TS',
      signal: controller.signal,
      pause: new PauseResumeController(),
      onProgress: () => {},
      target,
    });
    expect(target.abort).toHaveBeenCalledTimes(1);
    expect(target.close).not.toHaveBeenCalled();
    expect(target.write).not.toHaveBeenCalled();
  });
});

describe('runDownloadJob · 边下边写', () => {
  /** Cache Storage 桩：可预置已缓存分片（断点续传场景） */
  const makeCache = (preset: Record<string, ArrayBuffer> = {}) => {
    const store = new Map<string, Response>();
    for (const [k, v] of Object.entries(preset)) store.set(k, new Response(v.slice(0)));
    return {
      open: async () => ({
        match: async (req: Request) => store.get(req.url),
        put: async (req: Request, res: Response) => { store.set(req.url, res.clone()); },
        keys: async () => [...store.keys()].map((u) => new Request(u)),
        delete: async (req: Request) => store.delete(req.url),
      }),
    };
  };

  /**
   * 桩 playlist 与分片响应：分片 seg<i> 延迟 delays[i] ms 返回，
   * 内容为单字节序号（便于断言写出顺序）；返回各分片完成时刻。
   */
  const stubPlaylistAndSegments = (segCount: number, delays: number[]) => {
    const lines = ['#EXTM3U'];
    for (let i = 0; i < segCount; i++) lines.push('#EXTINF:4,', `seg${i}.ts`);
    const fetchDoneAt: number[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: Request | string) => {
        const url = typeof input === 'string' ? input : input.url;
        if (url.includes('index.m3u8')) return new Response(lines.join('\n'), { status: 200 });
        const idx = Number(url.match(/seg(\d+)\.ts/)![1]);
        await new Promise((r) => setTimeout(r, delays[idx] ?? 0));
        fetchDoneAt[idx] = Date.now();
        return new Response(new Uint8Array([idx]), { status: 200 });
      })
    );
    return fetchDoneAt;
  };

  const makeTarget = () => {
    const writes: { at: number; byte: number }[] = [];
    return {
      writes,
      kind: 'fs' as const,
      write: vi.fn(async (d: Uint8Array) => { writes.push({ at: Date.now(), byte: d[0] }); }),
      close: vi.fn(async () => {}),
      abort: vi.fn(async () => {}),
    };
  };

  const baseOpts = (taskId: string, target: ReturnType<typeof makeTarget>, pause: PauseResumeController, onProgress: (p: { current: number; total: number }) => void = () => {}) => ({
    taskId,
    url: 'https://cdn.example.com/live/index.m3u8',
    title: '测试',
    format: 'TS' as const,
    signal: new AbortController().signal,
    pause,
    onProgress,
    target,
  });

  it('分片乱序到达仍按序写出（连续段规则）', async () => {
    // seg2 最先到达（5ms）、seg0 最后（30ms）：必须从分片 1 开始 drain
    stubPlaylistAndSegments(3, [30, 15, 5]);
    vi.stubGlobal('caches', makeCache());
    const target = makeTarget();
    await runDownloadJob(baseOpts('t-stream', target, new PauseResumeController()));
    expect(target.writes.map((w) => w.byte)).toEqual([0, 1, 2]);
    expect(target.close).toHaveBeenCalledTimes(1);
    expect(target.abort).not.toHaveBeenCalled();
  });

  it('边下边写：首片到达即写盘，不等后续分片下完', async () => {
    // seg0 最先到达（5ms）、seg1/seg2 远晚（60ms）：
    // 第一次 write 必须早于后续分片下载完成——修复「下载中途看文件 0kb」
    const fetchDoneAt = stubPlaylistAndSegments(3, [5, 60, 60]);
    vi.stubGlobal('caches', makeCache());
    const target = makeTarget();
    await runDownloadJob(baseOpts('t-stream2', target, new PauseResumeController()));
    expect(target.writes[0].byte).toBe(0);
    expect(target.writes[0].at).toBeLessThan(fetchDoneAt[1]);
    expect(target.writes.map((w) => w.byte)).toEqual([0, 1, 2]);
    expect(target.close).toHaveBeenCalledTimes(1);
  });

  it('断点续传：Cache Storage 已缓存的分片不重新 fetch，直接送入写出', async () => {
    stubPlaylistAndSegments(3, [0, 0, 0]);
    // 分片 1 已在缓存（key 形如 https://dl.libretv.local/<taskId>/1）
    vi.stubGlobal('caches', makeCache({ 'https://dl.libretv.local/t-resume/1': new Uint8Array([0]).buffer as ArrayBuffer }));
    const fetchMock = vi.mocked(globalThis.fetch);
    const target = makeTarget();
    await runDownloadJob(baseOpts('t-resume', target, new PauseResumeController()));
    // 只拉取 m3u8 + 未缓存的 seg1/seg2（缓存分片 0 的地址不再请求）
    const segFetches = fetchMock.mock.calls.filter(([u]) => String(typeof u === 'string' ? u : (u as Request).url).match(/seg\d\.ts/));
    expect(segFetches).toHaveLength(2);
    expect(target.writes.map((w) => w.byte)).toEqual([0, 1, 2]);
    expect(target.close).toHaveBeenCalledTimes(1);
  });

  it('暂停后写出停止增长，恢复后继续写完', async () => {
    stubPlaylistAndSegments(4, [2, 2, 2, 2]);
    vi.stubGlobal('caches', makeCache());
    const pause = new PauseResumeController();
    const target = makeTarget();
    let pauseRequested = false;
    const onProgress = (p: { current: number }) => {
      // 第一片写完后即请求暂停
      if (!pauseRequested && p.current >= 1) {
        pauseRequested = true;
        pause.pause();
      }
    };
    const job = runDownloadJob(baseOpts('t-pause', target, pause, onProgress));
    // 等第一片落盘
    const t0 = Date.now();
    while (target.writes.length < 1 && Date.now() - t0 < 2000) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(target.writes.length).toBe(1);
    // 暂停期间：后续分片（2ms 延迟）有充足时间到达 pending，但不得被写出
    await new Promise((r) => setTimeout(r, 80));
    expect(target.writes.length).toBe(1);
    // 恢复后写完全部
    pause.resume();
    await job;
    expect(target.writes.map((w) => w.byte)).toEqual([0, 1, 2, 3]);
    expect(target.close).toHaveBeenCalledTimes(1);
  });

  it('进度按已写出分片单调报告，终值等于总数', async () => {
    stubPlaylistAndSegments(5, [1, 3, 1, 3, 1]);
    vi.stubGlobal('caches', makeCache());
    const target = makeTarget();
    const seen: number[] = [];
    await runDownloadJob(
      baseOpts('t-progress', target, new PauseResumeController(), (p) => seen.push(p.current))
    );
    expect(seen[seen.length - 1]).toBe(5);
    for (let i = 1; i < seen.length; i++) {
      expect(seen[i]).toBeGreaterThanOrEqual(seen[i - 1]);
    }
  });
});

describe('parseM3u8Playlist · mediaSequence 与 AES URI 绝对化', () => {
  it('解析 EXT-X-MEDIA-SEQUENCE，AES key 相对地址转绝对', async () => {
    const playlist = [
      '#EXTM3U',
      '#EXT-X-MEDIA-SEQUENCE:15',
      '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"',
      '#EXTINF:4,',
      'seg0.ts',
      '#EXTINF:4,',
      'seg1.ts',
    ].join('\n');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(playlist, { status: 200 }))
    );

    const parsed = await parseM3u8Playlist('https://cdn.example.com/live/index.m3u8');
    expect(parsed.mediaSequence).toBe(15);
    expect(parsed.aesConf?.uri).toBe('https://cdn.example.com/live/key.bin');
    expect(parsed.segments).toHaveLength(2);
    expect(parsed.segments[0].url).toBe('https://cdn.example.com/live/seg0.ts');
  });

  it('缺省 MEDIA-SEQUENCE 时为 0', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('#EXTM3U\n#EXTINF:4,\nseg.ts', { status: 200 }))
    );
    const parsed = await parseM3u8Playlist('https://cdn.example.com/a.m3u8');
    expect(parsed.mediaSequence).toBe(0);
  });
});
