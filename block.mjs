// X verified-author blocker — v2
// 重写原因：X 已移除 data-testid（全页仅剩 2 个），徽标改为 <use href="#icon-verified-*">
// 路标层全部换成 role / aria-label / use-href，判定逻辑与安全阀沿用 v1。
const fs = await import("node:fs/promises");
const path = await import("node:path");
const url = await import("node:url");

// 状态与报告文件跟着脚本自己走：克隆到任何盘符、任何目录都能直接用。
// 优先级：EGO_STATE_DIR 环境变量 → 脚本自身路径 → 当前工作目录
// 注意：用 `ego-browser nodejs < block.mjs` 喂入时，import.meta.url 与 cwd
// 都拿不到脚本所在目录（cwd 是 ego 安装目录），所以推荐用 -e import(file://) 方式。
const DIR = (() => {
  const env = typeof process !== "undefined" && process && process.env ? process.env.EGO_STATE_DIR : null;
  if (env) return path.resolve(env);
  try {
    const u = import.meta && import.meta.url;
    if (u && u.startsWith("file:")) {
      const p = url.fileURLToPath(u);
      if (path.isAbsolute(p)) return path.dirname(p);
    }
  } catch (e) {}
  return process.cwd();
})();
const STATE = path.join(DIR, "blocked.json");
const RESULT = path.join(DIR, "last-run.json");
const SPACE = globalThis.EGO_SPACE_NAME || "x verified blocker one-click";
const MAX_POSTS = 25;
const MAX_ROUNDS = 3;

// 安全默认：不显式申请就只预演，绝不动手。
// 真屏蔽需 EGO_APPLY=1（环境变量）或 globalThis.EGO_APPLY=true
const hasEnv = typeof process !== "undefined" && process && process.env;
const APPLY = globalThis.EGO_APPLY === true || (hasEnv && process.env.EGO_APPLY === "1");
const DRY = globalThis.EGO_DRY_RUN === true || !APPLY;

// 写入能力自检：状态文件写不进去 = 幂等失效 = 下次重复处理已屏蔽的人。
// 与其跑到一半才发现，不如在碰 X 之前就停下。
try {
  const probe = path.join(DIR, ".write-probe");
  await fs.writeFile(probe, "1", "utf8");
  await fs.unlink(probe);
} catch (e) {
  console.error(
    "[FATAL] 无法写入状态目录，已中止（未触碰 X）。\n" +
      "  目录：" + DIR + "\n" +
      "  原因：" + (e && e.message ? e.message : e) + "\n" +
      "  办法：把项目放到可写目录，或设置环境变量 EGO_STATE_DIR 指向可写目录。\n" +
      "  提示：用 `ego-browser nodejs < block.mjs` 时工作目录是 ego 安装目录，\n" +
      "        请改用 `ego-browser nodejs -e \"await import('file:///<路径>/block.mjs')\"`。",
  );
  if (typeof process !== "undefined" && process.exit) process.exit(1);
  throw new Error("state dir not writable");
}

let done = {};
try {
  done = JSON.parse(await fs.readFile(STATE, "utf8"));
} catch (e) {
  done = {};
}

const records = [];
const rec = (o) => {
  records.push({ at: new Date().toISOString(), ...o });
  console.log(o.line);
};
let stopReason = null;
let page = null;
let spaceId = null;

function badgeKind(href) {
  const h = String(href || "");
  if (/premium/.test(h)) return "blue";
  if (/business/.test(h)) return "gold";
  if (/government/.test(h)) return "gray";
  return "unknown";
}

async function clickWithFallback(selector) {
  try {
    await page.click(selector);
    return "native";
  } catch (e) {
    try {
      const ok = await page.evaluate((sel) => {
        const el = document.querySelector(sel);
        if (!el) return false;
        el.click();
        return true;
      }, selector);
      return ok ? "dom" : "not-found";
    } catch (e2) {
      return "failed";
    }
  }
}

