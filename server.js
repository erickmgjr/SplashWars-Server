import express from "express";
import cors from "cors";
import http from "http";
import crypto from "crypto";
import fs from "fs";
import jwt from "jsonwebtoken";
import { WebSocketServer } from "ws";

const PORT = process.env.PORT || 8080;
const JWT_SECRET = process.env.JWT_SECRET || "CHANGE_ME_NOW";
const DATA_FILE = "./data.json";

const app = express();
app.use(cors({ origin: "*" }));
app.use(express.json({ limit: "1mb" }));

/**
 * IMPORTANT (Render):
 * - On free tiers, the filesystem can reset when the service restarts/redeploys.
 * - This file save works while the instance is alive. For "forever" persistence,
 *   later you can switch to a real DB (Firestore/Supabase/Render Disk).
 */
let store = { users: {} };
function loadStore(){
  try{
    if(fs.existsSync(DATA_FILE)){
      store = JSON.parse(fs.readFileSync(DATA_FILE, "utf-8") || "{}");
      if(!store.users) store.users = {};
    }
  }catch{ store = { users: {} }; }
}
function saveStore(){
  try{ fs.writeFileSync(DATA_FILE, JSON.stringify(store, null, 2)); }catch{}
}
loadStore();

function pbkdf(password, salt){
  return crypto.pbkdf2Sync(password, salt, 120000, 32, "sha256").toString("hex");
}
function signToken(username){
  return jwt.sign({ username }, JWT_SECRET, { expiresIn: "30d" });
}
function auth(req,res,next){
  const h=req.headers.authorization||"";
  const token=h.startsWith("Bearer ")?h.slice(7):"";
  try{ req.user = jwt.verify(token, JWT_SECRET); next(); }
  catch{ res.status(401).json({ error:"Unauthorized" }); }
}

function levelFromXP(xp){ return 1 + Math.floor(Math.max(0,xp)/500); }
function passLevelFromXP(xp){ return 1 + Math.floor(Math.max(0,xp)/250); }

function defaultSave(username){
  return {
    displayName: username,
    skin: "default_boy",
    wb: 0,
    xp: 0,
    level: 1,
    pass: { owned:false, xp:0, level:1 },
    owned: { characters:["default_boy","default_girl"], emotes:[], packs:[] },
    playSeconds: 0,
    nextWbAt: 30*60
  };
}

app.post("/signup",(req,res)=>{
  const username=String(req.body.username||"").trim().toLowerCase();
  const password=String(req.body.password||"").trim();
  if(!/^[a-z0-9_]{3,16}$/i.test(username)) return res.status(400).json({error:"Bad username"});
  if(password.length<8) return res.status(400).json({error:"Password 8+ required"});
  if(store.users[username]) return res.status(409).json({error:"Taken"});

  const salt=crypto.randomBytes(16).toString("hex");
  const passhash=pbkdf(password,salt);
  store.users[username]={ salt, passhash, data: defaultSave(username), createdAt: Date.now() };
  saveStore();
  res.json({ token: signToken(username) });
});

app.post("/login",(req,res)=>{
  const username=String(req.body.username||"").trim().toLowerCase();
  const password=String(req.body.password||"").trim();
  const u=store.users[username];
  if(!u) return res.status(401).json({error:"Invalid"});
  if(pbkdf(password,u.salt)!==u.passhash) return res.status(401).json({error:"Invalid"});
  res.json({ token: signToken(username) });
});

app.post("/load",auth,(req,res)=>{
  const u=store.users[req.user.username];
  if(!u) return res.status(404).json({error:"Not found"});
  res.json({ data: u.data || defaultSave(req.user.username) });
});

app.post("/save",auth,(req,res)=>{
  const u=store.users[req.user.username];
  if(!u) return res.status(404).json({error:"Not found"});
  const data=req.body.data;
  if(!data || typeof data!=="object") return res.status(400).json({error:"Bad data"});

  data.xp = data.xp|0;
  data.level = levelFromXP(data.xp);
  data.pass = data.pass || { owned:false, xp:0, level:1 };
  data.pass.xp = data.pass.xp|0;
  data.pass.level = passLevelFromXP(data.pass.xp);

  u.data=data;
  saveStore();
  res.json({ ok:true });
});

