import test from 'node:test';
import assert from 'node:assert/strict';
import {createECDH,createDecipheriv,hkdfSync,randomBytes,generateKeyPairSync,verify} from 'node:crypto';
import {applyReminderTimeChange,reminderSchedule,pushOrigin} from '../assets/push-reminders.mjs';
import worker,{encodePush,vapidRequest,ChallengeReminders,validateSchedule} from '../push-worker/worker.mjs';

const date=(d,h,m=0)=>new Date(2026,10,d,h,m);
const settings={notifications:true,dailyReminder:true,incompleteReminder:true,dailyTime:'07:00',incompleteTime:'20:00'};
const active={status:'active',startDate:'2026-11-27',startingDay:29,days:[]};
test('schedule uses existing preferences, future dates, and stops on day 30',()=>{
 const now=date(27,6),jobs=reminderSchedule({settings,challenges:[active]},now);
 assert.deepEqual(jobs.map(x=>x.id),['2026-11-27-daily','2026-11-27-incomplete','2026-11-28-daily','2026-11-28-incomplete']);
 assert.equal(jobs[0].due,+date(27,7));
 assert.equal(reminderSchedule({settings,challenges:[active]},date(27,7,16))[0].id,'2026-11-27-incomplete');
});
test('early completion and skip cancel the incomplete reminder only; paused and opted-out excluded',()=>{
 const all={settings,challenges:[{...active,days:[{day:29,completed:true},{day:30,skipped:true}]},
 {...active,status:'paused'},{...active,reminders:false}]};
 assert.deepEqual(reminderSchedule(all,date(27,6)).map(x=>x.id),['2026-11-27-daily','2026-11-28-daily']);
 assert.equal(reminderSchedule({...all,settings:{...settings,notifications:false}},date(27,6)).length,0);
 assert.equal(reminderSchedule({settings,challenges:[{...active,startDate:'2026-12-01'}]},date(27,6))[0].id,'2026-12-01-daily');
});
test('fall-back date & wall-clock reminder stay local over daylight saving',()=>{
 const before=new Date(2026,9,31,6), first=new Date(2026,9,31,7), second=new Date(2026,10,1,7);
 const list=reminderSchedule({settings:{...settings,incompleteReminder:false},challenges:[{...active,startDate:'2026-10-31'}]},before);
 assert.deepEqual(list.slice(0,2).map(j=>j.due),[+first,+second]);
});
const receiver=createECDH('prime256v1');receiver.generateKeys();
const receiverPub=receiver.getPublicKey(),auth=randomBytes(16);
const keys={p256dh:receiverPub.toString('base64url'),auth:auth.toString('base64url')};
const subscription={endpoint:'https://fcm.googleapis.com/fcm/send/fake',keys};
const enc=Buffer.from;
const decrypt=body=>{
 const raw=Buffer.from(body),pubLen=raw[20], ephemeral=raw.subarray(21,21+pubLen);
 const info=Buffer.concat([enc('WebPush: info\0'),receiverPub,ephemeral]);
 const ikm=hkdfSync('sha256',receiver.computeSecret(ephemeral),auth,info,32);
 const nonce=hkdfSync('sha256',ikm,raw.subarray(0,16),'Content-Encoding: nonce\0',12);
 const key=hkdfSync('sha256',ikm,raw.subarray(0,16),'Content-Encoding: aes128gcm\0',16);
 const cipher=createDecipheriv('aes-128-gcm',key,nonce);
 cipher.setAuthTag(raw.subarray(-16));
 const msg=Buffer.concat([cipher.update(raw.subarray(21+pubLen,-16)),cipher.final()]);
 assert.equal(raw.readUInt32BE(16),4096);assert.equal(msg.at(-1),2);
 return JSON.parse(msg.subarray(0,-1).toString());
};
const signer=generateKeyPairSync('ec',{namedCurve:'prime256v1'}), signerJWK=signer.privateKey.export({format:'jwk'});
const env={APP_ORIGIN:'https://shieldss.github.io',PAIRING_KEY:'a'.repeat(64),VAPID_SUBJECT:'mailto:test@example.com',
 VAPID_PRIVATE_JWK:JSON.stringify(signerJWK),VAPID_PUBLIC_KEY:Buffer.concat([Buffer.from([4]),Buffer.from(signerJWK.x,'base64url'),Buffer.from(signerJWK.y,'base64url')]).toString('base64url')};
