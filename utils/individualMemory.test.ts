import { describe, expect, it, vi, afterEach } from 'vitest';
import type { Message, StoryTheaterEntry } from '../types';
import { DB } from './db';
import { setCharNameRegistry } from './charNameRegistry';
import { canReadGroup, nextSpeaker, notesFor, personalContext, publicCast, splitExperience, stripObviousNarration } from './individualMemory';
import { buildChatRequestPayload } from './chatRequestPayload';
import { buildGroupTopicContext, buildGroupTopicPrompt, fitTopicBatch, makeGroupTopicBox } from './groupChat/topicBoxes';
import { completeCharacterChat } from './chatCompletionClient';
import { tokenmarketTurns } from './tokenmarketSignatureRecovery';
import { completeGroupChatWithMcp } from './groupChat/mcp';

const cast = ['林舟','许宁','程夏'].map((name,i) => ({ name, id: 'p' + i }));
const scene = '剧情全知原文<memories>\nP1|亲历|P2|周五收回钥匙\nP1|心事|-|考虑离团\nP2|亲历|P1|我答应周五归还钥匙\nP2|推测|P1|他信任我了\nP4|听说|-|绝不能写入\n</memories>';
const story = { id:'scene', characterIds:cast.map(c=>c.id), title:'标题里也藏着秘密', writesToCharacterMemory:true, archives:[], createdAt:1, updatedAt:1 } as unknown as StoryTheaterEntry;
const config = {baseUrl:'https://api.tiantoken.com/v1/',model:'gemini-3.8-flash',apiKey:'fixture'};
const group = {id:'g',name:'剧团',members:cast.map(c=>c.id),createdAt:1};
const msg = (id:number,content:string) => ({id,content,type:'text',role:'user',timestamp:id,charId:'p2'} as Message);
const request = (char: typeof cast[number], rows:Message[]) => buildChatRequestPayload({
    char: { ...char, timeAwarenessEnabled:false, scheduleFeatureEnabled:false } as any,
    userProfile:{name:'玩家'} as any, groups:[], emojis:[], categories:[], historyMsgs:rows,contextLimit:30,
    realtimeConfig:{weatherEnabled:false, newsEnabled:false} as any,
});
afterEach(()=>vi.unstubAllGlobals());