const server=http.createServer(app);
const wss=new WebSocketServer({ server, path:"/ws" });

function tokenFromURL(url){
  try{ return new URL(url,"http://x").searchParams.get("token") || ""; }
  catch{ return ""; }
}
function clamp(v,a,b){ return Math.max(a,Math.min(b,v)); }

/* ========= Game Rules ========= */
const ROOM_MAX=30;
const TICK_HZ=15;

const WEAPONS = {
  pistol:  { name:"Pistol",  dmg:18,  rof:6.5, range:60, spread:0.015, mag:12, reload:1.4 },
  rifle:   { name:"Rifle",   dmg:15,  rof:10,  range:75, spread:0.02,  mag:30, reload:1.8 },
  shotgun: { name:"Shotgun", dmg:9,   rof:1.2, range:30, spread:0.09,  mag:6,  reload:2.1, pellets:7 },
  launcher:{ name:"Soaker",  dmg:28,  rof:1.0, range:55, spread:0.03,  mag:4,  reload:2.4, projectile:true, speed:26 }
};

const LOOT_TABLE = [
  { kind:"weapon", id:"pistol",  w:40 },
  { kind:"weapon", id:"rifle",   w:28 },
  { kind:"weapon", id:"shotgun", w:22 },
  { kind:"weapon", id:"launcher",w:10 },
];

function pickWeighted(list){
  const sum=list.reduce((a,x)=>a+x.w,0);
  let r=Math.random()*sum;
  for(const it of list){ r-=it.w; if(r<=0) return it; }
  return list[list.length-1];
}

const BUILD_KINDS = {
  wall:  { hp: 180, cost:10 },
  floor: { hp: 160, cost:10 },
  ramp:  { hp: 170, cost:10 }
};

const room={
  phase:"LOBBY",
  timeLeft:0,
  zone:{ cx:0, cz:0, r:140 },
  bus:{ x:-260, y:40, z:-260, yaw:Math.PI/4, t:0 },

  players:new Map(),
  bots:new Map(),
  builds:[], // {id,kind,x,y,z,yaw,hp,owner}
  nextBuildId: 1,

  loot:[],   // {id, kind, itemId, x,y,z}
  nextLootId: 1,

  projectiles:[], // {id,x,y,z,vx,vy,vz,owner,ttl,dmg}
  nextProjId: 1,

  props: [], // harvestables {id,x,z,hp}
};

function seedWorld(){
  // deterministic-ish props
  room.props = [];
  let id=1;
  for(let i=0;i<140;i++){
    const x = (Math.random()-0.5)*340;
    const z = (Math.random()-0.5)*340;
    room.props.push({ id:id++, x, z, hp: 60 + Math.floor(Math.random()*60) });
  }
}

function spawnLoot(){
  room.loot = [];
  room.nextLootId = 1;
  for(let i=0;i<80;i++){
    const pick = pickWeighted(LOOT_TABLE);
    room.loot.push({
      id: room.nextLootId++,
      kind: pick.kind,
      itemId: pick.id,
      x: (Math.random()-0.5)*300,
      y: 1.1,
      z: (Math.random()-0.5)*300
    });
  }
}

function ensureBots(){
  const need = Math.max(0, ROOM_MAX - room.players.size);
  while(room.bots.size < need){
    const id="bot_"+String(room.bots.size+1).padStart(2,"0");
    room.bots.set(id, makePlayer(id, true, null));
  }
  while(room.bots.size > need){
    const last="bot_"+String(room.bots.size).padStart(2,"0");
    room.bots.delete(last);
  }
}

function makePlayer(id, isBot, username){
  return {
    id,
    isBot,
    username,
    skin: "default_boy",
    state:"LOBBY",
    x:0,y:1.8,z:0, vy:0,
    yaw:0,pitch:0,
    soak:100, shield:0,
    elims:0,
    glider:false, canGliderAt:0,
    lastShotAt:0,
    inv: [null,null,null,null,null], // weapon ids
    ammo: {}, // weaponId -> ammo in mag
    activeSlot: 0,
    mats: 0,
    _lastInput:null,
    ai:{ tx:0, tz:0, shootCd:0, harvestCd:0, wantLoot:true }
  };
}

