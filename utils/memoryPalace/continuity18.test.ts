import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import type {Message} from '../../types';
import {DB} from '../db';
import * as safe from '../safeApi';
import {commitExtraction,EventBoxDB,MemoryNodeDB,MemoryVectorDB} from './db';
import {maybeCompressEventBoxes,compressAllEligibleBoxes} from './eventBoxCompression';
import * as embedding from './embedding';
import {parseMemoryNodesFromBuffer,extractMemoriesFromBuffer} from './extraction';
import {injectMemoryPalace,processNewMessages,splitMemoryTurns} from './pipeline';
import {expandAndFormat} from './formatter';
import {getLatestRecallReceipt} from './recallReceipts';
import {eligible,retainedState,sequenceState,verifiedNodes} from './evidence';
import {rankLocal} from './vectorSearch';
import {fitRequest,saveWindow,requestLimits} from '../requestBudget';
import {recordFact,knownContext,reviseFact} from '../livingWorld/knowledge';
import {completeChat} from '../chatCompletionClient';

const cfg={baseUrl:'https://isolated.invalid',model:'demo',apiKey:'fixture',dimensions:2};
const msg=(id:number,content:string,role:Message['role']='user'):Message=>({
    id,content,role,timestamp:100+id,charId:'a',type:'text'
});
const fact=(m:Message)=>parseMemoryNodesFromBuffer([{content:'臆造内容',room:'study',sourceMessageIds:[m.id]}],'a',[m],'')[0];
const hit=(node:any)=>({node,similarity:1,bm25Score:1,roomScore:1,finalScore:1});
const response=(obj:any)=>({choices:[{message:{content:JSON.stringify(obj)},finish_reason:'stop'}]});
beforeEach(async()=>{localStorage.clear();await DB.deleteDB();});
afterEach(()=>{vi.restoreAllMocks();vi.unstubAllGlobals();});

it('重复寒暄不请求模型，保留长输入末尾的新约定，空批只提交一次',async()=>{
    const call=vi.spyOn(safe,'safeFetchJson');
    const rows=Array.from({length:60},(_,i)=>msg(i+1,'吃了吗？'));
    await DB.importFullData({messages:rows} as any);
    const opts={waterline:{preset:'custom',strategy:'continuous',hotZoneSize:20,bufferThreshold:10}} as const;
    const run=()=>processNewMessages([], 'a','甲',cfg,cfg,'我',false,undefined,opts);
    expect((await run())?.stored).toBe(0);
    expect((await DB.getAssetRaw('mp_hwm_v1_a')).msgId).toBe(40);
    await run();
    expect(call).not.toHaveBeenCalled();
    const long=msg(99,'吃了吗？'+'不重要的天气。'.repeat(1800)+'周六约好在画室见。');
    call.mockResolvedValueOnce(response([{content:'捏造',quote:'周六约好在画室见',room:'study',sourceMessageIds:[99]}]));
    const out=await extractMemoriesFromBuffer([long],'a','甲',cfg);
    expect(String(call.mock.calls[0][1]?.body)).toContain('周六约好在画室见');
    expect(out.memories[0].content).toBe('周六约好在画室见。');
    expect(splitMemoryTurns([long,msg(100,'甲'.repeat(25000))]).flat().map(m=>m.content)).toEqual([long.content,'甲'.repeat(25000)]);
});

