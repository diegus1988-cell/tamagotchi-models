// Visual-only wardrobe metadata. Never grants ownership or changes inventory.
export function liveRexWardrobeUpdate(peer,data,enabled){
 if(!enabled||!peer||!data||!Object.hasOwn(data,'wardrobe'))return false;
 const raw=data.wardrobe,allowed=['wool_hat','winter_coat'];
 if(!raw||typeof raw!=='object'||Array.isArray(raw)||Object.keys(raw).some(k=>!allowed.includes(k)||raw[k]!==true))return false;
 peer.wardrobe=Object.fromEntries(allowed.filter(k=>Object.hasOwn(raw,k)&&raw[k]===true).map(k=>[k,true]));return true;
}
export function liveRexPublicWardrobe(peer,enabled){
 if(!enabled||!peer?.wardrobe)return {};
 const copy={};
 return liveRexWardrobeUpdate(copy,peer,true)?{wardrobe:copy.wardrobe}:{};
}
// Staged live appearance transport, disabled unless the server has an approved asset revision.
// The authenticated identity owns skin; movement never changes identity or saved data.
export function liveRexAppearanceUpdate(peer,data,approvedRevision){
 const valid=v=>typeof v==='string'&&/^#[a-f0-9]{6}$/i.test(v);
 if(typeof approvedRevision!=='string'||!approvedRevision||data?.rexAppearanceRevision!==approvedRevision||!valid(peer?.color))return false;
 const palette=data.rexPalette;
 const zones=['skin','crest','spots','belly','eyes'];
 if(!palette||typeof palette!=='object'||Array.isArray(palette)||Object.keys(palette).some(k=>!zones.includes(k)||!valid(palette[k])))return false;
 if(Object.hasOwn(palette,'skin')&&palette.skin.toLowerCase()!==peer.color.toLowerCase())return false;
 const next={skin:peer.color.toLowerCase()};
 for(const z of zones.slice(1))if(Object.hasOwn(palette,z))next[z]=palette[z].toLowerCase();
 peer.rexPalette=next;peer.rexAppearanceRevision=approvedRevision;
 return true;
}
export function liveRexPublicAppearance(peer,approvedRevision){
 if(!approvedRevision||peer?.rexAppearanceRevision!==approvedRevision)return {};
 const copy={color:peer.color};
 if(!liveRexAppearanceUpdate(copy,peer,approvedRevision))return {};
 return {rexPalette:copy.rexPalette,rexAppearanceRevision:approvedRevision};
}
// Patch the downloaded worker only after checking all anchors; empty revision leaves feature off.
export function patchLiveRexTransport(worker,revision='',wardrobeEnabled=false){
 if(typeof revision!=='string'||revision.length>128||!/^[-a-zA-Z0-9_.]*$/.test(revision))throw Error('Invalid asset revision');
 if(worker.includes('function liveRexAppearanceUpdate('))throw Error('Already patched');
 const pairs=[
 ['function publicDinoPeer(p){return {','function publicDinoPeer(p){return {...liveRexPublicAppearance(p,REX_LIVE_APPROVED_REVISION),...liveRexPublicWardrobe(p,REX_LIVE_WARDROBE_ENABLED),'],
 ['Object.assign(me,dinoLiveRide(me,data));ws.serializeAttachment(me);','Object.assign(me,dinoLiveRide(me,data));liveRexAppearanceUpdate(me,data,REX_LIVE_APPROVED_REVISION);liveRexWardrobeUpdate(me,data,REX_LIVE_WARDROBE_ENABLED);ws.serializeAttachment(me);'],
 ['stage:me.stage,...dinoLiveRide(me,me),canWhisper:','stage:me.stage,...liveRexPublicAppearance(me,REX_LIVE_APPROVED_REVISION),...liveRexPublicWardrobe(me,REX_LIVE_WARDROBE_ENABLED),...dinoLiveRide(me,me),canWhisper:'],
 ['type:"welcome",self:identity.uid,peers,','type:"welcome",self:identity.uid,peers,...(REX_LIVE_APPROVED_REVISION?{rexAppearanceRevision:REX_LIVE_APPROVED_REVISION}:{}),']
 ];
 for(const [a,b] of pairs){if(worker.split(a).length!==2)throw Error('Unexpected live anchor: '+a);worker=worker.replace(a,b);}
 return 'const REX_LIVE_WARDROBE_ENABLED='+JSON.stringify(wardrobeEnabled===true)+';\n'+liveRexWardrobeUpdate.toString()+'\n'+liveRexPublicWardrobe.toString()+'\n'+'const REX_LIVE_APPROVED_REVISION='+JSON.stringify(revision)+';\n'+liveRexAppearanceUpdate.toString()+'\n'+liveRexPublicAppearance.toString()+'\n'+worker;
}
