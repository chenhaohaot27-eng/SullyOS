import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { ApiPreset } from '../types';
import { configFromPreset, type PresetSwitchPatch } from '../utils/apiPresetSwitch';
import { localRoutes, uses, type Use } from '../utils/candidateRoute';

export function CandidateConnection({ presets, draft }: { presets: ApiPreset[]; draft: PresetSwitchPatch }) {
    const [source, setSource] = useState('');
    const [target, setTarget] = useState<'chat' | 'date'>('chat');
    const [result, setResult] = useState<Partial<Record<Use, string>>>({});
    const [notice, setNotice] = useState('');
    const preset = presets.find(p => p.id === source);
    const candidate = preset ? configFromPreset(preset) : draft;
    const config = useMemo(() => ({ ...candidate, stream: !!candidate.stream }), [
        source, candidate.model, candidate.baseUrl, candidate.apiKey, candidate.apiFormat,
        candidate.temperature, candidate.stream, candidate.geminiNonStream,
    ]);
    const version = useRef('');
    useEffect(() => {
        version.current = localRoutes.edit(config);
        setResult({});
        setNotice('');
    }, [config]);
    const check = async (use: Use) => {
        const token = version.current;
        if (!window.confirm('将向候选站发送一次虚构的' + uses[use] + '样本，可能产生费用。继续吗？')) return;
        setResult(r => ({ ...r, [use]: '验证中' }));
        const ok = await localRoutes.test(use);
        if (token === version.current) setResult(r => ({ ...r, [use]: ok ? '通过' : '未通过' }));
    };
    const required: Use[] = target === 'chat' ? ['chat'] : ['longInput','longOutput'];
    if (config.stream) required.push('stream');
    return <details className="my-3 rounded-2xl border border-slate-200 p-3 text-xs text-slate-700">
        <summary className="font-bold">候选中转站 · 仅本页有效</summary>
        <div className="mt-3 space-y-3">
            <select className="w-full p-2 rounded-xl" value={source} onChange={e => setSource(e.target.value)}>
                <option value="">独立填写（使用上方草稿）</option>
                {presets.map(p => <option key={p.id} value={p.id}>使用预设快照 · {p.name}</option>)}
            </select>
            <select className="w-full p-2 rounded-xl" value={target} onChange={e => { setTarget(e.target.value as 'chat' | 'date'); setNotice(''); }}>
                <option value="chat">短聊</option><option value="date">见面</option>
            </select>
            <p>启用后，本页所有角色后续的本地{target === 'chat' ? '聊天' : '见面'}的纯文字请求使用 {candidate.model || '未选模型'}。在途请求、图片、后台和其他用途不变。刷新后跟随默认。</p>
            {required.map(use => <button key={use} type="button" disabled={!config.apiKey || !config.baseUrl || !config.model || result[use] === '验证中'}
                className="block text-primary disabled:opacity-50" onClick={() => void check(use)}>验证{uses[use]}（可能计费） · {result[use] || '待验证'}</button>)}
            <div className="flex justify-between">
                <button type="button" disabled={!required.every(k => result[k] === '通过')} className="font-bold disabled:opacity-40"
                    onClick={() => setNotice(localRoutes.enable(target, version.current) ? '已启用候选快照' : '请重新验证')}>启用此用途</button>
                <button type="button" onClick={() => { localRoutes.follow(target); setNotice('已跟随默认'); }}>跟随默认</button>
                <button type="button" onClick={() => { localRoutes.undo(); setNotice('已撤回上次更改'); }}>撤回</button>
            </div>
            <label className="flex gap-2"><input type="checkbox" defaultChecked={localStorage.getItem('lemuria_reply_guard') !== 'off'}
                onChange={e => localStorage.setItem('lemuria_reply_guard', e.target.checked ? 'on' : 'off')} />私聊本地请求保护（关闭后无法补存）</label>
            <p role="status">{notice}</p>
        </div>
    </details>;
}
