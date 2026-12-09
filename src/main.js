import maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import './style.css';
import { buildTripSchedule, positionOnSchedule, correctionBlendDurationMs } from './schedule-engine.js';
import { chooseShapeOrientation, bearingDifference } from './geometry-engine.js';

const CHARTRES = { center: [1.489, 48.447], zoom: 13.4, pitch: 0, bearing: 0 };
const API = window.FILIBUS_API_BASE || '/api';
const PARIS_CLOCK_FORMATTER = new Intl.DateTimeFormat('en-GB', { timeZone:'Europe/Paris', hour:'2-digit', minute:'2-digit', second:'2-digit', hourCycle:'h23' });
let parisClockCacheKey = -1, parisClockCacheValue = 0;
const $ = (id) => document.getElementById(id);
const state = {
  map: null, dataset: null, realtime: null, demo: false, selectedRoute: null,
  selectedVehicleId: null, filter: 'all', showStops: true, showRoutes: true,
  vehicleModels: new Map(), vehicles: [], gpsAnchors: new Map(),
  vehicleCanvas: null, vehicleCanvasContext: null, renderedBuses: [], canvasBusHits: [], hoveredVehicleId: null,
  tripGeometry: new Map(), routeLookup: new Map(), stopLookup: new Map(), tripUpdatesByTrip: new Map(),
  refreshTimer: null, animationFrame: null, lastTimelineUpdate: 0, realtimeUpdatedAt: 0,
  clockAnchor: { epochMs: Date.now(), performanceMs: performance.now() }, lastBusMarkerClickAt: -Infinity,
};

// Use a monotonic clock for animation. Date.now() can jump when Windows/NTP
// adjusts the system clock; performance.now() cannot, so the displayed bus
// position advances at a steady rate between data refreshes.
function animationEpochMs() {
  return state.clockAnchor.epochMs + (performance.now() - state.clockAnchor.performanceMs);
}

const safeColor = (value) => /^([0-9a-f]{6})$/i.test(value || '') ? `#${value}` : '#dba45e';
const esc = (s = '') => String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const haversine = (a,b) => {
  const R=6371000, toRad=x=>x*Math.PI/180;
  const dLat=toRad(b[1]-a[1]),dLon=toRad(b[0]-a[0]);
  const x=Math.sin(dLat/2)**2+Math.cos(toRad(a[1]))*Math.cos(toRad(b[1]))*Math.sin(dLon/2)**2;
  return 2*R*Math.asin(Math.sqrt(x));
};

function parisSecondsAt(timestampMs = Date.now(), firstTripTime = 0) {
  // Preserve milliseconds. The previous clock returned integer seconds only,
  // making every vehicle visibly jump once per second instead of moving fluidly.
  const cacheKey = Math.floor(timestampMs / 1000);
  if (cacheKey !== parisClockCacheKey) {
    const parts = PARIS_CLOCK_FORMATTER.formatToParts(new Date(cacheKey * 1000));
    const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
    parisClockCacheValue = Number(values.hour) * 3600 + Number(values.minute) * 60 + Number(values.second);
    parisClockCacheKey = cacheKey;
  }
  let seconds = parisClockCacheValue + ((timestampMs % 1000) + 1000) % 1000 / 1000;
  // GTFS allows service times beyond 24:00 for journeys continuing after midnight.
  if (firstTripTime >= 86400 && seconds < 6 * 3600) seconds += 86400;
  return seconds;
}

function initMap() {
  state.map = new maplibregl.Map({
    container: 'map', style: 'https://tiles.openfreemap.org/styles/dark',
    center: CHARTRES.center, zoom: CHARTRES.zoom, pitch: 0, bearing: 0,
    maxPitch: 0, antialias: true, dragRotate: false, pitchWithRotate: false,
    attributionControl: false,
  });
  state.map.addControl(new maplibregl.NavigationControl({ showCompass:false, showZoom:true, visualizePitch:false }), 'bottom-right');
  state.map.addControl(new maplibregl.ScaleControl({ maxWidth:90, unit:'metric' }), 'bottom-right');
  state.map.dragRotate.disable();
  state.map.touchZoomRotate.disableRotation();
  state.map.on('load', addGeoLayers);
  state.map.on('error', e => { if (e?.error) console.warn('Erreur cartographique',e.error); });
}

function addGeoLayers() {
  const map = state.map;
  ensureVehicleCanvas();
  map.addSource('filibus-routes',{type:'geojson',data:{type:'FeatureCollection',features:[]}});
  map.addLayer({id:'filibus-route-casing',type:'line',source:'filibus-routes',layout:{'line-join':'round','line-cap':'round'},paint:{'line-color':'#070d13','line-width':['interpolate',['linear'],['zoom'],10,4,14,8,17,11],'line-opacity':.95}});
  map.addLayer({id:'filibus-route-lines',type:'line',source:'filibus-routes',layout:{'line-join':'round','line-cap':'round'},paint:{'line-color':['get','color'],'line-width':['interpolate',['linear'],['zoom'],10,2,14,4,17,5.5],'line-opacity':.96}});
  map.addSource('filibus-selected-trip',{type:'geojson',data:{type:'FeatureCollection',features:[]}});
  map.addLayer({id:'filibus-selected-trip-casing',type:'line',source:'filibus-selected-trip',layout:{'line-join':'round','line-cap':'round'},paint:{'line-color':'#f7f3e8','line-width':['interpolate',['linear'],['zoom'],10,3.5,14,7,17,9],'line-opacity':.8}});
  map.addLayer({id:'filibus-selected-trip-line',type:'line',source:'filibus-selected-trip',layout:{'line-join':'round','line-cap':'round'},paint:{'line-color':'#73e0c0','line-width':['interpolate',['linear'],['zoom'],10,1.4,14,3,17,4],'line-opacity':.95}});
  map.addSource('filibus-stops',{type:'geojson',data:{type:'FeatureCollection',features:[]}});
  map.addLayer({id:'filibus-stop-circles',type:'circle',source:'filibus-stops',paint:{
    'circle-radius':['interpolate',['linear'],['zoom'],11,2.2,15,3.8,18,4.7],
    'circle-color':'#e8f0f6','circle-stroke-color':'#253c50','circle-stroke-width':1.5,'circle-opacity':.96
  }});
  map.on('click','filibus-stop-circles',e=>{
    const p=e.features?.[0]?.properties;
    if(!p)return;
    new maplibregl.Popup({closeButton:true,offset:10,className:'filibus-popup'})
      .setLngLat(e.lngLat)
      .setHTML(`<div class="popup-title">${esc(p.name)}</div><div class="popup-sub">Arrêt Filibus · ${esc(p.id)}</div>`)
      .addTo(map);
  });
  map.on('mouseenter','filibus-stop-circles',()=>map.getCanvas().style.cursor='pointer');
  map.on('mouseleave','filibus-stop-circles',()=>map.getCanvas().style.cursor='');
}

