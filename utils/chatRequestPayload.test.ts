import * as palace from './memoryPalace/pipeline';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { buildChatRequestPayload } from './chatRequestPayload';
import type { BuildChatPayloadInput } from './chatRequestPayload';
import { RealtimeContextManager } from './realtimeContext';

// 即时对话（这一轮交给用户自己的 amsg worker 生成）那份 prompt 里，凡是 worker 到点
// 会自己补一遍的时效段，前端就不再烤进去：当前时间块、【真实世界感知系统】（节日 /
// 天气 / 热搜）、MCP 工具说明。两边都写的话，模型在同一份 prompt 里看到两个钟、两份
// 互不重叠的热搜（前端快照版 + worker 现拉版）、两套工具名。
//
// 本地私有的易变段（记忆宫殿召回、情绪 buff、音乐、群聊背景、日程、彼方、小程序）照常
// 保留——它们在发送那一刻是新鲜的，而 worker 拿不到。

const MCP_SERVERS_KEY = 'aetheros.mcp.servers';

const userProfile = { name: '小明' } as any;

const realtimeConfig = { weatherEnabled: true, newsEnabled: true } as any;

const baseInput = (): BuildChatPayloadInput => ({
    char: { id: 'char-timely', name: '阿一' } as any,
    userProfile,
    groups: [],
    emojis: [],
    categories: [],
    historyMsgs: [
        { id: 1, charId: 'char-timely', role: 'user', type: 'text', content: '在吗', timestamp: Date.now() },
    ] as any[],
    contextLimit: 20,
    realtimeConfig,
});

