import { beforeEach, it, expect, vi } from 'vitest';
import { DB, openDB } from './db';
import { beginTurn, received, closeTurn, lookupTurn, saveReceived, failedTurn, persistTurnMessage } from './replyJournal';
import { CandidateRoutes, validSample, type Use } from './candidateRoute';
import { fitRequest } from './requestBudget';
import { commitMeeting, sceneFor, scenePrompt } from './meetingSession';
import { classifyReplyError, labels } from './chatReplyIssue';
import { processNewMessages } from './memoryPalace/pipeline';
import { commitExtraction } from './memoryPalace/db';

const mock = vi.hoisted(() => ({ extract: vi.fn(), embed: vi.fn() }));
vi.mock('./memoryPalace/extraction', async importOriginal => ({ ...await importOriginal<object>(), extractMemoriesFromBuffer: mock.extract }));
vi.mock('./memoryPalace/embedding', async importOriginal => ({ ...await importOriginal<object>(), getEmbeddings: mock.embed }));
beforeEach(async () => {
    await DB.deleteDB();
    localStorage.clear();
    mock.extract.mockReset();
    mock.embed.mockReset().mockResolvedValue([[1,2]]);
});

const cfg = { baseUrl: 'https://sample.invalid', apiKey: 'synthetic', model: 'demo', dimensions: 2 };
const sample = (n: number) => Array.from({ length: n }, (_, i) => ({
    id: i + 1, role: 'user', charId: 'A', type: 'text', content: '消息' + i, timestamp: i + 1,
}));

it.each([[600, 1], [600, 2], [900, 2], [600, 0]])('M1 %i 条，第 %i 批失败（0 表示无事实）', async (n, fail) => {
    await DB.importFullData({ messages: sample(n) } as any);
    let i = 0;
    mock.extract.mockImplementation(async () => {
        if (++i === fail) throw new Error('bad batch');
        return { memories: fail ? [{ id: 'n' + i, charId:'A', content: '蓝伞' }] : [],
            crossTimeLinks: [], eventBoxHints: [], corrections: [], unpinIds: [] };
    });
    const out = await processNewMessages([], 'A', '甲', cfg as any, cfg as any);
    expect(mock.extract.mock.calls.map(([rows]) => rows.length)).toEqual(n === 600 ? [250,90] : [250,250,95]);
    expect(out?.stored).toBe(0);
    expect(Number(localStorage.getItem('mp_lastMsgId_A'))).toBe(fail ? 0 : 340);
    expect((await DB.getMessagesByCharId('A',true)).length).toBe(n);
    expect(await DB.getRawStoreData('memory_nodes')).toHaveLength(0);
});

