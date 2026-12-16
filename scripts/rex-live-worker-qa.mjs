import {liveRexAppearanceUpdate,liveRexPublicAppearance} from '../src/rex-live-worker-patch.js';
const rev='test-revision', p={uid:'a',color:'#123456',name:'Rex'}, data={rexAppearanceRevision:rev,rexPalette:{skin:p.color,crest:'#ABCDEF',spots:'#ff0000',belly:'#ffff00',eyes:'#0000ff'},uid:'b',name:'Other'};
const eq=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const checks={};
checks.disabled=!liveRexAppearanceUpdate(p,data,'')&&!p.rexPalette;
checks.wrongRevision=!liveRexAppearanceUpdate(p,data,'old');
checks.valid=liveRexAppearanceUpdate(p,data,rev)&&p.rexPalette.crest==='#abcdef';
checks.identityPreserved=p.uid==='a'&&p.name==='Rex'&&p.color==='#123456';
checks.publicOnly=Object.keys(liveRexPublicAppearance(p,rev)).join()==='rexPalette,rexAppearanceRevision';
checks.reconnectSnapshot=eq(liveRexPublicAppearance(JSON.parse(JSON.stringify(p)),rev),liveRexPublicAppearance(p,rev));
checks.oldClientPreserves=!liveRexAppearanceUpdate(p,{x:10},rev)&&p.rexPalette.eyes==='#0000ff';
checks.skinSpoofRejected=!liveRexAppearanceUpdate(p,{...data,rexPalette:{skin:'#000000'}},rev);
checks.invalidRejected=!liveRexAppearanceUpdate(p,{...data,rexPalette:{eyes:'bad'}},rev);
checks.extraRejected=!liveRexAppearanceUpdate(p,{...data,rexPalette:{name:'#ffffff'}},rev);
checks.reset=liveRexAppearanceUpdate(p,{...data,rexPalette:{belly:'#ffffff'}},rev)&&!('crest' in p.rexPalette)&&p.rexPalette.belly==='#ffffff';
checks.noStaleBroadcast=eq(liveRexPublicAppearance(p,'old'),{});

console.log(checks);if(Object.values(checks).some(v=>!v))process.exitCode=1;