it('有来源才改变偏好和状态，暂停中的剧情不按现实时间自行康复',()=>{
    const rows=[msg(1,'我喜欢咖啡'),msg(2,'我现在改喝茶'),msg(3,'手臂受伤')];
    expect(sequenceState('a',rows)).not.toContain('咖啡');
    expect(sequenceState('a',rows)).toContain('最后已知');
    expect(sequenceState('a',rows)).not.toContain('康复');
    rows.push(msg(4,'手臂恢复中'));
    expect(sequenceState('a',rows)).not.toContain('受伤');
    rows.push(msg(5,'手臂康复'));
    expect(sequenceState('a',rows)).not.toContain('恢复中');
    const story={...rows[0],charId:'story-theater:x',metadata:{source:'story_theater',personalNotes:[{owner:'a',kind:'亲历',text:'手臂受伤'}]}};
    expect(sequenceState('a',[story],'x')).toContain('受伤');
    expect(sequenceState('a',[story],'y')).toBe('');
    expect(sequenceState('b',[story],'x')).toBe('');
});
it('深谈、低落、冷战和修复分别投影，回退不保留后续关系',()=>{
    const rows=[msg(1,'这次深谈后我信任你'),msg(2,'我今天心烦'),msg(3,'我们还在冷战')];
    const repaired=[...rows,msg(4,'我们已经和好'),...Array.from({length:5},(_,i)=>msg(i+5,'早安'))];
    expect(sequenceState('a',repaired)).toContain('信任你');
    expect(sequenceState('a',repaired)).toContain('和好');
    expect(sequenceState('a',repaired)).not.toMatch(/心烦|冷战|占有|好感度/);
    expect(sequenceState('a',rows)).toContain('冷战');
    expect(sequenceState('a',rows.slice(0,1))).not.toMatch(/和好|冷战/);
});
it('分人可见、约定改期、锁定更正和遗忘在最终模拟请求中同步',async()=>{
    await DB.saveWorld({id:'w',timeMode:'real',memberIds:['a','b']} as any);
    const m=msg(1,'已确认');await DB.importFullData({messages:[m]} as any);
    const f=await recordFact('w','a',m,{kind:'约定',topic:'画室',via:'亲历',text:'周五',deadline:'2031-01-03T12:00'});
    const changed=await reviseFact(f,{text:'周六确定',fixed:true});
    const api=vi.fn(async()=>new Response(JSON.stringify(response('好')),{headers:{'content-type':'application/json'}}));
    vi.stubGlobal('fetch',api);
    for (const id of ['a','b']) await completeChat(cfg,{messages:[{role:'system',content:await knownContext(id,[])},{role:'user',content:'约定'}]});
    expect(JSON.stringify(api.mock.calls[0])).toContain('周六确定');
    expect(JSON.stringify(api.mock.calls[1])).not.toContain('周六确定');
    await reviseFact(changed,{forget:true});
    expect(await knownContext('a',[])).not.toContain('周六确定');
});
it('十次自述、猜想、缺引用、无关引用及旧摘要不能成为共同前史',async()=>{
    const fake='以前一起在雪山看海';
    for(let id=1;id<=10;id++)expect(fact(msg(id,fake,'assistant'))).toBeUndefined();
    expect(fact(msg(11,'我梦见'+fake))).toBeUndefined();
    expect(fact(msg(12,'你记得吗？'))).toBeUndefined();
    const m=msg(20,'我们周末见');const node=fact(m);
    expect(node.content).toEqual(m.content);
    expect(eligible({...node,sourceScope:'batch',evidence:undefined})).toBeFalsy();
    expect(eligible({...node,origin:'digestion',evidence:undefined})).toBeFalsy();
    await DB.importFullData({messages:[m]} as any);
    const forged={...node,content:fake,isBoxSummary:true};
    expect(await expandAndFormat([hit(forged)],'a',[],undefined,5,[forged])).not.toContain(fake);
});
it('同源改述不重复讲述，主动追问保留原话，编辑后旧向量和旧摘要不能回流',async()=>{
    const m=msg(7,'上次在海边捡到蓝贝壳。');const node=fact(m);
    await DB.importFullData({messages:[m]} as any);
    const read=(n= node,ask=false)=>expandAndFormat([hit(n)],'a',[],undefined,5,[node,n],ask);
    await read();
    expect(getLatestRecallReceipt('a')?.ids).toContain(node.id);
    const alias={...node,id:'alias',content:'蓝色贝壳来自海岸'};
    expect(await read(alias)).toContain('勿主动复述');
    expect(await read(alias,true)).toContain(m.content);
    const replies=[msg(8,'那次在海边捡到了蓝贝壳呢','assistant')];
    expect(await expandAndFormat([hit(alias)],'a',[],undefined,5,[alias],false,replies)).toBe('');
    expect(await expandAndFormat([hit(alias)],'a',[],undefined,5,[alias],true,replies)).toContain(m.content);
    await DB.updateMessage(m.id,'已被玩家撤回');
    expect(await verifiedNodes([node,alias],'a')).toEqual([]);
    expect(await read()).not.toContain('蓝贝壳');
});

