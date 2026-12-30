export interface RequestLimits {
    bytes?: number;
    context?: number;
    imageBytes?: number;
}

// The relay may impose a tighter window than the upstream model. Scope
// overrides by endpoint and model, never by API credential or output length.
function budgetKey(endpoint:string,model:string) {
    try {
        const url=new URL(endpoint);
        return 'lemuria.context.'+JSON.stringify([url.origin,url.pathname.replace(/(?:\/chat\/completions)?\/+$/,'').replace(/\/chat\/completions$/,''),model.trim()]);
    } catch { return ''; }
}
export function configuredWindow(endpoint:string,model:string) {
    try {
        const value=Number(localStorage.getItem(budgetKey(endpoint,model)));
        if (Number.isSafeInteger(value) && value>=1024) return value;
    } catch { /* Worker or disabled storage */ }
    return undefined;
}
export function saveWindow(endpoint:string,model:string,value:string) {
    const key=budgetKey(endpoint,model);
    if (!key || !model.trim()) return;
    if (!value.trim()) localStorage.removeItem(key);
    else if (Number.isSafeInteger(+value) && +value>=1024) localStorage.setItem(key,value);
    else throw Error('请填写至少 1024 的整数，或留空');
}
export function requestLimits(endpoint:string,model:string,override?:RequestLimits):RequestLimits {
    // Unknown relay limits use an explicit local safety budget, not a claim
    // about what a provider supports.
    return {context:configuredWindow(endpoint,model) ?? 128000, ...override};
}

const encoder = new TextEncoder();
const byteLength = (value: string) => encoder.encode(value).byteLength;
const MiB = 1024 * 1024;

// Protect the whole current turn (including its attachments and tool results).
// Context is a conservative estimate, never derived from max_tokens.
export function fitRequest(input: Record<string, any>, limits: RequestLimits = {}) {
    const rows: any[] = (input.messages || []).slice();
    const reserve = Number(input.max_completion_tokens ?? input.max_tokens ?? (limits.context ? 4096 : 0));
    if (!Number.isFinite(reserve) || reserve<0 || (limits.context && reserve>=limits.context)) throw Error('LOCAL_CONTEXT');
    let start = rows.length - 1;
    while (start > 0 && rows[start].role !== 'user') start--;
    while (start > 0 && rows[start - 1].role === 'user') start--;
    let images = 0;
    const sent=new Set<string>();
    const visual=new Map<any,number>();
    for (let i = rows.length - 1; i >= 0; i--) {
        const row = rows[i];
        if (!Array.isArray(row.content)) continue;
        const content = row.content.map((part: any) => {
            if (part?.type !== 'image_url' && !part?.image_url) return part;
            const n = byteLength(JSON.stringify(part));
            const url=part.image_url?.url ?? part.image_url;
            const repeated=i<start && row.role!=='system' && typeof url==='string' && sent.has(url);
            if (!repeated && images + n <= (limits.imageBytes ?? 12 * MiB)) {
                if (typeof url==='string') sent.add(url);
                // Encoded media counts against upload size, not text tokens.
                visual.set(part,n);
                images += n;
                return part;
            }
            if (i >= start || row.role === 'system') throw new Error('LOCAL_ATTACHMENT');
            return { type: 'text', text: '（历史图片已省略）' };
        });
        rows[i] = { ...row, content };
    }
    const bytes = limits.bytes ?? 16 * MiB;
    const max = limits.context ? (limits.context-reserve)*2 : Infinity;
    const adjustment=(row:any) => Array.isArray(row.content) ? row.content.reduce((sum:number,part:any)=>
        sum+(visual.has(part) ? 2*(part.image_url?.detail==='low'?256:1536)-visual.get(part)! : 0),0) : 0;
    const body = { ...input, messages: rows };
    let total = byteLength(JSON.stringify(body));
    let weighted = total+rows.reduce((n,row)=>n+adjustment(row),0);
    if (total>bytes || weighted>max) {
        // Drop entire old turns. A tool result never survives without its call.
        let i = 0;
        while ((total>bytes || weighted>max) && i < start) {
            if (rows[i].role !== 'user') { i++; continue; }
            let end = i + 1;
            while (end < start && rows[end].role !== 'user') end++;
            const turn = rows.slice(i, end);
            if (turn.some(row => row.role === 'system' || row.role === 'developer')) { i = end; continue; }
            const removed=byteLength(JSON.stringify(turn))-1;
            total-=removed;
            weighted-=removed+turn.reduce((n,row)=>n+adjustment(row),0);
            rows.splice(i, end - i);
            start -= end - i;
        }
    }
    const serialized = JSON.stringify(body);
    const size = byteLength(serialized);
    const estimate=Math.ceil((size+rows.reduce((n,row)=>n+adjustment(row),0))/2);
    if (size>bytes || (limits.context && estimate+reserve>limits.context)) throw new Error(size > bytes ? 'LOCAL_SIZE' : 'LOCAL_CONTEXT');
    return { body, serialized, bytes: size, estimatedTokens:estimate+reserve, estimatedInput:estimate, reserve };
}

export function checkNativeRequest(body: unknown) {
    const serialized = JSON.stringify(body);
    if (byteLength(serialized) > 16 * MiB) throw new Error('LOCAL_SIZE');
    return serialized;
}
