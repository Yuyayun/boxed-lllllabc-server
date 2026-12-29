import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {routeFixture} from './route-fixture.js';
import {STORAGE_PROTOCOL} from '../vendor/frontend/src/storage/protocol.js';

test('日志目录写入失败对外可见，真实 SQLite 备份仍成功，修复日志后可恢复记录',async t=>{
  const lines=[],warnings=[],print=console.log,warn=console.warn;console.log=(...args)=>lines.push(args.join(' '));console.warn=(...args)=>warnings.push(args.join(' '));t.after(()=>{console.log=print;console.warn=warn;});
  const f=await routeFixture(t,{fault:true});let status;
  for(let i=0;i<30;i++){status=await f.call('/status');if(status.logHealth?.available===false)break;await delay(10);}assert.equal(status.ok,true);assert.equal(status.logHealth.available,false);assert.equal(warnings.length,1);
  const written=await f.operation('putChatMeta',[{chatKey:'retained',keep:true}]);assert.equal(written.ok,true);assert.equal(written.logHealth.available,false);
  assert.deepEqual((await f.operation('getChatMeta',['retained'])).value,{chatKey:'retained',keep:true});assert.equal(warnings.length,1);
  await fs.rmdir(f.faultPath);const event={protocol:STORAGE_PROTOCOL,taskId:'log-recovered',from:'indexeddb',to:'sqlite',kind:'switch',stage:'completed'};
  const recovered=await f.call('/logs/event',event);assert.equal(recovered.ok,true);assert.equal(recovered.logHealth.available,true);
  assert.equal((await f.call('/logs?category=all')).value.entries.some(row=>row.taskId==='log-recovered'),true);assert.ok(lines.some(line=>line.includes('切换备份位置')&&line.includes('任务完成')));
  let cursor=0;do{cursor=(await f.call('/logs/cleanup',{protocol:STORAGE_PROTOCOL,confirmed:true,cursor})).value.cursor;}while(cursor!==null);assert.deepEqual((await f.operation('getChatMeta',['retained'])).value,{chatKey:'retained',keep:true});
});

for(const code of ['EACCES','ENOSPC'])test(`日志实际写入步骤发生 ${code} 时，备份与日志结果分别反馈`,async t=>{
  const f=await routeFixture(t),open=fs.open.bind(fs);let failing=true;
  fs.open=async(...args)=>{if(failing&&String(args[0]).startsWith(f.storage)&&String(args[0]).endsWith('.jsonl'))throw Object.assign(new Error('injected log '+code),{code});return open(...args);};t.after(()=>{fs.open=open;});
  await f.call('/status');const written=await f.operation('putChatMeta',[{chatKey:'io-fault-'+code,keep:true}]);assert.equal(written.ok,true);
  let status;for(let i=0;i<30;i++){status=await f.call('/status');if(status.logHealth.available===false)break;await delay(10);}assert.equal(status.ok,true);assert.equal(status.logHealth.available,false);assert.equal((await f.operation('getChatMeta',['io-fault-'+code])).value.keep,true);
  failing=false;const result=await f.call('/logs/event',{protocol:STORAGE_PROTOCOL,taskId:'after-io-fault',from:'indexeddb',to:'sqlite',kind:'switch',stage:'completed'});assert.equal(result.ok,true);assert.equal(result.logHealth.available,true);
});
test('前端已记录进度时后端不重复记录；失联回退仍五秒限频，关键结果不丢',async t=>{
  let now=1000000;const actualNow=Date.now;Date.now=()=>now;t.after(()=>{Date.now=actualNow;});
  const worker={call:async()=>({writable:true,batchTransfer:3}),close:async()=>{}};
  const f=await routeFixture(t,{createWorker:()=>worker}),event={taskId:'shared-progress-task',from:'indexeddb',to:'sqlite',kind:'switch'};
  await f.call('/logs/event',{protocol:STORAGE_PROTOCOL,...event,stage:'registered'});const status=await f.call('/status');assert.equal(status.pluginVersion,JSON.parse(await fs.readFile(new URL('../package.json',import.meta.url),'utf8')).version);
  const send=(count=1)=>worker.observe({...event,stage:'progress',operation:'verifyBatch',count});
  now+=4000;send();assert.equal((await f.call('/logs?category=all')).value.entries.filter(row=>row.stage==='progress').length,0);
  now+=7000;send();now+=1000;send();now+=4000;send(2);
  let rows=(await f.call('/logs?category=all')).value.entries;assert.equal(rows.filter(row=>row.stage==='progress').length,2);
  await f.call('/logs/event',{protocol:STORAGE_PROTOCOL,...event,stage:'committing'});worker.observe({...event,stage:'finished',operation:'commit'});
  await f.call('/logs/event',{protocol:STORAGE_PROTOCOL,...event,stage:'completed'});rows=(await f.call('/logs?category=all')).value.entries;
  assert.ok(rows.some(row=>row.operation==='commit'));assert.ok(rows.some(row=>row.stage==='completed'));
});

