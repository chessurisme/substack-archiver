/* ═══════════════════════════════════════════════════════════════
   Substack Archiver  ·  script.js
   Scrapes Substack articles via CORS proxy, exports as PDF/MD.
═══════════════════════════════════════════════════════════════ */

"use strict";

/* ── CORS Proxies ───────────────────────────────────────────── */
// allorigins wraps response in JSON: { contents: "<html>..." }
// corsproxy.io returns raw text
const PROXIES = [
	(url) => `https://api.allorigins.win/get?url=${encodeURIComponent(url)}`,
	(url) => `https://corsproxy.io/?${encodeURIComponent(url)}`,
];

/* ── Substack Content Selectors ─────────────────────────────── */
const SEL = {
	title: ["h1.post-title", '[data-testid="post.title"]', 'h1[class*="post-title"]', "article h1", "h1"],
	subtitle: ["h3.subtitle", ".subtitle", 'h3[class*="subtitle"]', '[class*="post-subtitle"]'],
	author: [".byline-names a", "a.author-name", ".author-name", '[class*="byline"] a', '[class*="author-name"]'],
	date: ["time[datetime]", ".post-date time", "time"],
	content: [
		".available-content",
		"div.body.markup",
		".post-content",
		'[class*="body-markup"]',
		".markup",
		'div[class*="available"]',
		"article",
	],
};

/* ── State ───────────────────────────────────────────────────── */
let archivedArticles = []; // { url, title, subtitle, author, date, publication, contentHtml }

/* ════════════════════════════════════════════════════════════════
   BRAILLE SPINNER  (drives the step-badge during processing)
   Frames cycle at ~80 ms — same cadence Claude uses.
════════════════════════════════════════════════════════════════ */
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
let _spinnerTimer = null;
let _spinnerIdx = 0;

function startSpinner() {
	const el = document.getElementById("progress-spinner");
	if (!el) return;
	_spinnerIdx = 0;
	el.textContent = SPINNER_FRAMES[0];
	el.className = "step-badge anim";
	_spinnerTimer = setInterval(() => {
		_spinnerIdx = (_spinnerIdx + 1) % SPINNER_FRAMES.length;
		el.textContent = SPINNER_FRAMES[_spinnerIdx];
	}, 80);
}

function stopSpinner() {
	if (_spinnerTimer) {
		clearInterval(_spinnerTimer);
		_spinnerTimer = null;
	}
	const el = document.getElementById("progress-spinner");
	if (!el) return;
	el.textContent = "✓";
	el.className = "step-badge ok";
}

/* ════════════════════════════════════════════════════════════════
   TOAST NOTIFICATIONS
════════════════════════════════════════════════════════════════ */
function showToast(message, type = "info", duration = 3200) {
	const container = document.getElementById("toast-container");
	if (!container) return;

	const icons = { info: "⚙", success: "✓", error: "✗" };

	const toast = document.createElement("div");
	toast.className = `toast ${type}`;
	toast.innerHTML = `<span class="toast-icon">${icons[type] || "⚙"}</span><span>${message}</span>`;

	container.appendChild(toast);

	// Two rAF calls ensure the browser paints the initial state before animating in
	requestAnimationFrame(() => requestAnimationFrame(() => toast.classList.add("show")));

	setTimeout(() => {
		toast.classList.remove("show");
		setTimeout(() => toast.remove(), 280);
	}, duration);
}

/* ════════════════════════════════════════════════════════════════
   URL PARSING
════════════════════════════════════════════════════════════════ */
function parseUrls(raw) {
	return raw
		.split(/[\n,]+/)
		.map((s) => s.trim())
		.filter((s) => {
			if (!s) return false;
			try {
				const u = new URL(s);
				// Accept substack.com URLs or any URL with /p/ path segment
				return u.protocol.startsWith("http") && (u.hostname.includes("substack.com") || u.pathname.includes("/p/"));
			} catch {
				return false;
			}
		});
}

function slugFromUrl(url) {
	try {
		const parts = new URL(url).pathname.split("/").filter(Boolean);
		const pIdx = parts.indexOf("p");
		return pIdx >= 0 && parts[pIdx + 1] ? parts[pIdx + 1] : parts.at(-1) || "article";
	} catch {
		return "article";
	}
}

