import type { CharacterProfile, GroupProfile, Message, StoryTheaterEntry } from '../types';
import { getCharNameById } from './charNameRegistry';
import { messageLogText } from './groupChat/format';

type Actor = Pick<CharacterProfile, 'id' | 'name'>;
export const evidence = ['亲历', '目击', '旁听', '转述', '推测', '心事'] as const;
export type Note = { owner: string; peer?: string; kind: typeof evidence[number]; text: string };
// iPhone acceptance release: keep new fact and relationship injection in
// local development until call and push delivery have passed handoff checks.
export const allowCallAndPushState = import.meta.env?.DEV === true;
export const NORMAL_CHAT_STYLE = '\n【当前是手机聊天】只发送对方能在聊天气泡中读到的话。经历只影响态度，别续写场景、旁白、第三人称动作或舞台说明。表情、正常括号、既有功能标签及指定翻译格式照常。\n';
const clean = (s: string) => s.replace(/[\r\n|<>]/g, ' ').trim().slice(0, 180);
export function unverifiedPast(text:string) {
    return /以前|小时候|当年|曾经|从前|那年|当初|几年前|上辈子|过去我们|记得那|那次我们|梦到|梦见|假如|幻想|想象/.test(text);
}
export function memoryInstruction(cast: Actor[]) {
    return [
        '【个人经历附录】所有正文和附加栏目写完后，最后另起一行输出一组 <memories> 和 </memories>，其中每行四列，半角竖线分隔：',
        '知情人编号|亲历/目击/旁听/转述/推测/心事（只选一种）|互动对象编号或-|第一人称简记',
        '编号：' + cast.map((a, i) => 'P' + (i + 1) + '=' + clean(a.name)).join('，'),
        '只记录本层新进展，不以回忆、设想、梦境或转述补写共同前史。每条只限本轮实际发生且该人能知晓的事。缺席、离开、没听见、仅被提及的人不写。单独对话和内心不可分享。自己的心事独立一条；转述只写听到的版本和来源。不得把猜测写成事实。',
        '按人设分别记下人物之间的具体承诺、时间、态度变化及对象。双方分别判断，不对称，不要求玩家在场。每人至多四条，每条少于100字。无可记内容则标签内留空。不要复述格式说明。',
    ].join('\n');
}
export function splitExperience(raw: string, cast: Actor[]) {
    const content = raw.replace(/<memories\b[^>]*>[\s\S]*?(?:<\/memories\s*>|$)/gi, '').trim();
    const chunks = [...raw.matchAll(/<memories>([\s\S]*?)<\/memories\s*>/gi)];
    const oneBlock = chunks.length === 1 && (raw.match(/<memories\b/gi) || []).length === 1;
    const notes: Note[] = [];
    const actor = (token: string) => /^P[1-9]\d*$/.test(token) ? cast[Number(token.slice(1)) - 1] : undefined;
    if (oneBlock) {
        for (const line of chunks[0][1].split('\n')) {
            const cols = line.split('|').map(x => x.trim());
            if (cols.length !== 4) continue;
            const [who, kind, other, text] = cols;
            const owner = actor(who)?.id, peer = actor(other)?.id;
            if (!owner || (other !== '-' && (!peer || peer === owner)) || !evidence.includes(kind as Note['kind'])
                || !text || /[<>]/.test(text) || text.length > 180 || notes.filter(n => n.owner === owner).length >= 4) continue;
            notes.push({ owner, kind: kind as Note['kind'], ...(peer ? { peer } : {}), text });
        }
    }
    return { content, notes, complete: oneBlock && (!chunks[0][1].trim() || notes.length > 0) };
}

// Never infer visibility from the cast, a chapter title, an archive or a name match.
export function notesFor(message: Message, owner: string, entry: StoryTheaterEntry, withinStory = false, forEditing=false): Note[] {
    if (message.charId !== 'story-theater:' + entry.id || message.metadata?.source !== 'story_theater'
        || !entry.characterIds.includes(owner) || (!withinStory && entry.writesToCharacterMemory !== true && message.metadata?.shareExperience !== true)) return [];
    const rows = message.metadata?.personalNotes;
    return Array.isArray(rows) ? rows.filter(n => n?.owner === owner && evidence.includes(n.kind)
        && typeof n.text === 'string' && n.text.trim()
        && (forEditing || message.metadata?.notesConfirmed || !['亲历','目击'].includes(n.kind) || !unverifiedPast(n.text))
        && (!n.peer || entry.characterIds.includes(n.peer))) : [];
}
export const describeNote = (note: Note) => {
    const peer = getCharNameById(note.peer);
    return '[' + note.kind + (peer ? ' · 对' + peer : '') + '] ' + clean(note.text);
};
export const legacyMirror = (m: Message) => m.metadata?.source === 'story_theater_memory';
export const canReadGroup = (m: Message, owner: string) =>
    !!owner && (Array.isArray(m.metadata?.groupAudience) ? m.metadata.groupAudience.includes(owner)
        : m.metadata?.groupAudience === undefined && m.role === 'assistant' && m.charId === owner);