test('the payload independently decrypts and VAPID token verifies',async()=>{
 assert.deepEqual(decrypt(await encodePush(keys,{kind:'daily'})),{kind:'daily'});
 const req=await vapidRequest(subscription,env,'incomplete');
 const [h,p,s]=req.headers.get('Authorization').match(/t=([^,]+)/)[1].split('.');
 assert.ok(verify('sha256',Buffer.from(h+'.'+p),{key:signer.publicKey,dsaEncoding:'ieee-p1363'},Buffer.from(s,'base64url')));
 assert.equal(JSON.parse(Buffer.from(p,'base64url')).aud,'https://fcm.googleapis.com');
 assert.deepEqual(decrypt(await req.arrayBuffer()),{kind:'incomplete'});
});
test('relay requires the matching pairing key and origin, and keeps only allowed fields',async()=>{
 const now=Date.now(),job={id:'2026-11-27-daily',due:now+60000,until:now+120000,title:'private'};
 assert.deepEqual(validateSchedule({subscription,jobs:[job]},now).jobs,[{id:job.id,due:job.due,until:job.until}]);
 assert.throws(()=>validateSchedule({subscription,jobs:[job,job]},now));
 assert.throws(()=>validateSchedule({subscription:{...subscription,endpoint:'https://fcm.googleapis.com.example.com/foo'},jobs:[job]},now));
 assert.throws(()=>pushOrigin('https://service.workers.dev/login'));
 const config=(origin,key)=>worker.fetch(new Request('https://relay.workers.dev/v1/config',{headers:{Origin:origin,Authorization:'Bearer '+key}}),env);
 assert.equal((await config('https://other.example',env.PAIRING_KEY)).status,403);
 assert.equal((await config(env.APP_ORIGIN,'bad')).status,401);
 assert.equal((await (await config(env.APP_ORIGIN,env.PAIRING_KEY)).json()).app,'thirty-days-of');
});
test('alarm groups simultaneous reminders, dedups across sync, then cancels pending jobs',async()=>{
 const map=new Map();let alarm=null;const storage={get:async k=>map.get(k),put:async(k,v)=>map.set(k,v),delete:async k=>map.delete(k),setAlarm:async n=>{alarm=n;},deleteAlarm:async()=>{alarm=null;}};
 const target=new ChallengeReminders({storage},env), native=globalThis.fetch;const pushes=[];
 globalThis.fetch=async req=>{pushes.push(decrypt(await req.arrayBuffer()));return new Response(null,{status:201});};
 try{
  const now=Date.now(),due=now-1000;
  const jobs=[{id:'2026-11-27-daily',due,until:now+90000},{id:'2026-11-27-incomplete',due,until:now+90000},{id:'2026-11-28-daily',due:now+60000,until:now+90000}];
  const put=()=>target.fetch(new Request('https://internal/schedule',{method:'PUT',body:JSON.stringify({subscription,jobs})}));
  await put();assert.ok(alarm);
  await target.alarm();assert.deepEqual(pushes,[{kind:'incomplete'}]);
  await put();assert.equal(map.get('plan').jobs.length,1);
  await target.alarm();assert.equal(pushes.length,1);
  await target.fetch(new Request('https://internal/cancel',{method:'DELETE'}));
  assert.equal(map.has('plan'),false);assert.ok(map.has('sent'));
 }finally{globalThis.fetch=native;}
});

