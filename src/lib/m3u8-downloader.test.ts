import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PauseResumeController,
  computePlaylistFingerprint,
  decryptSegment,
  looksLikePlainTs,
  resolveResumeIndex,
  runDownloadJob,
} from './m3u8-downloader';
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

  it('源站混入未加密分片：明文 TS 原样透传（否则整集卡在尾部永远失败）', async () => {
    // 实测《指环王：力量之戒 第三季》第 1 集最后 4 片即此形态：m3u8 拼接了两个上传
    // 目录，后一批漏加密但 EXT-X-KEY 只在开头声明一次。特征：188 的整数倍、
    // 每包首字节 0x47，且长度不一定是 16 的倍数（实测 3,393,588 % 16 = 4）。
    const plain = new Uint8Array(188 * 100);
    for (let i = 0; i < plain.length; i += 188) plain[i] = 0x47;
    const input = plain.buffer as ArrayBuffer;
    expect(looksLikePlainTs(input)).toBe(true);
    const out = await decryptSegment(input, asBuf(KEY), '00'.repeat(16), 0, 5);
    expect(new Uint8Array(out)).toEqual(plain);
  });

  it('正常密文不会被误判成明文，仍按 AES-CBC 解密', async () => {
    const cipher = await encryptForIv(PLAINTEXT, new Uint8Array(16));
    expect(looksLikePlainTs(cipher)).toBe(false);
    const out = await decryptSegment(cipher, asBuf(KEY), '00'.repeat(16), 0, 0);
    expect(new Uint8Array(out)).toEqual(PLAINTEXT);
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

  it('可续传目标失败时保留残file（close 而非 abort），下次「继续」才能接着写', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('网络断开');
      })
    );
    const target = { ...makeTarget(), resumable: true, position: 0 };
    await expect(
      runDownloadJob({
        taskId: 't-fail-resumable',
        url: 'https://cdn.example.com/live/index.m3u8',
        title: '测试',
        format: 'TS',
        signal: new AbortController().signal,
        pause: new PauseResumeController(),
        onProgress: () => {},
        target,
      })
    ).rejects.toThrow(/播放列表解析失败/);
    expect(target.abort).not.toHaveBeenCalled();
    expect(target.close).toHaveBeenCalledTimes(1);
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

  it('断点续传：从文件已有字节处接着写，只下载并追加未完成的分片', async () => {
    const fetchDone = stubPlaylistAndSegments(4, [0, 0, 0, 0]);
    vi.stubGlobal('caches', makeCache());
    const writes: number[] = [];
    const target = {
      writes,
      kind: 'fs' as const,
      // 前两片已写进文件（600 字节）
      position: 600,
      resumable: true,
      write: vi.fn(async (d: Uint8Array) => { writes.push(d[0]); }),
      close: vi.fn(async () => {}),
      abort: vi.fn(async () => {}),
    };
    const seen: number[] = [];
    await runDownloadJob({
      ...baseOpts('t-file-resume', target as never, new PauseResumeController(), (p) => seen.push(p.current)),
      resumeIndex: 3,
      resumeBytes: 600,
    });
    // 只写出第 3、4 片；第 1、2 片不再重下重写
    expect(writes).toEqual([2, 3]);
    expect(fetchDone[0]).toBeUndefined();
    expect(fetchDone[1]).toBeUndefined();
    expect(seen[0]).toBe(2); // 进度从断点续起，不归零
    expect(seen[seen.length - 1]).toBe(4);
    expect(target.close).toHaveBeenCalledTimes(1);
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

  it('METHOD=NONE 之后的分片不再套用前面的密钥（明文片不再被强行解密）', async () => {
    // 实测《指环王：力量之戒 第三季》第 1 集末尾就是这个形态：源站用
    // #EXT-X-DISCONTINUITY + #EXT-X-KEY:METHOD=NONE 切到另一批未加密的分片。
    // 早期实现把 NONE 当成「忽略这一行」，导致这几片继续用 AES 解密 → OperationError，
    // 整集永远卡在最后一个断点。
    const playlist = [
      '#EXTM3U',
      '#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x00000000000000000000000000000000',
      '#EXTINF:2,',
      'a.ts',
      '#EXTINF:2,',
      'b.ts',
      '#EXT-X-DISCONTINUITY',
      '#EXT-X-KEY:METHOD=NONE',
      '#EXTINF:5,',
      'c.ts',
    ].join('\n');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(playlist, { status: 200 })));

    const parsed = await parseM3u8Playlist('https://cdn.example.com/x/index.m3u8');
    expect(parsed.segments[0].aesConf?.uri).toBe('https://cdn.example.com/x/key.bin');
    expect(parsed.segments[1].aesConf?.uri).toBe('https://cdn.example.com/x/key.bin');
    expect(parsed.segments[2].aesConf).toBeUndefined();
    // 断开点与累计起始时间：转封装据此重排时间轴
    expect(parsed.segments[2].discontinuity).toBe(true);
    expect(parsed.segments[2].startTime).toBe(4);
    expect(parsed.segments[0].discontinuity).toBe(false);
    expect(parsed.totalDuration).toBe(9);
  });
});

