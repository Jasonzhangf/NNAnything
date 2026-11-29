/**
 * Local replicated HTML/JS scenarios for deterministic browser automation
 * sampling, event-watcher verification, and offline training.
 */

export const SANDBOX_SCENARIOS = Object.freeze([
  "/login",
  "/register",
  "/two-step-login",
  "/dynamic-ready",
  "/multi-form",
  "/hover-menu",
  "/dashboard",
  "/author/1001",
  "/post/1001-1",
]);

function htmlPage(title, bodyHtml, scriptJs = "") {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${title}</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 32px; background: #f8fafc; color: #0f172a; }
    .card { max-width: 480px; padding: 24px; background: #fff; border: 1px solid #e2e8f0; border-radius: 10px; }
    label { display: block; margin: 10px 0 4px; font-size: 13px; color: #334155; }
    input, select, textarea { width: 100%; box-sizing: border-box; padding: 8px 10px; border: 1px solid #cbd5e1; border-radius: 6px; }
    button { margin-top: 14px; padding: 9px 14px; border: 0; border-radius: 6px; background: #2563eb; color: #fff; cursor: pointer; }
    button:disabled { background: #94a3b8; cursor: not-allowed; }
    .modal-backdrop { position: fixed; inset: 0; background: rgba(15,23,42,0.45); display: flex; align-items: center; justify-content: center; }
    .modal { background: #fff; padding: 20px; border-radius: 10px; width: 320px; }
    .menu { position: relative; display: inline-block; }
    .submenu { display: none; position: absolute; top: 100%; left: 0; background: #fff; border: 1px solid #cbd5e1; padding: 8px; min-width: 160px; }
    .menu.open .submenu { display: block; }
  </style>
</head>
<body>
${bodyHtml}
<script>
${scriptJs}
</script>
</body>
</html>`;
}

export function renderScenarioHtml(pathname, searchParams) {
  if (pathname === "/login") {
    const withModal = searchParams.get("modal") === "1";
    return htmlPage(
      "Sandbox Login",
      `<div class="card">
        <h1>Sign in</h1>
        <label for="acct">Email or username</label>
        <input id="acct" name="email" type="text" placeholder="Enter your email" />
        <label for="pw">Password</label>
        <input id="pw" name="password" type="password" placeholder="Enter your password" />
        <button id="submit-btn" type="button">Sign In</button>
      </div>
      ${withModal ? `<div class="modal-backdrop" role="dialog"><div class="modal"><p>Notice: maintenance at 02:00.</p><button id="close-modal" type="button">Close</button></div></div>` : ""}`,
      `const closeBtn = document.getElementById("close-modal");
      if (closeBtn) closeBtn.addEventListener("click", () => closeBtn.closest(".modal-backdrop").remove());
      document.getElementById("submit-btn").addEventListener("click", async () => {
        const email = document.getElementById("acct").value;
        await fetch("/api/receipt", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ scenario: "/login", email }) });
        location.href = "/dashboard?claimed=0";
      });`,
    );
  }

  if (pathname === "/register") {
    return htmlPage(
      "Sandbox Register",
      `<div class="card">
        <h1>Create Account</h1>
        <label for="reg-email">Email</label>
        <input id="reg-email" name="email" type="email" placeholder="Enter your email" />
        <label for="reg-pw1">Password</label>
        <input id="reg-pw1" name="password" type="password" placeholder="Create a strong password" />
        <label for="reg-pw2">Confirm Password</label>
        <input id="reg-pw2" name="confirmPassword" type="password" placeholder="Confirm your new password" />
        <label for="reg-code">Invitation Code</label>
        <input id="reg-code" name="inviteCode" type="text" placeholder="Enter invitation code" />
        <button id="reg-submit" type="button">Sign Up</button>
      </div>`,
      `document.getElementById("reg-submit").addEventListener("click", async () => {
        const email = document.getElementById("reg-email").value;
        await fetch("/api/receipt", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ scenario: "/register", email }) });
        location.href = "/dashboard?claimed=0";
      });`,
    );
  }

  if (pathname === "/two-step-login") {
    return htmlPage(
      "Sandbox Two-Step Login",
      `<div class="card" id="step-1">
        <h1>Sign in (Step 1)</h1>
        <label for="acct-1">Phone, email, or username</label>
        <input id="acct-1" name="username" type="text" placeholder="Phone, email, or username" />
        <button id="next-btn" type="button">Next</button>
      </div>
      <div class="card" id="step-2" style="display:none">
        <h1>Enter Password (Step 2)</h1>
        <label for="pw-2">Password</label>
        <input id="pw-2" name="password" type="password" placeholder="Password" />
        <button id="login-2" type="button">Log in</button>
      </div>`,
      `document.getElementById("next-btn").addEventListener("click", () => {
        document.getElementById("step-1").style.display = "none";
        document.getElementById("step-2").style.display = "block";
      });
      document.getElementById("login-2").addEventListener("click", async () => {
        const username = document.getElementById("acct-1").value;
        await fetch("/api/receipt", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ scenario: "/two-step-login", username }) });
        location.href = "/dashboard?claimed=0";
      });`,
    );
  }

  if (pathname === "/dynamic-ready") {
    const delayMs = Number(searchParams.get("delayMs") || 350);
    return htmlPage(
      "Sandbox Dynamic Trigger",
      `<div class="card">
        <h1>Dynamic Control Readiness</h1>
        <p id="status-banner">Waiting for initialization...</p>
        <button id="action-btn" type="button" disabled>Confirm Action</button>
      </div>`,
      `setTimeout(() => {
        document.getElementById("status-banner").textContent = "Ready for action";
        const btn = document.getElementById("action-btn");
        btn.disabled = false;
      }, ${Number.isFinite(delayMs) ? delayMs : 350});
      document.getElementById("action-btn").addEventListener("click", async () => {
        document.getElementById("status-banner").textContent = "Action confirmed";
        await fetch("/api/receipt", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ scenario: "/dynamic-ready", action: "confirmed" }) });
      });`,
    );
  }

  if (pathname === "/multi-form") {
    return htmlPage(
      "Sandbox Structured Form",
      `<div class="card">
        <h1>Profile Settings</h1>
        <label for="display-name">Display Name</label>
        <input id="display-name" name="displayName" type="text" placeholder="Display name" />
        <label for="role-select">Role</label>
        <select id="role-select" name="role">
          <option value="viewer">Viewer</option>
          <option value="editor">Editor</option>
          <option value="admin">Admin</option>
        </select>
        <label><input id="agree-chk" type="checkbox" style="width:auto" /> Enable notifications</label>
        <label for="bio-text">Notes</label>
        <textarea id="bio-text" name="notes" rows="3"></textarea>
        <button id="save-form" type="button">Save Profile</button>
        <p id="form-status"></p>
      </div>`,
      `document.getElementById("save-form").addEventListener("click", async () => {
        const payload = {
          scenario: "/multi-form",
          displayName: document.getElementById("display-name").value,
          role: document.getElementById("role-select").value,
          agree: document.getElementById("agree-chk").checked,
          notes: document.getElementById("bio-text").value,
        };
        await fetch("/api/receipt", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
        document.getElementById("form-status").textContent = "Saved successfully";
      });`,
    );
  }

  if (pathname === "/hover-menu") {
    return htmlPage(
      "Sandbox Hover Menu",
      `<div class="card">
        <h1>Hover Navigation</h1>
        <div class="menu" id="hover-root">
          <button id="menu-trigger" type="button">Account Menu</button>
          <div class="submenu">
            <a href="#export" id="export-item">Export Report</a>
          </div>
        </div>
        <p id="hover-status">Idle</p>
      </div>`,
      `const root = document.getElementById("hover-root");
      root.addEventListener("mouseenter", () => root.classList.add("open"));
      root.addEventListener("mouseleave", () => root.classList.remove("open"));
      document.getElementById("export-item").addEventListener("click", async (e) => {
        e.preventDefault();
        document.getElementById("hover-status").textContent = "Export triggered";
        await fetch("/api/receipt", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ scenario: "/hover-menu", clicked: "export" }) });
      });`,
    );
  }

  if (pathname === "/dashboard") {
    const claimed = searchParams.get("claimed") === "1";
    return htmlPage(
      "Sandbox Dashboard",
      `<div class="card">
        <h1>Console Dashboard</h1>
        <p id="claim-status">${claimed ? "Claimed today" : "Ready to check in"}</p>
        ${claimed ? "" : `<button id="checkin-btn" type="button">Check in for 300</button>`}
      </div>`,
      `const btn = document.getElementById("checkin-btn");
      if (btn) btn.addEventListener("click", async () => {
        document.getElementById("claim-status").textContent = "Claimed today";
        btn.remove();
        await fetch("/api/receipt", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ scenario: "/dashboard", claimed: true }) });
      });`,
    );
  }

  if (pathname === "/author/1001") {
    return htmlPage(
      "@SandboxAuthor 的个人主页",
      `<div class="card">
        <h1 class="ProfileHeader_name">SandboxAuthor</h1>
        <ul>
          <li><a href="/post/1001-1">First sandbox post about automation</a></li>
          <li><a href="/post/1001-2">Second sandbox post about models</a></li>
          <li><a href="/post/1001-3">Third sandbox post about events</a></li>
        </ul>
      </div>`,
    );
  }

  if (pathname.startsWith("/post/1001-")) {
    const id = pathname.split("/").pop();
    return htmlPage(
      `Sandbox Post ${id}`,
      `<article class="card">
        <header><a href="/author/1001" class="AuthorInfo-name">SandboxAuthor</a></header>
        <h1>Sandbox Post ${id}</h1>
        <div class="wbpro-feed-content"><p>Structured sandbox post body for ${id}.</p></div>
        <section id="comment">
          <div class="comment-item"><span class="author">Reader1</span><p>Great post ${id}!</p></div>
          <div class="comment-item"><span class="author">SandboxAuthor</span><p>Thanks for reading!</p></div>
          <p>没有更多评论</p>
        </section>
      </article>`,
    );
  }

  return null;
}
