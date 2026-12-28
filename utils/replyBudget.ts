// Soft limits in JS text units, not provider token counts. Apply only to an
// outgoing copy. Never trim the current user's input or rewrite stored messages.
export type ReplyBudget = 'standard' | 'compact';
const skipped = '\n[…本轮省略部分旧资料…]\n';
export function excerpt(value: string, max: number): string {
    if (value.length <= max) return value;
    const available = Math.max(0, max - skipped.length);
    let start = Math.floor(available * .4);
    let end = value.length - (available - start);
    // Don't split surrogate pairs at the two cut points.
    if (/[\uD800-\uDBFF]/.test(value.charAt(start - 1))) start--;
    if (/[\uDC00-\uDFFF]/.test(value.charAt(end))) end++;
    return value.slice(0, start) + skipped + value.slice(end);
}

// Bound memory, worldbooks and persona separately, at builder-owned offsets.
// Small sections keep all their space; share the rest among the longest sections.
export function fitCoreContext(text: string, ends: number[], mode?: ReplyBudget) {
    if (!mode) return text;
    let remaining = mode === 'compact' ? 12000 : 48000;
    if (text.length <= remaining) return text;
    const sections = [...ends, text.length].map((end, i) => text.slice(i ? ends[i - 1] : 0, end));
    const order = sections.map((_, i) => i).sort((a, b) => sections[a].length - sections[b].length);
    order.forEach((i, n) => {
        sections[i] = excerpt(sections[i], Math.floor(remaining / (order.length - n)));
        remaining -= sections[i].length;
    });
    return sections.join('');
}

type Turn = { role: string; content: any };
function turnSize(m: Turn): number {
    if (typeof m.content === 'string') return m.content.length + 12;
    if (!Array.isArray(m.content)) return 12;
    // Count actual multimodal parts separately from text. Do not slice image URLs.
    return m.content.reduce((n: number, part: any) =>
        n + (typeof part === 'string' ? part.length : typeof part?.text === 'string' ? part.text.length : 2400), 12);
}

export function fitReplyHistory<T extends Turn>(rows: T[], mode?: ReplyBudget, protectLastInput = false): T[] {
    if (!mode || !rows.length) return rows;
    let left = mode === 'compact' ? 9000 : 48000;
    let required = rows.length;
    if (protectLastInput) {
        for (let i = rows.length - 1; i >= 0; i--) {
            if (rows[i].role === 'user') { required = i; break; }
        }
    }
    for (let i = rows.length - 1; i >= 0; i--) {
        const size = turnSize(rows[i]);
        if (i < required && size > left) {
            if (i === rows.length - 1 && typeof rows[i].content === 'string') {
                return [{ ...rows[i], content: excerpt(rows[i].content, left - 12) }];
            }
            return rows.slice(i + 1);
        }
        left -= size;
    }
    return rows;
}

// Depth entries are inserted after history selection and may use any message
// role. Bound their text before insertion so the actual user turn stays intact.
export function fitDepthEntries<T extends { content: string }>(entries: T[], mode?: ReplyBudget): T[] {
    if (!mode || !entries.length) return entries;
    let left = mode === 'compact' ? 2500 : 12000;
    if (entries.reduce((sum, e) => sum + e.content.length, 0) <= left) return entries;
    const result: T[] = [];
    for (const entry of entries) {
        if (left < 64) break;
        const content = excerpt(entry.content, left);
        result.push({ ...entry, content });
        left -= content.length;
    }
    return result;
}