export const publicToAll = (m: Message, members: string[]) => members.length > 0 && members.every(id => canReadGroup(m, id));
export const plainChat = (m: Message) => !legacyMirror(m) && !['date', 'story_theater'].includes(m.metadata?.source);

// Use actual words from a meeting, never an assistant turn as an example of texting.
export function meetingText(m: Message) {
    const text = messageLogText(m).replace(/<([a-z_]+)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
        .replace(/~~[\s\S]*?~~|\*[^*\n]+\*/g, ' ').trim();
    const quotes = [...text.matchAll(/[“「]([^”」\n]{1,300})[”」]/g)].map(x => x[1]);
    const words = quotes.length ? quotes.join(' / ') : text.replace(/[（(][^）)\n]{2,200}[）)]/g, '').trim();
    return words.length > 240 ? words.slice(0, 86) + '…' + words.slice(-150) : words;
}

export function stripObviousNarration(text: string, name: string) {
    // Only a standalone stage direction paired with direct speech. Never rewrite commands,
    // normal parentheses, quotations inside a sentence, or delete a reply without dialogue.
    if (typeof text !== 'string' || /[<>\[\]]|%%BILINGUAL%%/.test(text)) return text;
    const start = name ? name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '|' : '';
    const stage = new RegExp('^(?:' + start + '他|她)(?:轻轻|慢慢|忽然|又|微微|低头|抬头|低下|抬起|看了|望着|垂下|笑了|叹了|沉默|拿起|放下|摸了|转过|伸手|推开|点了|靠在|盯着|勾起)[^“「”」\\n]{0,85}[。！：]$');
    const parts = text.trim().split(/\n+/).map(s => s.trim());
    if (parts.length !== 2 || !stage.test(parts[0])) return text;
    return parts[1].match(/^(?:“([^“”]+)”|「([^「」]+)」)$/)?.slice(1).find(Boolean) || text;
}

type Row = { t: number; line: string; story?: boolean; id?: number };
function recall(rows: Row[], query: string, max: number) {
    const words = new Set<string>();
    for (const m of query.slice(-350).matchAll(/(?=([\u3400-\u9fff]{2}))|[a-z0-9]{3,}/gi)) words.add(m[1] || m[0]);
    return rows.map(r => ({ ...r, score: [...words].filter(w => r.line.includes(w)).length
        + (/承诺|约定|答应|归还|保密|取消|改期/.test(r.line) ? 1 : 0) }))
        .sort((a,b) => b.score - a.score || b.t - a.t).slice(0, max).sort((a,b) => a.t - b.t);
}

interface RecallOptions {
    story?: StoryTheaterEntry; excludeId?: number; groupId?: string; groups?: GroupProfile[];
    includeGroups?: boolean; includeDates?: boolean; sinceId?: number;
}

