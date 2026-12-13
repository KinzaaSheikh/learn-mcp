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
 * /select-company is shown only if the account belongs to no company (see postLogin in
 * build-auth.ts); each user has a personal company, so it is a safety net.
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

const PAGES: Record<string, { title: string; body: string; script: string }> = {
	"/sign-in": {
		title: "Sign in to Stockroom notes",
		body: `
      <h1>Sign in to Stockroom notes</h1>
      <p class="muted">Your AI app wants to connect to your notes. Sign in to continue.</p>
      <form id="form">
        <label id="name-label" hidden>Your name <input id="name" autocomplete="name"></label>
        <label>Email <input id="email" type="email" required autocomplete="email"></label>
        <label>Password <input id="password" type="password" required minlength="10" autocomplete="current-password"></label>
        <p class="error" id="error" role="alert"></p>
        <button type="submit" id="submit">Sign in</button>
      </form>
      <p class="muted"><a href="#" id="toggle">New here? Create an account</a></p>`,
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
      });`,
	},
	"/consent": {
		title: "Allow access to Stockroom notes",
		body: `
      <h1>Allow <span id="client">this app</span> to use your notes?</h1>
      <p class="muted">It will be able to read, create and delete your notes in your company, as you.</p>
      <p class="muted">Requested access: <span id="scopes"></span></p>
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
      $("allow").addEventListener("click", () => continueOAuth("/api/auth/oauth2/consent", { accept: true }, $("error")));
      $("deny").addEventListener("click", () => continueOAuth("/api/auth/oauth2/consent", { accept: false }, $("error")));`,
	},
	"/select-company": {
		title: "No company for this account",
		body: `
      <h1>This account has no company</h1>
      <p>Every account needs a company to connect. Yours doesn't belong to one, so the connection can't continue.</p>
      <p class="muted">Ask your company's admin to add you, then start connecting again from your AI app.</p>`,
		script: "",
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
