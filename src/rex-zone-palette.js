/* CapuRex: explicit, exclusive anatomy masks. No hue-based guessing.
 * Mask encoding per pixel: R=zone ID (0 protected, 1 skin, 2 crest,
 * 3 spots, 4 belly including underside of tail, 5 iris), G=B=0,
 * A=coverage. Source alpha and unselected RGB are never modified.
 * Author masks on the final painted atlas; use lossless PNG, not WebP lossy.
 */
const REX_COLOR_ZONES=Object.freeze(['skin','crest','spots','belly','eyes']);
function normalizeRexPalette(value){
 const out={};
 for(const zone of REX_COLOR_ZONES){
  const hex=value?.[zone];
  if(typeof hex==='string'&&/^#[a-f0-9]{6}$/i.test(hex))out[zone]=hex.toLowerCase();
 }
 return out;
}
function rexPaletteKey(value){
 const p=normalizeRexPalette(value);
 return REX_COLOR_ZONES.map(k=>p[k]||'-').join('/');
}
function validateRexZoneMask(source,mask,width,height){
 if(!Number.isInteger(width)||!Number.isInteger(height)||width<=0||height<=0||source.length!==width*height*4||mask.length!==source.length)throw Error('Dimensiones de máscara incorrectas');
 const counts=[0,0,0,0,0,0];
 for(let i=0;i<mask.length;i+=4){
  const id=mask[i],alpha=mask[i+3];
  if(id>5||mask[i+1]!==0||mask[i+2]!==0)throw Error('Máscara inválida en píxel '+i/4);
  if(alpha&&id&&source[i+3]===0)throw Error('Máscara fuera del Rex en píxel '+i/4);
  if(id&&alpha)counts[id]++;
 }
 return Object.fromEntries(REX_COLOR_ZONES.map((z,i)=>[z,counts[i+1]]));
}
function applyRexZonePalette(source,mask,width,height,palette){
 validateRexZoneMask(source,mask,width,height);
 const p=normalizeRexPalette(palette),out=new Uint8ClampedArray(source);
 const luma=(r,g,b)=>.2126*r+.7152*g+.0722*b;
 const targets=[null,...REX_COLOR_ZONES.map(z=>{
  if(!p[z])return null;
  const rgb=[1,3,5].map(i=>parseInt(p[z].slice(i,i+2),16));
  return {rgb,l:luma(...rgb)};
 })];
 for(let i=0;i<out.length;i+=4){
  const target=targets[mask[i]],coverage=mask[i+3]/255;
  if(!target||!coverage||!source[i+3])continue;
  const L=luma(source[i],source[i+1],source[i+2]);
  // Transfer hue and saturation at the original painted luminance.
  // Shadows and highlights remain local to the same anatomical zone.
  for(let k=0;k<3;k++){
   const v=L<=target.l?target.rgb[k]*L/Math.max(1,target.l):target.rgb[k]+(255-target.rgb[k])*(L-target.l)/Math.max(1,255-target.l);
   out[i+k]=source[i+k]+(v-source[i+k])*coverage;
  }
 }
 return out;
}
function auditRexZoneChange(before,after,mask,palette){
 const p=normalizeRexPalette(palette);
 let changed=0,alphaChanges=0,outsideChanges=0;
 for(let i=0;i<before.length;i+=4){
  if(before[i+3]!==after[i+3])alphaChanges++;
  if(before[i]===after[i]&&before[i+1]===after[i+1]&&before[i+2]===after[i+2])continue;
  changed++;
  if(!mask[i+3]||!p[REX_COLOR_ZONES[mask[i]-1]])outsideChanges++;
 }
 return {changed,alphaChanges,outsideChanges};
}

export {REX_COLOR_ZONES,normalizeRexPalette,rexPaletteKey,validateRexZoneMask,applyRexZonePalette,auditRexZoneChange};