function publicationFromUrl(url) {
	try {
		return new URL(url).hostname.replace(".substack.com", "").replace("www.", "");
	} catch {
		return "";
	}
}

/* ════════════════════════════════════════════════════════════════
   FETCHING
════════════════════════════════════════════════════════════════ */
async function fetchViaProxy(url, buildProxy) {
	const proxyUrl = buildProxy(url);
	const res = await fetch(proxyUrl, { signal: AbortSignal.timeout(20000) });
	if (!res.ok) throw new Error(`Proxy returned HTTP ${res.status}`);

	const ct = res.headers.get("content-type") || "";
	if (ct.includes("application/json")) {
		// allorigins.win format
		const json = await res.json();
		if (!json.contents) throw new Error("Empty proxy response");
		return json.contents;
	}
	return res.text();
}

async function fetchArticleHtml(url) {
	let lastErr;
	for (const buildProxy of PROXIES) {
		try {
			const html = await fetchViaProxy(url, buildProxy);
			if (html && html.length > 500) return html;
		} catch (e) {
			lastErr = e;
		}
	}
	throw lastErr || new Error("All proxies failed");
}

/* ════════════════════════════════════════════════════════════════
   EXTRACTION
════════════════════════════════════════════════════════════════ */
function firstMatch(doc, selectors) {
	for (const sel of selectors) {
		try {
			const el = doc.querySelector(sel);
			if (el) return el;
		} catch {
			/* bad selector — skip */
		}
	}
	return null;
}

function parseJsonLd(doc) {
	for (const script of doc.querySelectorAll('script[type="application/ld+json"]')) {
		try {
			const data = JSON.parse(script.textContent);
			if (data["@type"] === "NewsArticle" || data["@type"] === "Article" || data.headline) {
				return data;
			}
		} catch {
			/* skip malformed */
		}
	}
	return null;
}

function formatDate(raw) {
	if (!raw) return "";
	try {
		const d = new Date(raw);
		if (isNaN(d)) return raw;
		return d.toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" });
	} catch {
		return raw;
	}
}

function cleanContent(el) {
	const clone = el.cloneNode(true);

	// Remove noise elements
	const noise = [
		"script",
		"style",
		"noscript",
		"button",
		"nav",
		'[class*="subscribe"]',
		'[class*="paywall"]',
		'[class*="subscribe-widget"]',
		'[class*="reader-rewards"]',
		'[class*="post-ufi"]',
		'[class*="share"]',
		'[class*="comments"]',
		'[class*="footer"]',
		'[data-component-name="SubscribeWidget"]',
		".subscription-widget",
		".paywall-cta",
		"aside",
	];
	noise.forEach((sel) => {
		try {
			clone.querySelectorAll(sel).forEach((n) => n.remove());
		} catch {}
	});

	// Fix relative image URLs (they come in as relative in some proxy responses — leave as-is;
	// html2pdf will attempt to load them via the browser's network stack)

	return clone.innerHTML;
}

function extractArticle(html, url) {
	const parser = new DOMParser();
	const doc = parser.parseFromString(html, "text/html");

	const jsonLd = parseJsonLd(doc);

	/* title */
	const title =
		jsonLd?.headline?.trim() ||
		firstMatch(doc, SEL.title)?.textContent?.trim() ||
		doc.title?.replace(/\s*[|\-–—].*$/, "").trim() ||
		"Untitled";

	/* subtitle */
	const subtitle = jsonLd?.description?.trim() || firstMatch(doc, SEL.subtitle)?.textContent?.trim() || "";

	/* author */
	const authorEl = firstMatch(doc, SEL.author);
	const author =
		(Array.isArray(jsonLd?.author) ? jsonLd.author[0]?.name : jsonLd?.author?.name) ||
		authorEl?.textContent?.trim() ||
		"";

	/* date */
	const dateEl = firstMatch(doc, SEL.date);
	const rawDate = jsonLd?.datePublished || dateEl?.getAttribute("datetime") || dateEl?.textContent?.trim() || "";
	const date = formatDate(rawDate);

	/* publication */
	const publication = publicationFromUrl(url);

	/* content */
	const contentEl = firstMatch(doc, SEL.content);
	const contentHtml = contentEl ? cleanContent(contentEl) : "<p><em>Content could not be extracted.</em></p>";

	return { url, title, subtitle, author, date, publication, contentHtml };
}

