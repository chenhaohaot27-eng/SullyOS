import { DB, openDB } from './db';
import { sceneVersion } from './meetingSession';
import { classifyReplyError } from './chatReplyIssue';

export type Turn = {
    id: string; request: string; actor: string; surface: 'chat' | 'date';
    session: string; baseline: number; configVersion: string; started: number;
    state: 'pending' | 'received' | 'done' | 'stopped';
    text?: string; baselineEdit?: string;
    replacing?: { id:number; edit?:string }[];
};
export const journalPrefix = 'local_reply_v1_';
const key = (actor: string, surface: Turn['surface']) => journalPrefix + JSON.stringify([surface, actor]);
const unsaved = new Map<string, Turn>();
// Only local recovery owns this record. It must not be replayed from a backup.
type Scope = Pick<Turn, 'actor' | 'surface' | 'session'>;
function readTail(tx: IDBTransaction, scope: Scope, next: (row: any) => void, stale: () => void) {
    const scan = () => {
        const req = tx.objectStore('messages').index('charId').openCursor(IDBKeyRange.only(scope.actor), 'prev');
        req.onsuccess = () => {
            const cursor = req.result;
            const m = cursor?.value;
            const source = m?.metadata?.source;
            if (cursor && (m.groupId || (scope.surface === 'date' ? source !== 'date'
                : ['date','call','story_theater_memory'].includes(source)))) { cursor.continue(); return; }
            next(m);
        };
    };
    if (scope.surface === 'chat') return scan();
    const who = tx.objectStore('characters').get(scope.actor);
    who.onsuccess = () => {
        const version = sceneVersion(who.result?.savedDateState);
        if (!version || ![version + '/send', version + '/edit'].includes(scope.session)) return stale();
        scan();
    };
}

function matches(turn: Turn, m: any) {
    return (m?.id ?? 0) === turn.baseline && m?.metadata?.localEditRevision === turn.baselineEdit;
}

async function change(id: string, write: (old: Turn | undefined, messages: IDBObjectStore, tail: any) => Turn, scope?: Scope) {
    const db = await openDB();
    return new Promise<Turn>((resolve, reject) => {
        const tx = db.transaction(scope?.surface === 'date' ? ['assets', 'messages', 'characters'] : ['assets','messages'], 'readwrite');
        const store = tx.objectStore('assets');
        const read = store.get(id);
        let next: Turn;
        let reason: unknown;
        const apply = (tail?: any) => {
            try {
                next = write(read.result?.data, tx.objectStore('messages'), tail);
                store.put({ id, data: next });
            } catch (err) { reason = err; tx.abort(); }
        };
        read.onsuccess = () => scope ? readTail(tx, scope, apply, () => {
            reason = new Error('STALE');
            tx.abort();
        }) : apply();
        tx.onabort = () => reject(reason || tx.error);
        tx.oncomplete = () => { unsaved.delete(id); resolve(next); };
    });
}

export async function lookupTurn(actor: string, surface: Turn['surface']) {
    const id = key(actor, surface);
    const transient = unsaved.get(id);
    const db = await openDB().catch(error => { if (!transient) throw error; });
    if (!db) return transient;
    return new Promise<Turn | undefined>((resolve, reject) => {
        const req = db.transaction('assets').objectStore('assets').get(id);
        req.onsuccess = () => {
            const row = req.result?.data;
            if (transient && row?.request === transient.request && row.state === 'pending') return resolve(transient);
            if (transient) unsaved.delete(id);
            resolve(row);
        };
        req.onerror = () => reject(req.error);
    }).catch(error => { if (transient) return transient; throw error; });
}

export function beginTurn(actor: string, surface: Turn['surface'], baseline: number, session: string, configVersion: string, replacing?: Turn['replacing']) {
    const id = key(actor, surface);
    return change(id, (old, _, tail) => {
        if (old?.state === 'received') throw new Error('SAVE');
        if (old?.state === 'pending') throw new Error('PENDING');
        if (surface === 'chat' && old?.state === 'done' && old.baseline === baseline && old.session === session && baseline > 0)
            throw new Error('PENDING');
        if ((tail?.id ?? 0) !== baseline) throw new Error('STALE');
        if (replacing?.length && (surface !== 'chat' || replacing[0].id !== baseline ||
            replacing[0].edit !== tail?.metadata?.localEditRevision)) throw new Error('STALE');
        return { id, actor, surface, baseline, replacing, baselineEdit: tail?.metadata?.localEditRevision,
            session, configVersion, started: Date.now(), state: 'pending', request: crypto.randomUUID() };
    }, { actor, surface, session });
}

