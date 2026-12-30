import {it, expect, vi, beforeEach, afterEach} from 'vitest';
import {DB, openDB, worldTickLedgerId} from '../db';
import {WorldScheduler, toTickEntries, type WorldTick} from './scheduler';
import {runWorldEpisode,rerollWorldCharBeat} from './engine';
import * as api from '../safeApi';

const world={id:'w',name:'画室',worldview:'画室',memberIds:['A','B'],npcs:[],houses:[],relationships:[],
    mode:'light',timeMode:'real',storyClock:0,clockSegs:4,createdAt:1,updatedAt:1} as any;
const setup={world,characters:['A','B'].map(id=>({id,name:id,scheduleFeatureEnabled:false})),
    apiConfig:{baseUrl:'https://offline.invalid',model:'mock'},userProfile:{name:'玩家'},groups:[],trigger:'observe'} as any;
const result=(who:string)=>({choices:[{message:{content:JSON.stringify({narrative:'合成'+who,location:'画室',
    relationships:[{with:who==='A'?'B':'A',delta:3}],phone:{group:['你好']}})},finish_reason:'stop'}]});
beforeEach(async()=>{await DB.deleteDB();await DB.saveWorld(world)});
afterEach(()=>vi.restoreAllMocks());

it('02-07 A 先持久化，B 失败后仅补演一次，过期副本不能重写或倒拨时钟',async()=>{
    let savedBeforeB=false;
    const stub=vi.spyOn(api,'safeFetchJson').mockResolvedValueOnce(result('A')).mockImplementationOnce(async()=>{
        const ep=(await DB.getWorldEpisodes('w'))[0];
        savedBeforeB=ep?.beats[0]?.charId==='A' && (await DB.getMessagesByCharId('A')).length===1;
        throw Error('interrupted');
    }).mockResolvedValue(result('B'));
    const first=await runWorldEpisode(setup);
    expect(first.episode?.failedCharIds).toEqual(['B']);
    expect(savedBeforeB).toBe(true);
    const snapshot=await DB.getWorld('w');
    const again={...setup,world:snapshot,episodeId:first.episode!.id,charId:'B'};
    expect((await rerollWorldCharBeat(again)).ok).toBe(true);
    expect((await rerollWorldCharBeat(again)).ok).toBe(false);
    expect(stub).toHaveBeenCalledTimes(3);
    const live=await DB.getWorld('w');
    expect(live?.relationships.map(r=>r.value)).toEqual([3,3]);
    expect(live?.storyClock).toBe(1);
    expect((await DB.getWorldEpisodes('w'))[0].beats.map(b=>b.charId)).toEqual(['A','B']);
    for(const actor of ['A','B'])expect(await DB.getMessagesByCharId(actor,true)).toHaveLength(1);
});
it('02-07 模拟演绎限定在本世界，不投递消息或日程',async()=>{
    const sim={...world,id:'sim',timeMode:'sim'};
    await DB.saveWorld(sim);
    vi.spyOn(api,'safeFetchJson').mockResolvedValueOnce(result('A')).mockResolvedValueOnce(result('B'));
    expect((await runWorldEpisode({...setup,world:sim})).ok).toBe(true);
    expect((await DB.getWorld('sim'))?.storyClock).toBe(1);
    expect(await DB.getRawStoreData('messages')).toHaveLength(0);
    expect(await DB.getRawStoreData('daily_schedule')).toHaveLength(0);
    expect(await DB.getAllTasks()).toHaveLength(0);
});
it('02-07 同一人重写后替换本轮关系与卡片，不再叠加或回滚其他人',async()=>{
    const retry=result('A');
    retry.choices[0].message.content=JSON.stringify({narrative:'改写画室',location:'画室',relationships:[{with:'B',delta:-2}]});
    vi.spyOn(api,'safeFetchJson').mockResolvedValueOnce(result('A')).mockResolvedValueOnce(result('B')).mockResolvedValueOnce(retry);
    const first=await runWorldEpisode(setup);
    const id=(await DB.getMessagesByCharId('A',true))[0].id;
    const again=await rerollWorldCharBeat({...setup,world:await DB.getWorld('w'),episodeId:first.episode!.id,charId:'A'});
    expect(again.ok).toBe(true);
    const after=await DB.getWorld('w');
    expect(after?.storyClock).toBe(1);
    expect(after?.relationships.find(r=>r.fromId==='A')?.value).toBe(-2);
    expect(after?.relationships.find(r=>r.fromId==='B')?.value).toBe(3);
    const cards=await DB.getMessagesByCharId('A',true);
    expect(cards.map(m=>m.id)).toEqual([id]);
    expect(JSON.stringify(cards[0])).toContain('改写画室');
});