test('sync messaging distinguishes an empty schedule from the next eligible reminder',async()=>{
 const {syncMessage}=await import('../assets/push-reminders.mjs');
 assert.match(syncMessage([]),/No reminders are scheduled/);
 const due=+new Date(2026,10,27,16);
 assert.match(syncMessage([{id:'2026-11-27-incomplete',due}]),/Incomplete day/);
 assert.match(syncMessage([{id:'2026-11-27-daily',due}]),/Daily challenge/);
});

test('service worker distinguishes a test notification from both reminder types',async()=>{
 const {runInNewContext}=await import('node:vm');
 const {readFile}=await import('node:fs/promises');
 const listeners={},shown=[];
 runInNewContext(await readFile(new URL('../sw.js',import.meta.url),'utf8'),{self:{
  addEventListener:(type,listener)=>listeners[type]=listener,
  registration:{showNotification:async(title,options)=>shown.push({title,...options})}
 }});
 for(const kind of ['test','daily','daily','incomplete','scheduled-test','unknown'])
  listeners.push({data:{json:()=>({kind})},waitUntil:()=>{}});
 assert.equal(shown[0].title,'30 Days of… · Test push');
 assert.deepEqual(shown.map(item=>item.tag),['30-days-reminder-test','30-days-reminder-daily','30-days-reminder-daily','30-days-reminder-incomplete','30-days-reminder-scheduled-test']);
 assert.ok(shown.every(item=>item.renotify));
});

test('device wall-clock mapping matches expected UTC instants across zones, DST gap, fold and travel',async()=>{
 const {localReminderTime,deviceTimeZone}=await import('../assets/push-reminders.mjs');
 const old=process.env.TZ;
 try{
  const challenge=(startDate)=>[{...active,startDate,startingDay:1}];
  const onlyDaily={...settings,incompleteReminder:false};
  process.env.TZ='America/New_York';
  assert.equal(deviceTimeZone(),'America/New_York');
  const autumn=reminderSchedule({settings:onlyDaily,challenges:challenge('2026-10-31')},new Date('2026-10-31T10:00:00Z'));
  assert.deepEqual(autumn.slice(0,2).map(x=>new Date(x.due).toISOString()),['2026-10-31T11:00:00.000Z','2026-11-01T12:00:00.000Z']);
  const fold=reminderSchedule({settings:{...onlyDaily,dailyTime:'01:30'},challenges:challenge('2026-11-01')},new Date('2026-11-01T04:00:00Z'));
  assert.equal(new Date(fold[0].due).toISOString(),'2026-11-01T05:30:00.000Z');
  assert.equal(fold.filter(j=>j.id==='2026-11-01-daily').length,1);
  const spring=reminderSchedule({settings:{...onlyDaily,dailyTime:'02:30'},challenges:challenge('2027-03-14')},new Date('2027-03-14T06:00:00Z'));
  assert.equal(new Date(spring[0].due).toISOString(),'2027-03-14T07:30:00.000Z');
  assert.equal(spring[0].due,localReminderTime(new Date('2027-03-14T07:00:00Z'),'02:30'));
  process.env.TZ='America/Los_Angeles';
  const pacific=reminderSchedule({settings:onlyDaily,challenges:challenge('2026-11-01')},new Date('2026-11-01T06:00:00Z'));
  assert.equal(new Date(pacific[0].due).toISOString(),'2026-11-01T15:00:00.000Z');
  process.env.TZ='Asia/Kathmandu';
  const nepal=reminderSchedule({settings:{...onlyDaily,dailyTime:'00:05'},challenges:challenge('2026-11-01')},new Date('2026-10-31T17:00:00Z'));
  assert.equal(nepal[0].id,'2026-11-01-daily');
  assert.equal(new Date(nepal[0].due).toISOString(),'2026-10-31T18:20:00.000Z');
 }finally{if(old===undefined)delete process.env.TZ;else process.env.TZ=old;}
});

