import type { Message } from '../types';

// Only fixed labels cross into the banner. Never surface provider bodies, keys or chat text.
export const labels = {
    REMOTE_EDIT: '当前云端回复无法安全替换原稿，已保留原回复，未发送重写请求。',
    STALE: '场次或任务已变更，旧回复未写入。',
    LOCAL_ATTACHMENT: '本轮附件过大，尚未发出。请缩小图片或移除部分附件。',
    LOCAL_SIZE: '精简历史后请求体仍过大，尚未发出。请检查附件和长文。',
    LOCAL_CONTEXT: '预计输入和输出预留超过上限，尚未发出。请精简设定或减少输出预留。',
    EXTERNAL: '接口无法下载外链文件，请检查图片权限或改用本地图片。',
    QUOTA: '本次请求被拒绝，请检查接口余额或配额。',
    PENDING: '请求已发出，结果尚未确认。请先查看进度，避免重复发送。',
    SAVE: '回复已收到，暂时没存好。请重试保存。',
    ARCHIVE: '有一段记忆尚未整理，聊天可继续。请稍后补整理。',
    CONTEXT: '本次输入超过模型的上下文上限。',
    SIZE: '请求内容过大，可能包含较长的历史或附件。',
    OUTPUT: '模型用尽输出额度，未返回正文。',
    BOUNDARY: '无法安全分离思考与正文，已拦截本轮输出。',
    EMPTY: '本轮没有生成可显示的回复。如已执行操作，请勿重复。',
    STORAGE: '设备存储空间不足，回复可能未保存。',
    AUTH: '该角色使用的接口拒绝了访问，请检查接口设置。',
    RATE: '接口限流或额度不足，请稍后再试。',
    NETWORK: '连接中断或超时，请先确认是否已有回复。',
    PREPARE: '准备这轮对话时出错，请检查角色设置和近期附件。',
    REQUEST: '请求未完成，可查看「API 调用记录」。',
    PROCESS: '处理或保存回复时出错，请先检查是否已有回复。',
    CLOUD: '云端未能送达回复，请先检查是否有迟到的消息。',
    NO_INPUT: '当前可用范围内没有待回复的消息，未发起请求。',
};
export type ReplyIssueCode = keyof typeof labels;
export type ReplyStage = 'PREPARE' | 'REQUEST' | 'PROCESS' | 'CLOUD';

export function classifyReplyError(error: unknown, fallback: ReplyStage): ReplyIssueCode {
    const e = error as { name?: string; code?: string; status?: number; message?: string } | null;
    const detail = [e?.code, e?.name, e?.status, e?.message ?? (typeof error === 'string' ? error : '')].join(' ');
    if (e?.message && ['LOCAL_ATTACHMENT','LOCAL_SIZE','LOCAL_CONTEXT','PENDING','SAVE','ARCHIVE','STALE','EMPTY'].includes(e.message)) return e.message as ReplyIssueCode;
    if (/(?:image|file|外链|图片|download|fetch url).{0,180}(?:403|forbidden|access denied)|403.{0,180}(?:image|download|外链|图片)/i.test(detail)) return 'EXTERNAL';
    if (/insufficient_quota|insufficient balance|credit balance|余额不足|额度不足/i.test(detail)) return 'QUOTA';
    if (/QuotaExceededError|存储空间不足/i.test(detail)) return 'STORAGE';
    if (/LLM_REPLY_BOUNDARY|无法可靠分离思考/.test(detail)) return 'BOUNDARY';
    if (/输出\s*token\s*上限|output token limit/i.test(detail)) return 'OUTPUT';
    if (/context[_ -](length[_ -]exceed(?:s|ed)|window[_ -]exceed(?:s|ed))|maximum context length|prompt is too long|input (?:is )?too long|too many input tokens|input token count.{0,50}exceeds|(?:上下文|输入长度|输入内容).{0,16}(?:超限|超过|过长|太长)/i.test(detail)) return 'CONTEXT';
    if (/\b413\b|(?:request|payload|entity|body).{0,24}too large|请求体过大|invalid string length/i.test(detail)) return 'SIZE';
    if (/\b(?:401|403)\b|invalid_api_key/i.test(detail)) return 'AUTH';
    if (/\b429\b|rate_limit_exceeded|insufficient_quota/i.test(detail)) return 'RATE';
    if (/interrupted|断流|failed to fetch|load failed|networkerror|timed? ?out|超时|网络连接中断/i.test(detail)) return 'NETWORK';
    return fallback;
}

export const isReplyDiagnostic = (m: Message) =>
    m.role === 'system' && /^\[(?:回复处理失败|即时对话没能完成)[:：]/.test(m.content);

export const hasNewAssistantReply = (rows: Message[], charId: string, baseline: number) =>
    rows.some(m => m.charId === charId && !m.groupId && m.id > baseline && m.role === 'assistant'
        && m.metadata?.source !== 'date' && m.metadata?.source !== 'call'
        && m.metadata?.source !== 'story_theater_memory' && (m.type !== 'text' || !!m.content.trim()));

// Failures can arrive while another chat is mounted. Keep a small, per-character
// session snapshot. A cleared entry prevents reloadMessages from reviving an old error.
type Issue = { code: ReplyIssueCode; message: string; canShorten: boolean; short: boolean };
const issues = new Map<string, Issue | null>();
const listeners = new Set<() => void>();
export function subscribeReplyIssues(notify: () => void) {
    listeners.add(notify);
    return () => { listeners.delete(notify); };
}
export const getReplyIssue = (id?: string | null) => id ? issues.get(id) ?? null : null;

export function setReplyIssue(id: string, code: ReplyIssueCode | null, short = false) {
    const canShorten = !short && ['CONTEXT', 'SIZE', 'PREPARE', 'REQUEST', 'BOUNDARY', 'EMPTY'].includes(code ?? '');
    issues.set(id, code ? { code, message: labels[code], canShorten, short } : null);
    listeners.forEach(notify => notify());
}

// Recover a previously hidden failure on first open, before hideSystemLogs strips it.
export function restoreReplyIssue(id: string, recent: Message[]) {
    if (issues.has(id)) return;
    const last = recent[recent.length - 1];
    if (!last || last.charId !== id || !isReplyDiagnostic(last)) return;
    setReplyIssue(id, classifyReplyError(last.content, last.content.startsWith('[即时') ? 'CLOUD' : 'REQUEST'));
}