function resetMatch(){
  room.phase="BUS";
  room.timeLeft=35;
  room.zone={ cx:0, cz:0, r:140 };
  room.bus={ x:-260, y:40, z:-260, yaw:Math.PI/4, t:0 };
  room.builds = [];
  room.nextBuildId = 1;
  room.projectiles = [];
  room.nextProjId = 1;

  seedWorld();
  spawnLoot();

  const init=(p)=>{
    p.state="BUS";
    p.x=room.bus.x; p.y=room.bus.y; p.z=room.bus.z;
    p.vy=0; p.soak=100; p.shield=0; p.elims=0;
    p.glider=false; p.canGliderAt=Date.now()+900;
    p.lastShotAt=0; p._lastInput=null;
    p.inv=[null,null,null,null,null];
    p.ammo={};
    p.activeSlot=0;
    p.mats=0;
    if(p.isBot){
      p.ai.tx=(Math.random()-0.5)*240;
      p.ai.tz=(Math.random()-0.5)*240;
      p.ai.shootCd=0.5+Math.random();
      p.ai.harvestCd=0.2;
      p.ai.wantLoot=true;
    }
  };
  for(const p of room.players.values()) init(p);
  for(const b of room.bots.values()) init(b);
}

function startMatchIfReady(){
  if(room.players.size>=1 && room.phase==="LOBBY"){
    ensureBots();
    resetMatch();
  }
}

function aliveCount(){
  let alive=0;
  for(const p of room.players.values()) if(p.state!=="DEAD") alive++;
  for(const b of room.bots.values()) if(b.state!=="DEAD") alive++;
  return alive;
}

function busStep(dt){
  room.bus.t += dt;
  const t=room.bus.t;
  room.bus.x = -260 + (t/35)*520;
  room.bus.z = -260 + (t/35)*520;
  room.bus.y = 40;
  const stick=(p)=>{ if(p.state==="BUS"){ p.x=room.bus.x; p.y=room.bus.y; p.z=room.bus.z; } };
  for(const p of room.players.values()) stick(p);
  for(const b of room.bots.values()) stick(b);
}

function stepAir(p,dt){
  if(p.state!=="AIR") return;
  if(!p.glider){
    p.vy -= 20*dt;
    p.y += p.vy*dt;
  }else{
    p.vy = Math.max(p.vy - 6*dt, -4);
    p.y += p.vy*dt;
    const fx=Math.sin(p.yaw), fz=-Math.cos(p.yaw);
    p.x += fx*6*dt;
    p.z += fz*6*dt;
  }
  if(p.y<=1.8){ p.y=1.8; p.vy=0; p.state="FIGHT"; }
  p.x=clamp(p.x,-330,330);
  p.z=clamp(p.z,-330,330);
}

function zoneStep(){
  if(room.phase!=="FIGHT") return;
  const total=220;
  const elapsed= total - room.timeLeft;
  room.zone.r = Math.max(28, 140 - (elapsed/total)*112);
}
function applyZoneDamage(p,dt){
  if(p.state!=="FIGHT") return;
  const dx=p.x-room.zone.cx, dz=p.z-room.zone.cz;
  if(Math.hypot(dx,dz)>room.zone.r){
    // storm hurts shield then soak
    let dmg=12*dt;
    if(p.shield>0){
      const take=Math.min(p.shield,dmg);
      p.shield-=take;
      dmg-=take;
    }
    if(dmg>0){
      p.soak=Math.max(0,p.soak-dmg);
      if(p.soak<=0) p.state="DEAD";
    }
  }
}

