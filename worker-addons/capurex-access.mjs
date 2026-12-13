/** Public-only CapuRex entry. It never proxies player data, chats, or payment APIs. */
const GAME='https://tamagotchi-3d.lalibertadmovil.workers.dev';
const transparent=new Set(['/capurex.webmanifest','/art/brand/capurex-192.png','/art/brand/capurex-512.png','/art/brand/capurex-logo.jpg','/api/game/bot-launch']);
const alias=new Set(['/','/acceso','/acceso/','/instalar']);
const boot=new Set(['/jugar','/jugar/','/game','/index.html']);
const flags=['plaza','inbox','chat','private'];
const redirect=location=>new Response(null,{status:302,headers:{location,'cache-control':'no-store','referrer-policy':'no-referrer'}});
export default {
 async fetch(request,env){
  const u=new URL(request.url),path=u.pathname;
  if(!['GET','HEAD'].includes(request.method))return new Response('Método no permitido',{status:405,headers:{allow:'GET, HEAD'}});
  if(boot.has(path)){
   // Keep the original origin so returning standalone players keep local saves.
   const target=new URL('/jugar',GAME);
   for(const flag of flags)if(u.searchParams.get(flag)==='1')target.searchParams.set(flag,'1');
   return redirect(target.href);
  }
  if(['/invitar','/ir-a-telegram','/telegram','/plaza'].includes(path)){
   let target=null;
   try{
    const live=await env.GAME.fetch(new Request(GAME+'/api/game/bot-launch'));
    const data=live.ok?await live.json():null;
    if(/^https:\/\/t\.me\/[a-zA-Z0-9_]{5,32}\?start=(?:capurex|dinomundo)$/.test(data?.url||'')){
     target=new URL(data.url);target.searchParams.set('start',path==='/plaza'?'plaza':'capurex');
    }
   }catch(_){}
   if(target)return redirect(target.href);
   return redirect(GAME+'/ir-a-telegram'+(path==='/plaza'?'?plaza=1':''));
  }
  if(alias.has(path)||transparent.has(path)){
   try{
    const upstream=await env.GAME.fetch(new Request(new URL(alias.has(path)?'/acceso':path,GAME)));
    const headers=new Headers(upstream.headers);
    headers.delete('set-cookie');headers.set('x-content-type-options','nosniff');
    const body=request.method==='HEAD'?null:upstream.body;
    if(!body)void upstream.body?.cancel().catch(()=>{});
    return new Response(body,{status:upstream.status,headers});
   }catch(_){return new Response('No se pudo abrir CapuRex. Inténtalo de nuevo.',{status:503,headers:{'cache-control':'no-store'}});}
  }
  return new Response('No encontrado',{status:404});
 }
};
