import {normalizeRexPalette,validateRexZoneMask,applyRexZonePalette,auditRexZoneChange} from './rex-zone-palette.js';
import {draftRexIdleMask} from './rex-idle-mask-drafts.js';
import {draftRexSpecialMask} from './rex-special-mask-drafts.js';
import {registerRexGaitMask} from './rex-gait-mask-registration-qa.js';
import {draftRexCareAnchor} from './rex-care-mask-drafts.js';
// Full-catalog draft builder. Every frame is independently sampled and carries
// its source anchor and confidence diagnostics. No draft is production-approved.
// Baby drinking cycle: frame 42 has the near eyelid closed. Do not recolor
// the eyelid, pupil, sclera or reflections as iris.
function refineBabyDrinkEyes(art,mask,age,frame){
 if(age!==0||frame<40||frame>43)return mask;
 const near=[[92,77,11,7],[92,81,11,7],[93,79,12,9],[91,75,11,8]][frame-40];
 const far=[[116,63,4,8],[117,68,4,8],[118,64,5,8],[116,61,4,8]][frame-40];
 const nearIris=[[95,78,5.5,4.5],[95,82,5.5,4.5],null,[94,76,5.5,5]][frame-40];
 const farIris=[[116,65,2.4,3.8],[117,70,2.4,3.8],null,[116,63,2.4,3.8]][frame-40];
 const inside=(x,y,[cx,cy,rx,ry])=>((x-cx)/rx)**2+((y-cy)/ry)**2<=1;
 for(let y=0;y<144;y++)for(let x=0;x<160;x++){
  const i=(y*160+x)*4;if(art[i+3]<8)continue;
  const n=inside(x+.5,y+.5,near),f=inside(x+.5,y+.5,far);
  if(!n&&!f){if(mask[i]===5){mask[i]=0;mask[i+3]=0;}continue;}
  const rr=art[i],gg=art[i+1],bb=art[i+2];
  const iris=frame!==42&&((nearIris&&inside(x+.5,y+.5,nearIris))||(farIris&&inside(x+.5,y+.5,farIris)))&&rr>=95&&rr<=195&&gg>=48&&gg<=143&&rr-gg>=18&&gg-bb>=14&&rr-bb>=40;
  mask[i]=iris?5:0;mask[i+3]=255;
 }
 return mask;
}
// Side-view tail correction based on the actual silhouette of each frame.
// Never extend it into the thigh, seated, front-facing or curled poses.
// Draft only: boundaries need visual approval on the final hybrid artwork.
function refineRexSideTail(art,mask,age,frame){
 if(!((frame>=0&&frame<=31)||(frame>=36&&frame<=59)))return {tail:0,belly:0};
 const w=160,h=144,cap=[46,44,43,43][age];let first=-1;
 const columns=[];
 for(let x=0;x<cap;x++){
  let top=-1,bottom=-1,n=0;
  for(let y=0;y<h;y++){const i=(y*w+x)*4;if(art[i+3]>=32){if(top<0)top=y;bottom=y;n++}}
  if(top>=0&&n>=1&&bottom-top+1<=31&&n>=.88*(bottom-top+1)){if(first<0)first=x;columns.push({x,top,bottom})}
 }
 if(first<0||columns.length<8||columns[0].x>cap-10)return {tail:0,belly:0};
 let tail=0,belly=0;
 for(const {x,top,bottom} of columns){
  const height=bottom-top+1;
  for(let y=top;y<=bottom;y++){
   const i=(y*w+x)*4;if(art[i+3]<8||(mask[i]===0&&mask[i+3]))continue;
   const t=(y-top+.5)/height;
   // At the taper, at least the lowest opaque pixel is ventral.
   const id=t>=.72||y===bottom?4:t<=.23?2:1;
   mask[i]=id;mask[i+3]=255;tail++;if(id===4)belly++;
  }
 }return {tail,belly};
}
// Provisional lower-leg refinement. Preserve pale and dark tips.
function refineRexSideFeet(art,mask,age,frame){
 if(!((frame>=0&&frame<=31)||(frame>=36&&frame<=59)))return {added:0,protectedTips:0};
 const w=160,h=144,lower=age===0?113:103,xmin=age===0?42:36,xmax=age===0?125:142;
 let added=0,protectedTips=0;
 for(let x=xmin;x<xmax;x++){
  let bottom=-1;for(let y=h-1;y>=lower;y--)if(art[(y*w+x)*4+3]>=32){bottom=y;break}
  if(bottom<lower)continue;
  for(let y=lower;y<=bottom;y++){
   const i=(y*w+x)*4;if(art[i+3]<32)continue;
   const r=art[i],g=art[i+1],b=art[i+2],tip=bottom-y<5;
   const skin=r>=92&&r-g>=24&&g-b>=12&&r-b>=43&&(g-b)/Math.max(1,r-b)>.19;
   const claw=tip&&(!skin||r<118||g>r*.79);
   if(claw){if(mask[i])protectedTips++;mask[i]=0;mask[i+3]=255;continue}
   if(skin&&!tip&&!mask[i]&&!mask[i+3]){mask[i]=1;mask[i+3]=255;added++}
  }
 }
 return {added,protectedTips};
}
// Conservative muzzle refinement, only the tip of a side-view snout.
// Leave existing anatomical labels and mouth/eye boundaries untouched.
function refineRexMuzzle(art,mask,age,frame){
 if(!((frame>=0&&frame<=31)||(frame>=36&&frame<=59)))return {added:0,protectedDark:0};
 const w=160,h=144,headBottom=age===0?105:108;
 let right=-1;for(let x=80;x<w;x++)for(let y=18;y<headBottom;y++)if(art[(y*w+x)*4+3]>=128)right=Math.max(right,x);
 if(right<105)return {added:0,protectedDark:0};
 let added=0,protectedDark=0;
 for(let x=right-(age===0?11:15);x<=right;x++){
  let top=-1,bottom=-1,n=0;
  for(let y=18;y<headBottom;y++)if(art[(y*w+x)*4+3]>=64){if(top<0)top=y;bottom=y;n++}
  if(top<0||bottom-top<4||n<.88*(bottom-top+1))continue;
  for(let y=top+1;y<bottom;y++){
   const i=(y*w+x)*4,t=(y-top+.5)/(bottom-top+1);
   if(art[i+3]<128||t<.22||t>.53)continue;
   const r=art[i],g=art[i+1],b=art[i+2];
   // Strong orange skin only, exclude dark nostril and low-saturation teeth.
   const warm=r>=155&&r-g>=32&&g-b>=19&&r-b>=60&&g/r<.83;
   if(!warm){if(r<100&&g<85&&b<75&&mask[i]===1){mask[i]=0;mask[i+3]=255;protectedDark++}continue}
   if(mask[i]!==0||mask[i+3])continue;
   let near=0;for(const [dx,dy] of [[-1,0],[1,0],[0,-1],[0,1],[-1,-1],[-1,1],[1,-1],[1,1]]){
    const j=((y+dy)*w+x+dx)*4;if(mask[j]===1&&mask[j+3])near++;
   }
   if(near>=3){mask[i]=1;mask[i+3]=255;added++}
  }
 }
 return {added,protectedDark};
}
function refineRexBellyJoin(art,mask,age,frame){
 if(!((frame>=0&&frame<=31)||(frame>=36&&frame<=59)))return {added:0};
 const w=160,h=144,cap=[46,44,43,43][age],snapshot=mask.slice();
 let added=0;
 for(let y=42;y<122;y++)for(let x=cap-8;x<cap+24;x++){
  const i=(y*w+x)*4;
  if(art[i+3]<128||snapshot[i]!==0||snapshot[i+3]!==0)continue;
  const r=art[i],g=art[i+1],b=art[i+2];
  // Only warm, sufficiently bright painted ventral pixels. Protect dark
  // outlines, claws and low-chroma highlights.
  if(r<130||g<78||r-g<10||g-b<18||r-b<45)continue;
  let belly=0,other=0,similar=0;
  for(let dy=-1;dy<=1;dy++)for(let dx=-1;dx<=1;dx++){
   if(!dx&&!dy)continue;
   const j=((y+dy)*w+x+dx)*4;
   if(!snapshot[j+3]||!snapshot[j])continue;
   if(snapshot[j]!==4){other++;continue}
   belly++;
   const d=(Math.abs(r-art[j])+Math.abs(g-art[j+1])+Math.abs(b-art[j+2]))/3;
   if(d<=24&&art[j+3]>=128)similar++;
  }
  // Single-pass closure of small interior gaps, never expansion across
  // an existing zone boundary or recursive growth into the silhouette.
  if(belly>=5&&similar>=4&&other===0){mask[i]=4;mask[i+3]=255;added++}
 }
 return {added};
}
// Repair only an unassigned interior skin gap on baby side-view frames.
// Never overwrite a protected or already classified pixel, or cross a
// crest/belly/eye boundary. Compare the original painted color as well.
function refineBabySkinGaps(art,mask,age,frame){
 if(age!==0||!((frame>=0&&frame<=31)||(frame>=36&&frame<=59)))return 0;
 const w=160,h=144,original=mask.slice();let added=0;
 for(let y=22;y<h-12;y++)for(let x=22;x<w-7;x++){
  const i=(y*w+x)*4;
  if(art[i+3]<192||original[i]||original[i+3])continue;
  const r=art[i],g=art[i+1],b=art[i+2];
  if(r<125||r-g<25||g-b<15||r-b<50)continue;
  let same=0,unsafe=false;
  for(let dy=-2;dy<=2;dy++)for(let dx=-2;dx<=2;dx++){
   if(!dx&&!dy)continue;
   const j=((y+dy)*w+x+dx)*4;
   if(art[j+3]<128||(original[j+3]&&original[j]!==1)){unsafe=true;continue;}
   if(original[j]===1&&original[j+3]&&
      (Math.abs(r-art[j])+Math.abs(g-art[j+1])+Math.abs(b-art[j+2]))/3<=24)same++;
  }
  if(!unsafe&&same>=18){mask[i]=1;mask[i+3]=255;added++;}
 }
 return added;
}
function rexMaskCoverage(art,mask){
 let solid=0,assigned=0,protectedPixels=0,unassigned=0;
 for(let i=0;i<art.length;i+=4){
  if(art[i+3]<8)continue;
  solid++;
  if(!mask[i+3])unassigned++;
  else if(mask[i]===0)protectedPixels++;
  else assigned++;
 }
 return {solid,assigned,protectedPixels,unassigned,classifiedCoverage:Math.round(1000*(assigned+protectedPixels)/Math.max(1,solid))/1000};
}
// Recover only gaps with two independent, agreeing adjacent poses in
// the same locomotion cycle. The first-pass maps remain immutable, so
// uncertain labels cannot grow recursively across frames.
function recoverBabyCycleConsensus(art,mask,previous,next){
 let added=0,protectedPixels=0;
 for(let i=0;i<mask.length;i+=4){
  if(mask[i+3]||art[i+3]<128||!previous[i+3]||!next[i+3]||previous[i]!==next[i])continue;
  const id=previous[i];
  // Eyes and small markings require separate visual anchors; never infer
  // an iris on a closed eyelid or a spot from movement alone.
  if(id===3||id===5)continue;
  mask[i]=id;mask[i+3]=255;
  if(id===0)protectedPixels++;else added++;
 }
 return {added,protectedPixels};
}
function buildRexDraftAtlas(base,age,sex){
 if(base.width!==960||base.height!==2016)throw Error('Atlas incorrecto');
 const w=960,h=2016,g=base.getContext('2d',{willReadFrequently:true}),mask=new Uint8ClampedArray(w*h*4),report=[];
 const anchors=new Map();
 const frame=f=>g.getImageData(f%6*160,Math.floor(f/6)*144,160,144).data;
 for(const f of [0,32,60,66,70]){const art=frame(f),m=f===0?draftRexIdleMask(art,age,sex):draftRexSpecialMask(art,age,sex,f);anchors.set(f,{art,mask:m})}
 for(const f of [36,37,40,41]){const art=frame(f),ref=anchors.get(0),initial=registerRexGaitMask(ref.art,ref.mask,art,age).mask;anchors.set(f,{art,mask:draftRexCareAnchor(art,initial,age,sex,f)})}
 function anchorOf(f){if(f>=36&&f<=43)return [36,37,37,36,40,41,40,41][f-36];if(f>=32&&f<=35)return 32;if(f>=60&&f<=63)return 60;if(f>=64&&f<=69)return 66;if(f>=70)return 70;return 0}
 const motionSeeds=new Map(),motionCycles=[[6,7,8,9,10,11],[48,49,50,51,52,53]];
 if(age===0)for(const cycle of motionCycles)for(const f of cycle){
  const art=frame(f),ref=anchors.get(anchorOf(f));
  motionSeeds.set(f,{art,mask:registerRexGaitMask(ref.art,ref.mask,art,age).mask});
 }
 for(let f=0;f<84;f++){
  const art=frame(f),anchor=anchorOf(f),ref=anchors.get(anchor);
  const seed=motionSeeds.get(f),registered=seed||f===anchor?null:registerRexGaitMask(ref.art,ref.mask,art,age);
  const m=seed?seed.mask.slice():registered?registered.mask:ref.mask.slice();
  let cycleConsensus={added:0,protectedPixels:0};
  if(seed){
   const cycle=motionCycles.find(c=>c.includes(f)),i=cycle.indexOf(f);
   const p=motionSeeds.get(cycle[(i+cycle.length-1)%cycle.length]),n=motionSeeds.get(cycle[(i+1)%cycle.length]);
   const before=registerRexGaitMask(p.art,p.mask,art,age).mask,after=registerRexGaitMask(n.art,n.mask,art,age).mask;
   cycleConsensus=recoverBabyCycleConsensus(art,m,before,after);
  }
  // Closed eyes during sleeping poses are not assigned an iris mask.
  if(anchor===32)for(let i=0;i<m.length;i+=4)if(m[i]===5){m[i]=0;m[i+3]=255}
  refineBabyDrinkEyes(art,m,age,f);
  const tailRefinement=refineRexSideTail(art,m,age,f);
  const feetRefinement=refineRexSideFeet(art,m,age,f);
  const muzzleRefinement=refineRexMuzzle(art,m,age,f);
  const bellyJoinRefinement=refineRexBellyJoin(art,m,age,f);
  const babySkinRefinement=refineBabySkinGaps(art,m,age,f),classification=rexMaskCoverage(art,m);
  const counts=validateRexZoneMask(art,m,160,144),p={skin:'#20b6aa',crest:'#df3a35',spots:'#382932',belly:'#f5df25',eyes:'#945bd4'},a=auditRexZoneChange(art,applyRexZonePalette(art,m,160,144,p),m,p);
  let solid=0;for(let i=3;i<art.length;i+=4)if(art[i]>=8)solid++;
  const assigned=Object.values(counts).reduce((n,c)=>n+c,0);
  report.push({frame:f,anchor,tailRefinement,feetRefinement,muzzleRefinement,bellyJoinRefinement,babySkinRefinement,cycleConsensus,classification,assigned,solid,coverage:Math.round(1000*assigned/Math.max(1,solid))/1000,counts,audit:a});
  for(let y=0;y<144;y++)mask.set(m.subarray(y*640,(y+1)*640),((Math.floor(f/6)*144+y)*w+f%6*160)*4);
 }
 const cycles=[[0,1,2,3],[6,7,8,9,10,11],[14,15,16,17],[24,25,26,27],[28,29,30,31],[32,33,34,35],[36,37,38,39],[40,41,42,43],[44,45,46,47],[48,49,50,51,52,53],[54,55,56,57],[66,67,68,69],[70,71,72,73],[78,79,80,81]];
 const transitions=[];for(const cycle of cycles)for(let i=0;i<cycle.length;i++){const a=report[cycle[i]],b=report[cycle[(i+1)%cycle.length]];const changes={};for(const zone of Object.keys(a.counts)){const x=a.counts[zone]/Math.max(a.solid,1),y=b.counts[zone]/Math.max(b.solid,1);changes[zone]=Math.round(1000*Math.abs(x-y))/1000;}transitions.push({from:a.frame,to:b.frame,changes,review:Object.entries(changes).filter(([z,n])=>n>(z==='eyes'?.015:.075)).map(([z])=>z)});}
 return {mask,report,transitions};
}
export {buildRexDraftAtlas,refineRexBellyJoin,refineBabySkinGaps,rexMaskCoverage,recoverBabyCycleConsensus};