import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CharacterProfile, GroupProfile, Message, StoryTheaterEntry } from '../../types';
import { DB } from '../db';
import { companionEvent, loadMemberRecall } from './memberRecall';

const actor = (id: string) => ({ id, name:'沈清' } as CharacterProfile);
const room = (id: string): GroupProfile => ({ id:'room-'+id, name:'剧组', members:[id, 'other'], createdAt:1 });
const recall = (a: CharacterProfile) => loadMemberRecall(a, room(a.id), '回家了', '安安');
const meeting = (charId: string, content: string, isOpening=false) =>
    DB.saveMessage({ charId, content, role:'assistant', type:'text', metadata:{ source:'date', isOpening } });
afterEach(() => vi.restoreAllMocks());

describe('群内个人回顾', () => {
    it('保留无对白的陪伴动作、双引号台词和时间，忽略观测面板及非公开思考', () => {
        const a = actor('scene');
        const scene = (content: string, role: Message['role']='assistant') =>
            companionEvent({content,role, type:'text',metadata:{source:'date'}} as Message, a);
        const text = scene('⟦OBSERVE⟧\n时间｜凌晨三点\n地点｜秘密地点\n⟦/OBSERVE⟧\n<think>模型思考</think>\n[happy] "不是明天，是今晚。" [v:happy]\n[shy] 将伞递过去。');
        expect(text).toContain('说「不是明天，是今晚。」');
        expect(text).toContain('当时情境「将伞递过去」');
        expect(text).not.toMatch(/秘密地点|凌晨三点|思考|OBSERVE|happy|shy/);
        expect(scene('（捏了捏他的手，心想明天就离开）','user')).toBe('可见情境「捏了捏他的手」');
        expect(scene('（心中默念了他的名字）','user')).toBe('');
        expect(scene('[normal] 把大衣披在你肩上。')).toContain('把大衣披在你肩上');
    });

    it('最新见面从开场划界，单聊与见面各有名额，删改重生成后只见最新状态', async () => {
        const a = actor('fresh');
        await meeting(a.id,'上一次旧会场',true);
        await DB.saveMessage({charId:a.id,role:'user',type:'text',content:'单独说的暗号'});
        await meeting(a.id,'新会场',true);
        const old = await meeting(a.id,'错的约会地点');
        let r = await recall(a);
        expect(r.review).not.toContain('上一次旧会场');
        expect(r.review).toContain('新会场');
        expect(r.counts).toEqual({chat:1,date:2,story:0,incomplete:false});
        await DB.updateMessage(old, '改到东湖');
        r = await recall(a);
        expect(r.review).toContain('改到东湖');
        expect(r.review).not.toContain('错的约会地点');
        await DB.deleteMessages([old]);
        await meeting(a.id, '改去西湖');
        r = await recall(a);
        expect(r.review).toContain('改去西湖');
        expect(r.review).not.toContain('改到东湖');
        for (let i=0;i<42;i++) await meeting(a.id,'长会面第'+i+'句');
        r = await recall(a);
        expect(r.counts.date).toBe(12);
        expect(r.review).toContain('单独说的暗号');
        expect(r.review).toContain('长会面第41句');
        expect(r.review).not.toContain('长会面第29句');
        expect(r.timeline.map(m => m.content)).not.toContain('单独说的暗号');
    });

    it('用户设定的断点、未来消息、别人的记录和旧全员剧情镜像都不能绕过', async () => {
        const a = actor('boundary');
        await meeting(a.id, '隐藏见面');
        await DB.saveMessage({charId:a.id,role:'user',type:'text',content:'隐藏私聊'});
        const id = await DB.saveMessage({charId:a.id,role:'user',type:'text',content:'可见单聊'});
        await meeting('other', '他人的会面');
        await DB.saveMessage({charId:a.id,role:'assistant',type:'text',content:'旧镜像',metadata:{source:'story_theater_memory'}});
        await DB.saveMessage({charId:a.id,role:'assistant',type:'text',content:'尚未发生',timestamp:Date.now()+86400000,metadata:{source:'date'}});
        await DB.saveMessage({charId:a.id,role:'assistant',type:'text',content:'别群的假见面',groupId:'elsewhere',metadata:{source:'date'}});
        const result = await recall({...a, contextRangePolicyVersion:1,contextUserStartMessageId:id});
        expect(result.review).toContain('可见单聊');
        expect(JSON.stringify(result)).not.toMatch(/隐藏见面|隐藏私聊|他人的会面|旧镜像|尚未发生|别群的假见面/);
        await expect(loadMemberRecall(a, room('not-a-member'), '', '')).rejects.toThrow(/不在本群/);
    });

    it('多个旧承诺也不能挤掉最新剧情，其他人心事不进入回顾', async () => {
        const a = actor('notes');
        await DB.saveStoryTheater({id:'hot',characterIds:[a.id,'other'],title:'不可见标题',writesToCharacterMemory:true,archives:[],createdAt:1,updatedAt:1} as unknown as StoryTheaterEntry);
        for (let i=0;i<17;i++) {
            await DB.saveMessage({
                charId:'story-theater:hot',role:'assistant',type:'text',timestamp:100+i,content:'不可见剧情全文',
                metadata:{source:'story_theater',personalNotes:[
                    {owner:a.id,kind:'亲历',text:i === 16 ? '刚和好了' : '回家了的承诺'+i},
                    {owner:'other',kind:'心事',text:'不可见心事'},
                ]},
            });
        }
        const result = await recall(a);
        expect(result.counts.story).toBe(14);
        expect(result.review).toContain('刚和好了');
        expect(result.review).not.toContain('不可见');
    });

    it('附加回忆读取异常时保留本人最近互动，并如实标记', async () => {
        const a = actor('partial');
        await meeting(a.id,'病房门口见面');
        vi.spyOn(DB,'getStoryTheaters').mockRejectedValueOnce(new Error('fixture'));
        const result = await recall(a);
        expect(result.counts.incomplete).toBe(true);
        expect(result.review).toContain('病房门口见面');
    });
});
