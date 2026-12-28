import { describe, expect, it } from 'vitest';
import type { CharacterProfile, Message } from '../types';
import { fitCoreContext, fitDepthEntries, fitReplyHistory } from './replyBudget';
import { classifyReplyError, getReplyIssue, hasNewAssistantReply, restoreReplyIssue, setReplyIssue } from './chatReplyIssue';
import { shortReplyRange } from './chatContextRange';

const rows = Array.from({ length: 5000 }, (_, i) => ({
    charId: 'a', id: i + 1, role: 'user', type: 'text', content: 'hello', timestamp: i,
} as Message));
const overflow = "API Error 400: Input context length exceeds the model's supported limit.";

describe('Long private conversations and meeting recovery', () => {
    it('distinguishes a provider input refusal from output or unrelated 400 errors', () => {
        expect(classifyReplyError(new Error(overflow), 'REQUEST')).toBe('CONTEXT');
        expect(classifyReplyError({ code: 'context_length_exceeded' }, 'CLOUD')).toBe('CONTEXT');
        expect(classifyReplyError('模型达到输出 Token 上限', 'REQUEST')).toBe('OUTPUT');
        expect(classifyReplyError('API Error 400: malformed body', 'REQUEST')).toBe('REQUEST');
        expect(classifyReplyError('QuotaExceededError', 'PROCESS')).toBe('STORAGE');
    });

    it('recovers a hidden error without copying the provider response or reviving a dismissed banner', () => {
        const diagnostic = { ...rows[0], charId: 'hidden', role: 'system', content: '[回复处理失败: ' + overflow + ' PRIVATE]' } as Message;
        restoreReplyIssue('hidden', [diagnostic]);
        expect(getReplyIssue('hidden')?.code).toBe('CONTEXT');
        expect(getReplyIssue('hidden')?.canShorten).toBe(true);
        expect(JSON.stringify(getReplyIssue('hidden'))).not.toContain('PRIVATE');
        expect(getReplyIssue('other')).toBeNull();
        setReplyIssue('hidden', null);
        restoreReplyIssue('hidden', [diagnostic]);
        expect(getReplyIssue('hidden')).toBeNull();
    });

    it('limits retry history without widening a breakpoint, a memory watermark or a smaller manual limit', () => {
        const c = { id: 'a', contextRangeMode: 'adaptive', autoArchiveEnabled: true, contextUserStartMessageId: 20 } as CharacterProfile;
        const short = shortReplyRange(rows.slice(-48), c, 100);
        expect(short.messages).toHaveLength(24);
        expect(short.userBreakpointExpired).toBe(false);
        expect(shortReplyRange(rows, c, 4996).messages).toHaveLength(4);
        expect(shortReplyRange(rows, { ...c, contextUserStartMessageId: 5000 }, 0).messages).toHaveLength(1);
        expect(shortReplyRange(rows, { ...c, contextRangeMode: 'manual', contextLimit: 10 }, 4996).messages).toHaveLength(10);
        expect(shortReplyRange(rows, { ...c, id: 'b' }, 0).messages).toHaveLength(0);
        expect(rows).toHaveLength(5000);
    });

    it('does not count old, hidden or unrelated rows as a new private reply', () => {
        const a = { ...rows[1], role: 'assistant' } as Message;
        expect(hasNewAssistantReply([a], 'a', 2)).toBe(false);
        expect(hasNewAssistantReply([a], 'b', 1)).toBe(false);
        expect(hasNewAssistantReply([{ ...a, content: '  ' }, { ...a, metadata: { source: 'date' } }], 'a', 1)).toBe(false);
        expect(hasNewAssistantReply([a], 'a', 1)).toBe(true);
    });

    it('bounds oversized memory sections and worldbook inserts, preserving small sections and original data', () => {
        const large = '旧'.repeat(200000);
        const full = 'identity' + large + 'rules';
        const result = fitCoreContext(full, [8, full.length - 5], 'compact');
        expect(result.length).toBeLessThanOrEqual(12000);
        expect(result.startsWith('identity')).toBe(true);
        expect(result.endsWith('rules')).toBe(true);
        expect(fitCoreContext(full, [])).toBe(full);
        const depth = [{ content: large, position: 4 }];
        expect(fitDepthEntries(depth, 'compact')[0].content.length).toBeLessThanOrEqual(2500);
        expect(depth[0].content).toBe(large);
    });

    it('budgets by text size before peek flattens records and never slices a current user message', () => {
        const recent = rows.slice(-50).map(r => ({ role: r.role, content: '旧'.repeat(3000) }));
        const kept = fitReplyHistory(recent, 'standard');
        expect(kept.length).toBeLessThan(50);
        expect(kept.at(-1)).toBe(recent.at(-1));
        const latest = { role: 'user', content: '新'.repeat(15000) };
        expect(fitReplyHistory([...recent, latest], 'compact', true)).toEqual([latest]);
        expect(fitReplyHistory([latest], 'compact')[0].content.length).toBeLessThanOrEqual(9000);
        expect(latest.content.length).toBe(15000);
    });
});
