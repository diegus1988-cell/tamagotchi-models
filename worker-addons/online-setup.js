/* Create the authenticated player before initializing their pet. */
async function dinoSetupOnlinePet(db,user,id,pet){
 const name=String(user.first_name||'Amigo');
 await db.batch([
  db.prepare('INSERT OR IGNORE INTO players(telegram_id,username,first_name) VALUES(?,?,?)').bind(id,user.username||null,name),
  db.prepare('INSERT OR IGNORE INTO pets(telegram_id,name) VALUES(?,?)').bind(id,pet.name),
  db.prepare("UPDATE pets SET stage='Bebé',birth_at=CURRENT_TIMESTAMP,last_action_at=CURRENT_TIMESTAMP,last_pooped_at=CURRENT_TIMESTAMP,poop_count=0,sick=0,health=100,hunger=85,hygiene=90,happiness=90,energy=90,age_days=0,age_updated_at=CURRENT_TIMESTAMP WHERE telegram_id=? AND birth_at IS NULL").bind(id),
  db.prepare('UPDATE pets SET name=?,species=?,sex=?,color=? WHERE telegram_id=?').bind(pet.name,pet.species,pet.sex,pet.color,id)
 ]);
}
