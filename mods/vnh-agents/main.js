// Derived from herdr-chat's `chat-agents` (MIT, herdr-chat, Adam Chmara, https://github.com/ChmaraX/herdr-chat); modified for herdr-toolkit. See THIRD-PARTY-NOTICES.md.
// chat-agents: Herdr's agents list with one change. A sub-agent that is a chat
// host (bin/herdr-chat-subagent labels its terminal herdr-chat.chat) opens as the chat,
// in a dialog where and as large as the peek opens (0.8 × 0.8, dimmed, a click
// beside it closes it), instead of its TUI peek. Every other row, and every
// other sub-agent, is the shipped list's.
//
// agents-base.js is the shipped mods/agents/main.js, copied at install time
// (a mod may import only files in its own folder): install/mods.ts checks that
// it still defines peek() and that a sub-agent row's click goes through it,
// else it installs nothing. The layout's agents slot points here (install.sh).

import Agents from "./agents-base.js";
import { sleepers, wake, dismiss } from "./sleep.js";
import { selectInput } from "./selectinput.js";
import { agents, closeOverlay, nextCommand, openOverlay, run, terminals } from "herdr";

let shown = null; // the chat dialog this list opened last

export function openChatPeek(addr) {
  const t = terminals().find((x) => x.address === addr);
  const chat = t?.labels?.["herdr-chat.chat"];
  if (!chat) return false;
  run("overlay.close", { id: "terminal-peek" }); // a Rust peek open meanwhile
  if (shown) closeOverlay(shown);
  const provider = t.labels["herdr-chat.provider"];
  shown = openOverlay({ mod: "chat", kind: "dialog", width: 0.8, height: 0.8, props: { chat, peek: addr, ...(provider ? { provider } : {}) } });
  return true;
}

export default class ChatAgents extends Agents {
  init(p, cx) {
    super.init(p, cx);
    // `vnh-agents.peek:<address>`: what a sub-agent row's click runs (this.peek), for E2E and keys; `rec:<terminal>:<n>` is the click on the n-th Claude sub-agent of that terminal, `main:<terminal>` the click on its main row.
    // `chat-agents.menu:<address>`: the right-click menu (chat-menu) for that terminal, as a right-click opens it.
    cx.spawn(async (cx) => {
      for (;;) {
        try {
          const c = String((await nextCommand()) ?? "");
          if (c.startsWith("peek:")) this.peek(c.slice(5));
          else if (c.startsWith("main:")) { const a = agents().find((x) => x.address === c.slice(5)); if (a) this.openMain(a); }
          else if (c.startsWith("rec:")) { const [par, i] = c.slice(4).split(":"); const k = this.recordKids(terminals()).find((x) => x.parent === par && x.record.idx === +i); if (k) this.openRecord(k); }
          else if (c.startsWith("forget:")) { const r = sleepers().find((x) => x.terminal === c.slice(7)); if (r) dismiss(r, cx).catch(() => {}); }
          else if (c.startsWith("wake:")) { const r = sleepers().find((x) => x.terminal === c.slice(5)); if (r) wake(r, cx).catch(() => {}); }
          else if (c === "selectinput") Promise.resolve(selectInput()).catch(() => {});
          else if (c.startsWith("selectinput:")) Promise.resolve(selectInput(c.slice(12))).catch(() => {});
          else if (c.startsWith("sleep:")) this.sleepNow(c.slice(6), cx);
          else if (c.startsWith("dry:")) this.sleepNow(c.slice(4), cx, true);
          else if (c.startsWith("menu:")) openOverlay({ mod: "chat-menu", kind: "popup", width: 240, props: { tab: "pane", target: { terminal: c.slice(5) } } });
        } catch {}
      }
    });
  }

  peek(addr) {
    if (!openChatPeek(addr)) super.peek(addr);
  }
}