it('电话与主动消息使用同一角色的最新更正，模板不携带他人私约或旧召回',async()=>{
    const {prepareCallContext}=await import('./callPostFlow');
    const {buildFirePack}=await import('../activeMsgClient');
    const {ContextBuilder}=await import('../context');
    const {ChatPrompts}=await import('../chatPrompts');
    const user={name:'玩家'} as any;
    await DB.saveWorld({id:'w',timeMode:'real',memberIds:['a','b']} as any);
    for (const [id,owner] of ['a','b'].entries()) {
        const key=await DB.saveMessage({charId:owner,role:'user',type:'text',content:'确认本次安排'});
        const m=await DB.getMessageById(key);
        await recordFact('w',owner,m!,{kind:'信任',topic:'深谈',via:'亲历',text:'private-'+owner});
    }
    const sent:string[]=[];
    vi.stubGlobal('fetch',async(_url:string,opt:any)=>{
        sent.push(opt.body);
        return new Response(JSON.stringify(response('收到')),{headers:{'content-type':'application/json'}});
    });
    for(const id of ['a','b']){
        const actor={id,name:'角色'+id,memories:[],memoryPalaceInjection:'stale',roomPlatesInjection:'stale',
            scheduleFeatureEnabled:false,timeAwarenessEnabled:false} as any;
        const {rows,known,profile}=await prepareCallContext(actor,'我们的安排',user.name,'turn');
        const {apiMessages}=ChatPrompts.buildMessageHistory(rows,30,actor,user,[]);
        await completeChat(cfg,{messages:[{role:'system',content:ContextBuilder.buildCoreContext(profile,user,true)+known},
            ...apiMessages,{role:'user',content:'我们的安排'}]});
        const pack=await buildFirePack(actor,user,[],undefined,{all:[],categories:[]});
        const outgoing=[sent.at(-1)!,pack.template];
        for (const value of outgoing) {
            expect(value).toContain('private-'+id);
            expect(value).not.toContain('private-'+(id==='a'?'b':'a'));
            expect(value).not.toContain('stale');
        }
        expect(actor.memoryPalaceInjection).toBe('stale');
    }
});

it('同一次模拟互动的主回复、辅助、提取、向量与重排计数，缺失 usage 单独显示',async()=>{
    const {summarizeUsage}=await import('../apiCallLog');
    const {rerankDocuments}=await import('./rerank');
    const interactionId='cost-18';
    const config={...cfg,interactionId};
    const calls:string[]=[];
    vi.stubGlobal('fetch',async(url:string,opt:any)=>{
        const body=JSON.parse(opt.body);
        expect(body).not.toHaveProperty('interactionId');
        calls.push(url.split('/').pop()!);
        const value=url.endsWith('rerank') ? {results:[{index:0,relevance_score:1}]} :
            url.endsWith('embeddings') ? {data:[{index:0,embedding:[0,1]}],usage:{prompt_tokens:6,total_tokens:6}} :
            {...response([{content:'新约定',sourceMessageIds:[1],room:'study'}]),
                usage:{prompt_tokens:30,completion_tokens:10,total_tokens:40}};
        return new Response(JSON.stringify(value),{headers:{'content-type':'application/json'}});
    });
    for (const purpose of ['主回复','情绪评估','视频动作排练']) await completeChat(config,
        {messages:[{role:'user',content:'画室'}]},{meta:{purpose,interactionId}});
    const data=await extractMemoriesFromBuffer([msg(1,'周六约好画室见')],'a','甲',config);
    expect(data.memories.length).toBe(1);
    await embedding.getEmbeddings(['画室'],config);
    await rerankDocuments(config,'画室',['周六约好画室见'],1);
    expect(calls).toHaveLength(6);
    await vi.waitFor(async()=>{
        const entries=(await DB.getApiCallLog()).filter(r=>r.interactionId===interactionId);
        expect(summarizeUsage(entries)).toEqual({calls:6,total:166,input:126,output:40,unknown:1,failed:0});
    });
});