function addRouteLayers() {
  if(!state.dataset || !state.map?.getSource('filibus-routes')) return;
  const shapes=state.dataset.shapes||{}, features=[], used=new Set();
  for(const trip of state.dataset.trips||[]){
    const shape=shapes[trip.shape_id], route=state.routeLookup.get(trip.route_id);
    if(!shape?.length || !route || used.has(`${trip.route_id}:${trip.shape_id}`))continue;
    used.add(`${trip.route_id}:${trip.shape_id}`);
    features.push({type:'Feature',properties:{routeId:route.route_id,color:safeColor(route.route_color),name:route.route_short_name},geometry:{type:'LineString',coordinates:shape}});
  }
  state.map.getSource('filibus-routes').setData({type:'FeatureCollection',features});
  const stops=state.dataset.stops||[];
  const selectedStopIds=state.selectedRoute?new Set((state.dataset.stopTimes||[]).filter(t=>state.dataset.tripById?.[t.trip_id]?.route_id===state.selectedRoute).map(t=>t.stop_id)):null;
  const stopFeatures=stops.filter(s=>!selectedStopIds||selectedStopIds.has(s.stop_id)).map(s=>({type:'Feature',properties:{id:s.stop_id,name:s.stop_name},geometry:{type:'Point',coordinates:[Number(s.stop_lon),Number(s.stop_lat)]}}));
  state.map.getSource('filibus-stops').setData({type:'FeatureCollection',features:stopFeatures});
  applyLayerVisibility();
}

function applyLayerVisibility() {
  const map=state.map;
  if(!map?.getLayer('filibus-route-lines'))return;
  for(const id of ['filibus-route-lines','filibus-route-casing']) map.setLayoutProperty(id,'visibility',state.showRoutes?'visible':'none');
  map.setLayoutProperty('filibus-stop-circles','visibility',state.showStops?'visible':'none');
  if(state.selectedRoute){
    const filter=['==',['get','routeId'],state.selectedRoute];
    map.setFilter('filibus-route-lines',filter);map.setFilter('filibus-route-casing',filter);
  }else{map.setFilter('filibus-route-lines',null);map.setFilter('filibus-route-casing',null);}
}

async function loadStaticData() {
  const res=await fetch(`${API}/gtfs`,{headers:{'Accept':'application/json'}});
  if(!res.ok)throw new Error(`GTFS indisponible (${res.status})`);
  const data=await res.json();
  if(!data.routes?.length||!data.stops?.length)throw new Error('Données GTFS incomplètes');
  state.dataset=data;
  state.routeLookup=new Map(data.routes.map(r=>[r.route_id,r]));
  state.stopLookup=new Map(data.stops.map(s=>[s.stop_id,s]));
  state.dataset.tripById=Object.fromEntries((data.trips||[]).map(t=>[t.trip_id,t]));
  state.dataset.stopById=Object.fromEntries((data.stops||[]).map(s=>[s.stop_id,s]));
  state.tripGeometry=buildTripGeometry(state.dataset);
  state.demo=false;
  $('schedule-source-status').textContent=`${data.routes.length} lignes · ${data.stops.length} arrêts chargés · ${state.tripGeometry.size} trajets géométriquement validés`;
  renderRouteList();
  addRouteLayers();
  $('demo-banner').classList.add('hidden');
  $('header-status').textContent='Horaires Filibus chargés';
  return true;
}

async function loadRealtime() {
  try{
    const res=await fetch(`${API}/realtime`,{cache:'no-store',headers:{'Accept':'application/json'}});
    if(!res.ok)throw new Error(`Flux temps réel indisponible (${res.status})`);
    state.realtime=await res.json();
    state.realtimeUpdatedAt=Date.now();
    state.tripUpdatesByTrip = new Map();
    for (const update of state.realtime.tripUpdates || []) {
      if (!update.tripId) continue;
      if (!state.tripUpdatesByTrip.has(update.tripId)) state.tripUpdatesByTrip.set(update.tripId, []);
      state.tripUpdatesByTrip.get(update.tripId).push(update);
    }
    $('gps-state').className='source-state ok';
    $('gps-source-status').textContent=`${state.realtime.vehicles?.length||0} positions GPS reçues`;
    return true;
  }catch(err){
    console.warn(err);state.realtime=null;
    $('gps-state').className='source-state';
    $('gps-source-status').textContent='Flux non joignable — simulation horaire utilisée';
    return false;
  }
}

function renderRouteList() {
  const host=$('route-list'), term=$('route-search').value.trim().toLowerCase();
  const routes=(state.dataset?.routes||[]).filter(r=>`${r.route_short_name} ${r.route_long_name}`.toLowerCase().includes(term)).sort((a,b)=>a.route_short_name.localeCompare(b.route_short_name,'fr',{numeric:true}));
  if(!routes.length){host.innerHTML='<div class="empty-routes">Aucune ligne trouvée.</div>';return;}
  host.innerHTML=routes.map(r=>{
    const active=state.vehicles.filter(v=>v.routeId===r.route_id).length;
    return `<div class="route-row ${state.selectedRoute===r.route_id?'selected':''}" data-route="${esc(r.route_id)}"><span class="route-badge" style="background:${safeColor(r.route_color)}">${esc(r.route_short_name||'?')}</span><span class="route-meta"><strong>${esc(r.route_long_name||'Ligne Filibus')}</strong><small>${esc(r.route_desc||'Réseau Filibus')}</small></span><span class="route-count">${active||'—'}</span></div>`;
  }).join('');
  host.querySelectorAll('.route-row').forEach(el=>el.addEventListener('click',()=>{
    const id=el.dataset.route;
    state.selectedRoute=state.selectedRoute===id?null:id;
    state.selectedVehicleId=null;
    $('bus-card').classList.add('hidden');
    setSelectedTripLayer(null);
    renderRouteList();addRouteLayers();renderVehicles();
  }));
}

function bearingBetween(a,b){
  const toRad=x=>x*Math.PI/180,toDeg=x=>x*180/Math.PI;
  const y=Math.sin(toRad(b[0]-a[0]))*Math.cos(toRad(b[1]));
  const x=Math.cos(toRad(a[1]))*Math.sin(toRad(b[1]))-Math.sin(toRad(a[1]))*Math.cos(toRad(b[1]))*Math.cos(toRad(b[0]-a[0]));
  return (toDeg(Math.atan2(y,x))+360)%360;
}
function projectOnSegment(point,a,b){
  const latRef=((point[1]+a[1]+b[1])/3)*Math.PI/180,mx=111320*Math.cos(latRef),my=110540;
  const bx=(b[0]-a[0])*mx,by=(b[1]-a[1])*my,px=(point[0]-a[0])*mx,py=(point[1]-a[1])*my;
  const den=bx*bx+by*by,t=den?Math.max(0,Math.min(1,(px*bx+py*by)/den)):0;
  const coord=[a[0]+(b[0]-a[0])*t,a[1]+(b[1]-a[1])*t];
  return {coord,t,distance:haversine(point,coord)};
}
function measureShape(points){
  const cumulative=[0];
  for(let i=1;i<points.length;i++)cumulative.push(cumulative[i-1]+haversine(points[i-1],points[i]));
  return {points,cumulative,total:cumulative.at(-1)||0};
}