it('M1 向量写失败整批回滚，两个标签只能提交一次', async () => {
    const node = { charId:'A', id:'n1', content:'伞', tags:[], embedded:true } as any;
    const vector = { memoryId:'n1', charId:'A', vector:[1,2], dimensions:2 } as any;
    await expect(commitExtraction([node,node],[vector,vector],0,340)).rejects.toThrow();
    expect(await DB.getRawStoreData('memory_nodes')).toEqual([]);
    expect(await DB.getAssetRaw('mp_hwm_v1_A')).toBeNull();
    const outcomes = await Promise.allSettled([1,2].map(() => commitExtraction([node],[vector],0,340)));
    expect(outcomes.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect((await DB.getAssetRaw('mp_hwm_v1_A')).msgId).toBe(340);
});

it('M1 空结果的迟到提交和错误维度不能推进或回写旧进度', async () => {
    await commitExtraction([], [], 0, 340, 'A');
    await expect(commitExtraction([], [], 0, 10, 'A')).rejects.toThrow();
    await expect(commitExtraction([{ id:'bad', charId:'A' }] as any,
        [{ memoryId:'bad', charId:'A', vector:[1], dimensions:2 }] as any, 340, 401)).rejects.toThrow();
    expect(localStorage.getItem('mp_lastMsgId_A')).toBe('340');
    expect((await DB.getAssetRaw('mp_hwm_v1_A')).msgId).toBe(340);
    expect(await DB.getRawStoreData('memory_nodes')).toHaveLength(0);
});

it('S1 邀请仅新开时绑定，恢复和重写沿用原背景', () => {
    const home = {sceneSeed:'家'}, sea = {sceneSeed:'海边'};
    const saved = {meetingContext:home} as any;
    expect(sceneFor('resume',saved,sea)).toEqual(home);
    expect(sceneFor('new',saved,sea)).toEqual(sea);
    expect(sceneFor('resume',undefined,sea)).toBeNull();
    expect(scenePrompt(sceneFor('resume',saved,sea),'甲')).not.toContain('海边');
    expect(scenePrompt(null,'甲')).toBeUndefined();
});

it('按用途切换。迟到回执、改凭据和撤回不改变已发快照', async () => {
    const ok = {model:'demo',complete:true,text:'OK'};
    const routes = new CandidateRoutes(async k => {
        if(k === 'longInput') throw new Error('400');
        return k === 'stream' ? {...ok, complete:false} : ok;
    });
    const version = routes.edit(cfg);
    expect(await routes.test('chat')).toBe(true);
    expect(await routes.test('longInput')).toBe(false);
    expect(await routes.test('stream')).toBe(false);
    expect(await routes.test('summary')).toBe(false);
    expect(routes.enable('date',version)).toBe(false);
    expect(routes.enable('chat',version)).toBe(true);
    const pinned = routes.resolve('chat',{model:'old'});
    const late = routes.test('chat');
    routes.edit({...cfg, apiKey:'other'});
    expect(await late).toBe(false);
    routes.undo();
    expect(pinned.config.model).toBe('demo');
    expect(routes.resolve('date',{model:'old'}).config.model).toBe('old');
    expect(routes.resolve('chat',{model:'old'}).config.model).toBe('old');
    for (const k of ['vector','tools','image','voice'] as Use[]) expect(validSample(k,ok,cfg.model)).toBe(false);
});

it('请求保护保留本轮 16000 汉字，成对处理工具，超大附件不改原件', () => {
    const content = '文'.repeat(16000);
    const rows = [{role:'system',content:'角色'}, {role:'user',content:'旧'.repeat(2000)},
        {role:'assistant',tool_calls:[{id:'x'}]}, {role:'tool',tool_call_id:'x',content:'result'},
        {role:'user',content}];
    const request = {messages:rows, max_tokens:8000};
    const fitted = fitRequest(request,{bytes:50000});
    expect(fitted.body.messages).toEqual([rows[0],rows[4]]);
    expect(fitted.estimatedTokens).toBeGreaterThan(32000);
    expect(() => fitRequest(request,{context:16000})).toThrow('LOCAL_CONTEXT');
    const image = {role:'user',content:[{type:'image_url', image_url:{url:'data:image/png;base64,'+'a'.repeat(2000)}}]};
    expect(() => fitRequest({messages:[image]},{imageBytes:100})).toThrow('LOCAL_ATTACHMENT');
    expect(image.content[0].image_url.url.length).toBeGreaterThan(2000);
    expect(rows).toHaveLength(5);
});

it('同任务仅生成一次，断流不重发，停止后旧结果不可落库，失败只重试保存', async () => {
    const begin = () => beginTurn('A','chat',0,'private','v1');
    const first = await begin();
    expect(await failedTurn(first,new Error('timeout'))).toBe('PENDING');
    await expect(begin()).rejects.toThrow('PENDING');
    await closeTurn(first,'stopped');
    const turn = await begin();
    await expect(received(first,'旧')).rejects.toThrow('STALE');
    const generate = vi.fn(async () => '新');
    const task = await received(turn, await generate());
    const db = await openDB();
    const stub = vi.spyOn(db,'transaction').mockImplementationOnce(() => {throw new Error('quota')});
    await expect(saveReceived(task)).rejects.toThrow('quota');
    stub.mockRestore();
    expect((await lookupTurn('A','chat'))?.text).toBe('新');
    await Promise.allSettled([saveReceived(task),saveReceived(task)]);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(await DB.getMessagesByCharId('A')).toHaveLength(1);
    expect(await DB.getMessagesByCharId('B')).toHaveLength(0);
    expect((await lookupTurn('A','chat'))?.text).toBeUndefined();
});

it('仅使用固定错误标签', () => {
    for (const [why, expected] of Object.entries({'400 input too long':'CONTEXT','400 invalid':'REQUEST',
        '401':'AUTH','502 download image 403':'EXTERNAL','429':'RATE','insufficient_quota':'QUOTA',
        'timed out':'NETWORK','QuotaExceededError':'STORAGE'})) {
        const code = classifyReplyError(new Error(why+' SYNTHETIC_PRIVATE'), 'REQUEST');
        expect(code).toBe(expected);
        expect(labels[code]).not.toContain('SYNTHETIC_PRIVATE');
    }
});

it('01-06 同编号原稿已修改，迟到回复不覆盖新稿，不能改写请求归属', async () => {
    const id = await DB.saveMessage({charId:'A',role:'user',type:'text',content:'原稿'});
    const t = await beginTurn('A','chat',id,'private','default');
    const arrived = await received(t,'旧回复');
    await DB.updateMessage(id,'新稿');
    await expect(saveReceived(arrived)).rejects.toThrow();
    await expect(saveReceived({...arrived, actor:'B', baseline:0})).rejects.toThrow();
    expect((await DB.getMessagesByCharId('A')).map(m=>m.content)).toEqual(['新稿']);
    expect(await DB.getMessagesByCharId('B')).toHaveLength(0);
});

it('S1 已换到新场次，即使最后一条记录没变也不能补写旧场次', async () => {
    const c = {id:'A',name:'甲',savedDateState:{meetingVersion:'home',timestamp:1}};
    await DB.saveCharacter(c as any);
    const turn = await beginTurn('A','date',0,'home/send','v1');
    const arrived = await received(turn,'旧结果');
    await DB.importFullData({characters:[{...c,savedDateState:{meetingVersion:'sea',timestamp:2}}]} as any);
    await expect(saveReceived(arrived)).rejects.toThrow();
    expect(await DB.getMessagesByCharId('A',true)).toHaveLength(0);
});

it('M1 向量服务失败后重试，完整写入两批和摘要，第三次不重复提取', async () => {
    const messages = sample(600);
    await DB.importFullData({messages:structuredClone(messages)} as any);
    mock.extract.mockImplementation(async rows => ({
        memories:[{id:'n'+rows[0].id, charId:'A', room:'living_room', tags:[], importance:3, mood:'happy',
            createdAt:rows[0].id, content:'伞'+rows[0].id, sourceMessageIds:[rows[0].id]}],
        crossTimeLinks:[], eventBoxHints:[], corrections:[], unpinIds:[],
    }));
    let failVector = true;
    mock.embed.mockImplementation(async texts => {
        if (failVector && texts.includes('伞251')) {
            failVector = false;
            throw new Error('断流');
        }
        return texts.map(()=>new Float32Array([1,0]));
    });
    const run = () => processNewMessages([], 'A', '甲', cfg as any, cfg as any);
    await run();
    expect(failVector).toBe(false);
    expect(await DB.getRawStoreData('memory_nodes')).toHaveLength(0);
    expect(await DB.getAssetRaw('mp_hwm_v1_A')).toBeNull();
    const retry = await run();
    expect(retry?.stored).toBe(2);
    expect(retry?.autoArchive?.fragments.map(f => f.summary).join('')).toContain('伞251');
    expect((await DB.getAssetRaw('mp_hwm_v1_A')).msgId).toBe(340);
    await run();
    expect(mock.extract.mock.calls.map(([rows])=>rows.length)).toEqual([250,90,250,90]);
    expect(await DB.getRawStoreData('memory_nodes')).toHaveLength(2);
    expect(await DB.getRawStoreData('memory_vectors')).toHaveLength(2);
    expect(await DB.getMessagesByCharId('A',true)).toEqual(messages);
});

it('S1 邀请、开场、重写、挂起、恢复和迟到保存用同一份场次校验', async () => {
    const { DatePrompts } = await import('./datePrompts');
    const home = {sceneSeed:'HOME_PRIVATE'}, sea = {sceneSeed:'SEA_PRIVATE'};
    const char = {id:'A', name:'甲', memories:[], savedDateState:{ meetingVersion:'v1', meetingContext:home, timestamp:1 }} as any;
    await DB.saveCharacter(char);
    const opts = { char, userProfile:{name:'测试'} as any, allMsgs:[], emojis:[] };
    const payload = (context:typeof sea|null, variant:'send'|'reroll') => DatePrompts.buildSessionPayload({
        ...opts, userText:'虚构', variant, meetingContext:scenePrompt(context,char.name) });
    const resumed = sceneFor('resume',char.savedDateState,sea);
    const before = JSON.stringify((await payload(resumed,'send')).messages);
    expect(before).toContain(home.sceneSeed);
    expect(before).not.toContain(sea.sceneSeed);
    expect(JSON.stringify(await payload(null,'send'))).not.toContain('_PRIVATE');
    const launch = {kind:'open' as const, version:'v2', opening:'开场', context:sea, expected:char.savedDateState};
    const id = await commitMeeting('A',launch);
    await expect(commitMeeting('A',{...launch,version:'late'})).rejects.toThrow('STALE');
    const current = (await DB.getCharacter('A'))!.savedDateState!;
    const context = sceneFor('resume',current,home);
    expect(JSON.stringify(DatePrompts.buildPeekPayload({...opts,sceneHint:context!}))).toContain(sea.sceneSeed);
    const opening = await beginTurn('A','date',id,'v2/edit','v');
    await saveReceived(await received(opening,'开场重写'),{id,content:'开场'});
    expect((await DB.getMessageById(id))?.metadata.isOpening).toBe(true);
    const u = await commitMeeting('A',{kind:'user',version:'v2',content:'问',after:id});
    const t = await beginTurn('A','date',u,'v2/send','v');
    await saveReceived(await received(t,'答'));
    const answer = (await DB.getRecentMessagesByCharIdAndSource('A','date',1))[0];
    const edit = await beginTurn('A','date',answer.id,'v2/edit','v');
    await saveReceived(await received(edit,'新答'),answer);
    expect((await DB.getMessageById(answer.id))?.content).toBe('新答');
    const prompt=JSON.stringify((await payload(context,'reroll')).messages);
    expect(prompt).toContain(sea.sceneSeed);
    expect(prompt).not.toContain(home.sceneSeed);
    await commitMeeting('A',{kind:'save',state:{...current,sourceMessageId:answer.id,timestamp:Date.now()}});
    await expect(commitMeeting('A',{kind:'save',state:{...char.savedDateState,timestamp:Date.now()}})).rejects.toThrow('STALE');
    await DB.saveCharacter(char);
    expect((await DB.getCharacter('A'))!.savedDateState!.meetingContext).toEqual(sea);
    expect(await DB.getRecentMessagesByCharIdAndSource('A','date',10)).toHaveLength(3);
});

it('01-06 常规落库与补存竞争，停止后禁止解析器写入', async () => {
    const start = () => beginTurn('A','chat',0,'private','v1');
    const old = await received(await start(),'旧');
    const msg = {charId:'A',role:'assistant' as const,type:'text' as const,content:'正文'};
    await closeTurn(old,'stopped');
    await expect(persistTurnMessage(old,msg)).rejects.toThrow('STALE');
    const t = await received(await start(),'正文');
    const result = await Promise.allSettled([persistTurnMessage(t,msg),saveReceived(t)]);
    expect(result.filter(r=>r.status==='fulfilled')).toHaveLength(1);
    const rows = await DB.getMessagesByCharId('A');
    expect(rows.map(m=>m.metadata.localReplyId)).toEqual([t.request]);
});

it('01-06 重写失败保留原稿，补存时同事务替换，其他标签的新编辑可阻止整批替换', async () => {
    const bubble = (content:string) => ({charId:'A',role:'assistant' as const,type:'text' as const,content});
    const first=await DB.saveMessage(bubble('一')),last=await DB.saveMessage(bubble('二'));
    const run=()=>beginTurn('A','chat',last,'private','default',[{id:last},{id:first}]);
    const old=await run();
    await failedTurn(old,new Error('timeout'));
    expect((await DB.getMessagesByCharId('A')).map(m=>m.content)).toEqual(['一','二']);
    await closeTurn(old,'stopped');
    const replacement=await received(await run(),'新版');
    await DB.updateMessage(first,'新编辑');
    await expect(saveReceived(replacement)).rejects.toThrow();
    expect((await DB.getMessagesByCharId('A')).map(m=>m.content)).toEqual(['新编辑','二']);
    await closeTurn(replacement,'stopped');
    const edit=(await DB.getMessageById(first))?.metadata.localEditRevision;
    const ready=await beginTurn('A','chat',last,'private','default',[{id:last},{id:first,edit}]);
    await saveReceived(await received(ready,'终稿'));
    expect((await DB.getMessagesByCharId('A')).map(m=>m.content)).toEqual(['终稿']);
});

it.each(['timeout', 'broken', 'length', 'invalid-item', 'empty'])('M1 真实提取器区分故障和无事实 %s', async kind => {
    await DB.importFullData({ messages: sample(600) } as any);
    const real = await vi.importActual<typeof import('./memoryPalace/extraction')>('./memoryPalace/extraction');
    mock.extract.mockImplementation(real.extractMemoriesFromBuffer);
    const api = vi.spyOn(await import('./safeApi'), 'safeFetchJson');
    let batch = 0;
    api.mockImplementation(async () => {
        const issue = ++batch === 2 ? kind : 'empty';
        if (issue === 'timeout') throw new Error('timeout');
        const content = issue === 'broken' ? '[{"content":"伞","room":"living_room"},' :
            issue === 'invalid-item' ? '[{}]' : '[]';
        return { choices: [{ finish_reason: issue === 'length' ? 'length' : 'stop', message: { content } }] };
    });
    try {
        const out = await processNewMessages([], 'A', '甲', cfg as any, cfg as any);
        expect(out?.batches.map(b => b.ok)).toEqual([true, kind === 'empty']);
        expect((await DB.getAssetRaw('mp_hwm_v1_A'))?.msgId ?? 0).toBe(kind === 'empty' ? 340 : 0);
        expect(await DB.getRawStoreData('memory_nodes')).toHaveLength(0);
        expect(await DB.getMessagesByCharId('A', true)).toHaveLength(600);
    } finally {
        api.mockRestore();
    }
});

it('M1 真实提取成功后若向量失败，旧便利贴不被提前摘除，重试成功后才摘除', async () => {
    const pin = { id:'old', confirmed:true, charId:'A', room:'living_room', content:'蓝伞', tags:[], createdAt:1, pinnedUntil:Date.now()+90000 };
    const messages = sample(600);
    for (const id of [1,251]) messages[id-1].content='收回蓝伞'+id;
    await DB.importFullData({ messages, memoryNodes:[pin] } as any);
    const real = await vi.importActual<typeof import('./memoryPalace/extraction')>('./memoryPalace/extraction');
    mock.extract.mockImplementation(real.extractMemoriesFromBuffer);
    const api = vi.spyOn(await import('./safeApi'), 'safeFetchJson');
    let calls = 0;
    api.mockImplementation(async () => {
        const id = ++calls % 2 ? 1 : 251;
        const content = JSON.stringify([{content:'收回蓝伞'+id, room:'living_room', sourceMessageIds:[id]}, {unpin:'P0'}]);
        return { choices:[{ finish_reason:'stop', message:{content} }] };
    });
    const run = () => processNewMessages([], 'A', '甲', cfg as any, cfg as any);
    try {
        mock.embed.mockImplementation(async texts => {
            if (texts.some((t:string) => t.includes('收回蓝伞'))) throw new Error('timeout');
            return texts.map(() => new Float32Array([1,0]));
        });
        await run();
        expect(await DB.getAssetRaw('mp_hwm_v1_A')).toBeNull();
        const readPin = async () => (await DB.getRawStoreData('memory_nodes')).find(n => n.id === 'old');
        expect((await readPin()).pinnedUntil).toBe(pin.pinnedUntil);
        mock.embed.mockImplementation(async texts => texts.map(() => new Float32Array([1,0])));
        expect((await run())?.stored).toBe(2);
        expect((await readPin()).pinnedUntil).toBeNull();
    } finally {
        api.mockRestore();
    }
});

it('M1 迟到的摘除不能恢复已删记忆、改写新内容或摘除重新置顶的记录', async () => {
    const { MemoryNodeDB } = await import('./memoryPalace/db');
    const old = { id:'pin', charId:'A', content:'蓝伞', tags:[], pinnedUntil:Date.now()+3000 } as any;
    for (const updated of [{...old, content:'新稿'}, {...old, pinnedUntil:old.pinnedUntil+60_000}]) {
        await MemoryNodeDB.save(updated);
        await MemoryNodeDB.unpinIfUnchanged(old);
        expect(await MemoryNodeDB.getById(old.id)).toEqual(updated);
    }
    await MemoryNodeDB.delete(old.id);
    await MemoryNodeDB.unpinIfUnchanged(old);
    expect(await DB.getRawStoreData('memory_nodes')).toHaveLength(0);
});

it('02-01 旧进度85接续，第二段写入失败，重开只补未达阈值的末段', async () => {
    await DB.importFullData({messages:sample(600)} as any);
    await commitExtraction([], [], 0, 85, 'A');
    const run = () => processNewMessages([], 'A','甲',cfg as any,cfg as any,'',false,undefined,
        {waterline:{preset:'online', strategy:'continuous'}});
    const calls:number[][]=[];
    mock.extract.mockImplementation(async rows => {
        calls.push([rows[0].id,rows.at(-1).id]);
        return {memories:[{id:'n'+rows[0].id,charId:'A',content:'蓝伞'+rows[0].id,room:'living_room',
            tags:[],createdAt:100,sourceMessageIds:[rows[0].id]}],crossTimeLinks:[],eventBoxHints:[],corrections:[],unpinIds:[]};
    });
    let fail=true;
    mock.embed.mockImplementation(async texts => {
        if (fail && texts.includes('蓝伞336')) throw Error('offline');
        return texts.map(()=>new Float32Array([1,0]));
    });
    const first=await run();
    expect(first?.batches.map(b=>b.ok)).toEqual([true,false]);
    expect((await DB.getAssetRaw('mp_hwm_v1_A')).msgId).toBe(335);
    expect(first?.autoArchive?.hideBeforeMessageId).toBe(335);
    localStorage.clear();
    fail=false;
    expect((await run())?.stored).toBe(1);
    await run();
    expect(calls).toEqual([[86,335],[336,400],[336,400]]);
    expect((await DB.getAssetRaw('mp_hwm_v1_A')).msgId).toBe(400);
    expect(await DB.getRawStoreData('memory_nodes')).toHaveLength(2);
    expect(await DB.getMessagesByCharId('A',true)).toEqual(sample(600));
});

it('02-01 整理期间原消息被改写，无事实也不能越过已变更原文',async()=>{
    await DB.importFullData({messages:sample(600)} as any);
    mock.extract.mockImplementation(async rows=>{
        if(rows[0].id===1) await DB.updateMessage(10,'改稿');
        return {memories:[],crossTimeLinks:[],eventBoxHints:[],corrections:[],unpinIds:[]};
    });
    await processNewMessages([], 'A','甲',cfg as any,cfg as any);
    expect(await DB.getAssetRaw('mp_hwm_v1_A')).toBeNull();
    expect((await DB.getMessageById(10))?.content).toBe('改稿');
});
it('02-01 连续模式三批中间提取失败，空事实也有进度，重启后只补剩余两批',async()=>{
    await DB.importFullData({messages:sample(900)} as any);
    const calls:number[][]=[];
    mock.extract.mockImplementation(async rows=>{
        calls.push([rows[0].id,rows.at(-1).id]);
        if(calls.length===2)throw Error('interrupted');
        return {memories:[],crossTimeLinks:[],eventBoxHints:[],corrections:[],unpinIds:[]};
    });
    const run=()=>processNewMessages([],'A','甲',cfg as any,cfg as any,'',false,undefined,
        {waterline:{preset:'online',strategy:'continuous'}});
    expect((await run())?.batches.map(b=>b.ok)).toEqual([true,false]);
    expect((await DB.getAssetRaw('mp_hwm_v1_A')).msgId).toBe(250);
    localStorage.clear();
    await run();
    await run();
    expect(calls).toEqual([[1,250],[251,500],[251,500],[501,700]]);
    expect((await DB.getAssetRaw('mp_hwm_v1_A')).msgId).toBe(700);
    expect(mock.embed).not.toHaveBeenCalled();
});
