import { unzipSync } from 'fflate';
import GtfsRealtimeBindings from 'gtfs-realtime-bindings';

const STATIC_GTFS_URL = 'https://www.data.gouv.fr/api/1/datasets/r/8d4c3e5c-1702-4649-b47a-b16c6016dcc6';
const REALTIME_URL = 'https://gtfs.bus-tracker.fr/gtfs-rt/chartres';
const CORS = { 'Access-Control-Allow-Origin':'*', 'Access-Control-Allow-Methods':'GET, OPTIONS', 'Access-Control-Allow-Headers':'Content-Type', 'Vary':'Origin' };

function responseJson(data, status=200, headers={}) {
  return new Response(JSON.stringify(data), { status, headers:{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store',...CORS,...headers} });
}
function parseCsv(text) {
  const rows=[]; let row=[], field='', quoted=false;
  for(let i=0;i<text.length;i++){
    const c=text[i];
    if(quoted){ if(c==='"' && text[i+1]==='"'){field+='"';i++;} else if(c==='"') quoted=false; else field+=c; }
    else if(c==='"') quoted=true;
    else if(c===','){row.push(field);field='';}
    else if(c==='\n'){row.push(field.replace(/\r$/,''));if(row.some(v=>v!==''))rows.push(row);row=[];field='';}
    else field+=c;
  }
  if(field!==''||row.length){row.push(field.replace(/\r$/,''));rows.push(row);}
  if(!rows.length)return [];
  const headers=rows.shift();
  return rows.map(values=>Object.fromEntries(headers.map((h,i)=>[h,values[i]??''])));
}
function parisDateParts(date=new Date()){
  const p=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Paris',year:'numeric',month:'2-digit',day:'2-digit',weekday:'short'}).formatToParts(date);
  const o=Object.fromEntries(p.map(x=>[x.type,x.value]));
  const weekdays={Mon:'monday',Tue:'tuesday',Wed:'wednesday',Thu:'thursday',Fri:'friday',Sat:'saturday',Sun:'sunday'};
  return {date:`${o.year}${o.month}${o.day}`, weekday:weekdays[o.weekday]};
}
function getActiveServices(calendar, exceptions, date, weekday){
  const active=new Set();
  for(const c of calendar){ if(c.start_date<=date && c.end_date>=date && c[weekday]==='1')active.add(c.service_id); }
  for(const x of exceptions){if(x.date===date){if(x.exception_type==='1')active.add(x.service_id);if(x.exception_type==='2')active.delete(x.service_id);}}
  return active;
}
function asNumber(value){const n=Number(value);return Number.isFinite(n)?n:null;}

async function loadGtfs() {
  const zipResponse=await fetch(STATIC_GTFS_URL, { headers:{'User-Agent':'Filibus3D/0.1 contact: open-data-reuse'} });
  if(!zipResponse.ok)throw new Error(`GTFS source HTTP ${zipResponse.status}`);
  const files=unzipSync(new Uint8Array(await zipResponse.arrayBuffer()));
  const read=(name)=>{const key=Object.keys(files).find(k=>k.toLowerCase().endsWith(`/${name}`)||k.toLowerCase()===name);return key?new TextDecoder().decode(files[key]):'';};
  const routes=parseCsv(read('routes.txt'));
  const stops=parseCsv(read('stops.txt'));
  const trips=parseCsv(read('trips.txt'));
  const stopTimes=parseCsv(read('stop_times.txt'));
  const shapes=parseCsv(read('shapes.txt'));
  const calendar=parseCsv(read('calendar.txt'));
  const calendarDates=parseCsv(read('calendar_dates.txt'));
  const {date,weekday}=parisDateParts();
  let services=getActiveServices(calendar,calendarDates,date,weekday);
  // Some feeds only publish calendar_dates; retain those explicitly active for the day.
  if(!calendar.length) services=new Set(calendarDates.filter(x=>x.date===date&&x.exception_type==='1').map(x=>x.service_id));
  const activeTrips=trips.filter(t=>services.has(t.service_id));
  const tripIds=new Set(activeTrips.map(t=>t.trip_id));
  const activeStopTimes=stopTimes.filter(t=>tripIds.has(t.trip_id)).map(t=>({trip_id:t.trip_id,stop_id:t.stop_id,stop_sequence:asNumber(t.stop_sequence),arrival_time:t.arrival_time,departure_time:t.departure_time})).sort((a,b)=>a.trip_id.localeCompare(b.trip_id)||a.stop_sequence-b.stop_sequence);
  const usedStops=new Set(activeStopTimes.map(t=>t.stop_id));
  const usedRoutes=new Set(activeTrips.map(t=>t.route_id));
  const usedShapes=new Set(activeTrips.map(t=>t.shape_id).filter(Boolean));
  const shapeMap={};
  for(const s of shapes){if(!usedShapes.has(s.shape_id))continue;(shapeMap[s.shape_id]??=[]).push([asNumber(s.shape_pt_lon),asNumber(s.shape_pt_lat),asNumber(s.shape_pt_sequence)]);}
  for(const key of Object.keys(shapeMap)){shapeMap[key]=shapeMap[key].filter(p=>p[0]!==null&&p[1]!==null).sort((a,b)=>(a[2]||0)-(b[2]||0)).map(p=>[p[0],p[1]]);}
  return {
    generatedAt:new Date().toISOString(),serviceDate:date,
    routes:routes.filter(r=>usedRoutes.has(r.route_id)).map(r=>({route_id:r.route_id,route_short_name:r.route_short_name,route_long_name:r.route_long_name,route_desc:r.route_desc,route_color:r.route_color,route_text_color:r.route_text_color})),
    stops:stops.filter(s=>usedStops.has(s.stop_id)).map(s=>({stop_id:s.stop_id,stop_name:s.stop_name,stop_lat:s.stop_lat,stop_lon:s.stop_lon,location_type:s.location_type,wheelchair_boarding:s.wheelchair_boarding})),
    trips:activeTrips.map(t=>({trip_id:t.trip_id,route_id:t.route_id,service_id:t.service_id,trip_headsign:t.trip_headsign,direction_id:t.direction_id,shape_id:t.shape_id})),
    stopTimes:activeStopTimes,shapes:shapeMap,
  };
}

async function handleGtfs(request, env, ctx){
  const cache= caches.default; const cacheKey=new Request(new URL('/_cache/gtfs-'+new Date().toISOString().slice(0,10),request.url));
  const cached=await cache.match(cacheKey); if(cached)return cached;
  try{
    const data=await loadGtfs();
    const res=responseJson(data,200,{'Cache-Control':'public, max-age=1800'});
    ctx.waitUntil(cache.put(cacheKey,res.clone()));
    return res;
  }catch(err){return responseJson({error:'Impossible de récupérer les horaires GTFS Filibus.',details:String(err)},502);}
}

async function handleRealtime(){
  try{
    const res=await fetch(REALTIME_URL,{headers:{'User-Agent':'Filibus3D/0.1','Accept':'application/x-protobuf, application/octet-stream'}});
    if(!res.ok)throw new Error(`Flux GTFS-RT HTTP ${res.status}`);
    const bytes=new Uint8Array(await res.arrayBuffer());
    const feed=GtfsRealtimeBindings.transit_realtime.FeedMessage.decode(bytes);
    const vehicles=[]; const tripUpdates=[];
    for(const entity of feed.entity||[]){
      if(entity.vehicle){const v=entity.vehicle,p=v.position||{},trip=v.trip||{},vehicle=v.vehicle||{};
        if(Number.isFinite(p.latitude)&&Number.isFinite(p.longitude))vehicles.push({vehicleId:vehicle.id||entity.id,label:vehicle.label||'',tripId:trip.tripId||'',routeId:trip.routeId||'',latitude:p.latitude,longitude:p.longitude,bearing:p.bearing??null,timestamp:v.timestamp?Number(v.timestamp):null,currentStatus:v.currentStatus||'',currentStopSequence:v.currentStopSequence??null});
      }
      if(entity.tripUpdate){
        const u=entity.tripUpdate,trip=u.trip||{},calls=u.stopTimeUpdate||[];
        if(trip.tripId){
          if(calls.length){
            for(const call of calls){
              const arrival=call.arrival||{},departure=call.departure||{};
              tripUpdates.push({
                tripId:trip.tripId,routeId:trip.routeId||'',stopId:call.stopId||'',
                stopSequence:call.stopSequence??null,
                arrivalDelay:arrival.delay??null,
                departureDelay:departure.delay??null,
                arrivalTime:arrival.time?Number(arrival.time):null,
                departureTime:departure.time?Number(departure.time):null,
                // Keep generic values for older GTFS-RT producers.
                delay:departure.delay??arrival.delay??u.delay??null,
                tripDelay:u.delay??null,
                timestamp:u.timestamp?Number(u.timestamp):null
              });
            }
          }else if(u.delay!==undefined&&u.delay!==null){
            tripUpdates.push({tripId:trip.tripId,routeId:trip.routeId||'',stopId:'',stopSequence:null,delay:u.delay,tripDelay:u.delay,timestamp:u.timestamp?Number(u.timestamp):null});
          }
        }
      }
    }
    const data={fetchedAt:new Date().toISOString(),feedTimestamp:feed.header?.timestamp?Number(feed.header.timestamp):null,vehicles,tripUpdates};
    return responseJson(data,200,{'Cache-Control':'public, max-age=15'});
  }catch(err){return responseJson({error:'Flux temps réel Filibus indisponible.',details:String(err)},502);}
}

export default {
  async fetch(request, env, ctx){
    if(request.method==='OPTIONS')return new Response(null,{status:204,headers:CORS});
    const url=new URL(request.url);
    if(url.pathname==='/api/gtfs')return handleGtfs(request,env,ctx);
    if(url.pathname==='/api/realtime')return handleRealtime();
    if(url.pathname==='/health')return responseJson({ok:true,service:'Filibus 3D API',time:new Date().toISOString()});
    return responseJson({error:'Route not found'},404);
  }
};
