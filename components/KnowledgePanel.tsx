import React, { useEffect, useState } from 'react';
import type {Message, WorldProfile} from '../types';
import {DB} from '../utils/db';
import {canReadGroup,evidence} from '../utils/individualMemory';
import {factKinds,inspectFacts,recordFact,reviseFact,placeState,type Fact,type Detail} from '../utils/livingWorld/knowledge';

const field='w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm text-slate-800';
export function KnowledgePanel({actor}:{actor:string}) {
    const [open,toggle]=useState(false);
    const [worlds,setWorlds]=useState<WorldProfile[]>([]);
    const [world,choose]=useState('');
    const [sources,setSources]=useState<Message[]>([]);
    const [rows,setRows]=useState<Awaited<ReturnType<typeof inspectFacts>>>([]);
    const [places,setPlaces]=useState<Fact[]>([]);
    const [sourceId,select]=useState(0);
    const [kind,pick]=useState<Detail['kind']>('物品');
    const [via,setVia]=useState<Detail['via']>('亲历');
    const [topic,name]=useState('');
    const [text,write]=useState('');
    const [deadline,date]=useState('');
    const [version,refresh]=useState(0);
    const [error,warn]=useState('');
    const [busy,setBusy]=useState(false);
    useEffect(()=>{
        if(!open)return;
        let live=true;
        (async()=>{
            const options=(await DB.getWorlds()).filter(w=>w.timeMode!=='sim' && w.memberIds.includes(actor));
            const groups=(await DB.getGroups()).filter(g=>g.members.includes(actor)&&g.privateContextCap!==0);
            const recent=await DB.getRecentMessagesByCharId(actor,50,true);
            const groupRows=await Promise.all(groups.map(async g=>(await DB.getRecentGroupMessagesWithCount(g.id,30)).messages.filter(m=>canReadGroup(m,actor))));
            const messages=[...recent.filter(m=>!m.groupId && m.charId===actor),...groupRows.flat()]
                .filter(m=>m.type==='text' && m.role!=='system' && !['story_theater_memory','story_theater'].includes(m.metadata?.source))
                .sort((a,b)=>b.id-a.id);
            if(!live)return;
            setWorlds(options);setSources(messages);
            if(!world && options.length===1)choose(options[0].id);
            if(!world)return;
            const list=await inspectFacts(world,actor), state=await placeState(world);
            if(live){setRows(list);setPlaces(state)}
        })().catch(()=>{if(live)warn('读取失败，请重新打开')});
        return ()=>{live=false};
    },[actor,open,world,version]);
    const change=async(job:()=>Promise<Fact>)=>{
        if(busy)return;
        setBusy(true);warn('');
        try{await job();refresh(n=>n+1);write('');select(0)}
        catch(e){warn((e as Error).message)}
        finally{setBusy(false)}
    };
    const source=sources.find(m=>m.id===sourceId);
    return <div className="mt-3 rounded-2xl border border-violet-100 bg-white text-left text-xs text-slate-700">
        <button className="w-full flex justify-between p-3 font-semibold text-violet-800" onClick={()=>toggle(!open)}>
            <span>本轮带入 · 他为什么知道</span><span>{open?'收起':'查看与纠正'}</span>
        </button>
        {open && <div className="px-3 pb-3 space-y-3">
            <p>{worlds.length?'只在选定的真实时间家园中记录。日常聊天若有多个家园，不自动合并。':'请先在家园中为该角色选择真实时间的世界。'}</p>
            {worlds.length>0 && <select aria-label="所属世界" className={field} value={world} onChange={e=>{choose(e.target.value);setRows([]);setPlaces([]);select(0);write('');name('')}}>
                <option value="">选择世界</option>{worlds.map(w=><option key={w.id} value={w.id}>{w.name}</option>)}
            </select>}
            {world && <>
                {places.length>0 && <details className="rounded-xl bg-amber-50 p-3"><summary>玩家视角 · 物品最后位置</summary>
                    {places.map(f=><div className="mt-2" key={f.topic}>{f.topic} · {f.text}</div>)}
                </details>}
                <p>个人记录按原文核对后才可带入。是否进入具体请求还取决于可见范围与篇幅。</p>
                {rows.map(({fact:f,source:m,reason})=><article key={f.revision} className="rounded-xl bg-violet-50 p-3 space-y-2">
                    <b>{f.kind} · {f.topic} {f.fixed?' · 已固定':''}</b>
                    <p>{f.text}</p>
                    <div>{f.via} · {new Date(f.sourceTime).toLocaleString()} {f.correctedAt?'· 已纠正或调整':''}</div>
                    {reason && <p className="text-amber-800">{reason}</p>}
                    {m && <details><summary>看原文 #{m.id}</summary><p className="whitespace-pre-wrap break-words">{m.content}</p></details>}
                    <div className="flex flex-wrap gap-3 text-violet-800">
                        {m && <>
                            <button onClick={()=>{const v=prompt('纠正这条记录',f.text);if(v?.trim())void change(()=>reviseFact(f,{text:v.trim()}))}}>纠正</button>
                            <button onClick={()=>change(()=>reviseFact(f,{muted:!f.muted}))}>{f.muted?'重新启用':'暂时不用'}</button>
                            <button onClick={()=>change(()=>reviseFact(f,{fixed:!f.fixed}))}>{f.fixed?'解除固定':'固定'}</button>
                        </>}
                        <button onClick={()=>{if(confirm('忘记该记录并移除相应约定提醒？原文会保留。'))void change(()=>reviseFact(f,{forget:true}))}}>忘记</button>
                    </div>
                </article>)}
                <details><summary className="font-semibold text-violet-800 py-2">从最近原文添加或更新</summary>
                    <div className="space-y-2">
                        <select className={field} aria-label="原文" value={sourceId} onChange={e=>select(Number(e.target.value))}>
                            <option value="0">选择原文</option>{sources.map(m=><option key={m.id} value={m.id}>#{m.id} {m.groupId?'群聊':'本人'} {m.content.slice(0,48)}</option>)}
                        </select>
                        <div className="flex gap-2">
                            <select className={field} aria-label="类型" value={kind} onChange={e=>pick(e.target.value as Detail['kind'])}>{factKinds.map(k=><option key={k}>{k}</option>)}</select>
                            <select className={field} aria-label="知情方式" value={via} onChange={e=>setVia(e.target.value as Detail['via'])}>{evidence.map(k=><option key={k}>{k}</option>)}</select>
                        </div>
                        <input className={field} placeholder="主题，相同主题和类型会更新" value={topic} maxLength={48} onChange={e=>name(e.target.value)}/>
                        <textarea className={field} placeholder="只填写本人可知的内容" value={text} maxLength={500} onChange={e=>write(e.target.value)}/>
                        {kind==='约定' && <><p>仅本人确认后更新日程。群里的改期建议请选择“提议”。</p><input className={field} type="datetime-local" aria-label="约定时间" value={deadline} onChange={e=>date(e.target.value)}/></>}
                        <button className="w-full rounded-xl bg-violet-700 py-2 text-white disabled:opacity-40" disabled={busy||!source||!text.trim()||!topic.trim()}
                            onClick={()=>source && change(()=>recordFact(world,actor,source,{kind,via,topic,text,deadline:kind==='约定'?deadline:undefined}))}>确认记录</button>
                    </div>
                </details>
            </>}
            {error && <p role="alert" className="text-red-700">{error}</p>}
        </div>}
    </div>;
}
