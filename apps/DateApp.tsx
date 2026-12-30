import { sceneFor, scenePrompt, sceneVersion, commitMeeting, type Scene } from '../utils/meetingSession';
import { beginTurn, closeTurn, failedTurn, lookupTurn, received, saveReceived, type Turn } from '../utils/replyJournal';
import { localRoutes } from '../utils/candidateRoute';
import { labels } from '../utils/chatReplyIssue';
import { personalContext } from '../utils/individualMemory';
import { withMemoryMutation } from '../utils/memoryMutationGate';

import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useOS } from '../context/OSContext';
import { DB } from '../utils/db';
import { ActiveMsgClient } from '../utils/activeMsgClient';
import { previewDateDeletion, deleteDateHistory, finishDateDeletionSync, readDeletionLedger, type DateDeleteSelection } from '../utils/dateHistoryDeletion';
import { CharacterProfile, Message, DateState, AppID } from '../types';
import { DatePrompts, ApiMessage } from '../utils/datePrompts';
import { isApiRequestCaptureArmed } from '../utils/apiCallLog';
import { PeekTrace } from '../utils/peekDiagnostics';
import { processNewMessagesWithAutoArchive } from '../utils/memoryPalace/autoArchive';
import type { PipelineResult } from '../utils/memoryPalace/pipeline';
import { incrementDigestRound, runCognitiveDigestion } from '../utils/memoryPalace';
import { getRoomLabel } from '../utils/memoryPalace/types';
import { extractContent } from '../utils/safeApi';
import { isTokenmarketGemini } from '../utils/tokenmarketSignatureRecovery';
import { classifyReplyError } from '../utils/chatReplyIssue';
import { excerpt, type ReplyBudget } from '../utils/replyBudget';
import { completeCharacterChat } from '../utils/chatCompletionClient';
import Modal from '../components/os/Modal';
import DateSession from '../components/date/DateSession';
import DateSettings from '../components/date/DateSettings';
import { armDateResumeAttempt, clearDateResumeAttempt, takeCrashedDateResume } from '../utils/dateSessionRecovery';
import { BookOpen, Sparkle, CaretLeft, GearSix } from '@phosphor-icons/react';
import { CharacterGroupFilterBar, filterCharactersByGroup, GROUP_FILTER_ALL } from '../components/character/CharacterGroupFilter';
import { trimHistoryThrough } from '../utils/dateSessionHistory';
import { trackEvent } from '../utils/analytics';
import SelectionFavoriteAffix from '../components/date/SelectionFavoriteAffix';
import {
    buildTextFragmentFavorite,
    cachedVoiceLinesForMessage,
    favoriteVoiceLine,
    takeLineAudioBlob,
} from '../utils/dateFragmentFavorite';
import { markAmsgStateDirty } from '../utils/amsgStateSync';
import StoryTheater from '../components/date/story/StoryTheater';
import { dateLaunch } from '../utils/dateLaunch';
import { meetingInviteLaunch, type MeetingLaunchIntent } from '../utils/meetingInvite';
import { materializeVisionDescriptions } from '../utils/visionApi';
import { shareOrDownloadFile } from '../utils/shareExport';
import {
    buildDateHistoryGroups,
    defaultEncounterTitle,
    formatDateHistoryDate,
    formatDateHistoryExport,
    formatDateHistoryTime,
    makeDateHistoryFileName,
    type DateHistoryGroup,
    type DateHistorySortOrder,
    type DateHistoryView,
} from '../utils/dateHistory';

