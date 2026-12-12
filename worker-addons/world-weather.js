// Adapted in-game conditions from public METAR airport observations.
// Source: https://aviationweather.gov/data/api/ (NWS Aviation Weather Center).
const WORLD_WEATHER_SOURCE = 'https://aviationweather.gov/api/data/metar?ids=LEVC&format=json';
const WORLD_WEATHER_STATION = 'Valencia (LEVC)';
const WORLD_WEATHER_MAX_AGE = 95 * 60 * 1000;
const WORLD_WEATHER_INTERVAL = 3 * 60 * 1000;
const WORLD_WEATHER_DAY = 86400000;
function worldSolarWindow(epoch) {
 const d=new Date(epoch),year=d.getUTCFullYear(),midnight=Date.UTC(year,d.getUTCMonth(),d.getUTCDate());
 const day=1+Math.round((midnight-Date.UTC(year,0,1))/WORLD_WEATHER_DAY);
 const yearDays=(Date.UTC(year+1,0,1)-Date.UTC(year,0,1))/WORLD_WEATHER_DAY;
 const theta=2*Math.PI/yearDays*(day-1);
 const eq=229.18*(.000075+.001868*Math.cos(theta)-.032077*Math.sin(theta)-.014615*Math.cos(2*theta)-.040849*Math.sin(2*theta));
 const decl=.006918-.399912*Math.cos(theta)+.070257*Math.sin(theta)-.006758*Math.cos(2*theta)+.000907*Math.sin(2*theta)-.002697*Math.cos(3*theta)+.00148*Math.sin(3*theta);
 const rad=Math.PI/180,lat=39.489*rad,lon=-.482;
 const ha=Math.acos(Math.max(-1,Math.min(1,Math.cos(90.833*rad)/(Math.cos(lat)*Math.cos(decl))-Math.tan(lat)*Math.tan(decl))))/rad;
 const noon=720-4*lon-eq;
 return [Math.round(midnight+(noon-4*ha)*60000),Math.round(midnight+(noon+4*ha)*60000)];
}
function worldMetarWeather(raw,now){
 if(raw?.icaoId!=='LEVC')return null;
 const observedAt=Number(raw.obsTime)*1000||Date.parse(raw.reportTime);
 if(!Number.isFinite(observedAt)||observedAt>now+5*60000||now-observedAt>WORLD_WEATHER_MAX_AGE)return null;
 const wx=String(raw.wxString||'')||String(raw.rawOb||'').split(' RMK ')[0].split(/\s+/).filter(x=>/^[-+]?(?:VC)?(?:MI|PR|BC|DR|BL|SH|TS|FZ|DZ|RA|SN|SG|IC|PL|GR|GS|UP|BR|FG|FU|VA|DU|SA|HZ|PY|PO|SQ|FC|SS|DS)+$/.test(x)).join(' ');
 // Map reported phenomena onto the existing game effects. METAR doesn't
 // provide mm/hour: wetness below is a gameplay signal, not a measured rate.
 const covers={CAVOK:4,CLR:4,SKC:4,NSC:9,NCD:9,FEW:20,SCT:48,BKN:78,OVC:100,VV:100};
 const clouds=Array.isArray(raw.clouds)?raw.clouds:[];
 const cover=Math.max(covers[raw.cover]||0,...clouds.map(x=>covers[x?.cover]||0));
 let code=cover>=76?3:cover>=39?2:cover>=14?1:0,wetness=0;
 if(/TS/.test(wx)){code=/GR|GS/.test(wx)?96:95;wetness=/RA|SN|GR|GS/.test(wx)?2:0;}
 else if(/SN|SG|PL/.test(wx)){code=wx.includes('+')?75:wx.includes('-')?71:73;wetness=1.6;}
 else if(/RA|DZ/.test(wx)){
  const shower=/SH/.test(wx),drizzle=/DZ/.test(wx)&&!/RA/.test(wx),heavy=wx.includes('+'),light=wx.includes('-');
  code=drizzle?(heavy?55:light?51:53):shower?(heavy?82:light?80:81):(heavy?65:light?61:63);wetness=heavy?2.4:light?.65:1.6;
 }else if(/FG|BR|HZ/.test(wx)){code=45;}
 const numeric=x=>x==null||x===''||!Number.isFinite(Number(x))?null:Number(x);
 const knots=numeric(raw.wspd),gust=numeric(raw.wgst),dir=numeric(raw.wdir);
 return {observedAt,weather_code:code,cloud_cover:cover,temperature_2m:numeric(raw.temp),
  wind_speed_10m:knots==null?null:Math.round(knots*1.852),wind_gust_10m:gust==null?null:Math.round(gust*1.852),
  wind_direction_10m:dir,precipitation:wetness};
}
async function dinomundoWeatherSnapshot(room){
 const key='world-weather-valencia-v1',now=Date.now();
 let cache=room.worldWeatherCache;
 if(!cache){
  cache=await room.ctx.storage.get(key)||{};
  if(!room.worldWeatherCache)room.worldWeatherCache=cache;else cache=room.worldWeatherCache;
 }
 if(now>=(cache.nextTryAt||0)){
  if(!room.worldWeatherFetch)room.worldWeatherFetch=(async()=>{
   const fresh={...cache,nextTryAt:now+WORLD_WEATHER_INTERVAL};
   try{
    const res=await fetch(WORLD_WEATHER_SOURCE,{headers:{Accept:'application/json','User-Agent':'Tamagotchi/1.0 (shared in-game weather)'},signal:AbortSignal.timeout(7000)});
    if(!res.ok)throw Error('METAR '+res.status);
    const rows=await res.json();
    const weather=Array.isArray(rows)?rows.map(x=>worldMetarWeather(x,now)).filter(Boolean).sort((a,b)=>b.observedAt-a.observedAt)[0]:null;
    if(weather&&(!cache.latest||weather.observedAt>cache.latest.observedAt)){
     fresh.previous=cache.latest||null;fresh.latest=weather;
     fresh.effectiveAt=cache.latest?Math.ceil((now+55000)/60000)*60000:now;
    }
   }catch(error){console.warn('world_weather_upstream',String(error));}
   await room.ctx.storage.put(key,fresh);room.worldWeatherCache=fresh;return fresh;
  })().finally(()=>{room.worldWeatherFetch=null;});
  cache=await room.worldWeatherFetch;
 }
 const serverNow=Date.now(),valid=x=>x&&serverNow-x.observedAt<=WORLD_WEATHER_MAX_AGE?x:null;
 const solar=[-1,0,1,2].map(n=>worldSolarWindow(serverNow+n*WORLD_WEATHER_DAY));
 return new Response(JSON.stringify({version:1,station:WORLD_WEATHER_STATION,source:'NOAA/NWS Aviation Weather Center',
   serverNow,solar,latest:valid(cache.latest),previous:valid(cache.previous),effectiveAt:cache.effectiveAt||serverNow,maxAgeMs:WORLD_WEATHER_MAX_AGE}),
  {headers:{'content-type':'application/json; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff'}});
}