test('清空任务与日常保存错误的浏览器记录和终端说明一致，不把清空写成搬家',async t=>{
  const lines=[],print=console.log;console.log=(...args)=>lines.push(args.join(' '));t.after(()=>{console.log=print;});const f=await routeFixture(t);
  for(const stage of ['registered','completed'])assert.equal((await f.call('/logs/event',{protocol:STORAGE_PROTOCOL,taskId:'clear-old-storage',from:'sqlite',to:'indexeddb',kind:'clear',stage})).ok,true);
  const clear=(await f.call('/logs?category=cleanup')).value.entries;assert.equal(clear.length,2);assert.ok(clear.every(row=>row.scope==='cleanup'));assert.equal((await f.call('/logs?category=migration')).value.entries.length,0);
  assert.ok(lines.some(line=>line.includes('清空旧位置：浏览器本地备份')&&line.includes('已清空')));assert.ok(lines.filter(line=>line.includes('清空旧位置')).every(line=>!line.includes('切换备份位置')));
  const failed=await f.operation('putChatMeta',[{}]);assert.equal(failed.ok,false);
  const errors=(await f.call('/logs?category=error')).value.entries;assert.equal(errors.length,1);assert.ok(errors.some(row=>row.operation==='putChatMeta'&&row.category==='error'));assert.ok(lines.some(line=>line.includes('保存聊天信息')&&line.includes('异常')));
});

test('分批读写错误保留操作和备份类型，校验失败不泄露请求中的自定义内容',async t=>{
  const f=await routeFixture(t);
  assert.equal((await f.operation('getBackupPage',[{chatKey:'synthetic',store:'full_messages',revision:-1}])).ok,false);
  const rows=(await f.call('/logs?category=all')).value.entries;
  assert.equal(rows.length,1);assert.equal(rows[0].operation,'getBackupPage');assert.equal(rows[0].backupStore,'full_messages');assert(Number.isSafeInteger(rows[0].queuedMs));
  assert.equal(rows[0].severity,'notice');assert.equal((await f.call('/logs?category=error')).value.entries.length,0);
  assert.equal((await f.call('/operation',{protocol:STORAGE_PROTOCOL,operation:'SECRET_CONTENT',args:[]})).ok,false);
  const all=(await f.call('/logs?category=error')).value.entries;
  assert.ok(all.some(row=>row.operation==='_operation'));assert.doesNotMatch(JSON.stringify(all),/SECRET_CONTENT/);
});

test('保存核对日志接受有限原因、合并重复项并拒绝正文和自定义文本', async t => {
  const f = await routeFixture(t);
  assert.equal((await f.call('/status')).capabilities.verificationLogs, 1);
  const event = { protocol: STORAGE_PROTOCOL, kind: 'verification', stage: 'verify-old-pending',
    chatRef: '0123456789abcdef', storageMode: 'sqlite', count: 7 };
  assert.equal((await f.call('/logs/event', event)).ok, true);
  assert.equal((await f.call('/logs/event', { ...event, count: 10 })).ok, true);
  assert.equal((await f.call('/logs/event', { ...event, message: 'SYNTHETIC_PRIVATE_CONTENT' })).ok, false);
  assert.equal((await f.call('/logs/event', { ...event, stage: 'SYNTHETIC_PRIVATE_CONTENT' })).ok, false);
  assert.equal((await f.call('/logs/event', { ...event, stage: 'verify-recovered', count: 0 })).ok, true);
  const { entries } = (await f.call('/logs?category=daily')).value;
  const rows = entries.filter(row => row.kind === 'verification');
  assert.equal(rows.length, 2);
  assert.ok(rows.some(row => row.stage === 'verify-old-pending' && row.count === 7));
  assert.ok(rows.some(row => row.stage === 'verify-recovered'));
  assert.doesNotMatch(JSON.stringify(entries), /SYNTHETIC_PRIVATE_CONTENT/);
});