test('a working immediate test does not hide subscription loss; Sync restores the same pairing and submits the fresh endpoint',async()=>{
 const {CONFIG_KEY,reconcile,statusMessage,testPushDelivery}=await import('../assets/push-reminders.mjs');
 const globals=new Map();
 function mock(key,value){globals.set(key,Object.getOwnPropertyDescriptor(globalThis,key));Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});}
 const pairing={id:'b'.repeat(32),key:'a'.repeat(64),url:'https://mock.workers.dev',deleting:false};
 const map=new Map([[CONFIG_KEY,JSON.stringify(pairing)]]), calls=[];
 const mkSub=name=>({toJSON:()=>({...subscription,endpoint:subscription.endpoint+'/'+name})});
 let current=mkSub('first'),subscribeCount=0;
 const scope='https://shieldss.github.io/30-Days-Of/';
 const registration={
  scope,active:{postMessage:(_,ports)=>ports[0].postMessage({testPush:true,scheduledPush:true})},
  pushManager:{
   getSubscription:async()=>current,
   permissionState:async()=> 'granted',
   subscribe:async options=>{
    subscribeCount++;assert.equal(options.userVisibleOnly,true);
    assert.equal(options.applicationServerKey.length,65);
    return current=mkSub('restored');
   }
  }
 };
 const state={settings:{...settings,dailyTime:'23:59',incompleteReminder:false},
  challenges:[{...active,startDate:localDay(new Date()),startingDay:1}]};
 function localDay(d){return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');}
 mock('localStorage',{getItem:k=>map.get(k),setItem:(k,v)=>map.set(k,v)});
 mock('Notification',{permission:'granted'});
 mock('PushManager',class{});
 mock('isSecureContext',true);
 mock('location',{href:scope+'#settings'});
 mock('navigator',{onLine:true,serviceWorker:{getRegistration:async url=>{assert.equal(url,scope);return registration;}}});
 mock('fetch',async (url,options)=>{
  const body=options.body&&JSON.parse(options.body);calls.push({url,options,body});
  if(url.endsWith('/v1/config'))return Response.json({app:'thirty-days-of',publicKey:env.VAPID_PUBLIC_KEY,testPush:true,scheduleDiagnostics:true});
  if(options.method==='POST')return new Response(null,{status:204});
  const due=body.jobs[0]?.due;
  return Response.json({queued:body.jobs.length,next:due?{due,kind:'daily'}:null,alarm:due??null,serverTime:Date.now()});
 });
 try{
  await testPushDelivery();
  assert.equal(calls.find(x=>x.options.method==='POST').body.endpoint.endsWith('/first'),true);
  await reconcile(()=>state);
  current=null;
  await reconcile(()=>state,{force:true});
  assert.equal(subscribeCount,1);
  assert.equal(JSON.parse(map.get(CONFIG_KEY)).key,pairing.key);
  const puts=calls.filter(x=>x.options.method==='PUT');
  assert.equal(puts.length,2);
  assert.equal(puts[1].url,pairing.url+'/v1/device/'+pairing.id);
  assert.equal(puts[1].body.subscription.endpoint.endsWith('/restored'),true);
  assert.deepEqual(puts[1].body.jobs,puts[0].body.jobs);
  assert.match(statusMessage(),/Browser subscription restored/);
  assert.match(statusMessage(),/Worker confirmed/);
  current=mkSub('native-replacement');
  await reconcile(()=>state);
  assert.equal(calls.filter(x=>x.options.method==='PUT').at(-1).body.subscription.endpoint.endsWith('/native-replacement'),true);
  assert.equal(subscribeCount,1);
 }finally{for(const [key,descriptor] of globals)if(descriptor)Object.defineProperty(globalThis,key,descriptor);else delete globalThis[key];}
});