function projectionCandidates(point, measured) {
  const candidates=[];
  for(let i=0;i<measured.points.length-1;i++){
    const p=projectOnSegment(point,measured.points[i],measured.points[i+1]);
    candidates.push({coord:p.coord,distance:p.distance,measure:measured.cumulative[i]+(measured.cumulative[i+1]-measured.cumulative[i])*p.t,segmentIndex:i});
  }
  candidates.sort((a,b)=>a.distance-b.distance);
  const unique=[];
  for(const c of candidates){
    if(unique.every(u=>Math.abs(u.measure-c.measure)>18))unique.push(c);
    if(unique.length>=12)break;
  }
  return unique;
}

function matchStopsToShape(shape, stopCoords, reversed=false) {
  const points=reversed?[...shape].reverse():shape;
  const measured=measureShape(points);
  if(points.length<2||!measured.total)return null;
  const lists=stopCoords.map(c=>projectionCandidates(c,measured));
  if(lists.some(list=>!list.length||list[0].distance>220))return null;
  const costs=[],parents=[];
  costs[0]=lists[0].map(c=>c.distance*c.distance);parents[0]=lists[0].map(()=>-1);
  for(let i=1;i<lists.length;i++){
    costs[i]=[];parents[i]=[];
    const direct=haversine(stopCoords[i-1],stopCoords[i]);
    for(let j=0;j<lists[i].length;j++){
      const current=lists[i][j];let best=Infinity,bestParent=-1;
      for(let k=0;k<lists[i-1].length;k++){
        const previous=lists[i-1][k],gap=current.measure-previous.measure;
        if(gap < -2)continue;
        const tooLong=Math.max(0,gap-Math.max(direct*3.2,direct+260));
        const tooShort=Math.max(0,direct-gap-55);
        const transitionPenalty=tooLong*tooLong*.0025+tooShort*tooShort*.012;
        const candidate=costs[i-1][k]+current.distance*current.distance+transitionPenalty;
        if(candidate<best){best=candidate;bestParent=k;}
      }
      costs[i][j]=best;parents[i][j]=bestParent;
    }
  }
  const last=costs.at(-1);let cursor=last.indexOf(Math.min(...last));
  if(cursor<0||!Number.isFinite(last[cursor]))return null;
  const selected=new Array(lists.length);
  for(let i=lists.length-1;i>=0;i--){selected[i]=lists[i][cursor];cursor=parents[i][cursor];}
  const stopMeasures=selected.map(c=>c.measure);
  const distances=selected.map(c=>c.distance);
  // The DP score includes both stop-to-shape fit and the plausibility of each
  // ordered stop-to-stop transition. It is a better direction discriminator
  // than average snap distance alone when a shape overlaps or doubles back.
  const score=Math.min(...last);
  const endpointWaste=stopMeasures[0]+(measured.total-stopMeasures.at(-1));
  return {...measured,stopMeasures,averageDistance:distances.reduce((a,b)=>a+b,0)/distances.length,maxDistance:Math.max(...distances),score,endpointWaste};
}

function buildTripGeometry(data) {
  const grouped=new Map(),geometryCache=new Map();
  for(const st of data.stopTimes||[]){if(!grouped.has(st.trip_id))grouped.set(st.trip_id,[]);grouped.get(st.trip_id).push(st);}
  const result=new Map();
  for(const trip of data.trips||[]){
    const times=(grouped.get(trip.trip_id)||[]).sort((a,b)=>(Number(a.stop_sequence)||0)-(Number(b.stop_sequence)||0));
    const shape=data.shapes?.[trip.shape_id];
    if(times.length<2||!shape||shape.length<2)continue;
    const cacheKey=`${trip.shape_id}|${times.map(t=>t.stop_id).join(',')}`;
    let geometry=geometryCache.get(cacheKey);
    if(!geometry){
      const coords=times.map(st=>{const stop=data.stopById?.[st.stop_id];return stop?[Number(stop.stop_lon),Number(stop.stop_lat)]:null;});
      if(coords.some(c=>!c||!c.every(Number.isFinite)))continue;
      const forward=matchStopsToShape(shape,coords,false),backward=matchStopsToShape(shape,coords,true);
      geometry=chooseShapeOrientation(forward,backward);
      if(!geometry||geometry.maxDistance>180||geometry.averageDistance>105)continue;
      if(geometry.stopMeasures.some((measure,i,all)=>i>0&&measure<all[i-1]-1))continue;
      geometryCache.set(cacheKey,geometry);
    }
    result.set(trip.trip_id,{times,geometry,trip});
  }
  return result;
}

function pointAtMeasure(geometry,measure){
  const target=Math.max(0,Math.min(geometry.total,measure)),c=geometry.cumulative,p=geometry.points;
  let i=0;while(i<c.length-2&&c[i+1]<target)i++;
  const span=c[i+1]-c[i],t=span?(target-c[i])/span:0;
  return [p[i][0]+(p[i+1][0]-p[i][0])*t,p[i][1]+(p[i+1][1]-p[i][1])*t];
}
function bearingAtMeasure(geometry,measure){
  // Orient the vehicle along increasing route measure (stop-sequence order).
  // A centred look-behind/look-ahead can flip on tight U-turns or overlapping
  // branches; a short forward tangent cannot point against the trip direction.
  const start=Math.max(0,Math.min(geometry.total,measure));
  const end=Math.min(geometry.total,start+8);
  if(end-start>0.15)return bearingBetween(pointAtMeasure(geometry,start),pointAtMeasure(geometry,end));
  const begin=Math.max(0,start-8);
  return bearingBetween(pointAtMeasure(geometry,begin),pointAtMeasure(geometry,start));
}
function projectCoordinateToGeometry(coord,geometry,expectedMeasure=null,expectedBearing=null){
  const all=[];
  for(let i=0;i<geometry.points.length-1;i++){
    const p=projectOnSegment(coord,geometry.points[i],geometry.points[i+1]);
    const measure=geometry.cumulative[i]+(geometry.cumulative[i+1]-geometry.cumulative[i])*p.t;
    const bearing=bearingBetween(geometry.points[i],geometry.points[i+1]);
    all.push({coord:p.coord,distance:p.distance,measure,segmentIndex:i,bearing});
  }
  if(!all.length)return null;
  let pool=all;
  if(Number.isFinite(expectedMeasure)){
    const near=all.filter(p=>Math.abs(p.measure-expectedMeasure)<=2200);
    if(near.length)pool=near;
  }
  const score=(p)=>p.distance
    +(Number.isFinite(expectedMeasure)?Math.abs(p.measure-expectedMeasure)*.012:0)
    +(Number.isFinite(expectedBearing)?bearingDifference(p.bearing,expectedBearing)*2.2:0);
  pool.sort((a,b)=>score(a)-score(b));
  return {...pool[0],matchScore:score(pool[0])};
}

function eventTimeToParisServiceSeconds(epochSeconds, firstTripTime) {
  if (!Number.isFinite(epochSeconds)) return null;
  const value = parisSecondsAt(epochSeconds * 1000, firstTripTime);
  return Number.isFinite(value) ? value : null;
}

