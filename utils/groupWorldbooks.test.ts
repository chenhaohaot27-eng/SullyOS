import { describe, it, expect, afterEach } from 'vitest';
import {
    setGroupWorldbookSnapshotProvider,
    resolveGroupWorldbooks,
    getEffectiveMountedWorldbooks,
} from './groupWorldbooks';
import type { CharacterProfile, CharacterGroup, Worldbook, MountedWorldbook } from '../types';
import { buildTheaterWorldbookSlots, createStoryTheaterDraft, resolveTheaterBookSelection, theaterBooksAfterCastChange } from './storyTheater';
import { ContextBuilder } from './context';

const mkBook = (id: string, title: string): Worldbook => ({
    id, title, content: `${title} 正文`, category: '测试', createdAt: 1, updatedAt: 1,
} as any as Worldbook);

const mkMounted = (id: string, title: string): MountedWorldbook => ({ ...mkBook(id, title) } as any as MountedWorldbook);

const mkChar = (id: string, groupId?: string, mounted?: MountedWorldbook[]): CharacterProfile =>
    ({ id, name: id, avatar: '', groupId, mountedWorldbooks: mounted } as any as CharacterProfile);

afterEach(() => { setGroupWorldbookSnapshotProvider(null); });

describe('分组共享世界书', () => {
    it('个人 + 分组世界书合并，按 id 去重，个人版本优先', () => {
        const group: CharacterGroup = { id: 'g1', name: '组', worldbookIds: ['wb1', 'wb2', 'wb3'] };
        const worldbooks = [mkBook('wb1', '共享一'), mkBook('wb2', '共享二'), mkBook('wb3', '共享三')];
        setGroupWorldbookSnapshotProvider(() => ({ characterGroups: [group], worldbooks }));
        const char = mkChar('a', 'g1', [mkMounted('wb1', '个人版本一'), mkMounted('own', '私人书')]);
        const effective = getEffectiveMountedWorldbooks(char);
        expect(effective.map(b => b.id)).toEqual(['wb1', 'own', 'wb2', 'wb3']);
        // wb1 冲突时保留个人挂载的正文
        expect(effective[0].title).toBe('个人版本一');
    });

    it('没有分组世界书的用户零变化（返回原数组内容）', () => {
        const group: CharacterGroup = { id: 'g1', name: '组' };
        setGroupWorldbookSnapshotProvider(() => ({ characterGroups: [group], worldbooks: [mkBook('wb1', '书')] }));
        const personal = [mkMounted('own', '私人书')];
        const char = mkChar('a', 'g1', personal);
        expect(getEffectiveMountedWorldbooks(char)).toBe(personal);
        // 无 provider 时同样安全
        setGroupWorldbookSnapshotProvider(null);
        expect(getEffectiveMountedWorldbooks(char)).toBe(personal);
    });

    it('分组被删 / 世界书不存在 / 指向不存在的组 → 安全忽略', () => {
        // 分组不存在（角色 groupId 指向已删分组）
        expect(resolveGroupWorldbooks(mkChar('a', 'gone'), [], [mkBook('wb1', '书')])).toEqual([]);
        // worldbook id 不存在
        const group: CharacterGroup = { id: 'g1', name: '组', worldbookIds: ['wb-dead', 'wb-alive'] };
        const books = resolveGroupWorldbooks(mkChar('a', 'g1'), [group], [mkBook('wb-alive', '活书')]);
        expect(books.map(b => b.id)).toEqual(['wb-alive']);
        // 角色未分组
        expect(resolveGroupWorldbooks(mkChar('a'), [{ id: 'g1', name: '组', worldbookIds: ['wb-alive'] }], [mkBook('wb-alive', '活书')])).toEqual([]);
    });

    it('去重：分组挂了与个人相同的书只出现一次', () => {
        const group: CharacterGroup = { id: 'g1', name: '组', worldbookIds: ['same'] };
        const worldbooks = [mkBook('same', '全局书')];
        setGroupWorldbookSnapshotProvider(() => ({ characterGroups: [group], worldbooks }));
        const char = mkChar('a', 'g1', [mkMounted('same', '个人书')]);
        const effective = getEffectiveMountedWorldbooks(char);
        expect(effective.filter(b => b.id === 'same').length).toBe(1);
        expect(effective[0].title).toBe('个人书');
    });
});
it('02-08 分组中的同名和同号均不能替代个人挂载，剧场也遵循该顺序',async()=>{
    const group={id:'g',name:'画室',worldbookIds:['other','mine','unique']};
    const worldbooks=[mkBook('other',' 画室 '),mkBook('mine','组内版本'),mkBook('unique','门厅')];
    setGroupWorldbookSnapshotProvider(()=>({characterGroups:[group],worldbooks}));
    const actor=mkChar('a','g',[mkMounted('mine','画室')]);
    expect(getEffectiveMountedWorldbooks(actor).map(b=>b.title)).toEqual(['画室','门厅']);
    const {dedupeTheaterWorldbooks}=await import('./storyTheater');
    expect(dedupeTheaterWorldbooks([mkChar('b','g'),actor]).map(b=>b.title).sort()).toEqual(['画室','门厅'].sort());
});