/* ════════════════════════════════════════════════════════════════
   HTML BUILDER (shared by PDF and Print)
════════════════════════════════════════════════════════════════ */
function esc(str) {
	return String(str || "")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
}

function buildArticleHtml(art) {
	const metaParts = [];
	if (art.author) metaParts.push(esc(art.author));
	if (art.date) metaParts.push(esc(art.date));

	return `
<article class="sa-article">
  <header class="sa-header">
    ${art.publication ? `<div class="sa-pub">${esc(art.publication)}</div>` : ""}
    <h1 class="sa-title">${esc(art.title)}</h1>
    ${art.subtitle ? `<p class="sa-subtitle">${esc(art.subtitle)}</p>` : ""}
    ${metaParts.length ? `<p class="sa-meta">${metaParts.join(" &middot; ")}</p>` : ""}
    <p class="sa-source"><a href="${esc(art.url)}">${esc(art.url)}</a></p>
  </header>
  <div class="sa-body">${art.contentHtml}</div>
</article>`;
}

const ARTICLE_CSS = `
<style>
/* Used only by the Print popup window (a new document — needs its own font import). */
@import url('https://fonts.googleapis.com/css2?family=Fraunces:ital,opsz,wght@0,9..144,300;0,9..144,400;0,9..144,600;0,9..144,700;1,9..144,300;1,9..144,400&display=swap');
*{box-sizing:border-box;margin:0;padding:0;}
body,html{font-family:'Fraunces',Georgia,serif;font-size:16px;line-height:1.72;color:#1c1208;background:#fff;}
.sa-article{max-width:680px;margin:0 auto;padding:2.5rem 2rem;}
.sa-pub{font-size:0.75rem;text-transform:uppercase;letter-spacing:0.1em;color:#cc5500;margin-bottom:0.625rem;font-weight:600;}
.sa-title{font-size:2rem;font-weight:700;font-style:italic;line-height:1.2;margin-bottom:0.625rem;color:#1c1208;}
.sa-subtitle{font-size:1.125rem;font-weight:300;font-style:italic;color:#5a4030;margin-bottom:0.875rem;}
.sa-meta{font-size:0.875rem;color:#7a5f4a;margin-bottom:0.375rem;}
.sa-source{font-size:0.75rem;color:#aaa;margin-bottom:2rem;word-break:break-all;}
.sa-source a{color:#cc5500;text-decoration:none;}
.sa-body{font-size:1rem;line-height:1.78;}
.sa-body h1,.sa-body h2,.sa-body h3,.sa-body h4{margin:1.5em 0 0.5em;font-weight:600;line-height:1.25;}
.sa-body h2{font-size:1.375rem;}
.sa-body h3{font-size:1.125rem;}
.sa-body p{margin-bottom:1.1em;}
.sa-body img{max-width:100%;height:auto;border-radius:6px;margin:0.5em 0;}
.sa-body figure{margin:1.5em 0;}
.sa-body figcaption{font-size:0.8125rem;font-style:italic;color:#7a5f4a;margin-top:0.375rem;}
.sa-body blockquote{border-left:3px solid #cc5500;padding-left:1.25em;color:#5a4030;font-style:italic;margin:1.25em 0;}
.sa-body pre,.sa-body code{font-family:monospace;background:#f5ede5;border-radius:4px;padding:0.2em 0.4em;font-size:0.875em;}
.sa-body pre{padding:1em;overflow-x:auto;}
.sa-body a{color:#cc5500;}
.sa-body hr{border:none;border-top:1px solid #e8d3c0;margin:2em 0;}
.sa-body ul,.sa-body ol{padding-left:1.5em;margin-bottom:1em;}
.sa-body li{margin-bottom:0.3em;}
.page-break{page-break-after:always;}
</style>`;

/* ════════════════════════════════════════════════════════════════
   PDF VIA BROWSER PRINT
   Uses the browser's native print-to-PDF — instant, perfect
   fidelity, zero dependencies. An on-screen hint banner guides
   the user; @media print hides it so it never appears in the PDF.
════════════════════════════════════════════════════════════════ */