it.each(['real', 'sim', 'backlog'])('02-07 双窗口争抢同一时段，重开后仍只演一次，下一时段独立：%s', async mode => {
    // 两份模块有独立的回调和计时器，使用同一个合成库和配额表。
    vi.resetModules();
    const peer = (await import('./scheduler')).WorldScheduler;
    const peerDB = await import('../db');
    vi.stubGlobal('window', new EventTarget());
    vi.stubGlobal('document', new EventTarget());
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    const at = (hour: number) => vi.setSystemTime(new Date(2026, 5, 11, hour, 30));
    const fire = () => window.dispatchEvent(new Event('focus'));
    const delayed = mode === 'backlog';
    const config = {
        ...world, timeMode: mode === 'sim' ? 'sim' : 'real',
        offlineTickSlots: delayed ? ['evening'] : ['morning', 'noon'],
        realClock: delayed ? { dayKey: '2026-06-11', seg: 0 } : undefined,
    };
    const stub = vi.spyOn(api, 'safeFetchJson').mockImplementation(async (...args) => result(args[4]!.charId!));
    const sent: WorldTick[] = [];
    const completed: boolean[] = [];
    const onTrigger = async (id: string, trigger: 'observe' | 'tick', tick?: WorldTick) => {
        if (tick) sent.push(tick);
        const outcome = await runWorldEpisode({ ...setup, world: await DB.getWorld(id), trigger, tick });
        completed.push(outcome.ok);
    };
    const replay = async (tick?: WorldTick) => runWorldEpisode({
        ...setup, world: await DB.getWorld('w'), trigger: 'tick', tick,
    });
    try {
        at(delayed ? 20 : 8);
        await DB.saveWorld(config);
        for (const scheduler of [WorldScheduler, peer]) {
            scheduler.onTrigger(onTrigger);
            scheduler.reconcile(toTickEntries([config]));
        }
        at(delayed ? 21 : 9);
        fire();
        await vi.waitFor(() => expect(completed).toEqual([true]));
        expect(sent).toEqual([{ worldId: 'w', date: '2026-06-11', slot: delayed ? 'evening' : 'morning' }]);
        const original = await DB.getWorld('w');
        expect(original?.storyClock).toBe(1);
        expect(original?.relationships.map(r => r.value)).toEqual([3, 3]);
        const db = await openDB();
        db.onversionchange?.(new Event('versionchange') as IDBVersionChangeEvent);
        expect(await openDB()).not.toBe(db);
        // 标签页后读到最新世界，或回放旧配额表，均不能把该时段当成下一轮。
        expect((await replay(sent[0])).ok).toBe(false);
        expect((await replay()).ok).toBe(false);
        localStorage.setItem('world_tick_fired', JSON.stringify({ w: { date: sent[0].date, fired: [] } }));
        fire();
        await vi.waitFor(() => expect(JSON.parse(localStorage.getItem('world_tick_fired')!).w.fired).toEqual([sent[0].slot]));
        expect(stub).toHaveBeenCalledTimes(2);
        expect(sent).toHaveLength(1);
        expect(await DB.getWorld('w')).toEqual(original);
        expect(await DB.getWorldEpisodes('w')).toHaveLength(1);
        for (const id of ['A', 'B']) {
            expect(await DB.getMessagesByCharId(id, true)).toHaveLength(mode === 'sim' ? 0 : 1);
        }
        if (!delayed) {
            at(14);
            fire();
            await vi.waitFor(() => expect(completed).toEqual([true, true]));
            expect(sent.map(t => t.slot)).toEqual(['morning', 'noon']);
            expect(stub).toHaveBeenCalledTimes(4);
        }
        if (mode === 'sim') {
            WorldScheduler.triggerNow('w');
            await vi.waitFor(() => expect(completed).toEqual([true, true, true]));
            expect(stub).toHaveBeenCalledTimes(6);
            expect(sent).toHaveLength(2);
        }
        expect((await DB.getWorld('w'))?.storyClock).toBe(completed.length);
        expect((await DB.getWorld('w'))?.relationships.map(r => r.value)).toEqual([3 * completed.length, 3 * completed.length]);
        await DB.deleteWorld('w');
        expect((await DB.getRawStoreData('living_world')).some(r => r.id === worldTickLedgerId('w'))).toBe(false);
    } finally {
        for (const scheduler of [WorldScheduler, peer]) scheduler.onTrigger(null);
        (await peerDB.openDB()).close();
        localStorage.clear();
        vi.useRealTimers();
        vi.unstubAllGlobals();
    }
});