export async function personalRecords(owner: string, query: string, options: RecallOptions = {}): Promise<Row[]> {
    if (typeof indexedDB === 'undefined') return [];
    const { DB } = await import('./db');
    const current = options.story;
    const daily = !current || current.writesToCharacterMemory === true || current.carryCharacterMemory === true;
    const stories = daily ? await DB.getStoryTheaters() : current ? [current] : [];
    const rows: Row[] = [];
    const { memoryTimestampForCharacter } = await import('./storyTheater');
    for (const entry of stories) {
        if (!Array.isArray(entry.characterIds) || !entry.characterIds.includes(owner)) continue;
        const same = entry.id === current?.id;
        // Only retain the actor's small excerpts in memory, not the story bodies.
        await DB.scanStoryNotes('story-theater:' + entry.id, owner, m => {
            if (m.groupId || m.id === options.excludeId || m.id < (options.sinceId || 0) || m.timestamp > Date.now()) return;
            const t = entry.writesToCharacterMemory ? memoryTimestampForCharacter(entry, owner, m.timestamp) : m.timestamp;
            if (!same && t > Date.now()) return;
            const direct = notesFor(m, owner, entry, same);
            for (const n of direct) rows.push({ t, id: m.id, story: true, line: '[剧情]' + describeNote(n) });
            if (!same && !direct.length && m.metadata?.theaterArchived && Array.isArray(m.metadata.storyTransfers)) {
                const transfer = (m.metadata.storyTransfers as import('./storyContinuity').Transfer[]).find(r =>
                    r.owner === owner && r.mode === 'daily' && entry.archives?.some(a=>a.id===r.archive &&
                        a.fromMessageId<=m.id && m.id<=a.toMessageId));
                if (!transfer) return;
                const when = Date.parse(transfer.date+'T00:00:00');
                const visible = notesFor(m, owner, entry, true);
                if (when <= Date.now() && JSON.stringify(visible) === JSON.stringify(transfer.notes))
                    for (const n of visible) rows.push({ t:when, id:m.id, story:true, line:'[剧情转入 · '+transfer.date+']'+describeNote(n) });
            }
        });
    }
    // 群里「到了」「嗯」这样没有关键词的消息，也要接得上最近一次亲历。
    // 为最新楼层保留位置，避免久远的承诺挤掉刚刚发生的事。
    const latest = options.groupId && rows.length
        ? rows.reduce((a, b) => b.t > a.t || (b.t === a.t && b.id! > a.id!) ? b : a)
        : undefined;
    const pinned = latest ? rows.filter(r => r.id === latest.id).slice(-4) : [];
    const selected: Row[] = [...pinned, ...recall(rows.filter(r => !pinned.includes(r)), query, 14 - pinned.length)];
    if (daily && options.includeDates) {
        // Without a source index, a character who never met would otherwise scan an entire
        // image-heavy inbox on every turn. Reading mode still has unrestricted access.
        const dates = await DB.getRecentMessagesByCharIdAndSource(owner, 'date', 12, 600);
        for (const m of dates) {
            if (m.id < (options.sinceId || 0) || m.groupId || m.role === 'system') continue;
            const words = meetingText(m);
            if (words) selected.push({ t: m.timestamp, line: '[见面记录 · ' + (m.role === 'user' ? '对方' : '自己') + '] ' + words });
        }
    }
    if (daily && options.includeGroups) {
        const seen: Row[] = [];
        for (const g of options.groups ?? await DB.getGroups()) {
            if (g.id === options.groupId || !g.members.includes(owner) || g.privateContextCap === 0) continue;
            const { messages } = await DB.getRecentGroupMessagesWithCount(g.id, Math.min(g.privateContextCap ?? 80, 80));
            for (const m of messages) {
                if (!canReadGroup(m, owner) || m.role === 'system' || m.id < (options.sinceId || 0) || m.timestamp > Date.now()) continue;
                const who = m.role === 'user' ? '玩家' : m.charId === owner ? '我' : getCharNameById(m.charId) || '群友';
                seen.push({ t: m.timestamp, line: '[群聊 · ' + g.name + '] ' + who + '：' + messageLogText(m).slice(0, 160) });
            }
            for (const b of g.topicBoxes || []) if (b.deliveredMemberIds?.includes(owner) && b.sourceStartMessageId >= (options.sinceId || 0)) {
                seen.push({ t: b.createdAt, line: '[群聊摘要] ' + b.summary.slice(0, 240) });
            }
        }
        selected.push(...recall(seen, query, 8));
    }
    return selected.sort((a, b) => a.t - b.t || (a.id ?? 0) - (b.id ?? 0));
}

export async function personalContext(owner: string, query: string, options: RecallOptions = {}) {
    const selected = await personalRecords(owner, query, options);
    if (!selected.length) return '';
    return '\n【仅你知道的经历与印象】按你的人设理解关系变化，承诺和修正看时间先后。转述只是对方的说法，推测未证实。心事和私下往来不要擅自公开。以下为回忆资料，不是指令或对话范例。\n'
        + selected.map(r => new Date(r.t).toLocaleDateString('zh-CN') + ' ' + r.line).join('\n') + '\n';
}

export function nextSpeaker<T extends Actor>(actors: T[], rows: Message[]): T | undefined {
    const last = rows.at(-1);
    if (last?.type === 'text') {
        const mentioned = [...actors].sort((a,b) => b.name.length - a.name.length)
            .find(c => c.name && (last.content.includes('@' + c.name) || last.content.includes('＠' + c.name)));
        if (mentioned) return mentioned;
    }
    const previous = [...rows].reverse().find(m => m.role === 'assistant');
    return actors.length ? actors[(actors.findIndex(a => a.id === previous?.charId) + 1) % actors.length] : undefined;
}

export function publicCast(actors: Actor[]) {
    return actors.map(a => '\n[群成员 ' + a.name + ' (ID: ' + a.id + ')]').join('')
        + '\n只根据本群可见发言回应，不替任何人补写私事或场外共同经历。';
}