describe('resolveResumeIndex · 强杀后按文件真实大小回退续传起点', () => {
  const samples = [
    { index: 1, bytes: 0 },
    { index: 100, bytes: 45_000_000 },
    { index: 2000, bytes: 900_000_000 },
    { index: 2090, bytes: 932_718_920 },
  ];

  it('真实 position 与断点一致：沿用 db 的 resumeIndex', () => {
    expect(resolveResumeIndex(932_718_920, samples, 2090, 932_718_920, 2206)).toBe(2090);
  });

  it('真实 position 超前 10MB（样本不全）：回退到 <= position 的最大边界', () => {
    // 复刻实测：db 记 932718920，文件真实 922308608，落在 2000 片边界
    expect(resolveResumeIndex(922_308_608, samples, 2090, 932_718_920, 2206)).toBe(2000);
  });

  it('无样本但断点明显超前：按平均片长估算回退，不是原地续传', () => {
    // recorded 900MB / 2000 片 = 450KB/片；超前 10MB ≈ 23 片
    const got = resolveResumeIndex(890_000_000, undefined, 2000, 900_000_000, 2206);
    expect(got).toBeLessThan(2000);
    expect(got).toBeGreaterThan(1900);
  });

  it('position 为 0：从头写', () => {
    expect(resolveResumeIndex(0, samples, 2090, 932_718_920, 2206)).toBe(1);
  });

  it('断点落后于真实 position：不倒退，沿用 db 值', () => {
    expect(resolveResumeIndex(940_000_000, samples, 2090, 932_718_920, 2206)).toBe(2090);
  });
});

describe('computePlaylistFingerprint · 续传前识别源列表变化', () => {
  const mk = (count: number, lastUrl = 'last.ts') => ({
    segments: Array.from({ length: count }, (_, i) => ({
      url: `seg${i}.ts`,
      duration: 2,
      discontinuity: false,
      startTime: i * 2,
    })).map((s, i) => (i === count - 1 ? { ...s, url: lastUrl } : s)),
    byterange: false,
    totalDuration: count * 2,
    mediaSequence: 0,
  });

  it('同一份列表两次解析指纹一致', () => {
    expect(computePlaylistFingerprint(mk(2206))).toBe(computePlaylistFingerprint(mk(2206)));
  });

  it('片数变化（实测 2206 → 2214）指纹不同，必须从头下载', () => {
    expect(computePlaylistFingerprint(mk(2206))).not.toBe(computePlaylistFingerprint(mk(2214)));
  });

  it('片数相同但内容变更（末片地址不同）指纹也不同', () => {
    expect(computePlaylistFingerprint(mk(2206, 'a.ts'))).not.toBe(
      computePlaylistFingerprint(mk(2206, 'b.ts'))
    );
  });
});
