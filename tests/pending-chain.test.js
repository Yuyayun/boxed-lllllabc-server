import test from 'node:test';
import assert from 'node:assert/strict';
import { routeFixture } from './route-fixture.js';
import { createPendingObserver, pendingRecordFingerprint } from '../vendor/frontend/src/backup/pending-journal.js';
import { nativeChatHash, nativeMessageHash } from '../vendor/frontend/src/backup/native-content.js';

test('SQLite 事务保留依赖组、拒绝缺失历史证明，分批重试后安全清理', async t => {
  const service = await routeFixture(t);
  assert.equal((await service.call('/status')).capabilities.pendingChainCleanup, 1);
  const chatKey = 'synthetic-chain';
  const current = { ok: true, identity: { chatKey }, chat: [{ mes: 'before' }, { mes: 'existing' }] };
  const observer = createPendingObserver({ readCurrent: () => current });
  observer.reset();
  current.chat[0].mes = 'actual edited';
  const first = observer.capture({ eventName: 'message_edited', args: [0] }).records.map(row => ({ ...row, backupTargets: ['historical_changes'] }));
  current.chat.push({ mes: 'new' });
  const second = observer.capture({ eventName: 'message_received', args: [2] }).records;
  async function call(name, ...args) {
    const result = await service.operation(name, args);
    assert.equal(result.ok, true, result.reason);
    return result.value;
  }
  const clean = rows => call('deletePendingChangesIfUnchanged', rows);
  const read = () => call('getPendingChanges', chatKey);
  const copy = { messageIndex: 0, nativeHash: nativeMessageHash(current.chat[0]) };
  function expected(records, index) {
    return records.map(row => ({
      ...row, verifiedCleanupVersion: 1, verifiedRecordHash: pendingRecordFingerprint(row),
      verifiedNativeHash: nativeChatHash(current.chat), verifiedLength: 3, verifiedRecentCount: 1,
      verifiedPartPositions: [index], verifiedHistoricalCopies: index === 0 ? [copy] : [],
    }));
  }
  await call('putPendingChanges', [...first, ...second]);
  const a = expected(first, 0), b = expected(second, 2);
  assert.deepEqual(await clean(b), [], '后续组必须保留其消息副本');
  assert.deepEqual(await clean(b.filter(row => row.pendingType === 'message_part')), [], '不能单独删除消息副本');
  assert.deepEqual(await clean(a), [], '缺少历史副本时不能删除');
  assert.equal((await read()).length, 4);
  await call('putHistoricalChanges', [{ chatKey, messageIndex: 0, canonicalHash: 'canonical', message: { raw: current.chat[0] } }]);
  assert.deepEqual(await clean(a.map(row => ({ ...row, verifiedHistoricalCopies: [] }))), [], '证明为空不能当成没有历史位置');
  const changed = { ...first.find(row => row.pendingType === 'message_part'), updatedAt: new Date(0).toISOString() };
  await call('putPendingChanges', [changed]);
  assert.deepEqual(await clean([...a, ...b]), [], '另一会话更新一份副本时保留操作和后续依赖');
  assert.equal((await read()).length, 4);
  const revised = expected(first.map(row => row.id === changed.id ? changed : row), 0);
  const oldRequest = await service.operation('deletePendingChangesIfUnchanged', [revised.map(row => ({ ...row, verifiedCleanupVersion: undefined }))]);
  assert.equal(oldRequest.code, 'backup-client-upgrade-required');
  assert.equal((await read()).length, 4, '旧前端的请求不能清理日志');
  assert.equal((await clean(revised)).length, 2);
  assert.equal((await read()).length, 2);
  assert.equal((await clean(b)).length, 2);
  assert.deepEqual(await read(), []);
});
