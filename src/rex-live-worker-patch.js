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
export function patchLiveRexTransport(worker,revision=''){
 if(typeof revision!=='string'||revision.length>128||!/^[-a-zA-Z0-9_.]*$/.test(revision))throw Error('Invalid asset revision');
 if(worker.includes('function liveRexAppearanceUpdate('))throw Error('Already patched');
 const pairs=[
 ['function publicDinoPeer(p){return {','function publicDinoPeer(p){return {...liveRexPublicAppearance(p,REX_LIVE_APPROVED_REVISION),'],
 ['Object.assign(me,dinoLiveRide(me,data));ws.serializeAttachment(me);','Object.assign(me,dinoLiveRide(me,data));liveRexAppearanceUpdate(me,data,REX_LIVE_APPROVED_REVISION);ws.serializeAttachment(me);'],
 ['stage:me.stage,...dinoLiveRide(me,me),canWhisper:','stage:me.stage,...liveRexPublicAppearance(me,REX_LIVE_APPROVED_REVISION),...dinoLiveRide(me,me),canWhisper:'],
 ['type:"welcome",self:identity.uid,peers,','type:"welcome",self:identity.uid,peers,...(REX_LIVE_APPROVED_REVISION?{rexAppearanceRevision:REX_LIVE_APPROVED_REVISION}:{}),']
 ];
 for(const [a,b] of pairs){if(worker.split(a).length!==2)throw Error('Unexpected live anchor: '+a);worker=worker.replace(a,b);}
 return 'const REX_LIVE_APPROVED_REVISION='+JSON.stringify(revision)+';\n'+liveRexAppearanceUpdate.toString()+'\n'+liveRexPublicAppearance.toString()+'\n'+worker;
}
