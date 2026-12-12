'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {resolve}=require('node:path');
const {DatabaseSync}=require('node:sqlite');

const source=readFileSync(resolve(__dirname,'../worker-addons/plot-notices.js'),'utf8');
const load=new Function('fetch','Date','dinoPlotSchema','dinoPlotPassValid',source+
 ';return {plotRecordArrival,plotNoticesSet,plotSendOwnerNotice,plotDrainOwnerNotices,plotNoticeResult};');
function setup(){
 const sqlite=new DatabaseSync(':memory:');
 sqlite.exec("CREATE TABLE pets(telegram_id TEXT PRIMARY KEY,name TEXT,birth_at NUMERIC); INSERT INTO pets VALUES('actor','Rex',1);");
 const db={
  prepare(sql){
   // D1 binds explicit numbered SQL placeholders positionally.
   const stmt=()=>sqlite.prepare(sql);
   function bound(args){return {
    first:async()=>stmt().get(...args),
    all:async()=>({results:stmt().all(...args)}),
    run:async()=>({meta:{changes:Number(stmt().run(...args).changes)}})
   };}
   return {...bound([]),bind:(...args)=>bound(args)};
  },
  async batch(statements){
   sqlite.exec('BEGIN');try{for(const sql of statements)await sql.run();sqlite.exec('COMMIT');}
   catch(e){sqlite.exec('ROLLBACK');throw e;}
  }
 };
 const env={BOT_TOKEN:'fake-test-token',DB:db}, calls=[], out=[];
 let now=Date.now(), valid=true;
 class TestDate extends Date{static now(){return now;}}
 const send=async(url,request)=>{
  assert.match(url,/\/botfake-test-token\/sendMessage$/);
  calls.push(JSON.parse(request.body));
  const result=out.shift();
  if(result instanceof Error)throw result;
  return result??Response.json({ok:true});
 };
 const worker=load(send,TestDate,async()=>{},async()=>valid);
 const row=()=>sqlite.prepare('SELECT * FROM pet_plot_notice_outbox').get();
 const counts=()=>sqlite.prepare('SELECT COUNT(*) AS n FROM pet_plot_notice_claims').get().n;
 return {env,worker,row,counts,calls,out,clock:ms=>{now+=ms;},invalidate:()=>{valid=false;},close:()=>sqlite.close()};
}
async function allow(f){
 await f.worker.plotNoticesSet(f.env.DB,'owner',true);
 await f.worker.plotRecordArrival(f.env.DB,'actor','owner','entry');
}
function notify(f,key='event'){return f.worker.plotSendOwnerNotice(f.env,'actor','owner','entry','note',key,'Nota de prueba');}
function telegramError(code,parameters){return Response.json({ok:false,error_code:code,parameters},{status:code});}
test('real SQLite: opt-in + prior arrival, concurrent request dedupe, and immediately accepted notices',async t=>{
 const f=setup();t.after(f.close);
 await notify(f);assert.equal(f.calls.length,0);
 await f.worker.plotNoticesSet(f.env.DB,'owner',true);
 await notify(f);assert.equal(f.calls.length,0);
 await allow(f);
 await Promise.all([notify(f),notify(f),notify(f)]);
 assert.equal(f.calls.length,1);assert.equal(f.counts(),1);assert.equal(f.row(),undefined);
 assert.deepEqual(f.calls[0],{chat_id:'owner',text:'🏡 Rex te ha dejado una nota.\n\nNota de prueba',link_preview_options:{is_disabled:true}});
});
test('Bot API 429 sets a durable retry and pauses other notices even across cron',async t=>{
 const f=setup();t.after(f.close);await allow(f);
 f.out.push(telegramError(429,{retry_after:70}));
 await notify(f);assert.equal(f.calls.length,1);assert.equal(f.row().state,'queued');assert.equal(f.row().attempt,1);
 await notify(f,'other');assert.equal(f.calls.length,1);
 f.clock(69000);await f.worker.plotDrainOwnerNotices(f.env);assert.equal(f.calls.length,1);
 f.clock(1000);await f.worker.plotDrainOwnerNotices(f.env);assert.equal(f.calls.length,3);assert.equal(f.row(),undefined);
});
test('intentional ambiguity: timeouts, bare HTTP 5xx, permanent 403 never retry',async t=>{
 const f=setup();t.after(f.close);await allow(f);
 for(const [i,result] of [new Error('timeout after sending'),new Response('<html>',{status:503}),telegramError(403)].entries()){
  f.out.push(result);await notify(f,'event-'+i);assert.equal(f.row(),undefined);
 }
 f.clock(100000);await f.worker.plotDrainOwnerNotices(f.env);
 assert.equal(f.calls.length,3);assert.equal(f.counts(),3);
});
test('confirmed 503 retries are bounded, wiped on opt-out, and gated by live permission',async t=>{
 const f=setup();t.after(f.close);await allow(f);
 f.out.push(...Array.from({length:4},()=>telegramError(503)));
 await notify(f);for(const delay of [60000,120000,240000]){f.clock(delay);await f.worker.plotDrainOwnerNotices(f.env);}
 assert.equal(f.calls.length,4);assert.equal(f.row(),undefined);
 f.out.push(telegramError(503));await notify(f,'second');
 assert.ok(f.row());await f.worker.plotNoticesSet(f.env.DB,'owner',false);assert.equal(f.row(),undefined);
 f.clock(60_000);await f.worker.plotDrainOwnerNotices(f.env);assert.equal(f.calls.length,5);
 await allow(f);f.out.push(telegramError(503));await notify(f,'third');assert.ok(f.row());
 f.invalidate();f.clock(60_000);await f.worker.plotDrainOwnerNotices(f.env);
 assert.equal(f.calls.length,6);assert.equal(f.row(),undefined);
});
test('notice expires instead of sending after two hours',async t=>{
 const f=setup();t.after(f.close);await allow(f);
 f.out.push(telegramError(503));await notify(f);
 f.clock(2*3600000);await f.worker.plotDrainOwnerNotices(f.env);
 assert.equal(f.calls.length,1);assert.equal(f.row(),undefined);
});
