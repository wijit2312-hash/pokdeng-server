// เซิร์ฟเวอร์โต๊ะจดยอดป๊อกเด้ง/โป๊กเกอร์ แบบหลายคนเห็นพร้อมกัน
// ไม่ใช้แพ็กเกจภายนอก: รันด้วย `node server.js` ได้เลย (Node 18 ขึ้นไป)
"use strict";
const http = require("http"), fs = require("fs"), path = require("path");
const PORT = process.env.PORT || 3000;
const MAXP = 9, MAXROOMS = 200, MAXBODY = 65536;
const BUILD = process.env.RENDER_GIT_COMMIT || String(Date.now()); // เลขเวอร์ชัน ใช้บอกหน้าจอให้โหลดเวอร์ชันใหม่เอง
const DATA = process.env.DATA_FILE || path.join(__dirname, "data.json");
const ST = [["ธรรมดา", 1], ["สองเด้ง", 2], ["สามเด้ง", 3], ["เรียง", 3], ["สามเหลือง", 3], ["ตอง", 5], ["สเตรทฟลัช", 5]];

let rooms = {};
try { rooms = JSON.parse(fs.readFileSync(DATA, "utf8")) || {}; } catch (e) { rooms = {}; }
const THROWS = ["tomato", "egg", "slipper", "water", "cake", "rose", "heart"], lastThrow = {};
const conns = {}; // roomKey -> Set<{res,pid}>
let saveT = null;
function persist() { clearTimeout(saveT); saveT = setTimeout(() => fs.writeFile(DATA, JSON.stringify(rooms), () => {}), 1000); }

const keyOf = n => String(n || "").trim().toLowerCase().slice(0, 30);
const int = (v, lo, hi) => { v = Math.floor(Number(v)); return Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : 0; };
const baht = n => (n < 0 ? "-" : "") + "฿" + Math.abs(n).toLocaleString("en-US");
const signed = n => (n > 0 ? "+" : "") + baht(n);
function newRoom(name) { return { name, people: [], dealer: null, nid: 1, game: "pok", bets: {}, locked: {}, hands: {}, out: {}, st: {}, pk: {}, pw: {}, round: 0, log: [], last: null, note: "", t: Date.now(), rid: Date.now(), v: 0 }; }

// กู้ห้องจากข้อมูลล่าสุดที่หน้าจอผู้เล่นถืออยู่ (ใช้หลังเซิร์ฟเวอร์รีสตาร์ตหรืออัปเดต) รับเฉพาะรูปแบบที่ถูกต้อง
function restoreRoom(name, s) {
  const r = newRoom(name); if (!s || !Array.isArray(s.people)) return r;
  const str = (v, n) => String(v == null ? "" : v).slice(0, n);
  r.people = s.people.slice(0, MAXP).map(p => ({ id: int(p && p.id, 1, 1e6), name: str(p && p.name, 20).trim() || "ผู้เล่น", chips: int(p && p.chips, -1e9, 1e9), net: int(p && p.net, -1e9, 1e9), buyin: int(p && p.buyin, 0, 1e9), seat: p && p.seat === null ? null : (p && Number.isInteger(p.seat) && p.seat >= 0 && p.seat < MAXP ? p.seat : undefined) }))
    .filter((p, i, a) => p.id && a.findIndex(x => x.id === p.id) === i);
  { const used = new Set(); for (const p of r.people) { if (p.seat != null) { if (used.has(p.seat)) p.seat = undefined; else used.add(p.seat); } } } // ที่นั่งซ้ำ: ให้จัดใหม่ตอนใช้งาน
  const has = i => r.people.some(p => p.id === i);
  r.nid = Math.max(int(s.nid, 1, 1e6), ...r.people.map(p => p.id + 1), 1);
  r.dealer = has(Number(s.dealer)) ? Number(s.dealer) : (r.people[0] ? r.people[0].id : null);
  r.game = s.game === "poker" ? "poker" : "pok"; r.round = int(s.round, 0, 1e6);
  const map = (m, f) => { const o = {}; for (const k in (m || {})) if (/^\d+(_[2-5])?$/.test(k) && has(parseInt(k))) { const v = f(m[k]); if (v !== undefined) o[k] = v; } return o; };
  r.hands = map(s.hands, v => int(v, 1, 5));
  r.bets = map(s.bets, v => int(v, 0, 1e6)); r.pk = map(s.pk, v => int(v, 0, 1e6));
  r.locked = map(s.locked, v => v ? true : undefined); r.pw = map(s.pw, v => v ? true : undefined);
  r.out = map(s.out, v => ["w", "l", "t"].includes(v) ? v : undefined); r.st = map(s.st, v => int(v, 0, ST.length - 1));
  r.log = (Array.isArray(s.log) ? s.log : []).slice(0, 40).map(l => str(l, 400));
  const cleanSettle = x => (x && Array.isArray(x.lines)) ? { lines: x.lines.slice(0, 40).map(l => str(l, 120)), rounds: int(x.rounds, 0, 1e6), t: int(x.t, 0, 1e15), why: str(x.why, 60) } : null;
  if (cleanSettle(s.settle)) r.settle = cleanSettle(s.settle);
  r.settles = (Array.isArray(s.settles) ? s.settles : (r.settle ? [r.settle] : [])).slice(0, 8).map(cleanSettle).filter(Boolean);
  r.note = "กู้ข้อมูลห้องกลับมาแล้วหลังเซิร์ฟเวอร์รีสตาร์ต";
  return r;
}

