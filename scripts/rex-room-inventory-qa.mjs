import {readFileSync} from 'node:fs';
const s=readFileSync(new URL('../src/game.js',import.meta.url),'utf8');
const extract=(a,b)=>{let i=s.indexOf(a),j=s.indexOf(b,i);if(i<0||j<0)throw Error(a);return s.slice(i,j)};
const f=new Function(extract('const ROOM_CATALOG=','const ROOM_PAINT=')+extract('const HOME_DOOR_X=','function visibleRoomFurnitureY(')+extract('function confineRoomFurniture(','const ROOM_PICTURE=')+'return {ROOM_CATALOG,confineRoomFurniture};')();
const checks={fifteen:Object.keys(f.ROOM_CATALOG).length===15,defaultsFinite:Object.entries(f.ROOM_CATALOG).every(([k,v])=>Object.values(f.confineRoomFurniture(k,v[3],v[4])).every(Number.isFinite)),dragClamp:Object.keys(f.ROOM_CATALOG).every(k=>{const p=f.confineRoomFurniture(k,-999,9999);return p.x>=1270&&p.x<=1930&&p.y<=461}),floorAndWall:Object.keys(f.ROOM_CATALOG).every(k=>{const p=f.confineRoomFurniture(k,1600,220);return f.ROOM_CATALOG[k][5]!=='wall'||p.y<440})};
console.log(checks);if(Object.values(checks).some(v=>!v))process.exitCode=1;
