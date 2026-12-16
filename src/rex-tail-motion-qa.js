// Candidate tail-only motion for the current Rex. Uses authored anatomy
// ownership, not a hue threshold or a full-character affine transform.
// Isolated QA: the caller must provide a reviewed per-pixel tail region.
const W=160,H=144;
function rexTailOffset(x,root,tip,amplitude,phase){
 if(![x,root,tip,amplitude,phase].every(Number.isFinite)||tip>=root)throw Error('Invalid tail rig');
 const t=Math.max(0,Math.min(1,(root-x)/(root-tip)));
 return Math.sin(phase)*amplitude*t*t*(3-2*t);
}
function deformRexTail(art,mask,tail,{root,tip,amplitude=2,phase=0}){
 if(art.length!==W*H*4||mask.length!==art.length||tail.length!==W*H)throw Error('Invalid tail image');
 if(!Number.isFinite(amplitude)||Math.abs(amplitude)>4)throw Error('Unsafe tail amplitude');
 const out=art.slice(),zones=mask.slice();
 // Only clear authored tail pixels. All non-tail pixels, including legs,
 // remain exactly identical, even if a displaced tail would overlap them.
 for(let i=0;i<tail.length;i++)if(tail[i]&&i%W<root){out.fill(0,i*4,i*4+4);zones.fill(0,i*4,i*4+4);}
 for(let x=0;x<W;x++){
  if(x>=root)continue;
  const shift=Math.round(rexTailOffset(x,root,tip,amplitude,phase));
  for(let y=0;y<H;y++){
   const i=y*W+x,j=(y-shift)*W+x;
   if(y-shift<0||y-shift>=H||!tail[j]||!art[j*4+3])continue;
   if(!tail[i]&&art[i*4+3])continue;
   out.set(art.subarray(j*4,j*4+4),i*4);
   zones.set(mask.subarray(j*4,j*4+4),i*4);
  }
 }
 return {art:out,mask:zones};
}
function rexTailIdlePhase(frame,age){
 if(!Number.isInteger(frame)||frame<0||frame>3||!Number.isInteger(age)||age<0||age>3)throw Error('Invalid idle frame');
 return {phase:frame*Math.PI/2,amplitude:[2,2.5,2.25,1.5][age]};
}
export {rexTailOffset,deformRexTail,rexTailIdlePhase};
