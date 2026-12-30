import type { CharacterProfile, Message, StoryTheaterEntry as Story, StoryTheaterArchive as Archive } from '../types';
import { openDB } from './db';
import { notesFor, type Note } from './individualMemory';
import { makeStoryTheaterId } from './storyTheater';

export type Change = {
    owner: string; item?: string; peer?: string; value: string;
    locked?: boolean; review?: string; manual?: boolean;
};
type Event = Change & { source: number; index: number };
const thread = (entry: Story) => 'story-theater:' + entry.id;
const belongs = (m: Message, entry: Story) => !m.groupId && m.charId === thread(entry) && m.metadata?.source === 'story_theater';
const key = (c: Change) => JSON.stringify([c.owner, c.peer, c.item]);
const valid = (entry: Story, c: Change) => entry.characterIds.includes(c.owner)
    && typeof c.value === 'string' && c.value.trim() && c.value.length <= 180
    && (c.peer ? !c.item && c.peer !== c.owner && entry.characterIds.includes(c.peer)
        : typeof c.item === 'string' && c.item.trim() && c.item.length <= 40);

export function storyState(entry: Story, rows: Message[]) {
    const current = new Map<string, Event>(), events: Event[] = [];
    for (const m of rows) {
        if (!belongs(m, entry) || !Array.isArray(m.metadata.storyChanges)) continue;
        m.metadata.storyChanges.forEach((c: Change, index: number) => {
            if (!c || (!c.review && !valid(entry, c))) return;
            const event = { ...c, source: m.id, index };
            if (!c.manual && current.get(key(c))?.locked) event.review ||= '与锁定项冲突';
            events.push(event);
            if (!event.review) current.set(key(c), event);
        });
    }
    return { current, events };
}

export const changeInstruction = '如物品位置或单向印象改变，在 memories 前可附 <world_changes>[{"owner":"P1","item":"钥匙","value":"门厅"}]</world_changes>。印象用 peer 代替 item，填对方编号。只写在场且有对应个人记录的人实际获知的变化。不得改动锁定项或替别人知情。';
export function splitChanges(raw: string, actors: Pick<CharacterProfile,'id'>[], notes: Note[], entry: Story, rows: Message[]) {
    const parts = [...raw.matchAll(/<world_changes>([\s\S]*?)<\/world_changes>/gi)];
    const body = raw.replace(/<world_changes\b[^>]*>[\s\S]*?(?:<\/world_changes>|$)/gi, '').trim();
    const changes: Change[] = [];
    if (!/<world_changes\b/i.test(raw)) return { body, changes };
    const actor = (token: unknown) => typeof token === 'string' && /^P[1-9]\d*$/.test(token) ? actors[Number(token.slice(1))-1]?.id : '';
    try {
        if (parts.length !== 1 || raw.match(/<world_changes\b/gi)?.length !== 1) throw Error();
        const parsed = JSON.parse(parts[0][1]);
        if (!Array.isArray(parsed) || parsed.length > 12) throw Error();
        const { current } = storyState(entry, rows);
        for (const p of parsed) {
            const c: Change = { owner: actor(p.owner), value: p.value,
                ...(p.peer ? { peer: actor(p.peer) } : { item: p.item?.trim() }) };
            if (!valid(entry, c) || (!!p.peer && !!p.item)) throw Error();
            if (!notes.some(n => n.owner === c.owner && (c.peer ? n.peer === c.peer :
                ['亲历','目击'].includes(n.kind) && n.text.includes(c.item!)))) c.review = '缺少对应个人记录';
            else if (current.get(key(c))?.locked) c.review = '与锁定项冲突';
            changes.push(c);
        }
    } catch {
        changes.splice(0, changes.length, { owner: '', value: '未应用任何变化', review: '附录格式或人物待核对' });
    }
    return { body, changes };
}
export function actorState(entry: Story, rows: Message[], owner: string, actors: Pick<CharacterProfile, 'id'|'name'>[], budget: number) {
    const lines = [...storyState(entry, rows).current.values()].filter(c => c.owner === owner)
        .reverse().sort((a,b) => Number(!!b.locked) - Number(!!a.locked))
        .map(c => (c.locked ? '锁定 ' : '') + (c.item || '对' + actors.find(a=>a.id===c.peer)?.name + '的印象') + ' · ' + c.value);
    return lines.length ? '\n【仅此人所知的本线状态】\n' + lines.join('\n').slice(0, budget) : '';
}

