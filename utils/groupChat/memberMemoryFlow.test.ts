/** @vitest-environment jsdom */
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import type { GroupProfile, StoryTheaterEntry } from '../../types';
import { DB } from '../db';
import GroupChat from '../../apps/GroupChat';

const { useOS } = vi.hoisted(() => ({ useOS: vi.fn() }));
vi.mock('../../context/OSContext', () => ({ useOS }));
vi.mock('../../components/chat/ChatInputArea', () => ({ default: () => null }));
const cast = ['林舟', '许宁', '程夏'].map((name,i) => ({
    id:'actor'+i, name, systemPrompt:'人设'+name, activeBuffs:[], memories:[], memoryPalaceEnabled:false,
}));
const [a,b,c] = cast.map(m => m.id);
const group: GroupProfile = { id:'room1', name:'三人群', members:[a,b,c], createdAt:1, memberTimelineCap:20 };
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

async function reply(room: GroupProfile, responses: string[]) {
    useOS.mockReturnValue({
        groups: [room], characters:cast, userProfile:{name:'桃子'}, virtualTime:{hours:10,minutes:13},
        addToast:vi.fn(), customThemes:[], characterGroups:[], theme:{}, realtimeConfig:{},
        apiConfig:{baseUrl:'https://api.tiantoken.com/v1', apiKey:'fixture', model:'Gemini3.8flash'},
    });
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const requests: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body));
        if (url !== 'https://api.tiantoken.com/v1/chat/completions') throw Error('意外的请求地址');
        if (body.model !== 'Gemini3.8flash' || body.messages.at(-1)?.role !== 'user') throw Error('请求格式改变');
        requests.push(body.messages.map((m: {content: string}) => m.content).join('\n'));
        const content = responses[requests.length - 1] ?? '[[SKIP]]';
        return Response.json({ choices:[{ message:{role:'assistant',content},finish_reason:'stop' }] });
    }));
    const box = document.createElement('div');
    document.body.appendChild(box);
    const root = createRoot(box);
    try {
        await act(async () => root.render(createElement(GroupChat)));
        const label = Array.from(box.querySelectorAll('div')).find(node => node.textContent === room.name);
        await act(async () => label!.click());
        const btn = box.querySelector<HTMLButtonElement>('.sully-chat-trigger')!;
        await act(async () => {
            btn.click();
            await vi.waitFor(() => expect(requests.length).toBeGreaterThan(0), { timeout:2500 });
        });
        await act(async () => {
            await vi.waitFor(() => expect(requests.length).toBeGreaterThanOrEqual(responses.length), { timeout:5000 });
        });
        const help = box.querySelector<HTMLButtonElement>('[aria-label="群聊记忆规则"]')!;
        await act(async () => help.click());
        const receipt = box.querySelector('[aria-label="本轮个人回顾"]')!.textContent!;
        return { requests, receipt };
    } finally {
        await act(async () => root.unmount());
        box.remove();
    }
}