test('server reports real queue, timed test delivery, retry backoff and invalidation',async()=>{
 const map=new Map();let alarm=null, mode='accept';
 const storage={get:async k=>map.get(k),put:async(k,v)=>map.set(k,v),delete:async k=>map.delete(k),getAlarm:async()=>alarm,setAlarm:async n=>{alarm=n;},deleteAlarm:async()=>{alarm=null;}};
 const device=new ChallengeReminders({storage},env),native=globalThis.fetch,pushes=[];
 const binding={...env,REMINDERS:{idFromName:x=>x,get:()=>({fetch:(url,options)=>device.fetch(new Request(url,options))})}};
 const request=(method,body,path='')=>worker.fetch(new Request('https://mock.workers.dev/v1/device/'+'a'.repeat(32)+path,{
  method,headers:{Origin:env.APP_ORIGIN,Authorization:'Bearer '+env.PAIRING_KEY},body:body&&JSON.stringify(body)
 }),binding);
 globalThis.fetch=async req=>{
  const payload=decrypt(await req.arrayBuffer());
  pushes.push({payload,ttl:+req.headers.get('TTL'),urgency:req.headers.get('Urgency')});
  return new Response(null,{status:mode==='reject'?503:201});
 };
 try{
  const now=Date.now(),job={id:'2026-11-28-daily',due:now-250,until:now+899000};
  const sync=()=>request('PUT',{subscription,jobs:[job],report:true});
  const queued=await (await sync()).json();
  assert.equal(queued.queued,1);
  assert.deepEqual(queued.next,{due:job.due,kind:'daily'});
  assert.ok(queued.alarm>=now);
  const timed=await (await request('POST',subscription,'/scheduled-test')).json();
  assert.ok(timed.due>now+59000);
  assert.equal((await request('POST',subscription,'/scheduled-test')).status,429);
  mode='reject';
  await device.alarm();
  const retryAlarm=alarm;
  assert.ok(retryAlarm>now+29000);
  assert.equal((await (await request('GET')).json()).last.status,'retrying');
  await sync();assert.equal(alarm,retryAlarm);
  await device.alarm();assert.equal(pushes.length,1);
  const test=map.get('scheduledTest');
  map.set('scheduledTest',{...test,due:now-100,until:now+120000});
  mode='accept';
  await device.alarm();
  const report=await (await request('GET')).json();
  assert.deepEqual(pushes.map(p=>p.payload.kind),['daily','scheduled-test']);
  assert.equal(pushes[0].urgency,'high');
  assert.ok(pushes[0].ttl>850);
  assert.equal(report.test.status,'accepted');
  assert.equal(report.queued,1);
  assert.equal(alarm,retryAlarm);
  await request('DELETE');
  assert.equal(map.has('plan'),false);
  assert.equal(map.has('scheduledTest'),false);
 }finally{globalThis.fetch=native;}
});

test('a deliberate same-day future time edit clears only its local sent guard',()=>{
 const now=date(28,12,40),s={...settings,lastDaily:'2026-11-28',lastIncomplete:'2026-11-28'};
 const state={settings:s,challenges:[{...active,startDate:'2026-11-28',startingDay:1}]};
 const daily='2026-11-28-daily',incomplete='2026-11-28-incomplete';
 assert.equal(reminderSchedule(state,now).some(j=>j.id===daily),false);
 applyReminderTimeChange(s,'dailyTime','12:45',now);
 const jobs=reminderSchedule(state,now),job=jobs.find(j=>j.id===daily);
 assert.equal(job.due,+date(28,12,45));assert.equal(job.rescheduledAt,+now);
 assert.equal(jobs.some(j=>j.id===incomplete),false);
 assert.equal(jobs.find(j=>j.id==='2026-11-29-daily').rescheduledAt,undefined);
 // An unchanged time and reopening the app must not reauthorize a second send.
 s.lastDaily='2026-11-28';
 applyReminderTimeChange(s,'dailyTime','12:45',date(28,12,46));
 assert.equal(reminderSchedule(state,date(28,12,46)).some(j=>j.id===daily),false);
 applyReminderTimeChange(s,'dailyTime','12:44',date(28,12,46));
 assert.equal(s.lastDaily,'2026-11-28');
 assert.equal(s.dailyTimeEdit,undefined);
});