// ใครต้องจ่ายใคร คิดจากยอดได้-เสียสะสมของแต่ละคน
function owes(room) {
  const c = room.people.filter(p => p.net > 0).map(p => ({ id: p.id, n: p.name, a: p.net })).sort((x, y) => y.a - x.a);
  const d = room.people.filter(p => p.net < 0).map(p => ({ id: p.id, n: p.name, a: -p.net })).sort((x, y) => y.a - x.a);
  const out = []; let i = 0, j = 0;
  while (i < d.length && j < c.length) {
    const m = Math.min(d[i].a, c[j].a);
    out.push({ fromId: d[i].id, from: d[i].n, toId: c[j].id, to: c[j].n, amt: m });
    d[i].a -= m; c[j].a -= m; if (!d[i].a) i++; if (!c[j].a) j++;
  }
  return out;
}

// สรุปว่าใครต้องจ่ายใคร เก็บไว้ในประวัติ แล้วล้างยอดเงินและยอดได้-เสียของทุกคนเป็น 0
function doReset(room, dealerId, why) {
  const lines = owes(room).map(x => x.from + " จ่าย " + x.to + " " + baht(x.amt));
  if (lines.length) {
    room.settle = { lines, rounds: room.round, t: Date.now(), why };
    room.settles = [room.settle].concat(room.settles || []).slice(0, 8);
  }
  for (const x of room.people) { x.chips = 0; x.net = 0; x.buyin = 0; }
  room.bets = {}; room.out = {}; room.st = {}; room.locked = {}; room.hands = {}; room.pk = {}; room.pw = {}; room.round = 0; room.last = null;
  if (room.people.some(x => x.id === dealerId)) room.dealer = dealerId;
  const d = room.people.find(x => x.id === room.dealer);
  room.log.unshift(why + " รีเซ็ตยอด | " + (lines.length ? lines.join(", ") : "ไม่มียอดค้าง")); room.log = room.log.slice(0, 40);
  room.note = why + " รีเซ็ตยอดทุกคนแล้ว เจ้ามือคือ " + (d ? d.name : "-");
}

