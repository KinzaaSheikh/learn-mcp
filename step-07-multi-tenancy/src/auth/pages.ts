/**
 * The three small pages a person sees while connecting this server from Claude or ChatGPT.
 *
 * The OAuth flow, in order:
 * 1. The client sends the browser to /api/auth/oauth2/authorize. Without a session,
 *    Better Auth redirects to /sign-in, adding the original request as a signed query
 *    (the `sig` parameter proves our server wrote it, so it can't be tampered with).
 * 2. /sign-in signs the person in (or up), passing that signed query back as `oauth_query`.
 *    Better Auth answers with the next URL: usually /consent.
 * 3. /consent shows which app is asking, and the person allows or denies it. Better Auth
 *    answers with the client's redirect URL, carrying the authorization code.
 * /select-company is shown between sign-in and consent when the account belongs to several
 * companies (or none): the person picks the company this connection will work in (see postLogin
 * in build-auth.ts). A token speaks for that one company for its whole life.
 *
 * /accept-invitation is not part of the OAuth flow: it is the link invite_member returns. The
 * invitee signs in with the invited email and accepts through Better Auth's organization plugin,
 * which refuses a different email or an unverified one.
 *
 * The pages hold no secrets and render nothing from the request on the server: the scripts
 * read the query in the browser and insert text with textContent, never as HTML.
 */

const STYLE = `
  body { font-family: system-ui, sans-serif; max-width: 26rem; margin: 3rem auto; padding: 0 1rem; color: #1a1a1a; }
  h1 { font-size: 1.4rem; }
  label { display: block; margin-top: 0.8rem; font-size: 0.9rem; }
  input { width: 100%; padding: 0.5rem; margin-top: 0.2rem; box-sizing: border-box; }
  button { margin-top: 1rem; padding: 0.55rem 1rem; cursor: pointer; }
  .muted { color: #666; font-size: 0.9rem; }
  .error { color: #b00020; min-height: 1.2rem; }
  [hidden] { display: none; }
`;

/** Shared browser helper: POST JSON to Better Auth with the signed OAuth query, then follow its next URL. */
const CONTINUE_SCRIPT = `
  const oauthQuery = location.search.slice(1);
  async function continueOAuth(path, body, errorEl) {
    errorEl.textContent = "";
    const response = await fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...body, oauth_query: oauthQuery }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      errorEl.textContent = data.message || data.error_description || "Something went wrong. Please try again.";
      return;
    }
    if (data.url) location.href = data.url;
    else errorEl.textContent = "Signed in, but the connection didn't continue. Start connecting again from your AI app.";
  }
`;

/**
 * "Signed in as … Not you?": shows who the browser is signed in as, and lets the person sign out
 * and start the same connection again as someone else. Without it, the server's session cookie
 * signs the browser straight back in as the last account, so a second account can never connect.
 */
const SWITCH_ACCOUNT_HTML = `<p class="muted" id="who-line" hidden>Signed in as <strong id="who-email"></strong>.
        <a href="#" id="switch-account">Not you? Use another account</a></p>`;
const SWITCH_ACCOUNT_SCRIPT = `
      fetch("/api/auth/get-session")
        .then((r) => (r.ok ? r.json() : null))
        .then((session) => {
          if (!session || !session.user) return;
          document.getElementById("who-email").textContent = session.user.email;
          document.getElementById("who-line").hidden = false;
        })
        .catch(() => {});
      document.getElementById("switch-account").addEventListener("click", async (event) => {
        event.preventDefault();
        await fetch("/api/auth/sign-out", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
        // Start the same connection again: with no session, the server sends the browser to /sign-in.
        location.href = "/api/auth/oauth2/authorize?" + oauthQuery;
      });
`;

