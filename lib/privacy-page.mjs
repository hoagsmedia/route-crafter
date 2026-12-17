// Public privacy policy (/privacy): readable without signing in, linked from Google's sign-in screen.
const policy="default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
const updated='December 13, 2026';

export function privacyPage(res){
  res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Content-Security-Policy':policy,
    'Cache-Control':'public, max-age=3600','Referrer-Policy':'no-referrer'});
  res.end(`<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>Privacy · Route Crafter</title>
<link rel="icon" href="/icon.svg">
<style>
:root{color-scheme:light dark;--paper:#f9faf6;--ink:#253b34;--pine:#173e36;--muted:#56675e;--surface:#fff;--line:#e4e8df}
@media(prefers-color-scheme:dark){:root{--paper:#101613;--ink:#eef4ed;--pine:#deef91;--muted:#b5c4bc;--surface:#1a201d;--line:#323c37}}
*{box-sizing:border-box}
body{margin:0;background:var(--paper);color:var(--ink);font:1rem/1.6 'DM Sans',system-ui,sans-serif;
  padding:calc(24px + env(safe-area-inset-top)) max(16px,env(safe-area-inset-right)) calc(32px + env(safe-area-inset-bottom)) max(16px,env(safe-area-inset-left))}
main{max-width:42rem;margin:0 auto;background:var(--surface);border:1px solid var(--line);border-radius:22px;padding:clamp(20px,5vw,40px)}
header{display:flex;align-items:center;gap:14px;margin-bottom:8px}
h1{margin:0;font:800 clamp(1.5rem,5vw,1.9rem)/1.2 Manrope,system-ui,sans-serif;letter-spacing:-.03em;color:var(--pine)}
h2{font:700 1.05rem/1.3 Manrope,system-ui,sans-serif;margin:28px 0 6px;color:var(--pine)}
p,li{color:var(--ink)}ul{padding-left:1.2em;margin:6px 0}li{margin:4px 0}
small{color:var(--muted)}a{color:var(--pine)}
</style></head>
<body><main>
<header><img src="/icon.svg" width="48" height="48" alt=""><h1>Route Crafter privacy</h1></header>
<small>Updated ${updated}</small>

<p>Route Crafter is a personal hiking planner that runs on its owner's own server, not a company's cloud. Only people the owner invites can sign in.</p>

<h2>What we keep</h2>
<ul>
<li>Your Google account's email address, name and account ID, to sign you in and keep your library separate. We ask Google for nothing else.</li>
<li>What you create: planned routes, places, notes, shared items and your settings.</li>
<li>Hikes you record and upload: the GPS track, time, distance and elevation. Data in Apple Health stays on your iPhone unless you choose to upload a hike.</li>
<li>The devices you open the app on, so routes and maps can be sent to them.</li>
</ul>

<h2>Where it lives</h2>
<p>Everything above is stored only on the owner's server. It is not sold, used for ads or shared with other companies. Your library is private to you unless you share an item; people you share with see only what you shared.</p>

<h2>Outside services</h2>
<p>To draw maps and plan routes, the server requests data for the areas you view or plan in. These requests carry map areas and coordinates, not your name or email:</p>
<ul>
<li>Map tiles, imagery and elevation: OpenStreetMap, Protomaps, USGS (including 1 m lidar, also read from Mapterhorn's public copy), Esri, Mapbox and Mapzen/AWS.</li>
<li>Sidewalks in San Diego: the City of San Diego's public map data.</li>
<li>Trails and paths: OpenStreetMap (Overpass) and US Forest Service data.</li>
<li>Weather: the US National Weather Service or Open-Meteo.</li>
<li>Water, parks and permits: USGS stream gauges and springs, and Recreation.gov.</li>
<li>Fire perimeters: NIFC. Wilderness boundaries: wilderness.net.</li>
</ul>
<p>Sign-in goes through Google. Public visits pass through Cloudflare, which carries the encrypted connection to the server.</p>

<h2>Cookies</h2>
<p>One sign-in cookie keeps you signed in, and a short-lived one protects the sign-in step. No tracking or advertising cookies.</p>

<h2>Your choices</h2>
<ul>
<li>Sign out any time in Settings; it signs you out on every device.</li>
<li>Delete routes and hikes in the app. To remove your account and everything in it, ask the person who invited you.</li>
<li>You can also remove Route Crafter's access in your Google account settings.</li>
</ul>

<h2>Contact</h2>
<p>Questions go to the person who runs this Route Crafter, at the support email shown on Google's sign-in screen.</p>
</main></body></html>`);
}
