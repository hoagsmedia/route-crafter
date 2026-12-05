import {canonical,flatten} from './route-edit.js';
import {initials} from './live-group-core.js';

// The detail preview and the planner each draw their own foreground geometry.
export const sameRoute=(a,b)=>!!a&&!!b&&(a===b||!!a.id&&a.id===b.id&&(a.sharedBy||'')===(b.sharedBy||''));

export function editingRoute(doc,tab,{page,sheet},viewedActivity){
  return tab==='plan'&&page==='plan'&&sheet!=='closed'&&!viewedActivity&&(!doc.sharedBy||!!doc.canEdit||!!doc.canSuggest);
}

export const routeLines=route=>(route.lines||[]).map(line=>flatten(line.routing)).filter(l=>l.length>1);

export function backgroundRouteEntries(doc,routes,sharedRoutes,edited,selected){
  const library=[...routes,...sharedRoutes];
  // Every route shows whole: its main line plus everyone's planning lines.
  const entries=library.filter(r=>(r.points?.length>1||r.lines?.length)&&!sameRoute(r,doc)&&!sameRoute(r,selected))
    .map(item=>({item,route:item,planningLines:routeLines(item)}));
  if(!edited&&!sameRoute(doc,selected)){
    const route=doc._editing?canonical(doc):doc;
    if(route.points.length>1||route.lines?.length){
      const item=library.find(r=>sameRoute(r,doc))||route;
      entries.unshift({item,route,live:true,planningLines:routeLines(route)});
    }
  }
  return entries;
}

// Playback can continue after the detail sheet closes. Trim uses the activity preview.
export function backgroundPresentation(edited,preview,viewedActivity,playing){
  const hike=!!(preview?.activity||viewedActivity||playing);
  return {opacity:hike||preview ? .15 : 1,showTags:!edited&&!hike};
}

const backgroundColors={
  light:{own:'#2f6b4f',shared:'#2f6fb3',casing:'#e4f2a4'},
  dark:{own:'#85c69b',shared:'#4778b2',casing:'#182a23'},
  // The canvas filter inverts these greys into bright red, muted red and a dark edge.
  night:{own:'#101010',shared:'#7b7b7b',casing:'#e5e5e5'},
};
export function routeStyle(route,edited,selected,theme='light'){
  if(sameRoute(route,edited))return {state:'edited',color:route.color||'#274e3c',casing:'#e4f2a4'};
  if(sameRoute(route,selected))return {state:'selected',color:route.color||'#274e3c',casing:'#ffffff'};
  const palette=backgroundColors[theme];
  return {state:'background',color:route.sharedBy?palette.shared:palette.own,casing:palette.casing};
}
export const routeTheme=()=>document.body.classList.contains('night')?'night':document.body.classList.contains('dark')?'dark':'light';
export const ownerName=route=>route.sharedByName?.trim()||route.sharedBy||'';

// Both maps are MapLibre scenes. Limit DOM markers after viewport culling, and
// reconcile them only when the camera settles or the background routes change.
export function trailheadTags(scene,Marker,open){
  const live=new Map();
  let entries=[],color,selected;
  function refresh(){
    const visible=new Set();
    const showBackground=scene.getZoom()+1>=11; // App zoom uses 256 px tiles.
    if(showBackground||selected){
      const {clientWidth,clientHeight}=scene.getContainer(),center=scene.getCenter().lng;
      for(const {route,item} of entries){
        const active=sameRoute(route,selected);
        if(!showBackground&&!active)continue;
        if(!route.points?.length)continue;const p=route.points[0],lng=p.lng+360*Math.round((center-p.lng)/360);
        const {x,y}=scene.project([lng,p.lat]);
        if(x<0||y<0||x>clientWidth||y>clientHeight)continue;
        const key=JSON.stringify([route.sharedBy,route.id]);
        visible.add(key);
        let tag=live.get(key);
        if(!tag){
          const button=document.createElement('button');button.type='button';button.className='shared-route-tag';
          const marker=new Marker({element:button,anchor:'bottom',offset:[0,-2],active:()=>tag.active}).setLngLat([lng,p.lat]).addTo(scene);
          tag={button,marker,lng,lat:p.lat};live.set(key,tag);
          button.onclick=e=>{e.stopPropagation();open(tag.route);};
        }
        const name=ownerName(route);
        if(tag.name!==name){tag.button.textContent=initials(name);tag.button.setAttribute('aria-label','Shared by '+name);tag.name=name;}
        if(tag.color!==color){tag.button.style.setProperty('--tag-color',color);tag.color=color;}
        if(tag.lng!==lng||tag.lat!==p.lat){tag.marker.setLngLat([lng,p.lat]);tag.lng=lng;tag.lat=p.lat;}
        tag.route=item;
        if(tag.active!==active){tag.active=active;tag.marker.refreshDepth?.();}
        if(visible.size>=40)break;
      }
    }
    for(const [key,tag] of live)if(!visible.has(key)){tag.marker.remove();live.delete(key);}
  }
  scene.on('moveend',refresh);scene.on('resize',refresh);
  return {
    set(items,opened){
      selected=opened?.sharedBy&&opened.points?.length?opened:null;
      entries=items.filter(({route})=>route.sharedBy&&route.points?.length&&!sameRoute(route,selected));
      if(selected)entries.unshift({route:selected,item:selected});
      color=backgroundColors[routeTheme()].shared;refresh();
    },
    remove(){scene.off('moveend',refresh);scene.off('resize',refresh);entries=[];selected=null;refresh();},
  };
}
