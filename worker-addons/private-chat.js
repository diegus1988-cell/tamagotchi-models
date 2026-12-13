function dinoWhisperZone(p,now){
 if(!p||p.countryWorld!==true&&p.plotWorld!==true||p.homeInside!==false||p.positionSet!==true||!Number.isFinite(p.x)||p.x<0||p.x>100||!Number.isFinite(p.lastMove)||now-p.lastMove>12000)return null;
 if(p.plotWorld===true)return 'plot';
 const x=p.x*140;
 if(x>=3900&&x<=4320)return 'river';
 return x>11800?'grotto':x>8500?'canyon':x>4320?'forest':x>530&&x<1170?'lake':x>2500?'hills':'valley';
}
async function dinoHandleWhisper(room,ws,me,packet){
 const say=notice=>dinoGameSend(ws,{type:'pet_whisper_notice',notice});
 const now=Date.now(),targetId=packet.target;
 if(typeof targetId!=='string'||!targetId||targetId.length>96||typeof packet.text!=='string'||typeof me?.uid!=='string'||!me._id||targetId===me.uid)return;
 const text=packet.text.replace(/[\u0000-\u001f\u007f]/g,' ').trim().slice(0,180);
 if(!text)return;
 const current=dinoSocketPeer(room,me.uid);
 if(current?.ws!==ws)return;
 me=current.p;
 const bucket=now-(Number(me.whisperFrom)||0)<60000?Number(me.whisperFrom):now;
 const count=bucket===Number(me.whisperFrom)?(Number(me.whisperCount)||0):0;
 if(now-(Number(me.whisperAt)||0)<900||count>=12){say('Espera unos segundos antes de enviar otro mensaje.');return;}
 me.whisperFrom=bucket;me.whisperCount=count+1;me.whisperAt=now;
 try{ws.serializeAttachment(me);}catch(_){return;}
 const target=dinoSocketPeer(room,targetId),zone=dinoWhisperZone(me,now);
 if(!target?.p?._id||!zone||dinoWhisperZone(target.p,now)!==zone){say('Solo puedes escribir a otra mascota de tu zona.');return;}
 let perm;
 try{perm=await room.env.DB.prepare('SELECT allow_invites FROM pet_social_settings WHERE owner_id=?').bind(target.p._id).first();}
 catch(_){say('El chat privado no está disponible en este momento.');return;}
 if(perm?.allow_invites===0){say('Esa mascota no acepta mensajes privados.');return;}
 const tick=Date.now(),a=dinoSocketPeer(room,me.uid),b=dinoSocketPeer(room,targetId);
 const aZone=dinoWhisperZone(a?.p,tick),bZone=dinoWhisperZone(b?.p,tick);
 if(a?.ws!==ws||b?.ws!==target.ws||!aZone||aZone!==bZone){say('La otra mascota ya no está en tu zona.');return;}
 const who=p=>({uid:p.uid,name:p.name,sex:p.sex});
 const event={type:'pet_whisper',id:crypto.randomUUID(),from:who(a.p),to:who(b.p),text,at:tick};
 dinoGameSend(b.ws,event);dinoGameSend(a.ws,event);
 await plotMaybeAwait(room.ctx,dinoPrivateTelegramNotice(room.env,b.p._id,tick));
}
