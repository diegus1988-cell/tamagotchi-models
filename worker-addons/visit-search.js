/* Exact public pet names for visits. Presence, Telegram IDs and closed plots are never returned. */
async function dinoSearchVisitPets(db,actor,rawName,makePublicId){
 const name=String(rawName??'').trim().normalize('NFC');
 if(!name||name.length>20)return [];
 await socialSchema(db);
 const {results}=await db.prepare("SELECT p.telegram_id,p.name,p.species,p.stage,p.sex FROM pets p LEFT JOIN pet_social_settings s ON s.owner_id=p.telegram_id WHERE p.birth_at IS NOT NULL AND p.telegram_id<>? AND p.name COLLATE NOCASE=? AND COALESCE(s.allow_visits,1)=1 ORDER BY p.telegram_id LIMIT 32").bind(actor,name).all();
 const found=[];
 // Match the exact named pet and apply the same visitor permissions as a plot preview.
 for(const p of results??[]){
  const target=String(p.telegram_id);
  if(!await dinoPlotCanVisit(db,String(actor),target))continue;
  const id=await dinoRecordPublicId(db,target,await makePublicId(target));
  found.push({id,name:p.name,species:p.species,stage:p.stage,sex:p.sex});
  if(found.length===6)break;
 }
 return found;
}
