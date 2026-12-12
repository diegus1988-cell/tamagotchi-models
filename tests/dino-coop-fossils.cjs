const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
let now=50000;
const crypto=require('node:crypto').webcrypto;
const context={Date:{now:()=>now},Math,crypto,console,dinoSocialCallId:()=>true,dinoAwardGame(){throw Error('La excavación no debe entregar premios monetarios');}};
const addons=['private-chat','live-games'].map(x=>fs.readFileSync('worker-addons/'+x+'.js','utf8')).join('\n');
const api=vm.runInNewContext(addons+'\n({dinoHandleGame,dinoCoopFossilView,dinoFossilAtSite})',context);
function make(uid,extra={}){
 let state={uid,_id:uid,name:uid,countryWorld:true,x:68,homeInside:false,positionSet:true,lastMove:now,...extra};
 return {messages:[],send(data){this.messages.push(JSON.parse(data));},deserializeAttachment:()=>state,serializeAttachment(p){state=p;}};
}
function moved(ws,x,inside=false){ws.serializeAttachment({...ws.deserializeAttachment(),x,homeInside:inside,lastMove:now});}
(async()=>{
 const A=make('Rex'),B=make('Luna'),C=make('Cerca',{x:55});
 let permission=1;
 const room={ctx:{getWebSockets:()=>[A,B,C]},env:{DB:{prepare:()=>({bind:()=>({first:async()=>({allow_invites:permission})})})}}};
 const packet=(p,data)=>api.dinoHandleGame(room,p,p.deserializeAttachment(),data);
 await packet(A,{type:'pet_game_invite',target:'Cerca',mode:'fossils'});
 assert.equal(C.messages.length,0);
 permission=0;await packet(A,{type:'pet_game_invite',target:'Luna',mode:'fossils'});assert.equal(B.messages.length,0);
 now+=13000;[A,B,C].forEach(w=>moved(w,w.deserializeAttachment().x));permission=1;
 await packet(A,{type:'pet_game_invite',target:'Luna',mode:'fossils'});
 const first=B.messages.at(-1);assert.equal(first.type,'pet_game_invitation');assert.equal(C.messages.length,0);
 assert.equal(A.messages.at(-1).type,'pet_game_waiting');
 assert.equal(A.messages.at(-1).id,first.id);assert.equal(A.messages.at(-1).other,'Luna');
 assert.ok(A.messages.at(-1).remainingMs>0&&A.messages.at(-1).remainingMs<=30000);
 await packet(A,{type:'pet_game_cancel',id:first.id});
 assert.equal(room.dinoGames.size,0);
 for(const p of [A,B])assert.match(p.messages.at(-1).notice,/se canceló/);
 now+=13000;[A,B].forEach(w=>moved(w,w.deserializeAttachment().x));
 await packet(A,{type:'pet_game_invite',target:'Luna',mode:'fossils'});
 const {id}=B.messages.at(-1);assert.equal(B.messages.at(-1).type,'pet_game_invitation');
 await packet(A,{type:'pet_game_answer',id,accept:true});assert.equal(room.dinoGames.get(id).active,false);
 await packet(B,{type:'pet_game_answer',id,accept:true});
 assert.equal(room.dinoGames.get(id).active,true);
 assert.equal(A.messages.at(-1).actions.length,6);assert.equal(B.messages.at(-1).actions.length,0);
 assert.equal(A.messages.at(-1).tiles.filter(t=>t.kind).length,0);
 const g=room.dinoGames.get(id),advance=()=>{now+=400;moved(A,68);moved(B,68);};
 const act=async(p,i)=>{advance();await packet(p,{type:'pet_game_move',id,stage:g.stage,action:'brush-'+i});};
 await act(B,0);assert.equal(g.stage,0);
 const pieces=g.tiles.map((t,i)=>t.kind?i:-1).filter(i=>i>=0);
 for(const i of pieces){
  await act(A,i);assert.equal(g.tiles[i].brushed,1);
  assert.equal(B.messages.at(-1).tiles[i].kind,null);
  await act(B,i);assert.equal(g.tiles[i].brushed,2);
 }
 for(const p of [A,B]){
  assert.equal(p.messages.at(-1).type,'pet_game_end');
  assert.equal(p.messages.at(-1).completed,true);
  assert.equal(p.messages.at(-1).tiles.filter(t=>t.kind).length,3);
  assert.equal(p.messages.at(-1).earned,undefined);
 }
 assert.equal(room.dinoGames.size,0);assert.equal(C.messages.length,0);
 now+=13000;moved(A,68);moved(B,68);
 await packet(A,{type:'pet_game_invite',target:'Luna',mode:'fossils'});const two=B.messages.at(-1).id;
 moved(B,68,true);await packet(B,{type:'pet_game_answer',id:two,accept:true});
 assert.equal(room.dinoGames.size,0);assert.equal(B.messages.at(-1).completed,undefined);
 console.log('✓ Dos cuentas, consentimiento, ubicación, máscaras, turnos y éxito compartido sin cobros ni mensajes externos.');
})().catch(err=>{console.error(err);process.exitCode=1;});
