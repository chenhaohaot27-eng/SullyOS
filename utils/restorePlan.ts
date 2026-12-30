// Prepare chunks while reading the archive, but never clear the live tables
// until every preparation succeeds. The next chunk is scheduled by an IDB
// success callback, keeping a single atomic transaction without a keep-alive loop.
function comparable(name:string, value:unknown) {
    if (name!=='story_theaters' || !value || typeof value!=='object') return JSON.stringify(value);
    // A lazy, rebuildable list of note IDs is not a user change.
    const {noteSources,...story}=value as Record<string,unknown>;
    return JSON.stringify(story);
}

export class RestorePlan {
    private steps: Array<[string, (store: IDBObjectStore) => void]> = [];
    private after: Array<() => unknown> = [];

    private guards = new Map<string, Map<IDBValidKey, unknown>>();
    protect(name: string, rows: readonly { id: IDBValidKey }[]) {
        // Keep references to the staged rows, not another serialized copy of the archive.
        const records = new Map<IDBValidKey, unknown>();
        for (const row of rows) {
            if (row?.id == null || records.has(row.id)) throw new Error('备份中缺少记录编号或编号重复，已停止恢复。');
            records.set(row.id, row);
        }
        this.guards.set(name, records);
    }

    write(name: string, op: (store: IDBObjectStore) => void) {
        this.steps.push([name, op]);
    }
    preference<T>(value: T, save: (v: T) => unknown) {
        this.after.push(() => save(value));
    }

    async commit(db: IDBDatabase) {
        const names = [...new Set(this.steps.map(([name]) => name))];
        if (names.length) await new Promise<void>((resolve, reject) => {
            const tx = db.transaction(names, 'readwrite');
            let i = 0;
            let failure: unknown;
            tx.onabort = () => reject(failure || tx.error || new Error('恢复中断，主库已回滚'));
            tx.oncomplete = () => resolve();
            const next = () => {
                try {
                    const [name, write] = this.steps[i++];
                    const store = tx.objectStore(name);
                    write(store);
                    if (i < this.steps.length) store.getKey(0).onsuccess = next;
                } catch (e) {
                    failure = e;
                    tx.abort();
                }
            };
            const guards = [...this.guards].filter(([name]) => names.includes(name));
            const check = () => {
                const guard = guards.shift();
                if (!guard) return next();
                const scan = tx.objectStore(guard[0]).openCursor();
                scan.onsuccess = () => {
                    const cursor = scan.result;
                    if (!cursor) return check();
                    if (!guard[1].has(cursor.primaryKey)) {
                        failure = new Error('本机有备份未包含的新增记录，已停止覆盖。请先导出最新存档。');
                        tx.abort();
                    } else if (comparable(guard[0],guard[1].get(cursor.primaryKey)) !== comparable(guard[0],cursor.value)) {
                        failure = new Error('本机与备份中的同一记录内容不同，已停止覆盖。请先保留本机存档。');
                        tx.abort();
                    } else cursor.continue();
                };
            };
            check();
        });
        try {
            for (const save of this.after) await save();
        } catch {
            throw new Error('主库已写入，部分偏好尚未恢复。请保留原包并重试。');
        }
    }
}
