import { describe, expect, it } from 'vitest';
import {
  dedupeLiveChannels,
  dedupeLiveChannelsWithMirrors,
  liveChannelDedupeKey,
  orderLiveCandidates,
} from './live-channel-dedup';

const ch = (over: Partial<{ url: string; name: string; tvgId?: string }>) => ({
  url: 'https://s.example/1',
  name: '',
  ...over,
});

describe('liveChannelDedupeKey', () => {
  it('tvg-id 质量后缀（@SD/@HD）取 base，不同清晰度视为同一频道', () => {
    expect(liveChannelDedupeKey(ch({ tvgId: 'CCTV1.cn@SD' }))).toBe('tvg:cctv1.cn');
    expect(liveChannelDedupeKey(ch({ tvgId: 'CCTV1.cn@HD' }))).toBe('tvg:cctv1.cn');
    expect(liveChannelDedupeKey(ch({ tvgId: 'CCTV1.cn@1080p' }))).toBe('tvg:cctv1.cn');
  });

  it('tvg-id 区域/时移后缀保留完整 id，不同区域 feed 不合并', () => {
    expect(liveChannelDedupeKey(ch({ tvgId: '7thHeaven.se@DK' }))).toBe('tvg:7thheaven.se@dk');
    expect(liveChannelDedupeKey(ch({ tvgId: '7thHeaven.se@NO' }))).toBe('tvg:7thheaven.se@no');
    expect(liveChannelDedupeKey(ch({ tvgId: '2MMonde.ma@Plus1' }))).not.toBe(
      liveChannelDedupeKey(ch({ tvgId: '2MMonde.ma@SD' }))
    );
  });

  it('无 @ 后缀时用完整 tvg-id', () => {
    expect(liveChannelDedupeKey(ch({ tvgId: 'cctv1' }))).toBe('tvg:cctv1');
  });

  it('无 tvg-id 时按归一化台名（分隔符不影响，括号内容保留）', () => {
    expect(liveChannelDedupeKey(ch({ name: '北京卫视' }))).toBe(
      liveChannelDedupeKey(ch({ name: '北京 卫视' }))
    );
    expect(liveChannelDedupeKey(ch({ name: 'Animal Planet (Czech Republic)' }))).not.toBe(
      liveChannelDedupeKey(ch({ name: 'Animal Planet (US East)' }))
    );
  });
});

describe('dedupeLiveChannels', () => {
  it('同 tvg-id 不同 URL 只保留先到者', () => {
    const list = dedupeLiveChannels([
      ch({ url: 'https://a/1', name: 'CCTV-1 (720p)', tvgId: 'CCTV1.cn@SD' }),
      ch({ url: 'https://b/1', name: 'CCTV-1 HD (1080p)', tvgId: 'CCTV1.cn@HD' }),
    ]);
    expect(list).toHaveLength(1);
    expect(list[0].url).toBe('https://a/1');
  });

  it('URL 相同直接去重（即使 tvg-id 不同）', () => {
    const list = dedupeLiveChannels([
      ch({ url: 'https://a/1', name: 'X', tvgId: 'A@SD' }),
      ch({ url: 'https://a/1', name: 'Y', tvgId: 'B@SD' }),
    ]);
    expect(list).toHaveLength(1);
  });

  it('不同 tvg-id base 的频道全部保留', () => {
    const list = dedupeLiveChannels([
      ch({ url: 'https://a/1', name: 'CCTV-1', tvgId: 'CCTV1.cn@SD' }),
      ch({ url: 'https://b/1', name: 'CCTV-2', tvgId: 'CCTV2.cn@SD' }),
      ch({ url: 'https://c/1', name: '北京卫视', tvgId: 'BeijingSatellite.cn@SD' }),
    ]);
    expect(list).toHaveLength(3);
  });

  it('无 tvg-id 的同名频道跨源合并（如 fanmingming 与 Guovin 的北京卫视）', () => {
    const list = dedupeLiveChannels([
      ch({ url: 'https://g/1', name: '北京卫视', tvgId: 'BeijingSatellite.cn@SD' }),
      ch({ url: 'https://f/1', name: '北京卫视' }),
    ]);
    expect(list).toHaveLength(1);
    expect(list[0].url).toBe('https://g/1');
  });

  it('无 tvg-id 且台名不同时保留', () => {
    const list = dedupeLiveChannels([
      ch({ url: 'https://f/1', name: 'CCTV-1综合' }),
      ch({ url: 'https://f/2', name: 'CCTV-2财经' }),
    ]);
    expect(list).toHaveLength(2);
  });

  it('区域后缀不同的同 base 频道不合并', () => {
    const list = dedupeLiveChannels([
      ch({ url: 'https://a/1', name: '7th Heaven', tvgId: '7thHeaven.se@SE' }),
      ch({ url: 'https://b/1', name: '7th Heaven DK', tvgId: '7thHeaven.se@DK' }),
      ch({ url: 'https://c/1', name: '7th Heaven NO', tvgId: '7thHeaven.se@NO' }),
    ]);
    expect(list).toHaveLength(3);
  });
});