function award(username,{wb=0,xp=0,passXP=0}){
  const u=store.users[username]; if(!u) return;
  u.data=u.data||defaultSave(username);
  u.data.wb=(u.data.wb|0)+(wb|0);
  u.data.xp=(u.data.xp|0)+(xp|0);
  u.data.level=levelFromXP(u.data.xp);
  u.data.pass=u.data.pass||{owned:false,xp:0,level:1};
  u.data.pass.xp=(u.data.pass.xp|0)+(passXP|0);
  u.data.pass.level=passLevelFromXP(u.data.pass.xp);
  saveStore();
}

const conns=new Map(); // id -> {ws, username, playerId}
let nextConnId=1;

function sendReward(username){
  const u=store.users[username]; if(!u) return;
  const msg=JSON.stringify({ t:"reward", wb:u.data?.wb|0, xp:u.data?.xp|0, passXP:u.data?.pass?.xp|0 });
  for(const c of conns.values()){
    if(c.username===username && c.ws.readyState===1) c.ws.send(msg);
  }
}

/* BUILD */
function placeBuild(ownerP, kind, x,y,z, yaw){
  const info=BUILD_KINDS[kind];
  if(!info) return;
  if(ownerP.mats < info.cost) return;

  ownerP.mats -= info.cost;

  if(room.builds.length > 520) room.builds.shift();
  const id = room.nextBuildId++;
  room.builds.push({ id, owner: ownerP.username || ownerP.id, kind, x, y, z, yaw, hp: info.hp });
}

/* LOOT */
function tryPickup(p){
  // nearest loot within 2.4
  let best=null, bestD=1e9;
  for(const it of room.loot){
    const dx=it.x-p.x, dz=it.z-p.z;
    const d=Math.hypot(dx,dz);
    if(d<2.4 && d<bestD){ bestD=d; best=it; }
  }
  if(!best) return;

  // add to inventory
  if(best.kind==="weapon"){
    const empty = p.inv.findIndex(x=>x===null);
    if(empty===-1) return; // no room
    p.inv[empty]=best.itemId;
    const w=WEAPONS[best.itemId];
    p.ammo[best.itemId]=w.mag;
  }
  // remove loot
  room.loot = room.loot.filter(x=>x.id!==best.id);
}

/* HARVEST */
function tryHarvest(p, dt){
  if(p.state!=="FIGHT") return;
  const inp=p._lastInput||{};
  if(!inp.harvest) return;

  // nearest prop within 3.0
  let best=null, bestD=1e9;
  for(const pr of room.props){
    const dx=pr.x-p.x, dz=pr.z-p.z;
    const d=Math.hypot(dx,dz);
    if(d<3.0 && d<bestD){ bestD=d; best=pr; }
  }
  if(!best) return;

  // "hit" it
  best.hp -= 28*dt;
  if(best.hp <= 0){
    p.mats = Math.min(999, p.mats + 35);
    room.props = room.props.filter(x=>x.id!==best.id);
  }
}

/* Combat */
function dirFromYawPitch(yaw, pitch){
  const cy=Math.cos(yaw), sy=Math.sin(yaw);
  const cp=Math.cos(pitch), sp=Math.sin(pitch);
  // forward vector
  return { x: sy*cp, y: sp, z: -cy*cp };
}

function applyDamage(target, dmg){
  if(target.shield>0){
    const take=Math.min(target.shield, dmg);
    target.shield -= take;
    dmg -= take;
  }
  if(dmg>0){
    target.soak = Math.max(0, target.soak - dmg);
    if(target.soak<=0) target.state="DEAD";
  }
}