it('语音转写和原文使用同一证据，提问不更新状态，缺编号的提取不算成功',async()=>{
    const voice={...msg(101,'blob:synthetic'),type:'voice',metadata:{transcript:'我们约好明天下午见'}} as Message;
    await DB.importFullData({messages:[voice]} as any);
    const n=fact(voice);
    expect(n.content).toBe('我们约好明天下午见');
    expect(await verifiedNodes([n],'a')).toHaveLength(1);
    expect(sequenceState('a',[voice,msg(102,'你已经康复了吗？')])).not.toContain('康复');
    await DB.updateMessageMetadata(101,m=>({...m,transcript:'取消约定'}));
    expect(await verifiedNodes([n],'a')).toHaveLength(0);
    vi.spyOn(safe,'safeFetchJson').mockResolvedValue(response([{content:'画室',room:'study'}]));
    await expect(extractMemoriesFromBuffer([msg(1,'周六约好画室见')],'a','甲',cfg)).rejects.toThrow('保留原文');
});
it('已采用剧情允许当下进展，回忆性补写只有玩家核实后才可作证',async()=>{
    const {notesFor}=await import('../individualMemory');
    const story={id:'x',characterIds:['a'],writesToCharacterMemory:true} as any;
    const row={...msg(4,'现在交谈','assistant'),charId:'story-theater:x',metadata:{source:'story_theater',
        personalNotes:['当年我们已经和好','现在我们还在冷战'].map(text=>({owner:'a',kind:'亲历',text}))}};
    expect(notesFor(row,'a',story).map(n=>n.text)).toEqual(['现在我们还在冷战']);
    expect(notesFor(row,'a',story,true,true)).toHaveLength(2);
    expect(notesFor({...row,metadata:{...row.metadata,notesConfirmed:true}},'a',story)).toHaveLength(2);
});
it('后一次请求先返回时，旧门牌和旧召回不得回填',async()=>{
    const actor={id:'a',memoryPalaceEnabled:true,embeddingConfig:cfg,memoryPalaceInjection:'上次',roomPlatesInjection:'旧内容'};
    let release!:()=>void;
    const waiting=new Promise<void>(resolve=>{release=resolve});
    const plates=await import('./roomPlates');
    const first=vi.spyOn(plates,'buildRoomPlatesInjection').mockImplementationOnce(async()=>{await waiting;return '过期'})
        .mockResolvedValue('最新');
    const old=injectMemoryPalace(actor,[],undefined,'玩家');
    await vi.waitFor(()=>expect(first).toHaveBeenCalledTimes(1));
    await injectMemoryPalace(actor,[],undefined,'玩家');
    release();await old;
    expect(actor.roomPlatesInjection).toBe('最新');
    expect(actor.memoryPalaceInjection).toBe('');
});

