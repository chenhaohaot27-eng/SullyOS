import type { ZipFileWriter } from './backupFormat';

const cleanups = new WeakMap<Blob, () => Promise<void>>();
export function releaseBackup(blob?: Blob | null) {
    if (!blob) return;
    const cleanup = cleanups.get(blob);
    cleanups.delete(blob);
    if (cleanup) void cleanup().catch(() => {});
}

// One file is kept alive until the save dialog closes or cloud upload finishes.
// Only our own abandoned staging files are eligible for cleanup.
async function openStagingFile() {
    if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) return;
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('lemuria-zip-staging', { create: true });
    const name = 'temp-' + crypto.randomUUID() + '.zip';
    const remove = () => dir.removeEntry(name);
    try {
        if ('values' in dir && typeof dir.values === 'function') {
            for await (const old of dir.values()) {
                if (old.kind === 'file' && /^temp-[a-f0-9-]{36}\.zip$/.test(old.name)
                    && (await old.getFile()).lastModified < Date.now() - 86400000) {
                    await dir.removeEntry(old.name).catch(() => {});
                }
            }
        }
        const handle = await dir.getFileHandle(name, { create: true });
        const stream = await handle.createWritable();
        return { stream, handle, remove };
    } catch (err) {
        await remove().catch(() => {});
        throw err;
    }
}

export async function openBackupZip() {
    const { ZipWriter, TextReader, Uint8ArrayReader, Data64URIReader } = await import('@zip.js/zip.js');
    const disk = await openStagingFile().catch(err => {
        if (err?.name === 'QuotaExceededError') throw err;
        return undefined;
    });
    // Older Safari: retain immutable Blob fragments, never a whole-ZIP ArrayBuffer.
    const parts: Blob[] = [];
    const output = disk?.stream ?? new WritableStream<Uint8Array>({
        write(bytes) { parts.push(new Blob([bytes as BlobPart])); },
    });
    const archive = new ZipWriter(output, { useWebWorkers: false, level: 3, bufferedWrite: false });
    const queue: Parameters<ZipFileWriter['file']>[] = [];
    const zip: ZipFileWriter = { file(...args) { queue.push(args); } };
    const drain = async () => {
        while (queue.length) {
            const [name, data, opts] = queue.shift()!;
            const reader = typeof data !== 'string' ? new Uint8ArrayReader(data)
                : opts?.base64 ? new Data64URIReader('data:application/octet-stream;base64,' + data)
                : new TextReader(data);
            await archive.add(name, reader, { level: opts?.compression === 'STORE' ? 0 : 3 });
        }
    };
    return {
        zip, drain, diskBacked: !!disk,
        async finish() {
            await drain();
            await archive.close();
            const file = disk ? await disk.handle.getFile() : new Blob(parts, { type: 'application/zip' });
            if (!file.size) throw new Error('备份文件为空');
            if (disk) cleanups.set(file, disk.remove);
            return file;
        },
        async abort() {
            queue.length = parts.length = 0;
            await output.abort().catch(() => {});
            if (disk) await disk.remove().catch(() => {});
        },
    };
}

// Published v2 field names. Singletons are handled separately, never encoded as arrays.
export const extraBackupFields: Record<string, string> = {
    message_favorites: 'messageFavorites', music_listen_sessions: 'musicListenSessions',
    xhs_owned_posts: 'xhsOwnedPosts', food_catalog: 'foodCatalog',
    food_orders: 'foodOrders', money_ledger: 'moneyLedger',
};

export function expiredBackups<T extends {name: string}>(newestFirst: T[], keep: number): T[] {
    const counts = new Map<string, number>();
    return newestFirst.filter(file => {
        const mode = /^Sully_Backup_(text_only|media_only|full)_\d{13}\.zip$/.exec(file.name)?.[1];
        if (!mode) return false;
        const n = (counts.get(mode) || 0) + 1;
        counts.set(mode, n);
        return n > Math.max(1, keep);
    });
}

// Read only the ZIP directory up front. The existing v1/v2 assemblers can request entries
// by name without a second whole-file buffer. Assets are verified before destructive writes.
interface BackupEntry {
    async(type: 'string' | 'base64'): Promise<string>;
    async(type: 'uint8array'): Promise<Uint8Array>;
    _data: { uncompressedSize: number; compressedSize: number };
}
export async function openBackupReader(blob: Blob) {
    const { ZipReader, BlobReader, Uint8ArrayWriter, TextWriter, Data64URIWriter } = await import('@zip.js/zip.js');
    const reader = new ZipReader(new BlobReader(blob), { useWebWorkers: false, checkSignature: true });
    try {
        const files = new Map<string, BackupEntry>();
        const assets: Array<() => Promise<unknown>> = [];
        for (const entry of await reader.getEntries()) {
            if (entry.directory) continue;
            if (files.has(entry.filename)) throw new Error('ZIP 中有重名文件，已停止恢复');
            if (entry.filename.startsWith('assets/')) assets.push(() => entry.getData(new WritableStream<Uint8Array>({ write() {} })));
            const read = async (type: 'string' | 'base64' | 'uint8array') => {
                if (type === 'string') return entry.getData(new TextWriter());
                if (type === 'base64') {
                    const data = await entry.getData(new Data64URIWriter());
                    return data.slice(data.indexOf(',') + 1);
                }
                return entry.getData(new Uint8ArrayWriter());
            };
            files.set(entry.filename, { async: read as BackupEntry['async'], _data: {
                compressedSize: entry.compressedSize, uncompressedSize: entry.uncompressedSize,
            } });
        }
        return {
            file: (name: string) => files.get(name) ?? null,
            assetCount: assets.length,
            async verifyAssets(progress: (done: number) => void) {
                for (let i = 0; i < assets.length; i++) {
                    try { await assets[i](); }
                    catch { throw new Error('ZIP 素材校验失败，未写入数据'); }
                    if (i % 16 === 0 || i + 1 === assets.length) progress(i + 1);
                }
            },
            close: () => reader.close(),
        };
    } catch (err) {
        await reader.close().catch(() => {});
        throw err;
    }
}
