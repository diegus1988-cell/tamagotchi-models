import {readFileSync} from 'node:fs';
import {patchSharedRexSave} from '../src/rex-shared-save-worker-patch.js';
if(!process.argv[2])throw Error('Provide backed-up worker.js');
const src=readFileSync(process.argv[2],'utf8');
const start=src.indexOf('const capuSingleV143='),end=src.indexOf('function makePixelPetArt',start);
if(start<0||end<0)throw Error('Unrecognized worker backup');

async function audit(route,apkWritable){
 let stored=null,writes=0;
 const db={batch:async()=>[],prepare(sql){return {bind(...a){return {first:async()=>{
 if(sql.startsWith('SELECT name,sex,color'))return {name:'Rex',sex:'male',color:'#123456'};
 if(sql.startsWith('SELECT rev,body,last_write'))return stored;
 if(sql.startsWith('INSERT INTO capurex_shared_save_v1')){if(stored)return null;stored={rev:1,body:a[2],last_write:a[3]};writes++;return {rev:1};}
 if(sql.startsWith('UPDATE capurex_shared_save_v1')){if(stored.rev!==a[5])return null;stored={rev:stored.rev+1,body:a[0],last_write:a[1]};writes++;return {rev:stored.rev};}
 throw Error('Unexpected SQL');
 }}}}}};
 const env={DB:db,CAPUREX_SYNC_PILOT:'on',CAPUREX_SINGLE_SAVE_PILOT:'on',CAPUREX_WEB_WRITE:'on',CAPUREX_WEB_PAIR_OWNER:'123'};
 const locals={now:1000000,origin:'https://test.invalid',validateMiniApp:async()=>({bot:'capurex',user:{id:123}}),validateBrowser:async()=> '123'};
 const base={version:18,name:'Rex',sex:'macho',color:'#123456',bornAt:1,savedAt:10,meters:{hunger:50,thirst:50,clean:50,energy:50,happiness:50}};
 const make=(rev,num,value,telegram=true,origin='https://test.invalid')=>({url:'https://test.invalid/save?part=game',method:'POST',headers:{get(k){return ({origin,'content-type':'application/json','x-telegram-init-data':telegram?'test':''})[k]??null}},body:{getReader(){let done=false;return {async read(){if(done)return {done:true};done=true;return {done:false,value:Uint8Array.from(JSON.stringify({rev,writeId:'00000000-0000-0000-0000-'+String(num).padStart(12,'0'),value}),c=>c.charCodeAt(0))}},cancel:async()=>{}}}}});
 const send=async(...args)=>route(make(...args),env,locals);
 const out={};
 let x=await send(0,1,{...base,rexPalette:{skin:base.color,crest:'#ff0000',belly:'#ffff00',eyes:'#0000ff',spots:'#ffffff'}});out.firstSave=x.status===200&&stored?.rev===1&&JSON.parse(stored.body).rexPalette.crest==='#ff0000';
 if(!apkWritable){x=await send(1,2,{...base,savedAt:20},false);out.readOnlyApkProtected=x.status===403&&writes===1;}
 x=await send(1,2,{...base,savedAt:20},!apkWritable);out.legacyPreserves=x.status===200&&JSON.parse(stored.body).rexPalette.belly==='#ffff00';
 x=await send(1,2,{...base,savedAt:20},!apkWritable);out.duplicate=x.status===200&&x.body.duplicate===true&&writes===2;
 x=await send(1,3,{...base,savedAt:30});out.staleRejected=x.status===409&&writes===2;
 x=await send(2,4,{...base,savedAt:30,rexPalette:{eyes:'bad'}});out.invalidRejected=x.status===422&&writes===2;
 x=await send(2,5,{...base,savedAt:30,rexPalette:{skin:base.color,eyes:'#abcdef'}});out.explicitReset=x.status===200&&JSON.parse(stored.body).rexPalette.eyes==='#abcdef'&&!('belly' in JSON.parse(stored.body).rexPalette);
 x=await send(3,6,{...base,savedAt:40},true,'https://evil.invalid');out.originRejected=x.status===403&&writes===3;
 x=await route({url:'https://test.invalid/save?part=game',method:'GET',headers:{get:k=>null}},env,locals);out.apkReadBack=x.status===200&&x.body.value.rexPalette.eyes==='#abcdef';
 return out;
}
const fn=new Function('Response','URL','TextDecoder',patchSharedRexSave(src.slice(start,end))+"\nreturn [capuSingleV143,capuSharedV143];");
const routes=fn({json:(body,o)=>({body,status:o.status})},URL,TextDecoder);
const reports=await Promise.all([audit(routes[0],true),audit(routes[1],false)]);
console.log(JSON.stringify(reports,null,2));
if(reports.some(r=>Object.values(r).some(x=>!x)))process.exitCode=1;
