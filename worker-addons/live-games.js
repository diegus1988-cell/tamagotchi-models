const DINO_LIVE_GAMES=Object.freeze({
 ball:{label:'Pases de pelota',actions:['pass']},
 fossils:{label:'Excavación en pareja',actions:Array.from({length:6},(_,i)=>'brush-'+i)},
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
function dinoFossilAtSite(p,now){
 return p?.countryWorld===true&&dinoWhisperZone(p,now)==='canyon'&&p.x*140>=9330&&p.x*140<=9760;
}
function makeDinoCoopFossils(){
 const pieces=['concha','helecho','huella',null,null,null];
 for(let i=pieces.length-1;i>0;i--){const j=Math.floor(Math.random()*(i+1));[pieces[i],pieces[j]]=[pieces[j],pieces[i]];}
 return pieces.map(kind=>({kind,brushed:0}));
}
function dinoCoopFossilView(game){
 return game.tiles.map(t=>({brushed:t.brushed,kind:t.brushed===2?t.kind:null}));
}
function dinoBrushCoopFossil(room,list,g,index,action,now){
 if(index!==g.turn)return;
 const tile=g.tiles[Number(action.slice(6))];if(!tile||tile.brushed>=2)return;
 tile.brushed++;g.lastActionAt=now;g.stage++;g.turn=1-index;
 const found=g.tiles.filter(t=>t.kind&&t.brushed===2).length;
 if(found===3){
  list.delete(g.id);
  dinoGameMessage(room,g,{type:'pet_game_end',mode:'fossils',completed:true,tiles:dinoCoopFossilView(g),notice:'¡Encontrasteis los tres fósiles juntos!'});
  return;
 }
 dinoGameView(room,g);
}
function dinoGameView(room,game,notice=''){
 for(const [index,uid] of game.players.entries()){
  const action=DINO_LIVE_GAMES[game.mode].actions.filter((_,i)=>game.mode!=='fossils'||game.tiles[i].brushed<2);const other=dinoSocketPeer(room,game.players[1-index])?.p.name||'tu amigo';
  const enabled=game.mode==='rps'?!game.picks.has(uid):index===game.turn;
  dinoGameSend(dinoSocketPeer(room,uid)?.ws,{type:'pet_game_state',id:game.id,mode:game.mode,other,otherUid:game.players[1-index],suggested:game.mode==='fossils'&&index===1,stage:game.stage,remainingMs:Math.max(0,game.expires-Date.now()),actions:enabled?action:[],cue:game.mode==='rhythm'?game.cues[game.stage]:null,
    ...(game.mode==='fossils'?{tiles:dinoCoopFossilView(game),otherUid:game.players[1-index]}:{}),notice:notice||(game.mode==='ball'?(enabled?'⚽ Te llegó la pelota. Devuélvela si quieres.':'⚽ Pelota lanzada. Esperando el pase de '+other+'.'):(enabled?'Te toca':'Turno de '+other)),score:game.mode==='rps'?[game.scores[index],game.scores[1-index]]:null});
 }
}
function dinoGameOutcome(a,b){
 if(a===b)return 0;
 return ({rock:'scissors',scissors:'paper',paper:'rock'})[a]===b?1:-1;
}
function dinoActiveGames(room,now){
 const list=room.dinoGames??(room.dinoGames=new Map());
 for(const [key,g] of list)if(g.expires<=now||g.players.some(u=>!dinoSocketPeer(room,u))){
  if(g.active)dinoGameMessage(room,g,{type:'pet_game_end',notice:g.mode==='ball'&&g.stage===1?'':'El juego ha terminado por desconexión o inactividad.'});
  else if(g.mode==='fossils')dinoGameMessage(room,g,{type:'pet_game_end',notice:'La invitación a excavar ya no está disponible.'});
  list.delete(key);
 }
 return list;
}
function dinoSharedPlayNear(a,b,mode,now){
 if(mode==='fossils')return dinoFossilAtSite(a,now)&&dinoFossilAtSite(b,now);
 return !!dinoWhisperZone(a,now)&&!!dinoWhisperZone(b,now)&&Math.abs(a.x-b.x)<=3.2;
}
function dinoEndIfPlayersWalkAway(room,me,now=Date.now()){
 const list=room.dinoGames;if(!list?.size)return;
 for(const [id,g] of list){
  if(!g.active||!g.players.includes(me.uid))continue;
  const [a,b]=g.players.map(uid=>dinoSocketPeer(room,uid)?.p);
  if(dinoSharedPlayNear(a,b,g.mode,now))continue;
  list.delete(id);
  dinoGameMessage(room,g,{type:'pet_game_end',notice:'El juego terminó al separaros. Podéis volver a jugar cuando estéis cerca.'});
 }
}
async function dinoHandleGame(room,ws,me,packet){
 const now=Date.now(),list=dinoActiveGames(room,now);
 if(packet.type==='pet_game_invite'){
  const target=dinoSocketPeer(room,String(packet.target||'')),mode=packet.mode;
  if(!Object.hasOwn(DINO_LIVE_GAMES,mode)||!me._id)return;
  if(!target?.p?._id||target.p.uid===me.uid){dinoGameSend(ws,{type:'pet_game_notice',notice:'Esa mascota ya no está en esta sala.'});return;}
  if(now-(me.lastGameInvite||0)<12000){dinoGameSend(ws,{type:'pet_game_notice',notice:'Espera unos segundos antes de enviar otra invitación.'});return;}
  if((mode==='tomato'||mode==='tease')&&(me.homeInside!==false||target.p.homeInside!==false)){dinoGameSend(ws,{type:'pet_game_notice',notice:'Salid los dos al camino para jugar.'});return;}
  if(mode==='fossils'&&(!dinoFossilAtSite(me,now)||!dinoFossilAtSite(target.p,now))){
   dinoGameSend(ws,{type:'pet_game_notice',notice:'Las dos mascotas tienen que estar en la excavación del Cañón Rojo.'});return;
  }
  if((mode==='tomato'||mode==='tease')&&me.countryWorld!==true){dinoGameSend(ws,{type:'pet_game_notice',notice:'Las bromas de visita usan la opción de la Tierra.'});return;}
  if(['ball','tomato','tease'].includes(mode)&&me.positionSet&&target.p.positionSet&&Math.abs(me.x-target.p.x)>3.2){
   dinoGameSend(ws,{type:'pet_game_notice',notice:'Acércate un poco más a esa mascota para jugar.'});return;
  }
  if(mode==='tomato'||mode==='tease'){
   if(!await dinoPlotCanPrank(room.env.DB,target.p._id)){dinoGameSend(ws,{type:'pet_game_notice',notice:'Esa mascota tiene las bromas desactivadas.'});return;}
   const a=dinoSocketPeer(room,me.uid),b=dinoSocketPeer(room,target.p.uid),tick=Date.now();
   if(a?.ws!==ws||b?.ws!==target.ws||a.p.countryWorld!==true||b.p.countryWorld!==true||!dinoWhisperZone(a.p,tick)||!dinoWhisperZone(b.p,tick)||Math.abs(a.p.x-b.p.x)>3.2){
    dinoGameSend(ws,{type:'pet_game_notice',notice:'Acércate un poco más a esa mascota en el camino.'});return;
   }
   if(tick-(b.p.lastReceivedPrank||0)<4000){dinoGameSend(ws,{type:'pet_game_notice',notice:'Dale un respiro a esa mascota antes de otra broma.'});return;}
   if(tick-(a.p.lastGameInvite||0)<12000){dinoGameSend(ws,{type:'pet_game_notice',notice:'Espera unos segundos antes de otra broma.'});return;}
   ws.serializeAttachment({...a.p,lastGameInvite:tick});b.ws.serializeAttachment({...b.p,lastReceivedPrank:tick});
   const effect={type:'pet_game_effect',mode,from:a.p.uid,to:b.p.uid,action:mode};
   dinoGameSend(ws,effect);dinoGameSend(b.ws,effect);
   return;
  }
  if(!dinoSharedPlayNear(me,target.p,mode,now)){dinoGameSend(ws,{type:'pet_game_notice',notice:'Acércate a '+target.p.name+' para jugar. Puedes usar «Ir con esta mascota».'});return;}
  me.lastGameInvite=now;ws.serializeAttachment(me);
  const permissions=await room.env.DB.prepare('SELECT allow_invites FROM pet_social_settings WHERE owner_id=?').bind(target.p._id).first();
  if(permissions?.allow_invites===0){dinoGameSend(ws,{type:'pet_game_notice',notice:'Esa mascota no acepta invitaciones.'});return;}
  const current=dinoSocketPeer(room,me.uid),peer=dinoSocketPeer(room,target.p.uid),tick=Date.now();
  if(current?.ws!==ws||peer?.ws!==target.ws||!dinoSharedPlayNear(current.p,peer.p,mode,tick)){dinoGameSend(ws,{type:'pet_game_notice',notice:'La otra mascota se ha alejado.'});return;}
  if(list.size>=60||[...list.values()].some(g=>g.players.includes(me.uid)||g.players.includes(target.p.uid))){
   dinoGameSend(ws,{type:'pet_game_notice',notice:'Ya hay un juego en curso. Podéis cerrarlo o alejaros para jugar a otra cosa.'});return;
  }
  const game={id:crypto.randomUUID(),mode,players:[me.uid,target.p.uid],owners:[me._id,target.p._id],active:true,expires:tick+(mode==='fossils'?120000:22000),stage:0,turn:0,picks:new Map(),scores:[0,0],cues:['paw','jump','turn','jump']};
  list.set(game.id,game);
  if(mode==='fossils')game.tiles=makeDinoCoopFossils();
  if(mode==='ball'){game.stage=1;game.turn=1;game.lastActionAt=tick;}
  dinoGameView(room,game);
  if(mode==='ball')dinoGameMessage(room,game,{type:'pet_game_effect',mode,from:me.uid,to:target.p.uid,action:'pass'});
  return;
 }
 const g=list.get(packet.id),index=g?.players.indexOf(me.uid)??-1;
 if(!g){if(dinoSocialCallId(packet.id))dinoGameSend(ws,{type:'pet_game_end',id:packet.id,notice:'Esa partida ya ha terminado. Puedes enviar otra invitación.'});return;}
 if(index<0)return;
 if(packet.type==='pet_game_cancel'){list.delete(g.id);dinoGameMessage(room,g,{type:'pet_game_end',notice:g.mode==='fossils'&&!g.active?'La invitación a excavar se canceló.':'La invitación o el juego se ha cerrado.'});return;}
 if(packet.type==='pet_game_answer'&&!g.active&&index===1){
  if(packet.accept!==true){list.delete(g.id);dinoGameMessage(room,g,{type:'pet_game_end',notice:'La invitación no se aceptó.'});return;}
  if(g.mode==='tomato'||g.mode==='tease'){
   list.delete(g.id);
   dinoGameMessage(room,g,{type:'pet_game_effect',mode:g.mode,from:g.players[0],to:g.players[1],action:g.mode});
   dinoGameMessage(room,g,{type:'pet_game_end',notice:'¡Broma entre amigos, aceptada por los dos!'});
   return;
  }
  if(g.mode==='fossils'){
   if(!g.players.every(uid=>dinoFossilAtSite(dinoSocketPeer(room,uid)?.p,now))){
    list.delete(g.id);dinoGameMessage(room,g,{type:'pet_game_end',notice:'Las dos mascotas deben estar en la excavación.'});return;
   }
   g.tiles=makeDinoCoopFossils();
  }
  g.active=true;g.expires=now+(g.mode==='fossils'?120000:80000);dinoGameView(room,g);return;
 }
 if(packet.type!=='pet_game_move'||!g.active||packet.stage!==g.stage||!DINO_LIVE_GAMES[g.mode].actions.includes(packet.action)||g.mode!=='rps'&&g.mode!=='ball'&&now-(g.lastActionAt||0)<350)return;
 const [a,b]=g.players.map(uid=>dinoSocketPeer(room,uid)?.p);
 if(!dinoSharedPlayNear(a,b,g.mode,now)){dinoEndIfPlayersWalkAway(room,me,now);return;}
 g.expires=now+(g.mode==='fossils'?120000:30000);
 if(g.mode==='fossils'){
  if(!g.players.every(uid=>dinoFossilAtSite(dinoSocketPeer(room,uid)?.p,now))){
   list.delete(g.id);dinoGameMessage(room,g,{type:'pet_game_end',notice:'La excavación se cerró porque una mascota ya no está en el lugar.'});return;
  }
  dinoBrushCoopFossil(room,list,g,index,packet.action,now);return;
 }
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