const PAGES: Record<string, { title: string; body: string; script: string }> = {
	"/sign-in": {
		title: "Sign in to Stockroom sales",
		body: `
      <h1>Sign in to Stockroom sales</h1>
      <p class="muted">Your AI app wants to connect to your sales data. Sign in to continue.</p>
      <form id="form">
        <label id="name-label" hidden>Your name <input id="name" autocomplete="name"></label>
        <label>Email <input id="email" type="email" required autocomplete="email"></label>
        <label>Password <input id="password" type="password" required minlength="10" autocomplete="current-password"></label>
        <p class="error" id="error" role="alert"></p>
        <button type="submit" id="submit">Sign in</button>
      </form>
      <p class="muted"><a href="#" id="toggle">New here? Create an account</a></p>
      <p class="muted">Does your company sign in with its own account (Okta, Microsoft Entra ID, Google Workspace)?
        Type your work email above, then <a href="#" id="sso">sign in with your company</a>.</p>`,
		script: `
      let signingUp = false;
      const $ = (id) => document.getElementById(id);
      $("toggle").addEventListener("click", (event) => {
        event.preventDefault();
        signingUp = !signingUp;
        $("name-label").hidden = !signingUp;
        $("name").required = signingUp;
        $("password").autocomplete = signingUp ? "new-password" : "current-password";
        $("submit").textContent = signingUp ? "Create account" : "Sign in";
        $("toggle").textContent = signingUp ? "Already have an account? Sign in" : "New here? Create an account";
      });
      $("form").addEventListener("submit", (event) => {
        event.preventDefault();
        const body = { email: $("email").value, password: $("password").value };
        if (signingUp) body.name = $("name").value;
        continueOAuth(signingUp ? "/api/auth/sign-up/email" : "/api/auth/sign-in/email", body, $("error"));
      });
      // Single sign-on: Better Auth finds the company's identity provider from the email's domain
      // (only a verified domain linked to a company), sends the browser there, and afterwards back
      // to the connector's authorize step, which carries on to the company picker and consent.
      $("sso").addEventListener("click", async (event) => {
        event.preventDefault();
        $("error").textContent = "";
        if (!$("email").value) { $("error").textContent = "Type your work email first."; return; }
        const response = await fetch("/api/auth/sign-in/sso", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email: $("email").value, callbackURL: "/api/auth/oauth2/authorize?" + oauthQuery }),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok || !data.url) { $("error").textContent = data.message || "Your company doesn't sign in through this server yet."; return; }
        location.href = data.url;
      });`,
	},
	"/consent": {
		title: "Allow access to Stockroom sales",
		body: `
      <h1>Allow <span id="client">this app</span> to use your sales data?</h1>
      <p class="muted">It will be able to read your company's sales data, as you.</p>
      <p class="muted">Requested access: <span id="scopes"></span></p>
      ${SWITCH_ACCOUNT_HTML}
      <p class="error" id="error" role="alert"></p>
      <button id="allow">Allow</button> <button id="deny">Deny</button>`,
		script: `
      const $ = (id) => document.getElementById(id);
      const params = new URLSearchParams(location.search);
      $("scopes").textContent = params.get("scope") || "none";
      fetch("/api/auth/oauth2/public-client?client_id=" + encodeURIComponent(params.get("client_id") || ""))
        .then((r) => (r.ok ? r.json() : null))
        .then((client) => { if (client && client.client_name) $("client").textContent = client.client_name; })
        .catch(() => {});
      ${SWITCH_ACCOUNT_SCRIPT}
      $("allow").addEventListener("click", () => continueOAuth("/api/auth/oauth2/consent", { accept: true }, $("error")));
      $("deny").addEventListener("click", () => continueOAuth("/api/auth/oauth2/consent", { accept: false }, $("error")));`,
	},
	"/select-company": {
		title: "Choose a company",
		body: `
      <h1>Which company should this connection use?</h1>
      <p class="muted">Your AI app will work in the company you pick, and only that one. To use another company later, disconnect and reconnect, and pick it here.</p>
      ${SWITCH_ACCOUNT_HTML}
      <div id="companies"></div>
      <div id="none" hidden>
        <p>This account doesn't belong to any company, so the connection can't continue.</p>
        <p class="muted">Ask your company's admin to invite you, then start connecting again from your AI app.</p>
      </div>
      <p class="error" id="error" role="alert"></p>`,
		script: `
      const $ = (id) => document.getElementById(id);
      ${SWITCH_ACCOUNT_SCRIPT}
      fetch("/api/auth/organization/list")
        .then((r) => (r.ok ? r.json() : []))
        .then((companies) => {
          if (!Array.isArray(companies) || companies.length === 0) { $("none").hidden = false; return; }
          for (const company of companies) {
            const button = document.createElement("button");
            button.type = "button";
            button.textContent = company.name;
            button.style.display = "block";
            button.addEventListener("click", async () => {
              $("error").textContent = "";
              // The plugin's set-active checks that the user is a member of this company.
              const picked = await fetch("/api/auth/organization/set-active", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ organizationId: company.id }),
              });
              if (!picked.ok) { $("error").textContent = "That company couldn't be selected. Try again."; return; }
              continueOAuth("/api/auth/oauth2/continue", { postLogin: true }, $("error"));
            });
            $("companies").appendChild(button);
          }
        })
        .catch(() => { $("error").textContent = "Your companies couldn't be loaded. Start connecting again from your AI app."; });`,
	},
	"/sign-out": {
		title: "Sign out of Stockroom sales",
		body: `
      <h1>Sign out of Stockroom sales</h1>
      <p class="muted" id="who-line" hidden>This browser is signed in as <strong id="who-email"></strong>.</p>
      <p class="muted" id="nobody" hidden>This browser isn't signed in.</p>
      <p>Signing out here doesn't disconnect your AI apps. It makes the next connection ask who is
        signing in, which you need when the browser already remembers someone and the AI app skips
        straight past sign-in and consent.</p>
      <button id="sign-out">Sign out</button>
      <p id="done" hidden>Signed out. Now connect again from your AI app.</p>
      <p class="error" id="error" role="alert"></p>`,
		script: `
      const $ = (id) => document.getElementById(id);
      async function show() {
        const session = await fetch("/api/auth/get-session").then((r) => (r.ok ? r.json() : null)).catch(() => null);
        $("who-line").hidden = !(session && session.user);
        $("nobody").hidden = Boolean(session && session.user);
        if (session && session.user) $("who-email").textContent = session.user.email;
      }
      $("sign-out").addEventListener("click", async () => {
        const response = await fetch("/api/auth/sign-out", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
        if (!response.ok) { $("error").textContent = "Sign-out failed. Try again."; return; }
        $("done").hidden = false;
        show();
      });
      show();`,
	},
	"/accept-invitation": {
		title: "Accept an invitation",
		body: `
      <h1>Join a company on Stockroom sales</h1>
      <form id="sign-in" hidden>
        <p class="muted">Sign in with the email address the invitation was sent to.</p>
        <label>Email <input id="email" type="email" required autocomplete="email"></label>
        <label>Password <input id="password" type="password" required minlength="10" autocomplete="current-password"></label>
        <button type="submit">Sign in</button>
      </form>
      <div id="ready" hidden>
        <p>Signed in as <strong id="who"></strong>. Accept the invitation to join the company.</p>
        <button id="accept">Accept invitation</button>
      </div>
      <div id="done" hidden>
        <p>You've joined the company.</p>
        <p class="muted">To work in it from your AI app, disconnect and reconnect this server, and pick the company when asked.</p>
      </div>
      <p class="error" id="error" role="alert"></p>`,
		script: `
      const $ = (id) => document.getElementById(id);
      const invitationId = new URLSearchParams(location.search).get("id") || "";
      async function show() {
        const session = await fetch("/api/auth/get-session").then((r) => (r.ok ? r.json() : null)).catch(() => null);
        if (!session || !session.user) { $("sign-in").hidden = false; $("ready").hidden = true; return; }
        $("sign-in").hidden = true;
        $("who").textContent = session.user.email;
        $("ready").hidden = false;
      }
      $("sign-in").addEventListener("submit", async (event) => {
        event.preventDefault();
        $("error").textContent = "";
        const response = await fetch("/api/auth/sign-in/email", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email: $("email").value, password: $("password").value }),
        });
        if (!response.ok) { $("error").textContent = "Sign-in failed. Check the email and password."; return; }
        show();
      });
      $("accept").addEventListener("click", async () => {
        $("error").textContent = "";
        // The plugin refuses if the invitation is for another email, has expired, was already
        // used, or this account's email isn't verified.
        const response = await fetch("/api/auth/organization/accept-invitation", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ invitationId }),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) { $("error").textContent = data.message || "The invitation couldn't be accepted."; return; }
        $("ready").hidden = true;
        $("done").hidden = false;
      });
      show();`,
	},
};

/** Returns the page for this path, or null if it isn't one of ours. */
export function renderAuthPage(pathname: string): Response | null {
	const page = PAGES[pathname];
	if (!page) return null;

	// A fresh nonce lets only our own inline script run (Content-Security-Policy below).
	const nonce = crypto.randomUUID().replaceAll("-", "");
	const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${page.title}</title>
  <style nonce="${nonce}">${STYLE}</style>
</head>
<body>
${page.body}
<script nonce="${nonce}">${CONTINUE_SCRIPT}${page.script}</script>
</body>
</html>`;

	return new Response(html, {
		headers: {
			"content-type": "text/html; charset=utf-8",
			// Scripts and styles only from this page (by nonce); fetches only to this server.
			"content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
			// No other site may show these pages in a frame and trick someone into clicking Allow.
			"x-frame-options": "DENY",
			"referrer-policy": "no-referrer",
			"cache-control": "no-store",
		},
	});
}
