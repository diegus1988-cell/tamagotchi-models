/* The in-game record is independent of Telegram delivery and limited to the owner. */
const plotActivityReady=new WeakMap();
function plotActivitySchema(db){
 if(!plotActivityReady.has(db)){
  const p=(async()=>{await plotNoticeSchema(db);await db.batch([
   db.prepare('CREATE INDEX IF NOT EXISTS dino_arrival_owner_time ON pet_plot_arrivals(owner_id,created_ms)'),
   db.prepare('CREATE INDEX IF NOT EXISTS dino_guest_owner_time ON pet_plot_guest_notes(owner_id,created_ms)')
  ]);})().catch(err=>{plotActivityReady.delete(db);throw err;});
  plotActivityReady.set(db,p);
 }
 return plotActivityReady.get(db);
}
async function plotActivityRoute(request,env,owner){
 if(request.method!=='GET')return dinoSocialError('Método no permitido.',405);
 const db=env.DB;
 await plotActivitySchema(db);
 const stmt=`
 WITH entries AS (
  SELECT actor_id,created_ms,'entry' AS kind,'' AS body FROM pet_plot_arrivals WHERE owner_id=?1 AND created_ms>=?2
  UNION ALL SELECT actor_id,created_ms,kind,body FROM pet_plot_guest_notes WHERE owner_id=?1 AND created_ms>=?2
  UNION ALL SELECT actor_id,created_ms,kind,'' FROM pet_plot_spends WHERE target_id=?1 AND created_ms>=?2 AND kind NOT IN ('entry','tomato')
 ), recent AS (SELECT * FROM entries ORDER BY created_ms DESC LIMIT 40)
 SELECT r.created_ms,r.kind,r.body,p.name FROM recent r LEFT JOIN pets p ON p.telegram_id=r.actor_id ORDER BY r.created_ms DESC
 `;
 const rows=(await db.prepare(stmt).bind(owner,Date.now()-7*86400000).all()).results||[];
 return dinoSocialJson({events:rows.map(r=>({kind:r.kind,at:r.created_ms,from:plotDisplayText(r.name)||'Una mascota',text:r.body}))});
}
