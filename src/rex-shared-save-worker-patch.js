// Staged integration for both v143 shared-save handlers in tamagotchi-3d.
// Does not deploy or alter D1. Apply only to a backed-up worker.js.
export function normalizeSharedRexPalette(incoming,previous,color){
 const valid=v=>typeof v==='string'&&/^#[a-f0-9]{6}$/i.test(v);
 if(!valid(color))throw new Error('Invalid skin');
 const zones=['skin','crest','spots','belly','eyes'];
 const plain=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
 if(incoming!==undefined&&(!plain(incoming)||Object.keys(incoming).some(k=>!zones.includes(k)||!valid(incoming[k]))))throw new Error('Invalid palette');
 if(incoming!==undefined&&Object.hasOwn(incoming,'skin')&&incoming.skin.toLowerCase()!==color.toLowerCase())throw new Error('Skin mismatch');
 const src=incoming===undefined?(plain(previous)?previous:{}):incoming;
 const out={skin:color.toLowerCase()};
 for(const z of zones.slice(1))if(Object.hasOwn(src,z)&&valid(src[z]))out[z]=src[z].toLowerCase();
 return out;
}
export function patchSharedRexSave(worker){
 const needle="  const serialized=JSON.stringify(value);\n  const rev=current?.rev||0,older=current?JSON.parse(current.body):null;";
 const count=worker.split(needle).length-1;
 if(count!==2||worker.includes('function normalizeSharedRexPalette('))throw new Error('Unexpected shared-save source; no patch');
 const replacement="  const rev=current?.rev||0,older=current?JSON.parse(current.body):null;\n  if(part==='game'){\n   try{value.rexPalette=normalizeSharedRexPalette(body.value.rexPalette,older?.rexPalette,value.color);}catch(_){return json({error:'Personalización no válida'},422);}\n  }\n  const serialized=JSON.stringify(value);";
 return normalizeSharedRexPalette.toString()+'\n'+worker.split(needle).join(replacement);
}