describe('个人记忆边界', () => {
    it('保留相反方向的不同理解。未到场的人、平行线和无效附录均不可读全文', () => {
        const {notes,content} = splitExperience(scene, cast);
        expect(content).toBe('剧情全知原文');
        expect(notes).toHaveLength(4);
        const m = {...msg(1,content),charId:'story-theater:scene',metadata:{source:'story_theater',personalNotes:notes,shareExperience:false}};
        expect(notesFor(m,'p0',story).map(n=>n.kind)).toEqual(['亲历','心事']);
        expect(notesFor(m,'p1',story).map(n=>n.kind)).toEqual(['亲历','推测']);
        expect(notesFor(m,'p2',story)).toEqual([]);
        const world = {...story,writesToCharacterMemory:false};
        expect(notesFor(m,'p1',world)).toEqual([]);
        expect(notesFor(m,'p1',world,true)).toHaveLength(2);
        m.metadata.shareExperience=true;
        expect(notesFor(m,'p1',world)).toHaveLength(2);
        expect(splitExperience('正文<memories>P2|亲历|P1|截断',cast)).toMatchObject({content:'正文',notes:[],complete:false});
        expect(splitExperience('正文<memories>P22|心事|-|未知</memories>',cast).notes).toHaveLength(0);
        expect(publicCast([{...cast[0], refinedMemories: '私密内容'} as any])).not.toContain('私密内容');
    });

    it('在模拟 IndexedDB 的应用存取链中跨场景召回，删改和重生成排除旧记录', async () => {
        setCharNameRegistry(cast);
        await DB.saveStoryTheater(story);
        const id = await DB.saveMessage({charId:'story-theater:scene',type:'text',role:'assistant',content:scene,metadata:{source:'story_theater',personalNotes:splitExperience(scene,cast).notes}});
        const a = await personalContext('p0','钥匙');
        const b = await personalContext('p1','钥匙');
        expect(a).toContain('考虑离团');
        expect(a).not.toContain('信任我');
        expect(b).toContain('对林舟');
        expect(b).toContain('周五归还钥匙');
        expect(b).not.toMatch(/全知|离团|标题里/);
        expect(await personalContext('p2','钥匙')).toBe('');
        const chat = await request(cast[1], [{...msg(50,'钥匙'),charId:'p1'}]);
        expect(JSON.stringify(chat.fullMessages)).toContain('周五归还钥匙');
        expect(JSON.stringify(chat.fullMessages)).not.toContain('考虑离团');
        expect(await personalContext('p1','钥匙',{story,excludeId:id})).toBe('');
        await DB.updateMessage(id,'改写');
        expect(await personalContext('p1','钥匙')).toBe('');
        await DB.updateMessageMetadata(id, prev=>({...prev,personalNotes:splitExperience(scene,cast).notes}));
        await DB.deleteMessages([id]);
        expect(await personalContext('p0','钥匙')).toBe('');
    });

    it('群成员加入前的消息、摘要和其他人私聊不可见，点名或顺序发言', async () => {
        await DB.saveGroup({...group,members:['p0','p1']});
        await DB.saveMessage({charId:'p0',role:'assistant',groupId:'g',content:'晚点再说',type:'text'});
        await DB.saveGroup(group);
        await DB.saveMessage({charId:'p1',role:'assistant',groupId:'g',content:'我有钥匙',type:'text'});
        const rows = await DB.getGroupMessages('g');
        expect(rows.map(m=>canReadGroup(m,'p2'))).toEqual([false,true]);
        const context = await personalContext('p2','钥匙',{includeGroups:true});
        expect(context).toContain('我有钥匙');
        expect(context).not.toContain('晚点再说');
        const box = makeGroupTopicBox(group,[rows[0]],'旧约','晚点再说');
        expect(buildGroupTopicContext({...group,topicBoxes:[box]},'p2')).toBe('');
        expect(nextSpeaker(cast, rows)).toBe(cast[2]);
        expect(nextSpeaker(cast,[msg(1,'@林舟 钥匙呢')])).toBe(cast[0]);
        expect(fitTopicBatch(rows,cast as any,'玩家')).toHaveLength(1);
    });

    it('每位成员都从同一份群记录独立筛选，损坏的受众标记不公开', () => {
        const history = [['p0'],['p1'],['p0','p1'],'p2'].map((groupAudience,i) =>
            ({ ...msg(i,'群记录'+i), metadata:{ groupAudience } } as Message));
        const views = cast.map(c => history.filter(m => canReadGroup(m,c.id)).map(m=>m.id));
        expect(views).toEqual([[0,2],[1,2],[]]);
    });

    it('见面跨到聊天时，只提取本人的对白，并尊重隐藏起点', async () => {
        const owner = 'met-before';
        const id = await DB.saveMessage({charId:owner,role:'assistant',type:'text',content:'他低头想了很久。“周末去医院看望老师。”',metadata:{source:'date'}});
        const recall = (key: string, sinceId?:number) => personalContext(key,'周末',{includeDates:true,sinceId});
        expect(await recall(owner)).toContain('周末去医院看望老师');
        expect(await recall(owner)).not.toContain('低头想了很久');
        expect(await recall('not-there')).toBe('');
        expect(await recall(owner,id+1)).toBe('');
        expect(await DB.getRecentMessagesByCharIdAndSource(owner, 'date', 12, 0)).toEqual([]);
    });

    it('170 条长群聊仅归档进入提示词的完整前缀', () => {
        const rows=Array.from({length:170},(_,i)=>msg(i,'长'.repeat(290)+'结尾'+i));
        const batch=fitTopicBatch(rows,[], '玩家');
        expect(batch.length).toBeLessThan(rows.length);
        const prompt=buildGroupTopicPrompt(group,batch,[],'玩家');
        expect(prompt.endsWith(batch.at(-1)!.content)).toBe(true);
        expect(makeGroupTopicBox(group,batch,'a','b').sourceEndMessageId).toBe(batch.length-1);
    });

    it('普通聊天后续轮次仍排除旧镜像、陪伴正文，并保留正常括号和动作标签', async () => {
        const result = await request(cast[2],[
            {...msg(1,'整段旁白'),metadata:{source:'date'},role:'assistant'},
            {...msg(2,'旧版全员镜像'),metadata:{source:'story_theater_memory'},role:'assistant'},
            msg(3,'在吗'),{...msg(4,'在呀'),role:'assistant'},msg(5,'明天呢'),
        ]);
        const body = JSON.stringify(result.fullMessages);
        expect(body).not.toMatch(/整段旁白|旧版全员镜像/);
        expect(body).toContain('当前是手机聊天');
        expect(stripObviousNarration('他低头看了眼手机。\n“我在等你。”','林舟')).toBe('我在等你。');
        for (const s of ['（明天见）','[[SEND_PHOTO]]','他低头看了眼手机。','我在读“风景”','[语音] 你好','<翻译>示例</翻译>']) expect(stripObviousNarration(s,'林舟')).toBe(s);
    });
});