const DateApp: React.FC = () => {
    const { closeApp, openApp, characters, activeCharacterId, setActiveCharacterId, apiConfig, addToast, updateCharacter, virtualTime, userProfile, memoryPalaceConfig, dateAutoStartCharId, consumeDateAutoStart, characterGroups, groups, realtimeConfig } = useOS();

    // 是否由聊天「见面」按钮进入：为真时，退出见面流程回到聊天而非见面选择页/桌面。
    // 用本地 state（而非 context）承载：DateApp 切走即卸载，标记随之消失，不会泄漏到
    // 之后从桌面直接打开的见面会话里。
    const [cameFromChat, setCameFromChat] = useState(false);
    const [meetSurface, setMeetSurface] = useState<'companion' | 'story'>(() => dateLaunch.peek()?.surface ?? 'companion');
    // 聊天邀请跳转（MeetingInviteCard「去见TA」）：先让玩家选陪伴/剧情，再进入对应见面流程。
    const [pendingMeetInvite, setPendingMeetInvite] = useState<MeetingLaunchIntent | null>(() => meetingInviteLaunch.consume());
    // 邀请→「剧情」：不进陪伴链路，而是用邀请内容预填一个 StoryTheater 草稿（不落库，
    // 用户在编辑器里开始/保存才成为正式剧情），保证真正进入 StoryTheaterSession。
    const [meetStoryLaunch, setMeetStoryLaunch] = useState<{ title: string; premise: string; characterIds: string[] } | null>(null);
    // 本场见面的邀请上下文（sceneSeed/contextSummary/参与者）：peek 与整场 session 共用。
    const invitation = useRef<Scene | null>(null);
    const version = useRef('');
    const sessionOwner = useRef('');
    const priorState = useRef<DateState | undefined>(undefined);
    const resumeSnapshot = useRef<DateState | undefined>(undefined);
    const generation = useRef(0);
    useEffect(() => () => { generation.current++; }, []);
    const [activeMeetingContext, setActiveMeetingContext] = useState<{ sceneSeed: string; contextSummary?: string; participantsText?: string } | null>(null);

    // 记忆宫殿（与聊天侧共用同一套上下文：同 charId、同高水位线）
    // 见面流也需要在 AI 回复后跑一次缓冲区检查 + 自动归档，否则只有"读"没有"写"。
    const [memoryPalaceStatus, setMemoryPalaceStatus] = useState<string>('');
    const [memoryPalaceResult, setMemoryPalaceResult] = useState<PipelineResult | null>(null);
    const memoryPalaceStatusRef = useRef(memoryPalaceStatus);
    memoryPalaceStatusRef.current = memoryPalaceStatus;

    // characters ref：见面 hook 跑完后用户可能已经在 MemoryPalaceApp 里关掉了宫殿，
    // 直接闭包里的 charForHook 是回复开始时捕获的，会读到 stale memoryPalaceEnabled=true。
    const charactersRef = useRef(characters);
    charactersRef.current = characters;
    
    // Modes: 'select' -> 'peek' -> 'session' | 'settings' | 'history'
    const [mode, setMode] = useState<'select' | 'peek' | 'session' | 'settings' | 'history'>('select');
    // Track previous mode for Settings back navigation
    const [previousMode, setPreviousMode] = useState<'select' | 'peek'>('select');

    // 全局更新弹窗等入口可直接落到「剧情」。peek 让首次渲染就显示目标页，
    // subscribe 则覆盖 DateApp 已经打开的情况；应用后立即消费，绝不污染下次普通打开。
    useEffect(() => {
        const applyLaunchIntent = (intent: { surface: 'companion' | 'story' }) => {
            setCameFromChat(false);
            setMode('select');
            setMeetSurface(intent.surface);
            dateLaunch.consume();
        };

        const initialIntent = dateLaunch.peek();
        if (initialIntent) applyLaunchIntent(initialIntent);
        const unsubscribeDate = dateLaunch.subscribe(applyLaunchIntent);
        // 见面邀请跳转：DateApp 已挂载时（从聊天直接跳）监听后续 launch 事件。
        const unsubscribeMeet = meetingInviteLaunch.subscribe(intent => {
            if (meetingInviteLaunch.peek() !== intent) return;
            meetingInviteLaunch.consume();
            setPendingMeetInvite(intent);
        });
        return () => {
            unsubscribeDate();
            unsubscribeMeet();
        };
    }, []);

    // 选择页分页（6 个角色一页，横向翻页）
    const SELECT_PAGE_SIZE = 6;
    const DATE_SESSION_MESSAGE_LIMIT = 220;
    const DATE_HISTORY_MESSAGE_LIMIT = 500;
    const pagerRef = useRef<HTMLDivElement>(null);
    const [selectPage, setSelectPage] = useState(0);
    const [selectGroupId, setSelectGroupId] = useState(GROUP_FILTER_ALL); // 选择页的分组筛选
    const onPagerScroll = () => {
        const el = pagerRef.current;
        if (!el || el.clientWidth === 0) return;
        const p = Math.round(el.scrollLeft / el.clientWidth);
        setSelectPage(prev => (prev === p ? prev : p));
    };
    const goSelectPage = (pi: number) => {
        const el = pagerRef.current;
        if (!el) return;
        el.scrollTo({ left: pi * el.clientWidth, behavior: 'smooth' });
    };

    const [peekStatus, setPeekStatus] = useState<string>('');
    const [peekLoading, setPeekLoading] = useState(false);
    const [peekError, setPeekError] = useState('');
    // Expires on unmount. A size rejection never triggers an automatic resend.
    const compactMeetings = useRef(new Set<string>());
    const dateBudget = (id: string): ReplyBudget | undefined =>
        compactMeetings.current.has(id) ? 'compact' : isTokenmarketGemini(apiConfig) ? 'standard' : undefined;
    
    const [historyManaging, setHistoryManaging] = useState(false);
    const [selectedHistoryGroups, setSelectedHistoryGroups] = useState<Set<string>>(new Set());
    const deletionInFlight = useRef(false);
    const [deleteReport, setDeleteReport] = useState('');
    // History State
    const [historyMessages, setHistoryMessages] = useState<Message[]>([]);
    // 目录式历史：默认全部折叠，点击组头部展开（按需渲染消息内容）
    const [expandedGroupIds, setExpandedGroupIds] = useState<Set<string>>(new Set());
    // 组重命名（标题存开场消息 metadata.encounterTitle，无 DB schema 改动）
    const [renameGroupTarget, setRenameGroupTarget] = useState<{ groupId: string; openingMsgId: number } | null>(null);
    const [renameGroupTitle, setRenameGroupTitle] = useState('');
    const [historyView, setHistoryView] = useState<DateHistoryView>('encounter');
    const [historySortOrder, setHistorySortOrder] = useState<DateHistorySortOrder>('newest');
    const [historyLoadLimit, setHistoryLoadLimit] = useState(DATE_HISTORY_MESSAGE_LIMIT);
    const [historyReachedEnd, setHistoryReachedEnd] = useState(false);
    const [historyBusy, setHistoryBusy] = useState(false);
    // History long-press context menu
    const [historyMenuMsg, setHistoryMenuMsg] = useState<Message | null>(null);
    const [historyMenuPos, setHistoryMenuPos] = useState<{x: number, y: number}>({x: 0, y: 0});
    // （历史长按定时器已拆除：iOS 原生文字选区优先，消息管理改走每条消息的「···」按钮。）
    // History edit modal
    const [historyEditMsg, setHistoryEditMsg] = useState<Message | null>(null);
    const [historyEditContent, setHistoryEditContent] = useState('');
    
    // Resume Logic State
    const [pendingSessionChar, setPendingSessionChar] = useState<CharacterProfile | null>(null);

    // --- NEW: Editing State lifted to here for DB sync ---
    const [dateMessages, setDateMessages] = useState<Message[]>([]);
    // 阅读模式「加载更早」用：当前查询 limit 与「库里已经没有更早的了」。
    const [dateLoadLimit, setDateLoadLimit] = useState(DATE_SESSION_MESSAGE_LIMIT);
    const [dateHistoryReachedEnd, setDateHistoryReachedEnd] = useState(false);
    const [hasSavedOpening, setHasSavedOpening] = useState(false);

    // Edit Modal State
    const [isEditModalOpen, setIsEditModalOpen] = useState(false);
    const [editTargetMsg, setEditTargetMsg] = useState<Message | null>(null);
    const [editContent, setEditContent] = useState('');

    const char = characters.find(c => c.id === ((mode === 'peek' || mode === 'session') ? sessionOwner.current : activeCharacterId));
    const historyGroups = useMemo(
        () => buildDateHistoryGroups(historyMessages, historyView, historySortOrder),
        [historyMessages, historyView, historySortOrder],
    );

    // 见面消息和普通聊天共用同一份历史，也就是主动消息 2.0 云端快照（fire_pack）的素材。
    // 每次落库 / 删改后打一次脏：中途杀 App 时这一场见面就不会在云端整个丢掉，删改过的
    // 内容也不会被角色到点又提一遍。快照里的消息在上传时从 DB 重读，打脏本身很便宜。
    const markDateTurnDirty = (target = char) => {
        if (!target) return;
        markAmsgStateDirty({ char: target, userProfile, groups, realtimeConfig });
    };

    const getDateContextFetchLimit = (c: CharacterProfile) => Math.max(c.contextLimit || 500, DATE_SESSION_MESSAGE_LIMIT) + 32;
    const loadRecentDateMessages = async (charId: string, limit = DATE_SESSION_MESSAGE_LIMIT) => {
        return (await DB.getRecentMessagesByCharIdAndSource(charId, 'date', limit))
            .sort((a, b) => a.timestamp - b.timestamp);
    };

    // --- Data Loading ---
    const loadDateMessages = async (limit = dateLoadLimit) => {
        if (char) {
            // 见面记录只取最近窗口，不再把该角色全部聊天 getAll 进内存。
            // TODO(date-assets): 后续把角色立绘/背景本体迁到 assets store 后，这里还能再把 limit 放宽。
            const owner = version.current;
            const filtered = await loadRecentDateMessages(char.id, limit);
            if (owner !== version.current || sessionOwner.current !== char.id) return;
            setDateMessages(filtered);
            // 拿回来的比要的少 = 库里的见面记录已经取完，阅读模式不用再往前翻了。
            setDateHistoryReachedEnd(filtered.length < limit);
            

        }
    };

    useEffect(() => {
        if (char && mode === 'session') {
            // 进会话 / 换角色都从初始窗口重来。limit 必须显式传：setState 是异步的，
            // 靠 dateLoadLimit 闭包会读到上一个角色翻开的深度，和重置后的 state 对不上。
            setDateLoadLimit(DATE_SESSION_MESSAGE_LIMIT);
            setDateHistoryReachedEnd(false);
            loadDateMessages(DATE_SESSION_MESSAGE_LIMIT);
        }
    }, [char, mode]);


    /** 阅读模式要更早的记录：limit 递增重取（反向游标，limit 越大够得越远）。 */
    const handleLoadMoreDateHistory = async (nextLimit: number) => {
        setDateLoadLimit(nextLimit);
        await loadDateMessages(nextLimit);
    };

    // A crashed tab cannot prove that the current snapshot is still the one it opened.
    // Keep the saved progress. A new session replaces it only after its opening commits.
    useEffect(() => {
        const crashedCharId = takeCrashedDateResume();
        if (crashedCharId && characters.some(c => c.id === crashedCharId && c.savedDateState)) {
            addToast('上次见面异常退出，进度已保留。可选择新的见面。', 'info');
        }
    }, []);

    // --- Navigation Helpers ---
    const handleBack = () => {
        if (mode === 'peek') {
            generation.current++;
            // 来自聊天：从感知页退出直接回聊天，不落在见面选择页
            if (cameFromChat) { returnToChat(); return; }
            setMode('select');
            setPeekStatus('');
        } else if (mode === 'history') {
            setMode('select');
        } else closeApp();
    };

    const formatTime = () => `${virtualTime.hours.toString().padStart(2, '0')}:${virtualTime.minutes.toString().padStart(2, '0')}`;

    // peek / send / reroll 共用的 LLM 调用（提示词构建统一在 utils/datePrompts.ts）
    const dateRoute = (messages: ApiMessage[]) => messages.some(m => Array.isArray(m.content) &&
        m.content.some((part: any) => part.type !== 'text'))
        ? { config: { ...apiConfig }, version: 'default' }
        : localRoutes.resolve('date', apiConfig);
    const callLLM = async (messages: ApiMessage[], temperature: number, actor = char, route = dateRoute(messages), requestId?: string): Promise<string> => {
        const apiConfig = route.config;
        if (actor) {
            const notes = await personalContext(actor.id, String(messages.at(-1)?.content || ''), { groups, includeGroups: true }).catch(() => '');
            const budget = dateBudget(actor.id);
            const {memoryBoundary}=await import('../utils/memoryPalace/evidence');
            const known=String(messages[0]?.content).includes(memoryBoundary) ? '' : await import('../utils/livingWorld/knowledge')
                .then(m=>m.knownContext(actor.id,[],undefined,900,actor.contextUserStartMessageId));
            const added = known + (budget ? excerpt(notes, budget === 'compact' ? 1500 : 8000) : notes);
            if (added && messages[0]?.role === 'system') messages = [{ ...messages[0], content: messages[0].content + added }, ...messages.slice(1)];
        }
        // Phase 2C：见面请求统一走 chatCompletionClient。OpenAI-compatible 仍请求
        // 原 OpenAI 兼容端点，body 与原 fetch 一致（同样零重试）；apiFormat 为
        // gemini-native 时自动改走 Gemini 原生流式端点，429/上游错误保留原始 message
        // 单次抛出，不自动重发。
        const data = await completeCharacterChat(apiConfig, {
            model: apiConfig.model,
            messages,
            temperature,
            // max_tokens 是 Claude 原生 API 的必填字段；缺了它，糯米机/Csy 等
            // OpenAI→Claude 中转会被上游打回，再包成 502 / bad_response_status_code。
            // 与私聊 (useChatAI.ts) 对齐，统一带 8000。
            max_tokens: 8000,
            stream: apiConfig.stream ?? false,
        }, { maxRetries: 0, requestId }).catch(error => {
            const code = classifyReplyError(error, 'REQUEST');
            if (!actor || (code !== 'CONTEXT' && code !== 'SIZE')) throw error;
            compactMeetings.current.add(actor.id);
            throw error;
        });
        // 思考型渠道会把正文塞进 reasoning_content、content 留空——直接取 content
        // 会拿到空串且不报错：感知页黑屏卡死（无按钮可退），会话里则落库空消息。
        const content = extractContent(data);
        if (!content) throw new Error('EMPTY');
        return content;
    };

    // --- Resume / Start Logic ---
    const handleCharClick = (c: CharacterProfile) => {
        invitation.current = null;
        if (c.savedDateState) {
            setPendingSessionChar(c);
        } else {
            startPeek(c);
        }
    };

    // 从聊天「见面」按钮跳进来：等同于在选择页点击该角色（有存档则弹继续/新开，否则直接感知）
    // 并记住「来自聊天」，退出见面时回到聊天。
    useEffect(() => {
        if (!dateAutoStartCharId) return;
        const target = characters.find(c => c.id === dateAutoStartCharId);
        consumeDateAutoStart();
        setCameFromChat(true);
        setMeetSurface('companion');
        if (target) handleCharClick(target);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [dateAutoStartCharId]);

    // 退出见面流程：来自聊天则回聊天，否则回见面选择页/桌面（由调用方决定）
    const returnToChat = () => {
        setCameFromChat(false);
        openApp(AppID.Chat);
    };

    // --- 聊天见面邀请：玩家选完陪伴/剧情后进入对应流程 ---
    // 主见面角色：participants 第一个命中注册表的角色；全部未命中（纯 NPC 场景）兜底来源聊天角色。
    const resolveMeetPrimaryChar = (intent: MeetingLaunchIntent): CharacterProfile | null => {
        const ids = intent.invitation.participantIds || [];
        for (const id of ids) {
            const hit = characters.find(c => c.id === id);
            if (hit) return hit;
        }
        return characters.find(c => c.id === intent.invitation.sourceCharId) || null;
    };

    const handleMeetInviteChoice = (surface: 'companion' | 'story') => {
        if (!pendingMeetInvite) return;
        const target = resolveMeetPrimaryChar(pendingMeetInvite);
        const current = pendingMeetInvite;
        if (['declined','expired','cancelled'].includes(current.invitation.status)) {
            setPendingMeetInvite(null);
            invitation.current = null;
            return;
        }
        // 双向协议：玩家→角色的邀请，情境锚点用玩家附言表达「玩家主动邀请并已到场」。
        const fromPlayer = current.invitation.direction === 'user_to_character';
        const hint = {
            sceneSeed: fromPlayer
                ? `玩家主动发起见面邀请并已到场${current.invitation.invitationText ? `（附言：${current.invitation.invitationText}）` : ''}。`
                : current.invitation.sceneSeed,
            contextSummary: current.invitation.contextSummary,
            participantsText: current.participantsText,
        };
        setPendingMeetInvite(null);
        setCameFromChat(true);
        setMeetSurface(surface);
        if (!target) {
            addToast('邀请中的见面角色已不存在，已回到来源角色', 'info');
        }
        const c = target || characters.find(ch => ch.id === current.invitation.sourceCharId);
        if (!c) { addToast('找不到可用的见面角色', 'error'); return; }
        if (surface === 'story') {
            // 剧情：绝不走陪伴的 peek / Date Session 链路，而是用邀请内容预填 StoryTheater 草稿。
            // 参与者只收注册表角色（npc: 快照角色没有全局档案，交给玩家在编辑器里另选）；
            // sceneSeed + contextSummary 作为本剧情的场景起点；mask 默认用户本人、预设默认内置。
            const participantIds = (current.invitation.participantIds || [])
                .filter(id => !id.startsWith('npc:') && characters.some(ch => ch.id === id));
            setMeetStoryLaunch({
                title: `与${current.participantsText || c.name}的见面`,
                premise: fromPlayer
                    ? `玩家主动发起见面邀请${current.invitation.invitationText ? `：「${current.invitation.invitationText}」` : ''}，并已赴约到场；从这里开始这场面对面的剧情。`
                    : [
                        current.invitation.sceneSeed,
                        current.invitation.contextSummary ? `（赴约前背景）${current.invitation.contextSummary}` : '',
                    ].filter(Boolean).join('\n\n'),
                characterIds: participantIds.length > 0 ? participantIds : [c.id],
            });
            setMode('select'); // StoryTheater 在 select 模式渲染；确保从任何当前模式都能进入
            trackEvent('接受见面邀请', { surface });
            return;
        }
        if (c.savedDateState) {
            setMode('select');
            // 有旧存档：沿用既有"继续/新开"流程；上下文待新开时生效（继续旧进度不覆盖旧场景）。
            setPendingSessionChar(c);
            invitation.current = hint;
        } else {
            startPeek(c, hint);
        }
        trackEvent('接受见面邀请', { surface });
    };

    const dismissMeetInviteChoice = () => {
        setPendingMeetInvite(null);
        invitation.current = null;
    };

    // 双向协议：launch 自带 surface（玩家邀请卡「进入陪伴 / 进入剧情」）时跳过「陪伴/剧情」
    // 选择层，直接走对应链路；角色→玩家的旧流程不带 surface，仍弹选择层。
    useEffect(() => {
        if (pendingMeetInvite?.surface) handleMeetInviteChoice(pendingMeetInvite.surface);
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [pendingMeetInvite]);

    const handleResumeSession = () => {
        if (!pendingSessionChar) return;
        // 恢复尝试开始前先武装崩溃哨兵：若这份重快照在 iOS 上把内容进程撑崩，
        // 哨兵会残留到下次进见面被检出并清理（见挂载时的自愈 effect）。
        generation.current++;
        const snapshot = pendingSessionChar.savedDateState;
        if (!snapshot) return;
        version.current = sceneVersion(snapshot)!;
        resumeSnapshot.current = snapshot;
        sessionOwner.current = pendingSessionChar.id;
        setDateMessages([]);
        setPeekStatus(snapshot.peekStatus || '');
        setActiveMeetingContext(sceneFor('resume', pendingSessionChar.savedDateState, invitation.current));
        invitation.current = null;
        armDateResumeAttempt(pendingSessionChar.id);
        setActiveCharacterId(pendingSessionChar.id);
        setMode('session');
        setPendingSessionChar(null);
        addToast('已恢复上次进度', 'success');
        trackEvent('选择见面存档处理方式', { choice: 'resume' });
        trackEvent('恢复上次见面进度');
    };

    const handleStartNewSession = () => {
        if (!pendingSessionChar) return;
        // 新会话没有恢复快照可重放，撤销任何残留哨兵。
        clearDateResumeAttempt();
        // Keep the existing progress until the player accepts a successfully saved opening.
        trackEvent('选择见面存档处理方式', { choice: 'new' });
        trackEvent('见面存档选重新开始');
        startPeek(pendingSessionChar, sceneFor('new', undefined, invitation.current));
        invitation.current = null;
        setPendingSessionChar(null);
    };

    // --- 关键修复: 进入 Session 时立即归档开场白 ---
    const handleEnterSession = async () => {
        if (!char || !peekStatus || hasSavedOpening) return;
        const run = generation.current;
        try {
            await commitMeeting(char.id, { kind:'open', version:version.current, opening:peekStatus,
                context:activeMeetingContext, expected:priorState.current });
        } catch (e) {
            if (run === generation.current) addToast((e as Error).message === 'STALE'
                ? '已有更新的见面进度，请重新选择。' : '开场保存失败，原进度已保留。', 'error');
            return;
        }
        if (run !== generation.current) return;
        setHasSavedOpening(true);
        setMode('session');
        trackEvent('走过去开始见面会话');
        await loadDateMessages(DATE_SESSION_MESSAGE_LIMIT);
    };

    // --- Peek (Generation) Logic ---
    // meetingHint：应约见面的邀请情境（显式传入，避免依赖异步 state）；无值走原逻辑。
    const startPeek = async (c: CharacterProfile, meetingHint?: { sceneSeed: string; contextSummary?: string; participantsText?: string } | null) => {
        const hint = meetingHint ?? null;
        const run = ++generation.current;
        version.current = crypto.randomUUID();
        sessionOwner.current = c.id;
        priorState.current = c.savedDateState;
        resumeSnapshot.current = undefined;
        setDateMessages([]);
        setActiveMeetingContext(hint);
        setActiveCharacterId(c.id);
        setMode('peek');
        setPeekLoading(true);
        setPeekError('');
        setPeekStatus('');
        setHasSavedOpening(false);
        trackEvent('进入见面感知页');

        try {
            const msgs = await DB.getRecentMessagesByCharId(c.id, getDateContextFetchLimit(c), true);
            const preparedMsgs = await materializeVisionDescriptions(msgs, apiConfig.visionApi);
            const emojis = await DB.getEmojis();
            const { messages } = DatePrompts.buildPeekPayload({
                char: c,
                replyBudget: dateBudget(c.id),
                trace: isApiRequestCaptureArmed() ? new PeekTrace() : undefined,
                userProfile,
                allMsgs: preparedMsgs,
                emojis,
                useVisionDescriptions: apiConfig.visionApi?.enabled === true,
                // 应约见面：把邀请情境作为 peek 场景锚点
                ...(hint ? { sceneHint: hint } : {}),
            });
            const content = await callLLM(messages, apiConfig.temperature ?? 0.85, c);
            if (run === generation.current) setPeekStatus(content);

        } catch (e: any) {
            if (run === generation.current) setPeekError(labels[classifyReplyError(e, 'REQUEST')]);
        } finally {
            if (run === generation.current) setPeekLoading(false);
        }
    };

    // 与聊天侧 useChatAI 完全一致的 Memory Palace 后台流程：
    // 触发缓冲区处理 + 自动归档（如开启） + 50 轮认知消化。
    const runMemoryPalacePostHook = useCallback(async (charForHook: CharacterProfile) => {
        // 用 charactersRef 读最新状态，避免见面流程中用户去 MemoryPalaceApp 关掉宫殿后
        // 这里仍然按 charForHook 闭包里的旧 enabled 触发一次 LLM 总结
        const liveBefore = charactersRef.current.find(c => c.id === charForHook.id) || null;
        if (!liveBefore?.memoryPalaceEnabled) return;
        const mpEmb = memoryPalaceConfig?.embedding;
        const mpLLMConfigured = memoryPalaceConfig?.lightLLM;
        const mpLLM = (mpLLMConfigured?.baseUrl)
            ? mpLLMConfigured
            : { baseUrl: apiConfig.baseUrl, apiKey: apiConfig.apiKey, model: apiConfig.model };
        if (!mpEmb?.baseUrl || !mpEmb?.apiKey || !mpLLM.baseUrl) return;

        const recentMsgs = await DB.getRecentMessagesByCharId(charForHook.id, 50);
        try {
            const pipelineResult = await processNewMessagesWithAutoArchive(
                recentMsgs,
                charForHook.id,
                charForHook.name,
                mpEmb,
                mpLLM,
                userProfile?.name || '',
                false,
                (stage) => setMemoryPalaceStatus(stage),
            );

            // pipeline 跑的过程中用户可能又关了宫殿，再 check 一次
            const liveAfter = charactersRef.current.find(c => c.id === charForHook.id) || null;
            if (!liveAfter?.memoryPalaceEnabled) return;

            if (pipelineResult && pipelineResult.stored > 0) {
                setMemoryPalaceResult(pipelineResult);
            }

            // 50 轮自动认知消化（与聊天侧共享计数器，按 charId 持久化）
            const shouldAutoDigest = incrementDigestRound(charForHook.id);
            if (shouldAutoDigest) {
                setMemoryPalaceStatus(`${charForHook.name}闭上眼睛，开始整理内心…`);
                const persona = [liveAfter.systemPrompt || '', liveAfter.worldview || ''].filter(Boolean).join('\n');
                await runCognitiveDigestion(charForHook.id, charForHook.name, persona, mpLLM, false, userProfile?.name, mpEmb);
            }
        } catch (e: any) {
            console.error('❌ [DateApp MemoryPalace] 后台处理异常:', e?.message || e);
            addToast('记忆整理失败', 'error');
        } finally {
            const current = memoryPalaceStatusRef.current;
            if (current && current.includes('完成')) {
                addToast(current, 'success');
            }
            setMemoryPalaceStatus('');
        }
    }, [memoryPalaceConfig, apiConfig, userProfile?.name, updateCharacter, addToast]);

    // Retry before vision, recall, prompt construction or the post-turn memory hook.
    const recoverDate = async (prior: Turn, baseline: number, run: number, replace?: Message) => {
        const session = version.current + (replace ? '/edit' : '/send');
        if (!char || run !== generation.current || prior.actor !== char.id || prior.session !== session ||
            prior.baseline !== baseline || !prior.text) throw new Error('STALE');
        await saveReceived(prior, replace).catch(e => {
            throw (e as Error).message === 'STALE' ? e : new Error('SAVE');
        });
        const fresh = await loadRecentDateMessages(char.id);
        if (run !== generation.current) throw new Error('STALE');
        setDateMessages(fresh);
        if (replace?.metadata?.isOpening) setPeekStatus(prior.text);
        markDateTurnDirty(char);
        return prior.text;
    };

    const dateReply = async (messages: ApiMessage[], temperature: number, baseline: number, run: number, replace?: Message) => {
        if (!char || run !== generation.current) throw new Error('STALE');
        const route = dateRoute(messages);
        const session = version.current + (replace ? '/edit' : '/send');
        if (run !== generation.current || sessionOwner.current !== char.id) throw new Error('STALE');
        const turn = await beginTurn(char.id, 'date', baseline, session, route.version);
        let content: string;
        try { content = await callLLM(messages, temperature, char, route, turn.request); }
        catch (e) {
            const code = await failedTurn(turn, e);
            throw code === 'PENDING' ? new Error('PENDING') : e;
        }
        if (run !== generation.current) {
            await closeTurn(turn, 'stopped');
            throw new Error('STALE');
        }
        const saved = await received(turn, content);
        await saveReceived(saved, replace).catch(e => {
            throw (e as Error).message === 'STALE' ? e : new Error('SAVE');
        });
        if (run !== generation.current) throw new Error('STALE');
        return content;
    };

    // --- Session API Logic ---
    const handleSendMessage = async (text: string): Promise<string> => withMemoryMutation(async () => {
        if (!char) throw new Error("No char");

        const run = ++generation.current;
        const pending = await lookupTurn(char.id, 'date');
        if (pending?.state === 'pending') throw new Error('PENDING');
        // 重发场景：如果 DB 里最后一条已经是这条 user 消息（上一轮发送后 API 失败 / 网络抖动等），
        // 就跳过重复落库，直接走 API。与 chat app 行为对齐，让用户按发送键即可重新触发 LLM。
        const recentCheck = await DB.getRecentMessagesByCharIdAndSource(char.id, 'date', 1);
        const isRetry = recentCheck.length > 0
            && recentCheck[0].role === 'user'
            && recentCheck[0].content === text
            && recentCheck[0].metadata?.source === 'date';

        if (pending?.state === 'received') {
            if (!isRetry) throw new Error('SAVE');
            return recoverDate(pending, recentCheck[0].id, run);
        }
        let baseline = recentCheck[0]?.id;
        if (!isRetry) {
            // 1. Save User Msg
            if (run !== generation.current || sessionOwner.current !== char.id) throw new Error('STALE');
            baseline = await commitMeeting(char.id, { kind:'user', version:version.current, content:text, after:baseline ?? 0 });
            markDateTurnDirty(char);
        }

        // 2. Prepare Context
        // Re-fetch messages. Since we saved the opening in handleEnterSession,
        // 'allMsgs' will now correctly contain: [History..., Opening, UserMsg]
        const allMsgs = await DB.getRecentMessagesByCharId(char.id, getDateContextFetchLimit(char), true);
        const preparedAllMsgs = await materializeVisionDescriptions(allMsgs, apiConfig.visionApi);

        // Update local state for display
        setDateMessages(await loadRecentDateMessages(char.id));

        const emojis = await DB.getEmojis();
        const { messages } = await DatePrompts.buildSessionPayload({
            char,
            userProfile,
            replyBudget: dateBudget(char.id),
            allMsgs: preparedAllMsgs,
            emojis,
            userText: text,
            variant: 'send',
            useVisionDescriptions: apiConfig.visionApi?.enabled === true,
            // 应约见面：整场 session 持续注入邀请情境
            meetingContext: scenePrompt(activeMeetingContext, char.name),
        });
        const content = await dateReply(messages, apiConfig.temperature ?? 0.85, baseline, run);
        markDateTurnDirty(char);

        // Refresh local state
        setDateMessages(await loadRecentDateMessages(char.id));

        // Memory Palace 后台流程（不阻塞返回，与聊天侧一致）
        runMemoryPalacePostHook(char);

        return content;
   });

    const handleReroll = async (): Promise<string> => withMemoryMutation(async () => {
        if (!char || dateMessages.length === 0) throw new Error("No context");

        const run = ++generation.current;
        const lastMsg = dateMessages[dateMessages.length - 1];
        if (lastMsg.role !== 'assistant' || lastMsg.charId !== char.id) throw new Error('STALE');
        const pending = await lookupTurn(char.id, 'date');
        if (pending?.state === 'pending') throw new Error('PENDING');
        if (pending?.state === 'received') return recoverDate(pending, lastMsg.id, run, lastMsg);

        // Keep the old reply until the replacement request succeeds.
        const allMsgs = await DB.getRecentMessagesByCharId(char.id, getDateContextFetchLimit(char), true);
        const validMsgs = allMsgs.filter(m => m.id !== lastMsg.id);
        const preparedValidMsgs = await materializeVisionDescriptions(validMsgs, apiConfig.visionApi);
        const emojis = await DB.getEmojis();

        // 重掷的是开场白（isOpening 锚点消息）：走感知同款 payload 重新生成开场。
        // 不能走下面的普通 reroll 路径——开场白前面没有触发它的 user 消息。旧逻辑会
        // 先删消息再报 "Context lost"（开场白被吞），即使上一条恰好是 user 侥幸续上，
        // 新消息也不带 isOpening，阅读模式会从上一次见面的开场开始切片，表现为
        // 「新见面只有立绘模式是新剧情，阅读模式全是旧剧情」。
        if (lastMsg.metadata?.isOpening === true) {
            const { messages } = DatePrompts.buildPeekPayload({
                char,
                replyBudget: dateBudget(char.id),
                trace: isApiRequestCaptureArmed() ? new PeekTrace() : undefined,
                userProfile,
                allMsgs: preparedValidMsgs,
                sceneHint: activeMeetingContext ?? undefined,
                emojis,
                useVisionDescriptions: apiConfig.visionApi?.enabled === true,
            });
            const content = await dateReply(messages, Math.max(apiConfig.temperature ?? 0.85, 0.9), lastMsg.id, run, lastMsg);
            markDateTurnDirty(char);
            trackEvent('重掷见面回复', { 目标: '开场白' });
            // 阅读模式空会话时顶部渲染的开场 & 退出快照里的 peekStatus 同步成新开场
            setPeekStatus(content);

            setDateMessages(await loadRecentDateMessages(char.id));
            return content;
        }

        const validDateMsgs = preparedValidMsgs.filter(m => m.metadata?.source === 'date');
        const lastUserMsg = validDateMsgs[validDateMsgs.length - 1];
        if (!lastUserMsg || lastUserMsg.role !== 'user') throw new Error("Context lost");

        // Call API logic（与 handleSendMessage 共用 buildSessionPayload，只差 variant）
        // 历史裁到被重掷的那一轮为止：见面回复之后用户又在普通聊天里发过消息时，
        // validMsgs（全来源）的尾巴不是这条 date user，直接传进去会把那条聊天消息当成
        // 「待重发的最后一条」砍掉，同时 date user 又被追加一次（丢一条、重一条）。
        const { messages } = await DatePrompts.buildSessionPayload({
            char,
            userProfile,
            replyBudget: dateBudget(char.id),
            allMsgs: trimHistoryThrough(preparedValidMsgs, lastUserMsg.id),
            emojis,
            userText: lastUserMsg.content,
            variant: 'reroll',
            meetingContext: scenePrompt(activeMeetingContext, char.name),
            useVisionDescriptions: apiConfig.visionApi?.enabled === true,
        });
        // Reroll 略调高温度求多样性，但绝不低于用户配置的基线。
        const content = await dateReply(messages, Math.max(apiConfig.temperature ?? 0.85, 0.9), lastMsg.id, run, lastMsg);
        markDateTurnDirty(char);
        trackEvent('重掷见面回复', { 目标: '回复' });

        // Sync
        setDateMessages(await loadRecentDateMessages(char.id));

        // Memory Palace 后台流程（Reroll 也算一轮新输出）
        runMemoryPalacePostHook(char);

        return content;
   });

    // --- Editing & Deletion ---
    // 删改同样要打脏（对齐 Chat.tsx 的同款处理器）：云端快照里带着最近对话原文，
    // 不刷的话角色到点还会提起这条已经被删掉 / 已经改过的消息。
    const retryDeletionSync = async (targetId = char?.id): Promise<string[]> => {
        if (!targetId) return [];
        return finishDateDeletionSync(targetId, async () => {
            const fresh = await DB.getCharacter(targetId);
            if (!fresh) throw new Error('角色已不存在');
            if (fresh.activeMsg2Config) {
                await ActiveMsgClient.syncCharFirePacks([{
                    char: fresh, config: fresh.activeMsg2Config, userProfile, groups, realtimeConfig,
                }], true);
            }
        });
    };
    const deleteSelectedHistory = async (selection: DateDeleteSelection) => {
        if (!char || deletionInFlight.current) return;
        const targetId = char.id;
        deletionInFlight.current = true;
        setHistoryBusy(true);
        let committed = false;
        try {
            const plan = await previewDateDeletion(targetId, selection);
            if (!plan.messageIds.length) { addToast('没有可删除的见面消息', 'info'); return; }
            const rebuilt = plan.updates.memory_nodes?.length || 0;
            if (!window.confirm(`删除 ${plan.messageIds.length} 条见面消息？\n关联记忆：删除 ${plan.removedNodes.length} 条、重建 ${rebuilt} 条。\n将清理本地向量、BM25、关联事件盒和可溯源归档，并尝试同步远程向量与云端快照。\n${plan.warnings.join('\n')}\n收藏快照保留。操作不可撤销。`)) return;
            const result = await deleteDateHistory(plan, selection);
            committed = true;
            setHistoryMessages(prev => prev.filter(m => !result.messageIds.includes(m.id)));
            setDateMessages(prev => prev.filter(m => !result.messageIds.includes(m.id)));
            setSelectedHistoryGroups(new Set());
            setHistoryMenuMsg(null);
            const fresh = await DB.getCharacter(targetId);
            if (fresh) updateCharacter(targetId, { memories: fresh.memories, savedDateState: fresh.savedDateState });
            const all = await DB.getRecentMessagesByCharIdAndSource(targetId, 'date', Number.MAX_SAFE_INTEGER);
            setHistoryMessages(all);
            setHistoryReachedEnd(true);
            const syncErrors = await retryDeletionSync(targetId);
            const report = [`本地已删除 ${result.messageIds.length} 条消息；清理 ${result.removedNodes.length} 条记忆。`, ...result.warnings, ...syncErrors];
            setDeleteReport(report.join('\n'));
            window.alert(report.join('\n'));
            addToast(syncErrors.length || result.warnings.length ? '本地删除完成，请查看保留项与同步结果' : '删除及同步完成', 'info');
        } catch (e) {
            const text = `${committed ? '本地已删除，后续处理未完成：' : '删除未执行：'}${e instanceof Error ? e.message : String(e)}`;
            setDeleteReport(text); window.alert(text);
        } finally { deletionInFlight.current = false; setHistoryBusy(false); }
    };
    const handleDeleteMessage = (msg: Message) => deleteSelectedHistory({ messageIds: [msg.id] });
    const handleDeleteMessages = (ids: number[]) => deleteSelectedHistory({ messageIds: ids });
    const beginHistoryManagement = async () => {
        if (!char || historyBusy) return;
        if (historyManaging) { setHistoryManaging(false); setSelectedHistoryGroups(new Set()); return; }
        setHistoryBusy(true);
        try {
            // Full index scan before selecting groups: a paginated tail is not a whole encounter.
            const all = await DB.getRecentMessagesByCharIdAndSource(char.id, 'date', Number.MAX_SAFE_INTEGER);
            setHistoryMessages(all); setHistoryReachedEnd(true); setHistoryManaging(true);
        } catch (e) { addToast('完整记录读取失败，请重试', 'error'); }
        finally { setHistoryBusy(false); }
    };

    const confirmEditMessage = async () => {
        if (!editTargetMsg) return;
        await DB.updateMessage(editTargetMsg.id, editContent);
        setDateMessages(prev => prev.map(m => m.id === editTargetMsg.id ? { ...m, content: editContent } : m));
        markDateTurnDirty();
        setIsEditModalOpen(false);
        setEditTargetMsg(null);
        addToast('已修改', 'success');
        trackEvent('编辑一条见面消息');
    };

    // --- 目录式历史：折叠展开 + 组重命名 ---
    const toggleHistoryGroup = (groupId: string) => {
        setExpandedGroupIds(prev => {
            const next = new Set(prev);
            if (next.has(groupId)) next.delete(groupId);
            else next.add(groupId);
            return next;
        });
    };

    const handleRenameGroupOpen = (group: { id: string; messages: Message[] }) => {
        const opening = group.messages.find(m => m.metadata?.isOpening === true);
        if (!opening) return; // legacy 组无锚点，不支持自定义标题
        const current = typeof opening.metadata?.encounterTitle === 'string' ? opening.metadata.encounterTitle : '';
        setRenameGroupTarget({ groupId: group.id, openingMsgId: opening.id });
        setRenameGroupTitle(current);
    };

    const handleRenameGroupConfirm = async () => {
        if (!renameGroupTarget) return;
        const title = renameGroupTitle.trim().slice(0, 60);
        try {
            await DB.updateMessageMetadata(renameGroupTarget.openingMsgId, prev => ({ ...(prev || {}), encounterTitle: title }));
            setHistoryMessages(prev => prev.map(m => (
                m.id === renameGroupTarget.openingMsgId
                    ? { ...m, metadata: { ...(m.metadata || {}), encounterTitle: title } }
                    : m
            )));
            addToast(title ? '已命名' : '已恢复默认命名', 'success');
        } catch {
            addToast('命名失败，请重试', 'error');
        }
        setRenameGroupTarget(null);
    };

    // --- 留音海螺：陪伴历史精准收藏（文字选区 / 单句语音原声） ---
    const handleHistoryFavoriteText = async (msg: Message, selectedText: string, occurrence: number) => {
        const char = characters.find(c => c.id === msg.charId);
        if (!char) { addToast('收藏操作失败，请重试', 'error'); return; }
        try {
            const favorite = buildTextFragmentFavorite({ msg, char, selectedText, occurrence });
            await DB.saveMessageFavorite(favorite);
            // 精确回读验证：事务 oncomplete 后按 id 查得到才算成功，绝不静默
            const verify = await DB.getMessageFavoriteById(favorite.id);
            if (!verify || verify.contentSnapshot !== favorite.contentSnapshot || verify.charId !== char.id) {
                addToast('收藏未能保存，请重试', 'error');
                return;
            }
            addToast(verify.favoritedAt === favorite.favoritedAt ? '已收进留音海螺 🐚' : '这段已收藏过', 'success');
            trackEvent('收藏见面文字片段');
        } catch {
            addToast('收藏操作失败，请重试', 'error');
        }
    };

    // 语音原声选择器：只列出本页面播放过、原声仍可取的句子；一句都没有 = 原声未保存
    const [voicePickMsg, setVoicePickMsg] = useState<Message | null>(null);
    const handleHistoryPickVoice = (m: Message) => {
        const lines = cachedVoiceLinesForMessage(m.id);
        if (lines.length === 0) { addToast('原语音未保存，无法收藏原声', 'error'); return; }
        setVoicePickMsg(m);
    };

    const handleHistoryFavoriteVoiceLine = async (m: Message, lineIdx: number, lineText: string, key: string) => {
        const char = characters.find(c => c.id === m.charId);
        setVoicePickMsg(null);
        if (!char) { addToast('收藏操作失败，请重试', 'error'); return; }
        const result = await favoriteVoiceLine({ msg: m, char, lineIdx, lineText }, () => takeLineAudioBlob(key));
        if (result.ok) { addToast(result.created ? '已收进留音海螺 🐚（原声）' : '这句已收藏过', 'success'); if (result.created) trackEvent('收藏见面语音原声'); }
        else if (result.reason === 'audio_unavailable') addToast('原语音未保存，无法收藏原声', 'error');
        else addToast('收藏操作失败，请重试', 'error');
    };

    // （历史长按定时器已拆除：iOS 原生文字选区优先，消息管理改走每条消息的「···」按钮；
    //   桌面保留右键菜单作为第二入口。）

    const handleHistoryDelete = (msg: Message) => deleteSelectedHistory({ messageIds: [msg.id] });

    const handleHistoryEditOpen = (msg: Message) => {
        setHistoryEditMsg(msg);
        setHistoryEditContent(msg.content);
        setHistoryMenuMsg(null);
    };

    const handleHistoryEditConfirm = async () => {
        if (!historyEditMsg) return;
        await DB.updateMessage(historyEditMsg.id, historyEditContent);
        setHistoryMessages(prev => prev.map(m => (
            m.id === historyEditMsg.id ? { ...m, content: historyEditContent } : m
        )));
        markDateTurnDirty();
        setHistoryEditMsg(null);
        addToast('已修改', 'success');
        trackEvent('编辑见面记录里的一条消息');
    };

    const onExitSession = async (finalState: DateState) => {
        generation.current++;
        // 用户主动保存并退出 = 干净退出，撤销恢复哨兵。
        clearDateResumeAttempt();
        if (char) {
            try {
                await commitMeeting(char.id, { kind:'save', state:finalState });
                window.dispatchEvent(new CustomEvent('meeting-progress-saved', { detail: { charId:char.id } }));
                addToast('进度已保存', 'success');
            } catch (e) {
                if ((e as Error).message !== 'STALE') {
                    addToast('保存失败，请保留页面后重试。', 'error');
                    return false;
                }
                addToast('进度已变更，未覆盖较新的见面。', 'info');
            }
        }
        // 来自聊天：退出见面回聊天
        setMode('select');
        if (cameFromChat) returnToChat();
        setPeekStatus('');
        setHasSavedOpening(false);
        return true;
    };

    // 从选择页直接进设置（不用先进见面再点菜单），改完立绘/观测等即时生效
    const openSettings = (c: CharacterProfile) => {
        setActiveCharacterId(c.id);
        setPreviousMode('select');
        setMode('settings');
        trackEvent('打开见面设置面板', { from: 'select' });
    };

    const openHistory = async (c: CharacterProfile) => {
        setActiveCharacterId(c.id);
        // 见面历史按 source=date 独立读取，不受聊天侧记忆宫殿高水位影响。
        const msgs = await DB.getRecentMessagesByCharIdAndSource(c.id, 'date', DATE_HISTORY_MESSAGE_LIMIT);
        setHistoryMessages(msgs);
        setHistoryManaging(false); setSelectedHistoryGroups(new Set()); setDeleteReport('');
        setHistoryView('encounter');
        setHistorySortOrder('newest');
        setHistoryLoadLimit(DATE_HISTORY_MESSAGE_LIMIT);
        setHistoryReachedEnd(msgs.length < DATE_HISTORY_MESSAGE_LIMIT);
        const ledger = await readDeletionLedger(c.id);
        if (ledger) setDeleteReport([...(ledger.warnings || []), ...(ledger.syncErrors || []), ...(ledger.cloudPending ? ['云端快照尚未确认清理，请重试删除同步。'] : []), ...(ledger.remotePending.length ? [`远程向量待清理 ${ledger.remotePending.length} 条。`] : [])].join('\n'));
        setMode('history');
        trackEvent('打开见面记录');
    };

    const handleLoadMoreHistory = async () => {
        if (!char || historyBusy || historyReachedEnd) return;
        const nextLimit = historyLoadLimit + DATE_HISTORY_MESSAGE_LIMIT;
        setHistoryBusy(true);
        try {
            const msgs = await DB.getRecentMessagesByCharIdAndSource(char.id, 'date', nextLimit);
            setHistoryMessages(msgs);
            setHistoryLoadLimit(nextLimit);
            setHistoryReachedEnd(msgs.length < nextLimit);
        } catch (error) {
            console.error('Load Earlier Date History Error', error);
            addToast('更早的见面记录加载失败', 'error');
        } finally {
            setHistoryBusy(false);
        }
    };

    const exportHistoryGroups = async (groups: DateHistoryGroup[], scope: string) => {
        if (!char || groups.length === 0 || historyBusy) return;
        setHistoryBusy(true);
        try {
            const result = await shareOrDownloadFile({
                content: formatDateHistoryExport(char.name, groups, historyView),
                fileName: makeDateHistoryFileName(char.name, scope),
                mimeType: 'text/plain;charset=utf-8',
                shareTitle: `${char.name}的见面记录`,
            });
            addToast(result === 'shared' ? '已打开分享面板' : '见面记录已导出', 'success');
            trackEvent('导出见面记录', { 范围: scope, 整理方式: historyView === 'encounter' ? '按次' : '按日期' });
        } catch (error) {
            console.error('Export Date History Error', error);
            addToast('见面记录导出失败', 'error');
        } finally {
            setHistoryBusy(false);
        }
    };

    const handleExportAllHistory = async () => {
        if (!char || historyBusy) return;
        setHistoryBusy(true);
        try {
            // 导出属于用户主动操作，可以完整扫描该角色消息索引；只收集 source=date，避免把图片聊天读进内存。
            const allDateMessages = await DB.getRecentMessagesByCharIdAndSource(char.id, 'date', Number.MAX_SAFE_INTEGER);
            const allGroups = buildDateHistoryGroups(allDateMessages, historyView, historySortOrder);
            if (allGroups.length === 0) {
                addToast('暂无可导出的见面记录', 'info');
                return;
            }
            const result = await shareOrDownloadFile({
                content: formatDateHistoryExport(char.name, allGroups, historyView),
                fileName: makeDateHistoryFileName(char.name, `全部_${historyView === 'encounter' ? '按次' : '按日期'}`),
                mimeType: 'text/plain;charset=utf-8',
                shareTitle: `${char.name}的全部见面记录`,
            });
            addToast(result === 'shared' ? '已打开分享面板' : '全部见面记录已导出', 'success');
            trackEvent('导出全部见面记录', { 整理方式: historyView === 'encounter' ? '按次' : '按日期' });
        } catch (error) {
            console.error('Export All Date History Error', error);
            addToast('全部见面记录导出失败', 'error');
        } finally {
            setHistoryBusy(false);
        }
    };

    // --- Render ---

    // 聊天见面邀请的模式选择（陪伴/剧情）：优先级最高的入口层，玩家选完才进入见面流程。
    if (pendingMeetInvite) {
        const inv = pendingMeetInvite.invitation;
        return (
            <div className="absolute inset-0 z-50 flex flex-col items-center justify-center px-6" style={{ background: 'linear-gradient(180deg,#efe9f7 0%,#f4eff9 55%,#f7f2fb 100%)' }}>
                <div className="w-full max-w-xs rounded-3xl bg-white/70 backdrop-blur shadow-xl ring-1 ring-violet-100 p-5 text-center">
                    <div className="text-3xl mb-1">🤝</div>
                    <div className="text-sm font-bold text-slate-700 mb-0.5">你接受了{inv.initiatorName || 'TA'}的邀请</div>
                    {pendingMeetInvite.participantsText && (
                        <div className="text-[11px] text-slate-500 mb-2">将见到：{pendingMeetInvite.participantsText}</div>
                    )}
                    <p className="text-xs text-slate-600 leading-relaxed mb-4 px-1 break-words">「{inv.invitationText}」</p>
                    <div className="text-[11px] font-semibold text-slate-500 mb-2">想以哪种方式赴约？</div>
                    <div className="grid grid-cols-2 gap-2.5 mb-3">
                        <button
                            onClick={() => handleMeetInviteChoice('companion')}
                            className="rounded-2xl bg-violet-500 text-white py-3 text-sm font-bold shadow-lg shadow-violet-500/30 active:scale-95 transition"
                        >
                            陪伴
                            <div className="text-[9px] font-normal opacity-80 mt-0.5">安静地待在一起</div>
                        </button>
                        <button
                            onClick={() => handleMeetInviteChoice('story')}
                            className="rounded-2xl bg-white text-violet-600 py-3 text-sm font-bold shadow ring-1 ring-violet-200 active:scale-95 transition"
                        >
                            剧情
                            <div className="text-[9px] font-normal text-slate-400 mt-0.5">推进这段故事</div>
                        </button>
                    </div>
                    <button onClick={dismissMeetInviteChoice} className="text-[11px] text-slate-400 underline underline-offset-2">
                        先不进去（邀请卡仍保留在聊天里）
                    </button>
                </div>
            </div>
        );
    }

    // 剧情模式：聊天邀请/聊天按钮选「剧情」时同样进入（cameFromChat 只影响退出导航），
    // 不再因为来自聊天而被挡在 StoryTheater 外、静默落回陪伴列表。
    if (meetSurface === 'story' && mode === 'select') {
        return <StoryTheater
            onSwitchCompanion={() => { setMeetStoryLaunch(null); setMeetSurface('companion'); }}
            onClose={() => { setMeetStoryLaunch(null); if (cameFromChat) { returnToChat(); } else { closeApp(); } }}
            launchDraft={meetStoryLaunch}
            onLaunchConsumed={() => setMeetStoryLaunch(null)}
        />;
    }

    if (mode === 'select' || !char) {
        // 6 个角色一页，横向翻页（先按分组筛选，再切页）
        const selectChars = filterCharactersByGroup(characters, characterGroups, selectGroupId);
        const pages: CharacterProfile[][] = [];
        for (let i = 0; i < selectChars.length; i += SELECT_PAGE_SIZE) pages.push(selectChars.slice(i, i + SELECT_PAGE_SIZE));
        if (pages.length === 0) pages.push([]);
        // 浅色主题（参考「小屋 · 小小窝」房间）：薰衣草浅背景 + 柔星点 + 衬线标题 + 罗盘环角色卡
        const th = {
            pageBg: 'linear-gradient(180deg,#efe9f7 0%,#f4eff9 45%,#f7f2fb 100%)',
            stars: 'radial-gradient(1.5px 1.5px at 14% 16%,rgba(190,160,225,.45),transparent),radial-gradient(1px 1px at 80% 12%,rgba(220,190,235,.5),transparent),radial-gradient(1.5px 1.5px at 42% 28%,rgba(180,200,240,.4),transparent),radial-gradient(1px 1px at 86% 42%,rgba(200,175,230,.4),transparent),radial-gradient(1px 1px at 22% 66%,rgba(210,185,235,.35),transparent),radial-gradient(1px 1px at 66% 80%,rgba(200,210,240,.35),transparent)',
            title: '#6a5790', titleShadow: 'rgba(170,150,220,.4)', line: 'rgba(150,120,190,.5)',
            cardBorder: 'rgba(170,140,210,.3)', cardShadow: '0 8px 22px rgba(150,120,200,.18)',
            inner: 'rgba(170,140,210,.22)', gem: 'rgba(190,160,220,.85)',
            tick: 'rgba(170,140,210,.16)', halo: 'rgba(200,175,235,.3)',
            ring1: 'rgba(180,150,215,.5)', ring2: 'rgba(180,150,215,.25)', avGlow: 'rgba(190,160,235,.4)',
        };
        // 每张卡片按序循环的柔色底——粉/薰衣草/浅蓝渐变（同小小窝浅色卡）
        const CARD_TINTS = [
            'linear-gradient(180deg,rgba(250,212,228,.85),rgba(242,228,246,.8))',
            'linear-gradient(180deg,rgba(232,228,248,.85),rgba(242,238,250,.8))',
            'linear-gradient(180deg,rgba(226,216,246,.85),rgba(238,230,249,.8))',
            'linear-gradient(180deg,rgba(212,230,247,.85),rgba(234,240,250,.8))',
            'linear-gradient(180deg,rgba(226,212,245,.85),rgba(238,228,249,.8))',
            'linear-gradient(180deg,rgba(234,231,242,.88),rgba(242,240,247,.82))',
        ];
        return (
            <div className="h-full w-full relative overflow-hidden flex flex-col font-light" style={{ background: th.pageBg }}>
                {/* 柔星点氛围 */}
                <div className="absolute inset-0 pointer-events-none opacity-70" style={{ backgroundImage: th.stars }} />

                {/* 顶栏 + 标题 */}
                <div className="relative z-10 shrink-0" style={{ paddingTop: 'max(1.25rem, var(--safe-top))' }}>
                    <div className="relative flex items-center justify-center px-5 pt-2">
                        <button onClick={() => { if (cameFromChat) { returnToChat(); } else { closeApp(); } }}
                                className="absolute left-4 w-9 h-9 rounded-full flex items-center justify-center active:scale-90 transition-all"
                                style={{ color: '#8f7bb5', background: 'rgba(255,255,255,0.6)', boxShadow: '0 2px 8px rgba(150,120,200,0.15)' }}>
                            <CaretLeft size={19} weight="bold" />
                        </button>
                        <div className="text-center">
                            <h1 className="text-[26px] tracking-[0.14em]" style={{ fontFamily: `'Noto Serif SC',serif`, color: th.title, textShadow: `0 2px 18px ${th.titleShadow}` }}>选择见面对象</h1>
                            <div className="flex items-center justify-center gap-2 mt-1.5">
                                <span className="h-px w-10" style={{ background: `linear-gradient(90deg,transparent,${th.line})` }} />
                                <span className="text-[9px] tracking-[0.4em] font-bold" style={{ color: 'rgba(150,120,190,0.75)' }}>✦ CHOOSE CHARACTER ✦</span>
                                <span className="h-px w-10" style={{ background: `linear-gradient(270deg,transparent,${th.line})` }} />
                            </div>
                        </div>
                    </div>
                    <div className='mx-auto mt-4 mb-3 grid w-[min(18rem,calc(100%-2.5rem))] grid-cols-2 rounded-xl bg-white/45 p-1 shadow-sm'>
                        <button className='rounded-lg bg-white py-2 text-xs font-bold text-[#715d99] shadow-sm'>陪伴</button>
                        <button onClick={() => setMeetSurface('story')} className='rounded-lg py-2 text-xs font-bold text-[#8f7bb5]'>剧情</button>
                    </div>
                    {/* 分组筛选（没建分组时不渲染）。切组后回到第一页 */}
                    <CharacterGroupFilterBar characters={characters} groups={characterGroups} dark
                        value={selectGroupId}
                        onChange={(id) => { setSelectGroupId(id); setSelectPage(0); pagerRef.current?.scrollTo({ left: 0 }); }}
                        className="px-4 mb-3" />
                </div>

                {/* 分页卡片区 */}
                {selectChars.length === 0 ? (
                    <div className="relative z-10 flex-1 flex flex-col items-center justify-center gap-3" style={{ color: 'rgba(150,120,190,0.7)' }}>
                        <Sparkle size={40} weight="light" />
                        <span className="text-xs tracking-wider">{characters.length ? '该分组下没有角色' : '还没有可见面的角色'}</span>
                    </div>
                ) : (
                    <div ref={pagerRef} onScroll={onPagerScroll}
                         className="relative z-10 flex-1 min-h-0 flex overflow-x-auto snap-x snap-mandatory no-scrollbar"
                         style={{ scrollSnapType: 'x mandatory' }}>
                        {pages.map((page, pi) => (
                            <div key={pi} className="w-full shrink-0 snap-start h-full overflow-y-auto no-scrollbar px-5 pt-4">
                                <div className="grid grid-cols-2 gap-4 pb-6">
                                    {page.map((c, idx) => {
                                        const tint = CARD_TINTS[(pi * SELECT_PAGE_SIZE + idx) % CARD_TINTS.length];
                                        return (
                                        <div key={c.id} onClick={() => handleCharClick(c)}
                                             className="group relative rounded-2xl px-3 pt-8 pb-5 flex flex-col items-center active:scale-95 transition-all overflow-hidden"
                                             style={{ background: tint, border: `1px solid ${th.cardBorder}`, boxShadow: th.cardShadow }}>
                                            {/* 内描框 + 四角宝石 */}
                                            <div className="absolute inset-[7px] rounded-xl pointer-events-none" style={{ border: `1px solid ${th.inner}` }} />
                                            <span className="absolute top-[10px] left-[10px] w-1.5 h-1.5 rotate-45" style={{ background: th.gem }} />
                                            <span className="absolute top-[10px] right-[10px] w-1.5 h-1.5 rotate-45" style={{ background: th.gem }} />
                                            <span className="absolute bottom-[10px] left-[10px] w-1.5 h-1.5 rotate-45" style={{ background: th.gem }} />
                                            <span className="absolute bottom-[10px] right-[10px] w-1.5 h-1.5 rotate-45" style={{ background: th.gem }} />
                                            {/* 在线徽标 */}
                                            <div className="absolute top-2.5 left-2.5 flex items-center gap-1 px-1.5 py-0.5 rounded-full z-10"
                                                 style={{ background: 'rgba(255,255,255,0.8)', border: '1px solid rgba(120,200,160,0.4)', boxShadow: '0 1px 4px rgba(120,90,170,0.12)' }}>
                                                <span className="relative flex h-1.5 w-1.5">
                                                    <span className="absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-60 animate-ping" />
                                                    <span className="relative inline-flex rounded-full h-1.5 w-1.5 bg-emerald-500" />
                                                </span>
                                                <span className="text-[8px] font-bold text-emerald-600 tracking-wider">在线</span>
                                            </div>
                                            {/* 设置 / 记录（竖排） */}
                                            <div className="absolute top-2 right-2 flex flex-col gap-1 z-20">
                                                <button onClick={(e) => { e.stopPropagation(); openSettings(c); }} title="布置场景 / 设定立绘 / 观测"
                                                        className="w-7 h-7 rounded-lg text-purple-500 flex items-center justify-center active:scale-90 transition-all"
                                                        style={{ background: 'rgba(255,255,255,0.88)', boxShadow: '0 1px 5px rgba(120,90,170,0.2)' }}>
                                                    <GearSix size={15} weight="fill" />
                                                </button>
                                                <button onClick={(e) => { e.stopPropagation(); openHistory(c); }} title="见面记录"
                                                        className="w-7 h-7 rounded-lg text-purple-500 flex items-center justify-center active:scale-90 transition-all"
                                                        style={{ background: 'rgba(255,255,255,0.88)', boxShadow: '0 1px 5px rgba(120,90,170,0.2)' }}>
                                                    <BookOpen size={15} weight="fill" />
                                                </button>
                                            </div>
                                            {/* 头像 + 罗盘环 + 双层环 + 光晕 */}
                                            <div className="relative w-[92px] h-[92px] flex items-center justify-center mt-1">
                                                <div className="absolute w-[124px] h-[124px] rounded-full" style={{ background: `repeating-conic-gradient(from 0deg, ${th.tick} 0deg 2.4deg, transparent 2.4deg 9deg)`, WebkitMaskImage: 'radial-gradient(circle, transparent 40%, #000 44%, #000 50%, transparent 55%)', maskImage: 'radial-gradient(circle, transparent 40%, #000 44%, #000 50%, transparent 55%)' }} />
                                                <div className="absolute w-[110px] h-[110px] rounded-full" style={{ background: `radial-gradient(circle, ${th.halo}, transparent 62%)` }} />
                                                <div className="absolute inset-[8px] rounded-full" style={{ border: `1px solid ${th.ring1}` }} />
                                                <div className="absolute inset-[12px] rounded-full" style={{ border: `1px solid ${th.ring2}` }} />
                                                <div className="w-[70px] h-[70px] rounded-full overflow-hidden" style={{ boxShadow: `0 0 18px ${th.avGlow}` }}>
                                                    <img src={c.avatar} className="w-full h-full object-cover" alt={c.name} />
                                                </div>
                                                {c.savedDateState && (
                                                    <div title="有存档" className="absolute bottom-0 right-1.5 w-[22px] h-[22px] rounded-full flex items-center justify-center" style={{ background: '#fbbf24', boxShadow: '0 1px 5px rgba(180,120,20,0.4)' }}>
                                                        <Sparkle size={12} weight="fill" className="text-white" />
                                                    </div>
                                                )}
                                            </div>
                                            {/* 名字 + 简介 */}
                                            <span className="mt-3 text-[14px] font-semibold tracking-wide truncate max-w-full" style={{ color: '#4b3b6b', fontFamily: `'Noto Serif SC',serif` }}>{c.name}</span>
                                            <span className="mt-0.5 text-[10px] truncate max-w-full" style={{ color: c.description ? 'rgba(120,95,160,0.78)' : 'rgba(150,130,185,0.6)' }}>{c.description || '走过去见 ta'}</span>
                                        </div>
                                        );
                                    })}
                                </div>
                            </div>
                        ))}
                    </div>
                )}

                {/* 页码点 */}
                {pages.length > 1 && (
                    <div className="relative z-10 shrink-0 flex justify-center items-center gap-2 py-3">
                        {pages.map((_, pi) => (
                            <button key={pi} onClick={() => goSelectPage(pi)} aria-label={`第 ${pi + 1} 页`}
                                    className="h-2 rounded-full transition-all"
                                    style={{ width: pi === selectPage ? 24 : 8, background: pi === selectPage ? '#a78bd6' : 'rgba(170,140,210,0.35)' }} />
                        ))}
                    </div>
                )}

                <Modal isOpen={!!pendingSessionChar} title="发现进度" onClose={() => { invitation.current = null; setPendingSessionChar(null); if (cameFromChat) returnToChat(); }} footer={<div className="flex gap-3 w-full"><button onClick={handleStartNewSession} className="flex-1 py-3 bg-slate-100 rounded-2xl text-slate-600 font-bold">新的见面</button><button onClick={handleResumeSession} className="flex-1 py-3 bg-green-500 text-white rounded-2xl font-bold shadow-lg shadow-green-200">继续上次</button></div>}>
                    <div className="text-center text-slate-500 text-sm py-4">检测到 {pendingSessionChar?.name} 有未结束的见面。<br/><span className="text-xs text-slate-400 mt-2 block">(存档时间: {pendingSessionChar?.savedDateState?.timestamp ? new Date(pendingSessionChar.savedDateState.timestamp).toLocaleString() : 'Unknown'})</span></div>
                </Modal>
            </div>
        );
    }

    if (mode === 'history') {
        return (
            <div className="h-full w-full bg-slate-50 flex flex-col font-light" onClick={() => historyMenuMsg && setHistoryMenuMsg(null)}>
                <div className="border-b border-slate-200 bg-white sticky top-0 z-10" style={{ paddingTop: 'var(--safe-top)' }}>
                    <div className="h-16 flex items-center justify-between px-4">
                        <button onClick={handleBack} className="p-2 -ml-2 rounded-full hover:bg-slate-100"><svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-6 h-6"><path strokeLinecap="round" strokeLinejoin="round" d="M15.75 19.5 8.25 12l7.5-7.5" /></svg></button>
                        <div className="text-center min-w-0">
                            <div className="font-bold text-slate-700">见面记录</div>
                            <div className="text-[10px] text-slate-400 truncate max-w-36">{char.name}</div>
                        </div>
                        <button
                            onClick={(event) => { event.stopPropagation(); handleExportAllHistory(); }}
                            disabled={historyBusy || historyMessages.length === 0}
                            className="text-xs font-bold text-blue-500 px-2 py-2 -mr-2 rounded-lg hover:bg-blue-50 disabled:opacity-40"
                        >
                            导出全部
                        </button>
                    </div>
                    <div className="px-4 pb-3 flex items-center gap-2">
                        <div className="flex-1 p-1 rounded-xl bg-slate-100 flex">
                            <button
                                onClick={() => { setHistoryView('encounter'); setSelectedHistoryGroups(new Set()); }}
                                className={`flex-1 py-1.5 rounded-lg text-xs font-bold transition-all ${historyView === 'encounter' ? 'bg-white text-slate-800 shadow-sm' : 'text-slate-400'}`}
                            >按次</button>
                            <button
                                onClick={() => { setHistoryView('date'); setSelectedHistoryGroups(new Set()); }}
                                className={`flex-1 py-1.5 rounded-lg text-xs font-bold transition-all ${historyView === 'date' ? 'bg-white text-slate-800 shadow-sm' : 'text-slate-400'}`}
                            >按日期</button>
                        </div>
                        <button
                            onClick={() => setHistorySortOrder(order => order === 'newest' ? 'oldest' : 'newest')}
                            className="h-9 px-3 rounded-xl border border-slate-200 bg-white text-[11px] font-bold text-slate-500 whitespace-nowrap"
                            title="切换排序方向"
                        >
                            {historySortOrder === 'newest' ? '新 → 旧' : '旧 → 新'}
                        </button>
                    </div>
                </div>
                <div className="px-4 py-2 flex flex-wrap items-center gap-3 text-xs">
                    <button disabled={historyBusy} onClick={beginHistoryManagement} className="px-3 py-2 rounded-lg bg-white border">{historyManaging ? '退出管理' : '多选管理'}</button>
                    {historyManaging && <>
                        <button disabled={historyBusy} onClick={() => setSelectedHistoryGroups(new Set(historyGroups.map(g => g.id)))}>全选</button>
                        <button disabled={historyBusy} onClick={() => setSelectedHistoryGroups(new Set())}>清空选择</button>
                        <button className="text-red-600" disabled={historyBusy || !selectedHistoryGroups.size} onClick={() => void deleteSelectedHistory({ view: historyView, anchorIds: historyGroups.filter(g => selectedHistoryGroups.has(g.id)).map(g => g.messages[0].id) })}>删除选中 {selectedHistoryGroups.size} 组</button>
                    </>}
                    <button disabled={historyBusy} onClick={async () => {
                        setHistoryBusy(true);
                        try { const errors = await retryDeletionSync(); setDeleteReport(errors.length ? errors.join('\n') : '待处理同步已完成。旧版来源不明的记忆仍需人工核查。'); }
                        catch (e) { setDeleteReport(`同步失败：${String(e)}`); }
                        finally { setHistoryBusy(false); }
                    }}>重试删除同步</button>
                </div>
                {deleteReport && <div role="status" className="mx-4 p-3 rounded-lg bg-amber-50 text-amber-900 text-xs whitespace-pre-wrap max-h-40 overflow-auto">{deleteReport}</div>}
                <div className="flex-1 overflow-y-auto p-4 space-y-6 pb-20">
                    {historyGroups.length === 0 ? <div className="flex flex-col items-center justify-center h-64 text-slate-400 gap-2"><BookOpen size={48} className="opacity-50" /><span className="text-xs">暂无见面记录</span></div> : historyGroups.map((group) => {
                        const expanded = expandedGroupIds.has(group.id);
                        const groupTitle = historyView === 'encounter'
                            ? (group.title || defaultEncounterTitle(group.startAt))
                            : formatDateHistoryDate(group.startAt);
                        return (
                        <div key={group.id} className="bg-white rounded-2xl shadow-sm border border-slate-100 overflow-hidden">
                            <div
                                className={`bg-slate-50 px-4 py-3 flex gap-3 justify-between items-center cursor-pointer select-none active:bg-slate-100 ${expanded ? 'border-b border-slate-100' : ''}`}
                                onClick={() => toggleHistoryGroup(group.id)}
                            >
                                {historyManaging && <input type="checkbox" aria-label={`选择${groupTitle}`} checked={selectedHistoryGroups.has(group.id)} onClick={e => e.stopPropagation()} onChange={() => setSelectedHistoryGroups(prev => { const next = new Set(prev); if (next.has(group.id)) next.delete(group.id); else next.add(group.id); return next; })} />}
                                <div className="min-w-0 flex-1">
                                    <div className="text-xs font-bold text-slate-600 tracking-wide truncate flex items-center gap-1.5">
                                        {groupTitle && historyView === 'encounter' && group.title && <span title="自定义标题">✎</span>}
                                        <span className="truncate">{groupTitle}</span>
                                    </div>
                                    <div className="text-[10px] text-slate-400 mt-1">
                                        {historyView === 'encounter'
                                            ? (group.hasOpeningAnchor ? '一次完整见面' : '旧记录 · 按日期兼容整理')
                                            : (group.encounterCount > 0 ? `${group.encounterCount} 次开场` : '旧记录')}
                                        {' · '}{group.messages.length} 句
                                        {' · '}{formatDateHistoryTime(group.startAt)} - {formatDateHistoryTime(group.endAt)}
                                    </div>
                                </div>
                                <div className="shrink-0 flex items-center gap-2">
                                    <button disabled={historyBusy} className="text-[11px] text-red-500" onClick={event => { event.stopPropagation(); void deleteSelectedHistory({ view: historyView, anchorIds: [group.messages[0].id] }); }}>删除</button>
                                    {historyView === 'encounter' && group.hasOpeningAnchor && (
                                        <button
                                            onClick={(event) => { event.stopPropagation(); handleRenameGroupOpen(group); }}
                                            title="给这次见面起个名字"
                                            className="text-[11px] font-bold text-slate-400 bg-white border border-slate-200 px-2.5 py-1.5 rounded-full hover:text-slate-600"
                                        >命名</button>
                                    )}
                                    <button
                                        onClick={(event) => {
                                            event.stopPropagation();
                                            exportHistoryGroups([group], `${historyView === 'encounter' ? '本次' : '当天'}_${group.dateKey}`);
                                        }}
                                        disabled={historyBusy}
                                        className="text-[11px] font-bold text-blue-500 bg-blue-50 px-3 py-1.5 rounded-full disabled:opacity-40"
                                    >导出</button>
                                    <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor" className={`w-4 h-4 text-slate-400 transition-transform ${expanded ? 'rotate-90' : ''}`}><path strokeLinecap="round" strokeLinejoin="round" d="m8.25 4.5 7.5 7.5-7.5 7.5" /></svg>
                                </div>
                            </div>
                            {expanded && (
                            <div className="p-4 space-y-4">
                                {group.messages.map(m => {
                                    const text = (m.content || '').replace(/\[.*?\]/g, '').trim();
                                    return (
                                        <div
                                            key={m.id}
                                            data-frag-msg={m.id}
                                            className={`relative flex flex-col ${m.role === 'user' ? 'items-end' : 'items-start'} select-text`}
                                            onContextMenu={(e) => { e.preventDefault(); setHistoryMenuMsg(m); setHistoryMenuPos({ x: e.clientX, y: e.clientY }); }}
                                        >
                                            <button
                                                onClick={(e) => { e.stopPropagation(); setHistoryMenuMsg(m); setHistoryMenuPos({ x: e.clientX, y: e.clientY }); }}
                                                title="消息管理（语音原声 / 编辑 / 删除）"
                                                aria-label="消息管理"
                                                className="absolute -top-2 right-0 w-6 h-6 rounded-full flex items-center justify-center text-[13px] leading-none text-slate-300 select-none active:scale-90 transition-transform hover:bg-slate-100"
                                            >···</button>
                                            <div className={`max-w-[90%] text-sm leading-relaxed whitespace-pre-wrap ${m.role === 'user' ? 'text-slate-500 text-right italic' : 'text-slate-800'}`}>
                                                {m.role === 'user' ? <span className="bg-slate-100 px-3 py-2 rounded-xl rounded-tr-none inline-block">{text}</span> : <span>{text || '(无内容)'}</span>}
                                            </div>
                                            <div className="text-[9px] text-slate-300 mt-1 px-1">{formatDateHistoryTime(m.timestamp)}</div>
                                        </div>
                                    );
                                })}
                            </div>
                            )}
                        </div>
                        );
                    })}
                    {!historyReachedEnd && historyMessages.length > 0 && (
                        <button
                            onClick={handleLoadMoreHistory}
                            disabled={historyBusy}
                            className="w-full py-3 rounded-2xl border border-slate-200 bg-white text-xs font-bold text-slate-500 disabled:opacity-50"
                        >
                            {historyBusy ? '正在加载…' : '加载更早的见面记录'}
                        </button>
                    )}
                </div>

                {/* Long-press context menu */}
                {historyMenuMsg && (
                    <div
                        className="fixed z-50 bg-white rounded-xl shadow-lg border border-slate-200 overflow-hidden animate-fade-in"
                        style={{ top: Math.min(historyMenuPos.y, window.innerHeight - 120), left: Math.min(historyMenuPos.x, window.innerWidth - 140) }}
                        onClick={(e) => e.stopPropagation()}
                    >
                        <button
                            onClick={() => { const m = historyMenuMsg; setHistoryMenuMsg(null); if (m) handleHistoryPickVoice(m); }}
                            className="w-full px-5 py-3 text-sm text-left text-slate-700 hover:bg-slate-50 active:bg-slate-100 flex items-center gap-2"
                        >
                            <span className="text-base leading-none">🐚</span>
                            收藏语音原声
                        </button>
                        <div className="border-t border-slate-100" />
                        <button
                            onClick={() => handleHistoryEditOpen(historyMenuMsg)}
                            className="w-full px-5 py-3 text-sm text-left text-slate-700 hover:bg-slate-50 active:bg-slate-100 flex items-center gap-2"
                        >
                            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-4 h-4"><path strokeLinecap="round" strokeLinejoin="round" d="m16.862 4.487 1.687-1.688a1.875 1.875 0 1 1 2.652 2.652L6.832 19.82a4.5 4.5 0 0 1-1.897 1.13l-2.685.8.8-2.685a4.5 4.5 0 0 1 1.13-1.897L16.863 4.487Z" /></svg>
                            编辑
                        </button>
                        <div className="border-t border-slate-100" />
                        <button
                            onClick={() => handleHistoryDelete(historyMenuMsg)}
                            className="w-full px-5 py-3 text-sm text-left text-red-500 hover:bg-red-50 active:bg-red-100 flex items-center gap-2"
                        >
                            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-4 h-4"><path strokeLinecap="round" strokeLinejoin="round" d="m14.74 9-.346 9m-4.788 0L9.26 9m9.968-3.21c.342.052.682.107 1.022.166m-1.022-.165L18.16 19.673a2.25 2.25 0 0 1-2.244 2.077H8.084a2.25 2.25 0 0 1-2.244-2.077L4.772 5.79m14.456 0a48.108 48.108 0 0 0-3.478-.397m-12 .562c.34-.059.68-.114 1.022-.165m0 0a48.11 48.11 0 0 1 3.478-.397m7.5 0v-.916c0-1.18-.91-2.164-2.09-2.201a51.964 51.964 0 0 0-3.32 0c-1.18.037-2.09 1.022-2.09 2.201v.916m7.5 0a48.667 48.667 0 0 0-7.5 0" /></svg>
                            删除
                        </button>
                    </div>
                )}

                {/* History edit modal */}
                <Modal isOpen={!!historyEditMsg} title="编辑消息" onClose={() => setHistoryEditMsg(null)} footer={
                    <div className="flex gap-3 w-full">
                        <button onClick={() => setHistoryEditMsg(null)} className="flex-1 py-3 bg-slate-100 rounded-2xl text-slate-600 font-bold">取消</button>
                        <button onClick={handleHistoryEditConfirm} className="flex-1 py-3 bg-blue-500 text-white rounded-2xl font-bold shadow-lg shadow-blue-200">保存</button>
                    </div>
                }>
                    <textarea
                        value={historyEditContent}
                        onChange={(e) => setHistoryEditContent(e.target.value)}
                        className="w-full h-48 p-3 border border-slate-200 rounded-xl text-sm resize-none focus:outline-none focus:ring-2 focus:ring-blue-300"
                    />
                </Modal>

                {/* 目录命名弹窗：标题存开场消息 metadata.encounterTitle，留空恢复默认命名 */}
                <Modal isOpen={!!renameGroupTarget} title="给这次见面起个名字" onClose={() => setRenameGroupTarget(null)} footer={
                    <div className="flex gap-3 w-full">
                        <button onClick={() => setRenameGroupTarget(null)} className="flex-1 py-3 bg-slate-100 rounded-2xl text-slate-600 font-bold">取消</button>
                        <button onClick={handleRenameGroupConfirm} className="flex-1 py-3 bg-blue-500 text-white rounded-2xl font-bold shadow-lg shadow-blue-200">保存</button>
                    </div>
                }>
                    <input
                        value={renameGroupTitle}
                        onChange={(e) => setRenameGroupTitle(e.target.value)}
                        maxLength={60}
                        placeholder="留空则恢复默认日期命名"
                        className="w-full p-3 border border-slate-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-blue-300"
                    />
                    <p className="text-[11px] text-slate-400 mt-2">默认命名形如「2026年10月14日 · 晚间陪伴」，保存在这次见面的开场记录里。</p>
                </Modal>

                {/* 语音原声选择器：只列本页面播放过、原声仍可取的句子；每句独立收藏 */}
                <Modal isOpen={!!voicePickMsg} title="收藏哪一句的原声？" onClose={() => setVoicePickMsg(null)}>
                    <div className="flex flex-col gap-2 max-h-72 overflow-y-auto">
                        {voicePickMsg && cachedVoiceLinesForMessage(voicePickMsg.id).map(({ lineIdx, lineText, key }) => (
                            <button
                                key={key}
                                onClick={() => { void handleHistoryFavoriteVoiceLine(voicePickMsg, lineIdx, lineText || '(无台词文字)', key); }}
                                className="text-left p-3 rounded-xl border border-slate-200 hover:bg-slate-50 active:bg-slate-100 text-sm text-slate-700 leading-relaxed"
                            >
                                <span className="text-[10px] text-slate-400 mr-2">第 {lineIdx + 1} 句</span>
                                {(lineText || '(无台词文字)').slice(0, 80)}
                            </button>
                        ))}
                    </div>
                    <p className="text-[11px] text-slate-400 mt-3">列表只包含本次打开页面后播放过的台词；其余原声未保存，无法收藏。</p>
                </Modal>

                {/* 留音海螺：历史消息原生选区 → 浮动「收藏选中文字」按钮 */}
                <SelectionFavoriteAffix
                    resolveMessage={(msgId) => historyMessages.find(m => m.id === msgId)}
                    onFavoriteText={(msg, selectedText, occurrence) => { void handleHistoryFavoriteText(msg, selectedText, occurrence); }}
                    onError={(reason) => addToast(reason === 'no_selection' ? '请先长按选中要收藏的文字' : '找不到选中文字所属的消息', 'error')}
                />
            </div>
        );
    }

    if (mode === 'peek') {
        return (
            <div className="h-full w-full bg-black relative flex flex-col font-sans overflow-hidden">
                <div className="pt-24 flex flex-col items-center z-10 shrink-0">
                     <div className="text-xs font-mono text-neutral-500 mb-2 tracking-[0.2em] font-medium">{virtualTime.day.toUpperCase()} {formatTime()}</div>
                     <h2 className="text-4xl font-light text-white tracking-[0.3em] uppercase">{char.name}</h2>
                </div>
                {peekLoading && (
                    <div className="flex-1 flex flex-col items-center justify-center -mt-20 z-10"><div className="w-12 h-[1px] bg-neutral-800 mb-12"></div><div className="w-[1px] h-12 bg-gradient-to-b from-transparent via-white to-transparent animate-pulse mb-6"></div><p className="text-sm font-light text-neutral-500 italic tracking-widest">正在感知...</p></div>
                )}
                {!peekLoading && peekStatus && (
                    <div className="flex-1 min-h-0 flex flex-col px-8 pb-10 z-10 animate-fade-in">
                        <div className="flex-1 overflow-y-auto no-scrollbar mb-8 mask-image-gradient pt-8"><div className="min-h-full flex flex-col justify-center"><p className="text-neutral-300 text-[15px] leading-8 tracking-wide text-justify font-light select-none whitespace-pre-wrap">{peekStatus}</p></div></div>
                        <div className="shrink-0 flex flex-col items-center gap-6">
                             <div className="w-full flex gap-3">
                                 {/* 修改这里：调用 handleEnterSession 确保开场白被保存 */}
                                 <button onClick={handleEnterSession} className="flex-1 h-14 bg-white text-black rounded-full font-bold tracking-[0.1em] text-sm shadow-[0_0_20px_rgba(255,255,255,0.1)] active:scale-95 transition-transform hover:bg-neutral-200">走过去 (Approach)</button>
                                 <button onClick={() => { trackEvent('重新感知一次角色状态'); startPeek(char, activeMeetingContext); }} className="w-14 h-14 bg-neutral-800 text-white rounded-full flex items-center justify-center border border-neutral-700 shadow-lg active:scale-90 transition-transform"><svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-6 h-6"><path strokeLinecap="round" strokeLinejoin="round" d="M16.023 9.348h4.992v-.001M2.985 19.644v-4.992m0 0h4.992m-4.993 0 3.181 3.183a8.25 8.25 0 0 0 13.803-3.7M4.031 9.865a8.25 8.25 0 0 1 13.803-3.7l3.181 3.182m0-4.991v4.99" /></svg></button>
                             </div>
                             <div className="flex flex-col items-center gap-3 text-[10px] text-neutral-600 font-medium tracking-wider"><button onClick={() => { setPreviousMode('peek'); setMode('settings'); trackEvent('打开见面设置面板', { from: 'peek' }); }} className="hover:text-neutral-400 transition-colors">布置场景 / 设定立绘</button><button onClick={handleBack} className="hover:text-neutral-400 transition-colors">悄悄离开</button></div>
                        </div>
                    </div>
                )}
                {/* 兜底：感知结束但 peekStatus 为空（历史上模型空回复会走到这）——
                    以前这里什么都不渲染，页面只剩角色名的纯黑屏，连退出按钮都没有 */}
                {!peekLoading && !peekStatus && (
                    <div className="flex-1 flex flex-col items-center justify-center gap-8 -mt-20 z-10 animate-fade-in">
                        <p role="alert" className="px-8 text-sm text-neutral-300 text-center break-words">{peekError || `未能感知到 ${char.name} 的状态`}</p>
                        <button onClick={() => { trackEvent('重新感知一次角色状态'); startPeek(char, activeMeetingContext); }} className="h-12 px-10 bg-white text-black rounded-full font-bold tracking-[0.1em] text-sm active:scale-95 transition-transform hover:bg-neutral-200">重新感知</button>
                        <button onClick={handleBack} className="text-[10px] text-neutral-600 font-medium tracking-wider hover:text-neutral-400 transition-colors">悄悄离开</button>
                    </div>
                )}
            </div>
        );
    }

    if (mode === 'settings') {
        return <DateSettings char={char} onBack={() => setMode(previousMode)} />;
    }

    if (mode === 'session') {
        return (
            <>
                <DateSession
                    char={char}
                    userProfile={userProfile}
                    messages={dateMessages}
                    peekStatus={peekStatus}
                    key={version.current}
                    initialState={resumeSnapshot.current}
                    meetingContext={activeMeetingContext ?? undefined}
                    meetingVersion={version.current}
                    onSendMessage={handleSendMessage}
                    onReroll={handleReroll}
                    onExit={onExitSession}
                    onEditMessage={(msg) => { setEditTargetMsg(msg); setEditContent(msg.content); setIsEditModalOpen(true); }}
                    onDeleteMessage={handleDeleteMessage}
                    onDeleteMessages={handleDeleteMessages}
                    onSettings={() => {}} // Removed parent state change, DateSession handles it internally now
                    onLoadMoreHistory={handleLoadMoreDateHistory}
                    historyLoadLimit={dateLoadLimit}
                    historyReachedEnd={dateHistoryReachedEnd}
                />

                {/* 记忆整理中 — 顶部浮动胶囊（与聊天侧外观一致） */}
                {memoryPalaceStatus && (
                    <div
                        className="absolute top-[76px] left-1/2 z-[150] animate-fade-in"
                        style={{ transform: 'translateX(-50%)', pointerEvents: 'none', willChange: 'transform, opacity' }}
                    >
                        <div
                            className="flex items-center gap-2.5 pl-2.5 pr-3.5 py-2 max-w-[18rem]"
                            style={{
                                background: 'rgba(255,255,255,0.88)',
                                borderRadius: 999,
                                border: '1px solid rgba(99,102,241,0.18)',
                                boxShadow: '0 6px 18px -6px rgba(15,23,42,0.22)',
                            }}
                        >
                            <span
                                className="shrink-0 inline-block w-3.5 h-3.5 rounded-full border-2 border-slate-200 animate-spin"
                                style={{ borderTopColor: '#6366f1', animationDuration: '0.9s' }}
                            />
                            <span className="text-[11px] font-semibold text-slate-700 whitespace-nowrap">
                                {char.name}正在沉思
                            </span>
                            <span className="text-[10px] text-slate-400 truncate">{memoryPalaceStatus}</span>
                        </div>
                    </div>
                )}

                {/* 记忆整理结果 — 弹窗 */}
                {memoryPalaceResult && (
                    <div
                        className="absolute inset-0 z-[200] flex items-center justify-center p-4 animate-fade-in"
                        style={{ pointerEvents: 'all', background: 'rgba(15,23,42,0.55)' }}
                        onClick={() => setMemoryPalaceResult(null)}
                    >
                        <div
                            className="w-full max-w-sm max-h-[82vh] overflow-hidden flex flex-col relative"
                            style={{
                                background: 'linear-gradient(160deg, #ffffff 0%, #f8fafc 100%)',
                                borderRadius: 28,
                                border: '1px solid rgba(148,163,184,0.18)',
                                boxShadow: '0 20px 50px -20px rgba(15,23,42,0.35)',
                            }}
                            onClick={(e) => e.stopPropagation()}
                        >
                            <div
                                className="absolute top-0 left-0 right-0 h-[2px] pointer-events-none"
                                style={{ background: 'linear-gradient(90deg, transparent, #6366f1, #a5b4fc, #6366f1, transparent)' }}
                            />
                            <div className="px-6 pt-7 pb-4 text-center">
                                <div
                                    className="w-14 h-14 mx-auto rounded-2xl flex items-center justify-center mb-3"
                                    style={{
                                        background: 'linear-gradient(135deg, rgba(99,102,241,0.12), rgba(129,140,248,0.06))',
                                        border: '1px solid rgba(99,102,241,0.15)',
                                    }}
                                >
                                    <span style={{ fontSize: 26 }}>🗂️</span>
                                </div>
                                <div className="text-[10px] tracking-[0.25em] uppercase font-semibold" style={{ color: '#6366f1' }}>Memory Palace</div>
                                <p className="text-[17px] font-bold mt-1" style={{ color: '#0f172a' }}>记忆整理完成</p>
                                <p className="text-[11px] text-slate-400 mt-1">
                                    新增 {memoryPalaceResult.stored} 条 · 去重跳过 {memoryPalaceResult.skipped} 条
                                    {memoryPalaceResult.batches.length > 1 && ` · ${memoryPalaceResult.batches.length} 批`}
                                </p>
                                {memoryPalaceResult.batches.some(b => !b.ok) && (
                                    <p className="text-[10px] text-red-500 mt-1">
                                        {memoryPalaceResult.batches.filter(b => !b.ok).map(b => `第 ${b.index} 批失败`).join(', ')}
                                    </p>
                                )}
                            </div>
                            <div className="flex-1 overflow-y-auto px-5 pb-4 space-y-2 no-scrollbar">
                                {memoryPalaceResult.memories.map((m, i) => {
                                    const roomMeta: Record<string, { label: string; color: string }> = {
                                        living_room: { label: '客厅', color: '#f59e0b' },
                                        bedroom: { label: '卧室', color: '#8b5cf6' },
                                        study: { label: '书房', color: '#0ea5e9' },
                                        user_room: { label: '用户房间', color: '#ec4899' },
                                        self_room: { label: '自我房间', color: '#10b981' },
                                        attic: { label: '阁楼', color: '#6366f1' },
                                        windowsill: { label: '窗台', color: '#14b8a6' },
                                    };
                                    const meta = roomMeta[m.room] || { label: m.room, color: '#64748b' };
                                    const roomLabel = getRoomLabel(m.room as any, userProfile?.name) || meta.label;
                                    return (
                                        <div
                                            key={i}
                                            className="p-3 rounded-2xl"
                                            style={{
                                                background: 'rgba(255,255,255,0.75)',
                                                border: `1px solid ${meta.color}22`,
                                                boxShadow: `0 2px 8px ${meta.color}14, inset 0 1px 0 rgba(255,255,255,0.8)`,
                                            }}
                                        >
                                            <div className="flex items-center gap-2 mb-1.5">
                                                <span className="text-[10px] px-2 py-0.5 rounded-full font-semibold"
                                                    style={{ background: `${meta.color}18`, color: meta.color }}
                                                >
                                                    {roomLabel}
                                                </span>
                                                <span className="text-[10px] text-slate-400">{m.mood}</span>
                                                <span className="text-[10px] font-bold ml-auto" style={{ color: '#f59e0b' }}>{'★'.repeat(Math.min(m.importance, 5))}</span>
                                            </div>
                                            <p className="text-[12px] text-slate-700 leading-relaxed">{m.content}</p>
                                            {m.tags.length > 0 && (
                                                <div className="flex gap-1 mt-2 flex-wrap">
                                                    {m.tags.map((t, j) => (
                                                        <span key={j} className="text-[9px] px-1.5 py-0.5 rounded-full"
                                                            style={{ background: 'rgba(148,163,184,0.15)', color: '#64748b' }}
                                                        >{t}</span>
                                                    ))}
                                                </div>
                                            )}
                                        </div>
                                    );
                                })}
                                {memoryPalaceResult.memories.length === 0 && (
                                    <p className="text-center text-xs text-slate-400 py-4">本次未提取到新记忆</p>
                                )}
                            </div>
                            <div className="px-6 pb-6 pt-2">
                                <button
                                    onClick={() => setMemoryPalaceResult(null)}
                                    className="w-full py-3 text-white text-[13px] font-bold rounded-2xl active:scale-[0.98] transition-transform"
                                    style={{
                                        background: 'linear-gradient(135deg, #6366f1, #4f46e5)',
                                        boxShadow: '0 6px 18px -6px rgba(79,70,229,0.5)',
                                    }}
                                >
                                    确认
                                </button>
                            </div>
                        </div>
                    </div>
                )}

                {/* Global Message Edit Modal for Session Mode */}
                <Modal isOpen={isEditModalOpen} title="编辑内容" onClose={() => setIsEditModalOpen(false)} footer={<><button onClick={() => setIsEditModalOpen(false)} className="flex-1 py-3 bg-slate-100 rounded-2xl">取消</button><button onClick={confirmEditMessage} className="flex-1 py-3 bg-primary text-white font-bold rounded-2xl">保存</button></>}>
                    <textarea value={editContent} onChange={e => setEditContent(e.target.value)} className="w-full h-32 bg-slate-100 rounded-2xl p-4 resize-none focus:ring-1 focus:ring-primary/20 transition-all text-sm leading-relaxed" />
                </Modal>
            </>
        );
    }

    return null;
};

export default DateApp;
