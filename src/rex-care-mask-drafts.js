// Provisional anatomical anchors for eating and drinking. Rendered atlas 249.
// Head masks follow the lowered jaw, rather than a standing-head registration.
const careHeads=[[[64,36,134,91,92,62,81,79,103],[64,44,134,98,93,69,87,79,106],[64,49,134,101,91,76,88,79,106],[64,54,134,104,92,81,91,79,109]],[[103,47,155,78,129,56,70,102,88],[101,57,155,83,128,64,76,102,88],[101,64,155,85,128,72,80,102,89],[102,69,155,87,127,76,83,102,91]],[[104,38,156,76,128,48,66,103,87],[104,47,156,82,129,56,73,103,90],[104,53,156,87,130,65,79,103,91],[104,58,156,89,130,69,83,103,91]],[[103,48,154,91,128,62,81,102,102],[103,57,154,95,129,70,87,102,103],[103,64,154,98,129,77,91,102,103],[103,68,154,100,129,82,94,102,104]]];
function careInside(x,y,p){let on=false;for(let i=0,j=p.length-1;i<p.length;j=i++){const [a,b]=p[i],[c,d]=p[j];if((b>y)!==(d>y)&&x<(c-a)*(y-b)/(d-b)+a)on=!on}return on}
function draftRexCareAnchor(art,bodyMask,age,sex,frame){
 const k=[36,37,40,41].indexOf(frame);if(k<0||!careHeads[age]||art.length!==92160||bodyMask.length!==art.length)throw Error('Care anchor not supported');
 const [l,t,r,b,ex,ey,my,nx,ny]=careHeads[age][k],baby=age===0,shift=sex==='hembra'&&!baby?1:0,mask=bodyMask.slice();
 const inEll=(x,y,cx,cy,rx,ry)=>((x-cx)/rx)**2+((y-cy)/ry)**2<=1;
 const crest=[[l,t+12],[l+5,t+4],[ex-3,t],[ex+8,t],[r-8,t+8],[r-9,t+13],[ex+4,t+8],[l+9,t+13],[l+3,t+21]];
 const ventral=[[l+7,my-1],[ex-4,my+3],[r-1,my-4],[r,b],[ex+1,b+1],[nx+6,ny-4],[nx,ny],[nx-6,ny-2],[nx-4,my+5]];
 for(let y=0;y<144;y++)for(let x=0;x<160;x++){
  const i=(y*160+x)*4;if(art[i+3]<8||x<l-4||x>r+2||y<t-3||y>Math.max(b,ny)+2)continue;
  const X=x+.5+shift,Y=y+.5,rr=art[i],gg=art[i+1],bb=art[i+2];
  // Do not paint visible whites, pupil, nostril, teeth or mouth opening.
  const eye=inEll(X,Y,ex,ey,baby?10:6,baby?11:6),mouth=Y>=my-3&&Y<=my+2&&X>ex+7&&rr-gg>24&&gg<110;
  const isPupil=rr<90&&gg<80&&bb<75,isWhite=rr>210&&gg>175&&bb>135;
  let id=1;
  if(eye)id=!isPupil&&!isWhite&&rr>100&&rr>gg*1.14&&gg>bb*1.15&&rr-gg>20?5:0;
  else if(mouth||isWhite||isPupil&&X>r-16)id=0;
  else if(inEll(X,Y,l+13,my-7,baby?12:9,8)&&rr<185&&rr-gg>40&&gg<115)id=3;
  else if(careInside(X,Y,crest))id=2;
  else if(careInside(X,Y,ventral))id=4;
  // Preserve the registered body mask below the neck rather than extending it into claws.
  if(Y>my+4&&X>nx+9&&Y>b)continue;
  mask[i]=id;mask[i+3]=255;
 }
 return mask;
}
export {draftRexCareAnchor};