function doHitscan(shooter, weaponId){
  const w=WEAPONS[weaponId]; if(!w) return;
  const range=w.range;
  const dmg=w.dmg;

  // direction
  const d=dirFromYawPitch(shooter.yaw, shooter.pitch);
  const ax=d.x, az=d.z;

  // Find nearest target (ignore y, cheap)
  let bestP=null, bestDist=1e9;
  const tryTarget=(t)=>{
    if(t.state!=="FIGHT" || t.id===shooter.id) return;
    const dx=t.x-shooter.x, dz=t.z-shooter.z;
    const dist=Math.hypot(dx,dz);
    if(dist>range || dist<0.1) return;
    const dot=(dx/dist)*ax + (dz/dist)*az;
    if(dot<0.90) return;
    if(dist<bestDist){ bestDist=dist; bestP=t; }
  };
  for(const p of room.players.values()) tryTarget(p);
  for(const b of room.bots.values()) tryTarget(b);

  // Build hit (simple)
  let bestB=null, bestBD=1e9;
  for(const b of room.builds){
    const dx=b.x-shooter.x, dz=b.z-shooter.z;
    const dist=Math.hypot(dx,dz);
    if(dist>range) continue;
    const dot=(dx/(dist||1))*ax + (dz/(dist||1))*az;
    if(dot<0.96) continue;
    if(dist<bestBD){ bestBD=dist; bestB=b; }
  }
  if(bestB && bestBD < bestDist){
    bestB.hp -= 35;
    if(bestB.hp <= 0) room.builds = room.builds.filter(x=>x.id!==bestB.id);
    return;
  }

  if(bestP){
    const before = bestP.state;
    applyDamage(bestP, dmg);
    if(before!=="DEAD" && bestP.state==="DEAD"){
      shooter.elims=(shooter.elims|0)+1;
      if(!shooter.isBot && shooter.username){
        award(shooter.username,{ xp:120, passXP:80 });
        sendReward(shooter.username);
      }
    }
  }
}

function spawnProjectile(shooter, weaponId){
  const w=WEAPONS[weaponId];
  const d=dirFromYawPitch(shooter.yaw, shooter.pitch);
  const sp=w.speed;
  const id=room.nextProjId++;
  room.projectiles.push({
    id,
    x:shooter.x, y:shooter.y+0.9, z:shooter.z,
    vx:d.x*sp, vy:d.y*sp, vz:d.z*sp,
    owner: shooter.id,
    ttl: 2.6,
    dmg: w.dmg
  });
}

function stepProjectiles(dt){
  const next=[];
  for(const pr of room.projectiles){
    pr.ttl -= dt;
    if(pr.ttl<=0) continue;

    pr.vy -= 9*dt;
    pr.x += pr.vx*dt;
    pr.y += pr.vy*dt;
    pr.z += pr.vz*dt;

    // ground hit
    if(pr.y <= 1.0){
      continue;
    }

    // hit players within radius 1.2
    let hit=false;
    const hitTarget=(t)=>{
      if(hit) return;
      if(t.state!=="FIGHT") return;
      if(t.id===pr.owner) return;
      const dx=t.x-pr.x, dy=(t.y+0.9)-pr.y, dz=t.z-pr.z;
      if(Math.hypot(dx,dy,dz) < 1.2){
        const before=t.state;
        applyDamage(t, pr.dmg);
        if(before!=="DEAD" && t.state==="DEAD"){
          const shooter = room.players.get(pr.owner) || room.bots.get(pr.owner);
          if(shooter){
            shooter.elims=(shooter.elims|0)+1;
            if(!shooter.isBot && shooter.username){
              award(shooter.username,{ xp:120, passXP:80 });
              sendReward(shooter.username);
            }
          }
        }
        hit=true;
      }
    };
    for(const p of room.players.values()) hitTarget(p);
    for(const b of room.bots.values()) hitTarget(b);
    if(hit) continue;

    next.push(pr);
  }
  room.projectiles = next;
}

function getActiveWeapon(p){
  const id = p.inv[p.activeSlot];
  return id ? WEAPONS[id] : null;
}