function createModel(trip, realtimeRows=null){
  if(!trip?.trip_id)return null;
  const prepared=state.tripGeometry.get(trip.trip_id),route=state.routeLookup.get(trip.route_id);
  if(!prepared||!route)return null;
  const hasFreshRealtime = state.realtimeUpdatedAt && Date.now() - state.realtimeUpdatedAt <= 180000;
  const rows = realtimeRows ?? (hasFreshRealtime ? state.tripUpdatesByTrip.get(trip.trip_id) : []) ?? [];
  const schedule = buildTripSchedule(prepared.times, rows, eventTimeToParisServiceSeconds);
  return {
    id:`bus-${trip.trip_id}`,tripId:trip.trip_id,routeId:trip.route_id,
    routeName:route.route_short_name||'?',destination:trip.trip_headsign||route.route_long_name||'',
    vehicleLabel:`Bus ${trip.trip_id.slice(-5)}`,prepared,trip,schedule,
    delaySeconds:schedule.hasRealtime?schedule.tripDelay:null,
    hasRealtimeDelay:schedule.hasRealtime,
    source:schedule.hasRealtime?'delay':'estimated',gpsAnchor:null,
  };
}

function computeSchedulePosition(model,timestampMs=Date.now()){
  const geometry = model.prepared.geometry;
  const now = parisSecondsAt(timestampMs, model.schedule.firstTime);
  return positionOnSchedule(model.schedule, geometry.stopMeasures, now);
}

function getScheduleModels(){
  if(!state.dataset)return new Map();
  const models=new Map(),now=Date.now();
  for(const trip of state.dataset.trips||[]){
    const model=createModel(trip);
    if(!model)continue;
    if(!computeSchedulePosition(model,now))continue;
    models.set(trip.trip_id,model);
  }
  return models;
}

function gpsOffsetAt(anchor, timestampMs) {
  if (!anchor) return 0;
  const age = timestampMs - anchor.timestampMs;
  const freshness = Math.max(0, Math.min(1, 1 - Math.max(0, age - 120000) / 60000));
  const blend = anchor.correctionDurationMs > 0
    ? Math.max(0, Math.min(1, (timestampMs - anchor.correctionStartMs) / anchor.correctionDurationMs))
    : 1;
  const correction = anchor.correctionFrom + (anchor.correctionTo - anchor.correctionFrom) * blend;
  return correction * freshness;
}

function applyGpsToModels(models){
  const nowSeconds=Math.floor(Date.now()/1000),usedTrips=new Set();
  // Preserve a recent GPS correction when the provider omits a vehicle for one
  // refresh cycle. This prevents a snap back to the timetable every 45 seconds.
  for (const model of models.values()) {
    const previous = state.gpsAnchors.get(model.tripId);
    if (!previous) continue;
    const age = nowSeconds - previous.timestampMs / 1000;
    if (age > 180 || age < -60) { state.gpsAnchors.delete(model.tripId); continue; }
    const scheduleAtAnchor = computeSchedulePosition(model, previous.timestampMs);
    const recalibratedCorrection = Number.isFinite(previous.gpsMeasure) && scheduleAtAnchor
      ? previous.gpsMeasure - scheduleAtAnchor.measure
      : gpsOffsetAt(previous, Date.now());
    model.gpsAnchor = {
      ...previous,
      scheduleMeasure: scheduleAtAnchor?.measure ?? previous.scheduleMeasure,
      correctionFrom: recalibratedCorrection,
      correctionTo: recalibratedCorrection,
      correctionStartMs: Date.now(),
      correctionDurationMs: 0,
    };
    model.source = 'gps';
  }

  for(const v of state.realtime?.vehicles||[]){
    const tripId=v.tripId||'', trip=state.dataset.tripById?.[tripId];
    const routeId=v.routeId||trip?.route_id;
    if(!routeId||!Number.isFinite(Number(v.latitude))||!Number.isFinite(Number(v.longitude)))continue;
    const stamp=Number(v.timestamp)||nowSeconds,age=nowSeconds-stamp;
    if(age>180||age < -60)continue;
    let model=tripId?models.get(tripId):null;
    if(!model&&tripId&&trip){model=createModel(trip);}
    if(!model&&!tripId){
      let best=null;
      for(const candidateTrip of state.dataset.trips||[]){
        if(candidateTrip.route_id!==routeId)continue;
        const candidate=models.get(candidateTrip.trip_id)||createModel(candidateTrip);
        if(!candidate)continue;
        const p=computeSchedulePosition(candidate,stamp*1000);
        const candidateBearing=v.bearing!==null&&v.bearing!==undefined&&Number.isFinite(Number(v.bearing))?Number(v.bearing):null;
        const match=projectCoordinateToGeometry([Number(v.longitude),Number(v.latitude)],candidate.prepared.geometry,p?.measure,candidateBearing);
        if(match&&(!best||match.matchScore<best.match.matchScore))best={candidate,match};
      }
      if(best)model=best.candidate;
    }
    if(!model||usedTrips.has(model.tripId))continue;
    const atReport=computeSchedulePosition(model,stamp*1000);
    if(!atReport)continue;
    const previous=state.gpsAnchors.get(model.tripId);
    // Match to the expected position at the GPS timestamp, including the last
    // accepted GPS offset. This prevents snapping to a parallel/returning branch
    // merely because that branch is a few metres closer to the raw coordinate.
    const priorOffset=previous?gpsOffsetAt(previous,stamp*1000):0;
    const expectedMeasure=atReport.measure+priorOffset;
    const reportedBearing=v.bearing!==null&&v.bearing!==undefined&&Number.isFinite(Number(v.bearing))?Number(v.bearing):null;
    const snapped=projectCoordinateToGeometry([Number(v.longitude),Number(v.latitude)],model.prepared.geometry,expectedMeasure,reportedBearing);
    const alongTrackError=snapped?Math.abs(snapped.measure-expectedMeasure):Infinity;
    // The vehicle report and timetable refer to the same timestamp; a very large
    // along-route discrepancy is therefore more likely a bad branch match than
    // a legitimate location. Discard it and keep the last accepted anchor.
    if(!snapped||snapped.distance>85||alongTrackError>900)continue;
    // GTFS trip measure always advances in stop-sequence order. Reject a newer
    // GPS sample that would move the bus materially backwards along that trip.
    if(previous&&stamp*1000>previous.timestampMs&&Number.isFinite(previous.gpsMeasure)){
      const expectedAdvance=atReport.measure-(previous.scheduleMeasure??atReport.measure);
      const actualAdvance=snapped.measure-previous.gpsMeasure;
      if(expectedAdvance>25&&actualAdvance < -Math.max(35,expectedAdvance*.35))continue;
    }
    const stoppedAtKnownStop=Number(v.currentStatus)===1 || String(v.currentStatus).toUpperCase()==='STOPPED_AT';
    if(reportedBearing!==null&&!stoppedAtKnownStop){
      const routeBearing=bearingAtMeasure(model.prepared.geometry,snapped.measure);
      if(bearingDifference(routeBearing,reportedBearing)>115)continue;
    }
    if(!previous||stamp*1000>previous.timestampMs){
      const stopSequence=Number(v.currentStopSequence);
      const stopIndex=Number.isFinite(stopSequence)?model.prepared.times.findIndex(t=>Number(t.stop_sequence)===stopSequence):-1;
      const targetMeasure=stoppedAtKnownStop&&stopIndex>=0?model.prepared.geometry.stopMeasures[stopIndex]:snapped.measure;
      const newCorrection=targetMeasure-atReport.measure;
      // A first GPS report is also a correction: begin at the timetable position
      // and blend toward GPS instead of snapping on first contact.
      const currentCorrection=previous?gpsOffsetAt(previous,Date.now()):0;
      state.gpsAnchors.set(model.tripId,{
        timestampMs:stamp*1000,
        scheduleMeasure:atReport.measure,
        gpsMeasure:targetMeasure,
        correctionFrom:currentCorrection,
        correctionTo:newCorrection,
        correctionStartMs:Date.now(),
        // Blend large GPS corrections slowly enough to remain visually continuous.
        // A 100 m correction takes at least 25 s at 4 m/s rather than snapping.
        correctionDurationMs:correctionBlendDurationMs(currentCorrection,newCorrection,4,3500),
        vehicleId:v.vehicleId||'',
        stopIndex:stopIndex>=0?stopIndex:null,
      });
    }
    model.gpsAnchor=state.gpsAnchors.get(model.tripId);
    model.source='gps';
    model.vehicleLabel=v.label||v.vehicleId||model.vehicleLabel;
    usedTrips.add(model.tripId);
    models.set(model.tripId,model);
  }
  return models;
}