// All writes below compare against the exact draft seen by the reader. No network or
// model calls inside the transaction. A later tab, an edit or a reroll invalidates it.
async function write<T>(entry: Story, expected: Message[], apply: (
    stories: IDBObjectStore, messages: IDBObjectStore, rows: Message[], finish: (value:T)=>void, saved:Story
) => void, full = true): Promise<T> {
    const db = await openDB();
    return new Promise<T>((resolve,reject) => {
        const tx = db.transaction(['story_theaters','messages'],'readwrite');
        const stories = tx.objectStore('story_theaters'), messages = tx.objectStore('messages');
        let result: T, cause: unknown;
        tx.oncomplete = () => resolve(result);
        tx.onabort = () => reject(cause || tx.error || Error('剧情有变化，请重新打开再试'));
        const get = stories.get(entry.id);
        const read = messages.index('charId').getAll(thread(entry));
        read.onsuccess = () => {
            try {
                const live: Story = get.result;
                if (!live || live.updatedAt !== entry.updatedAt || JSON.stringify(live.archives) !== JSON.stringify(entry.archives)
                    || JSON.stringify(live.characterIds) !== JSON.stringify(entry.characterIds)) return tx.abort();
                const ids = new Set(expected.map(m => m.id));
                const rows = read.result.filter((m: Message) => belongs(m, entry) && (full || ids.has(m.id)));
                if (JSON.stringify(rows) !== JSON.stringify(expected)) return tx.abort();
                apply(stories, messages, rows, value => { result = value; }, live);
            } catch (error) { cause = error; tx.abort(); }
        };
    });
}
export function acceptLayer(entry: Story, rows: Message[], content: string, metadata: object, replace?: number) {
    return write<void>(entry, rows, (stories, messages, live, finish, saved) => {
        if (replace !== undefined) {
            const last = live.at(-1);
            if (last?.id !== replace || last.role !== 'assistant' || last.metadata.theaterArchived) throw Error('只能重写最新未归档正文');
            removeLayer(messages,last);
        }
        const request=messages.add({charId: thread(entry), timestamp: Date.now(), role:'assistant', type:'text', content,
            metadata: { ...metadata, source:'story_theater', theaterId: entry.id }});
        request.onsuccess=()=>{
            if (saved.noteSources) {
                for (const slot of saved.noteSources) {
                    slot.ids=slot.ids.filter(id=>id!==replace);
                    const notes=(metadata as {personalNotes?:Note[]}).personalNotes;
                    if(notes?.some(n=>n.owner===slot.owner))slot.ids.push(Number(request.result));
                }
                stories.put(saved);
            }
            finish();
        };
    });
}
export function changeState(entry: Story, rows: Message[], input?: Change) {
    return write<void>(entry, rows, (_, messages, live, finish) => {
        const last = storyState(entry, live).events.at(-1);
        const target = input ? live.at(-1) : live.find(m => m.id === last?.source);
        if (!target) throw Error('暂无可用正文');
        const changes: Change[] = target.metadata.storyChanges || [];
        if (input) {
            if (!valid(entry, input)) throw Error('请确认人物和内容');
            changes.push({...input, manual:true});
        } else changes.pop();
        target.metadata.storyChanges = changes;
        messages.put(target);
        finish();
    });
}
export function forkStory(entry: Story, rows: Message[], title: string, through?: number) {
    return write<Story>(entry, rows, (stories, messages, live, finish) => {
        if (!title.trim() || (through != null && !live.some(m=>m.id===through))) throw Error('请选择分支起点和名称');
        const copy = live.filter(m => through == null || m.id <= through);
        const now = Date.now();
        const branch: Story = { ...entry, title: title.trim(), id: makeStoryTheaterId(), branchOf: {id: entry.id, through},
            createdAt: now, updatedAt: now, archives: [], writesToCharacterMemory: false, carryCharacterMemory: false,
            characterMemoryDates: {}, groupFrozen: true, noteSources:undefined, vectorReview:undefined };
        const idMap = new Map<number, number>();
        // Vector stores are never shared. Unseal their original text for re-indexing.
        const archives = entry.archives.filter(a => a.strategy === 'summary' && copy.some(m=>m.id===a.fromMessageId)
            && copy.some(m=>m.id===a.toMessageId));
        function save() {
            branch.archives = archives.map(a=>({...a, id:makeStoryTheaterId(),
                fromMessageId:idMap.get(a.fromMessageId)!, toMessageId:idMap.get(a.toMessageId)!}));
            stories.add(branch);
            finish(branch);
        }
        if (!copy.length) return save();
        for (const {id,replyTo,...m} of copy) {
            const archived = archives.some(a => id>=a.fromMessageId && id<=a.toMessageId);
            const req = messages.add({...m, charId:thread(branch), metadata: {...m.metadata, theaterId:branch.id,
                shareExperience:false, theaterMirrorIds:undefined, storyTransfers:[], theaterArchived:archived, theaterArchiveStrategy:archived?'summary':undefined}});
            req.onsuccess = () => {
                idMap.set(id, Number(req.result));
                if (idMap.size === copy.length) save();
            };
        }
    });
}
export function sealArchive(entry: Story, batch: Message[], archive: Archive) {
    return write<Story>(entry, batch, (stories, messages, live, finish, saved) => {
        if (!live.length || live.length !== archive.messageCount || archive.fromMessageId !== live[0].id
            || archive.toMessageId !== live.at(-1)?.id || live.some(m => m.metadata.theaterArchived)
            || (archive.strategy === 'summary' && !archive.summary?.trim())) throw Error('归档范围或正文不完整');
        for (const row of live) messages.put({...row,metadata:{...row.metadata,theaterArchived:true,theaterArchiveStrategy:archive.strategy}});
        const next = {...entry, noteSources:saved.noteSources, archives: [...entry.archives, archive], updatedAt:Math.max(Date.now(),entry.updatedAt+1)};
        stories.put(next);
        finish(next);
    }, false);
}
export function previewArchive(entry: Story, rows: Message[], archive: Archive, owner: string) {
    return rows.filter(m => belongs(m, entry) && m.id >= archive.fromMessageId && m.id <= archive.toMessageId && m.metadata.theaterArchived)
        .flatMap(m => notesFor(m,owner,entry,true).map(note=>({id:m.id, note})));
}
export type Transfer = { owner: string; archive: string; date: string; mode:'keepsake'|'daily'; notes: Note[] };
export async function transferArchives(entry: Story, rows: Message[], ids: string[], owner: string, date: string,
    mode: Transfer['mode'], saved?: (archiveId:string)=>void) {
    const when = new Date(date+'T00:00:00');
    if (entry.writesToCharacterMemory || !entry.characterIds.includes(owner) || !ids.length || !['keepsake','daily'].includes(mode)
        || !Number.isFinite(+when) || +when > Date.now() || when.getDate() !== Number(date.slice(-2))) throw Error('请选择角色、档案和已发生的日期');
    let count = 0;
    for (const id of new Set(ids)) {
        const archive = entry.archives.find(a=>a.id===id);
        if (!archive) throw Error('找不到档案');
        const batch = rows.filter(m=>m.id>=archive.fromMessageId && m.id<=archive.toMessageId);
        if (batch.length !== archive.messageCount || !previewArchive(entry,batch,archive,owner).length) throw Error('该档案没有完整的个人记录');
        const changed = await write<boolean>(entry, batch, (_,messages,live,finish)=>{
            let changed = false;
            for (const m of live) {
                const notes = notesFor(m,owner,entry,true);
                if (!notes.length || !m.metadata.theaterArchived) continue;
                const transfers: Transfer[] = m.metadata.storyTransfers || [];
                if (transfers.some(r=>r.owner===owner && r.archive===id)) continue;
                m.metadata.storyTransfers = [...transfers,{owner,archive:id,date,mode,notes}];
                messages.put(m);
                changed = true;
            }
            finish(changed);
        }, false);
        if (changed) { count++; saved?.(id); }
    }
    return count;
}

