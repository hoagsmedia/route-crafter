// The map point menu's icon row: the planner's own action (a waypoint on the route being edited) and any others add
// (a group hike's regroup point). No row at all when there is nothing for it, so the bookmark and forecast still open.
export function pointMenuRow(items,makeRow){
  const list=items.filter(Boolean);if(!list.length)return null;
  const row=makeRow();row.append(...list);return row;
}
