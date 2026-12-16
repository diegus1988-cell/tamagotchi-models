// Conservative source-alpha QA for the eight current Rex atlases.
// Never infer background from RGB alone: dark claws and pale belly are art.
// Disconnected islands are candidates, not automatically approved deletions.
const W=160,H=144,N=W*H;
function components(alpha,threshold){
 const visited=new Uint8Array(N),regions=[];
 for(let i=0;i<N;i++){
  if(visited[i]||alpha[i]<threshold)continue;
  const pixels=[i];visited[i]=1;
  let left=W,right=0,top=H,bottom=0,mass=0;
  for(let k=0;k<pixels.length;k++){
   const j=pixels[k],x=j%W,y=Math.floor(j/W);
   left=Math.min(left,x);right=Math.max(right,x);top=Math.min(top,y);bottom=Math.max(bottom,y);mass+=alpha[j];
   for(let dy=-1;dy<=1;dy++)for(let dx=-1;dx<=1;dx++){
    const xx=x+dx,yy=y+dy;if(xx<0||xx>=W||yy<0||yy>=H)continue;
    const n=yy*W+xx;if(!visited[n]&&alpha[n]>=threshold){visited[n]=1;pixels.push(n);}
   }
  }
  regions.push({pixels,left,right,top,bottom,mass});
 }
 return regions.sort((a,b)=>b.mass-a.mass);
}
function auditRexAlphaFrame(art){
 if(art.length!==N*4)throw Error('Invalid Rex frame');
 const alpha=new Uint8Array(N);
 for(let i=0;i<N;i++)alpha[i]=art[i*4+3];
 const regions=components(alpha,1),main=regions[0],proposed=art.slice(),removed=new Uint8Array(N);
 const candidates=[];
 for(const region of regions.slice(1)){
  const width=region.right-region.left+1,height=region.bottom-region.top+1;
  // Only disconnected straight, border-touching strips qualify. A detached
  // claw, glint or decorative detail remains untouched for manual review.
  const edge=region.left===0||region.right===W-1;
  const strip=main&&main.pixels.length>=150&&edge&&width>=24&&height<=8&&width>=height*5;
  candidates.push({left:region.left,right:region.right,top:region.top,bottom:region.bottom,pixels:region.pixels.length,strip:!!strip});
  if(strip)for(const i of region.pixels){proposed.fill(0,i*4,i*4+4);removed[i]=1;}
 }
 // Check for a thin row extending to the cell edge while connected to the
 // Rex. Do not remove it automatically: it could be the tail itself.
 const connectedEdgeRuns=[];
 if(main)for(let y=0;y<H;y++){
  let run=0;while(run<W&&alpha[y*W+W-1-run])run++;
  if(run>=24&&run<=W-4)connectedEdgeRuns.push({y,from:W-run,to:W-1});
 }
 return {proposed,removed,mainPixels:main?.pixels.length??0,candidates,connectedEdgeRuns};
}
function auditRexSourceAtlas(data,width=960,height=1440){
 if(width!==960||height!==1440||data.length!==width*height*4)throw Error('Invalid source atlas');
 const proposed=data.slice(),report=[];
 for(let frame=0;frame<60;frame++){
  const x=frame%6*W,y=Math.floor(frame/6)*H,cell=new Uint8ClampedArray(N*4);
  for(let row=0;row<H;row++)cell.set(data.subarray(((y+row)*width+x)*4,((y+row)*width+x+W)*4),row*W*4);
  const a=auditRexAlphaFrame(cell);
  for(let row=0;row<H;row++)proposed.set(a.proposed.subarray(row*W*4,(row+1)*W*4),((y+row)*width+x)*4);
  report.push({frame,mainPixels:a.mainPixels,candidates:a.candidates,connectedEdgeRuns:a.connectedEdgeRuns,removed:a.removed.reduce((n,v)=>n+v,0)});
 }
 return {proposed,report,status:'draft-not-approved'};
}
export {auditRexAlphaFrame,auditRexSourceAtlas};