function getModelPosition(model,timestampMs=Date.now()){
  const scheduled=computeSchedulePosition(model,timestampMs);
  const anchor=model.gpsAnchor;
  if(!scheduled)return null;
  // During a scheduled stop, pin the timetable target to the exact GTFS stop measure.
  if(scheduled.atStop){
    if(anchor){
      anchor.gpsMeasure=scheduled.measure;
      anchor.scheduleMeasure=scheduled.measure;
      anchor.correctionFrom=0;
      anchor.correctionTo=0;
      anchor.correctionStartMs=timestampMs;
      anchor.correctionDurationMs=0;
    }
  }
  const appliedCorrection=scheduled.atStop?0:(anchor?gpsOffsetAt(anchor,timestampMs):0);
  const retimeCorrection=model.retimeAnchor?(()=>{
    const fade=Math.max(0,Math.min(1,(timestampMs-model.retimeAnchor.correctionStartMs)/model.retimeAnchor.correctionDurationMs));
    return model.retimeAnchor.correctionFrom*(1-fade);
  })():0;
  const totalCorrection=appliedCorrection+retimeCorrection;
  const measure=Math.max(0,Math.min(model.prepared.geometry.total,scheduled.measure+totalCorrection));
  const coord=pointAtMeasure(model.prepared.geometry,measure);
  const bearing=bearingAtMeasure(model.prepared.geometry,measure);
  const measures=model.prepared.geometry.stopMeasures;
  const isAtStop=scheduled.atStop&&Math.abs(totalCorrection)<0.75;
  let progress;
  if(isAtStop){
    progress={atStop:true,stopIndex:scheduled.stopIndex,fromIndex:scheduled.stopIndex,toIndex:scheduled.stopIndex,ratio:0};
  }else{
    let i=0;while(i<measures.length-2&&measures[i+1]<measure)i++;
    const span=measures[i+1]-measures[i];
    progress={atStop:false,stopIndex:null,fromIndex:i,toIndex:i+1,ratio:span?Math.max(0,Math.min(1,(measure-measures[i])/span)):0};
  }
  model.currentDelaySeconds=model.hasRealtimeDelay?(scheduled.delaySeconds ?? model.schedule.tripDelay):null;
  return {coord,bearing,measure,progress,scheduled,atStop:isAtStop};
}

function ensureVehicleCanvas(){
  if(state.vehicleCanvas||!state.map)return;
  const canvas=document.createElement('canvas');
  canvas.className='vehicle-overlay-canvas';
  canvas.setAttribute('aria-hidden','true');
  state.map.getContainer().appendChild(canvas);
  state.vehicleCanvas=canvas;
  state.vehicleCanvasContext=canvas.getContext('2d',{alpha:true,desynchronized:true});
  resizeVehicleCanvas();
  state.map.on('resize',resizeVehicleCanvas);
}

function resizeVehicleCanvas(){
  if(!state.vehicleCanvas||!state.map)return;
  const rect=state.map.getContainer().getBoundingClientRect();
  const dpr=Math.max(1,Math.min(3,window.devicePixelRatio||1));
  const width=Math.max(1,Math.round(rect.width*dpr));
  const height=Math.max(1,Math.round(rect.height*dpr));
  if(state.vehicleCanvas.width!==width||state.vehicleCanvas.height!==height){
    state.vehicleCanvas.width=width;
    state.vehicleCanvas.height=height;
  }
  state.vehicleCanvas.style.width=`${rect.width}px`;
  state.vehicleCanvas.style.height=`${rect.height}px`;
  state.vehicleCanvasContext?.setTransform(dpr,0,0,dpr,0,0);
}

function drawBusIcon(ctx,model,x,y){
  const selected=state.selectedVehicleId===model.id;
  const hovered=state.hoveredVehicleId===model.id;
  const bearing=(model.livePosition?.bearing||0)*Math.PI/180;
  const route=state.routeLookup.get(model.routeId);
  const color=safeColor(route?.route_color);
  ctx.save();
  ctx.translate(x,y);
  ctx.rotate(bearing);
  if(selected||hovered){
    ctx.beginPath();ctx.ellipse(0,0,10,16,0,0,Math.PI*2);
    ctx.fillStyle=selected?'rgba(112,232,193,.24)':'rgba(255,255,255,.16)';ctx.fill();
    ctx.strokeStyle=selected?'rgba(112,232,193,.95)':'rgba(255,255,255,.7)';ctx.lineWidth=1.2;ctx.stroke();
  }
  // Screen-space miniature bus: compact, narrow, coloured by its Filibus line.
  ctx.shadowColor='rgba(0,0,0,.8)';ctx.shadowBlur=4;ctx.shadowOffsetY=2;
  ctx.beginPath();ctx.roundRect(-5.4,-13,10.8,26,2.4);
  ctx.fillStyle='#07111a';ctx.fill();ctx.shadowColor='transparent';ctx.shadowBlur=0;ctx.shadowOffsetY=0;
  ctx.beginPath();ctx.roundRect(-4.7,-12.1,9.4,24.2,2);
  ctx.fillStyle=color;ctx.fill();ctx.lineWidth=.65;ctx.strokeStyle='rgba(230,241,248,.72)';ctx.stroke();
  // Front windscreen and roof windows, giving the vehicle a miniature 3D look.
  ctx.beginPath();ctx.roundRect(-3.55,-10.3,7.1,4.0,1);ctx.fillStyle='#17384b';ctx.fill();
  ctx.strokeStyle='rgba(205,235,246,.55)';ctx.lineWidth=.45;ctx.stroke();
  ctx.beginPath();ctx.roundRect(-3.55,-5.1,7.1,11.8,1);ctx.fillStyle='#28485b';ctx.fill();
  ctx.beginPath();ctx.moveTo(-.1,-4.8);ctx.lineTo(-.1,6.4);ctx.strokeStyle='rgba(208,231,242,.5)';ctx.lineWidth=.5;ctx.stroke();
  ctx.beginPath();ctx.roundRect(-3.4,7.2,6.8,3.8,.8);ctx.fillStyle='#223d50';ctx.fill();
  // Wheels and headlights make the travel direction unambiguous.
  ctx.fillStyle='#05090d';
  for(const yy of [-7,6]){ctx.fillRect(-6.2,yy,1.3,3.2);ctx.fillRect(4.9,yy,1.3,3.2);}
  ctx.fillStyle='#fff0c7';ctx.fillRect(-3.5,-12.4,1.7,.8);ctx.fillRect(1.8,-12.4,1.7,.8);
  ctx.fillStyle='#ff7770';ctx.fillRect(-3.5,10.8,1.7,.65);ctx.fillRect(1.8,10.8,1.7,.65);
  ctx.restore();
}