function same(old: Turn | undefined, turn: Turn) {
    if (!old || old.request !== turn.request || old.actor !== turn.actor || old.id !== turn.id ||
        old.session !== turn.session || old.surface !== turn.surface || old.baseline !== turn.baseline ||
        old.configVersion !== turn.configVersion || old.baselineEdit !== turn.baselineEdit ||
        old.state === 'done' || old.state === 'stopped') throw new Error('STALE');
}

export async function received(turn: Turn, text: string) {
    if (!text.trim()) throw new Error('EMPTY');
    const row: Turn = { ...turn, state: 'received', text };
    try {
        return await change(turn.id, old => {
            same(old, turn);
            if (old?.state !== 'pending') throw new Error('STALE');
            return { ...row, replacing: old.replacing };
        });
    } catch (e) {
        if ((e as Error).message === 'STALE') throw e;
        unsaved.set(row.id, row);
        throw new Error('SAVE');
    }
}

export function closeTurn(turn: Turn, state: 'done' | 'stopped') {
    return change(turn.id, old => {
        same(old, turn);
        return { ...old!, state, text: undefined, replacing: undefined };
    });
}

export async function failedTurn(turn: Turn, error: unknown) {
    const code = classifyReplyError(error, 'REQUEST');
    if (['AUTH','CONTEXT','SIZE','EXTERNAL','RATE','QUOTA','LOCAL_CONTEXT','LOCAL_SIZE','LOCAL_ATTACHMENT','EMPTY','OUTPUT','BOUNDARY'].includes(code)
        || /\b400\b/.test(String(error))) {
        await closeTurn(turn, 'stopped');
        return code;
    }
    return 'PENDING' as const;
}

// Remove only the assistant bubbles explicitly selected for a reroll, in the
// same transaction as the first replacement. Any edited or missing row aborts both.
function replacePrevious(store: IDBObjectStore, turn: Turn) {
    for (const prior of turn.replacing ?? []) {
        const req = store.get(prior.id);
        req.onsuccess = () => {
            const row = req.result;
            if (!row || row.charId !== turn.actor || row.groupId || row.role !== 'assistant' ||
                row.metadata?.localEditRevision !== prior.edit ||
                ['date','call','story_theater_memory'].includes(row.metadata?.source)) {
                store.transaction.abort();
            } else store.delete(prior.id);
        };
    }
}

// Plain text only. Neither a save retry nor an old tool result can run actions.
export function saveReceived(turn: Turn, replace?: { id: number; content: string }) {
    return change(turn.id, (old, messages, m) => {
        same(old, turn);
        const pending = unsaved.get(turn.id);
        const text = old?.text || (pending?.request === turn.request ? pending.text : undefined);
        if (!text) throw new Error('SAVE');
        if (!matches(turn, m) || (replace && (m?.id !== replace.id || m.content !== replace.content)) ||
            (turn.surface === 'date' && turn.session.endsWith('/edit') !== !!replace)) throw new Error('STALE');
        if (turn.surface === 'chat') replacePrevious(messages, old!);
        if (replace) messages.put({ ...m, content: text,
            metadata: { ...m.metadata, localReplyId: turn.request, localEditRevision: turn.request } });
        else messages.add({ charId: turn.actor, role: 'assistant', type: 'text', content: text, timestamp: Date.now(),
            metadata: { ...(turn.surface === 'date' ? { source: 'date' } : {}), localReplyId: turn.request } });
        return { ...old!, state: 'done', text: undefined, replacing: undefined };
    }, turn);
}

// The regular parser may intentionally split one reply into several bubbles. Each write
// competes with stop/save-only in the same transaction, including across tabs.
export async function persistTurnMessage(turn: Turn, msg: Parameters<typeof DB.saveMessage>[0]) {
    let id = 0;
    await change(turn.id, (old, store, tail) => {
        same(old, turn);
        if (turn.surface !== 'chat' || msg.groupId || msg.charId !== turn.actor ||
            (!matches(turn, tail) && tail?.metadata?.localReplyId !== turn.request)) throw new Error('STALE');
        if (msg.role === 'assistant') replacePrevious(store, old!);
        const write = store.add({ ...msg, timestamp: msg.timestamp ?? Date.now(),
            metadata: { ...msg.metadata, localReplyId: turn.request } });
        write.onsuccess = () => { id = Number(write.result); };
        return msg.role === 'assistant' ? { ...old!, replacing: undefined } : old!;
    }, turn);
    return id;
}

export async function verifyTurn(turn: Turn) {
    await change(turn.id, (old, _, tail) => {
        same(old, turn);
        if (!matches(turn, tail) && tail?.metadata?.localReplyId !== turn.request) throw new Error('STALE');
        return old!;
    }, turn);
}
