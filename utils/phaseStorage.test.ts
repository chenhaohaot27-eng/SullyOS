import { ActiveMsgStore, exportActiveTaskCoverage } from './activeMsgStore';
import { beforeEach, expect, it } from 'vitest';
import { DB, openDB } from './db';
import { buildTextFragmentFavorite, favoriteVoiceLine } from './dateFragmentFavorite';
import { toggleMessageFavorite } from './messageFavoriteCapture';
import { assembleV2Backup, writeV2Backup } from './backupFormat';
import { openBackupReader, openBackupZip } from './streamBackup';

const char = { id: 'A', name: '测试甲' } as any;
const msg = { id: 517, charId: 'A', role: 'assistant', type: 'text', timestamp: 1234, content: '回声 回声' } as any;
const prefix = '文'.repeat(8000);
beforeEach(async () => { await DB.deleteDB(); });

it('同条五份，长选文末字、换行和重复位置均可恢复，取消互不干扰', async () => {
    const parts = ['回声', '回声', prefix + '甲\n 🌊', prefix + '乙\n 🌊'];
    const source = { ...msg, content: parts.join(' ') };
    const rows = parts.map((selectedText, i) => buildTextFragmentFavorite({
        msg: source, char, selectedText, occurrence: i === 1 ? 1 : 0,
    }));
    expect(new Set(rows.map(r => r.id)).size).toBe(4);
    expect(rows.map(r => r.contentSnapshot)).toEqual(parts);
    for (const row of [...rows, ...rows]) await DB.saveMessageFavorite(row);
    const whole = await toggleMessageFavorite({ msg: source, char });
    expect(whole.added).toBe(true);
    expect(whole.favorite?.contentSnapshot).toBe(source.content);
    await DB.saveMessageFavorite({ ...rows[0], id: 'legacy-B', charId: 'B' });
    expect(await DB.getMessageFavorites('A')).toHaveLength(5);
    await DB.deleteMessageFavorite(rows[1].id);
    expect(await DB.getMessageFavorites('A')).toHaveLength(4);
    expect(await DB.getMessageFavorites('B')).toHaveLength(1);
    expect(await DB.getMessageFavoriteById(rows[3].id)).toEqual(rows[3]);
});

async function archive(data: any, mode = 'full') {
    const sink = await openBackupZip();
    const manifest = await writeV2Backup(sink.zip, data, { mode, onYield: sink.drain });
    const zip = await openBackupReader(await sink.finish());
    try { return await assembleV2Backup(zip, manifest); }
    finally { await zip.close(); }
}

it('64 字节 Blob 写出为真二进制，恢复后可读', async () => {
    const bytes = Uint8Array.from({ length: 64 }, (_, i) => i);
    const data = await archive({ assets: [{ id: 'voice_frag_fake', data: { blob: new Blob([bytes], { type: 'audio/wav' }) } }] });
    const restored = data.assets[0].data.blob;
    expect(restored).toBeInstanceOf(Blob);
    expect(new Uint8Array(await restored.arrayBuffer())).toEqual(bytes);
});

it('导入第二批中断和坏主键都不改变哨兵，支持重开后重试', async () => {
    const sentinel = buildTextFragmentFavorite({ msg, char, selectedText: '哨兵' });
    await DB.saveMessageFavorite(sentinel);
    const fixture = () => ({ messageFavorites: Array.from({ length: 80 }, (_, i) => ({ ...sentinel, id: 'mfav-' + i })) }) as any;
    let n = 0;
    await expect(DB.importFullData(fixture(), { beforeWrite: async () => {
        if (++n === 2) throw new Error('interrupt');
    } })).rejects.toThrow();
    expect(await DB.getMessageFavorites()).toEqual([sentinel]);
    const broken = fixture();
    delete broken.messageFavorites[66].id;
    await expect(DB.importFullData(broken)).rejects.toThrow();
    expect(await DB.getMessageFavorites()).toEqual([sentinel]);
    await DB.importFullData(fixture());
    expect(await DB.getMessageFavorites()).toHaveLength(80);
});

it('整条与片段原声分别冻结，改写缓存不影响收藏', async () => {
    const blob = new Blob(['test-wave'], { type: 'audio/wav' });
    await DB.saveAssetRaw('voice_msg_517', { blob });
    const { favorite } = await toggleMessageFavorite({ msg, char, voiceData: { url: 'blob:fixture' } });
    expect(favorite?.mediaRef).not.toBe('voice_msg_517');
    await DB.saveAssetRaw('voice_msg_517', { blob: new Blob(['changed']) });
    const line = await favoriteVoiceLine({ msg, char, lineIdx: 0, lineText: '回声' }, async () => blob);
    expect(line.ok).toBe(true);
    for (const f of await DB.getMessageFavorites()) {
        expect(await (await DB.getAssetRaw(f.mediaRef!)).blob.text()).toBe('test-wave');
    }
    expect((await openDB()).version).toBe(80);
});

