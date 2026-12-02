// Derived from herdr-chat's `chat-agents` (MIT, herdr-chat, Adam Chmara, https://github.com/ChmaraX/herdr-chat); modified for herdr-toolkit. See THIRD-PARTY-NOTICES.md.
// Herdr's shipped mods/agents/main.js, copied by herdr-chat's install.sh. Don't edit: the next install replaces it.
// Agents in grouped or priority views; parents take their most urgent sub-agent's place.

import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { agents, terminals, panes, focused, spaces, run, theme, shared, setShared, setAgentOrder, window, layout, notify, hc, exec } from "herdr";
import { trackRuns } from "./ledger.js";
import { AUTO_MS, autoOn, setAuto, sleepers, sleepAgent, wake, dismiss, prune, isWoken, wokeAt, fresh, repairSpaces, statusOf } from "./sleep.js";

// VNH: the "breathing" of a working agent. A `.loop("opacity")` repaints the whole window at the display's rate for as long as it
// runs (about 20% of a core with one agent working, 5% without); this blinks (bright, dim, each half a second), and only the views that draw
// one are redrawn (`this.anim` is set while one is on screen, and a 500 ms timer notifies the view while it is).

// VNH: the spaces sidebar's colors for theme color names (same table as the shipped spaces mod).
const VNH_MARK = { ansi6: "#22a99a", ansi3: "#e3814f", ansi4: "#5b8def", ansi5: "#8b7cf6", ansi2: "#3fae6a", ansi1: "#d9649a" };

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// The sidebar's rail goes by its width, not a flag: dragging its edge narrows it too.
const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

// To the rail (on macOS wide enough for the traffic lights), or back to the width it had.
function toggleSidebar() {
  const width = find(layout(), "sidebar")?.size?.px;
  if (!narrow()) setShared("sidebar.width", width);
  // Mods edited before the rail went by width still read the flag.
  setShared("sidebar.collapsed", !narrow());
  run("layout.resize", { id: "sidebar", px: narrow() ? (shared("sidebar.width") ?? 268) : window()?.platform === "macos" ? 76 : 44 });
}

// Drops what an agent puts before its title: a status glyph or spinner and the separator
// after it ("✦  Working", "⠋ - Thinking"), and Codex's blinking "[ ! ] " / "[ . ] " mark.
// Stops at an opening bracket or quote, so a title that starts with one ("[web] login") keeps it.
const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "").replace(/^\[ [!.] \] /, "").trim();

function leadPanes(all) {
  const leads = new Map();
  for (const p of all) {
    if (!p.terminal) continue;
    const current = leads.get(p.tab);
    // First agent, else first focused terminal, else first terminal in the tab.
    if (!current || (!current.program?.agent && (p.program?.agent || (!current.focused && p.focused)))) leads.set(p.tab, p);
  }
  return leads;
}

