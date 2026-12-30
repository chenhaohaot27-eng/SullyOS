import { getVoiceTranscript } from '../messageFormat';
import type { Message } from '../../types';
import type { MemoryNode } from './types';
import { canReadGroup, unverifiedPast } from '../individualMemory';

type Citation = NonNullable<MemoryNode['evidence']>[number];
const greeting = /^(?:早安?|晚安|你好呀?|在吗|吃(?:饭)?了吗|睡了吗|嗯+|好的?|哈哈+)[呀啊啦呢嘛哦~～！!。.，,？?\s]*$/u;
const uncertain = /假如|假设|如果|也许|好像|可能是|猜测|我猜|梦到|梦见|梦里|想象|虚构|没发生|从未|不是事实|你编的|编造|幻想|猜想|开玩笑|并没有|记得吗|[?？]/u;
export const asksForPast = (s:string) => /还记得|回忆|记不记得|当时|当年|那次|上次|那天|原话|说过什么|之前.*(?:吗|呢|什么)/u.test(s);
export const memoryBoundary = '共同往事只依据玩家设定、已确认原话和本线已发生且本人知情的互动。最新纠正与锁定优先。模型自述、猜想、假设、梦和摘要本身不作佐证。无据留白，写眼前行动与情绪，不为篇幅补前史。已提过的事按需影响行为，追问才展开。亲近不等于黏人或占有，信任和边界随经历变化，允许安静、分歧和自然修复。依信任与界限调整分享意愿、表达深度和主动频率。旧状态只说明当时，不能覆盖后来的改期、康复或关系变化。';

function sourceText(m:Message) {
    if (m.role!=='user' || m.metadata?.source==='story_theater_memory' || m.metadata?.source==='story_theater') return '';
    if (m.type==='voice') return getVoiceTranscript(m);
    return m.type==='text' ? m.content?.trim() || '' : '';
}
export function playerSource(m: Message) {
    const text=sourceText(m);
    return !!text && !greeting.test(text);
}
function visible(m:Message, owner:string) {
    return m.groupId ? canReadGroup(m,owner) : m.charId===owner;
}

const sentences=(text:string)=>text.match(/[^。！？!?\n]+[。！？!?\n]?/gu)?.map(s=>s.trim()) || [];

// A model is a selector, never a witness. Preserve the actual speaker's words
// including negation. A bare ID, paraphrase or excerpt of a hypothetical is insufficient.
export function cite(item:{sourceMessageIds?:unknown; quote?:unknown}, rows:Map<number,Message>, owner:string) {
    const ids=item.sourceMessageIds;
    if (!Array.isArray(ids) || !ids.length || ids.some(id=>!rows.has(id) || !visible(rows.get(id)!,owner))) return [];
    const refs:Citation[]=[];
    for (const id of new Set<number>(ids)) {
        const m=rows.get(id)!;
        if (!playerSource(m)) continue;
        const text=sourceText(m);
        const wanted=typeof item.quote==='string' ? item.quote.trim() : '';
        if (wanted && !text.includes(wanted)) continue;
        const quote=wanted
            ? sentences(text).find(s=>s.includes(wanted)) || text
            : text;
        if (uncertain.test(quote) || greeting.test(quote)) continue;
        refs.push({id,time:m.timestamp,edit:m.metadata?.localEditRevision,group:m.groupId,quote});
    }
    return refs;
}

export function matchesSource(m:Message | undefined,ref:Citation,owner:string) {
    if (!m || !ref.quote?.trim() || uncertain.test(ref.quote)) return false;
    const text=sourceText(m);
    return m.timestamp===ref.time && m.metadata?.localEditRevision===ref.edit && m.groupId===ref.group
        && visible(m,owner) && (text===ref.quote || sentences(text).includes(ref.quote));
}

export function eligible(n:MemoryNode) {
    return !n.reviewOriginal && !!(n.confirmed || n.evidence?.length || n.legacyCsy?.source==='manual' || (n.isBoxSummary && n.sourceMemoryIds?.length));
}

export function asEvidence(n:MemoryNode) {
    return n.evidence?.length && !(n.isBoxSummary && n.sourceMemoryIds?.length) ? {...n,content:quoted(n.evidence)} : n;
}

export function joinedSources(nodes:MemoryNode[]) {
    return [...new Set(nodes.map(n=>asEvidence(n).content))].join('；');
}

export async function verifiedNodes(nodes:MemoryNode[], owner:string) {
    let candidates=nodes.filter(n=>n.charId===owner && eligible(n));
    // Rebuild an unconfirmed box only from current leaves. Neither the model
    // draft nor an archived version of a corrected leaf can become evidence.
    const linked=(n:MemoryNode)=>n.isBoxSummary && !n.confirmed && n.sourceMemoryIds?.length;
    const leaves=[...new Set(candidates.flatMap(n=>linked(n) ? n.sourceMemoryIds! : []))];
    if (leaves.length) {
        const {MemoryNodeDB}=await import('./db');
        const sources=new Map((await Promise.all(leaves.map(id=>MemoryNodeDB.getById(id))))
            .filter((s):s is MemoryNode=>!!s && s.charId===owner && !s.isBoxSummary && eligible(s)).map(s=>[s.id,s]));
        candidates=candidates.flatMap(n=>{
            if (!linked(n)) return [n];
            const parts=n.sourceMemoryIds!.map(id=>sources.get(id)!);
            if (parts.some(s=>!s || s.eventBoxId!==n.eventBoxId)) return [];
            const evidence=parts.flatMap(s=>s.evidence || []);
            return [{...n,content:joinedSources(parts),evidence,sourceMessageIds:evidence.map(r=>r.id)}];
        });
    }
    const ids=[...new Set(candidates.flatMap(n=>n.evidence?.map(r=>r.id) || []))];
    if (!ids.length) return candidates;
    const {openDB}=await import('../db');
    const db=await openDB();
    const rows=new Map<number,Message>();
    const tx=db.transaction('messages','readonly');
    const store=tx.objectStore('messages');
    for (const id of ids) {
        const req=store.get(id);
        req.onsuccess=()=>{ if (req.result) rows.set(id,req.result); };
    }
    await new Promise<void>((resolve,reject)=>{
        tx.oncomplete=()=>resolve(); tx.onabort=()=>reject(tx.error);
    });
    return candidates.filter(n=>!n.evidence || n.evidence.every(ref=>matchesSource(rows.get(ref.id),ref,owner)));

}


