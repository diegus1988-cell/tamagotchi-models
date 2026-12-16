// Draft anatomical anchors for the current Rex's radically different poses.
// Coordinates refer to final 160x144 frames, not the original source sheet.
// Sleeping eyes are intentionally protected: no visible iris.
const ellipse=(x,y,cx,cy,rx,ry)=>((x-cx)/rx)**2+((y-cy)/ry)**2<=1;
function insideRexPolygon(x,y,p){let on=false;for(let i=0,j=p.length-1;i<p.length;j=i++){const [a,b]=p[i],[c,d]=p[j];if((b>y)!==(d>y)&&x<(c-a)*(y-b)/(d-b)+a)on=!on}return on}
function draftRexSpecialMask(a,age,sex,frame){
 if(a.length!==160*144*4||age<0||age>3||!['macho','hembra'].includes(sex)||![32,60,66,70].includes(frame))throw Error('Pose not supported');
 const baby=age===0,elder=age===3,m=new Uint8ClampedArray(a.length);
 // Separate anchors for each age family, with smaller corrections for the older head.
 const profile=frame===32?{
  crest:baby?[[29,50],[34,35],[48,25],[67,24],[76,15],[87,10],[101,10],[110,16],[108,22],[96,20],[83,22],[75,30],[59,32],[44,39],[35,52]]:[[20,49],[29,34],[45,22],[65,18],[86,18],[97,14],[112,15],[122,24],[116,29],[105,23],[91,26],[77,27],[61,28],[45,34],[32,43],[25,54]],
  belly:baby?[[30,59],[44,63],[61,65],[80,64],[91,60],[103,57],[111,50],[131,48],[129,62],[116,66],[99,68],[79,73],[54,74],[36,69]]:[[22,57],[34,62],[52,64],[72,64],[91,61],[105,55],[116,49],[136,51],[133,62],[119,67],[99,70],[77,73],[51,74],[32,68]],
  eye:null,spots:baby?[94,41,12,10]:[111,38,12,11],protect:[baby?[94,66,20,7]:[90,65,21,7],baby?[112,57,15,4]:[126,55,14,4],baby?[94,33,12,8]:[110,31,13,8]]
 }:frame===66?{
  crest:baby?[[54,55],[54,40],[65,30],[79,27],[95,29],[107,36],[111,52],[103,43],[95,36],[81,35],[66,38],[58,48]]:[[70,52],[71,38],[80,31],[95,30],[108,35],[115,47],[108,43],[99,37],[86,37],[77,44]],
  belly:baby?[[69,74],[82,79],[94,75],[96,95],[93,109],[85,116],[73,112],[67,98]]:[[83,64],[96,68],[106,64],[103,90],[100,104],[91,110],[83,104],[79,86]],
  eyes:baby?[[65,51,5,7],[97,51,5,7]]:[[83,43+(elder?3:0),4,5],[103,43+(elder?3:0),4,5]],spots:baby?[80,62,23,9]:[94,54,18,8],protect:baby?[[81,70,19,6],[61,126,12,6],[95,126,12,6],[105,87,9,7]]:[[94,59,15,4],[68,126,12,6],[104,126,12,6],[111,79,8,7]]
 }:{
  crest:baby?[[61,71],[61,58],[71,48],[85,43],[99,46],[110,56],[112,66],[104,60],[94,52],[82,51],[70,55],[65,66]]:[[72,64],[73,52],[84,44],[96,44],[108,49],[116,58],[110,64],[102,54],[90,52],[81,56],[77,65]],
  belly:baby?[[76,83],[89,88],[101,83],[101,98],[94,110],[88,119],[78,116],[72,104],[70,94]]:[[85,76],[98,81],[110,76],[107,94],[104,106],[97,115],[86,115],[81,104],[81,90]],
  eyes:baby?(frame===60?[[73,75,5,5],[97,75,5,5]]:[[95,69,5,5],[112,69,3,4]]):(frame===60?[[84,65,4,5],[103,65,4,5]]:[[103,62,4,5],[115,62,3,4]]),
  spots:baby?[87,77,18,10]:[95,70,17,9],protect:baby?[[87,87,15,5],[70,122,15,9],[103,122,15,9],[94,104,9,7]]:[[97,78,15,4],[78,125,13,7],[111,125,13,7],[100,107,9,7]]
 };
 for(let y=0;y<144;y++)for(let x=0;x<160;x++){
  const i=(y*160+x)*4;if(a[i+3]<8)continue;
  const r=a[i],g=a[i+1],b=a[i+2];const X=x+.5+(sex==='hembra'&&!baby&&x>100?1:0),Y=y+.5;
  let id=1;
  if(profile.protect.some(e=>ellipse(X,Y,...e)))id=0;
  else if(profile.eyes?.some(e=>ellipse(X,Y,...e)))id=r>100&&r>g*1.14&&g>b*1.15&&r-g>20?5:0;
  else if(ellipse(X,Y,...profile.spots)&&r<185&&r-g>40&&g<115)id=3;
  else if(insideRexPolygon(X,Y,profile.crest))id=2;
  else if(insideRexPolygon(X,Y,profile.belly))id=4;
  m[i]=id;m[i+3]=255;
 }return m;
}
export {draftRexSpecialMask};
