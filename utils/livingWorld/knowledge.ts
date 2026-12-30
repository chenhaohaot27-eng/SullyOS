import type { Message, Task, WorldProfile } from '../../types';
import { memoryBoundary, sequenceState } from '../memoryPalace/evidence';
import { DB, openDB } from '../db';
import { canReadGroup, evidence, type Note } from '../individualMemory';

export const factKinds = ['物品','约定','提议','印象','住所','想去','在途','到达','经历','特征','偏好','阶段状态','情绪','信任','默契','边界','相处'] as const;
export type Detail = { kind: typeof factKinds[number]; topic: string; text: string; via: Note['kind']; deadline?: string };
export type Fact = Detail & {
    worldId: string; owner: string; sourceId: number; sourceTime: number; edit?: string;
    groupId?: string; revision: string; muted?: boolean; fixed?: boolean; correctedAt?: number;
};
type Book = { id: string; kind: 'knowledge'; worldId: string; owner: string; items: Fact[] };
const key = (world: string, owner: string) => 'knowledge:' + JSON.stringify([world, owner]);
const slot = (f: Detail) => JSON.stringify([f.kind, f.topic]);
const taskKey = (f: Fact) => 'promise:' + JSON.stringify([f.worldId, f.owner, f.topic]);

function validSource(m: Message | undefined, f: Fact) {
    return !!m && m.id === f.sourceId && m.timestamp === f.sourceTime && m.timestamp <= Date.now() &&
        m.type === 'text' && m.role !== 'system' && m.metadata?.localEditRevision === f.edit &&
        m.groupId === f.groupId && !['story_theater','story_theater_memory'].includes(m.metadata?.source) &&
        (m.groupId ? canReadGroup(m, f.owner) : m.charId === f.owner);
}

function validWorld(w: WorldProfile | undefined, owner: string) {
    return !!w && w.timeMode !== 'sim' && w.memberIds.includes(owner);
}

// One current value per (world, knower, kind, subject). The original message remains untouched.
export function recordFact(worldId: string, owner: string, source: Message, detail: Detail) {
    return commit({ ...detail, topic:detail.topic.trim(), text:detail.text.trim(), owner, worldId, sourceId:source.id,
        sourceTime:source.timestamp, groupId:source.groupId, edit:source.metadata?.localEditRevision, revision:crypto.randomUUID() });
}
export function reviseFact(old: Fact, patch: {text?:string; fixed?:boolean; muted?:boolean; forget?:boolean}) {
    const {forget,...changes} = patch;
    return commit({...old, ...changes, revision:crypto.randomUUID(), correctedAt:Date.now()}, old.revision, forget);
}
async function commit(f: Fact, expected?: string, forget=false): Promise<Fact> {
    const db=await openDB();
    const id=key(f.worldId, f.owner);
    return new Promise((resolve,reject)=>{
        const tx=db.transaction(['worlds','living_world','messages','tasks'],'readwrite');
        const books=tx.objectStore('living_world'), tasks=tx.objectStore('tasks');
        const world=tx.objectStore('worlds').get(f.worldId);
        const msg=tx.objectStore('messages').get(f.sourceId);
        const read=books.get(id);
        let failure='保存失败';
        const fail=(reason:string)=>{failure=reason;tx.abort()};
        tx.onabort=()=>reject(new Error(failure));
        tx.oncomplete=()=>resolve(f);
        read.onsuccess=()=>{
            const book:Book=read.result??{id,kind:'knowledge',worldId:f.worldId,owner:f.owner,items:[]};
            const old=book.items.find(a=>slot(a)===slot(f));
            if (!validWorld(world.result,f.owner) || (!forget && !validSource(msg.result,f))) return fail('来源或归属已改变');
            if (!expected && old && old.sourceId===f.sourceId) {
                if (f.text===old.text && f.via===old.via && f.deadline===old.deadline && f.edit===old.edit) {
                    Object.assign(f,old);
                    return;
                }
                return fail('同一来源已记录，请在原条目上纠正');
            }
            if (expected ? old?.revision!==expected : old && (old.sourceId>f.sourceId || old.fixed))
                return fail('已有新记录或已固定，请核对原文后再纠正');
            if (!f.text.trim() || !f.topic || !evidence.includes(f.via) || !factKinds.includes(f.kind)) return fail('请检查记录内容');
            const items=book.items.filter(a=>slot(a)!==slot(f));
            if(!forget) items.push(f);
            books.put({...book,items});
            if(f.kind!=='约定') return;
            if (forget || f.muted) {tasks.delete(taskKey(f));return}
            if(f.groupId || f.via!=='亲历' || !f.deadline || !Number.isFinite(Date.parse(f.deadline)))
                return fail('请以本人私聊或见面的明确确认设置日期，群内提议不能改期');
            const task:Task={id:taskKey(f),tone:'gentle',title:f.topic+' · '+f.text,supervisorId:f.owner,deadline:f.deadline,
                isCompleted:false,createdAt:Date.now(),promiseRef:{worldId:f.worldId,revision:f.revision}};
            const prior=tasks.get(task.id);
            prior.onsuccess=()=>{
                const prev:Task|undefined=prior.result;
                if(prev && prev.deadline===task.deadline && prev.title===task.title)
                    tasks.put({...prev,promiseRef:task.promiseRef});
                else tasks.put(task);
            };
        };
    });
}

