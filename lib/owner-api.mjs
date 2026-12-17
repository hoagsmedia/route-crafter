// The owner's Members screen: who can sign in on the public server, the waiting list and invite links. The caller has
// already checked that the request comes from the owner (OWNER_LOGIN on any listener, or an account linked to it).
export function ownerApi({members,people,tailscale,ownerLogin,origin,readBody,json,onChange,inviteTester=async()=>{}}){
  const changed=value=>{onChange();return value;};
  const linkOf=v=>v&&Object.hasOwn(v,'link')?v.link:null;
  return async function(req,res,url,owner){
    const path=url.pathname.slice('/api/owner/'.length),method=req.method;
    if(path==='members'&&method==='GET')return json(res,200,{
      tailscale:[...tailscale].map(login=>({login,name:people.name(login)})),
      members:members.list(),waiting:members.waiting(),logins:[...tailscale],owner:ownerLogin});
    if(path==='members'&&method==='POST'){const v=await readBody(req,4096);
      if(v?.provider!=='google'||typeof v.email!=='string')return json(res,400,{error:'Enter a Google email address.'});
      return json(res,200,changed(members.add({provider:'google',key:v.email.trim().toLowerCase(),email:v.email.trim().toLowerCase(),link:linkOf(v),by:owner})));}
    let m=path.match(/^members\/([A-Za-z0-9_-]{1,64})$/);
    if(m&&method==='PATCH'){const v=await readBody(req,4096);
      if(!v||!Object.hasOwn(v,'link'))return json(res,400,{error:'Choose a link.'});
      // Linking to the owner's login (full owner rights) needs an explicit confirmOwner.
      return json(res,200,changed(members.setLink(m[1],v.link,{confirmOwner:v.confirmOwner===true||v.confirmOwner==='true'})));}
    if(m&&method==='DELETE'){members.remove(m[1]);return json(res,200,changed({ok:true}));}
    // Retry a TestFlight invite (and wait for it).
    const retry=path.match(/^members\/([A-Za-z0-9_-]{1,64})\/testflight$/);
    if(retry&&method==='POST'){
      if(!members.account(retry[1]))return json(res,404,{error:'Member not found.'});
      await inviteTester(retry[1]);
      return json(res,200,members.list().find(x=>x.id===retry[1]));}
    m=path.match(/^waiting\/([A-Za-z0-9_-]{1,64})(\/approve)?$/);
    if(m&&m[2]&&method==='POST'){const v=await readBody(req,4096);
      const member=changed(members.approve(m[1],{link:linkOf(v),by:owner}));
      // The TestFlight invite runs after approval and never holds it up.
      if(member)inviteTester(member.id).catch(()=>{});
      return json(res,200,member);}
    if(m&&!m[2]&&method==='DELETE'){members.dismiss(m[1]);return json(res,200,{ok:true});}
    if(path==='invites'&&method==='GET')return json(res,200,members.invites());
    if(path==='invites'&&method==='POST'){const v=await readBody(req,4096);
      if(!origin)return json(res,409,{error:'Invite links need the public server.'});
      const {id,token,expires}=members.createInvite({link:linkOf(v),note:v?.note,by:owner});
      return json(res,200,{id,url:`${origin}/invite/${token}`,expires});}
    m=path.match(/^invites\/([A-Za-z0-9_-]{1,64})$/);
    if(m&&method==='DELETE'){members.revokeInvite(m[1]);return json(res,200,{ok:true});}
    return json(res,404,{error:'Not found.'});
  };
}