// 在时间线上按 handle 精确定位 article，并标出它的「更多」按钮
async function locate(handle) {
  return await page.evaluate((h) => {
    document.querySelectorAll("[data-ego-more]").forEach((e) => e.removeAttribute("data-ego-more"));
    document.querySelectorAll("[data-ego-blockitem]").forEach((e) => e.removeAttribute("data-ego-blockitem"));
    const arts = [...document.querySelectorAll("article")];
    for (const a of arts) {
      const link = [...a.querySelectorAll('a[href^="/"]')].find(
        (l) => l.getAttribute("href") === "/" + h,
      );
      if (!link) continue;
      const more = [...a.querySelectorAll("button")].find((b) =>
        /^(更多|More)$/i.test((b.getAttribute("aria-label") || "").trim()),
      );
      if (!more) return { ok: false, why: "no-more-button" };
      more.setAttribute("data-ego-more", "1");
      const badge = a.querySelector('use[href*="icon-verified"]');
      return { ok: true, badgeHref: badge ? badge.getAttribute("href") : null };
    }
    return { ok: false, why: "not-in-timeline" };
  }, handle);
}

// 关键：徽标属于谁，才是谁认证。不能拿「article 里第一个链接」当作者——
// 引用帖里被引用者的链接可能排在前面，会屏蔽错人。
async function scan() {
  return await page.evaluate((max) => {
    const arts = [...document.querySelectorAll("article")].slice(0, max);
    const seen = new Map();

    const lastHandleIn = (node) => {
      const links = [...node.querySelectorAll('a[href^="/"]')].filter((l) =>
        /^\/[A-Za-z0-9_]{1,20}$/.test(l.getAttribute("href") || ""),
      );
      return links.length ? links[links.length - 1].getAttribute("href").slice(1) : null;
    };

    for (const a of arts) {
      const badge = a.querySelector('use[href*="icon-verified"]');
      if (!badge) continue;
      const svg = badge.closest("svg");
      if (!svg) continue;

      // 从徽标往上找最近的「含作者链接的容器」，取其中最靠近徽标的那个链接
      let node = svg.parentElement;
      let owner = null;
      for (let d = 0; d < 4 && node; d++) {
        owner = lastHandleIn(node);
        if (owner) break;
        node = node.parentElement;
      }
      if (!owner) continue;
      if (!seen.has(owner)) seen.set(owner, badge.getAttribute("href"));
    }
    return [...seen.entries()].map(([handle, badgeHref]) => ({ handle, badgeHref }));
  }, MAX_POSTS);
}

async function closeMenu() {
  try {
    await page.keyboard.press("Escape");
    await page.waitForTimeout(300);
  } catch (e) {}
}

