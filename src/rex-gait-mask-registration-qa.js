// Conservative block registration for draft masks on walking/running frames.
// Unknown or inconsistent pixels are left protected. Never treats drafts as approved artwork.
// Recover missing baby labels at block boundaries using independent
// neighboring flow estimates. Require exact agreement on anatomical zone,
// close painted color and opacity; a competing label vetoes recovery.
function recoverRexFlowGaps(ref,mask,target,out,flow,cols,rows,step,w,h){
 let recovered=0,protectedRecovered=0;
 for(let y=0;y<h;y++)for(let x=0;x<w;x++){
  const i=(y*w+x)*4;if(target[i+3]<128||out[i+3])continue;
  const bx=Math.floor(x/step),by=Math.floor(y/step),votes=new Map(),offsets=new Set();
  let conflict=false;
  for(let yy=Math.max(0,by-1);yy<=Math.min(rows-1,by+1);yy++)for(let xx=Math.max(0,bx-1);xx<=Math.min(cols-1,bx+1);xx++){
   const f=flow[yy*cols+xx];if(!f||f.err>32)continue;
   const sx=x+f.dx,sy=y+f.dy;if(sx<0||sy<0||sx>=w||sy>=h)continue;
   const j=(sy*w+sx)*4;if(!mask[j+3]||ref[j+3]<128||Math.abs(target[i+3]-ref[j+3])>50)continue;
   const d=(Math.abs(target[i]-ref[j])+Math.abs(target[i+1]-ref[j+1])+Math.abs(target[i+2]-ref[j+2]))/3;
   if(d>22)continue;
   const id=mask[j];
   if(votes.size&&!votes.has(id)){conflict=true;break;}
   votes.set(id,(votes.get(id)??0)+1);offsets.add(f.dx+','+f.dy);
  }
  if(conflict||votes.size!==1)continue;
  const [id,count]=votes.entries().next().value;
  if(count<3||offsets.size<2)continue;
  out[i]=id;out[i+3]=255;if(id===0)protectedRecovered++;else recovered++;
 }
 return {recovered,protectedRecovered};
}
function registerRexGaitMask(ref,mask,target,age,w=160,h=144){
 if(ref.length!==w*h*4||target.length!==ref.length||mask.length!==ref.length)throw Error('Invalid frame');
 const out=new Uint8ClampedArray(ref.length),step=8,cols=Math.ceil(w/step),rows=Math.ceil(h/step),flow=[];
 const limit=age===0?12:10;
 function compare(x,y,dx,dy){let err=0,n=0,solid=0;for(let yy=-4;yy<=4;yy+=2)for(let xx=-4;xx<=4;xx+=2){const tx=x+xx,ty=y+yy,sx=tx+dx,sy=ty+dy;if(tx<0||ty<0||tx>=w||ty>=h||sx<0||sy<0||sx>=w||sy>=h)continue;const i=(ty*w+tx)*4,j=(sy*w+sx)*4,ta=target[i+3],sa=ref[j+3];if(ta<20&&sa<20)continue;n++;err+=Math.abs(ta-sa)*.7;if(ta>100&&sa>100){solid++;err+=(Math.abs(target[i]-ref[j])+Math.abs(target[i+1]-ref[j+1])+Math.abs(target[i+2]-ref[j+2]))/3;}}return n>=5&&solid>=3?err/n+.42*(Math.abs(dx)+Math.abs(dy)):Infinity}
 for(let by=0;by<rows;by++)for(let bx=0;bx<cols;bx++){const x=Math.min(w-1,bx*step+4),y=Math.min(h-1,by*step+4);let best={err:Infinity,dx:0,dy:0};for(let dy=-limit;dy<=limit;dy+=2)for(let dx=-limit;dx<=limit;dx+=2){const err=compare(x,y,dx,dy);if(err<best.err)best={err,dx,dy}}flow.push(best)}
 let assigned=0,unassigned=0,uncertain=0,solid=0,protectedPixels=0;
 for(let y=0;y<h;y++)for(let x=0;x<w;x++){const i=(y*w+x)*4;if(target[i+3]<8)continue;solid++;const bx=Math.floor(x/step),by=Math.floor(y/step),f=flow[by*cols+bx];if(f.err>40){unassigned++;continue}
 const sx=x+f.dx,sy=y+f.dy;if(sx<0||sy<0||sx>=w||sy>=h){unassigned++;continue}
 const j=(sy*w+sx)*4,id=mask[j];if(!mask[j+3]||ref[j+3]<16){unassigned++;continue}
 // Protect high-contrast boundaries, and do not transfer a zone from a poor color match.
 const d=(Math.abs(target[i]-ref[j])+Math.abs(target[i+1]-ref[j+1])+Math.abs(target[i+2]-ref[j+2]))/3;
 if(d>45){unassigned++;continue}
 // Preserve an explicit protected label (ID 0 with coverage), distinct
 // from a missing label. Later gap repair must not repaint these pixels.
 if(id===0){if(d<=24){out[i+3]=255;protectedPixels++;}else unassigned++;continue;}
 let agreement=0,total=0;for(const [xx,yy] of [[bx-1,by],[bx+1,by],[bx,by-1],[bx,by+1]]){if(xx<0||yy<0||xx>=cols||yy>=rows)continue;const q=flow[yy*cols+xx];if(q.err>40)continue;const px=x+q.dx,py=y+q.dy;if(px<0||px>=w||py<0||py>=h)continue;total++;if(mask[(py*w+px)*4]===id)agreement++}
 if(id!==1&&total&&agreement===0){uncertain++;unassigned++;continue}
 out[i]=id;out[i+3]=255;assigned++;
 }
 const repair=age===0?recoverRexFlowGaps(ref,mask,target,out,flow,cols,rows,step,w,h):{recovered:0,protectedRecovered:0};
 assigned+=repair.recovered;protectedPixels+=repair.protectedRecovered;unassigned=Math.max(0,unassigned-repair.recovered-repair.protectedRecovered);
 return {mask:out,assigned,unassigned,uncertain,solid,protectedPixels,...repair};
}
export {registerRexGaitMask,recoverRexFlowGaps};
