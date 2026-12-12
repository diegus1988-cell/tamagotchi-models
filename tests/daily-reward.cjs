
'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const {DatabaseSync}=require('node:sqlite');

const sql=new DatabaseSync(':memory:');
sql.exec("CREATE TABLE pets(telegram_id TEXT PRIMARY KEY,birth_at TEXT); CREATE TABLE pet_wallets(owner_id TEXT PRIMARY KEY,apples INTEGER NOT NULL DEFAULT 0,diamonds INTEGER NOT NULL DEFAULT 0,stars INTEGER NOT NULL DEFAULT 0,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP); INSERT INTO pets VALUES('guest','hatched'),('other','hatched'),('egg',NULL); INSERT INTO pet_wallets(owner_id,apples,diamonds,stars) VALUES('guest',9,2,4);");
function prepare(query,values=[]){
 function run(method){
  const stmt=sql.prepare(query);
  return /\?[1-9]/.test(query)?stmt[method](Object.fromEntries(values.map((v,i)=>[String(i+1),v]))):stmt[method](...values);
 }
 return {bind(...v){return prepare(query,v);},first:async()=>run('get'),run:async()=>({meta:run('run')}),_run:()=>({meta:run('run')})};
}
const DB={prepare,async batch(steps){
 sql.exec('BEGIN');
 try{const results=steps.map(s=>s._run());sql.exec('COMMIT');return results;}
 catch(err){sql.exec('ROLLBACK');throw err;}
}};
const packets=[];
const ws={serializeAttachment(){}};
const room={env:{DB},socket:ws};
let clock=Date.UTC(2026,11,12,12);
class Clock extends Date{static now(){return clock;}}
const ctx={Date:Clock,dinoSocialDb:async()=>{},dinoSocketPeer:r=>({ws:r.socket}),dinoGameSend:(_ws,p)=>packets.push(p),dinoSocialError:(error,status)=>Response.json({error},{status}),dinoSocialJson:Response.json};
const src=fs.readFileSync(path.resolve(__dirname,'../worker-addons/game-daily.js'),'utf8');
vm.runInNewContext(src,ctx,{filename:'game-daily.js'});
while(ctx.dinoDailyTask(clock).kind!=='apples')clock+=86400000;
function peer(id,x,extra={}){return {_id:id,uid:'private-socket',countryWorld:true,homeInside:false,positionSet:true,state:'idle',x:x/140,lastMove:clock,...extra};}
function packet(apple){return {type:'pet_daily_progress',kind:'apples',apple};}
async function send(id,x,data,extra){await ctx.dinoDailySocket(room,ws,peer(id,x,extra),data,clock);return packets.at(-1);}
async function get(id){return (await ctx.dinoDailyRoute({method:'GET'},{DB},id)).json();}
(async()=>{
 assert.equal(ctx.dinoLiveMayAnchorHome(peer('guest',11000),{homeAnchor:true},1600/140,clock),true);
 assert.equal(ctx.dinoLiveMayAnchorHome(peer('guest',11000),{homeAnchor:true},13,clock),false);
 assert.equal(ctx.dinoLiveMayAnchorHome(peer('guest',11000,{countryWorld:false}),{homeAnchor:true},1600/140,clock),false);
 assert.equal(ctx.dinoLiveMayAnchorHome(peer('guest',11000,{lastHomeAnchor:clock-100}),{homeAnchor:true},1600/140,clock),false);
 assert.equal((await get('guest')).wallet.diamonds,2);
 assert.equal((await get('guest')).quest.claimed,false);
 assert.equal((await send('guest',260,packet(260),{countryWorld:false})).counted,false);
 assert.equal((await send('guest',260,packet(260),{homeInside:true})).counted,false);
 assert.equal((await send('guest',260,packet(260),{lastMove:clock-10000})).counted,false);
 assert.equal((await send('guest',1000,packet(260))).counted,false);
 assert.equal((await send('guest',261,packet(261))).counted,false);
 assert.equal((await send('guest',260,{type:'pet_daily_progress',kind:'apples',claimed:true,progress:5,diamonds:500})).counted,false);
 assert.equal((await send('guest',260,packet(260))).counted,true);
 assert.equal((await send('guest',260,packet(260))).counted,false);
 for(const x of [405,550,644]){const state=await send('guest',x,packet(x));assert.equal(state.counted,true);assert.equal(state.newlyCredited,false);}
 assert.equal((await get('other')).quest.progress,0);
 assert.equal((await send('egg',789,packet(789))).counted,false);
 sql.exec("CREATE TEMP TRIGGER fail_wallet BEFORE UPDATE ON pet_wallets WHEN NEW.diamonds>OLD.diamonds BEGIN SELECT RAISE(ABORT,'offline wallet failure'); END");
 assert.equal((await send('guest',789,packet(789))).type,'pet_daily_unavailable');
 assert.equal((await get('guest')).quest.progress,4);
 assert.equal((await get('guest')).wallet.diamonds,2);
 sql.exec('DROP TRIGGER fail_wallet');
 const result=await Promise.all([ctx.dinoDailyRecord(DB,'guest',peer('guest',789),packet(789),clock),ctx.dinoDailyRecord(DB,'guest',peer('guest',789),packet(789),clock)]);
 assert.equal(result.filter(o=>o.newlyCredited).length,1);
 let state=await get('guest');
 assert.equal(state.quest.progress,5);assert.equal(state.quest.claimed,true);
 assert.deepEqual(state.wallet,{apples:9,diamonds:7,stars:4});
 assert.equal((await send('guest',789,packet(789))).newlyCredited,false);
 assert.deepEqual((await get('guest')).wallet,state.wallet);
 clock+=86400000;
 state=await get('guest');assert.equal(state.quest.kind,'greet');assert.equal(state.quest.progress,0);
 const greet=npc=>({type:'pet_daily_progress',kind:'greet',npc});
 assert.equal((await send('guest',425,greet('roco'))).counted,false);
 assert.equal((await send('guest',425,greet('pipo'))).counted,true);
 assert.equal((await send('guest',425,greet('pipo'))).counted,false);
 assert.equal((await send('guest',425,greet('menta'))).newlyCredited,true);
 assert.equal((await get('guest')).wallet.diamonds,12);
 clock+=86400000;
 assert.equal((await get('guest')).quest.kind,'explore');
 const explore={type:'pet_daily_progress',kind:'explore',zone:'forged-zone'};
 assert.equal((await send('guest',300,explore)).counted,true);
 assert.equal((await send('guest',320,explore)).counted,false);
 assert.equal((await send('guest',780,explore)).counted,true);
 assert.equal((await send('guest',2820,explore)).newlyCredited,true);
 assert.equal((await get('guest')).wallet.diamonds,17);
 assert.equal((await ctx.dinoDailyRoute({method:'POST'},{DB},'guest')).status,405);
 console.log('Daily wallet regression passed: authenticated route and socket, all three missions, exact +5 and UTC rollover, idempotency, invalid proof, other players, atomic rollback.');
})().catch(err=>{console.error(err);process.exitCode=1;});