async function processOne(t) {
  const kind = badgeKind(t.badgeHref);

  if (done[t.handle]) {
    rec({ handle: t.handle, status: "skip-already-blocked", line: "SKIP @" + t.handle + " already-blocked" });
    return;
  }

  const loc = await locate(t.handle);
  if (!loc.ok) {
    rec({ handle: t.handle, status: "caret-not-found", line: "SKIP @" + t.handle + " " + loc.why });
    return;
  }

  await clickWithFallback('[data-ego-more="1"]');
  let menuUp = true;
  try {
    await page.waitForSelector('[role="menu"]', { state: "visible", timeout: 8000 });
  } catch (e) {
    menuUp = false;
  }
  if (!menuUp) {
    await closeMenu();
    rec({ handle: t.handle, status: "menu-timeout-warn", line: "WARN @" + t.handle + " menu-timeout-skip" });
    return;
  }

  const menu = await page.evaluate((h) => {
    const m = document.querySelector('[role="menu"]');
    if (!m) return null;
    const items = [...m.querySelectorAll('[role="menuitem"]')];
    const texts = items.map((x) => (x.innerText || "").replace(/\s+/g, " ").trim());
    const pat = (word) => new RegExp("^(" + word + ")\\s*@" + h + "$", "i");
    const isBlock = pat("屏蔽|Block");
    const isUnfollow = pat("取消关注|Unfollow");
    const isUnblock = pat("解除屏蔽|Unblock");
    const blockItem = items.find((x) => isBlock.test((x.innerText || "").replace(/\s+/g, " ").trim()));
    if (blockItem) blockItem.setAttribute("data-ego-blockitem", "1");
    return {
      texts,
      hasBlock: !!blockItem,
      hasUnfollow: texts.some((x) => isUnfollow.test(x)),
      hasUnblock: texts.some((x) => isUnblock.test(x)),
      suspicious: /登录|密码|验证码|验证你的身份|sign in|log in|password|verify your identity/i.test(
        texts.join(" "),
      ),
      blockText: blockItem ? blockItem.innerText.trim() : null,
    };
  }, t.handle);

  if (!menu) {
    await closeMenu();
    rec({ handle: t.handle, status: "menu-empty", line: "ERROR @" + t.handle + " menu-empty" });
    return;
  }

  if (menu.hasUnfollow) {
    await closeMenu();
    rec({ handle: t.handle, status: "skip-following", badge: kind, menu: menu.texts, line: "SKIP @" + t.handle + " following" });
    return;
  }
  if (menu.hasUnblock) {
    await closeMenu();
    rec({ handle: t.handle, status: "skip-already-blocked-menu", badge: kind, line: "SKIP @" + t.handle + " already-blocked(menu)" });
    return;
  }
  if (menu.suspicious) {
    await closeMenu();
    rec({ handle: t.handle, status: "permission-prompt", line: "STOP login/permission prompt" });
    stopReason = "permission-prompt";
    return;
  }
  if (!menu.hasBlock) {
    await closeMenu();
    rec({ handle: t.handle, status: "menu-name-mismatch", menu: menu.texts, line: "ERROR @" + t.handle + " no-block-item" });
    return;
  }

  await clickWithFallback('[data-ego-blockitem="1"]');
  let sheetUp = true;
  try {
    await page.waitForSelector('[role="dialog"]', { state: "visible", timeout: 8000 });
  } catch (e) {
    sheetUp = false;
  }
  if (!sheetUp) {
    rec({ handle: t.handle, status: "confirm-sheet-not-found", menu: menu.blockText, line: "ERROR @" + t.handle + " confirm-sheet-not-found" });
    stopReason = "confirm-sheet-not-found";
    return;
  }

  const dialog = await page.evaluate((h) => {
    const cands = [...document.querySelectorAll('[role="dialog"]')];
    const d = cands.find((x) => (x.innerText || "").includes("@" + h)) || cands[0];
    if (!d) return null;
    const text = (d.innerText || "").replace(/\s+/g, " ").trim();
    const btns = [...d.querySelectorAll("button, [role='button']")];
    const confirm = btns.find((b) => /^(屏蔽|Block)$/i.test((b.innerText || "").trim()));
    const cancel = btns.find((b) => /^(取消|Cancel|关闭|Close)$/i.test((b.innerText || "").trim()));
    if (confirm) confirm.setAttribute("data-ego-confirm", "1");
    if (cancel) cancel.setAttribute("data-ego-cancel", "1");
    return {
      text: text.slice(0, 400),
      hasConfirm: !!confirm,
      hasCancel: !!cancel,
      nameMatch: text.includes("@" + h),
      asksBlock: /屏蔽|Block/i.test(text),
      suspicious: /登录|密码|验证码|验证你的身份|权限|sign in|log in|password|verify your identity|permission/i.test(text),
    };
  }, t.handle);

  if (!dialog) {
    rec({ handle: t.handle, status: "confirm-sheet-not-found", line: "ERROR @" + t.handle + " dialog-gone" });
    stopReason = "confirm-sheet-not-found";
    return;
  }

  if (dialog.suspicious || !dialog.nameMatch || !dialog.hasConfirm || !dialog.asksBlock) {
    if (dialog.hasCancel) await clickWithFallback('[data-ego-cancel="1"]');
    else await page.keyboard.press("Escape");
    await page.waitForTimeout(400);
    rec({
      handle: t.handle,
      status: dialog.suspicious
        ? "permission-prompt"
        : !dialog.nameMatch
          ? "confirm-name-mismatch"
          : "confirm-button-not-found",
      menu: menu.blockText,
      dialog: dialog.text,
      line: "STOP @" + t.handle + " confirm-check-failed",
    });
    stopReason = "confirm-check-failed";
    return;
  }

  if (DRY) {
    if (dialog.hasCancel) await clickWithFallback('[data-ego-cancel="1"]');
    await page.waitForTimeout(500);
    rec({
      handle: t.handle,
      status: "would-block",
      badge: kind,
      menu: menu.blockText,
      dialog: dialog.text,
      line: "WOULD-BLOCK @" + t.handle + " " + kind,
    });
    return;
  }

  await clickWithFallback('[data-ego-confirm="1"]');
  try {
    await page.waitForSelector('[role="dialog"]', { state: "hidden", timeout: 10000 });
  } catch (e) {}
  await page.waitForTimeout(1200);

  const verify = await page.evaluate((h) => {
    const toasts = [...document.querySelectorAll('[role="status"], [role="alert"], [data-slot*="toast"]')]
      .map((n) => (n.textContent || "").replace(/\s+/g, " ").trim())
      .filter(Boolean);
    const still = [...document.querySelectorAll("article")].some((a) =>
      [...a.querySelectorAll('a[href^="/"]')].some((l) => l.getAttribute("href") === "/" + h),
    );
    return {
      toasts,
      stillInTimeline: still,
      dialogRemaining: !!document.querySelector('[role="dialog"]'),
      toastSaysBlocked: toasts.some((s) => /屏蔽|block/i.test(s)),
    };
  }, t.handle);

  if (verify.toastSaysBlocked || !verify.stillInTimeline) {
    done[t.handle] = new Date().toISOString();
    await fs.writeFile(STATE, JSON.stringify(done, null, 2), "utf8");
    rec({
      handle: t.handle,
      status: "blocked",
      badge: kind,
      menu: menu.blockText,
      confirm: dialog.text,
      verify,
      line: "BLOCKED @" + t.handle + " " + kind,
    });
  } else {
    rec({
      handle: t.handle,
      status: "unverified",
      badge: kind,
      menu: menu.blockText,
      confirm: dialog.text,
      verify,
      line: "ERROR @" + t.handle + " unverified",
    });
    stopReason = "verification-failed";
  }
}