// Ephemeral projection, rebuilt from the accepted sequence on every read. A
// fork, edit or rollback cannot leave a stale clock or accumulated score.
export function stateKind(text:string) {
    if (/疏远|冷战|争吵|闹翻|和好|修复关系|闹矛盾|想静静/.test(text)) return '相处';
    if (/信任|信赖|放心把|不再相信|愿意告诉|交心/.test(text)) return '信任';
    if (/边界|不准|别再|需要空间|不要再/.test(text)) return '边界';
    if (/受伤|伤口|伤势|恢复中|康复|痊愈|伤好了/.test(text)) return '阶段状态';
    if (/心烦|难过|低落|心情|闷闷|心安|不开心|消气/.test(text)) return '情绪';
    if (/改期|改到|说好|约定|约好|承诺|取消约/.test(text)) return '约定';
    if (/喜欢|偏好|改喝|改吃|不吃|不喝|讨厌/.test(text)) return '偏好';
    return '';
}

type Observation={id:number;text:string;kind:string};
function observation(text:string,id:number) {
    text=text.trim().replace(/[。！!]$/,'');
    const kind=stateKind(text);
    if (!kind || text.length>220 || uncertain.test(text)) return;
    const subject=text.match(/^([^，,。]{1,8}?)(?:已经|现在|受伤|伤势|恢复中|康复|痊愈|伤好了)/)?.[1] || '';
    const preference=/喝|咖啡|饮料|茶|果汁/.test(text)?'饮品':/吃|食物|菜|口味|辣/.test(text)?'饮食':'';
    const key=kind==='阶段状态' ? kind+subject : kind==='偏好' ? kind+preference : kind;
    return {key,id,text,kind};
}

function project(owner:string,rows:readonly Message[],storyId?:string) {
    const state=new Map<string,Observation>();
    for (const [i,m] of rows.entries()) {
        const within=storyId ? m.charId==='story-theater:'+storyId && m.metadata?.source==='story_theater'
            : visible(m,owner) && m.metadata?.source!=='story_theater';
        if (!within) continue;
        const statements=storyId ? (m.metadata?.personalNotes || []).filter((n:any)=>n.owner===owner &&
            ['亲历','目击'].includes(n.kind)).map((n:any)=>n.text) :
            playerSource(m) ? [sourceText(m)] : [];
        for (const phrase of statements) {
            for (const sentence of String(phrase).match(/[^。！？!?\n]+[？?]?/gu) || []) {
                if (storyId && !m.metadata?.notesConfirmed && unverifiedPast(sentence)) continue;
                const item=observation(sentence,m.id);
                if (!item || (item.kind==='情绪' && rows.length-i>4)) continue;
                state.set(item.key,item);
            }
        }
    }
    return state;
}

function stateLines(state:Observation[]) {
    return state.map(({id,text,kind})=>{
        const label=kind==='情绪'?'短暂情绪，不改变关系':kind==='阶段状态'?'最后已知状态，当前需依据后续情节确认':kind;
        return '\n['+label+' #'+id+'] '+text;
    }).join('');
}

export function sequenceState(owner:string,rows:readonly Message[],storyId?:string) {
    return stateLines([...project(owner,rows,storyId).values()]);
}

// Reuse the palace snapshot. Verify only the latest candidate for each slot.
// Missing sources leave it unknown, never promote an older, superseded value.
export async function retainedState(owner:string,nodes:MemoryNode[],rows:readonly Message[],since=0,provided='') {
    const current=project(owner,rows.slice(-80));
    const latest=new Map<string,{node:MemoryNode;item:Observation}>();
    for (const node of nodes) {
        if (node.charId!==owner || node.isBoxSummary || !eligible(node)) continue;
        for (const ref of node.evidence || []) {
            if (ref.id<since) continue;
            const item=observation(ref.quote,ref.id);
            if (!item || item.kind==='情绪' || current.has(item.key)) continue;
            if ((latest.get(item.key)?.item.id ?? -1)<ref.id) latest.set(item.key,{node,item});
        }
    }
    const picked=[...latest.values()].sort((a,b)=>b.item.id-a.item.id).slice(0,12);
    const valid=new Set((await verifiedNodes([...new Set(picked.map(p=>p.node))],owner)).map(n=>n.id));
    const kept=picked.filter(p=>valid.has(p.node.id) && !provided.includes(p.item.text)).map(p=>p.item);
    return kept.length ? '\n【较早的最后记录，听从后续纠正，勿主动复述】'+stateLines(kept)+'\n' : '';
}

export function quoted(refs:Citation[]) {
    return [...new Set(refs.map(r=>r.quote))].join('；');
}