function applyInput(p, inp, dt){
  if(p.state==="DEAD") return;
  if(typeof inp.yaw==="number") p.yaw = inp.yaw;
  if(typeof inp.pitch==="number") p.pitch = clamp(inp.pitch,-1.2,1.2);
  if(typeof inp.slot==="number") p.activeSlot = clamp(inp.slot|0,0,4);

  if(p.state!=="FIGHT") return;

  const mx=clamp(Number(inp.mx)||0,-1,1);
  const mz=clamp(Number(inp.mz)||0,-1,1);
  const sprint=!!inp.sprint;
  const speed=sprint?10:7;

  const fx=Math.sin(p.yaw), fz=-Math.cos(p.yaw);
  const rx=Math.cos(p.yaw), rz=Math.sin(p.yaw);

  let vx = rx*mx + fx*(-mz);
  let vz = rz*mx + fz*(-mz);
  const len=Math.hypot(vx,vz);
  if(len>1e-6){ vx/=len; vz/=len; }
  p.x += vx*speed*dt;
  p.z += vz*speed*dt;
  p.x=clamp(p.x,-330,330);
  p.z=clamp(p.z,-330,330);

  // pickup + harvest handled separately
  // reload
  if(inp.reload){
    const weaponId=p.inv[p.activeSlot];
    if(weaponId){
      const w=WEAPONS[weaponId];
      p.ammo[weaponId]=w.mag;
    }
  }

  if(inp.shoot){
    const weaponId=p.inv[p.activeSlot];
    if(!weaponId) return;

    const w=WEAPONS[weaponId];
    const now=Date.now();
    const gap=1000/(w.rof);
    if(!p.lastShotAt || now-p.lastShotAt>gap){
      // ammo check
      p.ammo[weaponId]=p.ammo[weaponId] ?? w.mag;
      if(p.ammo[weaponId] <= 0) return; // needs reload
      p.ammo[weaponId]--;

      p.lastShotAt=now;

      if(w.projectile){
        spawnProjectile(p, weaponId);
      }else if(w.pellets){
        // shotgun pellets
        for(let i=0;i<w.pellets;i++){
          // temporary spread by yaw/pitch offsets
          const oy = (Math.random()-0.5)*w.spread;
          const op = (Math.random()-0.5)*w.spread;
          const oldYaw=p.yaw, oldPitch=p.pitch;
          p.yaw += oy; p.pitch += op;
          doHitscan(p, weaponId);
          p.yaw=oldYaw; p.pitch=oldPitch;
        }
      }else{
        doHitscan(p, weaponId);
      }
    }
  }
}

function botThink(b,dt){
  if(b.state==="BUS"){
    if(Math.random()<0.012){
      b.state="AIR"; b.vy=0; b.glider=false; b.canGliderAt=Date.now()+800; b.yaw=Math.random()*Math.PI*2;
    }
    return;
  }
  if(b.state==="AIR"){
    if(!b.glider && Date.now()>b.canGliderAt && Math.random()<0.03) b.glider=true;
    stepAir(b,dt);
    return;
  }
  if(b.state!=="FIGHT") return;

  // loot first if empty
  const hasWeapon = b.inv.some(x=>x);
  if(!hasWeapon && room.loot.length){
    // walk toward nearest loot
    let best=null, bestD=1e9;
    for(const it of room.loot){
      const dx=it.x-b.x, dz=it.z-b.z;
      const d=Math.hypot(dx,dz);
      if(d<bestD){ bestD=d; best=it; }
    }
    if(best){
      const nx=(best.x-b.x)/(bestD||1);
      const nz=(best.z-b.z)/(bestD||1);
      b.x += nx*6*dt; b.z += nz*6*dt;
      b.yaw = Math.atan2(nx,-nz);
      if(bestD<2.2) tryPickup(b);
    }
  }else{
    // roam
    const dx=b.ai.tx-b.x, dz=b.ai.tz-b.z;
    const dist=Math.hypot(dx,dz);
    if(dist<6){
      b.ai.tx=(Math.random()-0.5)*240;
      b.ai.tz=(Math.random()-0.5)*240;
    }else{
      const nx=dx/dist, nz=dz/dist;
      b.x += nx*5.7*dt; b.z += nz*5.7*dt;
      b.yaw = Math.atan2(nx,-nz);
    }

    // harvest occasionally
    b.ai.harvestCd -= dt;
    if(b.ai.harvestCd<=0 && b.mats<60){
      b.ai.harvestCd = 0.3+Math.random()*0.5;
      // fake harvest: if near a prop, take it
      for(const pr of room.props){
        const d=Math.hypot(pr.x-b.x, pr.z-b.z);
        if(d<2.6){
          pr.hp -= 40;
          if(pr.hp<=0){
            b.mats = Math.min(999, b.mats+35);
            room.props = room.props.filter(x=>x.id!==pr.id);
          }
          break;
        }
      }
    }

    // shooting
    b.ai.shootCd -= dt;
    if(b.ai.shootCd<=0){
      b.ai.shootCd=0.35+Math.random()*0.55;

      // pick a random weapon slot
      const slot = b.inv.findIndex(x=>x);
      if(slot>=0) b.activeSlot=slot;

      const wpn=b.inv[b.activeSlot];
      if(wpn){
        // aim at nearest alive
        let tgt=null, best=1e9;
        const consider=(t)=>{
          if(t.state!=="FIGHT") return;
          if(t.id===b.id) return;
          const d=Math.hypot(t.x-b.x, t.z-b.z);
          if(d<best){ best=d; tgt=t; }
        };
        for(const p of room.players.values()) consider(p);
        for(const o of room.bots.values()) consider(o);
        if(tgt){
          const dx=tgt.x-b.x, dz=tgt.z-b.z;
          b.yaw = Math.atan2(dx, -dz);
          // fire
          const w=WEAPONS[wpn];
          b.ammo[wpn]=b.ammo[wpn] ?? w.mag;
          if(b.ammo[wpn]>0){
            if(w.projectile) spawnProjectile(b, wpn);
            else doHitscan(b, wpn);
            b.ammo[wpn]--;
          }
        }
      }
    }
  }

  applyZoneDamage(b,dt);
}