try {
  const task = await taskSpace(SPACE);
  page = task.page("p1");
  spaceId = task.spaceId;
  console.log("spaceId=" + spaceId + " dry=" + DRY);

  const stray = await page.evaluate(() => !!document.querySelector('[role="dialog"]'));
  if (stray) {
    await page.keyboard.press("Escape");
    await page.waitForTimeout(400);
  }

  const url = await page.url();
  if (!url || !url.includes("x.com/home")) {
    await page.goto("https://x.com/home", { timeout: 45000 });
  }
  await page.reload();
  await page.waitForSelector("article", { state: "visible", timeout: 30000 });

  const loginWall = await page.evaluate(
    () => !!document.querySelector('[href="/login"], [data-testid="loginButton"]'),
  );
  if (loginWall) {
    rec({ status: "permission-prompt", line: "STOP login-required" });
    stopReason = "login-required";
  }

  const handled = new Set();
  let round = 0;
  while (round < MAX_ROUNDS && !stopReason) {
    round++;
    const targets = (await scan()).filter((t) => !handled.has(t.handle));
    console.log("ROUND " + round + " verified-unhandled=" + targets.length);
    if (!targets.length) break;
    for (const t of targets) {
      if (stopReason) break;
      handled.add(t.handle);
      await processOne(t);
      await page.waitForTimeout(900);
    }
    if (stopReason) break;
    await page.evaluate(() => window.scrollBy(0, 1800));
    await page.waitForTimeout(1600);
  }
} catch (e) {
  stopReason = stopReason || "exception";
  rec({ status: "exception", message: String(e && e.message ? e.message : e), line: "ERROR exception " + (e && e.message) });
}

const summary = {
  ranAt: new Date().toISOString(),
  dry: DRY,
  version: "v2-role-aria",
  spaceId,
  url: page ? await page.url().catch(() => null) : null,
  blocked: records.filter((r) => r.status === "blocked").length,
  wouldBlock: records.filter((r) => r.status === "would-block").length,
  skippedFollowing: records.filter((r) => r.status === "skip-following").length,
  skippedAlready: records.filter((r) => /already-blocked/.test(r.status)).length,
  warnings: records.filter((r) => r.status === "menu-timeout-warn").length,
  errors: records.filter((r) =>
    ["menu-timeout", "menu-empty", "menu-name-mismatch", "confirm-sheet-not-found", "permission-prompt",
      "confirm-name-mismatch", "confirm-button-not-found", "unverified", "exception", "caret-not-found"].includes(r.status),
  ).length,
  stopReason,
  records,
};
try {
  await fs.writeFile(RESULT, JSON.stringify(summary, null, 2), "utf8");
} catch (e) {
  console.error(
    "[WARN] 报告写入失败（本次操作结果无法存档）：\n  " + RESULT + "\n  " +
      (e && e.message ? e.message : e),
  );
}
console.log(
  "DONE blocked=" + summary.blocked +
    " would=" + summary.wouldBlock +
    " skip-following=" + summary.skippedFollowing +
    " skip-already=" + summary.skippedAlready +
    " warnings=" + summary.warnings +
    " errors=" + summary.errors +
    " stop=" + (stopReason || "none"),
);
