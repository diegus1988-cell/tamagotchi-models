
'use strict';
const assert=require('node:assert/strict'), vm=require('node:vm'), fs=require('node:fs'),path=require('node:path');
const {DatabaseSync}=require('node:sqlite'),{webcrypto:crypto}=require('node:crypto');
const sql=new DatabaseSync(':memory:');
// Start on existing deployment's CHECK and exclusively held index, exercising migration.
sql.exec("CREATE TABLE shelter_star_orders(payload TEXT PRIMARY KEY,owner_id TEXT NOT NULL,sku TEXT NOT NULL,stars INTEGER NOT NULL,terms_version TEXT NOT NULL,expires_at INTEGER NOT NULL,state TEXT NOT NULL DEFAULT 'pending',checkout_id TEXT,charge_id TEXT UNIQUE,paid_at INTEGER,refunded_at INTEGER,CHECK(state IN ('pending','checking','paid','refunded'))); CREATE UNIQUE INDEX shelter_star_one_held ON shelter_star_orders(owner_id,sku) WHERE state IN ('checking','paid');");
function prepare(query,args=[]){
 const method=m=>sql.prepare(query)[m](...args);
 return {bind(...v){return prepare(query,v);},first:async()=>method('get'),all:async()=>({results:method('all')}),run:async()=>({meta:method('run')}),_run:()=>({meta:method('run')})};
}
const DB={prepare,async batch(ops){
 sql.exec('BEGIN');
 try{const r=ops.map(op=>op._run());sql.exec('COMMIT');return r;}
 catch(e){sql.exec('ROLLBACK');throw e;}
}};
const env={DB,SHELTER_STARS_ENABLED:'true',WEBHOOK_SECRET:'fixture',BOT_TOKEN:'fixture-mock-only',SHELTER_SUPPORT_USERNAME:'FixtureSupport'};
const base='https://test.invalid';
let now=Date.UTC(2026,11,12,12);
class Clock extends Date{static now(){return now;}}
const calls=[],log=[];
const ctx={Date:Clock,crypto,URL,URLSearchParams,AbortSignal,auth:async raw=>({id:Number(new URLSearchParams(raw).get('id'))}),J:(x,status=200)=>Response.json(x,{status}),console:{warn:x=>log.push(x),error:x=>log.push(x)},
fetch:async(url,opt)=>{
 const body=JSON.parse(opt.body),method=url.split('/').pop();let result;
 calls.push({method,body});
 if(method==='getWebhookInfo')result={url:'https://tamagotchi-3d.lalibertadmovil.workers.dev/telegram/webhook',allowed_updates:['message','pre_checkout_query']};
 else if(method==='getMe')result={username:'FixtureGameBot'};
 else if(method==='createInvoiceLink')result='https://t.me/fixtureInvoice';
 else if(method==='answerPreCheckoutQuery'||method==='sendMessage')result=true;
 else assert.fail('Unexpected Telegram call: '+method);
 return Response.json({ok:true,result});
}};
vm.runInNewContext(fs.readFileSync(path.resolve(__dirname,'../worker-addons/shelter-stars.js'),'utf8'),ctx);
function shop(user=42,sku=null){
 const u=new URL('/api/shelter-shop'+(sku?'/invoice':''),base);
 return ctx.shelterShopRoute(new Request(u,{method:sku?'POST':'GET',headers:{'x-telegram-init-data':'auth_date='+Math.floor(now/1000)+'&id='+user},body:sku?JSON.stringify({id:sku,terms_version:'refugios-v1'}):undefined}),env,u);
}
async function invoice(sku='golden_lanterns',user=42){
 const r=await shop(user,sku);assert.equal(r.status,200);return calls.at(-1).body.payload;
}
const post=(event,token='fixture')=>ctx.shelterStarsWebhook(event,env,new Request(base,{headers:{'x-telegram-bot-api-secret-token':token}}));
async function pc(id,payload,amount=25,user=42){
 const r=await post({pre_checkout_query:{id,from:{id:user},currency:'XTR',total_amount:amount,invoice_payload:payload}});
 assert.equal(r.status,200);return calls.findLast(c=>c.method==='answerPreCheckoutQuery'&&c.body.pre_checkout_query_id===id).body.ok;
}
const actual=(payload,charge,amount=25,user=42,refund=false)=>({message:{chat:{id:user,type:'private'},from:{id:refund?111:user},[refund?'refunded_payment':'successful_payment']:{invoice_payload:payload,telegram_payment_charge_id:charge,currency:'XTR',total_amount:amount}}});
async function item(sku='golden_lanterns',user=42){return (await (await shop(user)).json()).items.find(x=>x.id===sku);}
const order=p=>sql.prepare('SELECT * FROM shelter_star_orders WHERE payload=?').get(p);
const receipt=k=>sql.prepare('SELECT state FROM shelter_star_receipts WHERE charge_id=?').get(k)?.state;
(async()=>{
 const old='sh1_0123456789abcdef0123456789abcdef';
 sql.prepare("INSERT INTO shelter_star_orders VALUES(?,?,?,?,?,?,'checking',?,NULL,NULL,NULL)").run(old,'42','golden_lanterns',25,'refugios-v1',now+600000,'legacy-query');
 assert.equal((await shop(42,'golden_lanterns')).status,409);
 assert.equal(await pc('legacy-query',old),true,'identical timely approved delivery can be replayed');
 now+=40*60000+1;
 const retry=await invoice();
 assert.equal(await pc('legacy-query',old),false,'stale checkout query is not re-approved');
 assert.equal(await pc('wrong-user',retry,25,43),false);
 assert.equal(await pc('wrong-price',retry,26),false);
 assert.equal(await pc('new-approved',retry),true);
 assert.equal((await shop(42,'golden_lanterns')).status,409);
 assert.equal((await post(actual(old,'late-old'),'forged')).status,403);
 assert.equal((await item()).owned,false);
 // A late legitimate charge for expired preapproval can win while replacement checks.
 assert.equal((await post(actual(old,'late-old'))).status,200);
 assert.equal(order(old).state,'paid');
 assert.equal(receipt('late-old'),'fulfilled');
 assert.equal((await pc('new-approved',retry)),false);
 // Replacement already preapproved may also settle. Keep exactly one entitlement
 // and persist the extra payment for human refund review, never issue a blind refund.
 assert.equal((await post(actual(retry,'later-replacement'))).status,200);
 assert.equal((await post(actual(retry,'later-replacement'))).status,200);
 assert.equal(receipt('later-replacement'),'duplicate');
 assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM shelter_star_orders WHERE owner_id='42' AND sku='golden_lanterns' AND state='paid'").get().n,1);
 assert.equal((await item()).refund_review,true);
 assert.equal((await item('golden_lanterns',43)).refund_review,false);
 assert.equal(log.filter(x=>x==='shelter_stars_duplicate_charge_review').length,1);
 // Review remains durable across replay, with the original entitlement intact.
 assert.equal((await post(actual(retry,'later-replacement',25,42,true))).status,200);
 assert.equal(receipt('later-replacement'),'refunded');
 assert.equal((await item()).owned,true);
 assert.equal((await item()).refund_review,false);
 assert.equal((await post(actual(old,'late-old',25,42,true))).status,200);
 assert.equal((await item()).owned,false);
 assert.equal((await post(actual(old,'late-old'))).status,200);
 assert.equal((await item()).owned,false);
 // Authoritative refund ahead of its delivery tombstones that exact charge.
 const crystal=await invoice('crystal_entry');
 assert.equal(await pc('crystal-approval',crystal,50),true);
 assert.equal((await post(actual(crystal,'refunded-before-delivery',50,42,true))).status,200);
 assert.equal((await post(actual(crystal,'refunded-before-delivery',50))).status,200);
 assert.equal((await item('crystal_entry')).owned,false);
 now+=41*60000;
 // Multiple pending invoice URLs are allowed, but only one open checking agreement.
 const p=await invoice('starlight_garland'),q=await invoice('starlight_garland');
 const answers=await Promise.all([pc('race-p',p,75),pc('race-q',q,75)]);
 assert.equal(answers.filter(Boolean).length,1);
 const good=answers[0]?p:q;
 assert.equal((await post(actual(good,'garland-winner',75))).status,200);
 assert.equal((await item('starlight_garland')).owned,true);
 assert.equal(calls.some(c=>c.method==='refundStarPayment'),false);
 console.log('Stars checkout regression passed: legacy migration, released lease, stale reapproval denied, late receipt, duplicate queue, matching refunds, replay and precheckout concurrency. Mock Telegram only.');
})().catch(err=>{console.error(err);process.exitCode=1;});