function drawVehicleCanvas(){
  const ctx=state.vehicleCanvasContext;
  if(!ctx||!state.map)return;
  const rect=state.map.getContainer().getBoundingClientRect();
  const dpr=Math.max(1,Math.min(3,window.devicePixelRatio||1));
  if(state.vehicleCanvas.width!==Math.round(rect.width*dpr)||state.vehicleCanvas.height!==Math.round(rect.height*dpr))resizeVehicleCanvas();
  ctx.setTransform(dpr,0,0,dpr,0,0);
  ctx.clearRect(0,0,rect.width,rect.height);
  const hits=[];
  for(const model of state.renderedBuses){
    const position=model.livePosition;
    if(!position)continue;
    const point=state.map.project(position.coord);
    if(point.x < -24 || point.y < -28 || point.x > rect.width+24 || point.y > rect.height+28)continue;
    drawBusIcon(ctx,model,point.x,point.y);
    hits.push({id:model.id,x:point.x,y:point.y,model});
  }
  state.canvasBusHits=hits;
}

function hitTestVehicle(point){
  if(!point)return null;
  let nearest=null,best=21*21;
  for(const hit of state.canvasBusHits){
    const dx=hit.x-point.x,dy=hit.y-point.y,distance=dx*dx+dy*dy;
    if(distance<best){best=distance;nearest=hit;}
  }
  return nearest;
}

function findVehicleModel(vehicleId){
  for(const model of state.vehicleModels.values())if(model.id===vehicleId)return model;
  return null;
}

function sampleRenderedPosition(model, targetPosition) {
  // The GTFS schedule already supplies a continuous, time-based position at
  // fractional-second precision. Do not chase that moving target with a
  // second rate-limiter: doing so creates a visible micro-stutter and a lag.
  // GPS corrections are independently blended in gpsOffsetAt() before this.
  const measure=targetPosition.measure;
  return {
    ...targetPosition,
    measure,
    coord:pointAtMeasure(model.prepared.geometry,measure),
    bearing:bearingAtMeasure(model.prepared.geometry,measure),
  };
}

function filteredModels(){
  return [...state.vehicleModels.values()]
    .filter(v=>!state.selectedRoute||v.routeId===state.selectedRoute)
    .filter(v=>state.filter==='all'||(state.filter==='gps'&&v.source==='gps')||(state.filter==='estimated'&&v.source!=='gps'));
}

function updateVehicleSource(timestampMs=Date.now()){
  if(!state.map)return;
  const models=filteredModels();
  state.renderedBuses=[];
  for(const model of models){
    const position=getModelPosition(model,timestampMs);
    if(!position)continue;
    const rendered=sampleRenderedPosition(model,position);
    model.livePosition=rendered;
    state.renderedBuses.push(model);
  }
  // Reproject and draw at the display's device-pixel ratio. Unlike HTML map
  // markers, this preserves sub-pixel movement at city-wide zoom levels and
  // avoids a race between MapLibre's camera transform and DOM marker updates.
  drawVehicleCanvas();
  if(timestampMs-state.lastTimelineUpdate>=120){
    updateSelectedVehicleProgress(timestampMs);
    state.lastTimelineUpdate=timestampMs;
  }
}

function startAnimationLoop(){
  if(state.animationFrame!==null)return;
  const tick=()=>{
    updateVehicleSource(animationEpochMs());
    if(state.vehicleModels.size>0)state.animationFrame=requestAnimationFrame(tick);
    else state.animationFrame=null;
  };
  state.animationFrame=requestAnimationFrame(tick);
}

function renderVehicles(){
  if(!state.map||!state.dataset)return;
  const previousMeasures=new Map();
  for(const [id,model] of state.vehicleModels){
    if(Number.isFinite(model.livePosition?.measure))previousMeasures.set(id,model.livePosition.measure);
  }
  const scheduleModels=getScheduleModels();
  const nextModels=applyGpsToModels(scheduleModels);
  const refreshTime=animationEpochMs();
  for(const [id,model] of nextModels){
    const previousMeasure=previousMeasures.get(id);
    if(!Number.isFinite(previousMeasure))continue;
    const freshPosition=getModelPosition(model,refreshTime);
    if(!freshPosition)continue;
    const discrepancy=previousMeasure-freshPosition.measure;
    // An updated delay prediction may shift the theoretical path. Fade only
    // that external correction; keep the bus's actual schedule motion linear.
    if(Math.abs(discrepancy)>2){
      model.retimeAnchor={correctionFrom:discrepancy,correctionTo:0,correctionStartMs:refreshTime,
        correctionDurationMs:correctionBlendDurationMs(discrepancy,0,4,3500)};
    }
  }
  state.vehicleModels=nextModels;
  state.vehicles=[...state.vehicleModels.values()];
  const visible=filteredModels(),gpsCount=visible.filter(v=>v.source==='gps').length;
  $('stat-buses').textContent=visible.length;
  $('stat-lines').textContent=new Set(visible.map(v=>v.routeId)).size;
  $('gps-source-status').textContent=state.realtime?`${state.realtime.vehicles?.length||0} GPS reçus · ${gpsCount} bus recalés sur leur tracé`:'Flux non disponible — positions estimées';
  $('gps-state').className=`source-state ${gpsCount?'ok':''}`;
  renderRouteListCounts();
  if(state.selectedVehicleId&&!findVehicleModel(state.selectedVehicleId)){
    state.selectedVehicleId=null;$('bus-card').classList.add('hidden');setSelectedTripLayer(null);
  } else if (state.selectedVehicleId && !$('bus-card').classList.contains('hidden')) {
    const timeline=$('bus-stop-timeline');
    const scrollTop=timeline?.scrollTop||0;
    renderBusCard(findVehicleModel(state.selectedVehicleId));
    const refreshedTimeline=$('bus-stop-timeline');
    if(refreshedTimeline)refreshedTimeline.scrollTop=scrollTop;
  }
  updateVehicleSource(animationEpochMs());
  startAnimationLoop();
}