const joinMessages = (messages: Array<{ content: any }>): string =>
    messages.map(m => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n');

beforeEach(() => {
    // 天气/热搜真去联网太慢也不稳定，桩成固定内容；测的是「这一段进没进 prompt」。
    vi.spyOn(RealtimeContextManager, 'fetchWeather').mockResolvedValue({
        city: '上海', description: '晴', temp: 31, feelsLike: 35, humidity: 60,
    } as any);
    vi.spyOn(RealtimeContextManager, 'fetchNews').mockResolvedValue([
        { title: '某某官宣', source: '微博' },
    ] as any);
    // MCP 工具块要有内容才测得出来：塞一台已发现工具的服务器（isMcpChatAvailable 读它）。
    localStorage.setItem(MCP_SERVERS_KEY, JSON.stringify([
        { id: 'mcp-1', name: '天气台', url: 'https://mcp.example.com/sse', enabled: true, tools: [{ name: 'get_weather' }] },
    ]));
});

afterEach(() => {
    vi.restoreAllMocks();
    localStorage.removeItem(MCP_SERVERS_KEY);
});

describe('timelyByWorker —— 时效段交给 worker，前端这份不重复烤', () => {
    it('旧角色缺少 timeAwarenessEnabled 时默认开启时间连续性', async () => {
        const input = baseInput();
        expect(input.char.timeAwarenessEnabled).toBeUndefined();
        const payload = await buildChatRequestPayload({
            ...input,
            continuitySnapshot: {
                now: Date.now(),
                lastChatAt: Date.now() - 3 * 86_400_000,
                elapsedSinceChatMs: 3 * 86_400_000,
                recentCanonicalEvents: [],
            },
        });
        expect(joinMessages(payload.fullMessages)).toContain('距今约 3 天');
    });

    it('把 continuity 作为历史后的隐藏 system context 注入', async () => {
        const input = baseInput();
        const originalUserContent = input.historyMsgs[0].content;
        const payload = await buildChatRequestPayload({
            ...input,
            continuitySnapshot: {
                now: Date.now(),
                lastChatAt: Date.now() - 3 * 86_400_000,
                elapsedSinceChatMs: 3 * 86_400_000,
                recentCanonicalEvents: [{
                    source: 'story_theater',
                    startedAt: Date.now() - 2 * 86_400_000,
                    title: '西北行前夜',
                    summary: '明早计划从上海飞往兰州。',
                }],
            },
        });
        const continuityIndex = payload.fullMessages.findIndex(message => String(message.content).includes('跨 App 时间连续性'));
        const userIndex = payload.fullMessages.findIndex(message => message.role === 'user');
        expect(continuityIndex).toBeGreaterThan(userIndex);
        expect(String(payload.fullMessages[continuityIndex].content)).toContain('明早计划从上海飞往兰州');
        expect(input.historyMsgs[0].content).toBe(originalUserContent);
    });

    it('ChatApp 格式以简短 TOP 1 规则置于行为规范最前', async () => {
        const payload = await buildChatRequestPayload({ ...baseInput() });
        const systemPrompt = String(payload.fullMessages[0]?.content || '');
        const topRule = '**TOP 1｜ChatApp 格式（本节最高优先级）**';
        expect(systemPrompt).toContain(topRule);
        expect(systemPrompt.indexOf(topRule)).toBeLessThan(systemPrompt.indexOf('1. **沉浸感**'));
        expect(systemPrompt).toContain('你是发消息的真实存在，以自然短句、短气泡为主；一个气泡一行，气泡间直接另起一行（实际换行，不要输出“\\n”字样）。');
        expect(systemPrompt).toContain('每行渲染为一个气泡；空格和标点不会拆泡');
    });

    it('timelyByWorker: 时钟与真实世界块不进 volatileTail，MCP 块与 tail reminder 不注入', async () => {
        const withMode = await buildChatRequestPayload({ ...baseInput(), timelyByWorker: true });
        const joined = joinMessages(withMode.fullMessages);
        expect(joined).not.toContain('### 当前时间 (Now)');
        expect(joined).not.toContain('【真实世界感知系统】');
        expect(joined).not.toContain('【今日特殊】');
        expect(joined).not.toContain('[外部工具已接入');
        expect(joined).not.toContain('[MCP 工具 ON');
        // 本地私有段仍在（抽一个代表：实时状态框定行本身还在，说明 volatile 段没被整段砍掉）
        expect(joined).toContain('[System: 实时状态 (Live Context)]');
        // 只掐文字注入，不改「这一轮算不算 MCP 模式」——上层还靠它决定要不要带 tools。
        expect(withMode.flags.mcpChatActive).toBe(true);
    });

    it('默认构建（不带 timelyByWorker）行为不变：时间块照常注入', async () => {
        const normal = await buildChatRequestPayload({ ...baseInput() });
        const joined = joinMessages(normal.fullMessages);
        expect(joined).toContain('### 当前时间 (Now)');
        // 上一条的 not.toContain 要有意义，得先确认默认构建里这几段真的在
        expect(joined).toContain('【真实世界感知系统】');
        expect(joined).toContain('[外部工具已接入');
        expect(joined).toContain('[MCP 工具 ON');
        expect(normal.flags.mcpChatActive).toBe(true);
    });

    it('只裁文本不动 flag：mcpChatActive 照实反映有没有 MCP 可用', async () => {
        // 上层还要靠这个 flag 决定请求带不带 tools、出错了要不要按 MCP 那套降级重试。
        // 跟着文字注入一起掐掉的话，这些判断会全部读成「这一轮没有 MCP」。
        const withMcp = await buildChatRequestPayload({ ...baseInput(), timelyByWorker: true });
        expect(withMcp.flags.mcpChatActive).toBe(true);

        localStorage.removeItem(MCP_SERVERS_KEY);
        const withoutMcp = await buildChatRequestPayload({ ...baseInput(), timelyByWorker: true });
        expect(withoutMcp.flags.mcpChatActive).toBe(false);
    });

    it('关掉天气热搜时的「今日特殊」节日兜底同样交给 worker', async () => {
        // 天气/热搜关着时，前端只补一条节日行。worker 的 realtimeWorld 里也有节日
        // （跟着角色的时间感知开关走），两边都写就会看到两遍「今天是七夕」。
        vi.spyOn(RealtimeContextManager, 'checkSpecialDates').mockReturnValue(['七夕'] as any);
        const quietConfig = { weatherEnabled: false, newsEnabled: false } as any;

        const normal = await buildChatRequestPayload({ ...baseInput(), realtimeConfig: quietConfig });
        expect(joinMessages(normal.fullMessages)).toContain('【今日特殊】');

        const withMode = await buildChatRequestPayload({
            ...baseInput(), realtimeConfig: quietConfig, timelyByWorker: true,
        });
        expect(joinMessages(withMode.fullMessages)).not.toContain('【今日特殊】');
    });
});

it('M2：逆序返回的私聊、召回为空和关闭时，最终请求互不污染', async () => {
    const input = baseInput();
    Object.assign(input.char, { memoryPalaceEnabled:true, memoryPalaceInjection:'PRIOR_PRIVATE' });
    let finish!: () => void;
    let ready!: () => void;
    const started = new Promise<void>(r => { ready = r; });
    const blocked = new Promise<void>(r => { finish = r; });
    const spy = vi.spyOn(palace, 'injectMemoryPalace');
    spy.mockImplementationOnce(async c => { ready(); await blocked; c.memoryPalaceInjection = 'FIRST_PRIVATE'; })
       .mockImplementationOnce(async c => { c.memoryPalaceInjection = 'SECOND_PRIVATE'; })
       .mockResolvedValueOnce(undefined);
    const first = buildChatRequestPayload(input);
    await started;
    const second = joinMessages((await buildChatRequestPayload(input)).fullMessages);
    finish();
    const earlier = joinMessages((await first).fullMessages);
    expect(earlier).toContain('FIRST_PRIVATE');
    expect(earlier).not.toContain('SECOND_PRIVATE');
    expect(second).toContain('SECOND_PRIVATE');
    expect(joinMessages((await buildChatRequestPayload(input)).fullMessages)).not.toContain('_PRIVATE');
    input.char.memoryPalaceEnabled = false;
    expect(joinMessages((await buildChatRequestPayload(input)).fullMessages)).not.toContain('_PRIVATE');
    expect(input.char.memoryPalaceInjection).toBe('PRIOR_PRIVATE');
});

it('资讯超时不阻断请求', async () => {
    const { optionalContext } = await import('./realtimeContext');
    expect(await optionalContext(() => new Promise<never>(() => {}), [], 10)).toEqual([]);
});

it.each(['chat','date','peek'])('M2 %s 出站历史排除换人前的消息和残留的私密标记', async surface => {
    const { DatePrompts } = await import('./datePrompts');
    const input = baseInput();
    const char = { ...input.char, id: 'B', memoryPalaceEnabled: true, roomPlatesInjection: 'STALE_PRIVATE',
        memoryPalaceInjection: 'STALE_PRIVATE' };
    const rows = [{ ...input.historyMsgs[0], content: 'OTHER_PRIVATE' },
        { ...input.historyMsgs[0], id: 2, charId: 'B', content: 'CURRENT_PUBLIC' }];
    const spy = vi.spyOn(palace, 'injectMemoryPalace').mockImplementation(async (c, recent) => {
        if (recent?.some(m => m.charId !== c.id)) c.memoryPalaceInjection = 'FOREIGN_PRIVATE';
    });
    const opts = { char, userProfile, allMsgs: rows, emojis: [] };
    const messages = surface === 'chat'
        ? (await buildChatRequestPayload({ ...input, char, historyMsgs: rows, recentMsgsHint: rows })).fullMessages
        : surface === 'peek' ? DatePrompts.buildPeekPayload(opts).messages
        : (await DatePrompts.buildSessionPayload({ ...opts, userText: 'CURRENT_PUBLIC', variant:'send' })).messages;
    expect(joinMessages(messages)).toContain('CURRENT_PUBLIC');
    expect(joinMessages(messages)).not.toContain('_PRIVATE');
    if (surface !== 'peek') expect(spy.mock.calls[0][1]?.map(m=>m.charId)).toEqual(['B']);
});

it.each(['chat','date'])('M2 %s 召回中途失败时只发本轮材料', async surface => {
    const { DatePrompts } = await import('./datePrompts');
    const input = baseInput();
    input.char.memoryPalaceEnabled = true;
    vi.spyOn(palace,'injectMemoryPalace').mockImplementation(async c => {
        c.memoryPalaceInjection = 'PARTIAL_PRIVATE';
        c.roomPlatesInjection = 'OLD_PRIVATE';
        throw new Error('recall failed');
    });
    const rows = surface === 'chat' ? (await buildChatRequestPayload(input)).fullMessages
        : (await DatePrompts.buildSessionPayload({ ...input, allMsgs: input.historyMsgs, userText: '在吗', variant:'reroll' })).messages;
    expect(joinMessages(rows)).toContain('在吗');
    expect(joinMessages(rows)).not.toContain('_PRIVATE');
});

it('M2 只有本角色私聊中的分享才会构建附加上下文', async () => {
    const music = await import('./musicContext');
    const build = vi.spyOn(music, 'buildSharedSongContextBlock').mockResolvedValue('SHARED_CARD_PRIVATE');
    const input = baseInput();
    const card = { ...input.historyMsgs[0], id:2, type:'music_card', metadata:{
        intent:'share', source:'netease', song:{ songId:101, name:'合成卡片' },
    }} as any;
    for (const other of [{ ...card, charId:'foreign' }, { ...card, groupId:'group' }]) {
        const out = await buildChatRequestPayload({ ...input, historyMsgs:[...input.historyMsgs, other] });
        expect(joinMessages(out.fullMessages)).not.toContain('SHARED_CARD_PRIVATE');
    }
    expect(build).not.toHaveBeenCalled();
    const own = await buildChatRequestPayload({ ...input, historyMsgs:[...input.historyMsgs, card] });
    expect(joinMessages(own.fullMessages)).toContain('SHARED_CARD_PRIVATE');
    expect(build).toHaveBeenCalledTimes(1);
});
