import {bookmarkPin} from './bookmark-icons.js';
import {holdToMove} from './gestures.js';
import {suppressHoldClick} from './hold.js';

export const movableBookmark = item => item.type==='waypoint' && !item.sharedBy && !item.grantId && !item.readOnly && item.canEdit!==false;

// Both maps use MapLibre. Its project and unproject take the scene's terrain into account.
export function bookmarkPins(Marker,scene,getLens,open,drop,selected){
  const pins=new Map();
  function create(item){
    const el=document.createElement('button');
    el.type='button';el.className='saved-waypoint';
    el.toggleAttribute('data-movable',movableBookmark(item));
    const marker=new Marker({element:el,anchor:'bottom',subpixelPositioning:true,active:()=>pin.lifted||selected?.(pin.item)})
      .setLngLat(item.points[0]).addTo(scene);
    const pin={item,el,marker,lifted:false};
    for(const type of ['dblclick','contextmenu']){
      el.addEventListener(type,e=>{e.stopPropagation();if(type==='contextmenu')e.preventDefault();});
    }
    function lift(e){
      const lens=getLens(),box=scene.getCanvas().getBoundingClientRect(),origin=marker.getLngLat();
      const start=scene.project(origin),pressX=e.clientX-box.left,pressY=e.clientY-box.top;
      const pan=scene.dragPan.isEnabled();scene.dragPan.disable();pin.lifted=true;marker.refreshDepth?.();
      let target=null;
      function move(dx,dy){
        const x=pressX+dx,y=pressY+dy;
        const at={x:start.x+dx,y:start.y+dy};
        const inside=x>=0&&y>=0&&x<=box.width&&y<=box.height&&at.x>=0&&at.x<=box.width&&at.y>=0&&at.y<=box.height;
        const ground=inside&&scene.unproject([at.x,at.y])?.wrap();
        // A ray above the horizon may intersect the flat plane behind the camera.
        // Its location must project back to the visible tip, including on sloping ground.
        const pixel=ground&&scene.project(ground);
        if(!pixel||!(Math.hypot(pixel.x-at.x,pixel.y-at.y)<2)||Math.abs(ground.lat)>85){
          target=null;lens.hide();return;
        }
        target={lat:ground.lat,lng:ground.lng};marker.setLngLat(target);lens.show(at);
      }
      lens.show(start);
      return {move,end(commit){
        pin.lifted=false;marker.refreshDepth?.();lens.hide();if(pan)scene.dragPan.enable();suppressHoldClick();
        if(commit&&target)drop(pin.item,target);
        else marker.setLngLat(pin.item.points[0]);
      }};
    }
    const onTap=()=>open(pin.item);
    pin.cancel=holdToMove(el,null,movableBookmark(item)?lift:null,{onTap});
    el.addEventListener('click',e=>{e.stopPropagation();onTap();});
    return pin;
  }
  return function render(items){
    const visible=new Set();
    for(const item of items){
      if(item.type!=='waypoint'||item.hidden)continue;
      visible.add(item.id);
      let pin=pins.get(item.id);
      if(pin&&movableBookmark(pin.item)!==movableBookmark(item)){pin.cancel?.();pin.marker.remove();pin=null;}
      if(!pin){pin=create(item);pins.set(item.id,pin);}
      if(pin.item.icon!==item.icon||pin.item.color!==item.color||!pin.el.firstChild)pin.el.innerHTML=bookmarkPin(item);
      pin.item=item;pin.el.title=item.name;pin.el.setAttribute('aria-label',item.name);
      if(!pin.lifted)pin.marker.setLngLat(item.points[0]);
    }
    for(const [id,pin] of pins)if(!visible.has(id)){pin.cancel?.();pin.marker.remove();pins.delete(id);}
  };
}
