import type { CharacterProfile, GroupProfile, GroupTopicBox, Message } from '../../types';
import { isMessageSemanticallyRelevant } from '../messageFormat';
import { canReadGroup } from '../individualMemory';
import { messageLogText } from './format';

export const GROUP_TOPIC_HOT_ZONE = 200;
export const GROUP_TOPIC_BUFFER_THRESHOLD = 100;
export const GROUP_TOPIC_PROCESS_RATIO = 0.85;
export const GROUP_TOPIC_MAX_BATCH = 200;

export type GroupTopicBatch = {
    messages: Message[];
    pendingCount: number;
    hotZoneCount: number;
};

/** 只规划公共成盒范围；最近 200 条永远保留为原文热区。 */
export function planGroupTopicBatch(
    allMessages: Message[],
    archivedThroughMessageId: number = 0,
    force: boolean = false,
): GroupTopicBatch | null {
    const semantic = allMessages
        .filter(isMessageSemanticallyRelevant)
        .sort((a, b) => a.id - b.id);
    if (semantic.length <= GROUP_TOPIC_HOT_ZONE) return null;
    const hotZoneStartId = semantic[semantic.length - GROUP_TOPIC_HOT_ZONE].id;
    const pending = semantic.filter(m => m.id > archivedThroughMessageId && m.id < hotZoneStartId);
    const threshold = force ? 1 : GROUP_TOPIC_BUFFER_THRESHOLD;
    if (pending.length < threshold) return null;
    const processCount = Math.min(
        force ? pending.length : Math.ceil(pending.length * GROUP_TOPIC_PROCESS_RATIO),
        GROUP_TOPIC_MAX_BATCH,
    );
    return {
        messages: pending.slice(0, processCount),
        pendingCount: pending.length,
        hotZoneCount: Math.min(GROUP_TOPIC_HOT_ZONE, semantic.length),
    };
}

export function groupTopicPendingCount(allMessages: Message[], archivedThroughMessageId: number = 0): number {
    const semantic = allMessages.filter(isMessageSemanticallyRelevant).sort((a, b) => a.id - b.id);
    if (semantic.length <= GROUP_TOPIC_HOT_ZONE) return 0;
    const hotZoneStartId = semantic[semantic.length - GROUP_TOPIC_HOT_ZONE].id;
    return semantic.filter(m => m.id > archivedThroughMessageId && m.id < hotZoneStartId).length;
}

// Keep a complete prefix with the same audience. Never advance the cursor over unsent rows.
export function fitTopicBatch(rows: Message[], chars: CharacterProfile[], user: string): Message[] {
    let remaining = 30000;
    const audience = (m: Message) => JSON.stringify(m.metadata?.groupAudience || null);
    const chosen: Message[] = [];
    for (const m of rows) {
        const name = m.role === 'user' ? user : chars.find(c => c.id === m.charId)?.name || '未知成员';
        remaining -= messageLogText(m).length + name.length + 48;
        if (chosen.length && (remaining < 0 || audience(m) !== audience(rows[0]))) break;
        chosen.push(m);
    }
    return chosen;
}

export function buildGroupTopicPrompt(
    group: GroupProfile,
    batch: Message[],
    characters: CharacterProfile[],
    userName: string,
): string {
    const nameOf = (m: Message) => m.role === 'user'
        ? userName
        : (characters.find(c => c.id === m.charId)?.name || '未知成员');
    const participants = group.members.map(id => characters.find(c => c.id === id)?.name).filter(Boolean).join('、');
    const memberProfiles = group.members.map(id => characters.find(c => c.id === id)?.name || '群成员').join('、');
    const logs = batch.map(m => {
        const time = new Date(m.timestamp).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
        return `[${time}] ${nameOf(m)}: ${messageLogText(m)}`;
    }).join('\n');
    if (logs.length > 30000) throw new Error('单条消息过长，未推进归档进度');
    return `你是群聊档案整理员。请把下面一段已经离开近期上下文的群聊，整理成一张所有成员共享的“公共话题盒”。

群名：${group.name}
成员：${participants}
用户：${userName}

## 全体成员资料
这些资料只用于准确理解每个人的身份、关系和说话含义；总结仍必须保持群体共享的客观视角。
${memberProfiles}

要求：
1. 使用客观第三人称，准确区分每个发言者，不站在任何单一角色视角。
2. 保留关键话题、约定、冲突、共同经历、群内梗和情绪变化；不要逐句复述。
3. 标题 6–18 字；总结 100–500 字。琐碎内容可以简短，但不能编造。
4. 这张盒子会同时进入本群长期上下文，并作为卡片送到每位成员私聊。
5. 严格只输出 JSON：{"title":"...","summary":"..."}
群聊原文：
${logs}`;
}

export function buildGroupTopicContext(group: GroupProfile, viewer?: string): string {
    const boxes = (group.topicBoxes || []).filter(box =>
        (viewer ? [viewer] : group.members).every(id => box.deliveredMemberIds?.includes(id)));
    if (boxes.length === 0) return '';
    const body = boxes.slice(-20).map(box => `- 【${box.title}】${box.summary}`).join('\n');
    return `\n### 【${group.name} · 公共话题盒】\n以下是本群已归档的共同经历，仅限收到这些消息的人知晓；需要时自然承接，不要逐条复述。\n${body}\n`;
}

export function makeGroupTopicBox(group: GroupProfile, batch: Message[], title: string, summary: string): GroupTopicBox & { deliveredMemberIds: string[] } {
    const now = Date.now();
    return {
        id: `group-topic-${now}-${Math.random().toString(36).slice(2, 7)}`,
        groupId: group.id,
        title: title.trim() || '一段群聊回忆',
        summary: summary.trim(),
        sourceStartMessageId: batch[0].id,
        sourceEndMessageId: batch[batch.length - 1].id,
        messageCount: batch.length,
        participants: Array.from(new Set(batch.map(m => m.charId).filter(Boolean))),
        deliveredMemberIds: group.members.filter(id => batch.every(m => canReadGroup(m, id))),
        createdAt: now,
        updatedAt: now,
    };
}