function apply(room, a) {
  room.locked = room.locked || {}; room.hands = room.hands || {};
  // ที่นั่งรอบโต๊ะมี 9 ที่ (0-8) seat = null คือลุกยืนดูอยู่ ห้องเก่าที่ยังไม่มีเลขที่นั่งจะถูกจัดให้ตามลำดับ
  const freeSeat = () => { for (let i = 0; i < MAXP; i++) if (!room.people.some(x => x.seat === i)) return i; return null; };
  for (const x of room.people) if (x.seat === undefined) x.seat = freeSeat();
  const ownKeys = i => ["bets", "out", "st", "locked"].reduce((acc, m) => acc.concat(Object.keys(room[m]).filter(k => parseInt(k) === i).map(k => [m, k])), []);
  // "ขา": คนหนึ่งลงได้หลายขา ขาแรกใช้คีย์เป็นเลขคน ขาถัดไปเป็น "เลขคน_เลขขา" (สูงสุด 5 ขา) เงินเข้าออกที่คนเดียวกัน
  const hk = a.k != null ? String(a.k) : String(a.id), hOwner = /^\d+(_[2-5])?$/.test(hk) ? room.people.find(x => x.id === parseInt(hk)) : null;
  const hNo = hk.indexOf("_") > 0 ? parseInt(hk.split("_")[1]) : 1;
  const hOk = !!hOwner && hNo <= (room.hands[hOwner.id] || 1);
  const hName = hOk ? hOwner.name + (hNo > 1 || (room.hands[hOwner.id] || 1) > 1 ? " ขา " + hNo : "") : "";
  const id = Number(a.id), P = i => room.people.find(p => p.id === i), p = P(id);
  const players = () => room.people.filter(x => x.id !== room.dealer);
  const delta = i => { const o = room.out[i], b = room.bets[i] || 0, m = ST[room.st[i] || 0][1]; return o === "w" ? b * m : o === "l" ? -b * m : 0; };
  switch (a.type) {
    case "join": {
      const name = String(a.name || "").trim().slice(0, 20);
      if (!name) return { error: "พิมพ์ชื่อของคุณก่อน" };
      if (room.people.length >= MAXP) return { error: "วงเต็มแล้ว (สูงสุด " + MAXP + " คน)" };
      const np = { id: room.nid++, name, chips: int(a.money, -1e9, 1e9), net: 0, seat: freeSeat() };
      room.people.push(np); if (room.dealer == null) room.dealer = np.id;
      room.note = name + " เข้าร่วมวงแล้ว"; return { ok: true, id: np.id };
    }
    case "sit": {
      if (!p) break; const st = int(a.seat, 0, MAXP - 1), who = room.people.find(x => x.seat === st);
      if (who && who.id !== id) return { error: "ที่นั่งนี้ " + who.name + " นั่งอยู่แล้ว" };
      const was = p.seat; p.seat = st; room.note = p.name + (was == null ? " นั่งลงแล้ว" : " ย้ายที่นั่งแล้ว"); break;
    }
    case "stand": {
      if (!p || p.seat == null) break;
      if (id === room.dealer && room.game !== "poker") return { error: p.name + " เป็นเจ้ามือ ลุกไม่ได้ ต้องเปลี่ยนเจ้ามือก่อน" };
      if (ownKeys(id).some(([m]) => m === "locked")) return { error: p.name + " ยืนยันเดิมพันแล้ว ลุกไม่ได้จนกว่าจะจบรอบ" };
      if (room.pk[id] > 0) return { error: p.name + " ลงกองแล้ว ลุกไม่ได้จนกว่าจะจบตานี้" };
      for (const [m, k] of ownKeys(id)) delete room[m][k];
      delete room.pw[id]; p.seat = null; room.note = p.name + " ลุกจากโต๊ะแล้ว"; break;
    }
    case "bet":
      if (hOk && hOwner.seat == null) return { error: hOwner.name + " ต้องนั่งก่อนถึงจะวางเดิมพันได้" };
      if (hOk && room.locked[hk]) return { error: hName + " ยืนยันเดิมพันแล้ว เปลี่ยนไม่ได้จนกว่าจะจบรอบ" };
      if (hOk) room.bets[hk] = int(a.v, 0, 1e6); break;
    case "betadd":
      if (hOk && hOwner.seat == null) return { error: hOwner.name + " ต้องนั่งก่อนถึงจะวางเดิมพันได้" };
      if (hOk && room.locked[hk]) return { error: hName + " ยืนยันเดิมพันแล้ว เปลี่ยนไม่ได้จนกว่าจะจบรอบ" };
      if (hOk) room.bets[hk] = int((room.bets[hk] || 0) + int(a.d, -1e6, 1e6), 0, 1e6); break;
    case "pkadd":
      if (p && p.seat == null) return { error: p.name + " ต้องนั่งก่อนถึงจะลงกองได้" };
      if (p) room.pk[id] = int((room.pk[id] || 0) + int(a.d, -1e6, 1e6), 0, 1e6); break;
    case "lock":
      if (!hOk) break;
      if (hOwner.seat == null) return { error: hOwner.name + " ต้องนั่งก่อนถึงจะวางเดิมพันได้" };
      if (a.v !== undefined && a.v !== null && a.v !== "" && !room.locked[hk]) room.bets[hk] = int(a.v, 0, 1e6);
      if (!(room.bets[hk] >= 1)) return { error: hName + " ยังไม่ได้ใส่เดิมพัน (ขั้นต่ำ ฿1)" };
      room.locked[hk] = true; room.note = hName + " ลงเดิมพัน " + baht(room.bets[hk]) + " แล้ว"; break;
    case "out":
      if (hOk && a.o && !room.locked[hk]) return { error: hName + " ต้องยืนยันเดิมพันก่อนใส่ผล" };
      if (hOk) room.out[hk] = ["w", "l", "t"].includes(a.o) ? a.o : null; room.note = ""; break;
    case "addhand":
      if (!p || id === room.dealer) break;
      if ((room.hands[id] || 1) >= 5) return { error: "เพิ่มได้สูงสุด 5 ขาต่อคน" };
      room.hands[id] = (room.hands[id] || 1) + 1; room.note = p.name + " เพิ่มขาที่ " + room.hands[id]; break;
    case "delhand": {
      if (!p) break; const n = room.hands[id] || 1, k = id + "_" + n;
      if (n < 2) break;
      if (room.locked[k]) return { error: p.name + " ขา " + n + " ยืนยันเดิมพันแล้ว ลบไม่ได้จนกว่าจะจบรอบ" };
      for (const m of ["bets", "out", "st", "locked"]) delete room[m][k];
      room.hands[id] = n - 1; room.note = p.name + " ลบขาที่ " + n; break;
    }
    case "topup": {
      if (!p) break; const v = int(a.v, 0, 1e6);
      if (v < 1) return { error: "ใส่จำนวนเงินที่จะเพิ่มทุนก่อน" };
      p.chips += v; p.buyin = (p.buyin || 0) + v;
      room.note = p.name + " เพิ่มทุน +" + baht(v); room.log.unshift(p.name + " เพิ่มทุน +" + baht(v)); room.log = room.log.slice(0, 40); break;
    }
    case "st": if (hOk) room.st[hk] = int(a.i, 0, ST.length - 1); break;
    case "dealer":
      if (p && id !== room.dealer && p.seat == null) return { error: p.name + " ต้องนั่งก่อนถึงจะเป็นเจ้ามือได้" };
      if (p && id !== room.dealer) doReset(room, id, "เปลี่ยนเจ้ามือเป็น " + p.name); break; // เปลี่ยนเจ้ามือ = สรุปยอดแล้วรีเซ็ตทุกคน
    case "game": room.game = a.g === "poker" ? "poker" : "pok"; room.note = ""; break;
    case "pk":
      if (p && p.seat == null && int(a.v, 0, 1e6) > 0) return { error: p.name + " ต้องนั่งก่อนถึงจะลงกองได้" };
      if (p) room.pk[id] = int(a.v, 0, 1e6); break;
    case "pw": if (p) room.pw[id] = !!a.on; room.note = ""; break;
    case "rename": { const n = String(a.name || "").trim().slice(0, 20); if (p && n) p.name = n; break; }
    case "money": if (p) p.chips = int(a.v, -1e9, 1e9); break;
    case "remove":
      if (p) {
        room.people = room.people.filter(x => x.id !== id);
        for (const m of ["bets", "out", "st", "pk", "pw", "locked"]) for (const k of Object.keys(room[m])) if (parseInt(k) === id) delete room[m][k];
        delete room.hands[id];
        if (room.dealer === id) room.dealer = room.people.length ? room.people[0].id : null;
        room.last = null; room.note = p.name + " ออกจากวงแล้ว";
      } break;
    case "save": {
      if (room.game === "poker") {
        const pot = room.people.reduce((s, x) => s + (room.pk[x.id] || 0), 0), win = room.people.filter(x => room.pw[x.id]);
        if (pot < 1) return { error: "ยังไม่มีเงินในกองกลาง ใส่เงินที่แต่ละคนลงก่อน" };
        if (!win.length) return { error: "เลือกคนชนะอย่างน้อย 1 คน" };
        const share = Math.floor(pot / win.length), rem = pot - share * win.length, d = {}, parts = [];
        for (const x of room.people) {
          const put = room.pk[x.id] || 0; let amt = -put;
          if (room.pw[x.id]) { amt += share; if (x === win[0]) amt += rem; }
          if (put || room.pw[x.id]) { d[x.id] = amt; x.chips += amt; x.net += amt; parts.push(x.name + " " + (amt === 0 ? "เท่าทุน" : signed(amt))); }
        }
        room.round++; room.last = { d, dealer: 0, dealerId: null };
        room.log.unshift("ตา " + room.round + " โป๊กเกอร์ | กอง " + baht(pot) + " | " + parts.join(", "));
        room.pk = {}; room.pw = {}; room.note = "บันทึกตาที่ " + room.round + " แล้ว กอง " + baht(pot) + " ให้ " + win.map(x => x.name).join(", ");
      } else {
        const dl = P(room.dealer); if (!dl) return { error: "ยังไม่มีเจ้ามือ" };
        // คิดยอดทุกขาที่ใส่ผลแล้ว (หลายขาของคนเดียวกันรวมเข้ากระเป๋าเดียว)
        const ins = Object.keys(room.out).filter(k => room.out[k] && /^\d+(_[2-5])?$/.test(k) && P(parseInt(k)) && parseInt(k) !== room.dealer);
        if (!ins.length) return { error: "เลือกผล ชนะ แพ้ หรือเจ๊า ให้อย่างน้อย 1 คนก่อน" };
        const label = k => P(parseInt(k)).name + (k.indexOf("_") > 0 ? " ขา " + k.split("_")[1] : ((room.hands[parseInt(k)] || 1) > 1 ? " ขา 1" : ""));
        for (const k of ins) if (room.out[k] !== "t" && !(room.bets[k] >= 1)) return { error: label(k) + " ยังไม่ได้ใส่เดิมพัน (ขั้นต่ำ ฿1)" };
        const d = {}, parts = []; let dd = 0;
        for (const k of ins) {
          const x = P(parseInt(k)), amt = delta(k), s = ST[room.st[k] || 0]; d[x.id] = (d[x.id] || 0) + amt; x.chips += amt; x.net += amt; dd -= amt;
          parts.push(label(k) + " " + (room.out[k] === "t" ? "เจ๊า" : signed(amt) + (s[1] > 1 ? " (" + s[0] + ")" : "")));
        }
        dl.chips += dd; dl.net += dd; room.round++; room.last = { d, dealer: dd, dealerId: dl.id };
        room.log.unshift("รอบ " + room.round + " | เจ้ามือ " + dl.name + " " + (dd === 0 ? "เท่าทุน" : signed(dd)) + " | " + parts.join(", "));
        // ปลดล็อกเฉพาะขาที่คิดยอดในรอบนี้ ขาที่ยืนยันเดิมพันแล้วแต่ยังไม่มีผล ยังล็อกอยู่จนกว่าจะถูกบันทึก
        for (const k of ins) { delete room.out[k]; delete room.st[k]; delete room.locked[k]; }
        room.note = "บันทึกรอบที่ " + room.round + " แล้ว ใส่ผลรอบต่อไปได้เลย";
      }
      room.log = room.log.slice(0, 40); break;
    }
    case "reset": doReset(room, P(Number(a.dealer)) ? Number(a.dealer) : room.dealer, "จบเกม"); break;
    case "undo": {
      const L = room.last; if (!L) return { error: "ไม่มีรอบให้ยกเลิก" };
      for (const k in L.d) { const x = P(Number(k)); if (x) { x.chips -= L.d[k]; x.net -= L.d[k]; } }
      const dl = P(L.dealerId); if (dl) { dl.chips -= L.dealer; dl.net -= L.dealer; }
      room.log.shift(); room.round = Math.max(0, room.round - 1); room.last = null;
      room.note = "ยกเลิกรอบล่าสุดแล้ว ยอดกลับเป็นเหมือนก่อนบันทึก"; break;
    }
    default: return { error: "ไม่รู้จักคำสั่งนี้" };
  }
  return { ok: true };
}

