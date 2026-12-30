import {beforeEach, expect, it} from 'vitest';
import {DB} from './db';
import {createStoryTheaterDraft} from './storyTheater';
import {personalRecords} from './individualMemory';
import {acceptLayer, actorState, changeState, forkStory, reviseLayer, sealArchive, splitChanges, storyState, transferArchives} from './storyContinuity';
import {resolveStoryTheaterGroupKey} from '../components/character/CharacterGroupFilter';
import type {StoryTheaterEntry} from '../types';

const cast=[{id:'a',name:'甲',groupId:'new'},{id:'b',name:'乙',groupId:'new'}];
const main={...createStoryTheaterDraft(),id:'main',characterIds:['a','b'],characterGroupId:'old',
    writesToCharacterMemory:false,carryCharacterMemory:false,groupFrozen:true};
const read=(e:StoryTheaterEntry)=>DB.getMessagesByCharId('story-theater:'+e.id,true);
const notes=[{owner:'a',kind:'目击' as const,text:'看到蓝伞在门厅'}];
beforeEach(async()=>{
    await DB.deleteDB();
    await DB.saveStoryTheater(main);
    await acceptLayer(main,[],'门厅',{personalNotes:notes});
});
it('02-05 两个支线保留分组、锁定来源与单向印象，退回和重开不污染原线',async()=>{
    await changeState(main,await read(main),{owner:'a',item:'蓝伞',value:'门后',locked:true});
    const rows=await read(main);
    const left=await forkStory(main,rows,'左线',rows[0].id);
    const right=await forkStory(main,rows,'右线',rows[0].id);
    expect(resolveStoryTheaterGroupKey(left,cast as any,[{id:'old'},{id:'new'}] as any)).toBe('old');
    await changeState(left,await read(left),{owner:'a',peer:'b',value:'可靠'});
    expect(actorState(left,await read(left),'a',cast,500)).toContain('对乙的印象');
    expect(actorState(left,await read(left),'b',cast,500)).toBe('');
    expect(actorState(right,await read(right),'a',cast,500)).not.toContain('可靠');
    const before=await read(left);
    const {body,changes}=splitChanges('新正文<world_changes>[{"owner":"P1","item":"蓝伞","value":"车里"}]</world_changes>',cast,notes,left,before);
    expect(body).toBe('新正文');
    await acceptLayer(left,before,body,{storyChanges:changes});
    await expect(acceptLayer(left,before,'晚到',{})).rejects.toThrow();
    const reopened=(await DB.getStoryTheaters()).find(e=>e.id===left.id)!;
    const live=await read(reopened);
    expect(storyState(reopened,live).events.at(-1)).toMatchObject({source:live[1].id,review:'与锁定项冲突'});
    expect(actorState(left,live,'a',cast,500)).toContain('门后');
    await changeState(left,live);
    await changeState(left,await read(left));
    expect(actorState(left,await read(left),'a',cast,500)).not.toContain('可靠');
    expect(await read(main)).toEqual(rows);
    expect(splitChanges('保留<world_changes>{',cast,notes,left,rows)).toMatchObject({body:'保留',changes:[{review:expect.any(String)}]});
});
it('02-05 两份转入中断后只补缺口，纪念和他人视角不进日常，改写后旧记录失效',async()=>{
    let story: StoryTheaterEntry=main;
    for(let i=0;i<2;i++) {
        if(i) await acceptLayer(story,await read(story),'车里',{personalNotes:[{owner:'a',kind:'推测',text:'也许在车里'}]});
        const last=(await read(story)).at(-1)!;
        story=await sealArchive(story,[last],{id:'box'+i,fromMessageId:last.id,toMessageId:last.id,messageCount:1,strategy:'summary',summary:'摘要',createdAt:1});
    }
    const copy=await forkStory(story,await read(story),'纪念');
    await transferArchives(copy,await read(copy),copy.archives.map(a=>a.id),'a','2024-01-01','keepsake');
    expect(await personalRecords('a','蓝伞')).toHaveLength(0);
    const run=async (interrupt?:()=>void)=>transferArchives(story,await read(story),['box0','box1'],'a','2024-01-01','daily',interrupt);
    await expect(run(()=>{throw Error('断开')})).rejects.toThrow('断开');
    expect(await run()).toBe(1);
    expect(await run()).toBe(0);
    const daily=await personalRecords('a','蓝伞 车里');
    expect(daily).toHaveLength(2);
    expect(daily.map(r=>r.line).join('')).toContain('推测');
    expect(await personalRecords('b','蓝伞')).toHaveLength(0);
    await DB.updateMessage(story.archives[0].fromMessageId,'已更正');
    expect(await personalRecords('a','车里')).toHaveLength(1);
});
it('02-05 整理期间原文变化，正文标记与事件盒一起拒绝',async()=>{
    const rows=await read(main);
    await DB.updateMessage(rows[0].id,'已重写');
    await expect(sealArchive(main,rows,{id:'box',fromMessageId:rows[0].id,toMessageId:rows[0].id,
        messageCount:1,strategy:'summary',summary:'旧',createdAt:1})).rejects.toThrow();
    expect((await read(main))[0].metadata.theaterArchived).toBeFalsy();
    expect((await DB.getStoryTheaters())[0].archives).toHaveLength(0);
});
it('02-05 按知情人索引，原文更正后旧档案、已转入的内容和索引同时失效',async()=>{
    await personalRecords('a','蓝伞');
    expect((await DB.getStoryTheaters())[0].noteSources?.[0].ids).toHaveLength(1);
    await acceptLayer(main,await read(main),'新正文',{personalNotes:notes});
    const rows=await read(main);
    expect((await DB.getStoryTheaters())[0].noteSources?.[0].ids).toHaveLength(2);
    const e=await sealArchive(main,rows,{id:'sum',strategy:'summary',summary:'旧摘要',messageCount:2,
        fromMessageId:rows[0].id,toMessageId:rows[1].id,createdAt:Date.now()});
    await transferArchives(e,await read(e),['sum'],'a','2024-01-01','daily');
    expect(await personalRecords('a','蓝伞')).toHaveLength(2);
    const archived=await read(e);
    const revised=await reviseLayer(e,archived,archived[1],'修改后的正文');
    expect(revised.archives).toHaveLength(0);
    expect(revised.noteSources?.[0].ids).toEqual([rows[0].id]);
    expect((await read(revised)).every(r=>!r.metadata.theaterArchived)).toBe(true);
    expect(await personalRecords('a','蓝伞')).toHaveLength(0);
    await expect(reviseLayer(e,archived,archived[1])).rejects.toThrow();
});
it('02-05 旧包只有索引差异可以安全重建，剧情本身不同仍阻止覆盖',async()=>{
    const before=await DB.getStoryTheaters();
    await personalRecords('a','蓝伞');
    expect((await DB.getStoryTheaters())[0].noteSources).toBeDefined();
    await DB.importFullData({storyTheaters:before} as any,{protectExisting:true});
    expect((await DB.getStoryTheaters())[0].noteSources).toBeUndefined();
    await personalRecords('a','蓝伞');
    expect((await DB.getStoryTheaters())[0].noteSources?.[0].ids).toHaveLength(1);
    await expect(DB.importFullData({storyTheaters:[{...main,title:'其他剧情'}]} as any,{protectExisting:true})).rejects.toThrow('内容不同');
});
