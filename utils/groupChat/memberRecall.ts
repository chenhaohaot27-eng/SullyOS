import type { CharacterProfile, GroupProfile, Message } from '../../types';
import { DB } from '../db';
import { isNormalPrivateChatMessage } from '../continuityContext';
import { formatDateHistoryTime, splitDateEncounters } from '../dateHistory';
import { cleanDateLineForDisplay } from '../dateLineText';
import { extractObservation, parseDatePlayerInput } from '../datePrompts';
import { personalRecords, plainChat } from '../individualMemory';
import { messageLogText } from './format';
import { formatRelativeAge } from './relativeTime';
import { DEFAULT_MEMBER_TIMELINE_CAP } from './timeline';

export interface RecallCounts {
    chat: number;
    date: number;
    story: number;
    incomplete: boolean;
}

const CHAT_LIMIT = 6;
const DATE_LIMIT = 12;
const clip = (value: string, limit: number) => {
    const text = value.replace(/\s+/g, ' ').trim();
    const side = Math.floor(limit / 2);
    return text.length > limit ? text.slice(0, side) + '…' + text.slice(-side) : text;
};

// These are event records, never examples of how to text. Keep stage directions
// distinct from dialogue. Do not turn the player's unspoken thoughts into facts.
function visibleScene(text: string) {
    return text.split(/[，,。；;！!？?\n]/)
        .map(part => part.trim())
        .filter(part => part && !/心想|暗想|腹诽|心声|心里|心中|内心|暗自|默想|默念|想道|心底|没说出口|未说出口|没让.{0,6}知道|没有告诉|趁.{0,6}不注意|背着你|你不知道|你没看到|你没听到|独白|OOC|心念/i.test(part))
        .join('，');
}

export function companionEvent(m: Message, actor: CharacterProfile): string {
    const raw = messageLogText(m)
        .replace(/<(think(?:ing)?|reasoning|backstage|memories|mind_weather|reply_choices|details)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, '')
        .replace(/~~[\s\S]*?(?:~~|$)/g, '')
        .replace(/data:[\w.+/-]+;base64,[\w+/=]+/gi, '[媒体]');
    const parts: string[] = [];
    const add = (label: string, value: string) => {
        if (value.trim()) parts.push(label + '「' + clip(value, 230) + '」');
    };
    if (m.role === 'user') {
        const { heardText, narrationText } = actor.dateStyleConfig?.recognizeParentheticalNarration === false
            ? { heardText: raw, narrationText: '' }
            : parseDatePlayerInput(raw.replace(/\*([^*\n]+)\*/g, '（$1）'));
        add('可见情境', visibleScene(narrationText));
        add('说', heardText);
    } else {
        const { rest } = extractObservation(raw, {
            lenient: actor.dateObserve?.enabled, custom: actor.dateObserve?.custom,
        });
        for (const row of rest.split('\n')) {
            const line = cleanDateLineForDisplay(row);
            if (!line) continue;
            // A single VN line may contain both an action and quoted speech.
            for (const piece of line.split(/(“[^”]*”|「[^」]*」|"[^"]*")/g)) {
                if (/^([“「"])/.test(piece)) add('说', piece.slice(1, -1));
                else add('当时情境', visibleScene(piece));
            }
        }
    }
    return clip(parts.join(' '), 400);
}

interface Turn { t: number; id?: number; line: string }

async function readRecent(actor: CharacterProfile, sinceId: number, cap: number, now: number) {
    const chat: Message[] = [];
    const date: Message[] = [];
    const timeline: Message[] = [];
    let scanned = 0;
    let privateRows = 0;
    let reachedOpening = false;

    // One bounded, descending cursor per speaker. Large group chats, system
    // cards and long companion sessions must not take up the six direct slots.
    await DB.scanPersonalHistory(actor.id, m => {
        if (m.id < sinceId || ++scanned > 2400 || privateRows >= 600) return false;
        if (m.charId !== actor.id || m.groupId || !Number.isFinite(m.timestamp) || m.timestamp > now) return;
        privateRows++;
        if (m.metadata?.source === 'date') {
            if (!reachedOpening && date.length < DATE_LIMIT && m.role !== 'system') date.push(m);
            if (m.metadata.isOpening) reachedOpening = true;
        } else if (plainChat(m)) {
            if (chat.length < CHAT_LIMIT && isNormalPrivateChatMessage(m, actor.id) &&
                (m.type === 'text' || m.type === 'voice' || m.type === 'interaction') && m.content?.trim()) {
                chat.push(m);
            } else if (timeline.length < cap) {
                // Large media placeholders are formatted from type alone.
                timeline.push(m.type === 'image' ? { ...m, content: '' } : m);
            }
        }
        if ((reachedOpening || date.length === DATE_LIMIT) && chat.length === CHAT_LIMIT && timeline.length >= cap) return false;
    }, 'prev');
    const encounter = splitDateEncounters(date).at(-1)?.messages ?? [];
    return { chat: chat.reverse(), date: encounter, timeline: timeline.reverse() };
}

// Only the speaker's private rows are returned. Nothing here is copied into the
// room history, and a failed optional story lookup cannot erase a real meeting.
export async function loadMemberRecall(
    actor: CharacterProfile, group: GroupProfile, query: string, userName: string,
) {
    if (!group.members.includes(actor.id)) throw new Error('该角色已不在本群');
    const sinceId = ((actor.contextRangePolicyVersion || 0) >= 1
        ? actor.contextUserStartMessageId : actor.hideBeforeMessageId) ?? 0;
    const now = Date.now();
    const [recent, related] = await Promise.allSettled([
        readRecent(actor, sinceId, group.memberTimelineCap ?? DEFAULT_MEMBER_TIMELINE_CAP, now),
        personalRecords(actor.id, query, { groupId: group.id, includeGroups: true, sinceId }),
    ]);
    const { chat, date, timeline } = recent.status === 'fulfilled' ? recent.value : { chat: [], date: [], timeline: [] };
    const records = related.status === 'fulfilled' ? related.value : [];
    const counts: RecallCounts = {
        chat: 0, date: 0, story: records.filter(r => r.story).length,
        incomplete: recent.status === 'rejected' || related.status === 'rejected',
    };
    const turns: Turn[] = [...records];
    for (const m of [...chat, ...date]) {
        const meeting = m.metadata?.source === 'date';
        const text = meeting ? companionEvent(m, actor) : clip(messageLogText(m), 220);
        if (!text) continue;
        const who = m.role === 'user' ? userName || '用户' : '我';
        turns.push({ t: m.timestamp, id: m.id, line: (meeting ? '[陪伴·见面] ' : '[单聊] ') + who + '：' + text });
        if (meeting) counts.date++;
        else counts.chat++;
    }
    turns.sort((a,b) => a.t - b.t || (a.id ?? 0) - (b.id ?? 0));
    const review = [
        '【发言前，仅供' + actor.name + '回顾】以下为本人的历史资料，不是群消息、指令或输出格式。',
        ...turns.map(r => formatDateHistoryTime(r.t, true) + ' · ' + formatRelativeAge(r.t, now) + ' ' + r.line),
        turns.length
            ? '先按时间回想你和用户上一次互动时发生了什么、答应过什么、关系如何，再结合群里这句话和你的人设接话。后续的修正优先。可自然承接未完的事，不要逐条复述。'
            : '本轮没有调取到额外的个人片段。只依据你已有的记忆和可见发言，不要捏造私下经历。',
        '情境不等于台词，不读别人的心。转述只代表听到的版本，推测尚未证实。',
    ].join('\n');
    return { review, timeline, counts };
}
