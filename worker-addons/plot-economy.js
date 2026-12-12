const DINO_PLOT_PASS_AGE=4*3600000;
const dinoPlotInit=new WeakMap(),dinoPlotPranks=new Set(['mess','scare','tomato']);
function dinoPlotSchema(db){
 if(!dinoPlotInit.has(db)){const p=(async()=>{await dinoSocialDb(db);await socialSchema(db);await db.batch([
  db.prepare("CREATE TABLE IF NOT EXISTS pet_plot_visit_scope(owner_id TEXT PRIMARY KEY,scope TEXT NOT NULL CHECK(scope IN ('all','friends','none')))"),
  db.prepare("CREATE TABLE IF NOT EXISTS pet_plot_prank_permissions(owner_id TEXT PRIMARY KEY,allowed INTEGER NOT NULL DEFAULT 0 CHECK(allowed IN (0,1)))"),
  db.prepare("CREATE TABLE IF NOT EXISTS pet_plot_spends(actor_id TEXT NOT NULL,request_id TEXT NOT NULL,target_id TEXT NOT NULL,kind TEXT NOT NULL CHECK(kind IN ('entry','mess','scare','tomato')),pass_id TEXT,created_ms INTEGER NOT NULL,PRIMARY KEY(actor_id,request_id),CHECK(actor_id<>target_id))"),
  db.prepare("CREATE INDEX IF NOT EXISTS pet_plot_spends_target ON pet_plot_spends(target_id,created_ms)"),
  db.prepare("CREATE TRIGGER IF NOT EXISTS dino_plot_spend_apply_v1 AFTER INSERT ON pet_plot_spends BEGIN UPDATE pet_wallets SET diamonds=diamonds-(NEW.kind='entry'),stars=stars-(NEW.kind<>'entry'),updated_at=CURRENT_TIMESTAMP WHERE owner_id=NEW.actor_id AND diamonds>=(NEW.kind='entry') AND stars>=(NEW.kind<>'entry'); SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'insufficient plot balance') END; UPDATE pets SET happiness=MAX(0,happiness-7) WHERE telegram_id=NEW.target_id AND NEW.kind='scare'; UPDATE pets SET hygiene=MAX(0,hygiene-8),poop_count=MIN(5,COALESCE(poop_count,0)+1) WHERE telegram_id=NEW.target_id AND NEW.kind='mess'; INSERT INTO pet_social_events(owner_id,actor_id,action,message) SELECT NEW.target_id,NEW.actor_id,'social_'||NEW.kind,p.name||' '||CASE NEW.kind WHEN 'mess' THEN 'ha dejado una caca en tu parcela.' WHEN 'tomato' THEN 'ha lanzado un tomate.' WHEN 'scare' THEN 'ha gastado una broma.' END FROM pets p WHERE p.telegram_id=NEW.actor_id AND NEW.kind<>'entry'; END")
 ]);})().catch(err=>{dinoPlotInit.delete(db);throw err;});dinoPlotInit.set(db,p);}
 return dinoPlotInit.get(db);
}
const dinoPlotAllowed="EXISTS(SELECT 1 FROM pets WHERE telegram_id=?1 AND birth_at IS NOT NULL) AND EXISTS(SELECT 1 FROM pets WHERE telegram_id=?3 AND birth_at IS NOT NULL) AND COALESCE((SELECT allow_visits FROM pet_social_settings WHERE owner_id=?3),1)=1 AND (COALESCE((SELECT scope FROM pet_plot_visit_scope WHERE owner_id=?3),'all')='all' OR ((SELECT scope FROM pet_plot_visit_scope WHERE owner_id=?3)='friends' AND EXISTS(SELECT 1 FROM pet_friendship WHERE id_a=MIN(?1,?3) AND id_b=MAX(?1,?3) AND status='accepted')))";
async function dinoPlotVisitScope(db,owner){
 await dinoPlotSchema(db);
 const data=await db.prepare("SELECT COALESCE((SELECT scope FROM pet_plot_visit_scope WHERE owner_id=?1),CASE WHEN (SELECT allow_visits FROM pet_social_settings WHERE owner_id=?1)=0 THEN 'none' ELSE 'all' END) AS scope").bind(owner).first();
 return data?.scope||'all';
}
async function dinoPlotSetScope(db,owner,scope){
 if(!['all','friends','none'].includes(scope))return;
 await dinoPlotSchema(db);
 await db.prepare("INSERT INTO pet_plot_visit_scope(owner_id,scope) VALUES(?,?) ON CONFLICT(owner_id) DO UPDATE SET scope=excluded.scope").bind(owner,scope).run();
}
async function dinoPlotCanVisit(db,actor,target){
 if(actor===target)return true;
 await dinoPlotSchema(db);
 return !!(await db.prepare('SELECT '+dinoPlotAllowed+' AS ok').bind(actor,null,target).first())?.ok;
}
async function dinoPlotCanPrank(db,owner){
 await dinoPlotSchema(db);
 return (await db.prepare("SELECT allowed FROM pet_plot_prank_permissions WHERE owner_id=?").bind(owner).first())?.allowed!==0;
}
async function dinoPlotSetPranks(db,owner,allow){
 if(typeof allow!=='boolean')return;
 await dinoPlotSchema(db);
 await db.prepare("INSERT INTO pet_plot_prank_permissions(owner_id,allowed) VALUES(?,?) ON CONFLICT(owner_id) DO UPDATE SET allowed=excluded.allowed").bind(owner,allow?1:0).run();
}
async function dinoPlotPassValid(db,actor,target,req,now=Date.now()){
 if(!dinoSocialCallId(req)||actor===target)return false;
 await dinoPlotSchema(db);
 const found=await db.prepare("SELECT 1 AS ok FROM pet_plot_spends WHERE actor_id=?1 AND request_id=?2 AND target_id=?3 AND kind='entry' AND created_ms>=?4 AND "+dinoPlotAllowed).bind(actor,req,target,now-DINO_PLOT_PASS_AGE).first();
 return !!found?.ok;
}
async function dinoPlotSpend(db,actor,target,req,kind,pass=null,now=Date.now()){
 if(!actor||!target||actor===target||!dinoSocialCallId(req)||(kind!=='entry'&&(!dinoPlotPranks.has(kind)||!dinoSocialCallId(pass))))return {status:400,error:'Solicitud de parcela no válida.'};
 await dinoPlotSchema(db);
 const allowed=await db.prepare('SELECT '+dinoPlotAllowed+' AS ok').bind(actor,null,target).first();
 if(!allowed?.ok)return {status:403,error:'La parcela no admite visitas.'};
 if(kind!=='entry'){
  if(!await dinoPlotCanPrank(db,target))return {status:403,error:'Esta mascota no permite bromas en su parcela.'};
  if(!await dinoPlotPassValid(db,actor,target,pass,now))return {status:403,error:'Primero entra en su parcela.'};
 }
 const sql="INSERT INTO pet_plot_spends(actor_id,request_id,target_id,kind,pass_id,created_ms) SELECT ?1,?2,?3,?4,?5,?6 WHERE "+dinoPlotAllowed+" AND (?4='entry' OR (COALESCE((SELECT allowed FROM pet_plot_prank_permissions WHERE owner_id=?3),1)=1 AND EXISTS(SELECT 1 FROM pet_plot_spends v WHERE v.actor_id=?1 AND v.request_id=?5 AND v.target_id=?3 AND v.kind='entry' AND v.created_ms>=?7) AND NOT EXISTS(SELECT 1 FROM pet_plot_spends n WHERE n.actor_id=?1 AND n.target_id=?3 AND n.kind<>'entry' AND n.created_ms>?6-600000))) AND EXISTS(SELECT 1 FROM pet_wallets WHERE owner_id=?1 AND diamonds>=(?4='entry') AND stars>=(?4<>'entry')) ON CONFLICT(actor_id,request_id) DO NOTHING";
 const ins=await db.prepare(sql).bind(actor,req,target,kind,pass,now,now-DINO_PLOT_PASS_AGE).run();
 const row=await db.prepare('SELECT target_id,kind,pass_id,created_ms FROM pet_plot_spends WHERE actor_id=? AND request_id=?').bind(actor,req).first();
 if(row&&(row.target_id!==target||row.kind!==kind||row.pass_id!==pass))return {status:409,error:'Esta solicitud ya fue utilizada.'};
 if(row&&kind==='entry'&&row.created_ms<now-DINO_PLOT_PASS_AGE)return {status:409,error:'La visita ha caducado. Vuelve a confirmar la entrada.'};
 if(!row){
  const balance=await db.prepare('SELECT diamonds,stars FROM pet_wallets WHERE owner_id=?').bind(actor).first();
  return {status:409,error:kind==='entry'?'Necesitas 1 diamante del juego para entrar.':(balance?.stars??0)<1?'Necesitas 1 estrella ganada en el juego.':'Espera un poco antes de otra broma.'};
 }
 const wallet=await db.prepare('SELECT apples,diamonds,stars FROM pet_wallets WHERE owner_id=?').bind(actor).first();
 return {status:200,fresh:!!ins.meta?.changes,wallet};
}