test('Worker re-arms only the edited later time, then suppresses repeats and preserves the other reminder',async()=>{
 const map=new Map();let alarm=null, count=0;
 const storage={get:async k=>map.get(k),put:async(k,v)=>map.set(k,v),delete:async k=>map.delete(k),getAlarm:async()=>alarm,setAlarm:async n=>{alarm=n;},deleteAlarm:async()=>{alarm=null;}};
 const device=new ChallengeReminders({storage},env);
 device.send=async()=>{count++;return {status:'accepted',http:201};};
 const binding={...env,REMINDERS:{idFromName:x=>x,get:()=>({fetch:(url,options)=>device.fetch(new Request(url,options))})}};
 const day='2026-11-28',id=day+'-daily',other=day+'-incomplete',now=Date.now();
 const latest={id,due:now-300,until:now+60000}, evening={id:other,due:now+3600000,until:now+3660000};
 const sync=async (first=latest)=>{
  const reply=await worker.fetch(new Request('https://mock.workers.dev/v1/device/'+'b'.repeat(32),{
   method:'PUT',headers:{Origin:env.APP_ORIGIN,Authorization:'Bearer '+env.PAIRING_KEY},
   body:JSON.stringify({subscription,jobs:[first,evening],report:true,reportDay:day})}),binding);
  assert.equal(reply.status,200);return reply.json();
 };
 // Existing production marks are expiry timestamps; no reset is needed on deploy.
 map.set('sent',{[id]:now-3600000+2*86400000});
 assert.deepEqual((await sync()).today.daily,{queued:false,alreadySent:true});
 assert.equal((await sync({...latest,rescheduledAt:now+10})).today.daily.queued,false);
 const edited={...latest,rescheduledAt:now-1000};
 const rearmed=await sync(edited);
 assert.deepEqual(rearmed.today.daily,{queued:true,due:latest.due});
 assert.equal(rearmed.today.incomplete.due,evening.due);
 assert.equal(rearmed.queued,2);
 await device.alarm();
 assert.equal(count,1);
 const after=await sync(edited);
 assert.deepEqual(after.today.daily,{queued:false,alreadySent:true});
 assert.deepEqual(after.today.incomplete,{queued:true,due:evening.due});
 assert.equal(after.next.kind,'incomplete');
 await device.alarm();
 assert.equal(count,1);
});

test('same-local-day recovery candidates stop at the next enabled reminder or midnight',async()=>{
 const {reminderPlan}=await import('../assets/push-reminders.mjs');
 const state={settings:{...settings,dailyTime:'11:00'},challenges:[active]};
 const noon=reminderPlan(state,date(27,12));
 assert.deepEqual(noon.recovery,[{id:'2026-11-27-daily',due:+date(27,11),until:+date(27,11,15),recoveryUntil:+date(27,20)}]);
 assert.equal(noon.jobs.some(j=>j.id==='2026-11-27-daily'),false);
 const evening=reminderPlan(state,date(27,20,30));
 assert.deepEqual(evening.recovery.map(j=>j.id),['2026-11-27-incomplete']);
 assert.equal(evening.recovery[0].recoveryUntil,+date(28,0));
 assert.deepEqual(reminderPlan({...state,challenges:[{...active,days:[{day:29,completed:true}]}]},date(27,20,30)).recovery,[]);
 assert.deepEqual(reminderPlan(state,date(28,0)).recovery,[]);
 assert.deepEqual(reminderPlan({...state,challenges:[{...active,status:'paused'}]},date(27,12)).recovery,[]);
 assert.deepEqual(reminderPlan({...state,settings:{...state.settings,notifications:false}},date(27,12)).recovery,[]);
});