function removeLayer(store:IDBObjectStore, m:Message) {
    store.delete(m.id);
    for (const [owner,raw] of Object.entries(m.metadata?.theaterMirrorIds ?? {})) {
        const id = Number(raw);
        if (!Number.isSafeInteger(id) || id<=0) continue;
        const mirror=store.get(id);
        mirror.onsuccess=()=>{
            const row=mirror.result;
            if(row?.charId===owner && row.metadata?.source==='story_theater_memory'
                && row.metadata.theaterId===m.metadata.theaterId) store.delete(id);
        };
    }
}

// Sealed summaries are invalid after source edits. Release the whole affected
// range, leaving unrelated archives and selected excerpts untouched.
export function reviseLayer(entry:Story, rows:Message[], target:Message, content?:string) {
    return write<Story>(entry,rows,(stories,messages,live,finish,saved)=>{
        const source=live.find(m=>m.id===target.id);
        if (!source || JSON.stringify(source)!==JSON.stringify(target)) throw Error('原文已变化');
        const invalid=saved.archives.filter(a=>source.id>=a.fromMessageId&&source.id<=a.toMessageId);
        for (const m of live) {
            if(m===source && content==null) {removeLayer(messages,m);continue}
            const release=invalid.some(a=>m.id>=a.fromMessageId&&m.id<=a.toMessageId);
            if (!release && m!==source) continue;
            if (release) {
                m.metadata.theaterArchived=false;
                delete m.metadata.theaterArchiveStrategy;
                delete m.metadata.storyTransfers;
            }
            if(m===source && content!=null) {
                m.content=content;
                m.metadata={...m.metadata,personalNotes:[],storyChanges:[],storyTransfers:[],
                    shareExperience:false,localEditRevision:crypto.randomUUID()};
            }
            messages.put(m);
        }
        const vectorReview=saved.vectorReview||invalid.some(a=>a.strategy==='vector');
        const next={...entry,archives:saved.archives.filter(a=>!invalid.includes(a)),vectorReview,
            noteSources:saved.noteSources?.map(s=>({...s,ids:s.ids.filter(i=>i!==target.id)})),
            updatedAt:Math.max(Date.now(),saved.updatedAt+1)};
        stories.put(next);
        finish(next);
    });
}
