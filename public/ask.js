// An in-app confirmation (instead of the browser's confirm box): a sheet from the bottom on phones, a small card on
// desktop, styled with the app in light, dark and night. Resolves true when confirmed.
let open=null;
export function ask({title,message='',confirm='OK',cancel='Cancel',danger=false,input=null,focusCancel=false}){
  open?.close();
  const d=document.createElement('dialog');d.className='ask-dialog';
  d.innerHTML=`<h2></h2><p></p>${input?'<input class="ask-input" maxlength="120">':''}<div class="ask-buttons"><button type="button" class="secondary" data-v="0"></button><button type="button" class="primary${danger?' danger-fill':''}" data-v="1"></button></div>`;
  d.querySelector('h2').textContent=title;const p=d.querySelector('p');p.textContent=message;p.hidden=!message;
  d.querySelector('[data-v="0"]').textContent=cancel;d.querySelector('[data-v="1"]').textContent=confirm;
  const field=d.querySelector('.ask-input');if(field){field.value=input.value||'';field.placeholder=input.placeholder||'';field.addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();d.querySelector('[data-v="1"]').click();}});}
  document.body.append(d);open=d;d.showModal();
  return new Promise(resolve=>{let value=false;
    d.addEventListener('click',e=>{const b=e.target.closest('[data-v]');if(b){value=b.dataset.v==='1';d.close();}else if(e.target===d)d.close();});
    d.addEventListener('close',()=>{d.remove();if(open===d)open=null;resolve(field?(value?field.value.trim():null):value);});
    (field||d.querySelector(focusCancel?'[data-v="0"]':'[data-v="1"]')).focus();});
}

export const askDelete=(name,message='It is removed from your server.')=>ask({title:`Delete “${name}”?`,message:message+' This cannot be undone.',confirm:'Delete',danger:true});
