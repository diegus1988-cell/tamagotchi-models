/* Private settings patches never write controls that were not changed. */
async function dinoReadPrivacy(db,id){
 await socialSchema(db);
 const q=await db.prepare('SELECT allow_visits,allow_invites,allow_match FROM pet_social_settings WHERE owner_id=?').bind(id).first();
 const scope=await dinoPlotVisitScope(db,id);
 return {allow_visits:scope!=='none'&&(q?.allow_visits??1)===1,allow_invites:(q?.allow_invites??1)===1,allow_match:(q?.allow_match??1)===1,
  visit_scope:scope,allow_pranks:await dinoPlotCanPrank(db,id),plot_notices:await plotNoticesEnabled(db,id)};
}
async function dinoPrivacyRoute(r,e,id){
 const db=e.DB;
 if(r.method==='GET')return dinoSocialJson(await dinoReadPrivacy(db,id));
 if(r.method!=='POST')return dinoSocialError('Método no permitido.',405);
 let b;try{b=await r.json();}catch(_){return dinoSocialError('Ajustes no válidos.');}
 if(!b||typeof b!=='object'||Array.isArray(b))return dinoSocialError('Ajustes no válidos.');
 const scopes=['all','friends','none'];
 if(Object.hasOwn(b,'visit_scope')&&!scopes.includes(b.visit_scope))return dinoSocialError('Permiso de visitas no válido.');
 const flag=k=>typeof b[k]==='boolean'?Number(b[k]):null;
 const legacy=flag('allow_visits');
 const scope=b.visit_scope??(legacy===0?'none':legacy===1?'all':null);
 await dinoPlotSchema(db);
 const previous=scope?await dinoPlotVisitScope(db,id):null;
 const v=scope===null?null:Number(scope!=='none'), i=flag('allow_invites'), m=flag('allow_match'), p=flag('allow_pranks');
 const writes=[];
 if(scope)writes.push(db.prepare('INSERT INTO pet_plot_visit_scope(owner_id,scope) VALUES(?,?) ON CONFLICT(owner_id) DO UPDATE SET scope=excluded.scope').bind(id,scope));
 if(p!==null)writes.push(db.prepare('INSERT INTO pet_plot_prank_permissions(owner_id,allowed) VALUES(?,?) ON CONFLICT(owner_id) DO UPDATE SET allowed=excluded.allowed').bind(id,p));
 if([v,i,m].some(x=>x!==null))writes.push(db.prepare('INSERT INTO pet_social_settings(owner_id,allow_visits,allow_invites,allow_match,updated_at) VALUES(?1,COALESCE(?2,1),COALESCE(?3,1),COALESCE(?4,1),CURRENT_TIMESTAMP) ON CONFLICT(owner_id) DO UPDATE SET allow_visits=COALESCE(?2,pet_social_settings.allow_visits),allow_invites=COALESCE(?3,pet_social_settings.allow_invites),allow_match=COALESCE(?4,pet_social_settings.allow_match),updated_at=CURRENT_TIMESTAMP').bind(id,v,i,m));
 if(writes.length)await db.batch(writes);
 if(typeof b.plot_notices==='boolean')await plotNoticesSet(db,id,b.plot_notices);
 if(scope==='none'||scope==='friends'&&previous==='all'){
  try{const room=e.PET_LIVE.getByName('plot:'+id);await room.fetch(new Request('https://pet-live/revoke',{method:'POST'}));}catch(_){}
 }
 return dinoSocialJson({ok:true,...await dinoReadPrivacy(db,id)});
}
