import { readFileSync } from 'node:fs';
import { transformSync } from 'esbuild';
import JSZip from 'jszip';
import { describe, expect, it, vi } from 'vitest';
import { DB, openDB } from './db';
import { putImageBlob, resolveBlobRefsDeep, BLOBREF_PREFIX } from './blobRef';
import { deepCloneForExport, extractImagesInPlace } from './backupExport';
import { assembleV2Backup, createV2ArrayFieldWriter, writeV2Backup } from './backupFormat';
import { encodeVectorsForBackupChunked } from './memoryPalace/db';
import { normalizeCharacterRoomAssetsInPlace } from './roomTemplateAssets';
import { extraBackupFields, openBackupZip, expiredBackups, releaseBackup, openBackupReader } from './streamBackup';

// Exercise the real provider closure, stubbing only React state and unrelated preferences.
function exporter() {
    const src = readFileSync(new URL('../context/OSContext.tsx',import.meta.url),'utf8');
    const code = src.slice(src.indexOf('  const exportSystem = async'), src.indexOf('  const importSystem = async'));
    const progress: number[] = [];
    const deps: Record<string, unknown> = {
        DB, resolveBlobRefsDeep, BLOBREF_PREFIX, deepCloneForExport, extractImagesInPlace,
        createV2ArrayFieldWriter, writeV2Backup, encodeVectorsForBackupChunked, normalizeCharacterRoomAssetsInPlace,
        extraBackupFields, openBackupZip, theme: {}, customIcons: {}, appearancePresets: [], apiConfig: {},
        apiPresets: [], availableModels: [], realtimeConfig: {}, memoryPalaceConfig: {},
        setSysOperation: (v: any) => { if (typeof v.progress === 'number') progress.push(v.progress); },
    };
    for (const name of code.match(/\bexport[A-Z]\w+(?=\()/g) || []) deps[name] = () => undefined;
    const build = new Function(...Object.keys(deps), transformSync(code, {loader:'tsx'}).code + '\nreturn exportSystem;');
    const run = build(...Object.values(deps)) as (mode:string) => Promise<Blob>;
    return { run, progress };
}

async function seed(name:string, record:object) {
    const db = await openDB();
    await new Promise<void>((resolve,reject) => {
        const tx = db.transaction(name,'readwrite');
        tx.objectStore(name).put(record);
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
    });
}

describe('Lemuria ZIP', () => {
    it('真实导出入口：整条与片段原声，完整和文字后补媒体均保留字节', async () => {
        await DB.deleteDB();
        const ids = ['voice_saved_A', 'voice_frag_B'];
        for (const id of ids) {
            await seed('assets', { id, data: { blob: new Blob([id], { type: 'audio/wav' }) } });
            await seed('message_favorites', { id: 'mfav-' + id, sourceMessageId: 5, charId: 'A', favoriteType: 'voice',
                mediaRef: id, contentSnapshot: '回声', favoritedAt: 200, originalTimestamp: 100, messageRole: 'assistant' });
        }
        const snapshots = [];
        for (const mode of ['full','text_only','media_only']) {
            const blob = await exporter().run(mode);
            const reader = await openBackupReader(blob);
            try {
                const manifest = JSON.parse(await reader.file('manifest.json')!.async('string'));
                const data = await assembleV2Backup(reader, manifest);
                snapshots.push(data);
                expect(data.messageFavorites).toHaveLength(2);
                if (mode === 'text_only') expect(data.messageFavorites[0].metadataSnapshot.mediaPending).toBe(true);
                else expect(manifest.binaryCount).toBe(2);
            } finally { await reader.close(); releaseBackup(blob); }
        }
        for (const run of [[snapshots[0]],snapshots.slice(1)]) {
            await DB.deleteDB();
            for (const data of run) await DB.importFullData(data as any, { mediaOnly: data === snapshots[2] });
            const rows = await DB.getMessageFavorites('A');
            expect(rows).toHaveLength(2);
            for (const row of rows) {
                expect(row.metadataSnapshot?.mediaPending).toBeFalsy();
                expect(await (await DB.getAssetRaw(row.mediaRef!)).blob.text()).toBe(row.mediaRef);
                expect([row.originalTimestamp, row.favoritedAt, row.messageRole]).toEqual([100,200,'assistant']);
            }
        }
        await DB.deleteDB();
    });
    it('exports real store keys, transferable gallery assets, per-actor history and split media', async () => {
        const ref = await putImageBlob(new Blob(['fixture'],{type:'image/png'}));
        await seed('gallery',{id:'g',url:ref});
        await seed('characters',{id:'owner',name:'角色',visualIdentity:{image:ref}});
        await seed('gift_records',{id:'gift',eventKey:'key',image:{imageRef:ref}});
        await seed('messages',{id:2,charId:'owner',type:'text',content:'[图片]',metadata:{source:'call',cameraSnapshotRef:ref}});
        await seed('messages',{id:1,charId:'story-theater:s',metadata:{source:'story_theater',personalNotes:[{owner:'owner',kind:'亲历',text:'周五还钥匙'}]}});
        for (const store of Object.keys(extraBackupFields)) await seed(store,{id:store,eventKey:store});
        await seed('player_wallet',{id:'default',openingBalance:88});
        for (const mode of ['full','media_only','text_only']) {
            const {run,progress} = exporter();
            const blob = await run(mode);
            expect(progress).toEqual([...progress].sort((a,b)=>a-b));
            const zip = await JSZip.loadAsync(await blob.arrayBuffer(),{checkCRC32:true});
            const manifest = JSON.parse(await zip.file('manifest.json')!.async('string'));
            const data = await assembleV2Backup(zip as any,manifest);
            if (mode !== 'media_only') {
                for (const field of Object.values(extraBackupFields)) expect(data[field]).toHaveLength(1);
                expect(data.walletConfig.openingBalance).toEqual(88);
                expect(data.messages[0].metadata.personalNotes[0].text).toEqual('周五还钥匙');
            } else {
                expect(data.messages[0].metadata.cameraSnapshotRef).toMatch(/^assets\//);
                expect(data.gifts).toBeUndefined();
                expect(data.characters).toBeUndefined();
                expect(data.giftImages[0].imageRef).toMatch(/^assets\//);
                expect(data.mediaAssets[0].visualIdentity.image).toMatch(/^assets\//);
            }
            if (mode === 'text_only') {
                expect(data.galleryImages[0].url).toBe('');
                expect(data.messages[1].metadata.cameraSnapshotExpired).toBe(true);
            }
            else expect(await zip.file(data.galleryImages[0].url)!.async('string')).toBe('fixture');
            const reader = await openBackupReader(blob);
            expect(reader.assetCount).toBe(manifest.assetCount);
            await reader.verifyAssets(() => {});
            expect(await assembleV2Backup(reader,manifest)).toEqual(data);
            if (mode !== 'text_only') expect(await reader.file(data.galleryImages[0].url)!.async('base64')).toEqual(btoa('fixture'));
            await reader.close();
            releaseBackup(blob);
        }
    });

    it('streams to disk, waits for close, then removes only its own temporary file', async () => {
        const written: BlobPart[] = [];
        let closed = false;
        const removeEntry = vi.fn(async () => {});
        const getFileHandle = async () => ({
            createWritable: async () => new WritableStream({ write(v){written.push(new Blob([v]));}, close(){closed=true;} }),
            getFile: async () => { expect(closed).toBe(true); return new Blob(written); },
        });
        vi.stubGlobal('navigator',{storage:{getDirectory:async()=>({getDirectoryHandle:async()=>({getFileHandle,removeEntry})})}});
        try {
            const sink = await openBackupZip();
            expect(sink.diskBacked).toBe(true);
            sink.zip.file('record','内容');
            await sink.drain();
            expect(written.length).toBeGreaterThan(0);
            const file = await sink.finish();
            expect(removeEntry).not.toHaveBeenCalled();
            releaseBackup(file);
            expect(removeEntry).toHaveBeenCalledOnce();
        } finally { vi.unstubAllGlobals(); }
    });

    it('rejects a corrupt legacy asset before database writes', async () => {
        const zip = new JSZip();
        zip.file('data.json', '{}');
        zip.file('assets/item.png', 'SAMPLE');
        const raw = await zip.generateAsync({ type:'uint8array', compression:'STORE' });
        raw[Buffer.from(raw).indexOf('SAMPLE')] ^= 1;
        const reader = await openBackupReader(new Blob([raw as BlobPart]));
        await expect(reader.verifyAssets(() => {})).rejects.toThrow('校验失败');
        await reader.close();
    });
    it('retains by backup mode and leaves unrelated zips alone', () => {
        const files = ['notes.zip','Sully_Backup_full_1700000000000.zip','Sully_Backup_text_only_1700000000001.zip','Sully_Backup_full_1600000000000.zip'].map(name=>({name}));
        expect(expiredBackups(files,1)).toEqual([files[3]]);
    });
});
