import type { PresetSwitchPatch } from './apiPresetSwitch';
import { completeChat } from './chatCompletionClient';
import { completionOutcome } from './completionOutcome';

export const uses = {
    chat: '短聊', longInput: '见面长输入', longOutput: '见面长输出', stream: '流式',
    summary: '摘要', vector: '向量', tools: '工具', image: '图片', voice: '语音',
};
export type Use = keyof typeof uses;
type Route = { version: string; config: PresetSwitchPatch; passed: Set<Use> };
type Probe = (use: Use, config: PresetSwitchPatch) => Promise<any>;
type Binding = Partial<Record<'chat' | 'date', Route>>;

export function validSample(use: Use, result: any, model: string) {
    if (!result || result.model !== model) return false;
    if (use === 'vector') return Array.isArray(result.vector) && result.vector.length === result.dimensions &&
        result.dimensions > 0 && result.vector.every(Number.isFinite);
    if (use === 'image' || use === 'voice') return result.decoded === true && result.bytes > 0;
    if (use === 'tools') return result.function === 'echo' && result.args?.text === 'OK';
    if (!result.complete || typeof result.text !== 'string') return false;
    if (use === 'summary') {
        try { const item = JSON.parse(result.text); return item.fact === '蓝伞' && item.source === 1; }
        catch { return false; }
    }
    if (use === 'longOutput') return result.text.length >= 1024 && result.text.endsWith('END');
    return result.text.trim() === 'OK';
}

// Real probes are only reachable by a separate, explicit action in Settings.
const liveProbe: Probe = async (use, cfg) => {
    if (!['chat', 'longInput', 'longOutput', 'stream', 'summary'].includes(use)) return null;
    const prompt = use === 'longInput' ? '样本'.repeat(8000) + '\n请只回答 OK'
        : use === 'longOutput' ? '请重复书写“蓝伞”六百次，最后写 END。'
        : use === 'summary' ? '1. 门后有蓝伞。提取物品和来源，仅输出 {"fact":"蓝伞","source":1}'
        : 'Reply with exactly OK';
    const data = await completeChat(cfg, {
        model: cfg.model, stream: use === 'stream', temperature: cfg.temperature,
        messages: [{ role: 'user', content: prompt }], max_tokens: use === 'longOutput' ? 4096 : 128,
    }, { maxRetries: 0, timeoutMs: 90000, meta: { purpose: '候选连接验证', appName: '设置' } });
    return { model: data.model, complete: completionOutcome(data).reason === 'stop' &&
        (use !== 'stream' || data.__verifiedStream === true), text: data.choices?.[0]?.message?.content };
};

export class CandidateRoutes {
    private candidate?: Route;
    private active: Binding = {};
    private previous?: Binding;
    private serial = new Map<Use, number>();
    constructor(private probe: Probe = liveProbe) {}
    edit(config: PresetSwitchPatch) {
        this.candidate = { config: { ...config }, version: crypto.randomUUID(), passed: new Set() };
        return this.candidate.version;
    }
    async test(use: Use) {
        const c = this.candidate;
        if (!c) return false;
        const id = (this.serial.get(use) || 0) + 1;
        this.serial.set(use, id);
        c.passed.delete(use);
        try {
            const res = await this.probe(use, { ...c.config });
            if (this.candidate !== c || id !== this.serial.get(use) || !validSample(use, res, c.config.model)) return false;
            c.passed.add(use);
            return true;
        } catch { return false; }
    }
    enable(surface: 'chat' | 'date', version: string) {
        const c = this.candidate;
        const required: Use[] = surface === 'chat' ? ['chat'] : ['longInput','longOutput'];
        if (c?.config.stream) required.push('stream');
        if (!c || c.version !== version || !required.every(k => c.passed.has(k))) return false;
        this.previous = this.active;
        this.active = { ...this.active, [surface]: { ...c, passed: new Set(c.passed) } };
        return true;
    }
    follow(surface: 'chat' | 'date') {
        this.previous = this.active;
        this.active = { ...this.active };
        delete this.active[surface];
    }
    undo() {
        if (this.previous) this.active = this.previous;
        this.previous = undefined;
    }
    resolve<T extends object>(surface: 'chat' | 'date', fallback: T) {
        const slot = this.active[surface];
        return { config: { ...fallback, ...slot?.config }, version: slot?.version ?? 'default' };
    }
}
// Isolated simulations use their own instance. No receipts or credentials are
// written into saved presets, background Workers, analytics or diagnostics.
export const localRoutes = new CandidateRoutes();