function view(k) {
  const r = rooms[k]; if (!r) return null;
  const online = [...new Set([...(conns[k] || [])].map(c => c.pid).filter(Boolean))];
  return Object.assign({}, r, { online, canUndo: !!r.last, last: undefined, owes: owes(r), build: BUILD });
}
function broadcast(k) {
  // ห้องหาย (เช่นหลังรีสตาร์ต): ส่งสัญญาณ gone ให้หน้าจอรุ่นใหม่กู้ห้องเอง หน้าจอรุ่นเก่าจะคงข้อมูลเดิมไว้
  const msg = rooms[k] ? "data: " + JSON.stringify(view(k)) + "\n\n" : "event: gone\ndata: 1\n\n";
  for (const c of conns[k] || []) c.res.write(msg);
}
function json(res, code, obj) { res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }); res.end(JSON.stringify(obj)); }

const server = http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  if (req.method === "GET" && (u.pathname === "/" || u.pathname === "/index.html")) {
    fs.readFile(path.join(__dirname, "public", "index.html"), (e, buf) => {
      if (e) { res.writeHead(500); return res.end("missing public/index.html"); }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" }); res.end(buf.toString("utf8").replace("__BUILD__", BUILD));
    });
  } else if (req.method === "GET" && u.pathname === "/healthz") {
    json(res, 200, { ok: true, rooms: Object.keys(rooms).length });
  } else if (req.method === "GET" && u.pathname === "/events") {
    const k = keyOf(u.searchParams.get("room")); if (!k) return json(res, 400, { error: "ไม่มีชื่อห้อง" });
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" });
    const c = { res, pid: Number(u.searchParams.get("pid")) || null };
    (conns[k] = conns[k] || new Set()).add(c);
    res.write("retry: 2000\n\n"); broadcast(k);
    req.on("close", () => { conns[k].delete(c); if (!conns[k].size) delete conns[k]; else broadcast(k); });
  } else if (req.method === "POST" && u.pathname === "/api") {
    let body = "", dead = false;
    req.on("data", ch => { body += ch; if (body.length > MAXBODY) { dead = true; json(res, 413, { error: "ข้อมูลยาวเกินไป" }); req.destroy(); } });
    req.on("end", () => {
      if (dead) return; let a;
      try { a = JSON.parse(body); } catch (e) { return json(res, 400, { error: "ข้อมูลไม่ถูกต้อง" }); }
      const k = keyOf(a && a.room); if (!k) return json(res, 400, { error: "ตั้งชื่อห้องก่อน" });
      if (a.type === "restore") { // สร้างห้องคืนเฉพาะเมื่อห้องหายไปจริง ถ้ามีอยู่แล้วไม่ทับ
        if (!rooms[k]) {
          if (Object.keys(rooms).length >= MAXROOMS) return json(res, 429, { error: "ห้องเต็มระบบแล้ว ลองใหม่ภายหลัง" });
          rooms[k] = restoreRoom(String(a.room).trim().slice(0, 30), a.state); persist(); broadcast(k);
        }
        return json(res, 200, { ok: true, state: view(k) });
      }
      if (!rooms[k]) {
        if (a.type !== "join") return json(res, 404, { error: "ไม่พบห้องนี้" });
        if (Object.keys(rooms).length >= MAXROOMS) return json(res, 429, { error: "ห้องเต็มระบบแล้ว ลองใหม่ภายหลัง" });
        rooms[k] = newRoom(String(a.room).trim().slice(0, 30));
      }
      if (a.type === "throw") { // ปาของใส่กัน: ส่งต่อให้ทุกจอในห้องเล่นภาพเคลื่อนไหว ไม่แตะยอดเงิน
        const r = rooms[k], from = Number(a.from), to = Number(a.to), now = Date.now();
        if (!THROWS.includes(a.item) || from === to || !r.people.some(p => p.id === from) || !r.people.some(p => p.id === to)) return json(res, 400, { error: "ปาไม่ได้" });
        if (now - (lastThrow[k + "|" + from] || 0) < 400) return json(res, 200, { ok: true, skipped: true });
        lastThrow[k + "|" + from] = now; r.t = now;
        const msg = "event: throw\ndata: " + JSON.stringify({ from, to, item: a.item }) + "\n\n";
        for (const c of conns[k] || []) c.res.write(msg);
        return json(res, 200, { ok: true });
      }
      const out = apply(rooms[k], a); rooms[k].t = Date.now();
      if (out.ok) rooms[k].v = (rooms[k].v || 0) + 1;
      out.state = view(k);
      if (out.ok) { persist(); broadcast(k); }
      json(res, out.ok ? 200 : 400, out);
    });
  } else { res.writeHead(404); res.end("not found"); }
});

setInterval(() => { for (const k in conns) for (const c of conns[k]) c.res.write("event: ping\ndata: 1\n\n"); }, 15000);
setInterval(() => { // ลบห้องที่ไม่มีคนใช้เกิน 7 วัน
  const old = Date.now() - 7 * 864e5; let ch = false;
  for (const k in rooms) if (rooms[k].t < old && !conns[k]) { delete rooms[k]; ch = true; }
  if (ch) persist();
}, 3600e3);
server.listen(PORT, () => console.log("โต๊ะพร้อมที่ http://localhost:" + PORT));
