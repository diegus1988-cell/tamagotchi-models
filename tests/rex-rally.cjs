const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const crypto=require('node:crypto');
const source=fs.readFileSync(require('node:path').join(__dirname,'../src/game.js'),'utf8');
const readRules=s=>s.slice(s.indexOf('/* Rex Rally:'),s.indexOf('\nconst rexRallyUi=')>=0?s.indexOf('\nconst rexRallyUi='):s.indexOf('/* Same-country public lobby.'));
assert(source.includes('id="rexRallyTitle"'));
assert(source.includes("$('#openRexRally')?.addEventListener('click',rexRallyUi.open)"));
const code=vm.createContext({crypto});
vm.runInContext(readRules(source)+'; this.r={rexRallyCourse,rexRallyPoint,rexRallyStart,rexRallyStep}',code);
const {rexRallyCourse, rexRallyPoint, rexRallyStart, rexRallyStep}=code.r;
assert(rexRallyCourse.total>1100);
assert.deepEqual(rexRallyPoint(0),rexRallyPoint(rexRallyCourse.total));
let elapsed=20;const p=rexRallyStart(0);
for(;elapsed<47000&&!p.finish;elapsed+=20)rexRallyStep(p,.02,elapsed);
assert(p.finish>12000&&p.finish<47000);
const left=rexRallyStart(),right=rexRallyStart();
left.turn=-1;right.turn=1;rexRallyStep(left,.02,20);rexRallyStep(right,.02,20);
assert(left.lane<right.lane);
const [wetPos,wetLane]=rexRallyCourse.puddles[0];
const wet={...rexRallyStart(),s:wetPos*rexRallyCourse.total+1,lane:wetLane,speed:110};
rexRallyStep(wet,.02,20);assert(wet.speed<110);
const [at,lane]=rexRallyCourse.ramps[0];
const boosted={...rexRallyStart(),s:at*rexRallyCourse.total+1,lane,speed:110};
rexRallyStep(boosted,.02,20);assert(boosted.speed>110&&boosted.boost>0);
if(process.argv[2]){
 const worker=fs.readFileSync(process.argv[2],'utf8');
 assert.equal(readRules(source).trim(),readRules(worker).trim());
 const server=worker.slice(worker.indexOf('/* Same-country public lobby.'),worker.indexOf('export class PetLiveRoom{'));
 vm.runInContext(server+';this.handle=rexRallySocket;',code);
 const peers=new Map(),reports=new Map(),room={};
 code.dinoSocketPeer=(r,uid)=>peers.get(uid);code.dinoGameSend=(ws,msg)=>{if(ws&&!reports.get(ws)?.done)reports.set(ws,msg);};
 for(let i=1;i<=5;i++){const ws={i};peers.set(i,{ws,p:{uid:i,countryWorld:true,_id:String(i),name:'Rex'+i}});}
 function packet(i,type,t,extra={}){const {ws,p}=peers.get(i);code.handle(room,ws,p,{type:'rex_rally_'+type,...extra},t);}
 for(let i=1;i<=5;i++)packet(i,'join',10000+i*200);
 assert.equal(room.rexRallyGames.size,2);
 const [first,second]=room.rexRallyGames.values();
 assert.equal(first.players.size,4);assert.equal(second.players.size,1);
 assert.equal(new Set([...first.players.values()].map(x=>x.lane)).size,4);
 for(let t=11100;t<54000&&!reports.get(peers.get(1).ws)?.done;t+=150){
  for(let i=1;i<=4;i++)packet(i,'input',t,{turn:0,finish:1,s:999999});
 }
 const result=reports.get(peers.get(1).ws);
 assert(result.done&&result.players.every(p=>p.finish>12000&&p.s===rexRallyCourse.total*2));
 assert.deepEqual(result,reports.get(peers.get(4).ws));
 assert(!result.players.some(p=>p.uid===5));
}
console.log('Rex Rally: vuelta, dirección, charcos, rampas, 4 salidas, aislamiento y resultados.');
