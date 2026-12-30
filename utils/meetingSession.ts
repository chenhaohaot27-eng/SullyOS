import { openDB } from './db';
import { DATE_DELETION_STORE, sanitizeDeletedRow } from './dateDeletionLedger';
import type { CharacterProfile, DateState } from '../types';
export type Scene = NonNullable<DateState['meetingContext']>;
export function sceneFor(choice: 'resume' | 'new', state?: DateState, invitation?: Scene | null) {
    return (choice === 'resume' ? state?.meetingContext : invitation) ?? null;
}
export function scenePrompt(scene: Scene | null, name: string) {
    if (!scene) return undefined;
    return '到场：' + (scene.participantsText || name) + '。场景起点：' + scene.sceneSeed +
        (scene.contextSummary ? '。赴约前背景：' + scene.contextSummary : '');
}


export const sceneVersion = (state?: DateState) => state && (state.meetingVersion || 'legacy-' + state.timestamp);

// Check the persisted scene in the same transaction as the write. A second page can
// supersede a preview, a suspended player, or an unfinished user turn at any time.
type Mutation =
    | { kind:'open'; version:string; opening:string; context:Scene | null; expected?: DateState }
    | { kind:'save'; state:DateState }
    | { kind:'user'; version:string; content:string; after:number };

export async function commitMeeting(actor: string, op: Mutation): Promise<number> {
    const db = await openDB();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(['characters','messages',DATE_DELETION_STORE], 'readwrite');
        const chars = tx.objectStore('characters');
        const messages = tx.objectStore('messages');
        const read = chars.get(actor);
        const ledger = tx.objectStore(DATE_DELETION_STORE).get(actor);
        let result = 0;
        let stale = false;
        const stop = () => { stale = true; tx.abort(); };
        tx.onabort = () => reject(stale ? new Error('STALE') : tx.error || new Error('SAVE'));
        tx.oncomplete = () => resolve(result);
        ledger.onsuccess = () => {
            const char = read.result as CharacterProfile | undefined;
            if (!char) return stop();
            const current = char.savedDateState;
            const live = sceneVersion(current);
            const save = (state: DateState) => {
                const checked = sanitizeDeletedRow('characters', { ...char, savedDateState: state },
                    ledger.result ? [ledger.result] : []);
                if (!checked?.savedDateState) return stop();
                chars.put(checked);
            };
            if (op.kind === 'save') {
                if (!current || live !== op.state.meetingVersion || op.state.timestamp < current.timestamp ||
                    (current.sourceMessageId || 0) > (op.state.sourceMessageId || 0)) return stop();
                save({ ...op.state, meetingContext: current.meetingContext });
                return;
            }
            const timestamp = Date.now();
            if (op.kind === 'open') {
                if (!op.opening.trim() || live !== sceneVersion(op.expected) || current?.timestamp !== op.expected?.timestamp ||
                    !op.version || live === op.version) return stop();
                const insert = messages.add({ charId:actor, role:'assistant', type:'text', timestamp,
                    content:op.opening, metadata:{ source:'date', isOpening:true, meetingVersion:op.version } });
                insert.onsuccess = () => {
                    result = Number(insert.result);
                    save({ meetingContext:op.context ?? undefined, meetingVersion:op.version, timestamp,
                        sourceMessageId:result, peekStatus:op.opening, currentText:op.opening,
                        dialogueBatch:[], dialogueQueue:[], isNovelMode:false });
                };
                return;
            }
            if (live !== op.version) return stop();
            const tail = messages.index('charId').openCursor(IDBKeyRange.only(actor),'prev');
            tail.onsuccess = () => {
                const row = tail.result;
                if (row && (row.value.groupId || row.value.metadata?.source !== 'date')) return row.continue();
                if ((row?.primaryKey ?? 0) !== op.after) return stop();
                const insert = messages.add({ charId:actor, role:'user', type:'text', content:op.content, timestamp,
                    metadata:{ source:'date', meetingVersion:op.version } });
                insert.onsuccess = () => { result = Number(insert.result); };
            };
        };
    });
}