function recoveryFixture(){
 const map=new Map();let alarm;
 const storage={get:async k=>map.get(k),put:async(k,v)=>{map.set(k,structuredClone(v));},delete:async k=>map.delete(k),getAlarm:async()=>alarm??null,setAlarm:async n=>{alarm=n;},deleteAlarm:async()=>{alarm=null;}};
 const device=new ChallengeReminders({storage},env);
 const relayEnv={...env,REMINDERS:{idFromName:x=>x,get:()=>({fetch:(url,opt)=>device.fetch(new Request(url,opt))})}};
 const request=(body,method='PUT')=>worker.fetch(new Request('https://mock.workers.dev/v1/device/'+'c'.repeat(32),{
  method,headers:{Origin:env.APP_ORIGIN,Authorization:'Bearer '+env.PAIRING_KEY},body:body?JSON.stringify(body):undefined
 }),relayEnv).then(r=>r.json());
 return {map,device,request};
}
test('provider 410 quarantines the exact endpoint; restoring in the same local day catches up once and retains future work',async()=>{
 const {device,map,request}=recoveryFixture(),native=globalThis.fetch,priorNow=Date.now;
 const pushes=[],restore={...subscription,endpoint:subscription.endpoint+'-updated'};
 let time=Date.parse('2026-11-30T16:00:30Z');Date.now=()=>time;
 globalThis.fetch=async req=>{
  const payload=decrypt(await req.arrayBuffer());
  pushes.push({kind:payload.kind,endpoint:req.url,ttl:Number(req.headers.get('TTL'))});
  return new Response(null,{status:req.url===subscription.endpoint?410:201});
 };
 const due=Date.parse('2026-11-30T16:00:00Z'),reportDay='2026-11-30';
 const daily={id:reportDay+'-daily',due,until:due+15*60000};
 const evening={id:reportDay+'-incomplete',due:due+9*3600000,until:due+9*3600000+15*60000};
 const candidate={...daily,recoveryUntil:evening.due};
 const put=(sub,jobs,recovery)=>request({subscription:sub,jobs,recovery,report:true,reportDay});
 try{
  assert.equal((await put(subscription,[daily,evening])).queued,2);
  await device.alarm();
  const failure=(await request(null,'GET')).last;
  assert.equal(failure.http,410);assert.equal(failure.status,'subscription-expired');assert.equal(map.has('plan'),false);assert.notEqual(map.get('subscriptionFailure').endpoint,subscription.endpoint);
  time=due+60*60000;
  const blocked=await put(subscription,[evening],[candidate]);
  assert.equal(blocked.subscriptionExpired,true);assert.equal(blocked.today.daily.alreadySent,false);assert.equal(blocked.queued,0);
  const restored=await put(restore,[evening],[candidate]);
  assert.equal(restored.repairedPreviousSubscription,true);assert.equal(restored.today.daily.catchUp,true);assert.equal(restored.today.incomplete.due,evening.due);
  const expiry=map.get('plan').jobs[0].until;time+=1000;
  assert.equal((await put(restore,[evening],[candidate])).today.daily.catchUp,true);
  assert.equal(map.get('plan').jobs[0].until,expiry); // Resuming again cannot extend the catch-up window.
  await put(subscription,[evening],[candidate]); // Older tab may still try the rejected endpoint.
  assert.equal(map.get('plan').subscription.endpoint,restore.endpoint);
  await device.alarm();
  const next=await put(restore,[evening],[candidate]);
  assert.equal(next.last.status,'accepted');assert.equal(next.last.catchUp,true);assert.equal(next.today.daily.alreadySent,true);assert.equal(next.today.incomplete.queued,true);
  await device.alarm();
  assert.deepEqual(pushes.map(({endpoint,kind})=>[kind,endpoint]),[['daily',subscription.endpoint],['daily',restore.endpoint]]);
  assert.ok(pushes[1].ttl>0&&pushes[1].ttl<=900);
 }finally{globalThis.fetch=native;Date.now=priorNow;}
});