function broadcastSnapshot(){
  const players=[];
  const invPack=(p)=>({ inv:p.inv, ammo:p.ammo, slot:p.activeSlot, mats:p.mats, shield:p.shield });

  for(const p of room.players.values()){
    players.push({ id:p.id, x:p.x,y:p.y,z:p.z, yaw:p.yaw, pitch:p.pitch, soak:p.soak, shield:p.shield, elims:p.elims, isBot:false, skin:p.skin, ...invPack(p) });
  }
  for(const b of room.bots.values()){
    players.push({ id:b.id, x:b.x,y:b.y,z:b.z, yaw:b.yaw, pitch:b.pitch, soak:b.soak, shield:b.shield, elims:b.elims, isBot:true, skin:b.skin, ...invPack(b) });
  }

  const msg=JSON.stringify({
    t:"snapshot",
    phase: room.phase,
    timeLeft: room.timeLeft,
    zone: room.zone,
    bus: room.bus,
    alive: aliveCount(),
    players,
    builds: room.builds,
    loot: room.loot,
    projectiles: room.projectiles,
    props: room.props
  });

  for(const c of conns.values()){
    if(c.ws.readyState===1) c.ws.send(msg);
  }
}

wss.on("connection",(ws,req)=>{
  const token=tokenFromURL(req.url||"");
  let payload;
  try{ payload=jwt.verify(token,JWT_SECRET); }
  catch{ ws.close(); return; }

  const username=payload.username;
  if(!store.users[username]){ ws.close(); return; }

  const playerId="p_"+username;

  const p = makePlayer(playerId, false, username);
  // pull cosmetic selection from save
  p.skin = store.users[username].data?.skin || "default_boy";

  room.players.set(playerId, p);

  const connId=nextConnId++;
  conns.set(connId,{ ws, username, playerId });
  ws.send(JSON.stringify({ t:"welcome", id: playerId }));

  ensureBots();
  startMatchIfReady();

  ws.on("message",(buf)=>{
    let msg; try{ msg=JSON.parse(String(buf)); }catch{ return; }
    const c=conns.get(connId); if(!c) return;
    const p=room.players.get(c.playerId); if(!p) return;

    if(msg.t==="queue"){
      if(room.phase==="LOBBY") startMatchIfReady();
    }
    if(msg.t==="jump"){
      if(p.state==="BUS"){
        p.state="AIR"; p.vy=0; p.glider=false; p.canGliderAt=Date.now()+800; p.yaw=Math.random()*Math.PI*2;
      }
    }
    if(msg.t==="glider"){
      if(p.state==="AIR" && !p.glider && Date.now()>p.canGliderAt) p.glider=true;
    }
    if(msg.t==="input"){
      p._lastInput = msg;
    }
    if(msg.t==="build"){
      if(room.phase!=="FIGHT") return;
      if(p.state!=="FIGHT") return;
      const kind=String(msg.kind||"");
      const x=Number(msg.x), y=Number(msg.y), z=Number(msg.z), yaw=Number(msg.yaw)||0;
      if(!Number.isFinite(x)||!Number.isFinite(y)||!Number.isFinite(z)) return;
      placeBuild(p, kind, x,y,z, yaw);
    }
    if(msg.t==="pickup"){
      if(p.state==="FIGHT") tryPickup(p);
    }
    if(msg.t==="setSkin"){
      const skin=String(msg.skin||"");
      // allow only known skins for now
      const allowed=new Set(["default_boy","default_girl"]);
      if(allowed.has(skin)){
        p.skin=skin;
        const u=store.users[username];
        u.data=u.data||defaultSave(username);
        u.data.skin=skin;
        saveStore();
      }
    }
  });

  ws.on("close",()=>{
    const c=conns.get(connId);
    if(!c) return;
    conns.delete(connId);
    room.players.delete(c.playerId);
    ensureBots();

    if(room.players.size===0){
      room.phase="LOBBY";
      room.timeLeft=0;
      room.bots.clear();
      room.builds=[];
      room.loot=[];
      room.projectiles=[];
      room.props=[];
    }
  });
});

