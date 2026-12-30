import React, { useState } from 'react';
import type { CharacterProfile, Message, StoryTheaterEntry } from '../../../types';
import { changeState, forkStory, previewArchive, storyState, transferArchives, type Transfer } from '../../../utils/storyContinuity';

type Props = {
    entry: StoryTheaterEntry; rows: Message[]; actors: CharacterProfile[];
    reload: ()=>Promise<void>; close: ()=>void; onCommitted: (entry:StoryTheaterEntry)=>void;
};
const button = 'rounded-xl px-3 py-2 bg-violet-100 text-violet-800 font-medium disabled:opacity-40';
const field = 'block w-full p-2.5 rounded-xl bg-stone-100 mt-1';
export default function StoryTimeline({entry,rows,actors,reload,close,onCommitted}:Props) {
    const [title,setTitle] = useState(entry.title+' · 支线');
    const [through,setThrough] = useState(rows.at(-1)?.id);
    const [owner,setOwner] = useState(actors[0]?.id || '');
    const [peer,setPeer] = useState('');
    const [item,setItem] = useState('');
    const [value,setValue] = useState('');
    const [locked,setLocked] = useState(true);
    const [selected,setSelected] = useState<string[]>([]);
    const [mode,setMode] = useState<Transfer['mode']>('keepsake');
    const [date,setDate] = useState('');
    const [status,setStatus] = useState('');
    const [busy,setBusy] = useState(false);
    const state = storyState(entry,rows);
    const name = (id:string)=>actors.find(a=>a.id===id)?.name || '未知';
    const run = async (action:()=>Promise<string>)=>{
        if (busy) return;
        setBusy(true);
        try { setStatus(await action()); }
        catch (e) { setStatus(e instanceof Error ? e.message : '保存中断，已完成的档案不会重复写入'); }
        finally { await reload().catch(()=>setStatus('读取失败，请重新打开')); setBusy(false); }
    };
    return <div role="dialog" aria-label="分支与状态" className="absolute inset-0 z-[80] overflow-auto bg-stone-50 text-sm">
        <header className="sticky top-0 bg-stone-50 border-b p-4 pt-[max(1rem,env(safe-area-inset-top))]">
            <div className="flex justify-between items-center"><strong>分支与状态</strong><button disabled={busy} onClick={close} className={button}>完成</button></div>
            <p role="status" className="text-xs mt-1 text-violet-700">{busy?'正在保存…':status}</p>
        </header>
        <fieldset disabled={busy} className="p-4 space-y-4 pb-16">
            <section className="bg-white p-4 rounded-2xl space-y-3">
                <strong>{entry.branchOf?'支线':'主线'} · {entry.title}</strong>
                <label className="block">沿用到<select className={field} value={through} onChange={e=>setThrough(Number(e.target.value))}>
                    {rows.map((m,i)=><option key={m.id} value={m.id}>{i+1} · {m.content.slice(0,28)}</option>)}
                </select></label>
                <input aria-label="支线名称" maxLength={100} className={field} value={title} onChange={e=>setTitle(e.target.value)}/>
                <button className={button} onClick={()=>void run(async()=>{const branch=await forkStory(entry,rows,title,through);onCommitted(branch);close();return '';})}>从这里开支线</button>
                <p className="text-xs text-stone-500">原线保留。新支线独立保存，默认不带入或同步日常记忆。</p>
            </section>
            <label className="block">查看与转入的角色<select value={owner} className={field} onChange={e=>{setOwner(e.target.value);setPeer('');setSelected([]);}}>
                {actors.map(a=><option key={a.id} value={a.id}>{a.name}</option>)}
            </select></label>
            <section className="bg-white p-4 rounded-2xl space-y-3">
                <strong>我的物品与单向印象</strong>
                {state.events.filter(c=>!c.owner||c.owner===owner).map(c=><details key={c.source+'-'+c.index} className="text-xs leading-6 break-words">
                    <summary>{c.review?'待核对 · '+c.review:[...state.current.values()].includes(c)?c.locked?'锁定':'当前':'已变更'}　{c.item || (c.peer?'对'+name(c.peer):'')}　{c.value}</summary>
                    <p className="text-stone-500">原文 #{c.source}　{rows.find(m=>m.id===c.source)?.content}</p>
                </details>)}
                <select aria-label="变化种类" className={field} value={peer} onChange={e=>setPeer(e.target.value)}><option value="">物品</option>
                    {actors.filter(a=>a.id!==owner).map(a=><option key={a.id} value={a.id}>对{a.name}的印象</option>)}
                </select>
                {!peer && <input className={field} placeholder="物品名称" maxLength={40} value={item} onChange={e=>setItem(e.target.value)}/>}
                <input className={field} placeholder="当前状态或印象" maxLength={180} value={value} onChange={e=>setValue(e.target.value)}/>
                <label className="block"><input type="checkbox" checked={locked} onChange={e=>setLocked(e.target.checked)}/> 锁定，禁止自动修改</label>
                <button disabled={!rows.length||(!peer&&!item.trim())||!value.trim()} className={button} onClick={()=>void run(async()=>{
                    await changeState(entry,rows,{owner,...(peer?{peer}:{item:item.trim()}),value:value.trim(),locked});setValue('');return '已记在末层，下次续写生效';
                })}>采用变化</button>
                <button className={button+' ml-2'} disabled={!state.events.length || (!!state.events.at(-1)?.owner && state.events.at(-1)?.owner!==owner)} onClick={()=>void run(async()=>{await changeState(entry,rows);return '已回退，正文保留';})}>回退本线最后一项</button>
            </section>
            {!entry.writesToCharacterMemory && <section className="bg-white p-4 rounded-2xl space-y-3">
                <strong>档案预览 · 只取本人记录</strong>
                {!entry.archives.length && <p className="text-xs text-stone-500">归档后可在这里选取经历。</p>}
                {entry.archives.map((a,i)=>{
                    const preview=previewArchive(entry,rows,a,owner);
                    const receipt: Transfer | undefined=rows.find(m=>m.id===preview[0]?.id)?.metadata.storyTransfers?.find((r:Transfer)=>r.archive===a.id&&r.owner===owner);
                    return <label key={a.id} className="block text-xs leading-6"><input type="checkbox" disabled={!preview.length||!!receipt}
                        checked={!receipt && selected.includes(a.id)} onChange={e=>setSelected(e.target.checked?[...selected,a.id]:selected.filter(id=>id!==a.id))}/>
                       　档案 {i+1}　{receipt?(receipt.mode==='daily'?'已转入日常':'已留作纪念')+' · '+receipt.date:preview.length+' 条'}
                        {preview.map(({note},j)=><span key={j} className="block text-stone-600">{note.kind} · {note.text}</span>)}
                    </label>;
                })}
                <label className="block">发生日<input type="date" className={field} value={date} onChange={e=>setDate(e.target.value)}/></label>
                <select aria-label="转入方式" className={field} value={mode} onChange={e=>setMode(e.target.value as Transfer['mode'])}>
                    <option value="keepsake">创作纪念 · 不进入日常</option><option value="daily">转入本人日常 · 保留知情方式</option>
                </select>
                <button className={button} disabled={!selected.length||!date} onClick={()=>void run(async()=>{
                    const count=await transferArchives(entry,rows,selected,owner,date,mode);setSelected([]);return '本次保存 '+count+' 份，已有记录已跳过';
                })}>确认所选档案</button>
            </section>}
        </fieldset>
    </div>;
}
