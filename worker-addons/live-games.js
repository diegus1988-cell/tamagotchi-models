const DINO_LIVE_GAMES=Object.freeze({
 ball:{label:'Pases de pelota',actions:['pass']},
 jumps:{label:'Saltos por turnos',actions:['jump']},
 rhythm:{label:'Imita el gesto',actions:['paw','jump','turn']},
 rps:{label:'Piedra, papel o tijera',actions:['rock','paper','scissors']},
 tomato:{label:'Broma del tomate',actions:[]},
 tease:{label:'Hacer muecas',actions:[]}
});
function dinoPeerStage(birth,now=Date.now()){
 const raw=String(birth||''),iso=/^\d{4}-\d{2}-\d{2} \d/.test(raw)?raw.replace(' ','T')+'Z':raw;
 const n=Date.parse(iso),age=Number.isFinite(n)?Math.floor(Math.max(0,now-n)/86400000):0;
 return age<3?'Bebé':age<10?'Joven':age<35?'Adulto':'Anciano';
}
function publicDinoPeer(p){return {uid:p.uid,friendId:p.friendId,name:p.name,species:p.species,sex:p.sex,color:p.color,stage:p.stage,x:p.x,y:p.y,facing:p.facing,state:p.state,crouching:p.crouching,canWhisper:dinoWhisperZone(p,Date.now())!==null};}
function dinoSocketPeer(room,uid){
 for(const ws of room.ctx.getWebSockets()){
  try{const p=ws.deserializeAttachment();if(p?.uid===uid)return {ws,p};}catch(_){}
 }
 return null;
}
function dinoGameSend(ws,value){try{ws?.send(JSON.stringify(value));}catch(_){}}
function dinoGameMessage(room,game,value){
 for(const uid of game.players)dinoGameSend(dinoSocketPeer(room,uid)?.ws,{...value,id:game.id});
}
function dinoGameView(room,game,notice=''){
 for(const [index,uid] of game.players.entries()){
  const action=DINO_LIVE_GAMES[game.mode].actions;const other=dinoSocketPeer(room,game.players[1-index])?.p.name||'tu amigo';
  const enabled=game.mode==='rps'?!game.picks.has(uid):index===game.turn;
  dinoGameSend(dinoSocketPeer(room,uid)?.ws,{type:'pet_game_state',id:game.id,mode:game.mode,other,stage:game.stage,remainingMs:Math.max(0,game.expires-Date.now()),actions:enabled?action:[],cue:game.mode==='rhythm'?game.cues[game.stage]:null,
    notice:notice||(enabled?'Te toca':'Turno de '+other),score:game.mode==='rps'?[game.scores[index],game.scores[1-index]]:null});
 }
}
function dinoGameOutcome(a,b){
 if(a===b)return 0;
 return ({rock:'scissors',scissors:'paper',paper:'rock'})[a]===b?1:-1;
}
function dinoActiveGames(room,now){
 const list=room.dinoGames??(room.dinoGames=new Map());
 for(const [key,g] of list)if(g.expires<=now||g.players.some(u=>!dinoSocketPeer(room,u))){
  if(g.active)dinoGameMessage(room,g,{type:'pet_game_end',notice:'El juego ha terminado por desconexión o inactividad.'});
  list.delete(key);
 }
 return list;
}
async function dinoHandleGame(room,ws,me,packet){
 const now=Date.now(),list=dinoActiveGames(room,now);
 if(packet.type==='pet_game_invite'){
  const target=dinoSocketPeer(room,String(packet.target||'')),mode=packet.mode;
  if(!Object.hasOwn(DINO_LIVE_GAMES,mode)||!target?.p?._id||!me._id||target.p.uid===me.uid||now-(me.lastGameInvite||0)<12000)return;
  if((mode==='tomato'||mode==='tease')&&me.countryWorld!==true){dinoGameSend(ws,{type:'pet_game_notice',notice:'Las bromas de visita usan la opción de la Tierra.'});return;}
  if(['ball','tomato','tease'].includes(mode)&&me.positionSet&&target.p.positionSet&&Math.abs(me.x-target.p.x)>3.2){
   dinoGameSend(ws,{type:'pet_game_notice',notice:'Acércate un poco más a esa mascota para jugar.'});return;
  }
  me.lastGameInvite=now;ws.serializeAttachment(me);
  const permissions=await room.env.DB.prepare('SELECT allow_invites FROM pet_social_settings WHERE owner_id=?').bind(target.p._id).first();
  if(permissions?.allow_invites===0){dinoGameSend(ws,{type:'pet_game_notice',notice:'Esa mascota no acepta invitaciones.'});return;}
  if(list.size>=60||[...list.values()].some(g=>g.players.includes(me.uid)||g.players.includes(target.p.uid))){
   dinoGameSend(ws,{type:'pet_game_notice',notice:'Hay una invitación o un juego pendiente.'});return;
  }
  const game={id:crypto.randomUUID(),mode,players:[me.uid,target.p.uid],owners:[me._id,target.p._id],active:false,expires:now+30000,stage:0,turn:0,picks:new Map(),scores:[0,0],cues:['paw','jump','turn','jump']};
  list.set(game.id,game);
  dinoGameSend(target.ws,{type:'pet_game_invitation',id:game.id,mode,from:me.name});
  dinoGameSend(ws,{type:'pet_game_notice',notice:'Invitación enviada a '+target.p.name+'.'});
  return;
 }
 const g=list.get(packet.id),index=g?.players.indexOf(me.uid)??-1;
 if(!g){if(dinoSocialCallId(packet.id))dinoGameSend(ws,{type:'pet_game_end',id:packet.id,notice:'Esa partida ya ha terminado. Puedes enviar otra invitación.'});return;}
 if(index<0)return;
 if(packet.type==='pet_game_cancel'){list.delete(g.id);dinoGameMessage(room,g,{type:'pet_game_end',notice:'La invitación o el juego se ha cerrado.'});return;}
 if(packet.type==='pet_game_answer'&&!g.active&&index===1){
  if(packet.accept!==true){list.delete(g.id);dinoGameMessage(room,g,{type:'pet_game_end',notice:'La invitación no se aceptó.'});return;}
  if(g.mode==='tomato'||g.mode==='tease'){
   list.delete(g.id);
   dinoGameMessage(room,g,{type:'pet_game_effect',mode:g.mode,from:g.players[0],to:g.players[1],action:g.mode});
   dinoGameMessage(room,g,{type:'pet_game_end',notice:'¡Broma entre amigos, aceptada por los dos!'});
   return;
  }
  g.active=true;g.expires=now+80000;dinoGameView(room,g);return;
 }
 if(packet.type!=='pet_game_move'||!g.active||packet.stage!==g.stage||!DINO_LIVE_GAMES[g.mode].actions.includes(packet.action)||g.mode!=='rps'&&now-(g.lastActionAt||0)<350)return;
 if(g.mode==='rps'){
  if(g.picks.has(me.uid))return;
  g.picks.set(me.uid,packet.action);g.lastActionAt=now;
  if(g.picks.size<2){dinoGameView(room,g);return;}
  const choices=g.players.map(p=>g.picks.get(p)),outcome=dinoGameOutcome(...choices);
  if(outcome!==0)g.scores[outcome>0?0:1]++;
  g.picks.clear();g.stage++;
  dinoGameMessage(room,g,{type:'pet_game_effect',mode:g.mode,from:g.players[0],to:g.players[1],action:g.mode,choices});
  if(g.stage<3){dinoGameView(room,g,'Ronda '+g.stage+' de 3 resuelta.');return;}
 }else{
  if(index!==g.turn)return;
  if(g.mode==='rhythm'&&packet.action!==g.cues[g.stage]){dinoGameSend(ws,{type:'pet_game_notice',notice:'Ese no era el gesto. ¡Prueba de nuevo!'});return;}
  g.lastActionAt=now;g.stage++;g.turn=1-index;
  dinoGameMessage(room,g,{type:'pet_game_effect',mode:g.mode,from:me.uid,to:g.players[1-index],action:packet.action});
  if(g.stage<4){dinoGameView(room,g);return;}
 }
 list.delete(g.id);
 let earned=false;
 try{earned=await dinoAwardGame(room.env.DB,g,g.owners,now);}catch(e){console.warn('dino_game_reward',String(e));}
 for(const [i,uid] of g.players.entries()){
  const scores=g.scores,notice=g.mode==='rps'?(scores[0]===scores[1]?'¡Empate!':scores[i]>scores[1-i]?'¡Has ganado!':'¡Buena partida!'):'¡Jugasteis en equipo!';
  dinoGameSend(dinoSocketPeer(room,uid)?.ws,{type:'pet_game_end',id:g.id,notice,earned});
 }
}