// Injected into the print popup — screen-only, hidden on print
const PDF_HINT_CSS = `<style>
#pdf-hint{position:fixed;top:0;left:0;right:0;z-index:999;background:#cc5500;color:#fff;
  padding:.7rem 1.5rem;display:flex;align-items:center;gap:.75rem;
  font-family:'Fraunces',Georgia,serif;font-size:.9375rem;box-shadow:0 2px 14px rgba(0,0,0,.22);}
#pdf-hint svg{flex-shrink:0;}
#pdf-hint strong{font-weight:700;}
body{padding-top:3rem;}
@media print{#pdf-hint{display:none!important;}body{padding-top:0!important;}}
</style>`;

const PDF_HINT_HTML = `
<div id="pdf-hint">
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
       stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
    <circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/>
    <line x1="12" y1="16" x2="12.01" y2="16"/>
  </svg>
  <span>In the print dialog, set <strong>Destination</strong> to
  <strong>Save as PDF</strong> — then click Save.</span>
</div>`;

function printAsPdf(articles) {
	const title = articles.length === 1 ? articles[0].title : "Substack Archive";
	const parts = articles.map(buildArticleHtml);
	const html = `<!DOCTYPE html><html><head><meta charset="UTF-8">
<title>${esc(title)}</title>${PDF_HINT_CSS}${ARTICLE_CSS}</head><body>${PDF_HINT_HTML}
${parts.join('<div class="page-break"></div>\n')}
<script>window.onload=function(){window.print();}<\/script>
</body></html>`;

	const win = window.open("", "_blank");
	if (!win) {
		alert("Please allow popups for this site to use the PDF feature.");
		return;
	}
	win.document.write(html);
	win.document.close();
}

// Keep this stub so the rest of the old code doesn't need to change yet
function buildPdfDefinition(articles) {
	const content = [];

	articles.forEach((article, idx) => {
		// ── Article header ───────────────────────────────────────────
		if (article.publication) {
			content.push({
				text: article.publication.toUpperCase(),
				style: "pub",
				margin: [0, 0, 0, 8],
			});
		}

		content.push({ text: article.title || "Untitled", style: "title", margin: [0, 0, 0, 6] });

		if (article.subtitle) {
			content.push({ text: article.subtitle, style: "subtitle", margin: [0, 0, 0, 8] });
		}

		const metaParts = [];
		if (article.author) metaParts.push(article.author);
		if (article.date) metaParts.push(article.date);
		if (metaParts.length) {
			content.push({ text: metaParts.join(" · "), style: "meta", margin: [0, 0, 0, 4] });
		}

		content.push({
			text: article.url,
			style: "source",
			link: article.url,
			margin: [0, 0, 0, 6],
		});

		// ── Thin horizontal rule ─────────────────────────────────────
		content.push({
			canvas: [
				{
					type: "line",
					x1: 0,
					y1: 0,
					x2: 495,
					y2: 0,
					lineWidth: 0.5,
					lineColor: "#e8d3c0",
				},
			],
			margin: [0, 2, 0, 14],
		});

		// ── Article body (HTML → pdfmake nodes) ──────────────────────
		try {
			const nodes = htmlToPdfmake(article.contentHtml || "<p></p>", {
				defaultStyles: {
					p: { margin: [0, 0, 0, 9] },
					h1: { fontSize: 18, bold: true, margin: [0, 14, 0, 6] },
					h2: { fontSize: 15, bold: true, margin: [0, 12, 0, 5] },
					h3: { fontSize: 12, bold: true, margin: [0, 10, 0, 4] },
					h4: { fontSize: 11, bold: true, margin: [0, 8, 0, 3] },
					ul: { margin: [0, 0, 0, 9] },
					ol: { margin: [0, 0, 0, 9] },
					li: { margin: [0, 0, 0, 3] },
					blockquote: { italics: true, color: "#5a4030", margin: [14, 4, 0, 9] },
					a: { color: "#cc5500", decoration: "underline" },
					b: { bold: true },
					strong: { bold: true },
					em: { italics: true },
					i: { italics: true },
					img: { margin: [0, 6, 0, 6] },
				},
			});

			if (Array.isArray(nodes)) content.push(...nodes);
			else if (nodes) content.push(nodes);
		} catch {
			content.push({ text: "(Body content could not be rendered.)", italics: true, color: "#999" });
		}

		// ── Page break between articles (not after the last) ─────────
		if (idx < articles.length - 1) {
			content.push({ text: "", pageBreak: "after" });
		}
	});

	return {
		content,
		defaultStyle: {
			fontSize: 11,
			lineHeight: 1.55,
			color: "#1c1208",
		},
		styles: {
			pub: { fontSize: 8, color: "#cc5500", bold: true, characterSpacing: 0.8 },
			title: { fontSize: 22, bold: true },
			subtitle: { fontSize: 14, italics: true, color: "#5a4030" },
			meta: { fontSize: 10, color: "#7a5f4a" },
			source: { fontSize: 8, color: "#aaaaaa" },
		},
		pageMargins: [55, 55, 55, 55],
		pageSize: "A4",
	};
}

