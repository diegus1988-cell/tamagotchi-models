import {normalizeSharedRexPalette,patchSharedRexSave} from '../src/rex-shared-save-worker-patch.js';
const p={skin:'#123456',crest:'#ABCDEF',spots:'#ff0000',belly:'#ffff00',eyes:'#0000ff'};
const eq=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const rejects=f=>{try{f();return false}catch{return true}};
const n=normalizeSharedRexPalette;
const needle="  const serialized=JSON.stringify(value);\n  const rev=current?.rev||0,older=current?JSON.parse(current.body):null;";
const result={
 oldClientPreservesZones:eq(n(undefined,p,'#654321'),{skin:'#654321',crest:'#abcdef',spots:'#ff0000',belly:'#ffff00',eyes:'#0000ff'}),
 fullSnapshot:eq(n(p,null,'#123456'),{...p,crest:'#abcdef'}),
 resetAll:eq(n({},p,'#123456'),{skin:'#123456'}),
 independentReset:eq(n({skin:p.skin,spots:p.spots},p,p.skin),{skin:p.skin,spots:p.spots}),
 noPrior:eq(n(undefined,null,p.skin),{skin:p.skin}),
 invalidRejected:rejects(()=>n({eyes:'red'},p,p.skin)),
 unknownRejected:rejects(()=>n({score:'#ffffff'},p,p.skin)),
 mismatchedSkinRejected:rejects(()=>n({skin:'#000000'},p,p.skin)),
 nullRejected:rejects(()=>n(null,p,p.skin)),
 noMutation:p.crest==='#ABCDEF',
 bothHandlers:patchSharedRexSave(needle+'\n'+needle).split('value.rexPalette=normalizeSharedRexPalette').length===3,
 unknownSourceRejected:rejects(()=>patchSharedRexSave(needle))
};
console.log(result);if(Object.values(result).some(v=>!v))process.exitCode=1;