it('长期信任与偏好跨窗口保留，纠正和来源失效后禁止旧状态补位',async()=>{
    const rows=[msg(1,'我信任你'),msg(2,'我喜欢咖啡'),msg(3,'我改喝茶'),msg(4,'我心烦')];
    const nodes=rows.map(fact);
    await DB.importFullData({messages:rows} as any);
    const later=Array.from({length:90},(_,i)=>msg(10+i,'早'));
    const state=await retainedState('a',nodes,later);
    expect(state).toContain('我信任你');
    expect(state).toContain('我改喝茶');
    expect(state).not.toMatch(/心烦|咖啡/);
    expect(await retainedState('a',nodes,[...later,msg(101,'我改喝果汁')])).not.toContain('茶');
    await DB.updateMessage(3,'如果我改喝茶');
    expect(await retainedState('a',nodes,later)).not.toMatch(/咖啡|茶/);
    expect(await retainedState('b',nodes,later)).toBe('');
    expect(await retainedState('a',nodes,later,10)).toBe('');
});

it('门牌复用原话且不再调用模型，同文不累加，旧偏好不得重复注入',async()=>{
    const {updatePlateFromBoxSummary,buildRoomPlatesInjection}=await import('./roomPlates');
    const {RoomPlateDB}=await import('./db');
    const rows=[msg(21,'我喜欢咖啡'),msg(22,'我改喝茶')];
    await DB.importFullData({messages:[...rows]} as any);
    const leaves=rows.map(fact);
    const api=vi.spyOn(safe,'safeFetchJson');
    await updatePlateFromBoxSummary('a','study',leaves);
    await updatePlateFromBoxSummary('a','study',leaves);
    expect(api).not.toHaveBeenCalled();
    expect((await RoomPlateDB.getByCharId('a')).flatMap(p=>p.entries.map(e=>e.sourceCount))).toEqual([1,1]);
    const context=await buildRoomPlatesInjection('a','玩家',leaves)+await retainedState('a',leaves,[]);
    expect(context).not.toContain('咖啡');
    expect(context.match(/我改喝茶/g)).toHaveLength(1);
});

