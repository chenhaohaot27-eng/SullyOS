import {it,expect,beforeEach} from 'vitest';
import {DB} from '../db';
import {buildChatRequestPayload} from '../chatRequestPayload';
import {canReadGroup, publicToAll} from '../individualMemory';
import {recordFact, inspectFacts, reviseFact, placeState} from './knowledge';
import {buildGroupHistoryBlock} from '../groupChat/prompts';
const world={id:'studio',name:'画室',memberIds:['A','B','C'],houses:[],timeMode:'real'} as any;
const group={id:'g',name:'画室群',members:['A','B'],createdAt:1};
const send=async(content:string,charId='A',groupId?:string)=> {
    const id=await DB.saveMessage({charId,role:'user',content,type:'text',groupId});
    return (await DB.getMessageById(id))!;
};
const prompt=async(id:string)=>{
    const rows=await DB.getMessagesByCharId(id,true);
    const out=await buildChatRequestPayload({char:{id,name:id,scheduleFeatureEnabled:false,timeAwarenessEnabled:false} as any,
        historyMsgs:rows,groups:await DB.getGroups(),emojis:[],categories:[],contextLimit:10,userProfile:{name:'玩家'} as any,
        realtimeConfig:{weatherEnabled:false,newsEnabled:false} as any});
    return JSON.stringify(out.fullMessages);
};
beforeEach(async()=>{await DB.deleteDB();await DB.saveWorld(world);await DB.saveGroup(group)});

it('02-04 蓝伞、私约、群内提议、迟入群和改期，逐个核对出站请求',async()=>{
    const seen=await send('画室门后有伞','user','g');
    for(const actor of ['A','B']) await recordFact('studio',actor,seen,{kind:'物品',topic:'蓝伞',text:'仍在门后',via:'目击'});
    const date=await send('周五去海边');
    await recordFact('studio','A',date,{kind:'约定',topic:'海边',text:'周五私约',via:'亲历',deadline:'2031-01-03T12:00'});
    const proposed=await send('提议周六','user','g');
    const note={kind:'约定',topic:'海边',text:'周六私约',via:'亲历',deadline:'2031-01-04T12:00'} as const;
    await expect(recordFact('studio','A',proposed,note)).rejects.toThrow();
    expect((await DB.getAllTasks())[0].deadline).toContain('01-03');
    await DB.saveGroup({...group,members:['A','B','C']});
    await expect(recordFact('studio','C',proposed,{kind:'提议',topic:'海边',text:'周六',via:'旁听'})).rejects.toThrow();
    const yes=await send('确定改期');
    await recordFact('studio','A',yes,note);
    await recordFact('studio','A',yes,note);
    const move=await send('已拿走');
    await recordFact('studio','A',move,{kind:'物品',topic:'蓝伞',text:'车里',via:'亲历'});
    expect((await placeState('studio')).find(f=>f.topic==='蓝伞')?.text).toBe('车里');
    await send('现在呢','B');await send('现在呢','C');
    const a=await prompt('A'),b=await prompt('B'),c=await prompt('C');
    expect(a).toContain('周六私约'); expect(a).toContain('车里');
    expect(b).toContain('仍在门后');expect(b).toContain('提议周六');
    expect(b).not.toMatch(/私约|去海边|车里/);
    expect(c).not.toMatch(/门后|私约|提议周六|去海边|车里/);
    expect(await DB.getAllTasks()).toHaveLength(1);
    expect((await DB.getAllTasks())[0].deadline).toContain('01-04');
    await DB.updateMessage(yes.id,'改稿');
    expect(await DB.getAllTasks()).toHaveLength(0);
    expect(await prompt('A')).not.toMatch(/周六私约|周五私约/);
});
it('02-04 改稿、暂时不用和忘记后不再带入，迟到编辑不覆盖，跨人和模拟写入拒绝',async()=>{
    const m=await send('见闻');
    const fact={topic:'画室',kind:'印象',text:'旧印象',via:'推测'} as const;
    await expect(recordFact('studio','B',m,fact)).rejects.toThrow();
    const old=await recordFact('studio','A',m,fact);
    const corrected=await reviseFact(old,{text:'新印象',fixed:true});
    await expect(reviseFact(old,{text:'错误'})).rejects.toThrow();
    expect(await prompt('A')).toContain('新印象');
    const muted=await reviseFact(corrected,{muted:true});
    expect(await prompt('A')).not.toContain('新印象');
    await reviseFact(muted,{forget:true});
    expect(await inspectFacts('studio','A')).toHaveLength(0);
    await DB.saveWorld({...world,timeMode:'sim'});
    await expect(recordFact('studio','A',m,fact)).rejects.toThrow();
});
it('02-04 未知投递名单、超出可见范围的引用不得带给新成员',async()=>{
    const secret=await send('旧秘密','user','g');
    const old={...secret,metadata:undefined};
    expect(canReadGroup(old,'C')).toBe(false);
    expect(publicToAll(old,[])).toBe(false);
    const visible={...old,id:99,content:'新消息',metadata:{groupAudience:['C']},replyTo:{id:secret.id,name:'B',content:secret.content}};
    expect(buildGroupHistoryBlock([visible],[],[]).text).not.toContain('旧秘密');
});