/* ════════════════════════════════════════════════════════════════
   MARKDOWN GENERATION (Turndown)
════════════════════════════════════════════════════════════════ */
function buildMarkdown(article) {
	const td = new TurndownService({
		headingStyle: "atx",
		codeBlockStyle: "fenced",
		bulletListMarker: "-",
		hr: "---",
	});

	// Keep figure/figcaption as best-effort
	td.addRule("figure", {
		filter: "figure",
		replacement: (content) => `\n\n${content.trim()}\n\n`,
	});

	const body = td.turndown(article.contentHtml || "");

	let md = "";
	if (article.publication) md += `> **${article.publication}**\n\n`;
	md += `# ${article.title}\n\n`;
	if (article.subtitle) md += `*${article.subtitle}*\n\n`;
	const metaParts = [];
	if (article.author) metaParts.push(`By **${article.author}**`);
	if (article.date) metaParts.push(article.date);
	if (metaParts.length) md += metaParts.join(" · ") + "\n\n";
	md += `Source: <${article.url}>\n\n`;
	md += "---\n\n";
	md += body;

	return md;
}

function downloadMarkdown(article) {
	const md = buildMarkdown(article);
	downloadBlob(md, `${slugFromUrl(article.url)}.md`, "text/markdown;charset=utf-8");
}

function downloadMarkdownAll(articles) {
	const md = articles.map(buildMarkdown).join("\n\n---\n\n");
	downloadBlob(md, `substack-archive-${Date.now()}.md`, "text/markdown;charset=utf-8");
}