function renderRouteListCounts(){
  document.querySelectorAll('.route-row').forEach(el=>{
    const count=state.vehicles.filter(v=>v.routeId===el.dataset.route).length;
    const badge=el.querySelector('.route-count');if(badge)badge.textContent=count||'—';
  });
}

function setSelectedTripLayer(model){
  const source=state.map?.getSource('filibus-selected-trip');
  if(!source)return;
  const shape=model?.prepared?.geometry?.points;
  source.setData({type:'FeatureCollection',features:shape?.length? [{type:'Feature',properties:{tripId:model.tripId},geometry:{type:'LineString',coordinates:shape}}] : []});
}

function handleBusMapClick(vehicleId){
  const model=findVehicleModel(vehicleId);
  if(!model)return;
  state.selectedVehicleId=model.id;
  state.selectedRoute=model.routeId;
  renderRouteList();
  addRouteLayers();
  setSelectedTripLayer(model);
  renderBusCard(model);
  drawVehicleCanvas();
}

function timelineMarkup(model){
  const times=model.prepared.times,actual=model.schedule.stops,rows=[];
  for(let i=0;i<times.length;i++){
    const stop=state.stopLookup.get(times[i].stop_id);
    const name=stop?.stop_name||`Arrêt ${i+1}`;
    const scheduledArrival=actual[i].scheduledArrival;
    const arrival=actual[i].arrival,departure=actual[i].departure;
    const arrivalLabel=formatServiceSeconds(arrival),departureLabel=formatServiceSeconds(departure);
    const plannedLabel=arrival!==null&&scheduledArrival!==null&&Math.abs(arrival-scheduledArrival)>20
      ? ` · prévu ${formatServiceSeconds(scheduledArrival)}` : '';
    const timeLabel=departure!==arrival&&departure!==null?`${arrivalLabel} · départ ${departureLabel}`:arrivalLabel;
    rows.push(`<div class="timeline-stop upcoming" data-stop-index="${i}"><span class="timeline-node"></span><div class="timeline-stop-copy"><strong>${esc(name)}</strong><small>${esc(timeLabel)}${esc(plannedLabel)}</small></div><span class="timeline-state" data-stop-state="${i}">À venir</span></div>`);
    if(i<times.length-1)rows.push(`<div class="current-segment" data-between-index="${i}"><div class="segment-progress-track"><span class="segment-progress-fill"></span></div><small>Trajet vers le prochain arrêt</small></div>`);
  }
  return rows.join('');
}

function formatServiceSeconds(seconds){
  if(seconds===null||seconds===undefined||!Number.isFinite(seconds))return '—';
  const normalized=((Math.floor(seconds)%86400)+86400)%86400;
  const hour=Math.floor(normalized/3600),minute=Math.floor((normalized%3600)/60);
  return `${String(hour).padStart(2,'0')}:${String(minute).padStart(2,'0')}`;
}

function renderBusCard(model){
  const route=state.routeLookup.get(model.routeId);
  const delaySeconds=model.currentDelaySeconds ?? model.schedule.tripDelay;
  const delay=delaySeconds===null||delaySeconds===undefined?'Non communiqué':(Math.abs(delaySeconds)<30?'À l’heure':`${delaySeconds>0?'+':''}${Math.round(Number(delaySeconds)/60)} min`);
  const anchorAge=model.gpsAnchor?Math.max(0,Date.now()-model.gpsAnchor.timestampMs):Infinity;
  const source=model.source==='gps'?(anchorAge<30000?'GPS réel':'GPS extrapolé'):(model.hasRealtimeDelay?'Horaires + retards':'Horaires théoriques');
  $('bus-card').innerHTML=`
    <div class="bus-card-head"><div class="bus-card-line"><span class="route-badge" style="background:${safeColor(route?.route_color)}">${esc(model.routeName)}</span><div><strong>Ligne ${esc(model.routeName)}</strong><small class="bus-card-subtitle">${esc(model.destination||route?.route_long_name||'Direction non renseignée')}</small></div></div><button class="close-card" aria-label="Fermer">×</button></div>
    <div class="bus-card-grid">
      <div class="bus-card-metric"><small>Véhicule</small><strong>${esc(model.vehicleLabel||model.id)}</strong></div>
      <div class="bus-card-metric"><small>Retard annoncé</small><strong>${esc(delay)}</strong></div>
      <div class="bus-card-metric"><small>Localisation</small><strong>${model.source==='gps'?(anchorAge<30000?'GPS':'GPS extrapolé'):'Estimée'}</strong></div>
      <div class="bus-card-metric"><small>Arrêts du parcours</small><strong>${model.prepared.times.length}</strong></div>
    </div>
    <div class="bus-progress-summary"><div><span class="timeline-kicker">POSITION SUR LE PARCOURS</span><strong id="bus-current-status">Calcul…</strong></div><span class="status-pill ${model.source==='gps'?'gps':'estimated'}"><i></i>${esc(source)}</span></div>
    <div class="timeline-heading"><strong>Parcours complet</strong><span>${model.prepared.times.length} arrêts</span></div>
    <div id="bus-stop-timeline" class="bus-stop-timeline">${timelineMarkup(model)}</div>
    <div class="bus-card-foot">Les arrêts passés, l'arrêt actuel et les prochains sont indiqués pendant le trajet.</div>`;
  $('bus-card').classList.remove('hidden');
  $('bus-card').querySelector('.close-card').addEventListener('click',()=>{
    $('bus-card').classList.add('hidden');state.selectedVehicleId=null;setSelectedTripLayer(null);
  });
  updateSelectedVehicleProgress(Date.now());
}

function updateSelectedVehicleProgress(timestampMs){
  if(!state.selectedVehicleId||$('bus-card').classList.contains('hidden'))return;
  const model=findVehicleModel(state.selectedVehicleId);
  if(!model)return;
  const position=model.livePosition||getModelPosition(model,timestampMs);
  if(!position)return;
  const p=position.progress,times=model.prepared.times;
  const currentStatus=$('bus-current-status');
  if(currentStatus){
    if(p.atStop){
      const stop=state.stopLookup.get(times[p.stopIndex]?.stop_id);
      currentStatus.textContent=`À l’arrêt : ${stop?.stop_name||'Arrêt Filibus'}`;
    }else{
      const stop=state.stopLookup.get(times[p.toIndex]?.stop_id);
      currentStatus.textContent=`En route vers ${stop?.stop_name||'prochain arrêt'}`;
    }
  }
  document.querySelectorAll('.timeline-stop').forEach(row=>{
    const index=Number(row.dataset.stopIndex);let status='upcoming',label='À venir';
    if(p.atStop){
      if(index<p.stopIndex){status='visited';label='Passé';}
      else if(index===p.stopIndex){status='current';label='Actuel';}
    }else{
      if(index<=p.fromIndex){status='visited';label='Passé';}
      else if(index===p.toIndex){status='target';label='Prochain';}
    }
    row.className=`timeline-stop ${status}`;
    const stateLabel=row.querySelector('.timeline-state');if(stateLabel)stateLabel.textContent=label;
  });
  document.querySelectorAll('.current-segment').forEach(row=>{
    const active=!p.atStop&&Number(row.dataset.betweenIndex)===p.fromIndex;
    row.classList.toggle('active',active);
    const fill=row.querySelector('.segment-progress-fill');
    if(fill)fill.style.width=active?`${Math.round(p.ratio*100)}%`:'0%';
  });
}

