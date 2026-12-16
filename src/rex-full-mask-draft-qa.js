import {normalizeRexPalette,validateRexZoneMask,applyRexZonePalette,auditRexZoneChange} from './rex-zone-palette.js';
import {draftRexIdleMask} from './rex-idle-mask-drafts.js';
import {draftRexSpecialMask} from './rex-special-mask-drafts.js';
import {registerRexGaitMask} from './rex-gait-mask-registration-qa.js';
// Full-catalog draft builder. Every frame is independently sampled and carries
// its source anchor and confidence diagnostics. No draft is production-approved.
function buildRexDraftAtlas(base,age,sex){
 if(base.width!==960||base.height!==2016)throw Error('Atlas incorrecto');
 const w=960,h=2016,g=base.getContext('2d',{willReadFrequently:true}),mask=new Uint8ClampedArray(w*h*4),report=[];
 const anchors=new Map();
 const frame=f=>g.getImageData(f%6*160,Math.floor(f/6)*144,160,144).data;
 for(const f of [0,32,60,66,70]){const art=frame(f),m=f===0?draftRexIdleMask(art,age,sex):draftRexSpecialMask(art,age,sex,f);anchors.set(f,{art,mask:m})}
 function anchorOf(f){if(f>=32&&f<=35)return 32;if(f>=60&&f<=63)return 60;if(f>=64&&f<=69)return 66;if(f>=70)return 70;return 0}
 for(let f=0;f<84;f++){
  const art=frame(f),anchor=anchorOf(f),ref=anchors.get(anchor),registered=f===anchor?null:registerRexGaitMask(ref.art,ref.mask,art,age),m=registered?registered.mask:ref.mask.slice();
  // Closed eyes during sleeping poses are not assigned an iris mask.
  if(anchor===32)for(let i=0;i<m.length;i+=4)if(m[i]===5){m[i]=0;m[i+3]=0}
  const counts=validateRexZoneMask(art,m,160,144),p={skin:'#20b6aa',crest:'#df3a35',spots:'#382932',belly:'#f5df25',eyes:'#945bd4'},a=auditRexZoneChange(art,applyRexZonePalette(art,m,160,144,p),m,p);
  let solid=0;for(let i=3;i<art.length;i+=4)if(art[i]>=8)solid++;
  const assigned=Object.values(counts).reduce((n,c)=>n+c,0);
  report.push({frame:f,anchor,assigned,solid,coverage:Math.round(1000*assigned/Math.max(1,solid))/1000,counts,audit:a});
  for(let y=0;y<144;y++)mask.set(m.subarray(y*640,(y+1)*640),((Math.floor(f/6)*144+y)*w+f%6*160)*4);
 }
 return {mask,report};
}
export {buildRexDraftAtlas};