function downloadBlob(content, filename, mime) {
	const blob = new Blob([content], { type: mime });
	const url = URL.createObjectURL(blob);
	const a = Object.assign(document.createElement("a"), { href: url, download: filename });
	a.click();
	setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* ════════════════════════════════════════════════════════════════
   PRINT
════════════════════════════════════════════════════════════════ */
function printArticles(articles) {
	const parts = articles.map(buildArticleHtml);
	const html = `<!DOCTYPE html><html><head><meta charset="UTF-8"><title>Substack Archive</title>
${ARTICLE_CSS}</head><body>
${parts.join('<div class="page-break"></div>\n')}
<script>window.onload=function(){window.print();}<\/script>
</body></html>`;

	const win = window.open("", "_blank");
	if (!win) {
		alert("Please allow popups for this site to use the Print feature.");
		return;
	}
	win.document.write(html);
	win.document.close();
}

/* ════════════════════════════════════════════════════════════════
   UI HELPERS
════════════════════════════════════════════════════════════════ */
const $ = (id) => document.getElementById(id);

function updateUrlCount() {
	const urls = parseUrls($("url-input").value);
	$("url-count").textContent =
		urls.length === 0 ? "No URLs detected" : `${urls.length} URL${urls.length === 1 ? "" : "s"} detected`;
}

function showEl(id, show = true) {
	$(id).hidden = !show;
}

function setProgress(pct, text) {
	$("progress-bar-fill").style.width = `${pct}%`;
	$("progress-pct").textContent = `${Math.round(pct)}%`;
	$("progress-heading").textContent = text;
}

function addLog(text, status = "pending") {
	const icons = { pending: "○", loading: null, success: "✓", error: "✗" };
	const item = document.createElement("div");
	item.className = `log-item ${status}`;

	if (status === "loading") {
		const spinner = document.createElement("span");
		spinner.className = "spinner log-icon";
		item.appendChild(spinner);
	} else {
		const icon = document.createElement("span");
		icon.className = "log-icon";
		icon.textContent = icons[status] || "○";
		item.appendChild(icon);
	}

	const txt = document.createElement("span");
	txt.textContent = text;
	item.appendChild(txt);

	$("log-list").appendChild(item);
	$("log-list").scrollTop = $("log-list").scrollHeight;
	return item;
}

function updateLog(el, text, status) {
	const icons = { pending: "○", success: "✓", error: "✗" };
	el.className = `log-item ${status}`;
	el.innerHTML = "";

	const icon = document.createElement("span");
	icon.className = "log-icon";
	icon.textContent = icons[status] || "○";

	const txt = document.createElement("span");
	txt.textContent = text;

	el.appendChild(icon);
	el.appendChild(txt);
}

function addResult(article, format) {
	const list = $("results-list");

	const item = document.createElement("div");
	item.className = "result-item";

	const icon = document.createElement("div");
	icon.className = "result-icon";
	icon.textContent = format === "md" ? "📝" : format === "print" ? "🖨️" : "📄";

	const info = document.createElement("div");
	info.className = "result-info";

	const title = document.createElement("div");
	title.className = "result-title";
	title.title = article.title;
	title.textContent = article.title;

	const meta = document.createElement("div");
	meta.className = "result-meta";
	const metaParts = [];
	if (article.author) metaParts.push(article.author);
	if (article.date) metaParts.push(article.date);
	meta.textContent = metaParts.join(" · ");

	info.appendChild(title);
	info.appendChild(meta);

	const actions = document.createElement("div");
	actions.className = "result-actions";

	const btn = document.createElement("button");
	btn.className = "btn-download";

	if (format === "pdf") {
		btn.textContent = "Save as PDF";
		btn.onclick = () => printAsPdf([article]);
	} else if (format === "md") {
		btn.textContent = "Download .md";
		btn.onclick = () => downloadMarkdown(article);
	} else {
		btn.textContent = "Print";
		btn.onclick = () => printArticles([article]);
	}

	actions.appendChild(btn);

	item.appendChild(icon);
	item.appendChild(info);
	item.appendChild(actions);
	list.appendChild(item);
}

/* Re-render the results list for a new format without re-fetching */
function renderResults(articles) {
	const format = document.querySelector('input[name="format"]:checked')?.value || "pdf";
	$("results-list").innerHTML = "";
	articles.forEach((art) => addResult(art, format));

	// Rebuild "Download All" binding
	let dlAllBtn = $("download-all-btn");
	if (articles.length > 1) {
		// Replace node to drop any stale listeners
		const fresh = dlAllBtn.cloneNode(true);
		dlAllBtn.replaceWith(fresh);
		dlAllBtn = fresh;
		dlAllBtn.hidden = false;
		dlAllBtn.textContent =
			format === "pdf" ? "Save All as PDF" : format === "md" ? "Download All as Markdown" : "Print All";
		dlAllBtn.addEventListener("click", () => {
			if (format === "pdf") printAsPdf(articles);
			else if (format === "md") downloadMarkdownAll(articles);
			else printArticles(articles);
		});
	} else {
		dlAllBtn.hidden = true;
	}
}

/* ════════════════════════════════════════════════════════════════
   MAIN FLOW
════════════════════════════════════════════════════════════════ */
async function runArchiver() {
	const urls = parseUrls($("url-input").value);
	const format = document.querySelector('input[name="format"]:checked')?.value || "pdf";

	if (urls.length === 0) {
		alert("Please paste at least one valid Substack article URL.");
		return;
	}

	// Reset
	$("log-list").innerHTML = "";
	$("results-list").innerHTML = "";
	archivedArticles = [];
	showEl("progress-section", true);
	showEl("results-section", false);
	$("download-all-btn").hidden = true;

	// Notify user to scroll
	showToast("Processing... Scroll down to see the progress.", "info", 5000);

	const archiveBtn = $("archive-btn");
	archiveBtn.disabled = true;

	setProgress(0, `Starting — 0 of ${urls.length}`);

	for (let i = 0; i < urls.length; i++) {
		const url = urls[i];
		const logEl = addLog(`Fetching ${url}`, "loading");
		const pct = (i / urls.length) * 100;
		setProgress(pct, `Processing ${i + 1} of ${urls.length}…`);

		try {
			const html = await fetchArticleHtml(url);
			const article = extractArticle(html, url);
			archivedArticles.push(article);

			updateLog(logEl, `${article.title}`, "success");
		} catch (err) {
			updateLog(logEl, `Failed: ${url} — ${err.message}`, "error");
		}
	}

	setProgress(100, `Done · ${archivedArticles.length} of ${urls.length} archived`);
	archiveBtn.disabled = false;

	if (archivedArticles.length === 0) return;

	showEl("results-section", true);
	renderResults(archivedArticles);

	// Auto-trigger print dialog if format is print and only one article
	if (format === "print" && archivedArticles.length === 1) {
		printArticles(archivedArticles);
	}
}

/* ════════════════════════════════════════════════════════════════
   TRIVIA / RANDOMIZER
════════════════════════════════════════════════════════════════ */
let triviaEntries = [];

async function loadTriviaData() {
	try {
		const res = await fetch("trivia.json");
		if (!res.ok) throw new Error(`Failed to load trivia.json: ${res.status}`);
		const data = await res.json();
		triviaEntries = data.entries || [];
		displayRandomTrivia();
	} catch (e) {
		console.error("Error loading trivia:", e);
	}
}

function displayRandomTrivia() {
	if (triviaEntries.length === 0) return;

	// Pick a random entry
	const entry = triviaEntries[Math.floor(Math.random() * triviaEntries.length)];

	// Pick a random content type
	const contentTypes = ["trivia", "curiosity_question", "pull_quote"];
	const contentType = contentTypes[Math.floor(Math.random() * contentTypes.length)];
	const content = entry[contentType];

	// Update text and button
	const triviaText = $("trivia-text");
	const triviaBtn = $("trivia-btn");
	const triviaSection = $("trivia-section");

	if (triviaText && triviaBtn && triviaSection) {
		triviaText.textContent = content;
		triviaBtn.href = entry.url + "?utm_source=archiver";
		triviaBtn.textContent = `Read in Week ${entry.week} →`;
		triviaBtn.setAttribute("data-tooltip", "Opens in new tab → your work is safe");
		showEl("trivia-section", true);
	}
}

function initTriviaRefresh() {
	const refreshBtn = $("trivia-refresh-btn");
	if (refreshBtn) {
		refreshBtn.addEventListener("click", (e) => {
			e.preventDefault();
			refreshBtn.classList.add("spinning");
			displayRandomTrivia();
			setTimeout(() => refreshBtn.classList.remove("spinning"), 600);
		});
	}
}

/* ════════════════════════════════════════════════════════════════
   EVENT LISTENERS
════════════════════════════════════════════════════════════════ */
document.addEventListener("DOMContentLoaded", () => {
	const urlInput = $("url-input");
	const clearBtn = $("clear-btn");
	const archiveBtn = $("archive-btn");

	// Load and display trivia
	loadTriviaData();
	initTriviaRefresh();

	urlInput.addEventListener("input", updateUrlCount);
	urlInput.addEventListener("paste", () => setTimeout(updateUrlCount, 30));

	clearBtn.addEventListener("click", () => {
		urlInput.value = "";
		updateUrlCount();
		showEl("progress-section", false);
		showEl("results-section", false);
		archivedArticles = [];
	});

	archiveBtn.addEventListener("click", runArchiver);

	const triviaBtn = $("trivia-btn");
	if (triviaBtn) {
		triviaBtn.addEventListener("click", () => {
			const now = new Date();
			const time = now.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
			triviaBtn.setAttribute("data-tooltip", `✓ Opened at ${time}`);
			showToast("Opening article in a new tab—your work here is safe! 📖", "info", 4000);
		});
	}

	// Format switching: re-render results with new buttons without re-fetching
	document.querySelectorAll('input[name="format"]').forEach((radio) => {
		radio.addEventListener("change", () => {
			if (archivedArticles.length > 0 && !$("results-section").hidden) {
				renderResults(archivedArticles);
			}
		});
	});

	// Ctrl/Cmd + Enter in the textarea as a quick-submit shortcut
	urlInput.addEventListener("keydown", (e) => {
		if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
			e.preventDefault();
			runArchiver();
		}
	});
});