it('v78 单条和 v79 多段升级后仍在，旧包不可覆盖新增收藏', async () => {
    const legacy = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open('AetherOS_Data', 78);
        req.onupgradeneeded = () => {
            const s = req.result.createObjectStore('message_favorites', { keyPath: 'id' });
            s.createIndex('sourceMessageId', 'sourceMessageId', { unique: true });
            s.createIndex('charId', 'charId');
            s.add({ id: 'mfav-517', charId: 'A', sourceMessageId: 517, contentSnapshot: '旧整条' });
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
    legacy.close();
    expect((await openDB()).version).toBe(80);
    const old = await DB.getMessageFavorites();
    expect(old[0].contentSnapshot).toBe('旧整条');
    await DB.saveMessageFavorite(buildTextFragmentFavorite({ msg, char, selectedText: '回声' }));
    await expect(DB.importFullData({messageFavorites:old} as any, {protectExisting:true})).rejects.toThrow('新增记录');
    expect(await DB.getMessageFavorites()).toHaveLength(2);
});

it('缺失音频和等长损坏均拒绝，保留原库', async () => {
    const sink = await openBackupZip();
    const id = 'voice_frag_mock';
    const manifest = await writeV2Backup(sink.zip, { assets: [{ id, data: { blob: new Blob(['123']) } }] });
    const zip = await openBackupReader(await sink.finish());
    try {
        for (const bad of [null, { async: async () => new Uint8Array(3) }]) {
            const reader = { file: (p: string) => p.startsWith('binary/') ? bad : zip.file(p) } as any;
            await expect(assembleV2Backup(reader, manifest)).rejects.toThrow(id);
        }
    } finally { await zip.close(); }
});

it('ActiveMsg v2 仅统计设备内任务，恢复不重放待发内容', async () => {
    await ActiveMsgStore.saveOutboundSession({ sessionId:'synthetic', apiKey:'PRIVATE', text:'SECRET' } as any);
    const counts = await exportActiveTaskCoverage();
    expect(counts).toMatchObject({ version:2, deviceOnly:{ outbound_sessions:1, inbox:0, pending_tool_calls:0, reasoning_buffer:0 } });
    expect(JSON.stringify(counts)).not.toMatch(/PRIVATE|SECRET/);
    await DB.importFullData({ activeTaskCoverage:counts } as any);
    expect(await exportActiveTaskCoverage()).toEqual(counts);
});

it('保护模式拒绝编号相同内容不同的旧稿、重复编号和损坏礼物', async () => {
    const original = { ...msg, content: '编辑后的新版' };
    await DB.importFullData({ messages: [original] } as any);
    const restore = (data: object) => DB.importFullData(data as any, { protectExisting: true });
    await expect(restore({ characters: [], messages: [msg] })).rejects.toThrow('内容不同');
    await expect(restore({ messages: [msg, msg] })).rejects.toThrow('编号重复');
    await expect(restore({ gifts: [{ id: 'broken' }] })).rejects.toThrow('礼物记录不完整');
    expect((await DB.getMessageById(msg.id))?.content).toBe('编辑后的新版');
});

it('旧包空音频不覆盖本机原声，媒体补档不移动记忆进度', async () => {
    const id = 'voice_frag_test';
    const mark = 'mp_hwm_v1_A';
    await DB.saveAssetRaw(id, { blob: new Blob(['original']) });
    await DB.saveAssetRaw(mark, { msgId: 42 });
    await DB.importFullData({ assets: [{ id, data: { blob: {} } }] } as any, { protectExisting: true });
    await DB.importFullData({ assets: [{ id: mark, data: { msgId: 312 } }] } as any,
        { mediaOnly: true, protectExisting: true });
    expect(await (await DB.getAssetRaw(id)).blob.text()).toBe('original');
    expect((await DB.getAssetRaw(mark)).msgId).toBe(42);
});

it('升级后新增的消息、海螺和礼物各自阻止旧包覆盖，拒绝后原数据完整', async () => {
    const favorite = buildTextFragmentFavorite({ msg, char, selectedText: '回声' });
    const gift = { id: 'g', schemaVersion: 1, eventKey: 'e', charId: 'A',
        sender: { id: 's' }, recipient: { id: 'A' }, gift: { name: '花' } };
    await DB.importFullData({ messages: [msg], messageFavorites: [favorite], gifts: [gift] } as any);
    for (const field of ['messages', 'messageFavorites', 'gifts']) {
        await expect(DB.importFullData({ characters: [char], [field]: [] } as any,
            { protectExisting: true })).rejects.toThrow('新增记录');
        expect(await DB.getMessageById(msg.id)).toEqual(msg);
        expect(await DB.getMessageFavorites()).toEqual([favorite]);
        expect(await DB.getRawStoreData('gift_records')).toEqual([gift]);
    }
});
