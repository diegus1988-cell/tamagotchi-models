/* A free meeting place inside each existing country world, not a private plot. */
const DINO_PLAZA_LANDINGS=Object.freeze([3550,3150,3790,3290,3670,3390].map(x=>x/140));
function dinoChoosePlazaLanding(existing){
 const recent=existing.filter(Number.isFinite);
 let best=DINO_PLAZA_LANDINGS[0],distance=-1;
 for(const x of DINO_PLAZA_LANDINGS){
  const gap=recent.reduce((closest,p)=>Math.min(closest,Math.abs(p-x)),Infinity);
  if(gap>distance){best=x;distance=gap;}
 }
 return best;
}
function dinoEnterCountryPlaza(room,ws,peer,packet,now=Date.now()){
 const id=packet?.id;
 if(!dinoSocialCallId(id)||!peer?._id||peer.countryWorld!==true||!dinomundoIsCountryRoom(peer.worldName))return;
 const current=dinoSocketPeer(room,peer.uid);
 if(current?.ws!==ws)return;
 const me=current.p;
 const response=body=>dinoGameSend(ws,{type:'country_plaza_arrival',id,...body});
 if(now-(me.lastPlazaArrival||0)<2500){response({error:'Espera un momento antes de volver a la plaza.'});return;}
 const occupied=[];
 for(const other of room.ctx.getWebSockets()){
  if(other===ws)continue;
  try{
   const p=other.deserializeAttachment();
   if(p?.countryWorld===true&&p.worldName===me.worldName&&p.positionSet&&p.homeInside===false&&now-p.lastMove<18000&&p.x>=3040/140&&p.x<=3860/140)occupied.push(p.x);
  }catch(_){}
 }
 const x=dinoChoosePlazaLanding(occupied),y=358;
 const updated={...me,x,y,lastMove:now,lastPlazaArrival:now,positionSet:true,homeInside:false,state:'idle',crouching:false};
 try{ws.serializeAttachment(updated);}catch(_){return;}
 response({x});
 room.broadcast({type:'move',uid:me.uid,name:me.name,x,y,facing:!!me.facing,state:'idle',crouching:false,at:now,canWhisper:true},ws);
}