let lastTick=Date.now();
setInterval(()=>{
  const now=Date.now();
  const dt=Math.min(0.085,(now-lastTick)/1000);
  lastTick=now;

  if(room.players.size===0) return;

  if(room.phase==="LOBBY"){
    ensureBots();
    broadcastSnapshot();
    return;
  }

  room.timeLeft=Math.max(0,room.timeLeft-dt);

  if(room.phase==="BUS"){
    busStep(dt);
    for(const b of room.bots.values()) botThink(b,dt);

    if(room.timeLeft<=0){
      room.phase="AIR";
      room.timeLeft=18;

      const forceAir=(p)=>{
        if(p.state==="BUS"){
          p.state="AIR"; p.vy=0; p.glider=false; p.canGliderAt=Date.now()+800; p.yaw=Math.random()*Math.PI*2;
        }
      };
      for(const p of room.players.values()) forceAir(p);
      for(const b of room.bots.values()) forceAir(b);
    }
  }
  else if(room.phase==="AIR"){
    for(const p of room.players.values()) stepAir(p,dt);
    for(const b of room.bots.values()) botThink(b,dt);

    if(room.timeLeft<=0){
      room.phase="FIGHT";
      room.timeLeft=220;
      const land=(p)=>{ if(p.state==="AIR"){ p.y=1.8; p.vy=0; p.state="FIGHT"; } };
      for(const p of room.players.values()) land(p);
      for(const b of room.bots.values()) land(b);
    }
  }
  else if(room.phase==="FIGHT"){
    for(const p of room.players.values()){
      if(p.state==="FIGHT"){
        p.vy -= 22*dt;
        p.y += p.vy*dt;
        if(p.y<=1.8){ p.y=1.8; p.vy=0; }
      }
      applyInput(p,p._lastInput||{},dt);
      tryHarvest(p, dt);
      applyZoneDamage(p,dt);
    }
    for(const b of room.bots.values()) botThink(b,dt);

    stepProjectiles(dt);
    zoneStep();

    const alive=aliveCount();
    if(alive<=1 || room.timeLeft<=0){
      let winner=null;
      for(const p of room.players.values()){ if(p.state!=="DEAD"){ winner=p; break; } }
      if(!winner){ for(const b of room.bots.values()){ if(b.state!=="DEAD"){ winner=b; break; } } }

      if(winner && !winner.isBot && winner.username){
        award(winner.username,{ wb:100, xp:600, passXP:300 });
        sendReward(winner.username);
      }
      ensureBots();
      resetMatch();
    }
  }

  broadcastSnapshot();
}, 1000/TICK_HZ);

server.listen(PORT, ()=>console.log("SplashWars v3 server running on", PORT));