it.each(['ab', 'ba'])('02-08 新演员不自动共享，选中同一本正文才沿用选择，演员顺序 %s', order => {
    const group = { id: 'g', name: '画室', worldbookIds: ['book'] };
    const shared = { ...mkBook('book', '画室'), content: '分组正文' };
    const personal = { ...mkMounted('book', '画室'), content: '个人正文' };
    setGroupWorldbookSnapshotProvider(() => ({ characterGroups: [group], worldbooks: [shared] }));
    const a = mkChar('a', 'g');
    const b = mkChar('b', 'g', [personal]);
    const cast = order === 'ab' ? [a, b] : [b, a];
    let draft = createStoryTheaterDraft();
    const change = (...ids: string[]) => {
        draft = { ...draft, ...theaterBooksAfterCastChange(draft, cast, ids), characterIds: ids };
    };
    const prompt = () => buildTheaterWorldbookSlots(
        draft.storyBooks!.filter(book => draft.selectedWorldbookIds.includes(book.id)), [], '玩家',
    ).worldAfter;
    change(order[0]);
    expect(prompt()).toBe('');
    change(...order);
    expect(prompt()).toBe('');
    expect(draft.storyBooks?.map(book => book.content)).toEqual(['个人正文']);
    draft.selectedWorldbookIds = ['book'];
    change('b');
    expect(prompt()).toContain('个人正文');
    change('a');
    expect(prompt()).toBe('');
    draft.selectedWorldbookIds = ['book'];
    expect(prompt()).toContain('分组正文');
    change(...order);
    expect(prompt()).toBe('');
    expect(getEffectiveMountedWorldbooks(b)[0].content).toBe('个人正文');
    expect(getEffectiveMountedWorldbooks(a)[0].content).toBe('分组正文');
});

it('02-08 演员和面具的记忆段不旁路注入未勾选的同名异号世界书', () => {
    const group = { id: 'g', name: '画室', worldbookIds: ['group'] };
    const worldbooks = [{ ...mkBook('group', '画室'), content: 'GROUP_MARKER' }];
    setGroupWorldbookSnapshotProvider(() => ({ characterGroups: [group], worldbooks }));
    const a = mkChar('a', 'g');
    const b = mkChar('b', 'g', [{ ...mkMounted('mine', '画室'), content: 'PERSONAL_MARKER' }]);
    const core = (actor: CharacterProfile, skipWorldbooks: boolean) => ContextBuilder.buildCoreContext(
        actor, { name: '玩家' } as any, true, '', { skipUserProfile: true, skipWorldbooks }, { skipTimeAwareness: true },
    );
    expect(core(a, false)).toContain('GROUP_MARKER');
    expect(core(b, false)).toContain('PERSONAL_MARKER');
    for (const actor of [a, b]) expect(core(actor, true)).not.toMatch(/GROUP_MARKER|PERSONAL_MARKER/);
});

it('02-08 旧稿同号异文只暂缓有冲突的选择，冻结版本和明确重选不受影响', () => {
    const group = { id: 'g', name: '画室', worldbookIds: ['same', 'plain'] };
    const shared = mkBook('same', '画室');
    const plain = mkBook('plain', '门厅');
    const personal = { ...mkMounted('same', '画室'), content: '另一版本' };
    setGroupWorldbookSnapshotProvider(() => ({ characterGroups: [group], worldbooks: [shared, plain] }));
    const a = mkChar('a', 'g');
    const b = mkChar('b', 'g', [personal]);
    const old = { ...createStoryTheaterDraft(), selectedWorldbookIds: ['same', 'plain'] };
    for (const actors of [[a, b], [b, a], [b]]) {
        const checked = resolveTheaterBookSelection(old, actors);
        expect(checked.pendingWorldbookIds).toEqual(['same']);
        expect(checked.selectedWorldbookIds).toEqual(['plain']);
        expect(resolveTheaterBookSelection({ ...old, ...checked }, actors)).toEqual(checked);
        const confirmed = { ...old, storyBooks: checked.storyBooks, pendingWorldbookIds: [] };
        expect(resolveTheaterBookSelection(confirmed, actors).selectedWorldbookIds).toEqual(['same', 'plain']);
        const frozen = resolveTheaterBookSelection({ ...old, storyBooks: [shared, plain] }, actors);
        expect(frozen.pendingWorldbookIds).toEqual([]);
        expect(frozen.storyBooks[0].content).toBe(shared.content);
    }
    expect(old.selectedWorldbookIds).toEqual(['same', 'plain']);
    expect(resolveTheaterBookSelection(old, [a]).pendingWorldbookIds).toEqual([]);
});