test('migrates historical 410 only when date, kind, and exact original time match and it was not sent',async()=>{
 const {device,map,request}=recoveryFixture(),native=globalThis.fetch,priorNow=Date.now;
 const now=Date.parse('2026-11-30T17:00:00Z'),due=now-3600000,reportDay='2026-11-30';Date.now=()=>now;
 globalThis.fetch=async()=>new Response(null,{status:201});
 const job={id:reportDay+'-daily',due,until:due+900000,recoveryUntil:now+3600000};
 const last={status:'subscription-expired',http:410,kind:'daily',at:due,due};
 const put=(recovery,day=reportDay)=>request({subscription,jobs:[],recovery,reportDay:day,report:true});
 try{
  map.set('lastDelivery',last);
  assert.equal((await put([{...job,due:due+60000}])).queued,0); // time edited or new time zone
  assert.equal((await put([{...job,id:'2026-11-29-daily'}])).queued,0);
  assert.equal((await put([{...job,recoveryUntil:now}])).queued,0);
  assert.equal((await put([{...job,id:reportDay+'-incomplete'}])).queued,0);
  assert.equal((await put([])).queued,0);
  assert.equal((await put([job])).today.daily.catchUp,true);
  await device.alarm();
  assert.equal((await put([job])).today.daily.alreadySent,true);
  assert.equal((await put([job])).queued,0);
 }finally{globalThis.fetch=native;Date.now=priorNow;}
});

test('ordinary sync replaces the provider-rejected browser endpoint without dropping pairing',async()=>{
 const {CONFIG_KEY,reconcile,statusMessage}=await import('../assets/push-reminders.mjs');
 const globals=new Map(),calls=[];
 function mock(key,value){globals.set(key,Object.getOwnPropertyDescriptor(globalThis,key));Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});}
 const id='f'.repeat(32),key='f'.repeat(64),config={id,key,url:'https://example.workers.dev',publicKey:env.VAPID_PUBLIC_KEY};
 const map=new Map([[CONFIG_KEY,JSON.stringify(config)]]);
 const scope='https://shieldss.github.io/30-Days-Of/';
 const state={settings:{...settings,dailyTime:'11:00'},challenges:[{...active,startDate:'2026-11-30',startingDay:1}]};
 const OriginalDate=Date;
 const now=new Date(2026,10,30,12);
 class FixedDate extends OriginalDate{constructor(...args){super(...(args.length?args:[+now]));}static now(){return +now;}}
 let unsubscribe=0,subscribe=0;
 const mkSub=path=>({toJSON:()=>({...subscription,endpoint:subscription.endpoint+'/'+path}),unsubscribe:async()=>{unsubscribe++;current=null;return true;}});
 let current=mkSub('expired');
 mock('Date',FixedDate);
 mock('localStorage',{getItem:k=>map.get(k),setItem:(k,v)=>map.set(k,v)});
 mock('location',{href:scope+'#settings'});
 mock('PushManager',class{});mock('isSecureContext',true);mock('Notification',{permission:'granted'});
 mock('navigator',{onLine:true,serviceWorker:{getRegistration:async url=>{
  assert.equal(url,scope);
  return {scope,active:{},pushManager:{getSubscription:async()=>current,subscribe:async()=>{
   subscribe++;return current=mkSub('repaired');
  }}};
 }}});
 mock('fetch',async(url,opt)=>{
  assert.equal(url,config.url+'/v1/device/'+id);assert.equal(opt.headers.Authorization,'Bearer '+key);
  const raw=JSON.parse(opt.body);calls.push(raw);
  assert.equal(raw.recovery[0].id,'2026-11-30-daily');
  if(raw.subscription.endpoint.endsWith('/expired'))return Response.json({queued:0,next:null,subscriptionExpired:true,serverTime:+now});
  return Response.json({queued:raw.jobs.length+1,next:{kind:'daily',due:raw.recovery[0].due,catchUp:true},alarm:+now,serverTime:+now});
 });
 try{
  await reconcile(()=>state); // Same no-force path called on open/visibility change.
  assert.equal(unsubscribe,1);assert.equal(subscribe,1);assert.equal(calls.length,2);
  assert.equal(JSON.parse(map.get(CONFIG_KEY)).id,id);
  assert.match(statusMessage(),/Browser subscription restored/);
  assert.match(statusMessage(),/catch-up due now/);
  await reconcile(()=>state);assert.equal(calls.length,2); // No extra immediate retry.
 }finally{for(const [k,desc] of globals)if(desc)Object.defineProperty(globalThis,k,desc);else delete globalThis[k];}
});
