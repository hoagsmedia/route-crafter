// Mt. Whitney in 3D, from real elevation data, for the "3D terrain" section.
// Adapted from the landing page's WebGL terrain renderer. It draws only while the scene is on screen and only
// while something is changing: one short sequence (flat map, low detail, sharp), then it stops.
(() => {
  'use strict';
  const view = document.getElementById('whitney-view');
  if (!view) return;
  const here = document.currentScript.src;
  const canvas = view.querySelector('.whitney-surface'), labels = view.querySelector('.whitney-labels');
  const stageText = document.getElementById('whitney-stage'), replay = document.getElementById('whitney-replay');
  const steps = [...document.querySelectorAll('#whitney-steps li')];
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');

  const clamp01 = t => Math.max(0, Math.min(1, t));
  const mix = (a, b, t) => a + (b - a) * t;
  const smooth = t => { t = clamp01(t); return t * t * (3 - 2 * t); };
  const phase = (t, a, b) => smooth((t - a) / (b - a));

  // Seconds. Flat map, then the ground rises in low detail, then tiles sharpen, then the trail and summit label.
  const RISE = [.7, 2.3], SHARP = [2.7, 6.3], TRAIL = [6.3, 7.5], END = 7.7;
  const SKY_TOP = [.03, .05, .062], SKY_LOW = [.36, .45, .39], HAZE = [.2, .27, .235];

  function multiply(a, b) {
    const out = new Float32Array(16);
    for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++)
      for (let i = 0; i < 4; i++) out[c * 4 + r] += a[i * 4 + r] * b[c * 4 + i];
    return out;
  }
  function camera(eye, center, aspect, fov, near) {
    let [x, y, z] = eye.map((v, i) => v - center[i]);
    const length = Math.hypot(x, y, z); x /= length; y /= length; z /= length;
    const horizontal = Math.hypot(x, z), rx = z / horizontal, rz = -x / horizontal;
    const ux = y * rz, uy = horizontal, uz = -y * rx;
    const view = [rx, ux, x, 0, 0, uy, y, 0, rz, uz, z, 0, -rx * eye[0] - rz * eye[2],
      -ux * eye[0] - uy * eye[1] - uz * eye[2], -x * eye[0] - y * eye[1] - z * eye[2], 1];
    const f = 1 / Math.tan(fov / 2), far = 30;
    return multiply([f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, 2 * near * far / (near - far), 0], view);
  }

  const skyVertex = `
out vec2 ndc;
void main(){ndc=vec2(gl_VertexID==1?3.:-1.,gl_VertexID==2?3.:-1.);gl_Position=vec4(ndc,1.,1.);}`;
  const skyFragment = `
precision highp float;
in vec2 ndc;
uniform float horizon,tanHalf;
uniform vec3 top,low,haze;
out vec4 color;
void main(){
  float up=atan((ndc.y-horizon)*tanHalf);
  vec3 c=mix(low,top,pow(smoothstep(0.,.5,up),.62));
  c=mix(haze,c,smoothstep(-.012,.012,up));
  c+=vec3(.2,.17,.09)*exp(-abs(up)*14.)*(1.-.3*abs(ndc.x));
  float noise=fract(52.9829189*fract(dot(gl_FragCoord.xy,vec2(.06711056,.00583715))));
  color=vec4(c+(noise-.5)/255.,1.);
}`;
  const terrainVertex = `
layout(location=0) in vec2 xz;
layout(location=1) in vec2 heights;
layout(location=2) in vec4 slopes;
layout(location=3) in float order;
uniform mat4 matrix;
uniform float rise,sharp,spacing;
out vec3 n,world;
out float level;
void main(){
  float s=smoothstep(0.,1.,(sharp*1.3-order)/.3);
  level=mix(heights.y,heights.x,s);
  vec2 g=mix(slopes.zw,slopes.xy,s);
  world=vec3(xz.x,.05+(level-.05)*rise,xz.y);
  n=vec3(g.x*rise,2.*spacing,g.y*rise);
  gl_Position=matrix*vec4(world,1.);
}`;
  const terrainFragment = `
precision highp float;
in vec3 n,world;
in float level;
uniform vec3 light,eye,haze;
uniform float metres,apron;
out vec4 color;
float iso(float k){
  float f=fract(k),w=fwidth(k);
  return (1.-clamp(min(f,1.-f)/max(w,1e-4)-.25,0.,1.))*(1.-smoothstep(.22,.55,w));
}
void main(){
  vec3 N=normalize(n);
  float d=max(dot(N,light),0.),h=clamp((level-.05)/.8,0.,1.),steep=1.-smoothstep(.3,.72,N.y);
  vec3 c=mix(vec3(.04,.062,.058),vec3(.66,.72,.62),pow(d,1.6)*(.5+.5*h));
  c=mix(c,c*vec3(.82,.84,.9),steep*.5);
  c+=vec3(.5,.3,.08)*pow(d,3.)*smoothstep(.5,1.,h)*.42;
  float m=(level-.05)*metres;
  c=mix(c,vec3(.86,.92,.84),iso(m/80.)*.24*(.35+.65*d)+iso(m/400.)*.34);
  float fog=1.-exp(-distance(world,eye)*.3);
  color=vec4(mix(c,haze,fog*mix(.82,1.,apron)),1.);
}`;
  const routeVertex = `
layout(location=0) in vec3 pos;
layout(location=1) in vec3 tangent;
layout(location=2) in vec2 route;
uniform mat4 matrix;
uniform vec2 size;
uniform float width;
out vec2 along;
void main(){
  vec4 p=matrix*vec4(pos,1.),v=matrix*vec4(tangent,0.);
  vec2 dir=(v.xy*p.w-p.xy*v.w)*size;
  vec2 norm=vec2(-dir.y,dir.x)/max(length(dir),.000001);
  p.xy+=norm*route.y*width*2./size*p.w;
  gl_Position=p;along=route;
}`;
  const routeFragment = `
precision highp float;
in vec2 along;
uniform float progress,glow;
out vec4 color;
void main(){
  if(along.x>progress)discard;
  float edge=1.-smoothstep(glow>.5?0.:.55,1.,abs(along.y));
  color=vec4(.40,.96,.56,edge*(glow>.5?.26:1.));
}`;

  let scene = null, loading = null, failed = false;
  function program(gl, vertex, fragment, uniforms) {
    const p = gl.createProgram();
    for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]]) {
      const s = gl.createShader(type); gl.shaderSource(s, '#version 300 es\n' + source); gl.compileShader(s);
      gl.attachShader(p, s); gl.deleteShader(s);
    }
    gl.linkProgram(p);
    return { p, uniforms };
  }
  async function finishPrograms(gl, programs) {
    const compiler = gl.getExtension('KHR_parallel_shader_compile');
    while (compiler && programs.some(({ p }) => !gl.getProgramParameter(p, compiler.COMPLETION_STATUS_KHR))) {
      if (gl.isContextLost()) throw Error('Terrain context lost');
      await new Promise(resolve => setTimeout(resolve, 16));
    }
    for (const program of programs) {
      if (!gl.getProgramParameter(program.p, gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(program.p) || 'Shader link failed');
      for (const name of program.uniforms.split(' ')) program[name] = gl.getUniformLocation(program.p, name);
    }
  }
  function loadMesh() {
    return new Promise((resolve, reject) => {
      const worker = new Worker(new URL('whitney-worker.js', here));
      worker.onmessage = ({ data }) => { worker.terminate(); data.error ? reject(Error(data.error)) : resolve(data.mesh); };
      worker.onerror = e => { worker.terminate(); reject(Error(e.message)); };
      worker.postMessage(0);
    });
  }

  async function prepare() {
    const gl = canvas.getContext('webgl2', { antialias: true, alpha: false, powerPreference: 'low-power' });
    if (!gl) throw Error('WebGL 2 is not available');
    const sky = program(gl, skyVertex, skyFragment, 'horizon tanHalf top low haze');
    const terr = program(gl, terrainVertex, terrainFragment, 'matrix rise sharp spacing light eye haze metres apron');
    const rib = program(gl, routeVertex, routeFragment, 'matrix size width progress glow');
    const [mesh] = await Promise.all([loadMesh(), finishPrograms(gl, [sky, terr, rib])]);
    function buffer(target, data) { gl.bindBuffer(target, gl.createBuffer()); gl.bufferData(target, data, gl.STATIC_DRAW); }
    const surface = gl.createVertexArray(); gl.bindVertexArray(surface);
    buffer(gl.ARRAY_BUFFER, mesh.vertices);
    [[2, 0], [2, 8], [4, 16], [1, 32]].forEach(([size, offset], i) => {
      gl.enableVertexAttribArray(i); gl.vertexAttribPointer(i, size, gl.FLOAT, false, 36, offset);
    });
    buffer(gl.ELEMENT_ARRAY_BUFFER, mesh.indices);
    const ribbon = gl.createVertexArray(); gl.bindVertexArray(ribbon);
    buffer(gl.ARRAY_BUFFER, mesh.strip);
    [3, 3, 2].forEach((size, i) => { gl.enableVertexAttribArray(i); gl.vertexAttribPointer(i, size, gl.FLOAT, false, 32, i * 12); });
    // A wide, flat apron at the lowest elevation, so the ground runs on into the haze beyond the data.
    const plain = gl.createVertexArray(); gl.bindVertexArray(plain);
    buffer(gl.ARRAY_BUFFER, new Float32Array([[-40, -40], [40, -40], [-40, 40], [40, 40]].flatMap(([x, z]) => [x, z, .049, .049, 0, 0, 0, 0, 0])));
    [[2, 0], [2, 8], [4, 16], [1, 32]].forEach(([size, offset], i) => {
      gl.enableVertexAttribArray(i); gl.vertexAttribPointer(i, size, gl.FLOAT, false, 36, offset);
    });
    const empty = gl.createVertexArray();
    const g = labels.getContext('2d'), trail = mesh.trail, summit = trail.at(-1);
    const n = mesh.size, fine = mesh.fine;
    function ground(x, z) {
      const u = Math.min(n - 1.0001, Math.max(0, (x + 1) / mesh.step)), v = Math.min(n - 1.0001, Math.max(0, (z + 1) / mesh.step));
      const i = Math.floor(u), j = Math.floor(v), a = j * n + i, f = u - i, k = v - j;
      return (1 - k) * (fine[a] * (1 - f) + fine[a + 1] * f) + k * (fine[a + n] * (1 - f) + fine[a + n + 1] * f);
    }
    let W = 0, H = 0, ratio = 0, dead = false;
    function resize() {
      const w = view.clientWidth, h = view.clientHeight, d = Math.min(devicePixelRatio || 1, 1.5);
      if (w === W && h === H && d === ratio) return false;
      W = w; H = h; ratio = d;
      for (const c of [canvas, labels]) { c.width = Math.round(w * d); c.height = Math.round(h * d); }
      return true;
    }
    // t is seconds into the sequence.
    function draw(t) {
      if (dead) return;
      resize();
      if (!W || !H) return;
      const rise = phase(t, RISE[0], RISE[1]), sharp = clamp01((t - SHARP[0]) / (SHARP[1] - SHARP[0]));
      const walked = phase(t, TRAIL[0], TRAIL[1]), settle = phase(t, RISE[0], RISE[1] + 1.2);
      // From just east of Whitney Portal, looking west up the canyon to the crest. Starts higher over the flat map,
      // then drops to a low, oblique view as the ground rises. A slow push-in carries through the sharpening.
      const aspect = W / H, tall = clamp01((1.25 - aspect) / .6), push = smooth(t / END);
      const eye = [mix(.5, .64, settle) - .04 * push, mix(1.25, .8, settle), mix(-.75, -.94, settle) + .04 * push];
      const center = [mix(-.1, -.55, settle), mix(.05, .5, settle) + .05 * tall, mix(-.05, .2, settle)];
      const fov = mix(.7, .95, tall);
      const tanHalf = Math.tan(fov / 2);
      const M = camera(eye, center, aspect, fov, .02);
      const pitch = Math.atan2(eye[1] - center[1], Math.hypot(eye[0] - center[0], eye[2] - center[2]));
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.disable(gl.DEPTH_TEST); gl.disable(gl.BLEND); gl.depthMask(false);
      gl.useProgram(sky.p); gl.bindVertexArray(empty);
      gl.uniform1f(sky.horizon, Math.tan(pitch) / tanHalf); gl.uniform1f(sky.tanHalf, tanHalf);
      gl.uniform3fv(sky.top, SKY_TOP); gl.uniform3fv(sky.low, SKY_LOW); gl.uniform3fv(sky.haze, HAZE);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.depthMask(true); gl.clear(gl.DEPTH_BUFFER_BIT); gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LEQUAL);
      gl.useProgram(terr.p);
      gl.uniformMatrix4fv(terr.matrix, false, M);
      gl.uniform1f(terr.rise, rise); gl.uniform1f(terr.sharp, sharp); gl.uniform1f(terr.spacing, mesh.step);
      gl.uniform3f(terr.light, .48, .6, .64); gl.uniform3fv(terr.eye, eye); gl.uniform3fv(terr.haze, HAZE);
      gl.uniform1f(terr.metres, mesh.metres);
      gl.uniform1f(terr.apron, 1); gl.bindVertexArray(plain); gl.depthMask(false); gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.uniform1f(terr.apron, 0); gl.bindVertexArray(surface); gl.depthMask(true);
      gl.drawElements(gl.TRIANGLES, mesh.indices.length, gl.UNSIGNED_SHORT, 0);
      if (walked > 0) {
        gl.useProgram(rib.p); gl.bindVertexArray(ribbon);
        gl.uniformMatrix4fv(rib.matrix, false, M); gl.uniform2f(rib.size, W, H); gl.uniform1f(rib.progress, walked);
        gl.enable(gl.BLEND); gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        gl.depthMask(false);
        for (const [width, glow] of [[5, 1], [1.7, 0]]) {
          gl.uniform1f(rib.width, width); gl.uniform1f(rib.glow, glow);
          gl.drawArrays(gl.TRIANGLE_STRIP, 0, trail.length * 2);
        }
        gl.depthMask(true); gl.disable(gl.BLEND);
      }
      g.setTransform(ratio, 0, 0, ratio, 0, 0); g.clearRect(0, 0, W, H);
      const shown = phase(t, TRAIL[1] - .5, TRAIL[1]);
      if (shown > 0) {
        const [x, y, z] = summit, w = M[3] * x + M[7] * y + M[11] * z + M[15];
        const sx = (1 + (M[0] * x + M[4] * y + M[8] * z + M[12]) / w) * W / 2, sy = (1 - (M[1] * x + M[5] * y + M[9] * z + M[13]) / w) * H / 2;
        const text = '▲ MT. WHITNEY · 14,505 FT';
        g.globalAlpha = shown; g.font = '600 10px ui-monospace,Menlo,monospace';
        const tw = g.measureText(text).width + 16, bx = Math.max(6, Math.min(W - tw - 6, sx - tw / 2)), by = Math.max(6, sy - 40);
        g.strokeStyle = '#efcf8e'; g.lineWidth = 1; g.beginPath(); g.moveTo(sx, sy - 3); g.lineTo(sx, by + 20); g.stroke();
        g.fillStyle = 'rgba(12,22,17,.88)'; g.beginPath(); g.roundRect(bx, by, tw, 20, 5); g.fill();
        g.fillStyle = '#efcf8e'; g.fillText(text, bx + 8, by + 14);
        g.beginPath(); g.arc(sx, sy, 3.5, 0, 2 * Math.PI); g.fillStyle = '#f4fbf1'; g.fill();
        g.globalAlpha = 1;
      }
      view.classList.add('rendered');
    }
    canvas.addEventListener('webglcontextlost', event => { event.preventDefault(); dead = true; view.classList.remove('rendered'); stop(); });
    return { draw, resize };
  }

  // ---- Playback: one pass, then still. Nothing runs while the scene is off screen. ----
  let visible = false, raf = 0, clock = 0, last = 0, done = false, stage = -1;
  function label(t) {
    const now = t < RISE[0] ? 0 : t < SHARP[0] + .2 ? 1 : t < SHARP[1] ? 2 : 3;
    if (now === stage) return;
    stage = now;
    if (stageText) {
      stageText.textContent = ['Flat map', 'Low detail', 'Sharpening', 'Sharp'][now];
      stageText.parentNode.classList.toggle('is-busy', now === 1 || now === 2);
    }
    steps.forEach((li, i) => {
      const at = Math.min(now, 2);
      li.classList.toggle('is-active', i === at); li.classList.toggle('is-past', i < at);
    });
  }
  function stop() { if (raf) cancelAnimationFrame(raf); raf = 0; }
  function frame(now) {
    raf = 0;
    if (!scene || !visible) return;
    clock = Math.min(END, clock + Math.min(.05, (now - last) / 1000)); last = now;
    scene.draw(clock); label(clock);
    if (clock < END) raf = requestAnimationFrame(frame);
    else { done = true; if (replay) replay.hidden = false; }
  }
  function run() {
    if (!scene || !visible || raf) return;
    if (reduced.matches || done) { clock = END; scene.draw(END); label(END); done = true; return; }
    last = performance.now(); raf = requestAnimationFrame(frame);
  }
  function load() {
    if (loading || failed) return;
    loading = prepare().then(ready => { scene = ready; run(); }).catch(() => { failed = true; view.classList.add('failed'); label(END); });
  }
  if (replay) replay.addEventListener('click', () => { if (!scene) return; done = false; clock = 0; stage = -1; replay.hidden = true; run(); });
  if (reduced.matches) label(END);
  if (!('IntersectionObserver' in window) || !window.Worker) { view.classList.add('failed'); label(END); return; }
  // Fetch and build a little before the scene scrolls in; play once a good part of it is on screen.
  new IntersectionObserver(entries => { if (entries.some(e => e.isIntersecting)) load(); }, { rootMargin: '600px 0px' }).observe(view);
  new IntersectionObserver(entries => {
    for (const e of entries) visible = e.isIntersecting;
    if (visible) run(); else stop();
  }, { threshold: .35 }).observe(view);
  new ResizeObserver(() => { if (scene && visible && !raf && scene.resize()) scene.draw(clock); }).observe(view);
})();