describe('词元 Gemini 3.8 Flash · 实际传输边界（模拟 fetch）', () => {
    const messages = [{role:'system',content:'人设'},{role:'user',content:'问题'},{role:'assistant',content:'上句'},{role:'system',content:'手机聊天'}];
    it('合并纯文本指令、合法收尾，不改原始消息、原生协议、Relay、工具和 3.6', async () => {
        const fetcher = vi.fn(async (..._args:Parameters<typeof fetch>) => Response.json({choices:[{message:{role:'assistant',content:'在呢'},finish_reason:'stop'}]}));
        vi.stubGlobal('fetch',fetcher);
        await completeCharacterChat(config,{messages,stream:false},{maxRetries:0});
        const body = JSON.parse(String(fetcher.mock.calls[0][1]?.body));
        expect(body.model).toBe(config.model);
        expect(body.messages.filter((m:any)=>m.role==='system')).toHaveLength(1);
        expect(body.messages[0].content).toContain('手机聊天');
        expect(body.messages.at(-1).role).toBe('user');
        expect(body).not.toHaveProperty('thinking');
        expect(body).not.toHaveProperty('response_format');
        for (const other of [{...config,baseUrl:'https://api.relayrouter.ai/v1'}, {...config,model:'gemini-3.6-flash'}, {...config,apiFormat:'gemini-native' as const}])
            expect(tokenmarketTurns(other,messages)).toBe(messages);
        const toolTurns=[...messages,{role:'tool',content:'result'}];
        expect(tokenmarketTurns(config,toolTurns)).toBe(toolTurns);
        const signedTurns = [...messages, Object.defineProperty({role:'assistant',content:'回复'}, Symbol('state'), {value: true})];
        expect(tokenmarketTurns(config,signedTurns)).toBe(signedTurns);
        expect(tokenmarketTurns({...config,model:'Gemini3.8flash',baseUrl:config.baseUrl+'/'},messages)).toHaveLength(4);
        expect(tokenmarketTurns({...config,model:'Gemini3.8flash'},messages).at(-1)?.role).toBe('user');
        expect(tokenmarketTurns({...config,baseUrl:'https://api.tiantoken.com.another.example/v1'},messages)).toBe(messages);
        expect(messages[3].role).toBe('system');
    });
    it('群聊沿用已选协议，429 不换站不重发', async () => {
        const fetcher=vi.fn(async (..._args:Parameters<typeof fetch>)=>Response.json({error:{message:'rate limited'}},{status:429}));
        vi.stubGlobal('fetch',fetcher);
        await expect(completeGroupChatWithMcp({api:config,url:'invalid',headers:{},groupId:'g',userName:'玩家',body:{messages:[{role:'user',content:'回应'}]}})).rejects.toThrow(/429/);
        expect(fetcher).toHaveBeenCalledOnce();
        expect(fetcher.mock.calls[0][0]).toBe('https://api.tiantoken.com/v1/chat/completions');
    });
});
