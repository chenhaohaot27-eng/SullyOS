import React, { useEffect, useState } from 'react';
import { closeTurn, lookupTurn, saveReceived, type Turn } from '../utils/replyJournal';

export function ReplyRecovery({ actor, surface, refresh }: {
    actor: string; surface: Turn['surface']; refresh?: () => void;
}) {
    const [item, setItem] = useState<Turn>();
    const [failed, setFailed] = useState(false);
    useEffect(() => {
        let alive = true;
        const check = () => lookupTurn(actor, surface).then(v => {
            if (alive) setItem(v);
        }).catch(() => {});
        void check();
        window.addEventListener('focus', check);
        return () => { alive = false; window.removeEventListener('focus', check); };
    }, [actor, surface]);
    if (!item || item.actor !== actor || !['pending','received'].includes(item.state)) return null;
    const stop = async () => {
        if (!confirm('仅停止接收本次结果。服务端可能仍在处理，请先核对进度和费用。确定停止吗？')) return;
        try { await closeTurn(item, 'stopped'); setItem(undefined); refresh?.(); }
        catch { setFailed(true); }
    };
    const retry = async () => {
        try { await saveReceived(item); setItem(undefined); refresh?.(); }
        catch { setFailed(true); }
    };
    return <details className="max-h-48 overflow-auto rounded-xl bg-white text-slate-700 text-xs p-2">
        <summary>{item.text ? '查看待保存回复' : '查看待确认任务'}</summary>
        <p>请求 {item.request} · {new Date(item.started).toLocaleString()}</p>
        {item.text && <textarea aria-label="待保存正文" readOnly value={item.text} className="w-full" />}
        {item.text && surface === 'chat' && <button onClick={retry} type="button">只保存文字，不执行动作</button>}
        {item.text && surface === 'date' && <p>在原场次再次点击原操作，只重试保存。</p>}
        <button className="mx-2" type="button" onClick={() => void lookupTurn(actor, surface).then(setItem)}>查询本地状态</button>
        <button type="button" onClick={stop}>停止接收</button>
        {failed && <p>状态已变化或空间不足，未覆盖记录。请先复制保留正文。</p>}
    </details>;
}