async function seedBox() {
    const messages=[1,2,3,4].map(i=>msg(i,'画室约定第'+i+'天'));
    await DB.importFullData({messages:[...messages]} as any);
    const nodes=messages.map(m=>({...fact(m),embedded:true,eventBoxId:'b'}));
    await commitExtraction(nodes,nodes.map(n=>({memoryId:n.id,charId:'a',dimensions:2,model:'demo',vector:[1,0]})),0,4,'a',{sources:messages});
    await EventBoxDB.save({id:'b',charId:'a',name:'画室',tags:[],summaryNodeId:null,liveMemoryIds:nodes.map(n=>n.id),
        archivedMemoryIds:[],compressionCount:0,createdAt:10,updatedAt:10,lastCompressedAt:null} as any);
    return nodes;
}
const compress=()=>maybeCompressEventBoxes(['b'],cfg,cfg,'甲');
it('向量失败保留原文和待补草稿，模拟重开及双请求只补写一次，摘要不补造历史',async()=>{
    await seedBox();
    const summary=vi.spyOn(safe,'safeFetchJson').mockResolvedValue(response({content:'臆造前史',room:'study'}));
    const embed=vi.spyOn(embedding,'getEmbeddings').mockRejectedValueOnce(Error('offline'))
        .mockResolvedValue([new Float32Array([0,1])]);
    expect((await compress()).compressed).toBe(0);
    expect((await EventBoxDB.getById('b'))?.pendingCompression?.summary?.content).toBe('臆造前史');
    expect((await MemoryNodeDB.getByCharId('a')).every(n=>!n.archived)).toBe(true);
    localStorage.clear();
    await Promise.all([processNewMessages([],'a','甲',cfg,cfg),compress()]);
    const box=await EventBoxDB.getById('b');
    expect(box?.compressionCount).toBe(1);
    expect(box?.pendingCompression).toBeUndefined();
    expect((await MemoryVectorDB.getByMemoryId(box!.summaryNodeId!))?.vector.length).toBe(2);
    const nodes=await MemoryNodeDB.getByCharId('a');
    expect(nodes).toHaveLength(5);
    const active=nodes.filter(n=>!n.archived);
    expect(active).toHaveLength(1);
    const text=await expandAndFormat([hit(active[0])],'a',[],undefined,5,nodes);
    expect(text).toContain('画室约定第4天');
    expect(text).not.toContain('臆造前史');
    const count=embed.mock.calls.length;
    expect(count).toBe(2); // initial failure plus one successful compensation
    await compress();
    expect(embed).toHaveBeenCalledTimes(count);
    expect(summary).toHaveBeenCalledTimes(1);
    const first=nodes.find(n=>n.archived)!;
    await MemoryNodeDB.save({...first,confirmed:true,evidence:undefined,content:'玩家已改约到周末'});
    const corrected=await expandAndFormat([hit(active[0])],'a',[],undefined,5,nodes,true);
    expect(corrected).toContain('玩家已改约到周末');
    expect(corrected).not.toContain(first.content);
});
it('未知摘要结果不自动重发，显式重试时原文被改写则整盒拒绝提交',async()=>{
    await seedBox();
    const api=vi.spyOn(safe,'safeFetchJson').mockRejectedValueOnce(Error('中断')).mockResolvedValue(response({content:'约定',room:'attic'}));
    await compress(); await compress();
    expect(api).toHaveBeenCalledTimes(1);
    vi.spyOn(embedding,'getEmbeddings').mockImplementationOnce(async()=>{
        await DB.updateMessage(2,'修改');
        return [new Float32Array([0,1])];
    });
    await compressAllEligibleBoxes('a',cfg,cfg,'甲');
    expect(api).toHaveBeenCalledTimes(2);
    expect((await EventBoxDB.getById('b'))?.liveMemoryIds).toHaveLength(4);
    expect((await MemoryNodeDB.getByCharId('a')).some(n=>n.archived)).toBe(false);
});
it('多模态只略去历史重复图；按接口与模型预留输出，必要输入超限不发请求',async()=>{
    const image={type:'image_url',image_url:{url:'data:image/png;base64,'+'a'.repeat(8000)}};
    const messages=[{role:'user',content:[image]},{role:'assistant',content:'收到'},{role:'user',content:[image]}];
    const fit=fitRequest({messages,max_tokens:1000},{context:8192});
    expect(fit.serialized.split('base64')).toHaveLength(2);
    expect(messages[0].content).toEqual([image]);
    saveWindow(cfg.baseUrl,cfg.model,'4096');
    expect(requestLimits(cfg.baseUrl,'other').context).not.toBe(4096);
    const fetch=vi.fn();vi.stubGlobal('fetch',fetch);
    await expect(completeChat(cfg,{messages,max_tokens:3000})).rejects.toThrow('LOCAL_CONTEXT');
    expect(fetch).not.toHaveBeenCalled();
});
it('分页向量多查询与逐条精确排序一致，跳过已归档节点；结果未知不重放',async()=>{
    const nodes=Array.from({length:300},(_,i)=>({...fact(msg(i+1,'编号'+i)),embedded:true,archived:i===299}));
    await commitExtraction(nodes,nodes.map((n,i)=>({memoryId:n.id,charId:'a',dimensions:2,model:'demo',vector:[i,300-i]})),0,300,'a');
    const full=vi.spyOn(MemoryVectorDB,'getAllByCharId');
    const top=await rankLocal([new Float32Array([1,0]),new Float32Array([0,1])],nodes,0,3);
    expect(top.map(r=>r[0].node.id)).toEqual([nodes[298].id,nodes[0].id]);
    expect(full).not.toHaveBeenCalled();
    const fetch=vi.fn().mockRejectedValue(new TypeError('unknown'));
    vi.stubGlobal('fetch',fetch);
    await expect(embedding.getEmbeddings(['画室'],cfg)).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(1);
});