function handleDemoData(){
  state.demo=true;
  const routes=[
    {route_id:'demo-A',route_short_name:'A',route_long_name:'Gare de Chartres ↔ La Madeleine',route_color:'E6AC63'},
    {route_id:'demo-B',route_short_name:'B',route_long_name:'Gare de Chartres ↔ Hôpital Pasteur',route_color:'66B5A5'},
    {route_id:'demo-4',route_short_name:'4',route_long_name:'Centre-ville ↔ Les Clos',route_color:'84A9DC'},
    {route_id:'demo-5',route_short_name:'5',route_long_name:'Gare ↔ Lucé',route_color:'CF8B9A'},
  ];
  const paths={
    'demo-A':[[1.481,48.447],[1.485,48.449],[1.491,48.451],[1.498,48.452],[1.505,48.448],[1.510,48.445]],
    'demo-B':[[1.481,48.446],[1.478,48.450],[1.475,48.454],[1.472,48.458],[1.469,48.461]],
    'demo-4':[[1.481,48.446],[1.487,48.444],[1.493,48.442],[1.499,48.439],[1.504,48.437]],
    'demo-5':[[1.481,48.446],[1.476,48.444],[1.469,48.442],[1.461,48.441],[1.454,48.440]],
  };
  const stops=[],shapes={},trips=[],stopTimes=[],now=parisSecondsAt(),base=Math.max(0,now-90);
  routes.forEach((route,ri)=>{
    const shapeId=`shape-${route.route_id}`,tripId=`trip-${route.route_id}`;shapes[shapeId]=paths[route.route_id];
    trips.push({trip_id:tripId,route_id:route.route_id,shape_id:shapeId,trip_headsign:route.route_long_name.split('↔')[1]?.trim()||'Chartres'});
    paths[route.route_id].forEach((coord,i)=>{
      const stopId=`stop-${ri}-${i}`;stops.push({stop_id:stopId,stop_name:['Gare de Chartres','Centre','Arrêt intermédiaire','Quartier','Terminus'][i]||'Arrêt Filibus',stop_lon:coord[0],stop_lat:coord[1]});
      const arrival=base+i*240,departure=arrival+25;
      const time=s=>`${String(Math.floor(s/3600)).padStart(2,'0')}:${String(Math.floor((s%3600)/60)).padStart(2,'0')}:${String(s%60).padStart(2,'0')}`;
      stopTimes.push({trip_id:tripId,stop_id:stopId,stop_sequence:i,arrival_time:time(arrival),departure_time:time(departure)});
    });
  });
  state.dataset={routes,stops,trips,stopTimes,shapes,tripById:Object.fromEntries(trips.map(t=>[t.trip_id,t])),stopById:Object.fromEntries(stops.map(s=>[s.stop_id,s]))};
  state.routeLookup=new Map(routes.map(r=>[r.route_id,r]));state.stopLookup=new Map(stops.map(s=>[s.stop_id,s]));
  state.tripGeometry=buildTripGeometry(state.dataset);
  $('schedule-source-status').textContent='Données de démonstration uniquement';
  $('gps-source-status').textContent='Aucune donnée GPS chargée';
  $('gps-state').className='source-state';
  $('demo-banner').classList.remove('hidden');$('header-status').textContent='Mode aperçu — aucune donnée réelle';
  renderRouteList();addRouteLayers();renderVehicles();
}

async function refreshAll(manual=false){
  if(manual)showToast('Actualisation des données…');
  try{
    if(!state.dataset||state.demo)await loadStaticData();
    await loadRealtime();
    state.demo=false;$('demo-banner').classList.add('hidden');
    $('header-status').textContent='Réseau Filibus · données synchronisées';
    renderVehicles();$('last-update').textContent=`Mis à jour à ${new Intl.DateTimeFormat('fr-FR',{timeZone:'Europe/Paris',hour:'2-digit',minute:'2-digit',second:'2-digit'}).format(new Date())}`;
    if(manual)showToast('Données actualisées.');
  }catch(err){
    console.error(err);
    if(!state.dataset)handleDemoData();
    $('last-update').textContent='Aperçu local · API à connecter';
    if(manual)showToast('API Filibus indisponible : aperçu de démonstration affiché.');
  }
  $('loading-overlay').classList.add('done');
}

function showToast(message){const t=$('toast');t.textContent=message;t.classList.remove('hidden');clearTimeout(showToast.timeout);showToast.timeout=setTimeout(()=>t.classList.add('hidden'),3200);}

function bindUI(){
  $('refresh-button').addEventListener('click',()=>refreshAll(true));
  $('route-search').addEventListener('input',renderRouteList);
  $('reset-view').addEventListener('click',()=>{
    state.selectedRoute=null;state.selectedVehicleId=null;$('bus-card').classList.add('hidden');setSelectedTripLayer(null);
    state.map.flyTo({...CHARTRES,pitch:0,bearing:0,duration:700});renderRouteList();addRouteLayers();renderVehicles();
  });
  document.querySelectorAll('.filter-chip').forEach(button=>button.addEventListener('click',()=>{
    document.querySelectorAll('.filter-chip').forEach(b=>b.classList.remove('active'));button.classList.add('active');state.filter=button.dataset.filter;updateVehicleSource(Date.now());
  }));
  $('toggle-stops').addEventListener('click',event=>{state.showStops=!state.showStops;event.currentTarget.classList.toggle('active',state.showStops);applyLayerVisibility();});
  $('toggle-routes').addEventListener('click',event=>{state.showRoutes=!state.showRoutes;event.currentTarget.classList.toggle('active',state.showRoutes);applyLayerVisibility();});
  state.map.on('click',event=>{
    const bus=hitTestVehicle(event.point);
    if(bus){handleBusMapClick(bus.id);return;}
    $('bus-card').classList.add('hidden');
    state.selectedVehicleId=null;
    setSelectedTripLayer(null);
    state.selectedRoute=null;
    drawVehicleCanvas();
    renderRouteList();
    addRouteLayers();
  });
  state.map.on('mousemove',event=>{
    const bus=hitTestVehicle(event.point);
    state.hoveredVehicleId=bus?.id||null;
    state.map.getCanvas().style.cursor=bus?'pointer':'';
  });
  setInterval(()=>{$('clock').textContent=new Intl.DateTimeFormat('fr-FR',{timeZone:'Europe/Paris',hour:'2-digit',minute:'2-digit',second:'2-digit'}).format(new Date());},1000);
}

initMap();
bindUI();
state.map.once('load',()=>{
  refreshAll(false);
  state.refreshTimer=setInterval(async()=>{
    if(!state.demo){await loadRealtime();renderVehicles();$('last-update').textContent=`Mis à jour à ${new Intl.DateTimeFormat('fr-FR',{timeZone:'Europe/Paris',hour:'2-digit',minute:'2-digit',second:'2-digit'}).format(new Date())}`;}
  },45000);
});