export async function inspectFacts(worldId:string, owner:string) {
    const db=await openDB();
    return new Promise<Array<{fact:Fact;source?:Message;reason?:string}>>((resolve,reject)=>{
        const tx=db.transaction(['worlds','living_world','messages']);
        const world=tx.objectStore('worlds').get(worldId);
        const read=tx.objectStore('living_world').get(key(worldId,owner));
        const rows:Array<{fact:Fact;source?:Message;reason?:string}>=[];
        tx.onabort=()=>reject(tx.error);
        tx.oncomplete=()=>resolve(rows);
        read.onsuccess=()=>{
            const book:Book=read.result;
            if(!validWorld(world.result,owner)||book?.owner!==owner || book.worldId!==worldId) return;
            for(const fact of book.items){
                if(fact.owner!==owner||fact.worldId!==worldId)continue;
                const source=tx.objectStore('messages').get(fact.sourceId);
                source.onsuccess=()=>{
                    const verified=validSource(source.result,fact);
                    rows.push({fact, source:verified?source.result:undefined,
                        reason:!verified?'原文已变更或缺失，待核对':fact.muted?'暂时不用':undefined});
                };
            }
        };
    });
}

// Player view only. A fact from another person's viewpoint must never enter a prompt.
export async function placeState(worldId:string) {
    const world=await DB.getWorld(worldId);
    const current=new Map<string,Fact>();
    for(const owner of world?.memberIds||[]){
        for(const {fact,reason} of await inspectFacts(worldId,owner)){
            if(reason || fact.kind!=='物品' || !['目击','亲历'].includes(fact.via)) continue;
            const old=current.get(fact.topic);
            if(!old || old.sourceId<fact.sourceId)current.set(fact.topic,fact);
        }
    }
    return [...current.values()];
}

export async function factContext(owner:string, worldId?:string, limit=1500, sinceId=0) {
    const worlds=(await DB.getWorlds()).filter(w=>validWorld(w,owner) && (!worldId||worldId===w.id));
    // Multi-world characters require a caller-selected world. Never combine histories.
    if(worlds.length!==1)return '';
    const rows=(await inspectFacts(worlds[0].id,owner)).filter(r=>!r.reason && r.fact.sourceId>=sinceId && r.fact.kind!=='情绪')
        .sort((a,b)=>Number(!!b.fact.fixed)-Number(!!a.fact.fixed)||b.fact.sourceTime-a.fact.sourceTime);
    let text='';
    for(const {fact:f} of rows){
        const line=`\n[原文 #${f.sourceId} · ${new Date(f.sourceTime).toLocaleDateString('zh-CN')} · ${f.via} · ${f.kind}${f.fixed?' · 已锁定':''}${f.kind==='阶段状态'?' · 最后已知，未确认当前':''}] ${f.topic} — ${f.text}${f.kind==='约定'?' '+f.deadline:''}`;
        if(text.length+line.length<=limit)text+=line;
    }
    return text?'\n【本人的已知记录】作为回忆参考。提议和推测不代表确认，住址不代表在场。'+text+'\n':'';
}

export async function knownContext(owner:string, recent:readonly Message[], world?:string, limit=1500, since=0) {
    const facts=await factContext(owner,world,limit,since).catch(()=>'');
    const state=sequenceState(owner,recent.slice(-80).filter(m=>m.id>=since));
    return '\n'+memoryBoundary+'\n'+state+facts;
}

export async function currentTasks(tasks:Task[]){
    const checks=new Map<string,ReturnType<typeof inspectFacts>>();
    const valid=await Promise.all(tasks.map(async t=>{
        if(!t.promiseRef)return true;
        const {worldId,revision}=t.promiseRef;
        const id=key(worldId,t.supervisorId);
        if(!checks.has(id))checks.set(id,inspectFacts(worldId,t.supervisorId));
        return (await checks.get(id)!).some(r=>!r.reason && r.fact.revision===revision && taskKey(r.fact)===t.id);
    }));
    return tasks.filter((_,i)=>valid[i]);
}