function title(tab, l) {
  const prog = l?.program?.name;
  const given = (shared("vnh.titles") ?? {})[l?.terminal ?? l?.address];
  const live = given ? clean(given) : clean(l?.title);
  // clean() would strip a path's leading ~ or /: test the title with only its status glyph gone.
  const path = /^[~/]|^[A-Za-z]:\\/.test((l?.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling = live && live !== (l?.terminal ?? l?.address) && live !== prog && (given || !path) && !live.includes("@") && live.toLowerCase() !== l?.program?.key;
  return (tab.name === prog || !tab.named) && telling ? live : tab.name;
}
const RANK = { blocked: 4, done: 3, working: 2, idle: 1 };
// A sub-agent without a pane isn't in agents(): its raw word, error counting as
// blocked. It's never done: it reports to its parent, and the parent's done is the news.
const kidStatus = (k, listed) => {
  const s = listed.get(k.address) ?? k.status;
  return s === "error" ? "blocked" : s === "done" ? "idle" : s;
};
const SORTS = [
  { id: "priority", label: "Priority", icon: "clock" },
  { id: "grouped", label: "Grouped by space", icon: "layers" },
];
const sortOf = () => SORTS.find((s) => s.id === shared("agents.sort")) ?? SORTS[0];
const SECTION = { 4: "Needs you", 3: "Done", 2: "Working", 1: "Idle" };
const SECTION_STATUS = { 4: "blocked", 3: "done", 2: "working" };

// The logo of each agent that can sleep (the same pictures as the tab switcher's rows).
const LOGO = { claude: "icons/claude.svg", agy: "icons/antigravity.svg", codex: "icons/codex.svg" };

function duration(ms) {
  const m = Math.floor(ms / 60000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

// The agent's icon from the app's program table: a one-color glyph or a picture.
function icon(p, size, color) {
  if (!p?.icon) return null;
  return p.tint ? svg(p.icon).size(size).flex_none().text_color(color) : image(p.icon).w(size).h(size).flex_none();
}

export default class Agents extends View {
  init(_props, cx) {
    this.anim = false;
    this.folded = new Set();
    // Each agent's last state and when it changed (ms), kept across restarts.
    try { this.changed = JSON.parse(localStorage.getItem("changed") ?? "{}"); } catch { this.changed = {}; }
    if (!this.changed || typeof this.changed !== "object" || Array.isArray(this.changed)) this.changed = {};
    try { setShared("vnh.agentSince", Object.fromEntries(Object.entries(this.changed).map(([k, c]) => [k, { s: c.s, at: c.at }]))); } catch {}   // VNH: for the tab switcher (see track())
    try { this.pendingPins = JSON.parse(localStorage.getItem("pins") ?? "[]"); } catch { this.pendingPins = []; }
    if (!Array.isArray(this.pendingPins)) this.pendingPins = [];
    if (!this.pendingPins.length) localStorage.removeItem("pins");
    this.migratingPins = new Set();
    cx.timer.every(30000, (cx) => cx.notify());
    // VNH: idle agents go to sleep by themselves (sleep.js); once per 15 s, one at a time.
    this.sleeping = new Set();
    // Antigravity's subagents: its status line payload lists them, status/agy.sh keeps them in the terminal's status file;
    // read here every 2 s for the agy agents (terminal -> [{ name, label, status }]).
    this.agySubs = new Map();
    this.readingSubs = false;
    cx.timer.every(2000, (cx) => this.readAgySubs(cx));
    this.viewing = ""; // title of the Claude sub-agent shown in the focused terminal
    cx.timer.every(1500, (cx) => this.readViewing(cx));
    this.skipUntil = new Map(); // agents that couldn't be put to sleep (nothing said yet...): not tried again for a while
    this.touched = new Map(); this.bootAt = Date.now();
    cx.timer.every(15000, (cx) => this.autoSleep(cx));
    cx.timer.every(500, (cx) => { if (this.anim) { this.anim = false; cx.notify(); } });
  }

  breath(from, to) { this.anim = true; return Math.floor(Date.now() / 500) % 2 ? from : to; }

  // Which Claude sub-agent the focused terminal is showing (read off the screen), so its row can light up. Only for a terminal that has some.
  async readViewing(cx) {
    const term = window()?.active ? focused()?.terminal : null;
    const some = term && Object.keys(terminals().find((t) => t.address === term)?.records ?? {}).length;
    const next = some ? `${term} ${(await this.screen(term)).title}` : "";
    if (next !== this.viewing) { this.viewing = next; cx.notify(); }
  }

  async readAgySubs(cx) {
    if (this.readingSubs) return;
    this.readingSubs = true;
    try {
      const next = new Map(), now = Date.now() / 1000;
      const targets = agents().filter((a) => a.status === "working" || a.status === "blocked" || this.agySubs.has(a.address));
      const statuses = await Promise.all(targets.map((a) => statusOf(a.address)));
      targets.forEach((a, i) => {
        const st = statuses[i];
        if (!Array.isArray(st?.subagents) || !(st.provider === "agy" ? now - (st.updated ?? 0) <= 120 : st.provider === "codex" && a.status === "working")) return;
        const live = st.subagents.filter((s) => /^(running|working|in[_ -]?progress|pending|started)$/i.test(s.status ?? ""));
        if (live.length) next.set(a.address, live);
      });
      if (JSON.stringify([...next]) !== JSON.stringify([...this.agySubs])) { this.agySubs = next; cx.notify(); }
    } finally { this.readingSubs = false; }
  }

  // `vnh-agents.sleep:<terminal>`: puts that terminal's agent to sleep now (the same as the automatic one).
  sleepNow(address, cx, dry = false) {
    if (this.sleeping.has(address)) return;
    const a = agents().find((x) => x.address === address) ?? (() => {
      const p = panes().find((x) => x.terminal === address); const sp = spaces().find((x) => x.tabs?.some((tb) => tb.id === p?.tab));
      return p ? { address, pane: p.pane, tab: p.tab, space: sp?.id, space_name: sp?.name, title: p.title } : null; })();
    if (!a) return notify({ title: "No such terminal", body: address, level: "warning", timeout: 3000 });
    this.sleeping.add(address);
    cx.spawn(async (cx) => {
      try {
        const r = await sleepAgent(a, this.labelOf?.get(address), dry, cx);
        if (dry) return notify({ title: r.ok ? "Would sleep" : "Would not sleep", body: r.ok ? JSON.stringify({ agent: r.rec.agent, session: r.rec.session, flags: r.rec.flags }) : r.why, level: "info", timeout: 8000 });
        notify(r.ok ? { title: "Agent put to sleep", body: a.space_name ?? "", level: "info", timeout: 3000 } : { title: "Not put to sleep", body: r.why, level: "warning", timeout: 5000 });
      } finally { this.sleeping.delete(address); cx.notify(); }
    });
  }

  // An agent that has been idle for AUTO_MS goes to sleep: not one that needs you (done / blocked) or works, not
  // the terminal in front of you while the window is active, not a pinned one, not one with a sub-agent working.
  autoSleep(cx) {
    try { repairSpaces(); } catch {}
    const all = terminals();
    // Always prune sleepers that were resumed manually elsewhere, even when auto-sleep is toggled off.
    prune(all.filter((t) => t.state === "live" && t.program?.agent).map((t) => t.address), cx).catch(() => {});
    if (!autoOn() || this.sleeping.size > 0) return;
    const now = Date.now(), front = window()?.active ? focused()?.terminal : null;
    if (front) this.touched.set(front, now);
    const list = agents();
    const liveSet = new Set(all.map((t) => t.address));
    for (const k of this.touched.keys()) if (!liveSet.has(k)) this.touched.delete(k);
    for (const k of this.skipUntil.keys()) if (!liveSet.has(k)) this.skipUntil.delete(k);
    for (const a of list) {
      if (a.status !== "idle" || a.pinned || a.address === front || this.sleeping.has(a.address) || (this.skipUntil.get(a.address) ?? 0) > now) continue;
      const last = Math.max(this.changed[a.address]?.at ?? 0, this.touched.get(a.address) ?? 0, wokeAt.get(a.address) ?? 0, this.bootAt);
      if (now - last < AUTO_MS) continue;
      if (this.tree(all.concat(this.recordKids(all)), a.address).some((k) => (RANK[kidStatus(k.t, this.listed ?? new Map())] ?? 0) > RANK.idle)) continue;
      this.sleeping.add(a.address);
      cx.spawn(async (cx) => {
        try {
          const label = this.labelOf?.get(a.address);
          const r = await sleepAgent(a, label, false, cx);
          if (!r.ok) this.skipUntil.set(a.address, Date.now() + 3 * 60 * 1000);
          if (r.ok) notify({ title: "Agent put to sleep", body: `${a.space_name ?? ""} · ${label ?? a.title ?? ""}`.trim(), level: "info", timeout: 3000 });
        } finally { this.sleeping.delete(a.address); cx.notify(); }
      });
      break; // one per pass
    }
  }

  // Stamps agents whose state changed. Done and idle count as one: looking at a
  // finished agent turns done into idle, and looking isn't the agent doing anything.
  track(list, now) {
    try { trackRuns(list); } catch {} // VNH: when each agent was working (ledger.js)
    let dirty = false;
    for (const a of list) {
      const s = a.status === "done" ? "idle" : a.status;
      if (this.changed[a.address]?.s === s) continue;
      this.changed[a.address] = { s, at: now };
      dirty = true;
    }
    if (!dirty) return;
    // VNH: when each agent last changed state, for the tab switcher (vnh-tabswitch shows "idle 5m"): shared, as localStorage is this mod's own.
    try { setShared("vnh.agentSince", Object.fromEntries(Object.entries(this.changed).map(([k, c]) => [k, { s: c.s, at: c.at }]))); } catch {}
    // Gone and old: the list alone is empty right after a start.
    const listed = new Set(list.map((a) => a.address));
    for (const [k, c] of Object.entries(this.changed)) if (!listed.has(k) && now - c.at > 30 * 86400000) delete this.changed[k];
    try { localStorage.setItem("changed", JSON.stringify(this.changed)); } catch {}
  }

  // Keep offline pins until their terminal returns, and keep each pending until
  // core echoes the label so a failed write doesn't erase the old pin.
  migratePins(all) {
    const listed = new Map(all.filter((t) => t.state === "live").map((t) => [t.address, t]));
    const pending = this.pendingPins.filter((address) => {
      const terminal = listed.get(address);
      if (!terminal) return true;
      if (terminal.labels?.["herdr.pinned"]) return false;
      if (!this.migratingPins.has(address)) {
        this.migratingPins.add(address);
        run("terminal.pin", { terminal: address, pinned: true });
      }
      return true;
    });
    if (pending.length === this.pendingPins.length) return;
    this.pendingPins = pending;
    if (pending.length) localStorage.setItem("pins", JSON.stringify(pending));
    else localStorage.removeItem("pins");
  }

  since(a) {
    return this.changed[a.address]?.at ?? 0;
  }

  rank(a) {
    return RANK[a.status] ?? 0;
  }

  peek(addr) {
    run("terminal.peek", { terminal: addr });
  }

  // Claude Code's in-process sub-agents (its Agent tool), which herdr-core keeps per terminal in `records`
  // ({ id: { app, state, title } }), as terminal-shaped rows under the live terminal that runs them: they get
  // the same tree lines and state dot as `hc run` sub-agents. Idea and the field from jbped/herdr-mods agents-plus (MIT).
  recordKids(all) {
    const agyKids = all.filter((t) => t.state === "live" && this.agySubs?.has(t.address)).flatMap((t) =>
      this.agySubs.get(t.address).map((s, i) => ({
        address: `agy:${t.address}:${i}`, parent: t.address, state: "live", status: "working",
        name: s.label ? `${s.name}: ${s.label}` : s.name, program: t.program, record: { id: String(i), ...s },
      })));
    return agyKids.concat(all.filter((t) => t.state === "live" && t.records).flatMap((t) =>
      Object.entries(t.records).map(([id, r], idx) => ({
        address: `rec:${t.address}:${id}`, parent: t.address, state: "live", status: r.state || "working",
        name: r.title || id, program: t.program, record: { id, idx, ...r },
      }))));
  }

  // VNH: Claude Code's list of its own sub-agents (↓ under an empty prompt) is driven by keys: ↓ enters it on "main", one key per
  // row, Enter views the row. Keys go only when the prompt is empty (or only names the viewed sub-agent), never into text being typed.
  async screen(addr) {
    const lines = String((await hc(["read", addr]).catch(() => null))?.stdout ?? "").split("\n");
    const rules = lines.flatMap((l, i) => (l.startsWith("──") ? [i] : []));
    const above = rules[rules.length - 2] ?? -1;   // the rule above the prompt box
    const at = lines.findIndex((l) => l.includes("↑/↓ to select"));
    return {
      title: (lines[above] ?? "").replace(/[─\s]+/g, " ").trim(),   // the sub-agent being viewed names itself on that rule
      picking: at >= 0,
      typed: lines[above + 1]?.startsWith("❯") ? lines[above + 1].slice(1).trim() : undefined,   // "❯" and a no-break space
      sel: at < 0 ? 0 : Math.max(0, lines.slice(at + 1).filter((l) => /^\s*[❯◯⏺•○]/.test(l)).findIndex((l) => l.startsWith("❯"))),
    };
  }
  async pick(addr) {   // into that list (on "main" or where it is), or false when keys would land in typing
    const s = await this.screen(addr);
    if (!s.picking && (s.typed === undefined || (s.typed && !s.typed.startsWith("Message @")))) return false;
    if (!s.picking) await hc(["keys", addr, "down"]).catch(() => {});
    return s;
  }
  // The main session's row: back from a viewed sub-agent to "main".
  async openMain(a) {
    run("pane.focus", { pane: a.pane });
    if (!Object.keys(terminals().find((t) => t.address === a.address)?.records ?? {}).length) return;
    const s = await this.screen(a.address);
    if (!s.picking && !s.typed?.startsWith("Message @")) return;   // already on main
    await hc(["keys", a.address, ...(s.picking ? Array(s.sel).fill("up") : ["down"]), "enter"]).catch(() => {});
  }
  async openRecord(k) {
    run("pane.focus", { terminal: k.parent });
    if (!k.address.startsWith("rec:")) return;
    const s = await this.pick(k.parent);
    if (!s) return;
    const sel = s.sel;
    // Row n of Claude's list is the n-th sub-agent launched: the birth time of each one's transcript (named by its record id) gives that order.
    const ids = Object.keys(terminals().find((t) => t.address === k.parent)?.records ?? {});
    const out = await exec("sh", ["-c", 'T=$1; shift; S=$(sed -n \'s/.*"session": *"\\([^"]*\\)".*/\\1/p\' "$HOME/.cache/herdr-status/$T.json"); for i; do stat -f "%B $i" "$HOME"/.claude/projects/*/"$S"/subagents/agent-"$i".jsonl 2>/dev/null; done', "x", k.parent, ...ids]).catch(() => null);
    const born = String(out?.stdout ?? "").trim().split("\n").filter(Boolean).map((l) => l.split(" ")).sort((x, y) => x[0] - y[0]).map((x) => x[1]);
    const at = born.indexOf(k.record.id);
    const row = (at >= 0 && born.length === ids.length ? at : k.record.idx) + 1;
    await hc(["keys", k.parent, ...Array(Math.abs(row - sel)).fill(row > sel ? "down" : "up"), "enter"]).catch(() => {});
  }

  // Live sub-agents of `addr`, depth first, each with the tree lines in front of it.
  tree(all, addr, lead = [], seen = new Set()) {
    if (seen.has(addr)) return [];
    seen.add(addr);
    const kids = Array.isArray(all) ? all.filter((k) => k.parent === addr && k.state === "live") : (all.get(addr) ?? []);
    return kids.flatMap((k, i) => {
      const last = i === kids.length - 1;
      return [
        { t: k, lines: [...lead, last ? "└" : "├"] },
        ...this.tree(all, k.address, [...lead, last ? "" : "│"], seen),
      ];
    });
  }

  subRow(t, s, shown, compact) {
    const k = s.t;
    const st = kidStatus(k, this.listed);
    const on = k.address === shown || (k.record && this.viewing.startsWith(`${k.parent} `) && this.viewing.length > k.parent.length + 1 && this.viewing.includes(k.name.slice(0, 16)));
    return h_flex()
      .id(`sub-${k.address}`)
      .pl(12)
      .pr(8)
      .rounded(8)
      .h(26)
      .flex_none()
      .gap(0)
      .items_center()
      .text_size(12.5)
      .when(on, (el) => el.bg(t.raised))
      .hover((s) => s.bg(t.hover))
      .on_click(() => (k.record ? this.openRecord(k) : this.listed.has(k.address) ? run("pane.focus", { terminal: k.address }) : this.peek(k.address)))
      .children(s.lines.map(l => div().self_start().mt(-4).w(9).h(17).mr(4).flex_none()
        .when(Boolean(l), el => el.border_l(1.5).border_color(t.input))
        .when(l === "└" || l === "├", el => el.border_b(1.5).rounded_bl(6))))
      // VNH: no agent icon on a sub-agent row: the tree line says whose it is.
      .child(div().flex_1().truncate().text_color(on ? t.foreground : t.muted).child(k.name || k.template || k.program?.name || k.address))
      .child(this.status(t, { status: st }, compact));
  }

  // compact: a ! for blocked where a header already says "Needs you".
  status(t, a, compact = false) {
    const color = t[a.status] ?? t.dim;
    // VNH: a dot that breathes (slow opacity loop) instead of a spinner, the size of the idle ring.
    if (a.status === "working") return div().size(7).mx(3).flex_none().rounded(4).bg(t.working).opacity(this.breath(0.35, 1));
    if (a.status === "blocked" && compact) return div().size(14).flex_none().rounded(4).bg(t.blocked + "26").text_size(10.5).font_bold().text_color(t.blocked).flex().items_center().justify_center().child("!");
    if (a.status === "blocked") return div().flex_none().px(6).h(18).rounded(5).bg(t.blocked + "26").text_size(10.5).font_semibold().text_color(t.blocked).flex().items_center().child("Needs you");
    // Woken and not looked at yet: a ring with a dot in it (the accent), between idle's empty ring and done's solid dot.
    if (a.fresh && a.status === "idle") return div().size(9).mx(2).flex_none().rounded(5).border(1.5).border_color(t.accent).flex().items_center().justify_center().child(div().size(3).rounded(2).bg(t.accent));
    // Idle: a ring; done: a dot.
    if (a.status === "idle") return div().size(7).mx(3).flex_none().rounded(4).border(1.5).border_color(t.idle ?? t.dim);
    return div().size(7).mx(3).flex_none().rounded(4).bg(a.status === "done" ? color : t.dim + "00");
  }

  render(cx) {
    const t = theme();
    const collapsed = narrow();
    const sort = sortOf();
    let list = agents();
    // VNH: a woken agent is idle from the start, not done first (sleep.js isWoken clears on any non-done status).
    list = list.map((a) => (isWoken(a, this.changed[a.address]?.at) ? { ...a, status: "idle" } : a));
    // VNH: a woken agent you haven't looked at yet: its own mark, first among the idle ones; looking at it (focusing it) drops that.
    const viewing = window()?.active;
    list = list.map((a) => { if (a.focused && viewing) fresh.delete(a.address); return fresh.has(a.address) && a.status === "idle" ? { ...a, fresh: true } : a; });
    this.listed = new Map(list.map((a) => [a.address, a.status]));
    const real = terminals();
    this.migratePins(real);
    const all = real.concat(this.recordKids(real));
    const kidsByParent = new Map();
    for (const k of all) {
      if (k.state !== "live" || !k.parent) continue;
      let arr = kidsByParent.get(k.parent);
      if (!arr) { arr = []; kidsByParent.set(k.parent, arr); }
      arr.push(k);
    }
    const treeCache = new Map();
    const subsOf = (addr) => {
      let hit = treeCache.get(addr);
      if (!hit) { hit = this.tree(kidsByParent, addr); treeCache.set(addr, hit); }
      return hit;
    };
    const shown = focused()?.agent;
    const now = Date.now();
    { const front = window()?.active ? focused()?.terminal : null; if (front) this.touched.set(front, now); }
    this.track(list, now);
    // A kept sub-agent (one with a pane) is in agents() too: where a tree shows
    // it, it gets no row of its own, unless it's pinned.
    const nested = new Set(collapsed ? [] : list.flatMap((a) => subsOf(a.address).map((s) => s.t.address)));
    list = list.filter((a) => a.pinned || !nested.has(a.address));
    const tabCounts = new Map();
    for (const a of list) tabCounts.set(a.tab, (tabCounts.get(a.tab) ?? 0) + 1);
    const byPriority = sort.id === "priority";
    const urgency = new Map(list.map((a) => [a.address, Math.max(this.rank(a), ...subsOf(a.address).map((s) => RANK[kidStatus(s.t, this.listed)] ?? 0))]));
    const rankOf = (a) => urgency.get(a.address);
    if (byPriority) list = [...list].sort((x, y) => rankOf(y) - rankOf(x) || (y.fresh ? 1 : 0) - (x.fresh ? 1 : 0) || this.since(y) - this.since(x) || y.seq - x.seq);
    const pinned = list.filter((a) => a.pinned);
    const rest = list.filter((a) => !a.pinned);
    list = [...pinned, ...rest];
    setAgentOrder(list.map((a) => a.address));

    const withKids = (a, i) => {
      const subs = collapsed ? [] : subsOf(a.address);
      const r = row(a, i, subs);
      if (this.folded.has(a.address)) return [r];
      return [r, ...subs.map((s) => this.subRow(t, s, shown, byPriority))];
    };

    // The fold chevron; folded, the count too, colored by the most urgent one.
    const fold = (a, subs) => {
      const sts = subs.map((s) => kidStatus(s.t, this.listed));
      const top = sts.reduce((m, s) => ((RANK[s] ?? 0) > (RANK[m] ?? 0) ? s : m), null);
      const open = !this.folded.has(a.address);
      return div()
        .id(`fold-${a.address}`)
        .h(18)
        .px(3)
        .gap(3)
        .flex()
        .items_center()
        .rounded(4)
        .text_size(11)
        .text_color(open ? t.dim : (t[top] ?? t.dim))
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => {
          cx.stop_propagation();
          open ? this.folded.add(a.address) : this.folded.delete(a.address);
          cx.notify();
        })
        .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(11).flex_none())
        .when(!open, (el) => el.child(String(subs.length)));
    };

    // A row reads "space \u00b7 detail": the detail is a tab someone named or the
    // agent's own title, never an automatic tab number unless two rows would
    // otherwise read the same.
    // Read the pane and space snapshots once: every host read copies the whole list into JS.
    const leads = leadPanes(panes());
    const allSpaces = spaces();
    const activeSpaceId = allSpaces.find((s) => s.active)?.id ?? null;
    const spaceColors = shared("space.colors") ?? {};
    const tabs = new Map(allSpaces.flatMap(s => s.tabs).map(tab => [tab.id, tab]));
    const labels = new Map(list.map(a => {
      const tab = tabs.get(a.tab);
      const many = tabCounts.get(a.tab) > 1;
      return [a.address, tab ? title(many ? { ...tab, named: false } : tab, many ? a : leads.get(a.tab)) : (a.title || a.program?.name || "")];
    }));
    this.labelOf = labels;
    const label = (a) => labels.get(a.address);
    const detail = new Map(list.map(a => [a.address, /^\d+$/.test(label(a)) ? null : label(a)]));
    const seen = {};
    for (const a of list) { const k = `${a.space_name}\u0000${detail.get(a.address) ?? ""}`; seen[k] = (seen[k] ?? 0) + 1; }
    for (const a of list) {
      if (detail.get(a.address) == null && seen[`${a.space_name}\u0000`] > 1) detail.set(a.address, label(a));
    }

    const row = (a, i, subs = []) => {
      const pic = icon(a.program, 16, t.foreground);
      const more = detail.get(a.address);
      // An agent on another machine (`vps/t7`) says which.
      const machine = a.address.includes("/") ? a.address.split("/")[0] : null;
      if (collapsed) {
        return h_flex()
          .id(`ag-${a.address}`)
          .h(26)
          .px(8)
          .flex_none()
          .items_center()
          .gap(4)
          .hover((s) => s.bg(t.hover))
          .on_click(() => this.openMain(a))
          .child(div().flex_1().min_w(0).whitespace_nowrap().text_right().text_color(t.muted).child(String(i + 1)))
          .child(h_flex().w(14).flex_none().items_center().justify_center().child(this.status(t, a, true)));
      }
      const when = this.since(a);
      const idle = a.status === "idle" && !a.focused;
      const isPinned = a.pinned;
      const pin = div()
        .id(`pin-${a.address}`)
        .flex_none()
        .p(2)
        .rounded(4)
        .text_color(t.dim)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip(isPinned ? "Unpin" : "Pin to the top")
        .on_click((_e, cx) => {
          cx.stop_propagation();
          run("terminal.pin", { terminal: a.address, pinned: !isPinned });
          // The row moves away from under the pointer, and no hover-out comes.
          this.hovered = null;
          cx.notify();
        })
        .child(svg(`mods/workspace-chrome/${isPinned ? "pin-off" : "pin"}.svg`).size(13));
      // VNH: on hover, a moon puts this agent to sleep (an agent that is working or waiting for you is left alone).
      const canSleep = a.status === "idle" || a.status === "done";
      const nap = div()
        .id(`nap-${a.address}`)
        .flex_none()
        .p(2)
        .rounded(4)
        .text_color(t.dim)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip(this.sleeping.has(a.address) ? "Going to sleep…" : "Put to sleep: it exits, and a click on it under Asleep brings it back")
        .on_click((_e, cx) => {
          cx.stop_propagation();
          this.hovered = null;
          if (!this.sleeping.has(a.address)) this.sleepNow(a.address, cx);
          cx.notify();
        })
        .child(svg("mods/vnh-agents/moon.svg").size(13));
      // Under a space header the space goes without saying; an automatic tab number says nothing.
      // Without a space header above (priority, pinned) the row names its space.
      const full = byPriority || isPinned;
      const name = full ? a.space_name || label(a) : more ?? (/^\d+$/.test(label(a)) ? a.program?.name || label(a) : label(a));
      // VNH: every agent of the shown space gets a bar on its left edge, not just the focused one:
      // the space's color while it works, gray while it idles. Names keep their usual colors.
      const here = a.space === activeSpaceId;
      const c = spaceColors[a.space] ?? "ansi6";
      const spaceColor = c.startsWith("#") ? c : (VNH_MARK[c] ?? t[c] ?? t.accent);
      return h_flex()
        .id(`ag-${a.address}`)
        .relative()
        .px(8)
        .h(30)
        .flex_none()
        .rounded(8)
        .items_center()
        .gap(9)
        .when(a.focused, (el) => el.bg(t.selected))
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_hover((on, cx) => {
          if (on) this.hovered = a.address;
          else if (this.hovered === a.address) this.hovered = null;
          cx.notify();
        })
        .on_click(() => this.openMain(a))
        .when(Boolean(pic), el => el.child(div().id(`agent-fold-${a.address}`)
          .when(subs.length > 0, el => el.on_click((_e, cx) => {
            cx.stop_propagation();
            this.folded.has(a.address) ? this.folded.delete(a.address) : this.folded.add(a.address);
            cx.notify();
          })).child(pic)))
        .child(h_flex().flex_1().min_w(0).gap(5).items_center()
          .child(div().min_w(0).max_w(full && more ? 120 : 200).truncate().text_color(idle ? t.muted : t.foreground).child(name))
          .when(full && Boolean(more), el => el.child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(`\u00b7 ${more}`))))
        .when(Boolean(machine), el => el.child(div().text_size(10).text_color(t.dim).child(machine)))
        .when(subs.length > 0, el => el.child(fold(a, subs)))
        .when(this.hovered === a.address && canSleep, el => el.child(nap))
        .when(this.hovered === a.address, el => el.child(pin))
        .when(this.hovered !== a.address && Boolean(when), el => el.child(div().flex_none().text_size(11).text_color(t.dim).child(duration(now - when))))
        .child(this.status(t, a, byPriority && !isPinned))
        .when(here, el => el.child(div().absolute().left(0).top(7).w(3).h(16).rounded(2).bg(a.status === "idle" ? t.dim : spaceColor)));
    };

    // Groups in list order: spaces (grouped) or priority sections. Agents of a
    // space are next to each other in agents(), so neighbours make a group.
    const groups = pinned.length ? [{ id: "pinned", label: "Pinned", status: null, members: pinned }] : [];
    for (const a of rest) {
      const r = rankOf(a) || RANK.idle;
      const id = byPriority ? `sec-${r}` : `sp-${a.space}`;
      if (groups.at(-1)?.id === id) groups.at(-1).members.push(a);
      else groups.push({ id, label: byPriority ? SECTION[r] : a.space_name || "", status: byPriority ? SECTION_STATUS[r] : null, members: [a] });
    }

    // A group's header; it folds the group. Folded, it says how many and the most urgent state.
    const header = (g) => {
      const open = !this.folded.has(g.id);
      const top = g.members.reduce((m, a) => ((RANK[a.status] ?? 0) > (RANK[m] ?? 0) ? a.status : m), null);
      return h_flex()
        .id(g.id)
        .px(8)
        .pt(8)
        .h(30)
        .flex_none()
        .gap(6)
        .items_center()
        .text_size(11)
        .font_medium()
        .cursor_pointer()
        .hover((s) => s.text_color(t.foreground))
        .on_click((_e, cx) => {
          open ? this.folded.add(g.id) : this.folded.delete(g.id);
          cx.notify();
        })
        .child(div().truncate().text_color(t[g.status] ?? t.dim).child(g.label))
        .when(byPriority || !open, (el) => el.child(div().text_color(t.dim).child(String(g.members.length))))
        .child(div().flex_1())
        .when(!open, (el) => el
          .when(!byPriority && top && top !== "idle", (el) => el.child(this.status(t, { status: top }, true)))
          .child(svg("mods/workspace-chrome/chevron-right.svg").size(11).flex_none().text_color(t.dim)));
    };
    // VNH: sleeping agents (sleep.js) under their own "Asleep" group: a dim moon, the space and the conversation's
    // title, since when; a click wakes it, a hover offers x to forget it.
    const dozing = collapsed ? [] : sleepers();
    const asleepRows = () => {
      if (!dozing.length) return [];
      const open = !this.folded.has("asleep");
      const head = h_flex().id("asleep").px(8).pt(8).h(30).flex_none().gap(6).items_center().text_size(11).font_medium().cursor_pointer()
        .hover((s) => s.text_color(t.foreground))
        .on_click((_e, cx) => { open ? this.folded.add("asleep") : this.folded.delete("asleep"); cx.notify(); })
        .child(div().truncate().text_color(t.dim).child("Asleep"))
        .child(div().text_color(t.dim).child(String(dozing.length)))
        .child(div().flex_1())
        .when(!open, (el) => el.child(svg("mods/workspace-chrome/chevron-right.svg").size(11).flex_none().text_color(t.dim)));
      if (!open) return [head];
      return [head, ...dozing.map((r) => {
        const hot = this.hovered === `z:${r.id}`;
        return h_flex().id(`z-${r.id}`).relative().px(8).h(30).flex_none().rounded(8).items_center().gap(9).cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .on_hover((on, cx) => { if (on) this.hovered = `z:${r.id}`; else if (this.hovered === `z:${r.id}`) this.hovered = null; cx.notify(); })
          // The same layout as an awake row: the agent's logo (dimmed), the names (in italics), the time, then the state (the moon).
          .child(div().flex_none().opacity(0.5).child(LOGO[r.agent] ? image(LOGO[r.agent]).w(16).h(16).flex_none() : div().size(16)))
          .child(h_flex().flex_1().min_w(0).gap(5).items_center()
            .child(div().min_w(0).max_w(120).truncate().italic().text_color(t.dim).child(r.spaceName || "?"))
            .when(Boolean(r.title), (el) => el.child(div().flex_1().min_w(0).truncate().italic().text_color(t.dim).opacity(0.7).child(`\u00b7 ${r.title}`))))
          // The whole row is the click target: a layer over all of it (the x below sits above the layer), since the texts under it
          // took the click and only the moon passed it on.
          .child(div().id(`zw-${r.id}`).absolute().top(0).left(0).right(0).bottom(0).cursor_pointer().tooltip("Wake it: resumes the conversation")
            .on_click((_e, cx) => { cx.stop_propagation(); wake(r, cx); }))
          .when(hot, (el) => el.child(div().id(`zx-${r.id}`).flex_none().p(2).rounded(4).text_color(t.dim).cursor_pointer().tooltip("Forget it")
            .hover((s) => s.bg(t.hover).text_color(t.foreground))
            .on_click((_e, cx) => { cx.stop_propagation(); dismiss(r, cx); this.hovered = null; cx.notify(); })
            .child(svg("mods/pane/close.svg").size(12))))
          .when(!hot, (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(duration(now - r.at))))
          .child(div().flex_none().w(14).flex().items_center().justify_center().child(svg("mods/vnh-agents/moon.svg").size(13).text_color(t.dim)));
      })];
    };
    const rows = collapsed
      ? list.flatMap(withKids)
      : groups.flatMap((g) => [header(g), ...(this.folded.has(g.id) ? [] : g.members.flatMap(withKids))]).concat(asleepRows());

    return v_flex()
      .size_full()
      .min_h(0)
      .bg(t.chrome)
      .border_t(1)
      .border_color(t.border)
      .text_size(13)
      .when(!collapsed, (el) =>
        el.child(
          h_flex()
            .px(16)
            .h(41)
            .pt(14)
            .pb(5)
            .flex_none()
            .items_center()
            .justify_between()
            .child(div().text_size(11.5).font_medium().text_color(t.dim).child("Agents"))
            // VNH: two small toggles in place of the sort menu: the sort (priority / grouped by space) and the automatic sleep.
            .child(
              h_flex().gap(8).items_center()
                .child(
                  div()
                    .id("ag-nap-auto")
                    .text_size(11)
                    .text_color(t.dim)
                    .opacity(autoOn() ? 1 : 0.35)
                    .hover((s) => s.text_color(t.foreground))
                    .on_click((_e, cx) => { setAuto(!autoOn()); cx.notify(); })
                    .tooltip(autoOn() ? `Idle agents sleep after ${AUTO_MS / 60000} min: on (click to turn off)` : "Automatic sleep: off (click to turn on)")
                    .child(svg("mods/vnh-agents/moon.svg").size(13)),
                )
                .child(
                  div()
                    .id("ag-sort")
                    .text_size(11)
                    .text_color(t.dim)
                    .hover((s) => s.text_color(t.foreground))
                    .on_click((_e, cx) => { setShared("agents.sort", (sort.id === "priority" ? SORTS[1] : SORTS[0]).id); cx.notify(); })
                    .tooltip(`Sorted by ${sort.label.toLowerCase()}: click for ${(sort.id === "priority" ? SORTS[1] : SORTS[0]).label.toLowerCase()}`)
                    .child(svg(`mods/workspace-chrome/${sort.icon}.svg`).size(14)),
                ),
            ),
        ),
      )
      .when(list.length === 0 && dozing.length === 0 && !collapsed, (el) =>
        el.child(div().px(12).text_size(12).text_color(t.dim).child("No agent status yet. Agents show up here when they report their status. Older versions and agents inside tmux may not.")),
      )
      .child(v_flex().id("ag-list").flex_1().min_h(0).px(collapsed ? 0 : 8).overflow_y_scrollbar().mode("always").children(rows))
      .when(collapsed, (el) =>
        el.child(
          h_flex()
            .h(28)
            .items_center()
            .justify_center()
            .child(
              div()
                .id("collapse")
                .text_size(13)
                .text_color(t.dim)
                .hover((s) => s.text_color(t.foreground))
                .on_click(toggleSidebar)
                .child("»"),
            ),
        ),
      );
  }
}
