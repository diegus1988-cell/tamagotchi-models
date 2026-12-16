// Shared render keys for the valley, remote pets and both rally renderers.
// Until the exact assets are approved, use the existing skin-only appearance.
import {canUseRexZoneAssets,readRexPeerAppearance,appearanceTextureKey} from './rex-appearance-contract.js';
import {applyRexZonePalette,auditRexZoneChange} from './rex-zone-palette.js';
const stages=['Bebé','Joven','Adulto','Anciano'];
const scales=[.96,1.08,1.21,1.23];
export function resolveRexRenderLook(peer,manifest,revision){
 const stage=stages.includes(peer?.stage)?peer.stage:'Bebé';
 const variant=['female','hembra'].includes(peer?.sex)?'hembra':'macho';
 const approved=canUseRexZoneAssets(manifest,revision)&&peer?.rexAppearanceRevision===revision;
 const appearance=readRexPeerAppearance(peer,manifest,revision);
 const skin=appearance.color||'#70b8a0';
 const base='peer-rex-'+stages.indexOf(stage)+'-'+variant+'-'+skin.slice(1);
 const palette=approved?{...appearance.rexPalette,skin}:{skin};
 return {stage,variant,scale:scales[stages.indexOf(stage)],skin,palette,revision:approved?revision:null,key:approved?base+'-'+appearanceTextureKey(stage,variant,{color:skin,rexPalette:palette},revision):base};
}
// A failed mask must never partially change the canvas. Apply to a detached
// pixel buffer and commit only after the dimensions and isolation are checked.
export function paintRexVerifiedPixels(ctx,look,mask){
 if(!look?.revision||!mask||mask.revision!==look.revision||mask.stage!==look.stage||mask.variant!==look.variant)return false;
 const {width,height}=ctx.canvas;
 if(mask.width!==width||mask.height!==height)return false;
 try{
  const before=ctx.getImageData(0,0,width,height);
  const after=applyRexZonePalette(before.data,mask.data,width,height,look.palette);
  const audit=auditRexZoneChange(before.data,after,mask.data,look.palette);
  if(audit.alphaChanges||audit.outsideChanges)return false;
  const image=ctx.createImageData(width,height);image.data.set(after);ctx.putImageData(image,0,0);return true;
 }catch(_){return false;}
}