describe('dedupeLiveChannelsWithMirrors · 备用线路', () => {
  it('被合并的同键 URL 挂到保留条目的 mirrors（按出现顺序）', () => {
    const list = dedupeLiveChannelsWithMirrors([
      ch({ url: 'https://a/1', name: 'CCTV-1 (720p)', tvgId: 'CCTV1.cn@SD' }),
      ch({ url: 'https://b/1', name: 'CCTV-1 HD (1080p)', tvgId: 'CCTV1.cn@HD' }),
      ch({ url: 'https://c/1', name: 'CCTV-1', tvgId: 'CCTV1.cn' }),
    ]);
    expect(list).toHaveLength(1);
    expect(list[0].url).toBe('https://a/1');
    expect(list[0].mirrors).toEqual(['https://b/1', 'https://c/1']);
  });

  it('无 tvg-id 同名频道经名称桶合并时也挂 mirrors（fanmingming → Guovin）', () => {
    const list = dedupeLiveChannelsWithMirrors([
      ch({ url: 'https://g/1', name: '北京卫视', tvgId: 'BeijingSatellite.cn@SD' }),
      ch({ url: 'https://f/1', name: '北京卫视' }),
    ]);
    expect(list).toHaveLength(1);
    expect(list[0].url).toBe('https://g/1');
    expect(list[0].mirrors).toEqual(['https://f/1']);
  });

  it('URL 精确重复的条目不进 mirrors', () => {
    const list = dedupeLiveChannelsWithMirrors([
      ch({ url: 'https://a/1', name: 'X', tvgId: 'A@SD' }),
      ch({ url: 'https://a/1', name: 'X', tvgId: 'A@SD' }),
      ch({ url: 'https://b/1', name: 'X', tvgId: 'A@HD' }),
    ]);
    expect(list).toHaveLength(1);
    expect(list[0].mirrors).toEqual(['https://b/1']);
  });

  it('不同频道互不携带 mirrors', () => {
    const list = dedupeLiveChannelsWithMirrors([
      ch({ url: 'https://a/1', name: 'CCTV-1', tvgId: 'CCTV1.cn@SD' }),
      ch({ url: 'https://b/1', name: 'CCTV-2', tvgId: 'CCTV2.cn@SD' }),
    ]);
    expect(list.map((c) => c.mirrors)).toEqual([[], []]);
  });

  it('简洁版 dedupeLiveChannels 行为不变且不暴露 mirrors 字段', () => {
    const list = dedupeLiveChannels([
      ch({ url: 'https://a/1', name: 'CCTV-1', tvgId: 'CCTV1.cn@SD' }),
      ch({ url: 'https://b/1', name: 'CCTV-1 HD', tvgId: 'CCTV1.cn@HD' }),
    ]);
    expect(list).toHaveLength(1);
    expect('mirrors' in list[0]).toBe(false);
  });
});

describe('orderLiveCandidates · 候选线路排序', () => {
  const probeOf = (map: Record<string, { ok: boolean }>) => (u: string) => map[u];

  it('已知可播排前、已知不可播排后、未探测居中', () => {
    const ordered = orderLiveCandidates(
      ['https://dead', 'https://unknown', 'https://good'],
      probeOf({ 'https://dead': { ok: false }, 'https://good': { ok: true } })
    );
    expect(ordered).toEqual(['https://good', 'https://unknown', 'https://dead']);
  });

  it('同类中保持原顺序（主线路优先）', () => {
    const ordered = orderLiveCandidates(
      ['https://main', 'https://mirror'],
      probeOf({ 'https://main': { ok: true }, 'https://mirror': { ok: true } })
    );
    expect(ordered).toEqual(['https://main', 'https://mirror']);
  });

  it('全部未探测时保持原顺序', () => {
    const ordered = orderLiveCandidates(['https://a', 'https://b', 'https://c'], () => undefined);
    expect(ordered).toEqual(['https://a', 'https://b', 'https://c']);
  });
});
