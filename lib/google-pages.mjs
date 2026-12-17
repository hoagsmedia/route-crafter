const policy="default-src 'none'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; form-action 'self' https://accounts.google.com; frame-ancestors 'none'; base-uri 'none'";
const escapeHTML=text=>text.replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);

const welcome={
  status:200,title:'Route Crafter',detail:'Plan, record and share hikes.',action:'Sign in with Google',
  note:'Invite only. Ask the person who runs this Route Crafter to add your Google account.'
};
const pages={
  welcome,
  signedOut:{...welcome,notice:'Signed out.'},
  invitedOnly:{status:403,title:"This Google account isn't invited",detail:'Ask the person who runs this Route Crafter to add it.',action:'Use another account'},
  changed:{status:403,title:'Different Google account',detail:'This email was invited with a different Google account.',action:'Use another account'},
  failed:{status:400,title:"Sign-in didn't finish.",action:'Try again'},
  limited:{status:429,title:'Too many sign-in attempts. Try again in a minute.',action:'Back'},
  invited:{status:200,title:"You're invited to Route Crafter.",detail:'Plan, record and share hikes.',action:'Sign in with Google'},
  requested:{status:200,title:'Request sent.'},
  inviteExpired:{status:410,title:'This invite link has expired.',detail:'Ask the person who invited you for a new one.'}
};

/** An invite link's page: sign in with Google carrying the invite, or open it in the iPhone app. */
export const invitePage=(res,token)=>token?googlePage(res,'invited','/',undefined,token):googlePage(res,'inviteExpired');

// The icon is the only subresource. Never echo provider errors, OAuth codes or state into a page.
export function googlePage(res,outcome,path='/',email,invite,request){
  const {status,title,detail,action,note,notice}=pages[outcome];
  res.writeHead(status,{'Content-Type':'text/html; charset=utf-8','Content-Security-Policy':policy});
  res.end(`<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${title}${status===200?'':' · Route Crafter'}</title>
<link rel="icon" href="/icon.svg">
<style>
:root{color-scheme:light dark;--paper:#f9faf6;--ink:#253b34;--pine:#173e36;--muted:#56675e;--surface:#fff;--line:#e4e8df}
@media(prefers-color-scheme:dark){
  :root{--paper:#101613;--ink:#eef4ed;--pine:#deef91;--muted:#b5c4bc;--surface:#1a201d;--line:#323c37}
}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;min-height:100dvh;display:grid;place-items:center;text-align:center;
  background:var(--paper);color:var(--ink);font:1rem/1.5 'DM Sans',system-ui,sans-serif;
  padding:calc(24px + env(safe-area-inset-top)) calc(16px + env(safe-area-inset-right))
          calc(24px + env(safe-area-inset-bottom)) calc(16px + env(safe-area-inset-left))}
main{width:min(100%,25rem);padding:clamp(24px,7vw,40px) clamp(18px,6vw,32px);border:1px solid var(--line);
  background:var(--surface);border-radius:22px;box-shadow:0 4px 18px #12302612;text-wrap:balance;overflow-wrap:anywhere}
img{display:block;margin:0 auto 20px}
h1{margin:0;font:800 clamp(1.55rem,6vw,2rem)/1.16 Manrope,system-ui,sans-serif;letter-spacing:-.035em;color:var(--pine)}
p{margin:10px 0 0}
small{display:block;font-size:.875rem;color:var(--muted);margin-top:18px}
strong{display:block;margin-top:18px}
a{display:flex;justify-content:center;align-items:center;gap:12px;margin-top:28px;padding:12px 16px;min-height:48px;
  border:1px solid #747775;border-radius:24px;background:white;color:#1f1f1f;font-weight:600;text-decoration:none}
a:hover{background:#f2f2f2}a.app{margin-top:12px;background:var(--pine);border-color:var(--pine);color:var(--paper)}a.app:hover{background:var(--pine);opacity:.9}a:focus-visible{outline:3px solid var(--pine);outline-offset:4px}
svg{flex:none}
form{display:grid;gap:8px;margin-top:24px;text-align:left}label{font-size:.875rem;color:var(--muted)}
input,textarea{font:inherit;color:var(--ink);background:var(--paper);border:1px solid var(--line);border-radius:12px;padding:10px 12px;width:100%}
textarea{min-height:5.5rem;resize:vertical}
button{margin-top:8px;min-height:48px;border:0;border-radius:24px;background:var(--pine);color:var(--paper);font:600 1rem/1 'DM Sans',system-ui,sans-serif}
button:focus-visible,input:focus-visible,textarea:focus-visible{outline:3px solid var(--pine);outline-offset:2px}
</style></head>
<body><main>
<img src="/icon.svg" width="84" height="84" alt="${status===200?'':'Route Crafter'}">
<h1>${title}</h1>
${email?`<p><bdi>${escapeHTML(email)}</bdi></p>`:''}
${detail?`<p>${detail}</p>`:''}
${notice?`<strong>${notice}</strong>`:''}
${request?`<form method="post" action="/auth/request">
<label for="name">Name</label><input id="name" name="name" maxlength="60" autocomplete="name" value="${escapeHTML(request.name||'')}">
<label for="note">Note (optional)</label><textarea id="note" name="note" maxlength="280"></textarea>
<button type="submit">Request access</button></form>`:''}
${!action?'':outcome==='limited'?`<a href="/welcome">${action}</a>`:`<a href="/auth/google/start?${invite?'invite='+invite:'return='+encodeURIComponent(path)}">
<svg aria-hidden="true" width="20" height="20" viewBox="0 0 18 18">
<path fill="#4285F4" d="M17.64 9.205c0-.639-.057-1.252-.164-1.841H9v3.481h4.844a4.14 4.14 0 0 1-1.796 2.716v2.258h2.909c1.702-1.567 2.683-3.875 2.683-6.614Z"/>
<path fill="#34A853" d="M9 18c2.43 0 4.467-.806 5.957-2.181l-2.909-2.258c-.806.54-1.837.859-3.048.859-2.344 0-4.328-1.583-5.036-3.71H.957v2.331A9 9 0 0 0 9 18Z"/>
<path fill="#FBBC05" d="M3.964 10.71a5.41 5.41 0 0 1 0-3.42V4.959H.957a9 9 0 0 0 0 8.082Z"/>
<path fill="#EA4335" d="M9 3.58c1.321 0 2.508.454 3.44 1.346l2.582-2.581C13.463.892 11.426 0 9 0A9 9 0 0 0 .957 4.959L3.964 7.29C4.672 5.163 6.656 3.58 9 3.58Z"/>
</svg>${action}</a>`}
${note?`<small>${note}</small>`:''}
</main></body></html>`);
}