it('从群聊界面点一次回复，只有亲历者收到单聊、陪伴动作和剧情笔记，后发言者能接上公开内容', async () => {
    const room = { ...group, replyMode:'roundRobin' as const };
    await DB.saveGroup(room);
    await DB.saveMessage({charId:a,role:'user',type:'text',content:'单聊里约了修表'});
    await DB.saveMessage({charId:b,role:'assistant',type:'text',content:'许宁自己的约定'});
    await DB.saveMessage({charId:a,role:'user',type:'text',content:'（将蓝钥匙交到你手里）（心想明天偷偷离开）收好啊',metadata:{source:'date'}});
    await DB.saveMessage({charId:a,role:'assistant',type:'text',content:'[happy] 把钥匙塞进牛皮纸袋。\n[happy] “我会帮你保管。” [v:calm]',metadata:{source:'date'}});
    await DB.saveStoryTheater({id:'night',characterIds:room.members,title:'不应进入任何请求的秘密',writesToCharacterMemory:true,archives:[],createdAt:1,updatedAt:1} as unknown as StoryTheaterEntry);
    await DB.saveMessage({charId:'story-theater:night',role:'assistant',type:'text',content:'剧情全文隐藏',metadata:{source:'story_theater',personalNotes:[{owner:a,kind:'心事',text:'我想留住那张船票'}]}});
    for (let i=0;i<23;i++) await DB.saveMessage({charId:c,groupId:room.id,role:'assistant',type:'text',content:'群内话题'+i});
    await DB.saveMessage({charId:'user',groupId:room.id,role:'user',type:'text',content:'我到家了'});
    const { requests, receipt } = await reply(room, ['<think>私密草稿</think>放心吧\n[[PRIVATE: 别担心包裹]]','[[SKIP]]','[[SKIP]]']);
    expect(requests).toHaveLength(3);
    expect(receipt).toContain('林舟已回复单聊 1 · 陪伴 2 · 剧情 1');
    expect(receipt).toContain('许宁沉默单聊 1 · 陪伴 0 · 剧情 0');
    expect(receipt).toContain('程夏沉默单聊 0 · 陪伴 0 · 剧情 0');
    expect(receipt).not.toMatch(/蓝钥匙|修表|船票/);
    const [first,second,third] = requests;
    expect(first.lastIndexOf('单聊里约了修表')).toBeGreaterThan(first.lastIndexOf('我到家了'));
    expect(first).toContain('单聊里约了修表');
    expect(first).not.toContain('经历只影响态度');
    expect(first).toContain('蓝钥匙');
    expect(first).toContain('牛皮纸袋');
    expect(first).toContain('我会帮你保管');
    expect(first).toContain('船票');
    expect(second).toContain('许宁自己的约定');
    for (const other of [first,third]) expect(other).not.toContain('许宁自己的约定');
    for (const other of [second,third]) {
        expect(other).toContain('放心吧');
        expect(other).not.toMatch(/修表|蓝钥匙|牛皮纸袋|保管|船票|包裹|私密草稿/);
    }
    for (const prompt of requests) {
        expect(prompt).toContain('我到家了');
        expect(prompt).not.toMatch(/偷偷离开|不应进入任何请求的秘密|剧情全文隐藏|\[happy\]|\[v:calm\]/);
    }
},12000);

it('没有旧设置的群默认逐人请求，所有人都可以沉默', async () => {
    const room = { ...group, id:'default-room' };
    await DB.saveGroup(room);
    await DB.saveMessage({charId:'user',groupId:room.id,role:'user',type:'text',content:'我先睡了'});
    const { requests, receipt } = await reply(room, cast.map(() => '[[SKIP]]'));
    expect(requests).toHaveLength(3);
    for (const [i, member] of cast.entries()) {
        expect(requests[i]).toContain('仅供' + member.name + '回顾');
        expect(requests[i]).toContain('人设' + member.name);
        for (const other of cast.filter(c => c !== member)) {
            expect(requests[i]).not.toContain('人设' + other.name);
        }
    }
    expect(receipt.match(/沉默/g)).toHaveLength(3);
    expect(await DB.getGroupMessages(room.id)).toHaveLength(1);
});

it('显式单人和导演设置仍各发一次请求，公共模式不读取私事', async () => {
    await DB.saveMessage({charId:b,role:'user',type:'text',content:'我替你保管那把吉他'});
    for (const mode of ['single','director'] as const) {
        const room = { ...group, id:'room-' + mode, replyMode:mode };
        await DB.saveGroup(room);
        await DB.saveMessage({charId:'user',groupId:room.id,role:'user',type:'text',content:'@许宁 忙吗'});
        const { requests } = await reply(room, [mode === 'single' ? '[[SKIP]]' : JSON.stringify([{charId:b,content:'[[PRIVATE: 晚点说]]'}])]);
        expect(requests).toHaveLength(1);
        if (mode === 'single') expect(requests[0]).toContain('我替你保管那把吉他');
        else expect(requests[0]).not.toMatch(/仅供许宁回顾|保管那把吉他|蓝钥匙/);
    }
});
