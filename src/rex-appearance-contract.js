// Safe palette persistence contract for CapuRex. No account or network side effects.
// Compatible with existing version-18 saves and a skin-only appearance.
import {normalizeRexPalette,rexPaletteKey} from './rex-zone-palette.js';
const HEX=/^#[0-9a-f]{6}$/i;
export function readRexAppearance(save){
 const zones=normalizeRexPalette(save?.rexPalette);
 const skin=typeof save?.color==='string'&&HEX.test(save.color)?save.color.toLowerCase():zones.skin??null;
 if(skin)zones.skin=skin;
 return {color:skin,rexPalette:zones};
}
export function mergeRexAppearance(save,patch){
 if(!save||typeof save!=='object'||Array.isArray(save))throw Error('Partida no válida');
 if(!patch||typeof patch!=='object'||Array.isArray(patch))throw Error('Personalización no válida');
 const allowed=['skin','crest','spots','belly','eyes'];
 if(Object.keys(patch).some(k=>!allowed.includes(k)))throw Error('Zona no válida');
 const current=readRexAppearance(save),next={...current.rexPalette};
 for(const zone of ['skin','crest','spots','belly','eyes']){
  if(!Object.hasOwn(patch,zone))continue;
  const value=patch[zone];
  if(value===null){if(zone==='skin')throw Error('La piel requiere un color explícito');delete next[zone];continue;}
  if(typeof value!=='string'||!HEX.test(value))throw Error('Color no válido: '+zone);
  next[zone]=value.toLowerCase();
 }
 // Keep the existing single-color field for older clients and server routes.
 const out={...save,rexPalette:next};
 if(next.skin)out.color=next.skin;
 return out;
}
export function appearanceTextureKey(stage,sex,appearance,assetRevision){
 if(!['Bebé','Joven','Adulto','Anciano'].includes(stage)||!['macho','hembra'].includes(sex)||!assetRevision)throw Error('Variante no válida');
 return [assetRevision,stage,sex,rexPaletteKey(readRexAppearance(appearance).rexPalette)].join('|');
}
export function canUseRexZoneAssets(manifest,expectedRevision){
 // Draft coverage alone is never a release criterion.
 return !!manifest&&manifest.status==='approved'&&manifest.revision===expectedRevision&&Array.isArray(manifest.variants)&&manifest.variants.length===8&&new Set(manifest.variants.map(v=>v.stage+'|'+v.sex)).size===8&&['Bebé','Joven','Adulto','Anciano'].every(stage=>['macho','hembra'].every(sex=>manifest.variants.some(v=>v.stage===stage&&v.sex===sex&&v.frames===152&&v.visualApproved===true&&typeof v.maskHash==='string'&&/^[a-f0-9]{64}$/i.test(v.maskHash))));
}

// Network-safe, explicitly versioned appearance snapshot. Do not send it
// until the server advertises the same approved appearance revision.
export function rexPeerAppearance(save,manifest,revision,serverRevision){
 const legacy=readRexAppearance(save);
 if(!canUseRexZoneAssets(manifest,revision)||serverRevision!==revision)return {color:legacy.color};
 return {color:legacy.color,rexPalette:{...legacy.rexPalette},rexAppearanceRevision:revision};
}
export function readRexPeerAppearance(peer,manifest,revision){
 if(!canUseRexZoneAssets(manifest,revision)||peer?.rexAppearanceRevision!==revision)return readRexAppearance({color:peer?.color});
 return readRexAppearance(peer);
}
