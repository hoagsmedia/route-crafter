// Measures every drawn device frame on the landing page and fails if a body or screen is off its real
// width/height ratio by more than 1%. Sizes are Apple's published ones (see the comments in docs/index.html).
// Usage: serve docs/ (python3 -m http.server 8791 -d docs), then
//   PLAYWRIGHT=/path/to/playwright-core CHROME=/path/to/chrome node scripts/check-device-frames.mjs [base URL]
import {createRequire} from 'node:module';
const {chromium}=createRequire(import.meta.url)(process.env.PLAYWRIGHT||'playwright-core');
const base=process.argv[2]||'http://127.0.0.1:8791';
const sizes=[[1440,900],[1180,820],[1024,768],[820,1180],[768,1024],[390,844],[320,640]];
const real={
  iphone:{body:71.9/150,screen:1206/2622},
  watch:{body:44/49,screen:422/514},
  macbook:{body:312.6/221.2,screen:3024/1964},
  ipad:{body:249.7/177.5,screen:2420/1668},
};
const browser=await chromium.launch(process.env.CHROME?{executablePath:process.env.CHROME}:{});
let failed=0;
for(const [width,height] of sizes){
  const touch=width<1200,context=await browser.newContext({viewport:{width,height},hasTouch:touch,isMobile:width<700});
  const page=await context.newPage();
  await page.goto(base+'/index.html',{waitUntil:'load'});
  await page.waitForFunction(()=>window.rcReady);
  await page.waitForTimeout(400);
  // A section whose content is a drawing is shown without its device; measure the frame it would get.
  await page.evaluate(()=>document.querySelectorAll('.unframed').forEach(el=>el.classList.remove('unframed')));
  await page.waitForTimeout(200);
  const found=await page.evaluate(()=>{
    // Layout size before any rotation, to a fraction of a pixel.
    const size=el=>{const c=getComputedStyle(el);return [parseFloat(c.width),parseFloat(c.height)];};
    const pad=matchMedia('(min-width:700px) and (max-width:1180px)').matches;
    const rows=[];
    document.querySelectorAll('.iphone').forEach(el=>rows.push(['iphone',el.closest('section').id,size(el),size(el.querySelector('.iphone-screen'))]));
    document.querySelectorAll('.watch-case').forEach(el=>rows.push(['watch',el.closest('section').id,size(el),size(el.querySelector('.watch-screen'))]));
    document.querySelectorAll('.laptop-lid').forEach(el=>rows.push([pad?'ipad':'macbook',el.closest('section').id,size(el),size(el.querySelector('.laptop-screen'))]));
    return rows;
  });
  for(const [device,section,body,screen] of found){
    for(const [part,[w,h]] of [['body',body],['screen',screen]]){
      const ratio=w/h,want=real[device][part],off=Math.abs(ratio/want-1)*100,ok=off<=1;
      if(!ok)failed++;
      console.log(`${ok?'ok  ':'FAIL'} ${width}x${height} ${device.padEnd(7)} #${section.padEnd(7)} ${part.padEnd(6)} ${w.toFixed(1)}x${h.toFixed(1)} ratio ${ratio.toFixed(4)} real ${want.toFixed(4)} off ${off.toFixed(2)}%`);
    }
  }
  await context.close();
}
await browser.close();
if(failed){console.error(failed+' measurement(s) off by more than 1%');process.exit(1);}
